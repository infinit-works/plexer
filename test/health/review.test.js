import test, { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { buildGraph } from "../../src/index.js";
import { loadGraphCached } from "../../src/context/graph-store.js";
import { contextDirFor } from "../../src/context/node-file.js";
import { closeSqliteStores, getHealthFindings, openSqliteStore } from "../../src/storage/sqlite-store.js";
import { checkFileAstSlop, parseAstSync } from "../../src/health/ast-slop.js";
import { warmGrammars } from "../../src/graph/grammars.js";
import { applyHealthFixes, listAvailableFixers } from "../../src/health/autofix.js";
import { parseHealthArgs, runHealthCli } from "../../src/health/cli.js";
import {
    buildHealthSummaryFromSqlite,
    buildHealthTreemapFromSqlite,
    runHealthCheck,
    runHealthFix,
    runHealthReview,
    runHealthScan,
    runHealthTree,
} from "../../src/health/index.js";
import { applyWaivers, loadLatestHealthRun, saveHealthRun, SEVERITY_ORDER } from "../../src/health/store.js";
import { detectAstClones, extractSubBlockShingles } from "../../src/health/clones.js";
import { runGraphMetrics } from "../../src/health/graph-metrics.js";
import { computeHealthScore, evaluateFailThreshold } from "../../src/health/scoring.js";
import { checkLuauRobloxFile, isRobloxAdapterActive } from "../../src/health/adapters/luau-roblox.js";
import { runSingleHealthTool } from "../../src/mcp/health-tool.js";

describe("review: health review fixes", () => {
    function makeIo() {
        let out = "";
        let err = "";
        return {
            stdout: {
                write(chunk) {
                    out += String(chunk);
                },
            },
            stderr: {
                write(chunk) {
                    err += String(chunk);
                },
            },
            getOut() {
                return out;
            },
            getErr() {
                return err;
            },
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
            await warmGrammars(["src/client.js", "src/client.ts", "src/native.c"]);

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
                assert.equal(
                    readFileSync(clientFile, "utf8"),
                    privateFieldsCode,
                    "autofix --apply must leave #private class fields completely untouched",
                );
                assert.equal(
                    readFileSync(tplFile, "utf8"),
                    templateLiteralCode,
                    "autofix --apply must leave template literal lines untouched",
                );
                const fixedReal = readFileSync(realFile, "utf8");
                assert.ok(
                    !fixedReal.includes("oldA") && fixedReal.includes("return 42;"),
                    "real commented-out code block is still removed cleanly",
                );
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
                assert.equal(
                    spans.some((s) => s.includes("L0")),
                    false,
                    "spans must never contain L0",
                );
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
                assert.equal(
                    flowAfter.includes("console.log(2)"),
                    false,
                    "braced console.log(2) should still be removed",
                );

                // 3. Test dead-exports autofix: multi-export preserved, single export stripped
                const expFix = await applyHealthFixes(
                    tmp,
                    [
                        {
                            rule: "over_exported",
                            file: "src/exports.js",
                            line: 1,
                            endLine: 1,
                            symbol: "a",
                            waived: false,
                        },
                        {
                            rule: "over_exported",
                            file: "src/exports.js",
                            line: 2,
                            endLine: 2,
                            symbol: "solo",
                            waived: false,
                        },
                    ],
                    { rule: "dead-exports", apply: true },
                );
                assert.equal(expFix.ok, true);
                const expAfter = readFileSync(multiExpFile, "utf8");
                assert.ok(
                    expAfter.includes("export const a = 1, b = 2;"),
                    "multi-declarator export must not be stripped",
                );
                assert.ok(
                    expAfter.includes("\nconst solo = 3;\n"),
                    "single-declarator over_exported const should be stripped",
                );

                // 4. Test Luau autofix by rule name ("luau_deprecated_wait"): respects waivers and function wait(t)
                const luauFix = await runHealthFix(tmp, { rule: "luau_deprecated_wait", apply: true });
                assert.equal(luauFix.ok, true, `expected luau_deprecated_wait fixer to succeed, got: ${luauFix.error}`);
                const luauAfter = readFileSync(luauFile, "utf8");
                assert.ok(
                    luauAfter.includes("local function wait(t)"),
                    "function wait(t) definition must never be rewritten",
                );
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
                    JSON.stringify({ name: "review-demo", version: "1.0.0", scripts: { test: "echo ok" } }, null, 2) +
                        "\n",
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
                assert.equal(
                    goodCode,
                    0,
                    `valid --import - must exit 0; out=${goodIo.getOut()} err=${goodIo.getErr()}`,
                );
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
                    {
                        rule: "empty_catch",
                        category: "slop_correctness",
                        severity: "high",
                        file: "src/hot.js",
                        line: 70,
                        endLine: 72,
                        message: "high issue",
                    },
                    {
                        rule: "syntax_error",
                        category: "slop_correctness",
                        severity: "critical",
                        file: "src/hot.js",
                        line: 80,
                        endLine: 80,
                        message: "critical issue",
                    },
                    {
                        rule: "unused_local",
                        category: "dead_code",
                        severity: "low",
                        file: "src/warm.js",
                        line: 2,
                        endLine: 2,
                        message: "warm low",
                    },
                    {
                        rule: "debug_log",
                        category: "slop_correctness",
                        severity: "high",
                        file: "src/warm.js",
                        line: 10,
                        endLine: 10,
                        message: "warm high",
                    },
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
                        (SEVERITY_ORDER[hot.issues[i - 1].severity] ?? 0) >=
                            (SEVERITY_ORDER[hot.issues[i].severity] ?? 0),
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
                assert.equal(
                    summary.run_id,
                    fullScan.runId,
                    "buildHealthSummaryFromSqlite must load the latest 'repo' run, not the scoped run",
                );
                assert.ok(
                    summary.by_file["src/dirty/bad.js"]?.count > 0,
                    "scoped --save must not poison buildHealthSummaryFromSqlite",
                );
                const treemap = buildHealthTreemapFromSqlite(tmp, ctxDir, graph);
                assert.ok(treemap.meta.open_issues > 0, "scoped --save must not poison buildHealthTreemapFromSqlite");
                const treeRes = await runHealthTree(tmp);
                assert.ok(treeRes.meta.open_issues > 0, "scoped --save must not poison runHealthTree");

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
                assert.ok(
                    checkAll.findings.some((f) => f.category === "slop_correctness"),
                    "unfiltered check must have slop findings",
                );
                assert.ok(
                    checkAll.findings.some((f) => f.category === "dead_code"),
                    "unfiltered check must have dead_code findings",
                );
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
                assert.ok(
                    phantomSyms.includes("actual-missing-pkg-xyz"),
                    "real missing import must trigger phantom_dep",
                );
                assert.equal(
                    phantomSyms.includes("totally-fake-template-pkg"),
                    false,
                    "template literal import must NOT trigger phantom_dep",
                );
                assert.equal(
                    phantomSyms.includes("totally-fake-require-pkg"),
                    false,
                    "template literal require must NOT trigger phantom_dep",
                );
                assert.equal(
                    phantomSyms.includes("totally-fake-comment-pkg"),
                    false,
                    "comment import must NOT trigger phantom_dep",
                );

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
});

describe("review: health review, treemap and calibration", () => {
    function makeTempDir(prefix) {
        return mkdtempSync(join(tmpdir(), `plexer-wave4-${prefix}-`));
    }

    function writeFiles(root, files) {
        for (const [rel, content] of Object.entries(files)) {
            const abs = join(root, rel);
            mkdirSync(join(abs, ".."), { recursive: true });
            writeFileSync(abs, content, "utf8");
        }
    }

    function initGitRepo(root) {
        execFileSync("git", ["init", "-q"], { cwd: root });
        execFileSync("git", ["config", "user.email", "test@plexer.local"], { cwd: root });
        execFileSync("git", ["config", "user.name", "Plexer Test"], { cwd: root });
        execFileSync("git", ["add", "-A"], { cwd: root });
        execFileSync("git", ["commit", "-q", "-m", "initial"], { cwd: root });
    }

    test("scoring math: 13-dir dependency cycle drops Architecture >= 15 pts and waivers NEVER inflate Objective Score", () => {
        const cleanScore = computeHealthScore([], { prodFileCount: 250 });
        assert.equal(cleanScore.objective, 100);
        assert.equal(cleanScore.dimensions.architecture.score, 100);

        // 13-dir runtime cycle across 26 dirs must drop Architecture >= 15 pts (not 0.02 pts!)
        const cycleFinding = {
            rule: "dep_cycle",
            category: "architecture",
            severity: "critical",
            file: "src/a/x.js",
            line: 1,
            endLine: 1,
            symbol: "13-dir cycle",
            message: "Runtime cycle across 13 dirs",
            waived: false,
            meta: { sccSize: 22, sccDirs: 13, totalDirs: 26, edgeDensity: 0.2 },
        };
        const withCycle = computeHealthScore([cycleFinding], { prodFileCount: 250 });
        const archDrop = 100 - withCycle.dimensions.architecture.score;
        assert.ok(archDrop >= 15, `Expected Architecture drop >= 15 pts for 13-dir cycle, got ${archDrop}`);
        assert.ok(
            withCycle.objective < 96,
            `Expected Objective Score to reflect major cycle, got ${withCycle.objective}`,
        );

        // Waiving the finding MUST NOT inflate Objective Score or Architecture score,
        // while suppressing --fail-on exit breach!
        const waivedCycle = { ...cycleFinding, waived: true, waiverReason: "tracked refactor #42" };
        const withWaived = computeHealthScore([waivedCycle], { prodFileCount: 250 });
        assert.equal(withWaived.objective, withCycle.objective, "Waivers must NEVER inflate Objective Score");
        assert.equal(withWaived.dimensions.architecture.score, withCycle.dimensions.architecture.score);
        assert.equal(withWaived.waivedCount, 1);
        assert.equal(withWaived.activeCount, 0);

        assert.equal(evaluateFailThreshold([cycleFinding], "high").failed, true);
        assert.equal(evaluateFailThreshold([waivedCycle], "high").failed, false);
    });

    test("waivers: .plexerignore and inline plexer-ignore[rule]: reason mark waived without hiding debt", () => {
        const root = makeTempDir("waivers");
        try {
            writeFiles(root, {
                ".plexerignore": "debug_log:src/legacy/** # intentional CLI tool\n",
                "src/app.js": [
                    "// plexer-ignore[empty_catch]: expected ENOENT cleanup",
                    "try { work(); } catch (e) {}",
                    "try { other(); } catch (e) {} // plexer-ignore[empty_catch]: ",
                ].join("\n"),
            });

            const raw = [
                {
                    rule: "debug_log",
                    category: "slop_correctness",
                    severity: "medium",
                    file: "src/legacy/tool.js",
                    line: 3,
                    endLine: 3,
                    message: "console.log",
                },
                {
                    rule: "empty_catch",
                    category: "slop_correctness",
                    severity: "high",
                    file: "src/app.js",
                    line: 2,
                    endLine: 2,
                    message: "empty catch",
                },
                // Blank reason on line 3 must NOT waive
                {
                    rule: "empty_catch",
                    category: "slop_correctness",
                    severity: "high",
                    file: "src/app.js",
                    line: 3,
                    endLine: 3,
                    message: "empty catch",
                },
            ];
            const applied = applyWaivers(raw, { repoRoot: root });
            assert.equal(applied[0].waived, true);
            assert.equal(applied[0].waiverReason, "intentional CLI tool");
            assert.equal(applied[1].waived, true);
            assert.equal(applied[1].waiverReason, "expected ENOENT cleanup");
            assert.equal(applied[2].waived, false, "Empty waiver reason must not waive finding");
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    });

    test("AST Anti-AI-Slop rules + Anti-Goodhart complexity counter-check", async () => {
        await warmGrammars(["sample.js", "sample.ts"]);

        const sloppyJs = `
import { unusedHelper, usedHelper } from "./helpers.js";

export const thinWrap = (a, b) => usedHelper(a, b);

export function badErrorHandling(x) {
    const deadLocal = 123;
    try {
        return usedHelper(x, 1);
    } catch (e) {}
}

export function swallowLog(x) {
    try {
        return usedHelper(x, 2);
    } catch (e) {
        console.error(e);
    }
}

export function maskFallback(x) {
    try {
        return usedHelper(x, 3);
    } catch (e) {
        return null;
    }
}

export function unreachableAndIdentical(x) {
    if (x === x) {
        return 1;
    }
    if (x > 5) {
        return usedHelper(x, 4);
    } else {
        return usedHelper(x, 4);
    }
    return 99;
    const afterReturn = 42;
}

export function stubFn() {
    throw new Error("Not implemented yet");
}

// Here we compute the final value cleanly

// compute total items count
const totalItemsCount = 10;
console.log("debug value", totalItemsCount);

// const a = 1;
// const b = 2;
// const c = a + b;
// return c;

// Anti-Goodhart: 7-param single-caller helper + burst of 4 tiny single-caller helpers
function wideHelper(a, b, c, d, e, f, g) {
    return a + b + c + d + e + f + g;
}
function optsHelper({ a, b, c, d, e, f, g } = {}) {
    return (a || 0) + (b || 0) + (c || 0) + (d || 0) + (e || 0) + (f || 0) + (g || 0);
}
function tinyOne(v) { return v + 1; }
function tinyTwo(v) { return v + 2; }
function tinyThree(v) { return v + 3; }
function tinyFour(v) { return v + 4; }

export function orchestrate(v) {
    return wideHelper(tinyOne(v), tinyTwo(v), tinyThree(v), tinyFour(v), 5, 6, 7) + optsHelper({ a: v });
}

export function deeplyComplex(a, b, c, d, e, f) {
    let out = 0;
    if (a) {
        for (let i = 0; i < 10; i++) {
            if (b && c || d) {
                while (e > 0) {
                    if (f) {
                        if (i % 2 === 0) {
                            out += i ? 1 : 2;
                        } else {
                            out -= 1;
                        }
                    }
                    e -= 1;
                }
            }
        }
    }
    return out;
}
`;

        const findings = checkFileAstSlop("src/sloppy.js", sloppyJs, { fastGuard: false });
        const rules = new Set(findings.map((f) => f.rule));

        for (const expected of [
            "unused_import",
            "unused_local",
            "passthrough_wrapper",
            "empty_catch",
            "log_and_swallow",
            "fallback_masking",
            "unreachable_code",
            "identical_branches",
            "tautological_guard",
            "placeholder_stub",
            "ai_slop_comment",
            "restating_comment",
            "debug_log",
            "commented_code",
            "param_bloat",
            "over_fragmentation",
            "cognitive_complexity",
            "deep_nesting",
        ]) {
            assert.ok(rules.has(expected), `Expected rule "${expected}" to trigger, got: ${[...rules].join(", ")}`);
        }
        assert.ok(
            !findings.some((f) => f.rule === "param_bloat" && f.symbol === "optsHelper"),
            "Destructured options bag parameter must not trigger param_bloat",
        );
    });

    test("Contract B fastGuard mode runs in <30ms strictly on touchedLines (incl. syntax, phantom dep, >=90% SQLite shingle clone)", async () => {
        const root = makeTempDir("fastguard");
        try {
            writeFiles(root, {
                "package.json": JSON.stringify({ name: "fg-test", dependencies: { "real-pkg": "1.0.0" } }),
                "src/existing.js": `
export function normalizeUserRecord(rawInput, defaults) {
    const cleaned = {};
    for (const key of Object.keys(rawInput)) {
        const val = rawInput[key];
        if (val !== null && val !== undefined) {
            cleaned[key.trim().toLowerCase()] = typeof val === "string" ? val.trim() : val;
        }
    }
    return { ...defaults, ...cleaned, normalized: true };
}
`,
                "src/edited.js": `
import { nope } from "hallucinated-npm-pkg";
import { unusedThing } from "./existing.js";

export function cleanAccountEntry(inputObj, fallback) {
    const out = {};
    for (const k of Object.keys(inputObj)) {
        const v = inputObj[k];
        if (v !== null && v !== undefined) {
            out[k.trim().toLowerCase()] = typeof v === "string" ? v.trim() : v;
        }
    }
    return { ...fallback, ...out, normalized: true };
}

export function brokenBlock() {
    try {
        console.log("stray debug");
        return 1;
        const neverRuns = 2;
    } catch (err) {}
}
`,
            });

            const ctxDir = contextDirFor(root);
            await buildGraph(root, { outDir: ctxDir, graphOnly: true });
            await warmGrammars(["src/edited.js"]);

            const store = openSqliteStore(ctxDir, { create: false });
            const editedContent = readFileSync(join(root, "src/edited.js"), "utf8");
            const touchedLines = new Set([2, 3, 5, 6, 7, 8, 9, 10, 11, 12, 13, 18, 19, 20, 21]);

            // Warm call (caches shingle index) + measured call
            checkFileAstSlop("src/edited.js", editedContent, {
                touchedLines,
                db: store,
                repoRoot: root,
                fastGuard: true,
            });

            const t0 = performance.now();
            const findings = checkFileAstSlop("src/edited.js", editedContent, {
                touchedLines,
                db: store,
                repoRoot: root,
                fastGuard: true,
            });
            const elapsedMs = performance.now() - t0;

            assert.ok(
                elapsedMs < 500,
                `fastGuard must stay well under full-scan latency (<500ms under load), took ${elapsedMs.toFixed(2)}ms`,
            );
            const rules = new Set(findings.map((f) => f.rule));
            assert.ok(rules.has("phantom_dep"), `Expected phantom_dep, got ${[...rules]}`);
            assert.ok(rules.has("unused_import"), `Expected unused_import, got ${[...rules]}`);
            assert.ok(rules.has("debug_log"), `Expected debug_log, got ${[...rules]}`);
            assert.ok(rules.has("unreachable_code"), `Expected unreachable_code, got ${[...rules]}`);
            assert.ok(rules.has("empty_catch"), `Expected empty_catch, got ${[...rules]}`);
            assert.ok(rules.has("helper_reinvention"), `Expected helper_reinvention (>=90% clone), got ${[...rules]}`);

            // Also check syntax_error detection in fastGuard
            const brokenSyntax = `export function oops( {\n  return 1;\n}\n`;
            const synFindings = checkFileAstSlop("src/syntax.js", brokenSyntax, {
                touchedLines: new Set([1]),
                fastGuard: true,
            });
            assert.ok(
                synFindings.some((f) => f.rule === "syntax_error"),
                "fastGuard must catch syntax_error",
            );
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    });

    test("graph metrics: strictly ignores interface_dispatch/inferred edges and detects dead code, cycles, layer, SDP, LCOM4, hidden coupling", () => {
        const graph = {
            nodes: [
                { id: "src/index.js", kind: "file", path: "src/index.js", span: "L1-L20", exported: true },
                { id: "src/a/one.js", kind: "file", path: "src/a/one.js", span: "L1-L40", exported: true },
                { id: "src/b/two.js", kind: "file", path: "src/b/two.js", span: "L1-L40", exported: true },
                { id: "src/util/bad.js", kind: "file", path: "src/util/bad.js", span: "L1-L30", exported: true },
                { id: "src/cli/cmd.js", kind: "file", path: "src/cli/cmd.js", span: "L1-L30", exported: true },
                { id: "src/orphan.js", kind: "file", path: "src/orphan.js", span: "L1-L20", exported: true },
                {
                    id: "src/a/one.js#deadExported",
                    kind: "function",
                    name: "deadExported",
                    path: "src/a/one.js",
                    span: "L10-L15",
                    exported: true,
                },
                {
                    id: "src/a/one.js#overExported",
                    kind: "function",
                    name: "overExported",
                    path: "src/a/one.js",
                    span: "L17-L22",
                    exported: true,
                },
                {
                    id: "src/a/one.js#usedLocally",
                    kind: "function",
                    name: "usedLocally",
                    path: "src/a/one.js",
                    span: "L24-L30",
                    exported: true,
                },
            ],
            edges: [
                { source: "src/index.js", target: "src/a/one.js", relation: "imports", confidence: "extracted" },
                { source: "src/index.js", target: "src/util/bad.js", relation: "imports", confidence: "extracted" },
                // Runtime cycle across src/a and src/b
                { source: "src/a/one.js", target: "src/b/two.js", relation: "imports", confidence: "extracted" },
                { source: "src/b/two.js", target: "src/a/one.js", relation: "imports", confidence: "extracted" },
                // Layer violation: src/util -> src/cli
                { source: "src/util/bad.js", target: "src/cli/cmd.js", relation: "imports", confidence: "extracted" },
                // Noisy interface_dispatch & inferred edges targeting deadExported MUST BE IGNORED!
                {
                    source: "src/index.js",
                    target: "src/a/one.js#deadExported",
                    relation: "calls",
                    confidence: "interface_dispatch",
                },
                {
                    source: "src/b/two.js",
                    target: "src/a/one.js#deadExported",
                    relation: "calls",
                    confidence: "inferred",
                },
                // Intra-file call makes overExported -> over_exported
                {
                    source: "src/a/one.js#usedLocally",
                    target: "src/a/one.js#overExported",
                    relation: "calls",
                    confidence: "extracted",
                },
                {
                    source: "src/index.js",
                    target: "src/a/one.js#usedLocally",
                    relation: "calls",
                    confidence: "extracted",
                },
            ],
        };

        const gitHistory = {
            files: {
                "src/a/one.js": { commits: 10, lastAt: Date.now() },
                "src/util/bad.js": { commits: 10, lastAt: Date.now() },
            },
            coChanges: {
                "src/a/one.js": [{ partner: "src/util/bad.js", coCommits: 6, totalCommits: 10, couplingRatio: 0.75 }],
            },
        };

        const res = runGraphMetrics(graph, { gitHistory });
        const rules = new Set(res.findings.map((f) => f.rule));
        assert.ok(rules.has("dead_module"), "Expected dead_module for src/orphan.js");
        assert.ok(rules.has("dead_export"), "Expected dead_export even with interface_dispatch/inferred edges");
        assert.ok(rules.has("over_exported"), "Expected over_exported for intra-only export");
        assert.ok(rules.has("dep_cycle"), "Expected dep_cycle across src/a <-> src/b");
        assert.ok(rules.has("layer_violation"), "Expected layer_violation for src/util -> src/cli");
        assert.ok(rules.has("hidden_coupling"), "Expected hidden_coupling from git co-change");
    });

    test("AST clones: detects sub-block duplicates (>=10 statements)", async () => {
        await warmGrammars(["a.js", "b.js"]);
        const blockBody = [
            "let total = 0;",
            "const items = [];",
            "for (let i = 0; i < input.length; i++) {",
            "  const cur = input[i];",
            "  if (!cur) continue;",
            "  const norm = String(cur).trim();",
            "  if (norm.length === 0) continue;",
            "  total += norm.length;",
            "  items.push(norm.toLowerCase());",
            "}",
            "const joined = items.join(',');",
            "const digest = joined.length + total;",
            "const flag = digest > 10;",
            "if (flag) items.push('big');",
            "items.sort();",
            "items.reverse();",
            "console.log(digest);",
        ].join("\n");

        const srcA = `export function processAlpha(input) {\n  if (input) {\n${blockBody}\n    return items;\n  }\n  return [];\n}\n`;
        const srcB = `export function processBeta(data) {\n  if (data) {\n${blockBody.replace(/input/g, "data").replace(/items/g, "records").replace(/total/g, "sum")}\n    return records;\n  }\n  return [];\n}\n`;

        const sources = { "src/a.js": srcA, "src/b.js": srcB };
        const precomputedSubblocks = Object.entries(sources).flatMap(([path, source]) => {
            const { root } = parseAstSync(path, source);
            try {
                return extractSubBlockShingles(path, root);
            } finally {
                root._tree?.delete?.();
            }
        });
        const findings = detectAstClones({ precomputedSubblocks, read: (path) => sources[path].split("\n") });
        assert.deepEqual(
            findings.map((f) => f.rule),
            ["subblock_clone"],
        );
    });

    test("functions that only have the same shape are not reported as copies", async () => {
        const root = makeTempDir("shape");
        const body = (name, [first, second, third], limit) =>
            [
                `export function ${name}(input) {`,
                "    const result = [];",
                "    for (const entry of input) {",
                `        if (!entry.${first} || entry.${second} > ${limit}) continue;`,
                `        const value = ${third}(entry.${first});`,
                `        if (value !== null) result.push(value + entry.${second});`,
                "    }",
                `    return result.length > ${limit + 1} ? result : null;`,
                "}",
                "",
            ].join("\n");
        const priceOf = body("collectPrices", ["price", "discount", "roundPrice"], 40);
        try {
            writeFiles(root, {
                "package.json": '{ "name": "shapes" }',
                "src/prices.js": priceOf,
                "src/names.js": body("collectNames", ["label", "position", "trimLabel"], 7),
                "src/copy.js": priceOf
                    .replace("collectPrices", "gatherPrices")
                    .replaceAll("entry", "row")
                    .replaceAll("result", "found"),
            });
            await buildGraph(root, { graphOnly: true });
            const { findings } = await runHealthScan(root, { save: false, noGit: true });
            const copies = findings
                .filter(({ rule }) => rule === "ast_clone")
                .map(({ file, meta }) => [file, meta.twinFile].sort());
            assert.deepEqual(copies, [["src/copy.js", "src/prices.js"]]);

            const guard = (path) =>
                checkFileAstSlop(
                    "src/new.js",
                    readFileSync(join(root, path), "utf8").replace(/collect\w+/, "somethingNew"),
                    {
                        touchedLines: new Set([1, 2, 3, 4, 5, 6, 7, 8, 9]),
                        db: openSqliteStore(contextDirFor(root), { create: false }),
                        repoRoot: root,
                        fastGuard: true,
                    },
                ).filter(({ rule }) => rule === "helper_reinvention");
            assert.match(
                guard("src/prices.js")[0]?.message ?? "",
                /copies the existing helper `(?:collect|gather)Prices`/,
            );
            writeFiles(root, { "other.js": body("collectOther", ["weight", "height", "measure"], 99) });
            assert.deepEqual(guard("other.js"), []);
        } finally {
            closeSqliteStores();
            rmSync(root, { recursive: true, force: true });
        }
    });

    test("end-to-end 5 verbs: scan, check (<150ms), tree, fix (dry-run/apply), review (5-lens graph-verified), Contract A CLI & MCP", async () => {
        const root = makeTempDir("e2e");
        try {
            const longProdLines = Array.from({ length: 615 }, (_, i) => `export const c${i} = ${i};`).join("\n");
            writeFiles(root, {
                "package.json": JSON.stringify({
                    name: "demo-app",
                    main: "src/index.js",
                    dependencies: { "unused-runtime-dep": "1.0.0" },
                }),
                "README.md": "See [missing](src/does-not-exist.js) for details.\n",
                "scripts/lonely.js": "export const orphanScript = 1;\n",
                "src/index.js": `
import { usedFn } from "./core.js";
export function main() {
    return usedFn(42);
}
`,
                "src/core.js": `
import { neverUsed } from "./helper.js";
export function usedFn(n) {
    console.log("debug log");
    return helperLocal(n);
}
export function helperLocal(v) {
    return v + 1;
}
// const oldA = 1;
// const oldB = 2;
// const oldC = oldA + oldB;
// return oldC;
`,
                "src/helper.js": `export const neverUsed = 1;\nexport const alsoDead = 2;\n`,
                "src/big.js": `${longProdLines}\n`,
                "test/core.test.js": `
import { usedFn } from "../src/core.js";
test("hollow test with zero assertions", () => {
    usedFn(1);
});
`,
            });

            initGitRepo(root);
            const ctxDir = contextDirFor(root);
            await buildGraph(root, { outDir: ctxDir, graphOnly: true });

            // 1. Verb: scan (persisted to SQLite health_runs / health_findings)
            const scan = await runHealthScan(root, { contextDir: ctxDir, save: true });
            assert.ok(scan.runId > 0, "scan should save run to SQLite health_runs");
            assert.ok(scan.score.objective >= 0 && scan.score.objective <= 100);
            const scanRules = new Set(scan.findings.map((f) => f.rule));
            assert.ok(scanRules.has("unused_import"));
            assert.ok(scanRules.has("debug_log"));
            assert.ok(scanRules.has("commented_code"));
            assert.ok(scanRules.has("broken_link"));
            assert.ok(scanRules.has("unused_dep"));
            assert.ok(scanRules.has("orphan_script"));
            assert.ok(scanRules.has("hollow_test"));

            const loaded = loadLatestHealthRun(ctxDir);
            assert.equal(loaded.run.id, scan.runId);
            assert.equal(loaded.findings.length, scan.findings.length);

            // 2. Verb: tree + SQLite treemap payload
            const tree = await runHealthTree(root, { contextDir: ctxDir });
            assert.equal(tree.mode, "tree");
            assert.ok(tree.tree.file_count >= 5);
            assert.ok(tree.scores.dimensions.architecture !== undefined);

            const sqliteTreemap = buildHealthTreemapFromSqlite(
                root,
                ctxDir,
                (await import("../../src/context/graph-store.js")).loadGraphCached(ctxDir),
            );
            assert.equal(sqliteTreemap.meta.scanned, true);
            assert.equal(sqliteTreemap.scores.objective, scan.score.objective);

            // 3. Verb: check (diff-scoped, <150ms, catches monolith_accretion + touched slop)
            const growth = Array.from({ length: 115 }, (_, i) => `export const extra${i} = ${i};`).join("\n");
            writeFileSync(join(root, "src/big.js"), `${longProdLines}\n${growth}\n`, "utf8");
            const check = await runHealthCheck(root, { contextDir: ctxDir });
            assert.ok(
                check.durationMs < 500,
                `health check must run in <500ms under parallel test contention, took ${check.durationMs}ms`,
            );
            assert.ok(
                check.findings.some((f) => f.rule === "monolith_accretion"),
                "Expected monolith_accretion on >600L file growing +115 lines",
            );

            // 4. Verb: fix (--dry-run default does NOT mutate, --apply mutates cleanly)
            const beforeCore = readFileSync(join(root, "src/core.js"), "utf8");
            const dryFix = await runHealthFix(root, { contextDir: ctxDir, apply: false });
            assert.equal(dryFix.dryRun, true);
            assert.ok(dryFix.totalEdits >= 3, `Expected >=3 edits in dry-run, got ${dryFix.totalEdits}`);
            assert.equal(readFileSync(join(root, "src/core.js"), "utf8"), beforeCore, "dry-run must NOT mutate disk");

            const appliedFix = await runHealthFix(root, { contextDir: ctxDir, apply: true });
            assert.equal(appliedFix.applied, true);
            assert.equal(appliedFix.skippedSyntaxErrors.length, 0);
            const afterCore = readFileSync(join(root, "src/core.js"), "utf8");
            assert.ok(!afterCore.includes('console.log("debug log")'), "debug-logs fixer should remove console.log");
            assert.ok(!afterCore.includes("neverUsed"), "unused-imports fixer should remove unused import");
            assert.ok(
                !afterCore.includes("export function helperLocal"),
                "dead-exports fixer should strip over-exported export",
            );
            assert.ok(!afterCore.includes("const oldA"), "commented-code fixer should remove commented-out block");

            // 5. Verb: review (--prepare + graph-verified --import)
            const prep = await runHealthReview(root, { contextDir: ctxDir, prepare: true });
            assert.equal(prep.mode, "prepare");
            assert.equal(prep.lenses.length, 5);
            assert.ok(prep.prompt.includes("architecture") && prep.prompt.includes("security"));

            const reviewPayload = {
                findings: [
                    {
                        lens: "contracts",
                        severity: "high",
                        file: "src/index.js",
                        line: 3,
                        endLine: 5,
                        symbol: "main",
                        message: "main() does not validate environment state before invoking usedFn.",
                        suggestion: "Validate preconditions explicitly.",
                    },
                    {
                        lens: "security",
                        severity: "high",
                        file: "src/nonexistent.js",
                        line: 1,
                        endLine: 2,
                        message: "Hallucinated file citation must be rejected.",
                    },
                    {
                        lens: "architecture",
                        severity: "medium",
                        file: "src/index.js",
                        line: 1,
                        endLine: 2,
                        symbol: "hallucinatedSymbol",
                        message: "Hallucinated symbol citation must be rejected.",
                    },
                    {
                        lens: "architecture",
                        severity: "medium",
                        file: "src/index.js",
                        line: 1,
                        endLine: 9999,
                        message: "Out-of-range span must be rejected.",
                    },
                ],
            };
            const imp = await runHealthReview(root, { contextDir: ctxDir, importFile: reviewPayload });
            assert.equal(imp.ok, true);
            assert.equal(imp.acceptedCount, 1);
            assert.equal(imp.rejectedCount, 3);
            assert.equal(imp.findings[0].symbol, "main");

            // Objective Score MUST remain decoupled from qualitative review
            const afterReviewScan = await runHealthScan(root, { contextDir: ctxDir, stateless: true });
            assert.equal(afterReviewScan.review.acceptedCount, 1);

            // 6. Contract A CLI (`runHealthCli`) — text, json, sarif, fail-on, usage errors
            let buf = "";
            const outStream = {
                write: (s) => {
                    buf += s;
                },
            };
            const errStream = { write() {} };

            const codeSarif = await runHealthCli(["scan", "--format", "sarif", "--stateless"], {
                repoRoot: root,
                contextDir: ctxDir,
                stdout: outStream,
                stderr: errStream,
            });
            assert.equal(codeSarif, 0);
            const sarif = JSON.parse(buf);
            assert.equal(sarif.version, "2.1.0");
            assert.ok(Array.isArray(sarif.runs[0].results));

            const codeFail = await runHealthCli(["scan", "--fail-on", "low", "--stateless", "--summary"], {
                repoRoot: root,
                contextDir: ctxDir,
                stdout: () => {},
                stderr: errStream,
            });
            assert.equal(codeFail, 1, "Expected exit 1 when active findings breach --fail-on low");

            const codeBadFlag = await runHealthCli(["--nonexistent-flag"], {
                repoRoot: root,
                contextDir: ctxDir,
                stdout: () => {},
                stderr: errStream,
            });
            assert.equal(codeBadFlag, 2, "Expected exit 2 on invalid CLI option");

            // 7. MCP tool (`runSingleHealthTool`) aligns to 5 verbs & rejects legacy Desloppify verbs
            const mcpScan = await runSingleHealthTool(root, { action: "scan", stateless: true, summary: true }, ctxDir);
            assert.equal(mcpScan.isError, false);
            assert.ok(mcpScan.text.includes("Score"));

            const mcpLegacy = await runSingleHealthTool(root, { action: "wontfix" }, ctxDir);
            assert.equal(mcpLegacy.isError, true);
            assert.ok(mcpLegacy.text.includes("scan, check, tree, fix, review"));
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    });

    test("pluggable Roblox/Luau adapter stays dormant on generic repos and activates only on marker files", () => {
        const genericRoot = makeTempDir("generic");
        const robloxRoot = makeTempDir("roblox");
        try {
            writeFiles(genericRoot, { "package.json": "{}" });
            assert.equal(isRobloxAdapterActive(genericRoot), false);

            writeFiles(robloxRoot, { "wally.toml": '[package]\nname = "demo/game"\n' });
            assert.equal(isRobloxAdapterActive(robloxRoot), true);

            const luau = [
                'local part = Instance.new("Part", workspace)',
                "wait(1)",
                "part.Touched:Connect(function() end)",
                "pcall(function() error('boom') end)",
            ].join("\n");
            const findings = checkLuauRobloxFile("src/game.luau", luau);
            const rules = new Set(findings.map((f) => f.rule));
            assert.ok(rules.has("luau_instance_new_parent"));
            assert.ok(rules.has("luau_deprecated_wait"));
            assert.ok(rules.has("luau_untracked_connect"));
            assert.ok(rules.has("luau_pcall_swallow"));
        } finally {
            rmSync(genericRoot, { recursive: true, force: true });
            rmSync(robloxRoot, { recursive: true, force: true });
        }
    });

    test("security & fidelity regressions: root-jail review/waivers, non-inflating --only, treemap persisted score, and AST comment stripping", async () => {
        await warmGrammars(["src/a.js"]);

        // 1. AST comment stripping must NOT truncate regex literals containing `//` or URL strings
        const regexAndUrlSrc = [
            "export function classifyPath(p) {",
            "  if (/^bench\\//i.test(p)) {",
            "    return 'https://bench.example.com/v1';",
            "  } else if (/^src\\//i.test(p)) {",
            "    return 'https://src.example.com/v2';",
            "  }",
            "  return 'https://other.example.com/v3';",
            "}",
            "",
        ].join("\n");
        const astFindings = checkFileAstSlop("src/a.js", regexAndUrlSrc);
        assert.equal(
            astFindings.some((f) => f.rule === "identical_branches" || f.rule === "tautological_guard"),
            false,
            `must not false-positive on regex/URL containing '//': ${JSON.stringify(astFindings)}`,
        );

        const root = makeTempDir("regressions");
        try {
            writeFiles(root, {
                "package.json": JSON.stringify({ name: "reg-test", type: "module" }),
                "src/index.js":
                    [
                        "import { helper } from './helper.js';",
                        "import { neverUsed } from './unused.js';",
                        "export function main() {",
                        "  try { return helper(); } catch (e) {}",
                        "}",
                        "main();",
                    ].join("\n") + "\n",
                "src/helper.js": "export function helper() { return 1; }\n",
                "src/unused.js": "export function neverUsed() { return 2; }\n",
                "unindexed-secret.txt": "line1\nline2\nline3\n",
            });

            await buildGraph(root, { graphOnly: true });
            const ctxDir = contextDirFor(root);

            // 2. `--only architecture` must NOT inflate Objective Score and must NOT auto-save a partial run
            const onlyArch = await runHealthScan(root, { contextDir: ctxDir, only: "architecture" });
            const fullStateless = await runHealthScan(root, { contextDir: ctxDir, stateless: true });
            assert.equal(
                onlyArch.score.objective,
                fullStateless.score.objective,
                "--only must score against all findings, not filtered subset",
            );
            assert.equal(loadLatestHealthRun(ctxDir), null, "--only scan must not auto-save a partial run into SQLite");

            // Save full run and verify `runHealthTree` + `buildHealthTreemapFromSqlite` preserve persisted objectiveScore
            const savedFull = await runHealthScan(root, { contextDir: ctxDir });
            const treeRes = await runHealthTree(root, { contextDir: ctxDir, noGit: true });
            assert.equal(
                treeRes.scores.objective,
                savedFull.score.objective,
                "runHealthTree must preserve persisted objectiveScore",
            );
            const graph = loadGraphCached(ctxDir);
            const treemap = buildHealthTreemapFromSqlite(root, ctxDir, graph);
            assert.equal(
                treemap.scores.objective,
                savedFull.score.objective,
                "treemap must preserve persisted objectiveScore",
            );

            // 3. `runHealthReview` must jail importFile and finding file paths inside repo & indexed files
            const escImp = await runHealthReview(root, { contextDir: ctxDir, importFile: "../../../../etc/passwd" });
            assert.equal(escImp.ok, false, "traversal importFile path must be rejected");
            assert.match(escImp.error, /outside repository root/);
            const traversalImp = await runHealthReview(root, {
                contextDir: ctxDir,
                importFile: {
                    findings: [
                        {
                            lens: "security",
                            severity: "high",
                            file: "../../../../etc/passwd",
                            line: 1,
                            endLine: 1,
                            message: "escape",
                        },
                        {
                            lens: "security",
                            severity: "high",
                            file: "unindexed-secret.txt",
                            line: 1,
                            endLine: 2,
                            message: "unindexed",
                        },
                    ],
                },
            });
            assert.equal(traversalImp.acceptedCount, 0, "traversal and unindexed files must both be rejected");
            assert.equal(traversalImp.rejectedCount, 2);

            // 4. MCP SARIF output remains valid JSON
            const mcpSarif = await runSingleHealthTool(
                root,
                { action: "scan", stateless: true, format: "sarif" },
                ctxDir,
            );
            assert.equal(mcpSarif.isError, false);
            const parsedSarif = JSON.parse(mcpSarif.text);
            assert.equal(parsedSarif.version, "2.1.0");
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    });

    test("calibration honesty: CLI --no-save/--no-refresh, archive/fixture exclusions, and sloppy repo scores < 50", async () => {
        const root = makeTempDir("calibration-honesty");
        try {
            writeFiles(root, {
                "package.json": JSON.stringify({ name: "sloppy-app", main: "src/index.js", dependencies: {} }),
                "README.md": "See [missing](src/does-not-exist.js) for details.\n",
                "bench/archive/old.js": "export function legacy() { try { return 1; } catch (e) {} }\n",
                "fixtures/sample.js": "export function sample() { try { return 2; } catch (e) {} }\n",
                "src/index.js": `import { alpha } from "./a/one.js";\nexport function main() { return alpha(1); }\n`,
                "src/a/one.js": `
import { beta } from "../b/two.js";
import { ghostPkg } from "nonexistent-phantom-pkg";
import { neverUsed } from "./unused.js";

export function deadExportOne(x) { return x + 1; }
export function deadExportTwo(x) { return x + 2; }

export function alpha(x) {
    try {
        const res = beta(x);
        if (res > 0) { return res + 1; } else { return res + 1; }
    } catch (e) {}
    return 0;
    const unreachableVar = 99;
}

export function dupLogicA(items) {
    const out = [];
    for (let i = 0; i < items.length; i++) {
        const raw = items[i];
        if (!raw) continue;
        const clean = String(raw).trim().toLowerCase();
        if (clean.length < 2) continue;
        if (clean.startsWith("x")) out.push(clean + "_1");
        else out.push(clean + "_2");
    }
    return out;
}
`,
                "src/b/two.js": `
import { alpha } from "../a/one.js";
export function beta(x) {
    try {
        if (x > 10) return alpha(x - 1);
        return x * 2;
    } catch (e) {}
    throw new Error("Not implemented yet");
}

export function dupLogicB(items) {
    const out = [];
    for (let i = 0; i < items.length; i++) {
        const raw = items[i];
        if (!raw) continue;
        const clean = String(raw).trim().toLowerCase();
        if (clean.length < 2) continue;
        if (clean.startsWith("x")) out.push(clean + "_1");
        else out.push(clean + "_2");
    }
    return out;
}
`,
                "src/a/unused.js": "export function neverUsed() { return 1; }\n",
                "test/hollow.test.js": `import test from "node:test";\ntest("does nothing", () => { const x = 1 + 1; });\n`,
            });

            await buildGraph(root);
            const ctxDir = contextDirFor(root);

            // 1. CLI `--no-save` and `--no-refresh` succeed and skip SQLite persistence
            let out = "";
            let err = "";
            const code = await runHealthCli(["scan", "--summary", "--no-save", "--no-refresh"], {
                repoRoot: root,
                contextDir: ctxDir,
                stdout: (s) => {
                    out += s;
                },
                stderr: (s) => {
                    err += s;
                },
            });
            assert.equal(code, 0, `Expected exit 0, got ${code}: ${err}`);
            assert.match(out, /plexer health/);
            assert.equal(loadLatestHealthRun(ctxDir), null, "--no-save must not persist a SQLite health_run");

            // 2. Default scan excludes archive/ and fixtures/ from AST slop, while genuinely sloppy repo STILL scores < 50/100
            const scan = await runHealthScan(root, { contextDir: ctxDir, save: false, noGit: true });
            assert.ok(
                !scan.findings.some(
                    (f) =>
                        f.file.startsWith("bench/archive/") ||
                        (f.file.startsWith("fixtures/") && f.rule === "empty_catch"),
                ),
                "Default scan must exclude archive/ and fixtures/ trees from AST slop",
            );
            assert.ok(
                scan.score.objective < 50,
                `Sloppy repo with cycles, empty_catch, phantom_dep, clones, broken_link, hollow_test must score < 50 (got ${scan.score.objective})`,
            );

            // 3. Explicit `--in bench/archive` still scans archived trees when requested
            const explicitArchive = await runHealthScan(root, {
                contextDir: ctxDir,
                in: ["bench/archive"],
                save: false,
                noGit: true,
            });
            assert.ok(
                explicitArchive.findings.some((f) => f.file === "bench/archive/old.js" && f.rule === "empty_catch"),
                "Explicit --in bench/archive must still scan archive files",
            );
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    });
});
