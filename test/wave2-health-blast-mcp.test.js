/**
 * Wave 2 tests for `health-blast-mcp`:
 * - Health precision (`dead_symbols` dynamic/CLI/hook exclusions, calibrated `monster_functions`)
 * - SQLite v4 incremental `scan-cache.json` + `--stateless` isolation
 * - `autofix` / `moveFileOrDir` pre-flight conflict & destination collision guards
 * - Blast Radius v4 risk scoring (`edge.sites`, `edge.confidence`, test coverage, layer violations)
 * - MCP session-level span dedup (`plexer_find_all`, mtime drift) & token budgets
 * - CLI host parity (`codex` -> `agents`, comma parsing), `--semantic` flags, pruned v2 `init` flags
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { blastRadius } from "../src/blast/blast.js";
import { markdownReport, textReport } from "../src/blast/render.js";
import { scoreBlastRisk } from "../src/blast/risk.js";
import { contextDirFor } from "../src/context/node-file.js";
import { buildGraph } from "../src/graph/build.js";
import { moveFileOrDir } from "../src/edit/move.js";
import { runHealthFix, runHealthScan } from "../src/health/index.js";
import { loadLatestHealthRun } from "../src/health/store.js";
import { Plexer } from "../src/index.js";
import { callTool } from "../src/mcp/tools.js";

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
        const plainBarrelGraph = {
            nodes: [
                { id: "file:src/leaf.js", kind: "file", path: "src/leaf.js", name: "leaf.js" },
                { id: "sym:leafFn", kind: "function", path: "src/leaf.js", name: "leafFn", exported: true, span: "L1-L3" },
                { id: "file:src/barrel.js", kind: "file", path: "src/barrel.js", name: "barrel.js" },
                { id: "file:test/sym-only.test.js", kind: "file", path: "test/sym-only.test.js", name: "sym-only.test.js" },
                { id: "sym:testSym", kind: "function", path: "test/sym-only.test.js", name: "testSym", span: "L1-L4" },
                { id: "file:test/barrel.test.js", kind: "file", path: "test/barrel.test.js", name: "barrel.test.js" },
            ],
            edges: [
                { source: "file:src/barrel.js", target: "file:src/leaf.js", relation: "imports" },
                { source: "file:test/barrel.test.js", target: "file:src/barrel.js", relation: "imports" },
                { source: "sym:testSym", target: "sym:leafFn", relation: "calls" },
            ],
        };
        const plainRes = blastRadius(plainBarrelGraph, [{ path: "src/leaf.js", status: "modified", ranges: [{ start: 2, end: 2 }] }]);
        assert.deepEqual(plainRes.areas[0]?.testFiles, ["test/barrel.test.js", "test/sym-only.test.js"]);
        assert.equal(plainRes.areas[0]?.tests, "stale");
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
