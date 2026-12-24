import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { buildGraph } from "../../src/graph/build.js";
import { formatTraceText, resolveTraceTargetNodes, traceExecutionFlow } from "../../src/graph/trace.js";
import { compileTaskPack, formatTaskPack } from "../../src/graph/pack.js";
import { buildFoldedFileView } from "../../src/ask/fold.js";
import { computeGuardedReadDelta, recordReadSnapshot } from "../../src/ask/read-delta.js";
import { formatReadSpans } from "../../src/ask/read-spans.js";
import { blastRadius, blastRadiusIn, computeSymbolPostEditImpact } from "../../src/blast/blast.js";
import { buildConfidenceTiers, classifyHitConfidence, formatConfidenceTiersText } from "../../src/util/confidence.js";
import { grepGraph } from "../../src/search/grep.js";
import { invalidateGraphCaches, loadGraphCached, peekGraphCache } from "../../src/context/graph-store.js";
import { contextDirFor } from "../../src/context/node-file.js";
import { closeSqliteStores, openSqliteStore } from "../../src/storage/sqlite-store.js";
import { queryIncomingEdgesSqlite, queryNodesByNameSqlite } from "../../src/storage/sqlite-query.js";
import { federateRead, listWorkspaceRepos, writeWorkspace } from "../../src/workspace/workspace.js";
import { runCli } from "../../src/cli/cli-main.js";
import { shouldAutoCompressCommand } from "../../src/exec/compress.js";
import { isTestRunnerCommand } from "../../src/exec/filters/tests.js";
import { decodeBatchPayload } from "../../src/cli/batch.js";
import { runHealthCli } from "../../src/health/cli.js";
import { runHealthScan } from "../../src/health/index.js";
import { detectTestRunner } from "../../src/test-runner/impact-test.js";
import { resolveLuauLspExtras } from "../../src/lsp/registry.js";
import { fuseLspReferencesForSymbol, mergeLspHitsIntoCallers } from "../../src/lsp/fuse.js";
import { applyPlexerPatch } from "../../src/edit/patch.js";
import { applyPlexerRename } from "../../src/edit/rename.js";
import { textReport } from "../../src/blast/render.js";
import { collectCoupledArtifacts } from "../../src/hooks/engine/drift-links.js";
import { collectPostEditLspAdvisory, drainPendingLspDiagnostics } from "../../src/hooks/engine/lsp-delta.js";
import { callTool } from "../../src/mcp/tools.js";
import { parseCliArgv } from "../../src/cli/argv.js";
import { recheckRuntimeArtifactDrift } from "../../src/blast/oracle/recheck.js";
import { inlineCoupledEditContext, pruneDisconnectedUnpinnedHits } from "../../src/hooks/prompt/coupled-inline.js";
import { formatRetrieval } from "../../src/hooks/format.js";
import { executePatchAction } from "../../src/cli/commands/edit.js";

describe("capabilities: core trace, pack, read and workspace", () => {
async function withTempDirAsync(fn) {
    const dir = mkdtempSync(join(tmpdir(), "plexer-peak-core-"));
    try {
        return await fn(dir);
    } finally {
        closeSqliteStores();
        invalidateGraphCaches();
        rmSync(dir, { recursive: true, force: true });
    }
}

function writeFiles(root, files) {
    for (const [rel, content] of Object.entries(files)) {
        const abs = join(root, rel);
        mkdirSync(join(abs, ".."), { recursive: true });
        writeFileSync(abs, content, "utf8");
    }
}

function gitRun(cwd, args) {
    execFileSync("git", args, {
        cwd,
        stdio: ["ignore", "pipe", "pipe"],
        env: {
            ...process.env,
            GIT_AUTHOR_NAME: "Test User",
            GIT_AUTHOR_EMAIL: "test@example.com",
            GIT_COMMITTER_NAME: "Test User",
            GIT_COMMITTER_EMAIL: "test@example.com",
        },
    });
}

function makeIndexedGraph(nodes, edges) {
    const _byId = new Map(nodes.map((n) => [n.id, n]));
    const _inEdges = new Map();
    const _outEdges = new Map();
    for (const e of edges) {
        if (!_inEdges.has(e.target)) _inEdges.set(e.target, []);
        _inEdges.get(e.target).push(e);
        if (!_outEdges.has(e.source)) _outEdges.set(e.source, []);
        _outEdges.get(e.source).push(e);
    }
    return { nodes, edges, _byId, _inEdges, _outEdges };
}

describe("Phase 1 Peak Core Fixes", () => {
    it("1. qualifiedName schema drift works across trace, blast, confidence, and fold without .qualified field", async () => {
        await withTempDirAsync(async (dir) => {
            writeFiles(dir, {
                "src/auth.js": [
                    "export class AuthService {",
                    "  verify(token) {",
                    "    const ok = Boolean(token);",
                    "    return ok;",
                    "  }",
                    "  logout() {",
                    "    return true;",
                    "  }",
                    "}",
                ].join("\n"),
                "src/app.js": [
                    "import { AuthService } from './auth.js';",
                    "export function runCheck(t) { return new AuthService().verify(t); }",
                ].join("\n"),
            });
            await buildGraph(dir, { force: true });
            const graph = loadGraphCached(contextDirFor(dir));

            // Strip any .qualified properties to simulate canonical SQLite-decoded nodes
            for (const n of graph.nodes) delete n.qualified;

            const traceTargets = resolveTraceTargetNodes(graph, "AuthService.verify");
            assert.ok(traceTargets.length >= 1, "trace must resolve Owner.method via qualifiedName(node)");
            assert.equal(traceTargets[0].name, "verify");

            const tr = traceExecutionFlow(graph, "AuthService.verify");
            assert.equal(tr.ok, true);
            assert.equal(tr.matches[0].target.name, "AuthService.verify");

            const tiers = buildConfidenceTiers({
                impacted: [{ node: { owner: "AuthService", name: "verify", path: "src/auth.js" }, depth: 1, relation: "calls" }],
            });
            assert.equal(tiers.likely[0].target, "AuthService.verify");

            const impact = computeSymbolPostEditImpact(graph, dir, {
                file: "src/auth.js",
                symbols: ["AuthService.verify"],
            });
            assert.ok(impact.symbols.some((s) => s.name === "verify"), "blast post-edit impact must match Owner.method");

            const folded = buildFoldedFileView(dir, "src/auth.js", { focus: ["AuthService.verify"] });
            assert.ok(!folded.error, folded.error);
            assert.match(folded.text, /const ok = Boolean\(token\)/, "fold must expand focused Owner.method");
        });
    });

    it("2. trace.js: reuses _byId, does not stop prematurely on hop-1 entrypoint/sink, keeps tests separate, and bounds dense graphs", () => {
        const nodes = [
            { id: "src/cli/entry.js#main", path: "src/cli/entry.js", name: "main", kind: "function", exported: true },
            { id: "src/api/handler.js#handleOrder", path: "src/api/handler.js", name: "handleOrder", kind: "function", exported: true },
            { id: "src/domain/order.js#validate", path: "src/domain/order.js", name: "validate", kind: "function", exported: true },
            { id: "src/domain/price.js#computeTotal", path: "src/domain/price.js", name: "computeTotal", kind: "function", exported: true },
            { id: "src/store/cache.js#saveCache", path: "src/store/cache.js", name: "saveCache", kind: "function", exported: true },
            { id: "src/db/driver.js#writeRow", path: "src/db/driver.js", name: "writeRow", kind: "function", exported: true },
            { id: "src/io/fs.js#flushDisk", path: "src/io/fs.js", name: "flushDisk", kind: "function", exported: true },
        ];
        const edges = [
            { source: "src/cli/entry.js#main", target: "src/api/handler.js#handleOrder", relation: "calls" },
            { source: "src/api/handler.js#handleOrder", target: "src/domain/order.js#validate", relation: "calls" },
            { source: "src/domain/order.js#validate", target: "src/domain/price.js#computeTotal", relation: "calls" },
            { source: "src/domain/price.js#computeTotal", target: "src/store/cache.js#saveCache", relation: "calls" },
            { source: "src/store/cache.js#saveCache", target: "src/db/driver.js#writeRow", relation: "calls" },
            { source: "src/db/driver.js#writeRow", target: "src/io/fs.js#flushDisk", relation: "calls" },
        ];
        // Add 20 direct test callers to try to starve the production upstream chain
        for (let i = 0; i < 20; i++) {
            const tid = `test/price_${i}.test.js#testPrice${i}`;
            nodes.push({ id: tid, path: `test/price_${i}.test.js`, name: `testPrice${i}`, kind: "function" });
            edges.push({ source: tid, target: "src/domain/price.js#computeTotal", relation: "calls" });
        }

        const graph = makeIndexedGraph(nodes, edges);
        // Verify _byId is reused (getter on _byId works without rebuilding from nodes)
        let byIdGets = 0;
        const origGet = graph._byId.get.bind(graph._byId);
        graph._byId.get = (k) => { byIdGets++; return origGet(k); };

        const tr = traceExecutionFlow(graph, "computeTotal", { direction: "both", depth: 6, maxPaths: 4 });
        assert.equal(tr.ok, true);
        assert.ok(byIdGets > 0, "trace should use graph._byId directly");

        const up = tr.matches[0].upstream;
        assert.ok(up.length >= 1, "must find upstream chain");
        // Production chain must come first despite 20 direct test callers, and must reach main (3 hops) past handleOrder!
        assert.equal(up[0].terminalRole, "entrypoint");
        assert.equal(up[0].hops, 3, "must traverse past intermediate entrypoint handleOrder to main");
        assert.equal(up[0].steps[0].name, "main");
        assert.ok(up[0].milestones?.some((m) => m.name === "handleOrder"), "should record intermediate entrypoint milestone");

        const down = tr.matches[0].downstream;
        assert.ok(down.length >= 1, "must find downstream chain");
        assert.equal(down[0].terminalRole, "sink");
        assert.equal(down[0].hops, 3, "must traverse past intermediate sinks saveCache/writeRow to flushDisk");
        assert.equal(down[0].steps[down[0].steps.length - 1].name, "flushDisk");
        assert.ok(down[0].milestones?.some((m) => m.name === "saveCache"), "should record intermediate sink milestone");

        // Dense cyclic graph bounded by visit cap and maxExpanded
        const denseNodes = [];
        const denseEdges = [];
        for (let i = 0; i < 60; i++) {
            denseNodes.push({ id: `src/m${i}.js#fn${i}`, path: `src/m${i}.js`, name: `fn${i}`, kind: "function" });
        }
        for (let i = 0; i < 60; i++) {
            for (let j = 1; j <= 6; j++) {
                denseEdges.push({ source: `src/m${i}.js#fn${i}`, target: `src/m${(i + j) % 60}.js#fn${(i + j) % 60}`, relation: "calls" });
            }
        }
        const denseGraph = makeIndexedGraph(denseNodes, denseEdges);
        const t0 = Date.now();
        const denseRes = traceExecutionFlow(denseGraph, "fn0", { direction: "down", depth: 6, maxPaths: 8 });
        assert.equal(denseRes.ok, true);
        assert.ok(Date.now() - t0 < 2000, "dense cyclic trace must finish quickly within expansion budget");
    });

    it("3a. read-delta: exact diff-projected coverage prevents hiding unseen lines, deletes stale >128KB snaps, preserves ranges, and scales maxD", () => {
        const makeLines = (n, mod) => Array.from({ length: n }, (_, i) => {
            const ln = i + 1;
            const base = `export const line_${String(ln).padStart(4, "0")} = ${ln};`;
            return mod ? mod(ln, base) : base;
        });

        // 1. P0 coverage bug: read L1-L50 of 120-line file, append 100 lines at bottom, ask for L60-L120 -> MUST return null!
        const prev120 = makeLines(120);
        const cur220 = [...prev120, ...Array.from({ length: 100 }, (_, i) => `export const extra_${i + 1} = ${i};`)];
        const snaps = new Map();
        recordReadSnapshot(snaps, "src/a.ts", { lines: prev120, turn: 1, start: 1, end: 50 });
        const unseenRes = computeGuardedReadDelta(snaps.get("src/a.ts"), cur220, 60, 120, 2);
        assert.equal(unseenRes, null, "delta must reject unseen lines L60-L120 even when file grew by 100 lines");

        // 2. Insertion strictly inside [1, 50] at L25 -> L1-L53 covered, L1-L55 rejected
        const inserted = [...prev120.slice(0, 24), "// inserted 1", "// inserted 2", "// inserted 3", ...prev120.slice(24)];
        const insideDelta = computeGuardedReadDelta(snaps.get("src/a.ts"), inserted, 1, 53, 2);
        assert.ok(insideDelta && insideDelta.code.includes("+L25: // inserted 1"), "insert strictly inside seen range should emit delta");
        const spilloverDelta = computeGuardedReadDelta(snaps.get("src/a.ts"), inserted, 1, 55, 2);
        assert.equal(spilloverDelta, null, "window extending past projected seen range must return null");

        // 3. Stale snapshot deleted when file grows > MAX_SINGLE_SNAPSHOT_BYTES (128KB)
        const bigSnaps = new Map();
        assert.equal(recordReadSnapshot(bigSnaps, "src/grow.js", { lines: ["const a = 1;"], turn: 1, start: 1, end: 1 }), true);
        assert.ok(bigSnaps.has("src/grow.js"));
        const hugeLines = Array.from({ length: 2000 }, (_, i) => `const x_${i} = "${"a".repeat(80)}";`);
        assert.equal(recordReadSnapshot(bigSnaps, "src/grow.js", { lines: hugeLines, turn: 2, start: 1, end: 2000 }), false);
        assert.equal(bigSnaps.has("src/grow.js"), false, "stale snapshot must be deleted when file exceeds 128KB");

        // 4. Delta update projects & merges previous ranges instead of wiping to narrow span
        const rangeSnaps = new Map();
        const v1 = makeLines(200);
        recordReadSnapshot(rangeSnaps, "src/ranges.ts", { lines: v1, turn: 1, start: 1, end: 60 });
        recordReadSnapshot(rangeSnaps, "src/ranges.ts", { lines: v1, turn: 1, start: 120, end: 180 });
        assert.deepEqual(rangeSnaps.get("src/ranges.ts").ranges, [[1, 60], [120, 180]]);
        const v2 = [...v1.slice(0, 20), "// added a", "// added b", "// added c", ...v1.slice(20)];
        const d1 = computeGuardedReadDelta(rangeSnaps.get("src/ranges.ts"), v2, 10, 40, 2);
        assert.ok(d1?.projectedRanges, "delta must return projectedRanges");
        recordReadSnapshot(rangeSnaps, "src/ranges.ts", {
            lines: v2, turn: 2, start: 10, end: 40, projectedRanges: d1.projectedRanges,
        });
        assert.deepEqual(rangeSnaps.get("src/ranges.ts").ranges, [[1, 63], [123, 183]]);

        // Subsequent edit inside shifted second range still emits delta!
        const v3 = v2.map((l, idx) => (idx === 149 ? `${l} // edited` : l));
        const d2 = computeGuardedReadDelta(rangeSnaps.get("src/ranges.ts"), v3, 123, 183, 3);
        assert.ok(d2 && d2.code.includes("// edited"), "projected second range must still support delta");

        // 5. Decoupled Myers maxD on 1,350-LOC file with 140-line edit elsewhere + 1-line edit in narrow window
        const bigPrev = makeLines(1350);
        const bigCur = makeLines(1350, (ln, base) => {
            if (ln === 35) return `${base} // touched`;
            if (ln >= 900 && ln < 1040) return `${base} // distant edit`;
            return base;
        });
        const bigMap = new Map();
        recordReadSnapshot(bigMap, "src/large.ts", { lines: bigPrev, turn: 1, start: 1, end: 100 });
        const narrowDelta = computeGuardedReadDelta(bigMap.get("src/large.ts"), bigCur, 20, 60, 2);
        assert.ok(narrowDelta && narrowDelta.code.includes("// touched"), "distant edits in 1350-LOC file must not abort narrow window delta");
    });

    it("3b. CLI read: >8 reads in a session do not expire snapshots, and workspace readSnapshots work keyed by <repo>/<path>", async () => {
        await withTempDirAsync(async (dir) => {
            const repoA = join(dir, "repo-a");
            const repoB = join(dir, "repo-b");
            const linesA = Array.from({ length: 120 }, (_, i) => `export const a_${i + 1} = ${i + 1};`);
            const linesB = Array.from({ length: 120 }, (_, i) => `export const b_${i + 1} = ${i + 1};`);
            writeFiles(repoA, { "src/a.js": `${linesA.join("\n")}\n` });
            writeFiles(repoB, { "src/b.js": `${linesB.join("\n")}\n` });
            await buildGraph(repoA, { force: true });
            await buildGraph(repoB, { force: true });
            writeWorkspace(dir, { version: 1, children: ["repo-a", "repo-b"] });

            const sessionCache = new Map();
            const sid = `peak-session-${process.pid}-${Date.now()}`;
            const runRead = async (args, cwd) => {
                const out = [];
                const err = [];
                await runCli(["node", "plexer", "read", ...args], {
                    cwd,
                    sessionId: sid,
                    sessionCache,
                    writeOut: (s) => out.push(s),
                    writeErr: (s) => err.push(s),
                });
                return { out: out.join(""), err: err.join("") };
            };

            // Initial read in workspace root
            const r1 = await runRead(["repo-a/src/a.js:L1-L120"], dir);
            assert.match(r1.out, /1: export const a_1 = 1;/);

            // Perform 10 unrelated reads across repo-b to simulate >8 reads in a session
            for (let i = 0; i < 10; i++) {
                const s = i * 10 + 1;
                await runRead([`repo-b/src/b.js:L${s}-L${s + 9}`], dir);
            }

            // Edit 1 line in repo-a/src/a.js and re-read -> MUST emit delta (not expired after 10 reads, and workspace snapshot enabled!)
            const linesA2 = linesA.map((l, idx) => (idx === 49 ? `${l} // edited50` : l));
            writeFileSync(join(repoA, "src/a.js"), `${linesA2.join("\n")}\n`, "utf8");
            const r2 = await runRead(["repo-a/src/a.js:L1-L120"], dir);
            assert.match(r2.out, /plexer delta vs turn/, "workspace read must emit delta even after >8 reads in session");
            assert.match(r2.out, /\+L50: .*\/\/ edited50/);

            // Verify snapshot is keyed by <repoLabel>/<relPath>
            const st = sessionCache.get(sid);
            assert.ok(st?.readSnapshots?.["repo-a/src/a.js"], "workspace snapshot must be keyed by repo-a/src/a.js");
            assert.ok(st?.readSnapshots?.["repo-b/src/b.js"], "workspace snapshot must be keyed by repo-b/src/b.js");
        });
    });

    it("4. blast + confidence: typeOnly demoted to MAY, breaking contracts land in WILL BREAK, tiers computed before slice, --no-lsp honored", async () => {
        // 4a. classifyHitConfidence demotes typeOnly to MAY
        assert.equal(classifyHitConfidence({ depth: 1, relation: "imports", typeOnly: true }), "may");
        assert.equal(classifyHitConfidence({ depth: 1, relation: "imports", typeOnly: false }), "likely");
        assert.equal(classifyHitConfidence({ depth: 1, relation: "calls", contractBreak: true }), "willBreak");

        await withTempDirAsync(async (dir) => {
            writeFiles(dir, {
                "src/api.js": "export function charge(amount) { return amount * 100; }\n",
                "src/c1.js": "import { charge } from './api.js';\nexport const r1 = () => charge(10);\n",
                "src/c2.js": "import { charge } from './api.js';\nexport const r2 = () => charge(20);\n",
                "src/c3.js": "import { charge } from './api.js';\nexport const r3 = () => charge(30);\n",
                "src/c4.js": "import { charge } from './api.js';\nexport const r4 = () => charge(40);\n",
                "src/c5.js": "import { charge } from './api.js';\nexport const r5 = () => charge(50);\n",
            });
            gitRun(dir, ["init"]);
            gitRun(dir, ["add", "."]);
            gitRun(dir, ["commit", "-m", "init"]);
            await buildGraph(dir, { force: true });

            const graph = loadGraphCached(contextDirFor(dir));

            // 4b. Pre-slice confidenceTiers in computeSymbolPostEditImpact and compileTaskPack
            const impact = computeSymbolPostEditImpact(graph, dir, { file: "src/api.js", limit: 2 });
            assert.equal(impact.callers.length, 2, "displayed callers respect limit");
            assert.ok(impact.confidenceTiers.counts.likely >= 5, `confidenceTiers must count all callers before slice (got ${impact.confidenceTiers.counts.likely})`);

            const pack = compileTaskPack(dir, "src/api.js:charge", { mode: "edit", maxCallers: 2 });
            assert.equal(pack.callers.length, 2, "pack callers respect maxCallers");
            assert.ok(pack.confidenceTiers.counts.likely >= 5, `pack confidenceTiers must count all callers before slice (got ${pack.confidenceTiers.counts.likely})`);

            // 4c. Breaking contract (arity break) lands in WILL BREAK via blastRadiusIn
            writeFileSync(join(dir, "src/api.js"), "export function charge(amount, currency) { return `${amount}${currency}`; }\n", "utf8");
            const report = blastRadiusIn(graph, contextDirFor(dir), [{ path: "src/api.js", status: "modified", ranges: [[1, 1]] }], "working-tree", 2, {
                rootDir: dir, baseRef: "HEAD", includeHistory: false,
            });
            assert.ok(Array.isArray(report.contractBreaks) && report.contractBreaks.length >= 1, "blastRadiusIn must run detectBreakingContracts");
            assert.ok(report.confidenceTiers.counts.willBreak >= 1, "breaking contract must land in WILL BREAK tier");
            assert.ok(report.confidenceTiers.willBreak.some((w) => w.kind === "contract" && w.target === "charge"));

            // 4d. --no-lsp strictly disables LSP even when lspPool is provided
            let lspCalled = false;
            const spyPool = {
                getOrStart: () => { lspCalled = true; return null; },
                requestReferences: () => { lspCalled = true; return []; },
                shutdownAll: async () => {},
            };
            const out = [];
            await runCli(["node", "plexer", "blast", "--no-lsp", "--format", "json"], {
                cwd: dir,
                lspPool: spyPool,
                writeOut: (s) => out.push(s),
                writeErr: () => {},
            });
            assert.equal(lspCalled, false, "--no-lsp must prevent LSP pool invocations on blast");
            const cliReport = JSON.parse(out.join(""));
            assert.ok(cliReport.confidenceTiers.counts.willBreak >= 1, "CLI blast JSON must preserve WILL BREAK contract breaks");
        });
    });

    it("5. pack.js: respects explicit startLine..endLine, renders [truncated at Lx], ranks >2 symbol matches by exported+inDegree, and keeps monorepo git history", async () => {
        await withTempDirAsync(async (root) => {
            const sub = join(root, "packages/sub");
            const longLines = Array.from({ length: 200 }, (_, i) => `export const v${i + 1} = ${i + 1};`);
            writeFiles(sub, {
                "src/long.js": `${longLines.join("\n")}\n`,
                "src/canon.js": "export function targetFn() { return 1; }\n",
                "src/u1.js": "import { targetFn } from './canon.js';\nexport const a = () => targetFn();\n",
                "src/u2.js": "import { targetFn } from './canon.js';\nexport const b = () => targetFn();\n",
                "src/p1.js": "function targetFn() { return 2; }\nexport const x1 = () => targetFn();\n",
                "src/p2.js": "function targetFn() { return 3; }\nexport const x2 = () => targetFn();\n",
                "src/p3.js": "function targetFn() { return 4; }\nexport const x3 = () => targetFn();\n",
            });
            // Git repo lives at monorepo root, NOT packages/sub
            gitRun(root, ["init"]);
            gitRun(root, ["add", "."]);
            gitRun(root, ["commit", "-m", "monorepo initial commit"]);
            await buildGraph(sub, { force: true });

            // 5a. Explicit startLine..endLine (L1-L160 > MAX_WHOLE_FILE_LINES 80) is respected
            const spanPack = compileTaskPack(sub, "src/long.js:L1-L160", { mode: "edit", budgetBytes: 20_000 });
            assert.equal(spanPack.targets[0].startLine, 1);
            assert.equal(spanPack.targets[0].endLine, 160);
            assert.equal(spanPack.targets[0].truncated, false);
            assert.match(spanPack.targets[0].code, /160: export const v160 = 160;/);

            // 5b. Whole-file target truncated at L80 renders [truncated at L80]
            const wholePack = compileTaskPack(sub, "src/long.js", { mode: "edit", budgetBytes: 20_000 });
            assert.equal(wholePack.targets[0].truncated, true);
            assert.match(formatTaskPack(wholePack, { maxBytes: 20_000 }), /\[truncated at L80\]/);

            // 5c. >2 symbol matches ranked by exported + inDegree (resolves exact_symbol, top target is src/canon.js)
            const symPack = compileTaskPack(sub, "targetFn", { mode: "edit", maxTargets: 1 });
            assert.equal(symPack.resolution, "exact_symbol");
            assert.equal(symPack.targets[0].file, "src/canon.js");

            // 5d. Monorepo sub-package retains git history via ancestor resolveGitDirs
            assert.ok(symPack.recentHistory.length >= 1, "monorepo sub-package must retain git history");
            assert.match(symPack.recentHistory[0].subject, /monorepo initial commit/);
        });
    });

    it("6a. workspace: lightweight listWorkspaceRepos skips graph hydration, federateReadRepos pools budgets, and CLI pack/trace/diff/test/diag/blast work at workspace root", async () => {
        await withTempDirAsync(async (wsRoot) => {
            const repoA = join(wsRoot, "svc-a");
            const repoB = join(wsRoot, "svc-b");
            const fillerA = Array.from({ length: 150 }, (_, i) => `export const alpha_${i + 1} = "${"a".repeat(50)}";`).join("\n");
            const fillerB = Array.from({ length: 150 }, (_, i) => `export const beta_${i + 1} = "${"b".repeat(50)}";`).join("\n");
            writeFiles(repoA, {
                "src/orders.js": "export function handleOrder(x) { return saveOrder(x); }\nexport function saveOrder(x) { return x + 1; }\n",
                "src/cli.js": "import { handleOrder } from './orders.js';\nexport function main() { return handleOrder(1); }\n",
                "src/bigA.js": `${fillerA}\n`,
                "test/orders.test.js": "import assert from 'node:assert/strict';\nimport { handleOrder } from '../src/orders.js';\nassert.equal(handleOrder(1), 2);\n",
            });
            writeFiles(repoB, {
                "src/billing.js": "export function billOrder(x) { return x * 2; }\n",
                "src/bigB.js": `${fillerB}\n`,
            });
            gitRun(repoA, ["init"]);
            gitRun(repoA, ["add", "."]);
            gitRun(repoA, ["commit", "-m", "init a"]);
            gitRun(repoB, ["init"]);
            gitRun(repoB, ["add", "."]);
            gitRun(repoB, ["commit", "-m", "init b"]);

            await buildGraph(repoA, { force: true });
            await buildGraph(repoB, { force: true });
            writeWorkspace(wsRoot, { version: 1, children: ["svc-a", "svc-b"] });
            invalidateGraphCaches();

            // 6a-i. listWorkspaceRepos does NOT hydrate graphs into RAM cache
            const listed = listWorkspaceRepos(wsRoot);
            assert.deepEqual(listed.repos.map((r) => r.label), ["svc-a", "svc-b"]);
            assert.deepEqual(listed.missing, []);
            assert.equal(peekGraphCache(contextDirFor(repoA)), null, "listWorkspaceRepos must not hydrate repoA graph");
            assert.equal(peekGraphCache(contextDirFor(repoB)), null, "listWorkspaceRepos must not hydrate repoB graph");

            // 6a-ii. federateReadRepos pools blocks across repos within budget
            const pooled = federateRead(wsRoot, undefined, ["svc-a/src/bigA.js:L1-L150", "svc-b/src/bigB.js:L1-L150"], { maxBytes: 4000 });
            assert.equal(pooled.blocks.length, 2);
            const renderedBytes = Buffer.byteLength(formatReadSpans(pooled), "utf8");
            assert.ok(renderedBytes <= 4600, `pooled workspace read must respect budget (got ${renderedBytes} bytes)`);
            assert.ok(pooled.blocks.some((b) => b.truncated), "oversized pooled blocks must truncate cleanly");

            // Modify a file in svc-a so diff / blast have changes
            writeFileSync(
                join(repoA, "src/orders.js"),
                "export function handleOrder(x) { return saveOrder(x + 2); }\nexport function saveOrder(x) { return x + 1; }\n",
                "utf8",
            );

            const runWsCli = async (args) => {
                const out = [];
                const err = [];
                let exitCode = 0;
                await runCli(["node", "plexer", ...args], {
                    cwd: wsRoot,
                    writeOut: (s) => out.push(s),
                    writeErr: (s) => err.push(s),
                    exit: (c) => { exitCode = c ?? 0; },
                });
                return { out: out.join(""), err: err.join(""), exitCode };
            };

            // pack
            const packRes = await runWsCli(["pack", "svc-a/src/orders.js:handleOrder", "--json"]);
            assert.equal(packRes.exitCode, 0, packRes.err);
            assert.equal(JSON.parse(packRes.out).repo, "svc-a");

            // trace (prefixed & unprefixed)
            const traceRes = await runWsCli(["trace", "handleOrder", "--json"]);
            assert.equal(traceRes.exitCode, 0, traceRes.err);
            assert.equal(JSON.parse(traceRes.out).ok, true);

            // diff
            const diffRes = await runWsCli(["diff", "--json"]);
            assert.equal(diffRes.exitCode, 0, diffRes.err);
            assert.equal(JSON.parse(diffRes.out).workspace, true);

            // test --dry-run
            const testRes = await runWsCli(["test", "svc-a/src/orders.js", "--dry-run", "--json"]);
            assert.equal(testRes.exitCode, 0, testRes.err);
            assert.equal(JSON.parse(testRes.out).workspace, true);

            // diag --no-lsp
            const diagRes = await runWsCli(["diag", "svc-a/src/orders.js", "--no-lsp", "--json"]);
            assert.equal(diagRes.exitCode, 0, diagRes.err);
            assert.equal(JSON.parse(diagRes.out).repo, "svc-a");

            // blast (--file, --diff, default)
            const blastFile = await runWsCli(["blast", "--file", "svc-a/src/orders.js", "--json"]);
            assert.equal(blastFile.exitCode, 0, blastFile.err);
            // CD-044: workspace blast reports workspace-relative paths so the target repo stays unambiguous
            assert.equal(JSON.parse(blastFile.out).file, "svc-a/src/orders.js");

            const blastDiff = await runWsCli(["blast", "--diff", "--json"]);
            assert.equal(blastDiff.exitCode, 0, blastDiff.err);
            const blastDiffJson = JSON.parse(blastDiff.out);
            assert.equal(blastDiffJson.workspace, true);
            assert.ok(blastDiffJson.repos.some((r) => r.repo === "svc-a"));

            const blastFull = await runWsCli(["blast", "--no-lsp", "--format", "json"]);
            assert.equal(blastFull.exitCode, 0, blastFull.err);
            const blastFullJson = JSON.parse(blastFull.out);
            assert.equal(blastFullJson.workspace, true);
            assert.ok(blastFullJson.repos.some((r) => r.repo === "svc-a"));
        });
    });

    it("6b. grep _grepFileTextCache enforces byte-budgeted LRU eviction, SQLite has idx_graph_nodes_name_lower, and queryDirectionalEdges uses pow2 buckets", async () => {
        await withTempDirAsync(async (dir) => {
            const files = {};
            for (let i = 0; i < 12; i++) {
                files[`src/mod_${i}.js`] = `export function fn_${i}() { return "${`payload_${i}_`.repeat(40)}"; }\n`;
            }
            files["src/caller.js"] = [
                ...Array.from({ length: 12 }, (_, i) => `import { fn_${i} } from './mod_${i}.js';`),
                `export function runAll() { return [${Array.from({ length: 12 }, (_, i) => `fn_${i}()`).join(", ")}]; }`,
            ].join("\n");
            writeFiles(dir, files);
            await buildGraph(dir, { force: true });

            const outDir = contextDirFor(dir);
            const graph = loadGraphCached(outDir);

            // 6b-i. Bounded LRU eviction on _grepFileTextCache
            grepGraph(graph, dir, "payload_", { maxTextCacheBytes: 1500 });
            assert.ok(graph._grepFileTextCache instanceof Map);
            assert.ok((graph._grepFileTextCache._bytes ?? 0) <= 1500, `cache bytes must stay <= 1500 (got ${graph._grepFileTextCache._bytes})`);
            assert.ok(graph._grepFileTextCache.size < 12, "LRU must evict oldest entries under tight byte cap");

            // 6b-ii. SQLite idx_graph_nodes_name_lower exists and is used by query plan
            const store = openSqliteStore(outDir, { create: false, readOnly: true });
            const idxRow = store.db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='idx_graph_nodes_name_lower'").get();
            assert.ok(idxRow, "idx_graph_nodes_name_lower must exist in SQLite schema");

            const plan = store.db.prepare("EXPLAIN QUERY PLAN SELECT id FROM graph_nodes WHERE LOWER(name) = ?").all("fn_3");
            assert.ok(plan.some((r) => String(r.detail).includes("idx_graph_nodes_name_lower")), `expected index scan, got ${JSON.stringify(plan)}`);

            const found = queryNodesByNameSqlite(outDir, "FN_3");
            assert.equal(found.length, 1);
            assert.equal(found[0].name, "fn_3");

            // 6b-iii. Power-of-2 placeholder bucketing in queryDirectionalEdges
            store.stmts.clear();
            const ids = Array.from({ length: 12 }, (_, i) => `src/mod_${i}.js#fn_${i}`);
            for (let k = 1; k <= 12; k++) {
                const edges = queryIncomingEdgesSqlite(outDir, ids.slice(0, k));
                assert.ok(edges.length >= k, `expected >= ${k} incoming edges for ${k} ids`);
            }
            const edgeStmtKeys = [...store.stmts.keys()].filter((sql) => sql.includes("FROM graph_edges WHERE target IN ("));
            // Sizes 1..12 bucket into powers of 2: 1, 2, 4, 8, 16 -> at most 5 distinct SQL strings (not 12!)
            assert.ok(edgeStmtKeys.length <= 5, `expected <= 5 pow2 bucketed edge stmts, got ${edgeStmtKeys.length}`);
        });
    });
});
});

describe("capabilities: edit, trace and confidence tiers", () => {
const REPO_ROOT = resolve(import.meta.dirname, "..", "..");

function makeTempRepo(files, opts = {}) {
    const dir = mkdtempSync(join(tmpdir(), "plexer-v5-"));
    for (const [rel, content] of Object.entries(files)) {
        const abs = join(dir, rel);
        mkdirSync(resolve(abs, ".."), { recursive: true });
        writeFileSync(abs, content, "utf8");
    }
    if (opts.git) {
        execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir });
        execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
        execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
        execFileSync("git", ["add", "."], { cwd: dir });
        execFileSync("git", ["commit", "-q", "--no-gpg-sign", "-m", "init"], { cwd: dir });
    }
    return dir;
}

describe("v5 Review Bug Regressions (Bugs #1–#16)", () => {
    it("Bug #4: shouldAutoCompressCommand ignores quotes, heredocs, multiline git commit, and top-level pipes", () => {
        assert.equal(shouldAutoCompressCommand("npm test"), true);
        assert.equal(shouldAutoCompressCommand("npm test || true"), true);
        assert.equal(shouldAutoCompressCommand('echo "run npm test"'), false);
        assert.equal(shouldAutoCompressCommand("node - <<'JS'\nconsole.log('npm test');\nJS"), false);
        assert.equal(shouldAutoCompressCommand('git commit -m "line1\nfixes npm test"'), false);
        assert.equal(shouldAutoCompressCommand("npm test 2>&1 | tail -n 80"), false);
        assert.equal(shouldAutoCompressCommand("pytest | head -n 40"), false);
    });

    it("Bug #7: decodeBatchPayload splits ;; before shorthand, supports Windows paths, aliases, and grep backslashes", () => {
        const multi = decodeBatchPayload(["read:a.js:L1-L10 ;; read:b.js:L1-L10"]);
        assert.deepEqual(multi, [["read", "a.js:L1-L10"], ["read", "b.js:L1-L10"]]);

        const win1 = decodeBatchPayload(["C:/proj/src/a.js:L1-L10"]);
        assert.deepEqual(win1, [["read", "C:/proj/src/a.js:L1-L10"]]);

        const win2 = decodeBatchPayload(["C:\\proj\\src\\a.js:L1-L10"]);
        assert.deepEqual(win2, [["read", "C:\\proj\\src\\a.js:L1-L10"]]);

        const aliases = decodeBatchPayload(["tree src", "trace foo", "edit src/a.js:foo --delete"]);
        assert.deepEqual(aliases[0], ["map", "src"]);
        assert.deepEqual(aliases[1], ["trace", "foo"]);
        assert.deepEqual(aliases[2], ["patch", "src/a.js:foo", "--delete"]);

        const regex = decodeBatchPayload(["grep:foo\\d+bar"]);
        assert.deepEqual(regex, [["grep", "foo\\d+bar"]]);
    });

    it("Bug #8: grepGraph normalizes valid BRE alternation without corrupting || or trailing \\|", async () => {
        const dir = makeTempRepo({
            "src/a.js": "export const x = foo || bar;\nexport const y = alpha;\nexport const z = beta;\n",
        });
        try {
            await buildGraph(dir, { noGitignore: true, noIgnore: true });
            const graph = loadGraphCached(join(dir, "plexer"));
            const bre = grepGraph(graph, dir, "alpha\\|beta");
            assert.equal(bre.totalHits, 2);

            const literalOr = grepGraph(graph, dir, "\\|\\|");
            assert.equal(literalOr.totalHits, 1, "\\|\\| must match only literal ||, not every line");

            const trailingPipe = grepGraph(graph, dir, "alpha\\|");
            assert.equal(trailingPipe.totalHits, 0, "a\\| must not become a| matching every line");
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it("Bug #2 & #10: health check routes slash/dot git refs to base and honors --rule/--severity/--group-by --summary", async () => {
        const dir = makeTempRepo({
            "src/app.js": "export function run() { return 1; }\n",
            "package.json": '{"name":"demo","version":"1.0.0"}\n',
        }, { git: true });
        try {
            execFileSync("git", ["branch", "feature/base-ref"], { cwd: dir });
            execFileSync("git", ["tag", "--no-sign", "v1.0.0"], { cwd: dir });
            writeFileSync(join(dir, "src/app.js"), "export function run() { console.log('debug'); return 2; }\n", "utf8");
            execFileSync("git", ["add", "src/app.js"], { cwd: dir });
            execFileSync("git", ["commit", "-q", "--no-gpg-sign", "-m", "change"], { cwd: dir });
            await buildGraph(dir, { noGitignore: true, noIgnore: true });

            const out1 = [];
            const code1 = await runHealthCli(["check", "feature/base-ref", "--no-refresh", "--stateless", "--json"], {
                cwd: dir, stdout: (s) => out1.push(s), stderr: () => {},
            });
            const parsed1 = JSON.parse(out1.join(""));
            assert.equal(code1, 0);
            assert.equal(parsed1.basis, "feature/base-ref...HEAD");
            assert.equal(parsed1.changedFilesCount, 1, "slash git ref must diff against branch, not act as --in prefix");

            const out2 = [];
            await runHealthCli(["scan", "--no-refresh", "--stateless", "--summary", "--group-by", "rule"], {
                cwd: dir, stdout: (s) => out2.push(s), stderr: () => {},
            });
            assert.match(out2.join(""), /Grouped by rule/, "--group-by rule --summary must render grouped breakdown");

            const out3 = [];
            const code3 = await runHealthCli(["scan", "--no-refresh", "--stateless", "--rule", "nonexistent_rule", "--fail-on", "low", "--json"], {
                cwd: dir, stdout: (s) => out3.push(s), stderr: () => {},
            });
            const parsed3 = JSON.parse(out3.join(""));
            assert.equal(code3, 0, "--fail-on must evaluate against filtered rule subset");
            assert.equal(parsed3.failCheck.failed, false);
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it("Bug #11: runHealthScan cache invalidates when package.json or .plexerrc.json changes", async () => {
        const dir = makeTempRepo({
            "src/a.js": "export function a() { return 1; }\n",
            "package.json": '{"name":"demo","version":"1.0.0"}\n',
        });
        try {
            await buildGraph(dir, { noGitignore: true, noIgnore: true });
            const r1 = await runHealthScan(dir, { noRefresh: true, noSave: true, noGit: true });
            writeFileSync(join(dir, ".plexerrc.json"), JSON.stringify({ layers: [{ from: "src", forbid: ["lib"] }] }), "utf8");
            const r2 = await runHealthScan(dir, { noRefresh: true, noSave: true, noGit: true });
            assert.notEqual(r1, r2, "scanResultLru must not return cached object reference after .plexerrc.json change");
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it("Bug #13 & #14 (Q6): no private runners are hardcoded; Luau projects use public lune; extraTestRunners opt in custom runners", () => {
        // Private project-specific runners are not recognized by default...
        assert.equal(isTestRunnerCommand("python3 tools/run_specs.py run --agent"), false);
        // ...but users can opt in via the extraTestRunners middleware config
        assert.equal(isTestRunnerCommand("python3 tools/run_specs.py run --agent", { extraTestRunners: ["python3 tools/run_specs.py"] }), true);
        assert.equal(isTestRunnerCommand("python3 tools/other.py run", { extraTestRunners: ["python3 tools/run_specs.py"] }), false);
        assert.equal(isTestRunnerCommand("lune run tests/math.spec.luau"), true);
        const dir = makeTempRepo({
            "default.project.json": '{"name":"demo","tree":{"$className":"DataModel"}}',
            "src/a.luau": "return 1\n",
            "tools/run_specs.py": "print('ok')\n",
        });
        try {
            const runner = detectTestRunner(dir);
            assert.equal(runner?.kind, "lune");
            assert.deepEqual(runner.baseArgs, ["run"], "lune runner must not hardcode a timeout in baseArgs");
            assert.equal(runner.supportsFileArgs, true);
            // Bug #14: Luau LSP config stays portable (no private roblox-dev definitions)
            const extras = resolveLuauLspExtras(dir);
            assert.equal(extras.isRobloxProject, true);
            assert.equal(JSON.stringify(extras).includes("roblox-dev"), false, "Luau LSP extras must stay portable");
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it("Bug #5b: outgoing dynamic_import edges do not emit backwards drift links", () => {
        const graph = {
            nodes: [
                { id: "src/caller.js", path: "src/caller.js", kind: "file", name: "caller.js" },
                { id: "src/target.js", path: "src/target.js", kind: "file", name: "target.js" },
                { id: "test/caller.test.js", path: "test/caller.test.js", kind: "file", name: "caller.test.js" },
            ],
            edges: [
                { source: "src/caller.js", target: "src/target.js", relation: "dynamic_load", refKind: "dynamic_import" },
                { source: "test/caller.test.js", target: "src/target.js", relation: "dynamic_load", refKind: "dynamic_import" },
            ],
        };
        assert.deepEqual(collectCoupledArtifacts(graph, ["src/caller.js"]), []);
        assert.deepEqual(collectCoupledArtifacts(graph, ["test/caller.test.js"]), []);
        const incoming = collectCoupledArtifacts(graph, ["src/target.js"]);
        assert.equal(incoming.length, 1);
        assert.equal(incoming[0].path, "src/caller.js");
    });

    it("Bug #9 + Hybrid LSP freshness: defers async diagnostics to PreInvocation drain and clears when fixed", () => {
        const repoRoot = "/tmp/fake-repo";
        const rel = "src/a.ts";
        let cachedSnap = { warm: true, diagnostics: [], version: 1, updatedAt: Date.now() - 50, langId: "typescript" };
        const fakePool = {
            notifyFileChanged: () => ({ warm: true, queued: true }),
            getCachedDiagnostics: () => cachedSnap,
        };
        const agyState = {};
        const immediate = collectPostEditLspAdvisory({
            repoRoot, absRoot: repoRoot, rel, afterText: "const x: number = 'bad';\n",
            touchedLines: [1], agyState, opts: { lspPool: fakePool },
        });
        assert.equal(immediate, null, "stale version snapshot should defer with 0ms wait");
        assert.equal(agyState.pendingLspFiles.length, 1);

        // Next turn: server publishes new diagnostic with incremented version
        cachedSnap = {
            warm: true,
            diagnostics: [{ file: rel, line: 1, col: 7, severity: "error", code: "TS2322", message: "Type string is not assignable to number" }],
            version: 2, updatedAt: Date.now() + 10, langId: "typescript",
        };
        const drained1 = drainPendingLspDiagnostics(agyState, { lspPool: fakePool });
        assert.equal(drained1.length, 1);
        assert.match(drained1[0], /TS2322/);

        // Edit #2 fixes error -> diagnostics arrive empty -> clears lastLspDiags
        collectPostEditLspAdvisory({
            repoRoot, absRoot: repoRoot, rel, afterText: "const x: number = 1;\n",
            touchedLines: [1], agyState, opts: { lspPool: fakePool },
        });
        cachedSnap = { warm: true, diagnostics: [], version: 3, updatedAt: Date.now() + 20, langId: "typescript" };
        drainPendingLspDiagnostics(agyState, { lspPool: fakePool });

        // Edit #3 re-introduces exact same error -> MUST surface again (not masked!)
        collectPostEditLspAdvisory({
            repoRoot, absRoot: repoRoot, rel, afterText: "const x: number = 'bad';\n",
            touchedLines: [1], agyState, opts: { lspPool: fakePool },
        });
        cachedSnap = {
            warm: true,
            diagnostics: [{ file: rel, line: 1, col: 7, severity: "error", code: "TS2322", message: "Type string is not assignable to number" }],
            version: 4, updatedAt: Date.now() + 30, langId: "typescript",
        };
        const finalOut = drainPendingLspDiagnostics(agyState, { lspPool: fakePool });
        assert.equal(finalOut.length, 1);
        assert.match(finalOut[0], /TS2322/);
    });
});

describe("v5 Capabilities (LSP Fusion, Upgraded Edit, Confidence Tiers, Trace)", () => {
    it("LSP fusion: fuseLspReferencesForSymbol upgrades callers and rename discovers LSP-only files", async () => {
        const dir = makeTempRepo({
            "src/lib.js": "export function calcTax(x) {\n  return x * 0.1;\n}\n",
            "src/static-caller.js": "import { calcTax } from './lib.js';\nexport function run() { return calcTax(10); }\n",
            "src/dynamic-caller.js": "export function invoke(mod) { return mod.calcTax(5); }\n",
        });
        try {
            await buildGraph(dir, { noGitignore: true, noIgnore: true });
            const graph = loadGraphCached(join(dir, "plexer"));
            const sym = graph.nodes.find((n) => n.name === "calcTax");
            const fakePool = {
                queryTypeEdges: async () => ({
                    langId: "typescript",
                    references: [
                        { file: "src/static-caller.js", line: 2, character: 31 },
                        { file: "src/dynamic-caller.js", line: 1, character: 41 },
                    ],
                    implementations: [],
                }),
            };
            const fused = await fuseLspReferencesForSymbol({ lspPool: fakePool, repoRoot: dir, graph, symbol: sym });
            assert.equal(fused.used, true);
            assert.equal(fused.hits.length, 2);
            assert.equal(fused.hits[0].lspVerified, true);

            const merged = mergeLspHitsIntoCallers([], fused.hits);
            assert.equal(merged.length, 2);

            const renameRes = await applyPlexerRename(dir, "src/lib.js:calcTax", "computeTax", { lspPool: fakePool, dryRun: true });
            assert.equal(renameRes.ok, true);
            assert.equal(renameRes.lspUsed, true);
            assert.ok(renameRes.files.some((f) => f.file === "src/dynamic-caller.js"), "LSP fusion should bring dynamic-caller.js into rename plan");
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it("Upgraded plexer edit: supports mode aliases, delta LSP check, and atomic strictLsp rollback", async () => {
        const dir = makeTempRepo({
            "src/math.js": "export function add(a, b) {\n  return a + b;\n}\n",
        });
        try {
            await buildGraph(dir, { noGitignore: true, noIgnore: true });
            const parsed = parseCliArgv(["node", "plexer", "edit", "src/math.js:add", "--mode", "insert-after", "--body", "export const TWO = 2;", "--strict-lsp"]);
            assert.equal(parsed.command, "patch");
            assert.equal(parsed.opts.strictLsp, true);

            const ins = await applyPlexerPatch(dir, "src/math.js:add", {
                mode: "insert-after", body: "export function sub(a, b) { return a - b; }", noRefresh: true,
            });
            assert.equal(ins.ok, true);
            assert.match(readFileSync(join(dir, "src/math.js"), "utf8"), /function sub/);

            // strictLsp rollback on newly introduced LSP error
            let callCount = 0;
            const strictPool = {
                getCachedDiagnostics: () => ({ diagnostics: [] }),
                notifyFileChanged: () => {},
                runDiagnostics: async () => {
                    callCount++;
                    return callCount === 1
                        ? { ok: true, source: "lsp", diagnostics: [] }
                        : { ok: true, source: "lsp", diagnostics: [{ file: "src/math.js", line: 2, severity: "error", code: "TS2322", message: "Bad return type" }] };
                },
            };
            const before = readFileSync(join(dir, "src/math.js"), "utf8");
            const bad = await applyPlexerPatch(dir, "src/math.js:add", {
                body: "export function add(a, b) {\n  return 'oops';\n}",
                lspPool: strictPool,
                strictLsp: true,
                noRefresh: true,
            });
            assert.equal(bad.ok, false);
            assert.equal(bad.rolledBack, true);
            assert.equal(readFileSync(join(dir, "src/math.js"), "utf8"), before, "strictLsp must atomically roll back file contents");

            // RA-011: strictLsp fails closed when the LSP reports source "none" (no server), writing zero files
            const nonePool = {
                getCachedDiagnostics: () => null,
                notifyFileChanged: () => {},
                runDiagnostics: async () => ({ ok: true, diagnostics: [] }),
            };
            const unavailable = await applyPlexerPatch(dir, "src/math.js:add", {
                body: "export function add(a, b) {\n  return a - b;\n}",
                lspPool: nonePool,
                strictLsp: true,
                noRefresh: true,
            });
            assert.equal(unavailable.ok, false);
            assert.equal(unavailable.lspUnavailable, true);
            assert.equal(unavailable.rolledBack, false, "nothing was written, so nothing to roll back");
            assert.match(unavailable.error, /source "none".*Zero files were written/);
            assert.equal(readFileSync(join(dir, "src/math.js"), "utf8"), before);
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it("Confidence tiers & bidirectional plexer trace across blast, pack, CLI, and MCP", async () => {
        const dir = makeTempRepo({
            "src/cli/main.js": "import { handleOrder } from '../service/orders.js';\nexport function main(req) { return handleOrder(req); }\n",
            "src/service/orders.js": "import { saveRow } from '../storage/db.js';\nexport function handleOrder(req) { return saveRow(req); }\n",
            "src/storage/db.js": "export function saveRow(row) { return row; }\n",
            "test/orders.test.js": "import { handleOrder } from '../src/service/orders.js';\nexport function testOrder() { return handleOrder({}); }\n",
        }, { git: true });
        try {
            await buildGraph(dir, { noGitignore: true, noIgnore: true });
            const graph = loadGraphCached(join(dir, "plexer"));

            // Confidence tiers unit + blast + pack
            const tiers = buildConfidenceTiers({
                impacted: [
                    { node: { id: "a", name: "fnA", path: "src/a.js" }, depth: 1, lspVerified: true, via: "lsp_reference" },
                    { node: { id: "b", name: "fnB", path: "src/b.js" }, depth: 1, via: "calls" },
                    { node: { id: "c", name: "fnC", path: "src/c.js" }, depth: 2, via: "calls" },
                ],
                artifactLinks: [{ sourcePath: "package.json", relation: "manifest_link", isRuntime: true }],
                tests: ["test/orders.test.js"],
            });
            assert.equal(tiers.counts.willBreak, 1);
            assert.equal(tiers.counts.likely, 2);
            assert.equal(tiers.counts.may, 2);
            const tierLines = formatConfidenceTiersText(tiers);
            assert.match(tierLines.join("\n"), /WILL BREAK \(1\).*LIKELY \(2\).*MAY \(2\)/s);

            const blast = blastRadius(graph, [{ path: "src/storage/db.js", status: "modified", ranges: [[1, 1]] }], "working tree", { depth: 2 });
            assert.ok(blast.confidenceTiers);
            assert.ok(blast.confidenceTiers.counts.likely >= 1);
            assert.match(textReport(blast), /LIKELY \(/);

            const pack = compileTaskPack(dir, "src/service/orders.js:handleOrder", { mode: "edit" });
            assert.ok(pack.confidenceTiers);
            assert.match(formatTaskPack(pack), /Impact Confidence|LIKELY/);

            // Bidirectional trace
            const tr = traceExecutionFlow(graph, "handleOrder", { direction: "both", depth: 4 });
            assert.equal(tr.ok, true);
            assert.ok(tr.matches[0].upstream.length >= 1);
            assert.ok(tr.matches[0].downstream.length >= 1);
            const txt = formatTraceText(tr);
            assert.match(txt, /UP \(entrypoints -> target/);
            assert.match(txt, /DOWN \(target -> sinks\/artifacts/);
            assert.match(txt, /src\/cli\/main\.js:main/);
            assert.match(txt, /src\/storage\/db\.js:saveRow/);

            // CLI trace + MCP batch trace + MCP edit alias
            const cliOut = [];
            await runCli(["node", "plexer", "trace", "handleOrder", "--json"], {
                cwd: dir, writeOut: (s) => cliOut.push(s), writeErr: () => {},
            });
            assert.equal(JSON.parse(cliOut.join("")).ok, true);

            const mcpTrace = await callTool(dir, "plexer_batch", { ops: [{ op: "trace", target: "handleOrder" }] });
            assert.equal(mcpTrace.isError, false);
            assert.match(mcpTrace.text, /src\/storage\/db\.js:saveRow/);

            const mcpEdit = await callTool(dir, "plexer_edit", {
                action: "edit", target: "src/storage/db.js:saveRow", mode: "insert_after",
                body: "export const DB_OK = true;", dry_run: true,
            });
            assert.equal(mcpEdit.isError, false);
            assert.match(mcpEdit.text, /\[dry-run\] patched/);
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });
});
});

describe("capabilities: recheck, coupled inline and edit CLI", () => {
describe('Wave 1-2 v4.7 principled fixes & review hardening', () => {
    it('does not falsely flag CI workflow files for literal positional param names, while still catching missing CLI flags, deploy env vars, and helm/infra schemas', () => {
        const root = mkdtempSync(join(tmpdir(), 'px-recheck-wf-'));
        try {
            mkdirSync(join(root, 'src'), { recursive: true });
            mkdirSync(join(root, '.github/workflows'), { recursive: true });
            mkdirSync(join(root, 'deploy'), { recursive: true });
            mkdirSync(join(root, 'infra'), { recursive: true });
            mkdirSync(join(root, 'helm'), { recursive: true });
            mkdirSync(join(root, 'k8s'), { recursive: true });
            writeFileSync(
                join(root, 'src/calc.js'),
                'export function computePrice(items, currency) {\n  if (!currency) throw new Error("currency is required");\n  if (!process.env.WEBHOOK_SECRET) throw new Error("WEBHOOK_SECRET is required");\n  if (!process.env.PORT) throw new Error("PORT is required");\n  if (!process.argv.includes("--tenant")) throw new Error("--tenant is required");\n  return { items, currency };\n}\n',
            );
            writeFileSync(
                join(root, '.github/workflows/ci.yml'),
                'jobs:\n  smoke:\n    env:\n      NODE_ENV: test\n    steps:\n      - run: node src/calc.js # --tenant\n',
            );
            writeFileSync(
                join(root, 'k8s/app.yaml'),
                'spec:\n  containers:\n    - name: app\n      image: app:latest\n      command: ["node", "src/calc.js"]\n',
            );
            writeFileSync(
                join(root, 'deploy/docker-compose.yml'),
                'services:\n  api:\n    environment:\n      PORT: "8080"\n',
            );
            writeFileSync(
                join(root, 'infra/api.openapi.yaml'),
                'openapi: 3.0.0\ncomponents:\n  schemas:\n    Req:\n      properties:\n        amount:\n          type: integer\n',
            );
            writeFileSync(
                join(root, 'helm/values.yaml'),
                'service:\n  port: 8080\n',
            );

            // Positional param name must NOT trigger missing-field drift on a pure CI workflow.
            assert.deepEqual(recheckRuntimeArtifactDrift(root, {
                file: 'src/calc.js',
                artifactPath: '.github/workflows/ci.yml',
                tokens: [],
                requiredAdditions: ['currency'],
            }), []);

            // Missing required CLI flag MUST still trigger on `- run: ...` even with trailing `# --tenant` comment.
            assert.deepEqual(recheckRuntimeArtifactDrift(root, {
                file: 'src/calc.js',
                artifactPath: '.github/workflows/ci.yml',
                tokens: [],
                requiredAdditions: ['--tenant'],
            }), [{ ref: '--tenant', text: 'lacks --tenant' }]);

            // Non-underscore env key (PORT) referenced via process.env.PORT MUST trigger on workflow with env block.
            assert.deepEqual(recheckRuntimeArtifactDrift(root, {
                file: 'src/calc.js',
                artifactPath: '.github/workflows/ci.yml',
                tokens: [],
                requiredAdditions: ['PORT'],
            }), [{ ref: 'PORT', text: 'lacks PORT' }]);

            // Runner-only k8s deployment YAML must NOT falsely flag positional param names like currency.
            assert.deepEqual(recheckRuntimeArtifactDrift(root, {
                file: 'src/calc.js',
                artifactPath: 'k8s/app.yaml',
                tokens: [],
                requiredAdditions: ['currency'],
            }), []);

            // Superseded CLI flag (--tenant replaced by --tenant-id) must clear cleanly.
            writeFileSync(join(root, 'src/calc2.js'), 'export function run(args) {\n  if (!args.includes("--tenant-id")) throw new Error("--tenant-id is required");\n}\n');
            assert.deepEqual(recheckRuntimeArtifactDrift(root, {
                file: 'src/calc2.js',
                artifactPath: '.github/workflows/ci.yml',
                tokens: [],
                requiredAdditions: ['--tenant'],
            }), []);

            // Missing required env var MUST still trigger on deploy/docker-compose.yml.
            assert.deepEqual(recheckRuntimeArtifactDrift(root, {
                file: 'src/calc.js',
                artifactPath: 'deploy/docker-compose.yml',
                tokens: [],
                requiredAdditions: ['WEBHOOK_SECRET'],
            }), [{ ref: 'WEBHOOK_SECRET', text: 'lacks WEBHOOK_SECRET' }]);

            // Missing required field MUST still trigger on infra/api.openapi.yaml & helm/values.yaml.
            assert.deepEqual(recheckRuntimeArtifactDrift(root, {
                file: 'src/calc.js',
                artifactPath: 'infra/api.openapi.yaml',
                tokens: [],
                requiredAdditions: ['currency'],
            }), [{ ref: 'currency', text: 'lacks currency' }]);
            assert.deepEqual(recheckRuntimeArtifactDrift(root, {
                file: 'src/calc.js',
                artifactPath: 'helm/values.yaml',
                tokens: [],
                requiredAdditions: ['currency'],
            }), [{ ref: 'currency', text: 'lacks currency' }]);
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    });

    it('prunes graph-disconnected lexical filler hits while preserving legitimate subQueryTopHit and graph neighbors', () => {
        const hits = [
            { pointer: 'src/pricing.js:L1-L5', title: 'calc (named in prompt)', pinned: true, score: 1, code: '1: export function calc() {}' },
            { pointer: 'src/unrelated.js:L1-L5', title: 'BASE_UNIT', score: 0.02, code: '1: export const BASE_UNIT = 1;' },
            { pointer: 'src/consumer.js:L1-L5', title: 'useCalc', score: 0.2, code: '1: calc();' },
            { pointer: 'src/webhook.js:L1-L5', title: 'retryWebhook', score: 0.22, subQueryTopHit: true, code: '1: export function retryWebhook() {}' },
        ];
        const linkedFn = (_g, f) => (f === 'src/pricing.js' ? new Set(['src/pricing.js', 'src/consumer.js']) : new Set([f]));
        const pruned = pruneDisconnectedUnpinnedHits(hits, {}, 'Update `calc` and update unit tests', {}, linkedFn);
        assert.deepEqual(pruned.map((h) => h.pointer), ['src/pricing.js:L1-L5', 'src/consumer.js:L1-L5', 'src/webhook.js:L1-L5']);
    });

    it('delivers coupled artifacts, windowed >32L artifacts, and 3 tiny sibling locales through formatRetrieval, while rejecting symlinks/secrets and clipped (complete) labels', () => {
        const root = mkdtempSync(join(tmpdir(), 'px-coupled-e2e-'));
        const outside = mkdtempSync(join(tmpdir(), 'px-outside-'));
        try {
            mkdirSync(join(root, 'src'), { recursive: true });
            mkdirSync(join(root, 'test'), { recursive: true });
            mkdirSync(join(root, 'specs'), { recursive: true });
            mkdirSync(join(root, 'locales/en'), { recursive: true });
            mkdirSync(join(root, 'locales/es'), { recursive: true });
            mkdirSync(join(root, 'locales/fr'), { recursive: true });

            writeFileSync(join(outside, 'secret.txt'), 'SUPER_SECRET_TOKEN=12345\n');
            writeFileSync(join(root, '.env'), 'DB_PASSWORD=topsecret\n');
            symlinkSync(join(outside, 'secret.txt'), join(root, 'specs/escape.yaml'));
            symlinkSync(join(root, '.env'), join(root, 'specs/env-link.yaml'));

            const bigSpecLines = Array.from({ length: 45 }, (_, i) => `  line_${i + 1}: value_${i + 1}`);
            bigSpecLines[19] = '  reasonCode: { type: string }';
            writeFileSync(join(root, 'specs/large.openapi.yaml'), bigSpecLines.join('\n') + '\n');
            writeFileSync(join(root, 'specs/longline.json'), `{"long":"${'x'.repeat(240)}"}\n`);
            writeFileSync(join(root, 'test/calc.test.js'), 'import assert from "node:assert";\nassert.ok(true);\n');
            for (const lang of ['en', 'es', 'fr']) {
                writeFileSync(join(root, `locales/${lang}/msg.json`), `{\n  "due": "{total} {currency}"\n}\n`);
            }

            // 1. Windowed >32L artifact + test + prompt containing "internal API" and "without changing logging" must render through formatRetrieval.
            const realHits = [{ pointer: 'src/calc.js:L1-L3', title: 'calc (named in prompt)', pinned: true, completeSpan: true, code: '1: export function calc() {}\n2: // ok\n3: export const x = 1;' }];
            inlineCoupledEditContext(root, realHits, {
                coEditPointers: ['test/calc.test.js [test]'],
                coupledArtifacts: [
                    { path: 'specs/escape.yaml', relation: 'schema_link', label: 'schema', line: 1 },
                    { path: 'specs/env-link.yaml', relation: 'schema_link', label: 'schema', line: 1 },
                    { path: 'specs/large.openapi.yaml', relation: 'schema_link', label: 'schema', line: 20 },
                ],
                prompt: 'Update the internal API `calc` without changing logging, and update unit tests.',
                maxTotalBytes: 4200,
                opts: { astraCodexProfile: true },
            });
            assert.equal(realHits.some((h) => h.pointer.includes('escape.yaml')), false);
            assert.equal(realHits.some((h) => h.pointer.includes('env-link.yaml')), false);
            const rendered = formatRetrieval({ hits: realHits, isEditPrompt: true }, 4, { astraCodexProfile: true, prompt: 'Update `calc`' });
            assert.ok(rendered.includes('reasonCode: { type: string }'), 'windowed >32L coupled artifact must survive formatRetrieval');
            assert.ok(rendered.includes('assert.ok(true)'), 'compact test must survive formatRetrieval');
            assert.ok(!rendered.includes('SUPER_SECRET_TOKEN') && !rendered.includes('DB_PASSWORD'));

            // 2. Clipped long line must NOT be advertised as (complete).
            const clippedHits = [{ pointer: 'src/calc.js:L1-L1', title: 'calc', pinned: true, completeSpan: true, code: '1: export function calc() {}' }];
            inlineCoupledEditContext(root, clippedHits, {
                coEditPointers: [],
                coupledArtifacts: [{ path: 'specs/longline.json', relation: 'schema_link', label: 'schema', line: 1 }],
                prompt: 'Update `calc` payload schema.',
                maxTotalBytes: 4200,
                opts: { neonHighProfile: true },
            });
            const clippedRendered = formatRetrieval({ hits: clippedHits, isEditPrompt: true }, 4, { neonHighProfile: true, prompt: 'Update `calc`' });
            assert.ok(!/longline\.json[^\n]*\(complete\)/.test(clippedRendered), 'clipped line must not be marked (complete)');

            // 3. 3 tiny sibling locales all inline within budget.
            const localeHits = [{ pointer: 'src/calc.js:L1-L1', title: 'calc', pinned: true, completeSpan: true, code: '1: export function calc() {}' }];
            inlineCoupledEditContext(root, localeHits, {
                coEditPointers: [],
                coupledArtifacts: [
                    { path: 'locales/en/msg.json', relation: 'mount_link', label: 'mount', line: 2 },
                    { path: 'locales/es/msg.json', relation: 'mount_link', label: 'mount', line: 2 },
                    { path: 'locales/fr/msg.json', relation: 'mount_link', label: 'mount', line: 2 },
                ],
                prompt: 'Add dueDate to `calc` statement vars.',
                maxTotalBytes: 4200,
                opts: { astraCodexProfile: true },
            });
            const localeRendered = formatRetrieval({ hits: localeHits, isEditPrompt: true }, 4, { astraCodexProfile: true, prompt: 'Add dueDate' });
            assert.ok(localeRendered.includes('locales/en/msg.json'));
            assert.ok(localeRendered.includes('locales/es/msg.json'));
            assert.ok(localeRendered.includes('locales/fr/msg.json'));

            // 4. Internal-only refactor suppresses coupled artifacts and respects do-not-modify-tests.
            const ncHits = [
                { pointer: 'src/calc.js:L1-L1', title: 'calc', pinned: true, completeSpan: true, code: '1: export function calc() {}' },
                { pointer: 'specs/large.openapi.yaml', title: 'large.openapi.yaml', score: 0.4 },
            ];
            inlineCoupledEditContext(root, ncHits, {
                coEditPointers: ['test/calc.test.js [test]'],
                coupledArtifacts: [{ path: 'specs/large.openapi.yaml', relation: 'schema_link', label: 'schema', line: 20 }],
                prompt: 'Refactor `calc` internally without changing public behavior; do not modify existing tests.',
                maxTotalBytes: 4200,
                opts: { astraCodexProfile: true },
            });
            assert.equal(ncHits.some((h) => h.coupledInline), false);
        } finally {
            rmSync(root, { recursive: true, force: true });
            rmSync(outside, { recursive: true, force: true });
        }
    });

    it('applies --batch - and @file.json atomically, summarizes 5+ files, and returns valid --json errors on missing/sensitive/invalid inputs', async () => {
        const root = mkdtempSync(join(tmpdir(), 'px-batch-cli-'));
        try {
            mkdirSync(join(root, 'src'), { recursive: true });
            writeFileSync(join(root, '.env'), 'SECRET=xyz\n');
            const ops = [];
            for (let i = 1; i <= 5; i++) {
                writeFileSync(join(root, `src/f${i}.js`), `export const v${i} = oldFn(1);\n`);
                ops.push({ file: `src/f${i}.js`, find: 'oldFn(1)', replace: 'oldFn(1, "tag")' });
            }
            const opsFile = join(root, 'ops.json');
            writeFileSync(opsFile, JSON.stringify(ops));

            const runPatch = async (opts, stdinText = '') => {
                const outLines = [];
                const errLines = [];
                let exitCode = 0;
                const ctx = {
                    cwd: root,
                    queryRoot: () => root,
                    getGlobalDir: () => join(root, '.plexer'),
                    getSessionId: () => null,
                    io: { stdinText },
                    outLine: (l) => outLines.push(l),
                    errLine: (l) => errLines.push(l),
                    exit: (c) => { exitCode = c; },
                };
                await executePatchAction(ctx, null, { refresh: false, ...opts });
                return { exitCode, out: outLines.join('\n'), err: errLines.join('\n') };
            };

            // Actual apply via --batch - (stdin) + compact summary.
            const applied = await runPatch({ batch: '-' }, JSON.stringify(ops));
            assert.equal(applied.exitCode, 0, applied.err);
            assert.match(applied.out, /patched 5 file\(s\) atomically/);
            assert.match(applied.out, /3 more file diff\(s\) omitted/);
            assert.equal(readFileSync(join(root, 'src/f5.js'), 'utf8'), 'export const v5 = oldFn(1, "tag");\n');

            // Actual apply via @ops2.json file path.
            const ops2 = ops.map((_, idx) => ({ file: `src/f${idx + 1}.js`, find: '"tag"', replace: '"v2"' }));
            writeFileSync(join(root, 'ops2.json'), JSON.stringify(ops2));
            const appliedFile = await runPatch({ batch: '@ops2.json' });
            assert.equal(appliedFile.exitCode, 0, appliedFile.err);
            assert.equal(readFileSync(join(root, 'src/f3.js'), 'utf8'), 'export const v3 = oldFn(1, "v2");\n');

            // --body-file success and sensitive path rejection.
            writeFileSync(join(root, 'body.js'), 'export const v1 = oldFn(2, "body");\n');
            const bodyOut = [];
            let bodyExit = 0;
            const bodyCtx = {
                cwd: root, queryRoot: () => root, getGlobalDir: () => join(root, '.plexer'), getSessionId: () => null,
                io: {}, outLine: (l) => bodyOut.push(l), errLine: () => {}, exit: (c) => { bodyExit = c; },
            };
            await executePatchAction(bodyCtx, 'src/f1.js:L1-L1', { bodyFile: 'body.js', refresh: false });
            assert.equal(bodyExit, 0);
            assert.equal(readFileSync(join(root, 'src/f1.js'), 'utf8'), 'export const v1 = oldFn(2, "body");\n');
            bodyOut.length = 0;
            await executePatchAction(bodyCtx, 'src/f1.js:L1-L1', { bodyFile: '.env', json: true, refresh: false });
            assert.equal(bodyExit, 1);
            assert.equal(JSON.parse(bodyOut.join('\n')).ok, false);

            // Missing .json path emits clean file-not-found JSON error when --json is set.
            const missing = await runPatch({ batch: 'does-not-exist.json', json: true });
            assert.equal(missing.exitCode, 1);
            const missingObj = JSON.parse(missing.out);
            assert.equal(missingObj.ok, false);
            assert.match(missingObj.error, /file not found/i);

            // Sensitive path (@.env) is rejected before reading.
            const sens = await runPatch({ batch: '@.env', json: true });
            assert.equal(sens.exitCode, 1);
            const sensObj = JSON.parse(sens.out);
            assert.equal(sensObj.ok, false);
            assert.match(sensObj.error, /sensitive path/i);
            assert.ok(!sens.out.includes('SECRET=xyz'));

            // Malformed JSON emits valid --json error.
            const bad = await runPatch({ batch: '[not-json', json: true });
            assert.equal(bad.exitCode, 1);
            assert.equal(JSON.parse(bad.out).ok, false);
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    });

    it('RA-014 & RA-069: rename fails closed without AST unless unsafeRegex:true; patch replace:"" deletes cleanly', async () => {
        const { applyMultiFilePatch } = await import('../../src/edit/patch.js');
        const { applyPlexerRename } = await import('../../src/edit/rename.js');
        const root = mkdtempSync(join(tmpdir(), 'plexer-reg-ra069-'));
        try {
            mkdirSync(join(root, 'src'), { recursive: true });
            writeFileSync(join(root, 'src/a.js'), 'const a = 1;\nconst b = 2;\nconst c = 3;\n', 'utf8');
            writeFileSync(join(root, 'src/use.nim'), 'import oldThing\nlet x = oldThing()\n', 'utf8');
            await buildGraph(root, { noGitignore: true, noIgnore: true, quiet: true });

            // RA-014: AST-unavailable extension (.nim) fails closed unless unsafeRegex: true
            const g = loadGraphCached(contextDirFor(root));
            const nimGraph = {
                ...g,
                nodes: [...g.nodes, { id: 'src/use.nim#oldThing', name: 'oldThing', kind: 'function', path: 'src/use.nim', span: 'L1-L2', exported: true }],
            };
            const refused = await applyPlexerRename(root, 'oldThing', 'newThing', { graph: nimGraph, dryRun: true });
            assert.equal(refused.ok, false);
            assert.equal(refused.astUnavailable, true);
            assert.match(refused.error, /unsafeRegex/i);
            const allowed = await applyPlexerRename(root, 'oldThing', 'newThing', { graph: nimGraph, dryRun: true, unsafeRegex: true });
            assert.equal(allowed.ok, true);

            // Missing find must fail cleanly instead of writing "undefined"
            const missingFind = await applyMultiFilePatch(root, [{ file: 'src/a.js', replace: 'x' }], { noRefresh: true });
            assert.equal(missingFind.ok, false);

            // Empty replace removes matched line content cleanly without throwing
            const del = await applyMultiFilePatch(root, [{ file: 'src/a.js', find: 'const b = 2;\n', replace: '' }], { noRefresh: true });
            assert.equal(del.ok, true, del.error || '');
            assert.equal(readFileSync(join(root, 'src/a.js'), 'utf8'), 'const a = 1;\nconst c = 3;\n');
        } finally {
            closeSqliteStores(contextDirFor(root));
            rmSync(root, { recursive: true, force: true });
        }
    });
});
});
