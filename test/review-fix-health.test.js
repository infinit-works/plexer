import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildGraph } from "../src/index.js";
import { loadGraphCached } from "../src/context/graph-store.js";
import { contextDirFor } from "../src/context/node-file.js";
import { getHealthFindings, openSqliteStore } from "../src/storage/sqlite-store.js";
import { checkFileAstSlop, warmHealthGrammars } from "../src/health/ast-slop.js";
import { applyHealthFixes, listAvailableFixers } from "../src/health/autofix.js";
import { parseHealthArgs, runHealthCli } from "../src/health/cli.js";
import {
    buildHealthSummaryFromSqlite,
    buildHealthTreemapFromSqlite,
    runHealthCheck,
    runHealthFix,
    runHealthReview,
    runHealthScan,
    runHealthTree,
} from "../src/health/index.js";
import { loadLatestHealthRun, saveHealthRun, SEVERITY_ORDER } from "../src/health/store.js";

function makeIo() {
    let out = "";
    let err = "";
    return {
        stdout: { write(chunk) { out += String(chunk); } },
        stderr: { write(chunk) { err += String(chunk); } },
        getOut() { return out; },
        getErr() { return err; },
    };
}

function gitRun(cwd, args) {
    return execFileSync("git", args, {
        cwd,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
    });
}

function initGitRepo(dir) {
    gitRun(dir, ["init"]);
    gitRun(dir, ["config", "user.email", "test@example.com"]);
    gitRun(dir, ["config", "user.name", "Test User"]);
}

describe("review-fix-health regressions (Findings #4, #5, #28, #29, #30, #31, #68, #69)", () => {
    it("Finding #4: JS/TS #private fields, template literals, and C #define do not trigger commented_code and autofix preserves them", async () => {
        await warmHealthGrammars(["src/client.js", "src/client.ts", "src/native.c"]);

        const privateFieldsCode = [
            "export class PoolClient {",
            '    #host = "localhost";',
            "    #port = 8080;",
            "    #pool = [];",
            "    #closed = false;",
            "    connect() {",
            "        return `${this.#host}:${this.#port}:${this.#pool.length}:${this.#closed}`;",
            "    }",
            "}",
            "",
        ].join("\n");

        const templateLiteralCode = [
            "export const EXAMPLE = `",
            "// const a = 1;",
            "// const b = 2;",
            "// const c = 3;",
            "// const d = 4;",
            "`;",
            "",
        ].join("\n");

        const cPreprocCode = [
            "#include <stdio.h>",
            "#define HOST_VAL 1",
            "#define PORT_VAL 2",
            "#define POOL_VAL 3",
            "#define FLAG_VAL 4",
            "int main(void) { return 0; }",
            "",
        ].join("\n");

        const realCommentedCode = [
            "export function live() {",
            "    // const oldA = 1;",
            "    // const oldB = 2;",
            "    // const oldC = 3;",
            "    // return oldA + oldB + oldC;",
            "    return 42;",
            "}",
            "",
        ].join("\n");

        const jsFindings = checkFileAstSlop("src/client.js", privateFieldsCode);
        assert.equal(
            jsFindings.some((f) => f.rule === "commented_code"),
            false,
            "JS #private class fields must never trigger commented_code",
        );

        const tsFindings = checkFileAstSlop("src/client.ts", privateFieldsCode);
        assert.equal(
            tsFindings.some((f) => f.rule === "commented_code"),
            false,
            "TS #private class fields must never trigger commented_code",
        );

        const tplFindings = checkFileAstSlop("src/tpl.js", templateLiteralCode);
        assert.equal(
            tplFindings.some((f) => f.rule === "commented_code"),
            false,
            "Comment-like lines inside template literals must never trigger commented_code",
        );

        const cFindings = checkFileAstSlop("src/native.c", cPreprocCode);
        assert.equal(
            cFindings.some((f) => f.rule === "commented_code"),
            false,
            "C preprocessor directives must never trigger commented_code",
        );

        const realFindings = checkFileAstSlop("src/real.js", realCommentedCode);
        assert.ok(
            realFindings.some((f) => f.rule === "commented_code"),
            "Real 4-line // commented-out code block must still be flagged",
        );

        // Even if a synthetic commented_code finding targets #private fields or template literals,
        // collectCommentedCodeEdits AST guard must refuse to delete live code.
        const tmp = mkdtempSync(join(tmpdir(), "plexer-fix-f4-"));
        try {
            mkdirSync(join(tmp, "src"), { recursive: true });
            const clientFile = join(tmp, "src", "client.js");
            const tplFile = join(tmp, "src", "tpl.js");
            const realFile = join(tmp, "src", "real.js");
            writeFileSync(clientFile, privateFieldsCode, "utf8");
            writeFileSync(tplFile, templateLiteralCode, "utf8");
            writeFileSync(realFile, realCommentedCode, "utf8");

            const syntheticFindings = [
                {
                    rule: "commented_code",
                    category: "slop_correctness",
                    severity: "low",
                    file: "src/client.js",
                    line: 2,
                    endLine: 5,
                    message: "synthetic",
                    waived: false,
                },
                {
                    rule: "commented_code",
                    category: "slop_correctness",
                    severity: "low",
                    file: "src/tpl.js",
                    line: 2,
                    endLine: 5,
                    message: "synthetic",
                    waived: false,
                },
                ...realFindings.filter((f) => f.rule === "commented_code"),
            ];

            const fixRes = await applyHealthFixes(tmp, syntheticFindings, { rule: "commented-code", apply: true });
            assert.equal(fixRes.ok, true);
            assert.equal(readFileSync(clientFile, "utf8"), privateFieldsCode, "autofix --apply must leave #private class fields completely untouched");
            assert.equal(readFileSync(tplFile, "utf8"), templateLiteralCode, "autofix --apply must leave template literal lines untouched");
            const fixedReal = readFileSync(realFile, "utf8");
            assert.ok(!fixedReal.includes("oldA") && fixedReal.includes("return 42;"), "real commented-out code block is still removed cleanly");
        } finally {
            rmSync(tmp, { recursive: true, force: true });
        }
    });

    it("Finding #5: SQLite saveHealthRun + loadLatestHealthRun preserves exact start_line / line > 0", async () => {
        const tmp = mkdtempSync(join(tmpdir(), "plexer-fix-f5-"));
        try {
            mkdirSync(join(tmp, "src"), { recursive: true });
            writeFileSync(join(tmp, "src", "app.js"), "export function run() { return 1; }\n", "utf8");
            await buildGraph(tmp, { force: true });
            const ctxDir = contextDirFor(tmp);

            const saved = saveHealthRun(ctxDir, {
                scope: "repo",
                objectiveScore: 84.5,
                dimScores: { slop_correctness: 75 },
                findings: [
                    {
                        rule: "empty_catch",
                        category: "slop_correctness",
                        severity: "high",
                        file: "src/app.js",
                        line: 42,
                        endLine: 45,
                        symbol: "run",
                        message: "Empty catch block",
                    },
                    {
                        rule: "debug_log",
                        category: "slop_correctness",
                        severity: "medium",
                        file: "src/app.js",
                        line: 17,
                        endLine: 17,
                        symbol: null,
                        message: "Stray console.log",
                    },
                ],
                waivedCount: 0,
            });
            assert.equal(saved.saved, true);
            assert.ok(saved.runId > 0);

            // Verify raw SQLite row has start_line > 0 (not 0)
            const store = openSqliteStore(ctxDir, { create: false, readOnly: true });
            const rawRows = getHealthFindings(store, saved.runId);
            assert.equal(rawRows.length, 2);
            const catchRow = rawRows.find((r) => r.rule === "empty_catch");
            const logRow = rawRows.find((r) => r.rule === "debug_log");
            assert.equal(catchRow.startLine, 42, "SQLite start_line must preserve 42");
            assert.equal(catchRow.endLine, 45, "SQLite end_line must preserve 45");
            assert.equal(logRow.startLine, 17, "SQLite start_line must preserve 17");

            // Verify loadLatestHealthRun hydrates exact line > 0
            const loaded = loadLatestHealthRun(ctxDir, "repo");
            assert.ok(loaded);
            const loadedCatch = loaded.findings.find((f) => f.rule === "empty_catch");
            const loadedLog = loaded.findings.find((f) => f.rule === "debug_log");
            assert.equal(loadedCatch.line, 42);
            assert.equal(loadedCatch.endLine, 45);
            assert.equal(loadedLog.line, 17);
            assert.equal(loadedLog.endLine, 17);

            // Verify buildHealthSummaryFromSqlite emits L42-L45 and L17 (never L0)
            const summary = buildHealthSummaryFromSqlite(ctxDir);
            const spans = summary.by_file["src/app.js"].issues.map((i) => i.span);
            assert.ok(spans.includes("L42-L45"), `expected L42-L45 in ${JSON.stringify(spans)}`);
            assert.ok(spans.includes("L17"), `expected L17 in ${JSON.stringify(spans)}`);
            assert.equal(spans.some((s) => s.includes("L0")), false, "spans must never contain L0");
        } finally {
            rmSync(tmp, { recursive: true, force: true });
        }
    });

    it("Finding #28: autofix --apply preserves braceless if, multi-exports, Luau waivers, and Luau function wait()", async () => {
        const tmp = mkdtempSync(join(tmpdir(), "plexer-fix-f28-"));
        try {
            mkdirSync(join(tmp, "src"), { recursive: true });
            writeFileSync(
                join(tmp, "default.project.json"),
                JSON.stringify({ name: "demo", tree: { $path: "src" } }),
                "utf8",
            );

            const flowFile = join(tmp, "src", "flow.js");
            const flowSource = [
                "export function guard(ok, deleteDatabase) {",
                "    if (ok)",
                "        console.log(1);",
                "    deleteDatabase();",
                "    if (ok) {",
                "        console.log(2);",
                "    }",
                "}",
                "",
            ].join("\n");
            writeFileSync(flowFile, flowSource, "utf8");

            const multiExpFile = join(tmp, "src", "exports.js");
            const multiExpSource = [
                "export const a = 1, b = 2;",
                "export const solo = 3;",
                "export function useBoth() { return a + b + solo; }",
                "",
            ].join("\n");
            writeFileSync(multiExpFile, multiExpSource, "utf8");

            const luauFile = join(tmp, "src", "init.luau");
            const luauSource = [
                "local function wait(t)",
                "    return t",
                "end",
                "local function run()",
                "    wait(1) -- plexer-ignore[luau_deprecated_wait]: legacy timing",
                "    wait(2)",
                "end",
                "return run",
                "",
            ].join("\n");
            writeFileSync(luauFile, luauSource, "utf8");

            await buildGraph(tmp, { force: true });

            // 1. Check listAvailableFixers exposes luau-wait with rule: "luau_deprecated_wait"
            const fixers = listAvailableFixers(tmp);
            const luauFixer = fixers.find((f) => f.id === "luau-wait");
            assert.ok(luauFixer, "luau-wait fixer must be registered on Roblox repo");
            assert.equal(luauFixer.rule, "luau_deprecated_wait");

            // 2. Test debug-logs autofix: braceless if preserved, braced block debug log removed
            const debugFix = await applyHealthFixes(
                tmp,
                [
                    { rule: "debug_log", file: "src/flow.js", line: 3, endLine: 3, waived: false },
                    { rule: "debug_log", file: "src/flow.js", line: 6, endLine: 6, waived: false },
                ],
                { rule: "debug-logs", apply: true },
            );
            assert.equal(debugFix.ok, true);
            const flowAfter = readFileSync(flowFile, "utf8");
            assert.ok(
                flowAfter.includes("if (ok)\n        console.log(1);\n    deleteDatabase();"),
                `braceless if (ok) console.log(1) must be preserved verbatim; got:\n${flowAfter}`,
            );
            assert.equal(flowAfter.includes("console.log(2)"), false, "braced console.log(2) should still be removed");

            // 3. Test dead-exports autofix: multi-export preserved, single export stripped
            const expFix = await applyHealthFixes(
                tmp,
                [
                    { rule: "over_exported", file: "src/exports.js", line: 1, endLine: 1, symbol: "a", waived: false },
                    { rule: "over_exported", file: "src/exports.js", line: 2, endLine: 2, symbol: "solo", waived: false },
                ],
                { rule: "dead-exports", apply: true },
            );
            assert.equal(expFix.ok, true);
            const expAfter = readFileSync(multiExpFile, "utf8");
            assert.ok(expAfter.includes("export const a = 1, b = 2;"), "multi-declarator export must not be stripped");
            assert.ok(expAfter.includes("\nconst solo = 3;\n"), "single-declarator over_exported const should be stripped");

            // 4. Test Luau autofix by rule name ("luau_deprecated_wait"): respects waivers and function wait(t)
            const luauFix = await runHealthFix(tmp, { rule: "luau_deprecated_wait", apply: true });
            assert.equal(luauFix.ok, true, `expected luau_deprecated_wait fixer to succeed, got: ${luauFix.error}`);
            const luauAfter = readFileSync(luauFile, "utf8");
            assert.ok(luauAfter.includes("local function wait(t)"), "function wait(t) definition must never be rewritten");
            assert.ok(
                luauAfter.includes("wait(1) -- plexer-ignore[luau_deprecated_wait]: legacy timing"),
                `waived wait(1) must remain untouched; got:\n${luauAfter}`,
            );
            assert.ok(luauAfter.includes("task.wait(2)"), "unwaived wait(2) must be rewritten to task.wait(2)");
        } finally {
            rmSync(tmp, { recursive: true, force: true });
        }
    });

    it("Finding #29: review --import - reads stdin cleanly, surfaces errors, indexes non-code files, and handles rejected/empty imports", async () => {
        const parsedArgs = parseHealthArgs(["review", "--import", "-"]);
        assert.equal(parsedArgs.error, undefined, "parseHealthArgs must accept --import -");
        assert.equal(parsedArgs.opts.verb, "review");
        assert.equal(parsedArgs.opts.importFile, "-");

        const tmp = mkdtempSync(join(tmpdir(), "plexer-fix-f29-"));
        try {
            mkdirSync(join(tmp, "src"), { recursive: true });
            writeFileSync(
                join(tmp, "package.json"),
                JSON.stringify({ name: "review-demo", version: "1.0.0", scripts: { test: "echo ok" } }, null, 2) + "\n",
                "utf8",
            );
            writeFileSync(
                join(tmp, "src", "app.js"),
                "export function greet(name) {\n    return `hi ${name}`;\n}\n",
                "utf8",
            );
            await buildGraph(tmp, { force: true });

            // 1. Invalid JSON via `--import -` must exit non-zero and surface the real error
            const badIo = makeIo();
            const badCode = await runHealthCli(["review", "--import", "-"], {
                repoRoot: tmp,
                stdin: "{ not valid json",
                stdout: badIo.stdout,
                stderr: badIo.stderr,
            });
            assert.equal(badCode, 1, "invalid JSON via --import - must exit 1");
            assert.ok(
                badIo.getOut().includes("Error: Invalid review JSON"),
                `error must be printed clearly instead of 'No qualitative review imported yet'; got: ${badIo.getOut()}`,
            );
            assert.equal(badIo.getOut().includes("No qualitative review imported yet"), false);

            // 2. Valid JSON via `--import -` targeting both code file and indexed manifest (`package.json`)
            const validPayload = JSON.stringify([
                {
                    lens: "contracts",
                    severity: "medium",
                    file: "src/app.js",
                    line: 1,
                    endLine: 3,
                    symbol: "greet",
                    message: "Validate empty string inputs in greet().",
                },
                {
                    lens: "security",
                    severity: "low",
                    file: "package.json",
                    line: 1,
                    endLine: 2,
                    message: "Pin test runner script version in package.json.",
                },
            ]);
            const goodIo = makeIo();
            const goodCode = await runHealthCli(["review", "--import", "-"], {
                repoRoot: tmp,
                stdin: validPayload,
                stdout: goodIo.stdout,
                stderr: goodIo.stderr,
            });
            assert.equal(goodCode, 0, `valid --import - must exit 0; out=${goodIo.getOut()} err=${goodIo.getErr()}`);
            assert.ok(goodIo.getOut().includes("accepted 2 verified finding(s), rejected 0"), goodIo.getOut());

            // 3. 100%-rejected import returns ok: false (exit 1) and does not overwrite stored snapshot
            const allBadPayload = JSON.stringify([
                {
                    lens: "security",
                    severity: "high",
                    file: "src/does-not-exist.js",
                    line: 1,
                    endLine: 1,
                    message: "Hallucinated file citation.",
                },
            ]);
            const rejIo = makeIo();
            const rejCode = await runHealthCli(["review", "--import", "-"], {
                repoRoot: tmp,
                stdin: allBadPayload,
                stdout: rejIo.stdout,
                stderr: rejIo.stderr,
            });
            assert.equal(rejCode, 1, "100%-rejected review import must exit 1");
            assert.ok(rejIo.getOut().includes("Error:"), rejIo.getOut());
            const afterRej = await runHealthReview(tmp);
            assert.equal(afterRej.acceptedCount, 2, "failed 100%-rejected import must not clobber valid snapshot");

            // 4. Clean 0-finding import (`[]`) succeeds and clears stale snapshot
            const cleanIo = makeIo();
            const cleanCode = await runHealthCli(["review", "--import", "-"], {
                repoRoot: tmp,
                stdin: "[]",
                stdout: cleanIo.stdout,
                stderr: cleanIo.stderr,
            });
            assert.equal(cleanCode, 0, "clean 0-finding import must exit 0");
            const afterClean = await runHealthReview(tmp);
            assert.equal(afterClean.present, true);
            assert.equal(afterClean.acceptedCount, 0, "clean 0-finding import must replace stale snapshot");
        } finally {
            rmSync(tmp, { recursive: true, force: true });
        }
    });

    it("Finding #30: pure-deletion diffs and unmodified renames do not widen runHealthCheck to full-file debt", async () => {
        const tmp = mkdtempSync(join(tmpdir(), "plexer-fix-f30-"));
        try {
            initGitRepo(tmp);
            mkdirSync(join(tmp, "src"), { recursive: true });
            const legacyPath = join(tmp, "src", "legacy.js");
            const originalLines = [
                "export function legacyDebt(x) {",
                "    console.log(x);",
                "    debugger;",
                "    try {",
                "        return x + 1;",
                "    } catch (e) {",
                "    }",
                "}",
                "",
                "export function cleanExtra() {",
                "    return 100;",
                "}",
                "",
            ];
            writeFileSync(legacyPath, originalLines.join("\n"), "utf8");
            gitRun(tmp, ["add", "."]);
            gitRun(tmp, ["commit", "-m", "initial legacy debt"]);
            await buildGraph(tmp, { force: true });

            // 1. Pure deletion: delete cleanExtra(), leaving pre-existing debt at lines 1-8 untouched
            const deletedLines = originalLines.slice(0, 9);
            writeFileSync(legacyPath, deletedLines.join("\n"), "utf8");
            const delRes = await runHealthCheck(tmp, { failOn: "high" });
            assert.equal(
                delRes.findings.length,
                0,
                `pure-deletion diff must not report untouched pre-existing debt; got: ${JSON.stringify(delRes.findings)}`,
            );
            assert.equal(delRes.failCheck.failed, false);

            // 2. Pure deletion that breaks syntax (delete closing `}` of legacyDebt) SHOULD still report syntax_error
            const brokenLines = originalLines.slice(0, 7);
            writeFileSync(legacyPath, brokenLines.join("\n"), "utf8");
            const brokenRes = await runHealthCheck(tmp);
            assert.ok(
                brokenRes.findings.some((f) => f.rule === "syntax_error"),
                "pure deletion that introduces a syntax error must still emit syntax_error",
            );

            // Restore clean working tree, then perform an unmodified git mv rename
            gitRun(tmp, ["checkout", "--", "src/legacy.js"]);
            gitRun(tmp, ["mv", "src/legacy.js", "src/legacy-renamed.js"]);
            const renameRes = await runHealthCheck(tmp, { failOn: "high" });
            assert.equal(
                renameRes.findings.length,
                0,
                `unmodified rename must not widen to full-file debt; got: ${JSON.stringify(renameRes.findings)}`,
            );
            assert.equal(renameRes.failCheck.failed, false);
        } finally {
            rmSync(tmp, { recursive: true, force: true });
        }
    });

    it("Finding #31: buildHealthSummaryFromSqlite computes max_severity accurately, sorts descending, and caps issues", async () => {
        const tmp = mkdtempSync(join(tmpdir(), "plexer-fix-f31-"));
        try {
            mkdirSync(join(tmp, "src"), { recursive: true });
            writeFileSync(join(tmp, "src", "hot.js"), "export const a = 1;\n", "utf8");
            writeFileSync(join(tmp, "src", "warm.js"), "export const b = 2;\n", "utf8");
            await buildGraph(tmp, { force: true });
            const ctxDir = contextDirFor(tmp);

            const manyFindings = [];
            for (let i = 1; i <= 55; i++) {
                manyFindings.push({
                    rule: "unused_local",
                    category: "dead_code",
                    severity: "low",
                    file: "src/hot.js",
                    line: i,
                    endLine: i,
                    message: `low issue ${i}`,
                });
            }
            manyFindings.push(
                { rule: "empty_catch", category: "slop_correctness", severity: "high", file: "src/hot.js", line: 70, endLine: 72, message: "high issue" },
                { rule: "syntax_error", category: "slop_correctness", severity: "critical", file: "src/hot.js", line: 80, endLine: 80, message: "critical issue" },
                { rule: "unused_local", category: "dead_code", severity: "low", file: "src/warm.js", line: 2, endLine: 2, message: "warm low" },
                { rule: "debug_log", category: "slop_correctness", severity: "high", file: "src/warm.js", line: 10, endLine: 10, message: "warm high" },
            );

            saveHealthRun(ctxDir, {
                scope: "repo",
                objectiveScore: 52.0,
                dimScores: { slop_correctness: 40 },
                findings: manyFindings,
                waivedCount: 0,
            });

            const summary = buildHealthSummaryFromSqlite(ctxDir);
            assert.equal(summary.scanned, true);

            const hot = summary.by_file["src/hot.js"];
            assert.equal(hot.max_severity, "critical", "hot.js max_severity must be critical");
            assert.equal(hot.count, 57);
            assert.equal(hot.total_issues, 57);
            assert.equal(hot.issues.length, 50, "per-file issues must be capped at 50");
            assert.equal(hot.issues[0].severity, "critical", "highest severity issue must sort first");
            assert.equal(hot.issues[1].severity, "high", "second highest severity issue must sort second");
            for (let i = 1; i < hot.issues.length; i++) {
                assert.ok(
                    (SEVERITY_ORDER[hot.issues[i - 1].severity] ?? 0) >= (SEVERITY_ORDER[hot.issues[i].severity] ?? 0),
                    "issues must be sorted in descending severity order",
                );
            }

            const warm = summary.by_file["src/warm.js"];
            assert.equal(warm.max_severity, "high", "warm.js max_severity must be high");
            assert.equal(warm.issues[0].severity, "high");
        } finally {
            rmSync(tmp, { recursive: true, force: true });
        }
    });

    it("Finding #68: scoped --save does not poison repo tree/viz and check --only does not inflate Objective Score", async () => {
        const tmp = mkdtempSync(join(tmpdir(), "plexer-fix-f68-"));
        try {
            initGitRepo(tmp);
            mkdirSync(join(tmp, "src", "dirty"), { recursive: true });
            mkdirSync(join(tmp, "src", "clean"), { recursive: true });
            writeFileSync(
                join(tmp, "src", "dirty", "bad.js"),
                [
                    'import { ok } from "../clean/ok.js";',
                    "export function bad(x) {",
                    "    console.log(x);",
                    "    try { return ok(x) + 1; } catch (e) {}",
                    "}",
                    "",
                ].join("\n"),
                "utf8",
            );
            writeFileSync(
                join(tmp, "src", "clean", "ok.js"),
                "export function ok(v) {\n    return v * 2;\n}\n",
                "utf8",
            );
            gitRun(tmp, ["add", "."]);
            gitRun(tmp, ["commit", "-m", "base"]);
            await buildGraph(tmp, { force: true });
            const ctxDir = contextDirFor(tmp);
            const graph = loadGraphCached(ctxDir);

            // 1. Full repo scan saved with scope: "repo"
            const fullScan = await runHealthScan(tmp, { save: true });
            assert.ok(fullScan.findings.some((f) => f.file === "src/dirty/bad.js"));

            // 2. Scoped scan saved with scope: "src/clean" (excludes src/dirty/bad.js)
            const scopedScan = await runHealthScan(tmp, { in: ["src/clean"], save: true });
            assert.equal(scopedScan.scope, "src/clean");
            assert.notEqual(scopedScan.runId, fullScan.runId, "scoped --save creates its own run row");
            assert.equal(
                scopedScan.findings.some((f) => f.file === "src/dirty/bad.js"),
                false,
                "scoped scan on src/clean must not include src/dirty/bad.js",
            );

            // 3. tree, buildHealthTreemapFromSqlite, and buildHealthSummaryFromSqlite MUST still show the "repo" run!
            const summary = buildHealthSummaryFromSqlite(ctxDir);
            assert.equal(summary.run_id, fullScan.runId, "buildHealthSummaryFromSqlite must load the latest 'repo' run, not the scoped run");
            assert.ok(
                summary.by_file["src/dirty/bad.js"]?.count > 0,
                "scoped --save must not poison buildHealthSummaryFromSqlite",
            );
            const treemap = buildHealthTreemapFromSqlite(tmp, ctxDir, graph);
            assert.ok(
                treemap.meta.open_issues > 0,
                "scoped --save must not poison buildHealthTreemapFromSqlite",
            );
            const treeRes = await runHealthTree(tmp);
            assert.ok(
                treeRes.meta.open_issues > 0,
                "scoped --save must not poison runHealthTree",
            );

            // 4. check --only dead_code must NOT inflate Objective Score or unselected dimensions
            writeFileSync(
                join(tmp, "src", "clean", "ok.js"),
                [
                    'import { unusedThing } from "../dirty/bad.js";',
                    "export function ok(v) {",
                    "    console.log(v);",
                    "    try { return v * 2; } catch (e) {}",
                    "}",
                    "",
                ].join("\n"),
                "utf8",
            );
            const checkAll = await runHealthCheck(tmp);
            const checkOnlyDead = await runHealthCheck(tmp, { only: "dead_code" });
            assert.ok(checkAll.findings.some((f) => f.category === "slop_correctness"), "unfiltered check must have slop findings");
            assert.ok(checkAll.findings.some((f) => f.category === "dead_code"), "unfiltered check must have dead_code findings");
            assert.equal(
                checkOnlyDead.findings.every((f) => f.category === "dead_code"),
                true,
                "displayed findings under --only dead_code must be filtered to dead_code",
            );
            assert.equal(
                checkOnlyDead.score.objective,
                checkAll.score.objective,
                "check --only must NOT inflate Objective Score",
            );
            assert.equal(
                checkOnlyDead.score.dimensions.slop_correctness.score,
                checkAll.score.dimensions.slop_correctness.score,
                "check --only must NOT inflate unselected dimension scores to 100.0",
            );
        } finally {
            rmSync(tmp, { recursive: true, force: true });
        }
    });

    it("Finding #69: phantom_dep ignores string literals, scoped unused_dep skips repo-wide checks, and nested fns do not duplicate findings", async () => {
        const tmp = mkdtempSync(join(tmpdir(), "plexer-fix-f69-"));
        try {
            mkdirSync(join(tmp, "src"), { recursive: true });
            writeFileSync(
                join(tmp, "package.json"),
                JSON.stringify(
                    {
                        name: "integrity-demo",
                        version: "1.0.0",
                        dependencies: {
                            "real-used-dep": "^1.0.0",
                        },
                    },
                    null,
                    2,
                ) + "\n",
                "utf8",
            );
            writeFileSync(
                join(tmp, "src", "app.js"),
                [
                    'import used from "real-used-dep";',
                    'import missingPkg from "actual-missing-pkg-xyz";',
                    "export const fixtureSnippet = `",
                    'import fakeA from "totally-fake-template-pkg";',
                    'const fakeB = require("totally-fake-require-pkg");',
                    "`;",
                    '// import fakeC from "totally-fake-comment-pkg";',
                    "export function outer(items) {",
                    "    const captured = used(items);",
                    "    const mapper = (x) => {",
                    "        const unusedInner = 1;",
                    "        if (!x) throw new Error('not implemented');",
                    "        return captured + missingPkg(x);",
                    "    };",
                    "    return mapper(1);",
                    "}",
                    "",
                ].join("\n"),
                "utf8",
            );
            await buildGraph(tmp, { force: true });

            // 1. Full scan: string/template/comment imports do NOT trigger phantom_dep,
            // while actual AST import does; nested functions emit unused_local & placeholder_stub once (not duplicated).
            const full = await runHealthScan(tmp, { stateless: true, noGit: true });
            const phantomSyms = full.findings.filter((f) => f.rule === "phantom_dep").map((f) => f.symbol);
            assert.ok(phantomSyms.includes("actual-missing-pkg-xyz"), "real missing import must trigger phantom_dep");
            assert.equal(phantomSyms.includes("totally-fake-template-pkg"), false, "template literal import must NOT trigger phantom_dep");
            assert.equal(phantomSyms.includes("totally-fake-require-pkg"), false, "template literal require must NOT trigger phantom_dep");
            assert.equal(phantomSyms.includes("totally-fake-comment-pkg"), false, "comment import must NOT trigger phantom_dep");

            const unusedLocals = full.findings.filter((f) => f.rule === "unused_local");
            assert.equal(
                unusedLocals.filter((f) => f.symbol?.endsWith("unusedInner")).length,
                1,
                `unusedInner in nested fn must be emitted once, not duplicated per outer fn depth; got: ${JSON.stringify(unusedLocals)}`,
            );
            assert.equal(
                unusedLocals.some((f) => f.symbol?.endsWith("captured")),
                false,
                "closure-captured outer local variable must not be falsely flagged as unused_local",
            );

            const stubs = full.findings.filter((f) => f.rule === "placeholder_stub");
            assert.equal(
                stubs.length,
                1,
                `placeholder_stub in nested fn must only flag the inner fn (1 finding, not 2); got: ${JSON.stringify(stubs)}`,
            );

            // 2. Path-scoped scan on package.json must skip repo-wide unused_dep (0 unused_dep findings)
            const scoped = await runHealthScan(tmp, { in: ["package.json"], stateless: true, noGit: true });
            assert.equal(
                scoped.findings.some((f) => f.rule === "unused_dep"),
                false,
                `scoped --in package.json scan must NOT flag declared deps as unused_dep; got: ${JSON.stringify(scoped.findings)}`,
            );
        } finally {
            rmSync(tmp, { recursive: true, force: true });
        }
    });
});
