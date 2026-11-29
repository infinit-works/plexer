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
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { blastRadius } from "../src/blast/blast.js";
import { markdownReport, textReport } from "../src/blast/render.js";
import { scoreBlastRisk } from "../src/blast/risk.js";
import { contextDirFor } from "../src/context/node-file.js";
import { buildGraph } from "../src/graph/build.js";
import { moveFileOrDir, runAutofix } from "../src/health/autofix.js";
import { runGraphChecks } from "../src/health/graph-checks.js";
import { health } from "../src/health/health.js";
import { loadIgnoreRules } from "../src/health/zones.js";
import { Plexer } from "../src/index.js";
import { callTool } from "../src/mcp/tools.js";
import { fileReader } from "../src/util/span.js";

function makeTmp(prefix) {
    return mkdtempSync(join(tmpdir(), prefix));
}

describe("Wave 2: Health precision, incremental cache, Blast v4 risk, MCP dedup, & CLI parity", () => {
    it("1. reduces dead_symbols false positives (dynamic exports, CLI entrypoints, test hooks) and calibrates monster_functions", () => {
        const tmp = makeTmp("plexer-w2-health-");
        try {
            mkdirSync(join(tmp, "src/cli"), { recursive: true });
            mkdirSync(join(tmp, "src/hooks"), { recursive: true });
            mkdirSync(join(tmp, "src/core"), { recursive: true });

            writeFileSync(
                join(tmp, "src/cli/main-cli.js"),
                '#!/usr/bin/env node\nprogram.command("run").action(() => runCmd());\nexport function runCmd() { return 1; }\n',
                "utf8",
            );
            writeFileSync(
                join(tmp, "src/hooks/lifecycle.js"),
                'export function setupModule() {\n  return true;\n}\nexport const dyn = Object.assign(exports, { dynamicEntry: () => 42 });\nexport function dynamicEntry() { return 42; }\n',
                "utf8",
            );
            // Flat 160-LOC switch dispatcher with low cognitive complexity (cognitive=1, maxNesting=1) should NOT trigger calibrated monster_functions
            const flatLines = ["export function flatDispatcher(cmd) {", "  switch (cmd) {"];
            for (let i = 0; i < 155; i++) {
                flatLines.push(`    case "c${i}": return ${i};`);
            }
            flatLines.push("    default: return -1;", "  }", "}");
            writeFileSync(join(tmp, "src/core/dispatch.js"), `${flatLines.join("\n")}\n`, "utf8");

            // Genuine unused internal helper still flagged
            writeFileSync(
                join(tmp, "src/core/unused.js"),
                'function trulyDeadHelper() {\n  const x = 1;\n  return x + 2;\n}\nexport function liveApi() { return 99; }\n',
                "utf8",
            );

            const graph = {
                nodes: [
                    { id: "file:src/cli/main-cli.js", kind: "file", path: "src/cli/main-cli.js", name: "main-cli.js" },
                    { id: "sym:runCmd", kind: "function", path: "src/cli/main-cli.js", name: "runCmd", exported: true, span: "L3-L3" },
                    { id: "file:src/hooks/lifecycle.js", kind: "file", path: "src/hooks/lifecycle.js", name: "lifecycle.js" },
                    { id: "sym:setupModule", kind: "function", path: "src/hooks/lifecycle.js", name: "setupModule", exported: true, span: "L1-L3" },
                    { id: "sym:dynamicEntry", kind: "function", path: "src/hooks/lifecycle.js", name: "dynamicEntry", exported: true, span: "L5-L5" },
                    { id: "file:src/core/dispatch.js", kind: "file", path: "src/core/dispatch.js", name: "dispatch.js" },
                    { id: "sym:flatDispatcher", kind: "function", path: "src/core/dispatch.js", name: "flatDispatcher", exported: true, span: `L1-L${flatLines.length}` },
                    { id: "file:src/core/unused.js", kind: "file", path: "src/core/unused.js", name: "unused.js" },
                    { id: "sym:trulyDeadHelper", kind: "function", path: "src/core/unused.js", name: "trulyDeadHelper", exported: false, span: "L1-L4" },
                    { id: "sym:liveApi", kind: "function", path: "src/core/unused.js", name: "liveApi", exported: true, span: "L5-L5" },
                ],
                edges: [],
            };
            const zoneMap = new Map([
                ["src/cli/main-cli.js", "production"],
                ["src/hooks/lifecycle.js", "production"],
                ["src/core/dispatch.js", "production"],
                ["src/core/unused.js", "production"],
            ]);
            const ignoreRules = loadIgnoreRules(tmp);
            const res = runGraphChecks(
                graph,
                fileReader(tmp),
                zoneMap,
                ignoreRules,
                new Set(["dead", "cohesion"]),
                {},
                { rootDir: tmp },
            );

            const deadNames = new Set(res.issues.filter((i) => i.detector === "dead_symbols").map((i) => i.identifier));
            assert.equal(deadNames.has("runCmd"), false, "CLI entrypoint action should not be flagged as dead_symbols");
            assert.equal(deadNames.has("setupModule"), false, "test/lifecycle hook should not be flagged as dead_symbols");
            assert.equal(deadNames.has("dynamicEntry"), false, "Object.assign dynamic export should not be flagged");
            assert.equal(deadNames.has("trulyDeadHelper"), true, "unreferenced internal helper must still be flagged");

            const monsterIds = res.issues.filter((i) => i.detector === "monster_functions").map((i) => i.identifier);
            assert.equal(monsterIds.includes("flatDispatcher"), false, "low-complexity flat dispatcher under 185 code LOC should not trigger monster_functions");
        } finally {
            rmSync(tmp, { recursive: true, force: true });
        }
    });

    it("2. persists incremental SQLite scan cache on normal scan and leaves zero cache writes under --stateless", async () => {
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
            const cachePath = join(ctxDir, ".health", "scan-cache.json");

            const statelessRes = health(tmp, { action: "scan", stateless: true });
            assert.ok(statelessRes.scores);
            assert.equal(existsSync(cachePath), false, "--stateless must not write scan-cache.json");

            // Partial `--only dead` scan must NOT poison a subsequent full scan's cache
            const deadOnly = health(tmp, { action: "scan", only: "dead" });
            assert.equal(deadOnly.queue.all_items.some((i) => i.detector === "debug_logs"), false);
            assert.equal(existsSync(cachePath), false, "partial --only scan must not persist scan-cache.json");

            const scan1 = health(tmp, { action: "scan" });
            assert.ok(scan1.queue.all_items.some((i) => i.detector === "debug_logs"));
            assert.equal(existsSync(cachePath), true, "normal scan should populate .health/scan-cache.json");
            const cacheData = JSON.parse(readFileSync(cachePath, "utf8"));
            assert.ok(cacheData.files["src/app.js"]?.source, "source check results must be cached per file");
            assert.ok(cacheData.files["src/app.js"]?.cohesion, "cohesion check results must be cached per file");

            // Unchanged scan hits cache cleanly
            const scan2 = health(tmp, { action: "scan" });
            assert.equal(scan2.diff.noop, true);

            // Adding `.plexerignore` must invalidate scan-cache.json and match stateless scan
            writeFileSync(join(tmp, ".plexerignore"), "src/app.js\n", "utf8");
            const afterIgnore = health(tmp, { action: "scan", forceResolve: true });
            const statelessAfterIgnore = health(tmp, { action: "scan", stateless: true });
            assert.equal(afterIgnore.queue.all_items.filter((i) => i.status === "open").length, 0);
            assert.equal(
                afterIgnore.scores.ignore_integrity.ignored_count,
                statelessAfterIgnore.scores.ignore_integrity.ignored_count,
            );
            assert.ok(afterIgnore.scores.ignore_integrity.ignored_count > 0);
        } finally {
            rmSync(tmp, { recursive: true, force: true });
        }
    });

    it("3. enforces autofix conflict-marker preflight and moveFileOrDir destination collision preflight", () => {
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

            const graph = {
                nodes: [
                    { id: "file:src/conflict.js", kind: "file", path: "src/conflict.js", name: "conflict.js" },
                    { id: "file:src/target.js", kind: "file", path: "src/target.js", name: "target.js" },
                    { id: "file:src/existing.js", kind: "file", path: "src/existing.js", name: "existing.js" },
                ],
                edges: [],
            };
            const zoneMap = new Map([
                ["src/conflict.js", "production"],
                ["src/target.js", "production"],
                ["src/existing.js", "production"],
            ]);
            const fixRes = runAutofix(tmp, graph, zoneMap, loadIgnoreRules(tmp), "debug-logs", { dryRun: false });
            assert.equal(fixRes.files_changed, 0);
            assert.equal(fixRes.aborted_files[0]?.reason, "merge_conflict_markers");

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
