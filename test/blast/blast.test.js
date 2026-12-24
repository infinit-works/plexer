import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";
import { blastRadius } from "../../src/blast/blast.js";
import { markdownReport, textReport } from "../../src/blast/render.js";
import { scoreBlastRisk } from "../../src/blast/risk.js";
import { contextDirFor } from "../../src/context/node-file.js";
import { buildGraph } from "../../src/graph/build.js";
import { moveFileOrDir } from "../../src/edit/move.js";
import { runHealthFix, runHealthScan } from "../../src/health/index.js";
import { loadLatestHealthRun } from "../../src/health/store.js";
import { Plexer } from "../../src/index.js";
import { callTool } from "../../src/mcp/tools.js";
import { detectBreakingContracts } from "../../src/blast/oracle/callers.js";
import { extractExportedSymbols } from "../../src/blast/oracle/exports.js";
import { formatContractBreaks, recheckContractCallers } from "../../src/blast/oracle/recheck.js";
import { createSpeculativeOracle } from "../../src/blast/oracle/speculative.js";
import { applyMultiFilePatch } from "../../src/edit/patch.js";
import { runStructuralRefactor } from "../../src/edit/refactor.js";
import { isExecSpillPath, querySpillFile } from "../../src/exec/smart-digest.js";
import { closeSqliteStores } from "../../src/storage/sqlite-store.js";
import { runImpactTests } from "../../src/test-runner/impact-test.js";
import { loadGraphCached } from "../../src/context/graph-store.js";
import { buildPostEditGuardAdvisory } from "../../src/hooks/engine/post-tool.js";
import { emptyAgySession } from "../../src/hooks/session.js";
import { isPidAlive } from "../helpers/process.js";

// Node 22 only knows the experimental spelling.
const ISOLATION_NONE = Number(process.versions.node.split(".")[0]) >= 24
    ? "--test-isolation=none" : "--experimental-test-isolation=none";

/**
 * Wave 2 tests for `health-blast-mcp`:
 * - Health precision (`dead_symbols` dynamic/CLI/hook exclusions, calibrated `monster_functions`)
 * - SQLite v4 incremental `scan-cache.json` + `--stateless` isolation
 * - `autofix` / `moveFileOrDir` pre-flight conflict & destination collision guards
 * - Blast Radius v4 risk scoring (`edge.sites`, `edge.confidence`, test coverage, layer violations)
 * - MCP session-level span dedup (`plexer_find_all`, mtime drift) & token budgets
 * - CLI host parity (`codex` -> `agents`, comma parsing), `--semantic` flags, pruned v2 `init` flags
 */
describe("blast: risk scoring, MCP dedupe and health surface", () => {
function makeTmp(prefix) {
    return mkdtempSync(join(tmpdir(), prefix));
}

describe("Wave 2: Health precision, incremental cache, Blast v4 risk, MCP dedup, & CLI parity", () => {
    it("1. detects dead internal symbols cleanly while excluding lifecycle entrypoints and flat switch dispatchers", async () => {
        const tmp = makeTmp("plexer-w2-health-");
        try {
            mkdirSync(join(tmp, "src/core"), { recursive: true });
            writeFileSync(
                join(tmp, "package.json"),
                JSON.stringify({ name: "demo", main: "src/index.js" }),
                "utf8",
            );
            writeFileSync(
                join(tmp, "src/index.js"),
                'import { flatDispatcher, liveApi } from "./core/unused.js";\nexport function main(cmd) { return flatDispatcher(cmd) + liveApi(); }\n',
                "utf8",
            );
            const flatLines = [
                'function trulyDeadHelper() {\n  const x = 1;\n  return x + 2;\n}',
                'export function liveApi() { return 99; }',
                'export function flatDispatcher(cmd) {',
                '  switch (cmd) {',
            ];
            for (let i = 0; i < 60; i++) {
                flatLines.push(`    case "c${i}": return ${i};`);
            }
            flatLines.push("    default: return -1;", "  }", "}");
            writeFileSync(join(tmp, "src/core/unused.js"), `${flatLines.join("\n")}\n`, "utf8");

            await buildGraph(tmp, { force: true });
            const scan = await runHealthScan(tmp, { stateless: true });
            const deadNames = new Set(scan.findings.filter((f) => f.rule === "dead_symbol").map((f) => f.symbol));
            assert.equal(deadNames.has("trulyDeadHelper"), true, "unreferenced internal helper must be flagged as dead_symbol");
            assert.equal(deadNames.has("liveApi"), false, "liveApi imported by main must not be flagged");
            assert.equal(
                scan.findings.some((f) => f.rule === "cognitive_complexity" && f.symbol === "flatDispatcher"),
                false,
                "flat switch dispatcher with low cognitive complexity must not trigger cognitive_complexity",
            );
        } finally {
            rmSync(tmp, { recursive: true, force: true });
        }
    });

    it("2. persists SQLite health_runs on full scan, leaves zero writes under --stateless, and honors non-inflating .plexerignore waivers", async () => {
        const tmp = makeTmp("plexer-w2-inc-");
        try {
            mkdirSync(join(tmp, "src"), { recursive: true });
            writeFileSync(
                join(tmp, "src", "app.js"),
                'export function greet() {\n    console.log("DEBUG hi");\n    return "hi";\n}\n',
                "utf8",
            );
            await buildGraph(tmp, { force: true });
            const ctxDir = contextDirFor(tmp);

            const statelessRes = await runHealthScan(tmp, { stateless: true });
            assert.equal(typeof statelessRes.score?.objective, "number");
            assert.equal(statelessRes.runId, null, "--stateless must not persist a runId");
            assert.equal(loadLatestHealthRun(ctxDir), null, "--stateless must not write SQLite health_runs");

            // Scoped `--in` scan is read-only unless `--save` is passed
            const scoped = await runHealthScan(tmp, { in: ["src/app.js"] });
            assert.equal(scoped.runId, null, "scoped --in scan must not persist without --save");

            const scan1 = await runHealthScan(tmp, { save: true });
            assert.ok(scan1.findings.some((f) => f.rule === "debug_log"));
            assert.ok(scan1.runId !== null, "saved scan must persist to SQLite health_runs");
            const latest = loadLatestHealthRun(ctxDir);
            assert.ok(latest && latest.findings.length >= 1, "SQLite health_runs must store persisted findings");

            // Adding `.plexerignore` marks findings waived WITHOUT inflating Objective Score
            writeFileSync(join(tmp, ".plexerignore"), "src/app.js\n", "utf8");
            const afterIgnore = await runHealthScan(tmp, { stateless: true });
            assert.equal(afterIgnore.findings.filter((f) => !f.waived).length, 0);
            assert.ok(afterIgnore.score.waivedCount > 0, ".plexerignore must mark findings as waived");
            assert.equal(
                afterIgnore.score.objective,
                scan1.score.objective,
                "waivers must never inflate the deterministic Objective Score",
            );
        } finally {
            rmSync(tmp, { recursive: true, force: true });
        }
    });

    it("3. enforces AST autofix syntax-safety on conflict markers and moveFileOrDir destination collision preflight", async () => {
        const tmp = makeTmp("plexer-w2-preflight-");
        try {
            mkdirSync(join(tmp, "src"), { recursive: true });
            writeFileSync(
                join(tmp, "src", "conflict.js"),
                '<<<<<<< HEAD\nconsole.log("DEBUG old");\n=======\nconsole.log("DEBUG new");\n>>>>>>> main\n',
                "utf8",
            );
            writeFileSync(join(tmp, "src", "target.js"), "export const v = 1;\n", "utf8");
            writeFileSync(join(tmp, "src", "existing.js"), "export const v = 2;\n", "utf8");

            await buildGraph(tmp, { force: true });
            const fixRes = await runHealthFix(tmp, { rule: "debug-logs", apply: true });
            assert.equal(fixRes.filesChanged, 0, "autofix must not mutate files containing merge conflict markers");
            assert.ok(readFileSync(join(tmp, "src", "conflict.js"), "utf8").includes("<<<<<<< HEAD"));

            const graph = {
                nodes: [
                    { id: "file:src/target.js", kind: "file", path: "src/target.js", name: "target.js" },
                    { id: "file:src/existing.js", kind: "file", path: "src/existing.js", name: "existing.js" },
                ],
                edges: [],
            };
            assert.throws(
                () => moveFileOrDir(tmp, graph, "src/target.js", "src/existing.js", { rebuildGraph: false }),
                /destination.*already exists/i,
            );
        } finally {
            rmSync(tmp, { recursive: true, force: true });
        }
    });

    it("4. computes Blast Radius v4 risk from AST edge sites, confidence, and test gaps and renders risk lines", () => {
        const graph = {
            nodes: [
                { id: "file:src/core.js", kind: "file", path: "src/core.js", name: "core.js" },
                { id: "sym:compute", kind: "function", path: "src/core.js", name: "compute", exported: true, span: "L1-L4" },
                { id: "file:src/service.js", kind: "file", path: "src/service.js", name: "service.js" },
                { id: "sym:handle", kind: "function", path: "src/service.js", name: "handle", exported: true, span: "L1-L10" },
                { id: "file:src/worker.js", kind: "file", path: "src/worker.js", name: "worker.js" },
                { id: "sym:job", kind: "function", path: "src/worker.js", name: "job", exported: true, span: "L1-L10" },
            ],
            edges: [
                { source: "sym:handle", target: "sym:compute", relation: "calls", confidence: "extracted", sites: [{ line: 3 }, { line: 5 }, { line: 8 }] },
                { source: "sym:job", target: "sym:compute", relation: "calls", confidence: "inferred", sites: [{ line: 4 }] },
            ],
        };
        const res = blastRadius(graph, [{ path: "src/core.js", status: "modified", ranges: [{ start: 2, end: 2 }] }]);
        const handleHit = res.impacted.find((h) => h.id === "sym:handle");
        assert.equal(handleHit?.siteCount, 3);
        assert.equal(handleHit?.confidence, "extracted");
        assert.ok(res.risk);
        assert.equal(res.risk.siteCount, 4);
        assert.equal(res.risk.untestedAreas, 1);
        assert.ok(res.risk.score > 0);
        assert.match(markdownReport(res), /\bRisk:\s+\*\*(LOW|MEDIUM|HIGH|CRITICAL)\*\*/);
        assert.match(textReport(res), /risk:\s+(low|medium|high|critical)/);

        const highRisk = scoreBlastRisk({
            changed: [{ path: "src/core.js" }],
            impacted: Array.from({ length: 12 }, (_, idx) => ({
                id: `s${idx}`, path: `src/m${idx}.js`, depth: 1, siteCount: 4, confidence: "extracted",
            })),
            areas: [{ tests: "none", behavioural: 2 }],
            layerViolations: [{ sourceFile: "a", targetFile: "b" }],
            coChanges: [{ source: "src/core.js", partner: "src/other.js" }],
        });
        assert.ok(highRisk.score >= 60);
        assert.ok(highRisk.level === "high" || highRisk.level === "critical");

        // Plain graph without `_inEdges` must still link symbol_call, module_import, and 1-hop barrel tests
        const makeBarrelGraph = (barrelPath, barrelTestPath) => ({
            nodes: [
                { id: "file:src/leaf.js", kind: "file", path: "src/leaf.js", name: "leaf.js" },
                { id: "sym:leafFn", kind: "function", path: "src/leaf.js", name: "leafFn", exported: true, span: "L1-L3" },
                { id: `file:${barrelPath}`, kind: "file", path: barrelPath, name: barrelPath.split("/").pop() },
                { id: "file:test/sym-only.test.js", kind: "file", path: "test/sym-only.test.js", name: "sym-only.test.js" },
                { id: "sym:testSym", kind: "function", path: "test/sym-only.test.js", name: "testSym", span: "L1-L4" },
                { id: `file:${barrelTestPath}`, kind: "file", path: barrelTestPath, name: barrelTestPath.split("/").pop() },
            ],
            edges: [
                { source: `file:${barrelPath}`, target: "file:src/leaf.js", relation: "imports" },
                { source: `file:${barrelTestPath}`, target: `file:${barrelPath}`, relation: "imports" },
                { source: "sym:testSym", target: "sym:leafFn", relation: "calls" },
            ],
        });
        const changedLeaf = [{ path: "src/leaf.js", status: "modified", ranges: [{ start: 2, end: 2 }] }];
        const plainRes = blastRadius(makeBarrelGraph("src/index.js", "test/index.test.js"), changedLeaf);
        assert.deepEqual(plainRes.areas[0]?.testFiles, ["test/index.test.js", "test/sym-only.test.js"]);
        assert.equal(plainRes.areas[0]?.tests, "stale");
        // Only real barrel files (index/mod/__init__) forward their importers' tests; an arbitrary
        // intermediate module does not make its unrelated test a coupled test of the leaf.
        const nonBarrelRes = blastRadius(makeBarrelGraph("src/barrel.js", "test/barrel.test.js"), changedLeaf);
        assert.deepEqual(nonBarrelRes.areas[0]?.testFiles, ["test/sym-only.test.js"]);
    });

    it("5. deduplicates repeated plexer_find_all context spans in MCP session and invalidates on mtime drift", async () => {
        const tmp = makeTmp("plexer-w2-mcp-");
        try {
            mkdirSync(join(tmp, "src"), { recursive: true });
            const serviceLines = [
                'export function processTokenFlow(user) {',
                '    const step1 = user?.id ?? "anon";',
                ...Array.from({ length: 16 }, (_, idx) => `    const pad${idx} = ${idx};`),
                '    return `${step1}:${pad0}:${pad15}`;',
                '}',
            ];
            const servicePath = join(tmp, "src", "service.js");
            writeFileSync(servicePath, `${serviceLines.join("\n")}\n`, "utf8");
            await buildGraph(tmp, { force: true });

            const sessionState = { roots: [tmp] };
            const r1 = await callTool(tmp, "plexer_find_all", { pattern: "processTokenFlow" }, undefined, sessionState);
            assert.equal(r1.isError, false);
            assert.match(r1.text, /const step1/);
            assert.ok(sessionState.seenSpans["src/service.js"]?.length > 0, "find_all must record shown context spans");

            // find_all only records the preview lines it actually showed
            const [[seenStart, seenEnd]] = sessionState.seenSpans["src/service.js"];
            assert.equal(seenStart, 1);
            assert.ok(seenEnd < 20, `find_all preview must not mark unseen lines as seen (got L1-L${seenEnd})`);
            const rSeen = await callTool(tmp, "plexer_read", { spans: `src/service.js:L1-L${seenEnd}` }, undefined, sessionState);
            assert.equal(rSeen.isError, false);
            assert.match(rSeen.text, new RegExp(`\\[seen: src/service\\.js:L1-L${seenEnd}`));
            // A wider read still shows the never-seen lines, then dedupes on the repeat
            const rFirstFull = await callTool(tmp, "plexer_read", { spans: "src/service.js:L1-L20" }, undefined, sessionState);
            assert.doesNotMatch(rFirstFull.text, /\[seen:/);
            assert.match(rFirstFull.text, /const pad15 = 15;/);

            // Second read of overlapping span should hit seen deduplication
            const rRead = await callTool(tmp, "plexer_read", { spans: "src/service.js:L1-L20" }, undefined, sessionState);
            assert.equal(rRead.isError, false);
            assert.match(rRead.text, /\[seen: src\/service\.js:L1-L\d+/);

            // Bump mtime externally -> next call must invalidate seenSpans for the modified file
            const future = new Date(Date.now() + 10_000);
            utimesSync(servicePath, future, future);
            const rAfterEdit = await callTool(tmp, "plexer_read", { spans: "src/service.js:L1-L20" }, undefined, sessionState);
            assert.equal(rAfterEdit.isError, false);
            assert.doesNotMatch(rAfterEdit.text, /\[seen:/);
            assert.match(rAfterEdit.text, /processTokenFlow/);
        } finally {
            rmSync(tmp, { recursive: true, force: true });
        }
    });

    it("6. aligns CLI host aliases (codex -> agents), --semantic flags, and pruned v2 init flags", async () => {
        const tmp = makeTmp("plexer-w2-cli-");
        try {
            mkdirSync(join(tmp, "src"), { recursive: true });
            writeFileSync(join(tmp, "src", "alpha.js"), "export function alphaService() { return 1; }\n", "utf8");
            const bin = join(process.cwd(), "bin", "plexer.js");

            const initDry = execFileSync(
                "node",
                [bin, "init", tmp, "--dry-run", "--no-global", "--agents", "codex,gemini,cursor,opencode,copilot,windsurf"],
                { encoding: "utf8" },
            );
            assert.match(initDry, /^agents:/m);
            assert.match(initDry, /^gemini:/m);
            assert.match(initDry, /^cursor:/m);

            assert.throws(
                () => execFileSync("node", [bin, "init", tmp, "--dry-run", "--agents", "bogus-host"], { encoding: "utf8", stdio: "pipe" }),
            );
            assert.throws(
                () => execFileSync("node", [bin, "init", tmp, "--no-agents"], { encoding: "utf8", stdio: "pipe" }),
            );
            assert.throws(
                () => execFileSync("node", [bin, "init", tmp, "-y"], { encoding: "utf8", stdio: "pipe" }),
            );

            const buildOut = execFileSync("node", [bin, "build", tmp, "--semantic"], { encoding: "utf8" });
            assert.match(buildOut, /wiring:/);
            const askOut = execFileSync("node", [bin, "ask", "alphaService", tmp, "--semantic", "--semantic-model", "mini", "--no-refresh"], { encoding: "utf8" });
            assert.match(askOut, /alphaService/);

            const px = new Plexer();
            const sdkRes = await px.graph(tmp, { semantic: true });
            assert.ok(sdkRes.nodes >= 2);
        } finally {
            rmSync(tmp, { recursive: true, force: true });
        }
    });
});
});

describe("blast: edit-blast review fixes", () => {
const REPO_ROOT = resolve(import.meta.dirname, "..", "..");

function sleep(ms) {
    return new Promise((r) => setTimeout(r, ms));
}

function makeTempRepo(files, prefix = "plexer-w2-") {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    for (const [rel, content] of Object.entries(files)) {
        const full = join(dir, rel);
        mkdirSync(join(full, ".."), { recursive: true });
        writeFileSync(full, content, "utf8");
    }
    return dir;
}

async function waitForCondition(fn, timeoutMs = 4000, stepMs = 40) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (fn()) return true;
        await sleep(stepMs);
    }
    return Boolean(fn());
}

describe("Worker 2 Review Fixes — Blast, Edit, Exec, LSP & Test-Runner", () => {
    it("#3: split-file --overwrite preserves existing destination file on rollback instead of deleting it", async (t) => {
        const existingContent = "export const KEEP_EXISTING = 42;\n";
        const repo = makeTempRepo({
            "package.json": JSON.stringify({ name: "split-rb", type: "module", scripts: { test: "node --test" } }),
            "src/a.js": [
                "export function stayFn(x) {",
                "    return x + 1;",
                "}",
                "",
                "export function movedFn(x) {",
                "    return x * 2;",
                "}",
                "",
            ].join("\n"),
            "src/existing.js": existingContent,
            "test/a.test.js": [
                'import test from "node:test";',
                'import assert from "node:assert/strict";',
                'import { stayFn } from "../src/a.js";',
                'test("intentional failure to force rollback", () => {',
                "    assert.equal(stayFn(1), 999);",
                "});",
                "",
            ].join("\n"),
        });
        t.after(() => {
            closeSqliteStores(repo);
            rmSync(repo, { recursive: true, force: true });
        });

        await buildGraph(repo, { quiet: true });

        // Dry-run should mark existing overwrite target with isNewFile omitted and original before text
        const dry = await runStructuralRefactor(repo, "split-file", ["src/a.js"], {
            to: "src/existing.js",
            symbols: "movedFn",
            overwrite: true,
            apply: false,
        });
        assert.equal(dry.ok, true);
        const dstPlan = dry.plannedEdits.find((e) => e.file === "src/existing.js");
        assert.ok(dstPlan);
        assert.equal(dstPlan.isNewFile, undefined);
        assert.equal(dstPlan.before, existingContent);

        // Apply with failing test + rollbackOnFail must restore original src/existing.js instead of unlinking it
        const res = await runStructuralRefactor(repo, "split-file", ["src/a.js"], {
            to: "src/existing.js",
            symbols: "movedFn",
            overwrite: true,
            apply: true,
            test: true,
            rollbackOnFail: true,
        });
        assert.equal(res.ok, false);
        assert.equal(res.rolledBack, true);
        assert.equal(existsSync(join(repo, "src/existing.js")), true, "overwritten destination file must not be deleted on rollback");
        assert.equal(readFileSync(join(repo, "src/existing.js"), "utf8"), existingContent);
    });

    it("#4: createSpeculativeOracle forwards TypeError/ReferenceError to onError without unhandled rejection", async () => {
        const unhandled = [];
        const onUnhandled = (reason) => unhandled.push(reason);
        process.on("unhandledRejection", onUnhandled);
        try {
            const seenErrors = [];
            const oracle = createSpeculativeOracle({
                debounceMs: 5,
                computeFn: async (_root, editGen) => {
                    if (editGen === 1) throw new TypeError("sync-or-async type boom");
                    if (editGen === 2) throw new ReferenceError("ref boom");
                    return { blastSummary: "ok" };
                },
                onError: (err, meta) => {
                    seenErrors.push({ err, meta });
                    if (meta?.editGen === 2) throw new Error("reporter itself failed");
                },
            });

            oracle.scheduleWarm("/tmp/spec-err-repo", 1, "rev-1");
            await sleep(50);
            oracle.scheduleWarm("/tmp/spec-err-repo", 2, "rev-2");
            await sleep(50);
            oracle.scheduleWarm("/tmp/spec-err-repo", 3, "rev-3");
            await sleep(50);

            assert.equal(unhandled.length, 0, "speculative oracle must never trigger unhandledRejection");
            assert.equal(seenErrors.length, 2);
            assert.ok(seenErrors[0].err instanceof TypeError);
            assert.equal(seenErrors[0].meta.editGen, 1);
            assert.ok(seenErrors[1].err instanceof ReferenceError);
            assert.equal(seenErrors[1].meta.editGen, 2);
            assert.equal(oracle.getCached("/tmp/spec-err-repo", 3, "rev-3")?.blastSummary, "ok");
            oracle.clear();
        } finally {
            process.off("unhandledRejection", onUnhandled);
        }
    });

    it("#12: impact-test kills orphaned grandchild process groups after leader exit and leaks zero process listeners", { skip: process.platform === "win32" }, async (t) => {
        const pidFile = join(tmpdir(), `plexer-w2-grandchild-${process.pid}-${Date.now()}.pid`);
        const repo = makeTempRepo({
            "package.json": JSON.stringify({ name: "orphan-test", type: "module", scripts: { test: `node --test ${ISOLATION_NONE}` } }),
            "src/mod.js": "export const val = 1;\n",
            "test/orphan.test.js": [
                'import test from "node:test";',
                'import { spawn } from "node:child_process";',
                'import { writeFileSync } from "node:fs";',
                'import { val } from "../src/mod.js";',
                'test("spawns inheriting grandchild", () => {',
                `    const gc = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: "inherit" });`,
                `    writeFileSync(${JSON.stringify(pidFile)}, String(gc.pid), "utf8");`,
                "    gc.unref();",
                "    if (val !== 1) throw new Error('bad');",
                "});",
                "",
            ].join("\n"),
        });
        t.after(() => {
            try {
                if (existsSync(pidFile)) {
                    const gcPid = Number(readFileSync(pidFile, "utf8").trim());
                    if (gcPid > 0) try { process.kill(gcPid, "SIGKILL"); } catch { /* already gone */ }
                }
            } catch { /* ignore */ }
            rmSync(pidFile, { force: true });
            closeSqliteStores(repo);
            rmSync(repo, { recursive: true, force: true });
        });

        await buildGraph(repo, { quiet: true });

        const exitBefore = process.listenerCount("exit");
        const sigIntBefore = process.listenerCount("SIGINT");
        const sigTermBefore = process.listenerCount("SIGTERM");

        const res = await runImpactTests(repo, {
            targets: ["src/mod.js"],
            timeoutMs: 10000,
        });

        assert.equal(res.ok, true);
        assert.equal(process.listenerCount("exit"), exitBefore, "exit listener must be removed on close");
        assert.equal(process.listenerCount("SIGINT"), sigIntBefore, "SIGINT listener must be removed on close");
        assert.equal(process.listenerCount("SIGTERM"), sigTermBefore, "SIGTERM listener must be removed on close");

        assert.equal(existsSync(pidFile), true, "grandchild PID file must have been written");
        const gcPid = Number(readFileSync(pidFile, "utf8").trim());
        assert.ok(gcPid > 0);
        const killed = await waitForCondition(() => !isPidAlive(gcPid), 3000);
        assert.equal(killed, true, `orphaned grandchild pid=${gcPid} must be terminated by killProcessGroup`);
    });

    it("#12b: impact-test terminates detached child group when parent receives SIGTERM", { skip: process.platform === "win32" }, async (t) => {
        const pidFile = join(tmpdir(), `plexer-w2-sigterm-${process.pid}-${Date.now()}.pid`);
        const repo = makeTempRepo({
            "package.json": JSON.stringify({ name: "sigterm-test", type: "module", scripts: { test: "node --test" } }),
            "src/slow.js": "export const slow = true;\n",
            "test/slow.test.js": [
                'import test from "node:test";',
                'import { writeFileSync } from "node:fs";',
                'import { slow } from "../src/slow.js";',
                'test("sleeps until parent is killed", async () => {',
                `    writeFileSync(${JSON.stringify(pidFile)}, String(process.pid), "utf8");`,
                "    if (!slow) throw new Error('bad');",
                "    await new Promise((r) => setTimeout(r, 30000));",
                "});",
                "",
            ].join("\n"),
        });
        t.after(() => {
            try {
                if (existsSync(pidFile)) {
                    const childPid = Number(readFileSync(pidFile, "utf8").trim());
                    if (childPid > 0) try { process.kill(childPid, "SIGKILL"); } catch { /* already gone */ }
                }
            } catch { /* ignore */ }
            rmSync(pidFile, { force: true });
            closeSqliteStores(repo);
            rmSync(repo, { recursive: true, force: true });
        });

        await buildGraph(repo, { quiet: true });

        const driver = [
            `import { runImpactTests } from ${JSON.stringify(join(REPO_ROOT, "src/test-runner/impact-test.js"))};`,
            `await runImpactTests(${JSON.stringify(repo)}, { targets: ["src/slow.js"], timeoutMs: 30000 });`,
        ].join("\n");

        const parent = spawn(process.execPath, ["--input-type=module", "-e", driver], {
            cwd: REPO_ROOT,
            env: { ...process.env, PLEXER_NO_DAEMON: "1" },
            stdio: "ignore",
        });

        const wrotePid = await waitForCondition(() => existsSync(pidFile), 5000);
        assert.equal(wrotePid, true, "detached test runner should write its PID");
        const childPid = Number(readFileSync(pidFile, "utf8").trim());
        assert.ok(childPid > 0);
        assert.equal(isPidAlive(childPid), true);

        const parentExited = new Promise((r) => parent.once("exit", (code, sig) => r({ code, sig })));
        parent.kill("SIGTERM");
        await parentExited;

        const childDead = await waitForCondition(() => !isPidAlive(childPid), 3000);
        assert.equal(childDead, true, `detached test process pid=${childPid} must not survive parent SIGTERM`);
    });

    it("#22: moveFileOrDir pushes backup only after atomic rename and rolls back prior files atomically", {
        skip: process.platform === "win32" || (typeof process.getuid === "function" && process.getuid() === 0),
    }, async (t) => {
        const imp1Before = 'import { helper } from "./target.js";\nexport const a = helper();\n';
        const imp2Before = 'import { helper } from "../target.js";\nexport const b = helper();\n';
        const repo = makeTempRepo({
            "src/target.js": "export function helper() { return 7; }\n",
            "src/imp1.js": imp1Before,
            "src/locked/imp2.js": imp2Before,
        });
        const lockedDir = join(repo, "src/locked");
        t.after(() => {
            try { chmodSync(lockedDir, 0o755); } catch { /* ignore */ }
            closeSqliteStores(repo);
            rmSync(repo, { recursive: true, force: true });
        });

        await buildGraph(repo, { quiet: true });
        chmodSync(lockedDir, 0o555);

        let caught = null;
        try {
            await moveFileOrDir(repo, "src/target.js", "src/moved/target.js", { apply: true });
        } catch (err) {
            caught = err;
        }
        chmodSync(lockedDir, 0o755);

        assert.ok(caught, "moveFileOrDir must fail when second importer directory is read-only");
        assert.equal(caught.rollbackErrors, undefined, "untouched importer in read-only dir must not be in writtenBackups or cause rollbackErrors");
        assert.equal(existsSync(join(repo, "src/target.js")), true, "moved file must be restored");
        assert.equal(readFileSync(join(repo, "src/imp1.js"), "utf8"), imp1Before, "first importer must be rolled back");
        assert.equal(readFileSync(join(repo, "src/locked/imp2.js"), "utf8"), imp2Before, "second importer must remain intact");

        const leftovers = [
            ...readdirSync(join(repo, "src")),
            ...readdirSync(lockedDir),
        ].filter((name) => name.includes(".plexer-"));
        assert.deepEqual(leftovers, [], "atomic move/rollback must leave no orphan temp files");
    });

    it("#23: runPatchImpactTests notifies warm lspPool with beforeText when rolling back after test failure", async (t) => {
        const beforeCode = "export function add(a, b) {\n    return a + b;\n}\n";
        const repo = makeTempRepo({
            "package.json": JSON.stringify({ name: "patch-lsp-rb", type: "module", scripts: { test: "node --test" } }),
            "src/calc.js": beforeCode,
            "test/calc.test.js": [
                'import test from "node:test";',
                'import assert from "node:assert/strict";',
                'import { add } from "../src/calc.js";',
                'test("adds two numbers", () => {',
                "    assert.equal(add(2, 3), 5);",
                "});",
                "",
            ].join("\n"),
        });
        t.after(() => {
            closeSqliteStores(repo);
            rmSync(repo, { recursive: true, force: true });
        });

        await buildGraph(repo, { quiet: true });

        const notifications = [];
        const mockLspPool = {
            notifyFileChanged(absRoot, rel, text, notifyOpts) {
                notifications.push({ absRoot, rel, text, opts: notifyOpts });
                return { warm: true };
            },
            getCachedDiagnostics() {
                return { diagnostics: [] };
            },
            async runDiagnostics() {
                return { diagnostics: [] };
            },
        };

        const res = await applyMultiFilePatch(
            repo,
            [{ file: "src/calc.js", find: "return a + b;", replace: "return a - b;" }],
            { test: true, rollbackOnFail: true, lspPool: mockLspPool },
        );

        assert.equal(res.ok, false);
        assert.equal(res.testsFailed, true);
        assert.equal(res.rolledBack, true);
        assert.equal(readFileSync(join(repo, "src/calc.js"), "utf8"), beforeCode);

        const calcCalls = notifications.filter((n) => n.rel === "src/calc.js");
        assert.ok(calcCalls.length >= 2, "expected post-edit notification followed by rollback notification");
        const last = calcCalls[calcCalls.length - 1];
        assert.equal(last.text, beforeCode, "last LSP notification after rollback must restore beforeText");
        assert.deepEqual(last.opts, { save: true });
    });

    it("#24: rewriteImporterForSplit skips comments/template literals and preserves CRLF line endings", async (t) => {
        const callerCrlf = [
            "import { stayFn, movedFn } from './mod.js';",
            "/*",
            "import { movedFn } from './mod.js';",
            "const { movedFn } = require('./mod.js');",
            "*/",
            "const example = `",
            "import { movedFn } from './mod.js';",
            "const { movedFn } = require('./mod.js');",
            "`;",
            "const { stayFn: s2, movedFn: m2 } = require('./mod.js');",
            "export const out = [stayFn(), movedFn(), s2, m2, example];",
            "",
        ].join("\r\n");

        const repo = makeTempRepo({
            "src/mod.js": [
                "export function stayFn() { return 1; }",
                "export function movedFn() { return 2; }",
                "",
            ].join("\r\n"),
            "src/caller.js": callerCrlf,
        });
        t.after(() => {
            closeSqliteStores(repo);
            rmSync(repo, { recursive: true, force: true });
        });

        await buildGraph(repo, { quiet: true });

        const res = await runStructuralRefactor(repo, "split-file", ["src/mod.js"], {
            to: "src/moved.js",
            symbols: "movedFn",
            apply: true,
        });
        assert.equal(res.ok, true, res.error || "split-file should succeed");

        const afterCaller = readFileSync(join(repo, "src/caller.js"), "utf8");
        // 1. Real ESM and CJS imports were rewritten
        assert.ok(afterCaller.includes("import { stayFn } from './mod.js';\r\nimport { movedFn } from './moved.js';\r\n"));
        assert.ok(afterCaller.includes("const { stayFn: s2 } = require('./mod.js');\r\nconst { movedFn: m2 } = require('./moved.js');\r\n"));

        // 2. Block comment and template literal imports were NOT rewritten
        assert.ok(afterCaller.includes("/*\r\nimport { movedFn } from './mod.js';\r\nconst { movedFn } = require('./mod.js');\r\n*/"));
        assert.ok(afterCaller.includes("const example = `\r\nimport { movedFn } from './mod.js';\r\nconst { movedFn } = require('./mod.js');\r\n`;"));

        // 3. Zero lone LF characters (strictly CRLF)
        const loneLf = afterCaller.replace(/\r\n/g, "").includes("\n");
        assert.equal(loneLf, false, "caller.js must preserve CRLF without introducing bare LF");
    });

    it("Q1 & Q4: verified-fixes references removed from exec/test-runner and contract-oracle barrel deleted", () => {
        const execRunSrc = readFileSync(join(REPO_ROOT, "src/exec/run.js"), "utf8");
        const impactTestSrc = readFileSync(join(REPO_ROOT, "src/test-runner/impact-test.js"), "utf8");
        assert.equal(execRunSrc.includes("verified-fixes"), false);
        assert.equal(impactTestSrc.includes("verified-fixes"), false);

        assert.equal(existsSync(join(REPO_ROOT, "src/blast/contract-oracle.js")), false, "barrel src/blast/contract-oracle.js must be deleted");
        assert.equal(typeof extractExportedSymbols, "function");
        assert.equal(typeof detectBreakingContracts, "function");
        assert.equal(typeof recheckContractCallers, "function");
        assert.equal(typeof formatContractBreaks, "function");
        assert.equal(typeof createSpeculativeOracle, "function");
    });

    it("Q5: smart-digest enforces O_NOFOLLOW and POSIX same-UID ownership on plexer-exec-logs-* parent dir", { skip: process.platform === "win32" }, (t) => {
        const spillDir = mkdtempSync(join(tmpdir(), "plexer-exec-logs-q5-"));
        const symParent = join(tmpdir(), `plexer-exec-logs-q5-sym-${process.pid}-${Date.now()}`);
        t.after(() => {
            rmSync(symParent, { force: true });
            rmSync(spillDir, { recursive: true, force: true });
        });

        const realLog = join(spillDir, "exec-real.log");
        const symLog = join(spillDir, "exec-sym.log");
        writeFileSync(realLog, "line 1\nline 2\n", "utf8");
        symlinkSync(realLog, symLog);
        symlinkSync(spillDir, symParent);

        // Legitimate same-UID regular file works
        assert.equal(isExecSpillPath(realLog), true);
        const okRead = querySpillFile(realLog, { startLine: 1, endLine: 2 });
        assert.equal(okRead.ok, true);
        assert.match(okRead.text, /L1: line 1/);

        // Symlink inside the same spill dir is rejected by isExecSpillPath AND O_NOFOLLOW in querySpillFile
        assert.equal(isExecSpillPath(symLog), false);
        const symRead = querySpillFile(symLog);
        assert.equal(symRead.ok, false);

        // Symlinked plexer-exec-logs-* parent directory is rejected
        const viaSymParent = join(symParent, "exec-real.log");
        assert.equal(isExecSpillPath(viaSymParent), false);
        assert.equal(querySpillFile(viaSymParent).ok, false);

        // Different-UID parent directory check on POSIX
        if (typeof process.getuid === "function") {
            const wrongUid = process.getuid() + 1;
            assert.equal(isExecSpillPath(realLog, { expectedUid: wrongUid }), false);
            assert.equal(querySpillFile(realLog, { expectedUid: wrongUid }).ok, false);
        }
    });
});
});

describe("blast: drift oracle", () => {
function makeTempRepo(prefix = 'plexer-p2-oracle-') {
    return mkdtempSync(join(tmpdir(), prefix));
}

function sleep(ms) {
    return new Promise((r) => setTimeout(r, ms));
}

describe('Pillar 2: Zero-FP Breaking-Contract Oracle', () => {
    it('detects removed exported function backed by verified live caller and import with exact file:L#', async () => {
        const repo = makeTempRepo();
        try {
            mkdirSync(join(repo, 'src'), { recursive: true });
            const before = [
                'export function computeTax(amount) {',
                '  return amount * 0.08;',
                '}',
                'export function keepAlive(x) {',
                '  return x;',
                '}',
                '',
            ].join('\n');
            const callerA = [
                'import { computeTax, keepAlive } from "./tax.js";',
                'export function checkout(total) {',
                '  return keepAlive(total) + computeTax(total);',
                '}',
                '',
            ].join('\n');
            const callerB = [
                'import { computeTax } from "./tax.js";',
                'export const taxFn = computeTax;',
                '',
            ].join('\n');
            const callerImportOnly = [
                'import { computeTax } from "./tax.js";',
                'export const ok = 1;',
                '',
            ].join('\n');
            writeFileSync(join(repo, 'src', 'tax.js'), before);
            writeFileSync(join(repo, 'src', 'checkout.js'), callerA);
            writeFileSync(join(repo, 'src', 'rebind.js'), callerB);
            writeFileSync(join(repo, 'src', 'import-only.js'), callerImportOnly);
            await buildGraph(repo);
            const graph = loadGraphCached(contextDirFor(repo));

            const after = [
                'export function keepAlive(x) {',
                '  return x;',
                '}',
                '',
            ].join('\n');

            const findings = detectBreakingContracts(repo, 'src/tax.js', before, after, graph);
            assert.equal(findings.length, 1);
            assert.equal(findings[0].kind, 'removed_export');
            assert.equal(findings[0].symbol, 'computeTax');
            assert.ok(
                findings[0].callers.some((c) => c.file === 'src/checkout.js' && (c.line === 3 || c.line === 1)),
                `expected src/checkout.js caller, got ${JSON.stringify(findings[0].callers)}`,
            );
            assert.ok(
                findings[0].callers.some((c) => c.file === 'src/rebind.js' && (c.line === 2 || c.line === 1)),
                `expected src/rebind.js caller, got ${JSON.stringify(findings[0].callers)}`,
            );
            assert.ok(
                findings[0].callers.some((c) => c.file === 'src/import-only.js' && c.line === 1),
                `expected src/import-only.js:L1 import-only caller, got ${JSON.stringify(findings[0].callers)}`,
            );

            const formatted = formatContractBreaks(findings, { maxBytes: 420 });
            assert.ok(formatted, 'expected formatted contract break');
            assert.ok(formatted.startsWith('⚠ contract break: computeTax (removed export) -> '));
            assert.ok(formatted.includes('src/checkout.js:L'));
            assert.ok(Buffer.byteLength(formatted, 'utf8') <= 420);
        } finally {
            rmSync(repo, { recursive: true, force: true });
        }
    });

    it('detects required parameter arity increase on exported functions, arrows, and aliased imports', async () => {
        const repo = makeTempRepo();
        try {
            mkdirSync(join(repo, 'src'), { recursive: true });
            const before = 'export function foo(a) {\n  return a * 2;\n}\nexport const scale = (x) => x * 10;\n';
            const caller = [
                'import { foo, scale as mult } from "./mod.js";',
                'export function run() {',
                '  const ok = foo(1, 2);',
                '  const bad = foo(1);',
                '  const scaled = mult(5);',
                '  return ok + bad + scaled;',
                '}',
                '',
            ].join('\n');
            writeFileSync(join(repo, 'src', 'mod.js'), before);
            writeFileSync(join(repo, 'src', 'app.js'), caller);
            await buildGraph(repo);
            const graph = loadGraphCached(contextDirFor(repo));

            const after = 'export function foo(a, b) {\n  return a * b;\n}\nexport const scale = (x, factor) => x * factor;\n';
            const findings = detectBreakingContracts(repo, 'src/mod.js', before, after, graph);
            assert.equal(findings.length, 2);
            const fooF = findings.find((f) => f.symbol === 'foo');
            const scaleF = findings.find((f) => f.symbol === 'scale');
            assert.equal(fooF?.kind, 'arity_break');
            assert.equal(fooF?.beforeMinArgs, 1);
            assert.equal(fooF?.afterMinArgs, 2);
            assert.deepEqual(fooF?.callers, [
                { file: 'src/app.js', line: 4, observedArgs: 1, requiredArgs: 2 },
            ]);
            assert.equal(scaleF?.kind, 'arity_break');
            assert.deepEqual(scaleF?.callers, [
                { file: 'src/app.js', line: 5, observedArgs: 1, requiredArgs: 2 },
            ]);

            const formatted = formatContractBreaks(findings);
            assert.ok(formatted.includes('⚠ contract break: foo (needs 2 args, got 1) -> src/app.js:L4'));
            assert.ok(formatted.includes('⚠ contract break: scale (needs 2 args, got 1) -> src/app.js:L5'));
        } finally {
            rmSync(repo, { recursive: true, force: true });
        }
    });

    it('Zero-FP: adding optional/default params or rest params emits 0 findings', async () => {
        const repo = makeTempRepo();
        try {
            mkdirSync(join(repo, 'src'), { recursive: true });
            const beforeTs = 'export function calc(a: number): number {\n  return a;\n}\n';
            const callerTs = [
                'import { calc } from "./calc.ts";',
                'export function main() {',
                '  return calc(42);',
                '}',
                '',
            ].join('\n');
            writeFileSync(join(repo, 'src', 'calc.ts'), beforeTs);
            writeFileSync(join(repo, 'src', 'main.ts'), callerTs);
            await buildGraph(repo);
            const graph = loadGraphCached(contextDirFor(repo));

            // 1. Default param
            const afterDefault = 'export function calc(a: number, b = 2): number {\n  return a + b;\n}\n';
            assert.deepEqual(detectBreakingContracts(repo, 'src/calc.ts', beforeTs, afterDefault, graph), []);

            // 2. TypeScript optional param
            const afterOpt = 'export function calc(a: number, b?: number): number {\n  return a + (b ?? 0);\n}\n';
            assert.deepEqual(detectBreakingContracts(repo, 'src/calc.ts', beforeTs, afterOpt, graph), []);

            // 3. Rest param
            const afterRest = 'export function calc(a: number, ...rest: number[]): number {\n  return a + rest.length;\n}\n';
            assert.deepEqual(detectBreakingContracts(repo, 'src/calc.ts', beforeTs, afterRest, graph), []);

            // 4. Comment/whitespace-only edit
            const afterComment = '// doc comment\nexport function calc(a: number): number {\n  return a;\n}\n';
            assert.deepEqual(detectBreakingContracts(repo, 'src/calc.ts', beforeTs, afterComment, graph), []);
        } finally {
            rmSync(repo, { recursive: true, force: true });
        }
    });

    it('Zero-FP: ignores spread calls, .apply(), callback refs without parens, and multiline calls', async () => {
        const repo = makeTempRepo();
        try {
            mkdirSync(join(repo, 'src'), { recursive: true });
            const before = 'export function foo(a) {\n  return a;\n}\n';
            const caller = [
                'import { foo } from "./foo.js";',
                'export function safeCallers(args, items) {',
                '  const r1 = foo(...args);',
                '  const r2 = items.map(foo);',
                '  const r3 = foo.apply(null, args);',
                '  const r4 = foo(',
                '    1,',
                '    2',
                '  );',
                '  const r5 = "foo(1)";',
                '  return [r1, r2, r3, r4, r5];',
                '}',
                '',
            ].join('\n');
            writeFileSync(join(repo, 'src', 'foo.js'), before);
            writeFileSync(join(repo, 'src', 'caller.js'), caller);
            await buildGraph(repo);
            const graph = loadGraphCached(contextDirFor(repo));

            const after = 'export function foo(a, b) {\n  return a + b;\n}\n';
            const findings = detectBreakingContracts(repo, 'src/foo.js', before, after, graph);
            assert.deepEqual(findings, [], `expected 0 findings on spread/callback/apply/multiline calls, got ${JSON.stringify(findings)}`);
        } finally {
            rmSync(repo, { recursive: true, force: true });
        }
    });

    it('Zero-FP: changing or removing an unexported internal helper emits 0 findings', async () => {
        const repo = makeTempRepo();
        try {
            mkdirSync(join(repo, 'src'), { recursive: true });
            const before = [
                'function helper(a) {',
                '  return a + 1;',
                '}',
                'export function api(x) {',
                '  return helper(x);',
                '}',
                '',
            ].join('\n');
            const caller = 'import { api } from "./lib.js";\nexport const out = api(1);\n';
            writeFileSync(join(repo, 'src', 'lib.js'), before);
            writeFileSync(join(repo, 'src', 'use.js'), caller);
            await buildGraph(repo);
            const graph = loadGraphCached(contextDirFor(repo));

            // Remove internal helper + change its arity
            const afterRemoved = 'export function api(x) {\n  return x + 1;\n}\n';
            const afterArity = 'function helper(a, b) {\n  return a + b;\n}\nexport function api(x) {\n  return helper(x, 1);\n}\n';
            assert.deepEqual(detectBreakingContracts(repo, 'src/lib.js', before, afterRemoved, graph), []);
            assert.deepEqual(detectBreakingContracts(repo, 'src/lib.js', before, afterArity, graph), []);
        } finally {
            rmSync(repo, { recursive: true, force: true });
        }
    });

    it('parses polyglot exported signatures cleanly (Python, Go, Rust, Luau, TS generics)', () => {
        const py = extractExportedSymbols('def _priv(x):\n  pass\ndef pub(a, b=1, *args, **kwargs):\n  return a\n', 'mod.py');
        assert.equal(py.has('_priv'), false);
        assert.equal(py.get('pub')?.minRequiredArgs, 1);
        assert.equal(py.get('pub')?.hasRest, true);

        const go = extractExportedSymbols('func helper(x int) {}\nfunc Compute(a, b int, opts ...string) int { return a + b }\n', 'calc.go');
        assert.equal(go.has('helper'), false);
        assert.equal(go.get('Compute')?.minRequiredArgs, 2);
        assert.equal(go.get('Compute')?.hasRest, true);

        const rs = extractExportedSymbols('fn priv(x: i32) {}\npub fn run<T>(a: T, b: usize) -> usize { b }\n', 'lib.rs');
        assert.equal(rs.has('priv'), false);
        assert.equal(rs.get('run')?.minRequiredArgs, 2);

        const luau = extractExportedSymbols('local M = {}\nfunction M.spawn(x: number, y: number?, ...)\nend\nreturn M\n', 'mod.luau');
        assert.equal(luau.get('spawn')?.minRequiredArgs, 1);
        assert.equal(luau.get('spawn')?.hasRest, true);

        const ts = extractExportedSymbols('export const mapFn = <T extends Map<string, number>>(items: T, cb: (x: number, y: number) => void, flag?: boolean) => items;\n', 'util.ts');
        assert.equal(ts.get('mapFn')?.minRequiredArgs, 2);
        assert.equal(ts.get('mapFn')?.hasRest, false);
    });
});

describe('Pillar 2: Speculative RAM Pre-Warm Oracle', () => {
    it('supports debounced warm, cache hits on matching editGen/graphRev, instant miss on invalidate/bump, monotonic discard, LRU eviction, and clean clear()', async () => {
        let computeCalls = 0;
        let slowResolve = null;

        const oracle = createSpeculativeOracle({
            maxRepos: 2,
            debounceMs: 15,
            computeFn: async (absRoot, editGen, graphRev) => {
                computeCalls++;
                if (absRoot.endsWith('repo-slow') && editGen === 1) {
                    await new Promise((r) => { slowResolve = r; });
                }
                return {
                    blastSummary: `blast:${editGen}`,
                    coupledTests: [`test/${editGen}.test.js`],
                    healthAlerts: [],
                    tag: `${absRoot}:${editGen}:${graphRev}`,
                };
            },
        });

        try {
            const r1 = join(tmpdir(), 'plexer-spec-repo-1');
            const r2 = join(tmpdir(), 'plexer-spec-repo-2');
            const r3 = join(tmpdir(), 'plexer-spec-repo-3');
            const rSlow = join(tmpdir(), 'plexer-spec-repo-slow');

            // Debounce coalesces rapid calls for the same repo
            oracle.scheduleWarm(r1, 1, 'rev-a');
            oracle.scheduleWarm(r1, 2, 'rev-a');
            await sleep(50);

            assert.equal(computeCalls, 1, 'rapid scheduleWarm calls should debounce to 1 compute');
            // Miss on stale editGen=1, miss on wrong graphRev
            assert.equal(oracle.getCached(r1, 1, 'rev-a'), null);
            assert.equal(oracle.getCached(r1, 2, 'rev-b'), null);
            // Hit on matching editGen=2 and graphRev='rev-a'
            const hit = oracle.getCached(r1, 2, 'rev-a');
            assert.ok(hit);
            assert.equal(hit.editGen, 2);
            assert.equal(hit.graphRev, 'rev-a');
            assert.equal(hit.blastSummary, 'blast:2');
            assert.deepEqual(hit.coupledTests, ['test/2.test.js']);
            assert.equal(typeof hit.computedAt, 'number');

            // Invalidate forces instant miss
            oracle.invalidate(r1);
            assert.equal(oracle.getCached(r1, 2, 'rev-a'), null);

            // Monotonic guard: editGen advances while slow compute for gen=1 is mid-flight
            oracle.scheduleWarm(rSlow, 1, 'rev-1');
            await sleep(40);
            assert.equal(typeof slowResolve, 'function', 'slow compute for editGen=1 should be in-flight');

            // Advance editGen to 2 BEFORE gen=1 finishes
            oracle.scheduleWarm(rSlow, 2, 'rev-2');
            await sleep(50);

            // Now resolve stale gen=1 -> must be discarded without overwriting gen=2!
            slowResolve();
            await sleep(20);
            assert.equal(oracle.getCached(rSlow, 1, 'rev-1'), null, 'stale gen=1 must be discarded');
            const fresh = oracle.getCached(rSlow, 2, 'rev-2');
            assert.ok(fresh, 'gen=2 entry must remain cached');
            assert.equal(fresh.blastSummary, 'blast:2');
            assert.ok(oracle.getStats().staleDiscards >= 1, 'staleDiscards counter must increment');

            // LRU eviction beyond maxRepos=2: rSlow is in cache; add r2 and r3 -> rSlow or r2 evicted
            oracle.scheduleWarm(r2, 1, 'rev-1');
            await sleep(40);
            // Touch rSlow so rSlow becomes MRU and r2 becomes LRU
            assert.ok(oracle.getCached(rSlow, 2, 'rev-2'));
            oracle.scheduleWarm(r3, 1, 'rev-1');
            await sleep(40);

            assert.equal(oracle.getStats().cachedRepos, 2, 'cache must respect maxRepos LRU cap');
            assert.equal(oracle.getCached(r2, 1, 'rev-1'), null, 'LRU repo r2 must be evicted');
            assert.ok(oracle.getCached(rSlow, 2, 'rev-2'), 'MRU repo rSlow must stay cached');
            assert.ok(oracle.getCached(r3, 1, 'rev-1'), 'newest repo r3 must stay cached');

            // Schedule a pending warm and call clear() before debounce fires -> timer cleanly cancelled
            const callsBeforeClear = computeCalls;
            oracle.scheduleWarm(r1, 5, 'rev-x');
            oracle.clear();
            await sleep(40);
            assert.equal(computeCalls, callsBeforeClear, 'clear() must cancel pending timers');
            assert.equal(oracle.getStats().cachedRepos, 0);
        } finally {
            oracle.clear();
        }
    });
});

describe('Pillar 2: PostToolUse buildPostEditGuardAdvisory integration', () => {
    it('surfaces ⚠ contract break on removed export & arity break, and emits no contract break on safe edits', async () => {
        const repo = makeTempRepo('plexer-p2-posttool-');
        try {
            mkdirSync(join(repo, 'src'), { recursive: true });
            const billingPath = join(repo, 'src', 'billing.js');
            const checkoutPath = join(repo, 'src', 'checkout.js');

            const initialBilling = [
                'export function computeTotal(price) {',
                '  return price * 1.1;',
                '}',
                'export function formatPrice(val) {',
                '  return `$${val.toFixed(2)}`;',
                '}',
                '',
            ].join('\n');
            const checkoutSrc = [
                'import { computeTotal, formatPrice } from "./billing.js";',
                'export function runCheckout(p) {',
                '  const total = computeTotal(p);',
                '  return formatPrice(total);',
                '}',
                '',
            ].join('\n');

            writeFileSync(billingPath, initialBilling);
            writeFileSync(checkoutPath, checkoutSrc);
            await buildGraph(repo);
            const graph = loadGraphCached(contextDirFor(repo));

            // 1. Safe edit (body tweak + optional param) -> 0 contractBreaks, no ⚠ contract break:
            const safeBilling = initialBilling.replace('computeTotal(price)', 'computeTotal(price, tax = 0.1)');
            writeFileSync(billingPath, safeBilling);
            const safeRes = buildPostEditGuardAdvisory(
                repo,
                billingPath,
                'src/billing.js',
                emptyAgySession(),
                { old_string: 'export function computeTotal(price) {', new_string: 'export function computeTotal(price, tax = 0.1) {' },
                { getGraph: () => graph, warmContracts: false },
            );
            assert.deepEqual(safeRes.contractBreaks, []);
            assert.equal((safeRes.advisory || '').includes('⚠ contract break:'), false);

            // 2. Breaking arity edit (adding required 2nd param) -> surfaces ⚠ contract break:
            const arityBilling = initialBilling.replace('computeTotal(price)', 'computeTotal(price, taxRate)');
            writeFileSync(billingPath, arityBilling);
            const arityRes = buildPostEditGuardAdvisory(
                repo,
                billingPath,
                'src/billing.js',
                emptyAgySession(),
                { old_string: 'export function computeTotal(price) {', new_string: 'export function computeTotal(price, taxRate) {' },
                { getGraph: () => graph, warmContracts: false },
            );
            assert.equal(arityRes.contractBreaks.length, 1);
            assert.equal(arityRes.contractBreaks[0].kind, 'arity_break');
            assert.ok(arityRes.advisory?.includes('⚠ contract break: computeTotal'), `expected contract break in advisory:\n${arityRes.advisory}`);
            assert.ok(arityRes.advisory?.includes('src/checkout.js:L3'), `expected caller line in advisory:\n${arityRes.advisory}`);
            assert.ok(Buffer.byteLength(arityRes.advisory, 'utf8') <= 780);

            // 3. Removing an exported function (pure deletion chunk with new_string: '') -> surfaces ⚠ contract break:
            const removedBilling = [
                'export function computeTotal(price) {',
                '  return price * 1.1;',
                '}',
                '',
            ].join('\n');
            writeFileSync(billingPath, removedBilling);
            const removedRes = buildPostEditGuardAdvisory(
                repo,
                billingPath,
                'src/billing.js',
                emptyAgySession(),
                { old_string: 'export function formatPrice(val) {\n  return `$${val.toFixed(2)}`;\n}\n', new_string: '' },
                { getGraph: () => graph, warmContracts: false },
            );
            assert.equal(removedRes.contractBreaks.length, 1);
            assert.equal(removedRes.contractBreaks[0].kind, 'removed_export');
            assert.equal(removedRes.contractBreaks[0].symbol, 'formatPrice');
            assert.ok(removedRes.advisory?.includes('⚠ contract break: formatPrice (removed export)'), `expected removed_export warning:\n${removedRes.advisory}`);
            assert.ok(removedRes.advisory?.includes('src/checkout.js:L'), `expected caller file:L#:\n${removedRes.advisory}`);
            assert.ok(Buffer.byteLength(removedRes.advisory, 'utf8') <= 780);
        } finally {
            rmSync(repo, { recursive: true, force: true });
        }
    });

    it('RA-050 & RA-053: blast uses languageOf for generic fallback and emits BlastCoChange schema', async () => {
        const { languageOf } = await import('../../src/graph/extract.js');
        const { blastRadiusIn } = await import('../../src/blast/blast.js');
        const { loadGraphCached } = await import('../../src/context/graph-store.js');
        assert.equal(languageOf('src/notes.unknownext'), null);
        assert.equal(languageOf('src/app.js'), 'typescript');

        const repo = mkdtempSync(join(tmpdir(), 'plexer-reg-cochange-'));
        try {
            mkdirSync(join(repo, 'src'), { recursive: true });
            const git = (args) => execFileSync('git', args, { cwd: repo, stdio: 'pipe' });
            git(['init', '-q']);
            git(['config', 'user.email', 'test@example.com']);
            git(['config', 'user.name', 'Test User']);
            for (let i = 1; i <= 4; i++) {
                writeFileSync(join(repo, 'src/a.js'), `export function a() { return ${i}; }\n`, 'utf8');
                writeFileSync(join(repo, 'src/b.js'), `export function b() { return ${i}; }\n`, 'utf8');
                git(['add', '.']);
                git(['-c', 'commit.gpgsign=false', 'commit', '-qm', `pair ${i}`]);
            }
            writeFileSync(join(repo, 'src/a.js'), 'export function a() { return 99; }\n', 'utf8');
            await buildGraph(repo, { quiet: true });
            const ctxDir = join(repo, 'plexer');
            const res = blastRadiusIn(loadGraphCached(ctxDir), ctxDir, [{ path: 'src/a.js', status: 'modified', ranges: [{ start: 1, end: 1 }] }], 'working-tree', 2, { rootDir: repo });
            assert.ok(Array.isArray(res.coChanges) && res.coChanges.length >= 1, 'expected co-change entry for src/b.js');
            const pair = res.coChanges.find((c) => c.partner === 'src/b.js');
            assert.ok(pair, `expected partner src/b.js, got ${JSON.stringify(res.coChanges)}`);
            assert.equal(pair.source, 'src/a.js');
            assert.ok(pair.coCommits >= 3);
            assert.ok(pair.totalCommits >= pair.coCommits);
            assert.ok(pair.couplingRatio > 0 && pair.couplingRatio <= 1);
            assert.equal(typeof pair.hasStaticEdge, 'boolean');
            const rendered = textReport(res);
            assert.equal(rendered.includes('undefined'), false, `blast textReport must not leak undefined:\n${rendered}`);
        } finally {
            closeSqliteStores(join(repo, 'plexer'));
            rmSync(repo, { recursive: true, force: true });
        }
    });
});
});
