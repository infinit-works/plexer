import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { buildGraph } from "../src/graph/build.js";
import { traceExecutionFlow, resolveTraceTargetNodes } from "../src/graph/trace.js";
import { compileTaskPack, formatTaskPack } from "../src/graph/pack.js";
import { buildFoldedFileView } from "../src/ask/fold.js";
import { computeGuardedReadDelta, recordReadSnapshot } from "../src/ask/read-delta.js";
import { formatReadSpans } from "../src/ask/read-spans.js";
import { blastRadiusIn, computeSymbolPostEditImpact } from "../src/blast/blast.js";
import { buildConfidenceTiers, classifyHitConfidence } from "../src/util/confidence.js";
import { grepGraph } from "../src/search/grep.js";
import { invalidateGraphCaches, loadGraphCached, peekGraphCache } from "../src/context/graph-store.js";
import { contextDirFor } from "../src/context/node-file.js";
import { openSqliteStore, closeSqliteStores } from "../src/storage/sqlite-store.js";
import { queryIncomingEdgesSqlite, queryNodesByNameSqlite } from "../src/storage/sqlite-query.js";
import { federateRead, listWorkspaceRepos, writeWorkspace } from "../src/workspace/workspace.js";
import { runCli } from "../src/cli/cli-main.js";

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
            assert.equal(JSON.parse(blastFile.out).file, "src/orders.js");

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
