import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { buildGraph } from "../src/graph/build.js";
import { contextDirFor } from "../src/context/node-file.js";
import {
    getWarmGraphIfCached,
    invalidateGraphCaches,
    loadGraphCached,
    registerGraphLoadedHook,
    resolveFastQueryMode,
} from "../src/context/graph-store.js";
import { WALK_RELATIONS, resolveSymbol } from "../src/context/symbol-query.js";
import { openSqliteStore, prepareStmt, writeGraphToSqlite } from "../src/storage/sqlite-store.js";
import {
    LARGE_REPO_HYDRATION_THRESHOLD,
    getSqliteNodeCount,
    queryFileBlastSqlite,
    queryFileNodesSqlite,
    queryInDegreeSqlite,
    queryIncomingEdgesSqlite,
    queryIndexedFilesSqlite,
    queryMultiHopCallersSqlite,
    queryNodeByIdSqlite,
    queryNodesByIdsSqlite,
    queryNodesByNameSqlite,
    queryOutgoingEdgesSqlite,
    shouldUseZeroHydration,
} from "../src/storage/sqlite-query.js";
import { skeleton } from "../src/ask/skeleton.js";
import { readSpans } from "../src/ask/read-spans.js";
import { runGrepCommand } from "../src/search/grep-cli.js";
import { executeSkeletonAction } from "../src/cli/commands/read.js";
import { runCallersAction } from "../src/cli/commands/callers.js";
import { isTestPath, normalizePathPrefix, pathUnderPrefix } from "../src/util/paths.js";
import { spanStart } from "../src/util/spans.js";

function withTempDir(prefix, fn) {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    try { return fn(dir); }
    finally {
        invalidateGraphCaches(contextDirFor(dir));
        rmSync(dir, { recursive: true, force: true });
    }
}

async function withTempDirAsync(prefix, fn) {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    try { return await fn(dir); }
    finally {
        invalidateGraphCaches(contextDirFor(dir));
        rmSync(dir, { recursive: true, force: true });
    }
}

function createSampleRepo(root) {
    mkdirSync(join(root, "src", "core"), { recursive: true });
    mkdirSync(join(root, "src", "app"), { recursive: true });
    mkdirSync(join(root, "test"), { recursive: true });
    mkdirSync(join(root, "docs"), { recursive: true });

    writeFileSync(join(root, "src", "core", "math.js"), [
        "export function compute_total(a, b) {",
        "  return helperScale(a) + helperScale(b);",
        "}",
        "",
        "function helperScale(x) {",
        "  return x * 2;",
        "}",
        "",
        "export class Calculator {",
        "  add(x, y) {",
        "    return compute_total(x, y);",
        "  }",
        "}",
        "",
    ].join("\n"));

    writeFileSync(join(root, "src", "app", "service.js"), [
        "import { compute_total, Calculator } from '../core/math.js';",
        "",
        "export function runInvoice(items) {",
        "  const calc = new Calculator();",
        "  return compute_total(items.length, calc.add(1, 2));",
        "}",
        "",
        "function helperScale(n) {",
        "  return n + 1;",
        "}",
        "",
        "export function wrapService(items) {",
        "  return helperScale(runInvoice(items));",
        "}",
        "",
    ].join("\n"));

    writeFileSync(join(root, "src", "app", "entry.js"), [
        "import { wrapService } from './service.js';",
        "",
        "export function mainEntry() {",
        "  return wrapService([1, 2, 3]);",
        "}",
        "",
    ].join("\n"));

    writeFileSync(join(root, "test", "math.test.js"), [
        "import { compute_total } from '../src/core/math.js';",
        "",
        "export function testComputeTotal() {",
        "  return compute_total(2, 3);",
        "}",
        "",
    ].join("\n"));

    writeFileSync(join(root, "docs", "overview.md"), "# Overview\nUses `src/core/math.js` for totals.\n");
}

function cmpStr(a, b) {
    return a < b ? -1 : a > b ? 1 : 0;
}

function sortNodesLikeSqliteQuery(nodes) {
    return [...nodes].sort((a, b) =>
        spanStart(a.span, 0) - spanStart(b.span, 0)
        || (a.kind === "file" ? -1 : b.kind === "file" ? 1 : 0)
        || cmpStr(a.id, b.id));
}

function sortEdges(edges) {
    return [...edges].sort((a, b) => cmpStr(a.source, b.source) || cmpStr(a.relation, b.relation) || cmpStr(a.target, b.target));
}

function referenceMultiHopBfs(graph, seedIds, { depth = 2, relations = WALK_RELATIONS, maxNodes = 400, direction = "in" } = {}) {
    const relSet = relations === "*" ? null : new Set(relations ?? WALK_RELATIONS);
    const seeds = [...new Set(seedIds)];
    const visited = new Set(seeds);
    const seenEdgeKeys = new Set();
    const edges = [];
    let frontier = seeds;
    let truncated = false;
    const byId = new Map(graph.nodes.map((n) => [n.id, n]));

    for (let hop = 1; hop <= depth && frontier.length > 0 && !truncated; hop++) {
        const frontSet = new Set(frontier);
        const stepEdges = sortEdges(graph.edges.filter((e) =>
            (direction === "out" ? frontSet.has(e.source) : frontSet.has(e.target))
            && (!relSet || relSet.has(e.relation))));
        const nextFrontier = [];
        for (const e of stepEdges) {
            const other = direction === "out" ? e.target : e.source;
            if (!visited.has(other)) {
                if (visited.size - seeds.length >= maxNodes) {
                    truncated = true;
                    break;
                }
                visited.add(other);
                nextFrontier.push(other);
            }
            const k = `${e.source}\0${e.relation}\0${e.target}`;
            if (!seenEdgeKeys.has(k)) {
                seenEdgeKeys.add(k);
                edges.push(e);
            }
        }
        frontier = nextFrontier;
    }
    const nodesById = new Map();
    for (const id of visited) if (byId.has(id)) nodesById.set(id, byId.get(id));
    return { edges: sortEdges(edges), nodesById, truncated };
}

function makeFakeCliCtx(root) {
    const stdout = [];
    const stderr = [];
    let exitCode = 0;
    const absRoot = resolve(root);
    return {
        cwd: absRoot,
        invokedName: "callers",
        globalOpts: {},
        io: {},
        getGlobalDir: () => undefined,
        getSessionId: () => null,
        queryRoot: (arg) => (arg ? resolve(absRoot, arg) : absRoot),
        splitTrailingDir: (list) => ({ rawList: Array.isArray(list) ? list : [list], dirArg: undefined }),
        refreshBefore: async () => {},
        outLine: (s) => stdout.push(`${s}\n`),
        writeOut: (s) => stdout.push(String(s)),
        errLine: (s) => stderr.push(`${s}\n`),
        exit: (code) => { exitCode = code; },
        getOutput: () => stdout.join(""),
        getError: () => stderr.join(""),
        getExitCode: () => exitCode,
    };
}

function createMulberry32(seed) {
    let a = seed >>> 0;
    return () => {
        a = (a + 0x6d2b79f5) >>> 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

describe("Wave 6 Track #1a: Zero-Hydration SQLite Query Layer", () => {
    it("1. Equivalence tests: all SQLite point/edge/walk/blast queries match hydrated loadGraphCached 100%", async () => {
        await withTempDirAsync("plexer-zh-eq-", async (repo) => {
            createSampleRepo(repo);
            const outDir = contextDirFor(repo);
            await buildGraph(repo, { outDir });
            invalidateGraphCaches(outDir);

            const graph = loadGraphCached(outDir);
            assert.ok(graph && graph.nodes.length > 0, "expected built graph");
            assert.equal(getSqliteNodeCount(outDir), graph.nodes.length);

            // queryIndexedFilesSqlite (full + prefix)
            const expectedFiles = [...new Set(graph.nodes.map((n) => n.path).filter(Boolean))].sort();
            assert.deepStrictEqual(queryIndexedFilesSqlite(outDir), expectedFiles);
            for (const prefix of ["src", "src/core", "src/app", "test", "nonexistent"]) {
                const norm = normalizePathPrefix(prefix);
                assert.deepStrictEqual(
                    queryIndexedFilesSqlite(outDir, { prefix }),
                    expectedFiles.filter((p) => pathUnderPrefix(p, norm)),
                );
            }

            // queryFileNodesSqlite for every indexed file + nonexistent file
            for (const relPath of [...expectedFiles, "src/missing.js"]) {
                const expected = sortNodesLikeSqliteQuery(graph.nodes.filter((n) => n.path === relPath));
                assert.deepStrictEqual(queryFileNodesSqlite(outDir, relPath), expected);
            }

            // queryNodeByIdSqlite & queryNodesByIdsSqlite
            for (const n of graph.nodes) {
                assert.deepStrictEqual(queryNodeByIdSqlite(outDir, n.id), n);
            }
            assert.equal(queryNodeByIdSqlite(outDir, "no/such/file.js#nope"), null);
            const subsetIds = [...graph.nodes.map((n) => n.id), "missing#id"];
            const byIdsMap = queryNodesByIdsSqlite(outDir, subsetIds);
            assert.equal(byIdsMap.size, graph.nodes.length);
            for (const n of graph.nodes) {
                assert.deepStrictEqual(byIdsMap.get(n.id), n);
            }
            assert.equal(byIdsMap.has("missing#id"), false);

            // queryNodesByNameSqlite (exact, underscore LIKE-escape, owner.method, file:sym, pathPrefix, limit)
            for (const query of ["compute_total", "COMPUTE_TOTAL", "helperScale", "Calculator.add", "src/core/math.js:compute_total", "runInvoice"]) {
                assert.deepStrictEqual(
                    queryNodesByNameSqlite(outDir, query),
                    resolveSymbol(graph, query),
                    `queryNodesByNameSqlite mismatch for ${query}`,
                );
            }
            assert.deepStrictEqual(
                queryNodesByNameSqlite(outDir, "helperScale", { pathPrefix: "src/app" }),
                resolveSymbol(graph, "helperScale", { in: "src/app" }),
            );
            assert.equal(queryNodesByNameSqlite(outDir, "helperScale", { limit: 1 }).length, 1);

            // queryIncomingEdgesSqlite & queryOutgoingEdgesSqlite (all + relation filter + maxEdges)
            for (const n of graph.nodes) {
                const expectedIn = sortEdges(graph.edges.filter((e) => e.target === n.id));
                const actualIn = queryIncomingEdgesSqlite(outDir, [n.id], { maxEdges: Infinity });
                assert.deepStrictEqual(actualIn, expectedIn, `incoming edges mismatch for ${n.id}`);

                const expectedInCalls = sortEdges(graph.edges.filter((e) => e.target === n.id && e.relation === "calls"));
                assert.deepStrictEqual(
                    queryIncomingEdgesSqlite(outDir, [n.id], { relations: ["calls"], maxEdges: Infinity }),
                    expectedInCalls,
                );

                const expectedOut = sortEdges(graph.edges.filter((e) => e.source === n.id));
                const actualOut = queryOutgoingEdgesSqlite(outDir, [n.id], { maxEdges: Infinity });
                assert.deepStrictEqual(actualOut, expectedOut, `outgoing edges mismatch for ${n.id}`);
            }

            // Verify EXPLAIN QUERY PLAN uses idx_graph_edges_in_walk for incoming edges & in-degree
            const store = openSqliteStore(outDir, { create: false, readOnly: true });
            const planIn = prepareStmt(store, "EXPLAIN QUERY PLAN SELECT source, relation, target FROM graph_edges WHERE target IN (?) AND relation IN ('calls')").all("src/core/math.js#compute_total");
            assert.ok(planIn.some((r) => String(r.detail ?? "").includes("idx_graph_edges_in_walk")), `expected idx_graph_edges_in_walk in plan: ${JSON.stringify(planIn)}`);

            // queryInDegreeSqlite matches computeInDegree
            for (const n of graph.nodes) {
                const expectedDeg = graph.edges.filter((e) =>
                    e.target === n.id && WALK_RELATIONS.has(e.relation)
                    && e.confidence !== "interface_dispatch" && e.relation !== "interface_dispatch").length;
                assert.equal(queryInDegreeSqlite(outDir, n.id), expectedDeg);
            }

            // queryMultiHopCallersSqlite (depth 1, 2, 3, and maxNodes truncation)
            const computeNode = resolveSymbol(graph, "compute_total")[0];
            assert.ok(computeNode);
            for (const depth of [1, 2, 3]) {
                const sqlWalk = queryMultiHopCallersSqlite(outDir, [computeNode.id], { depth });
                const refWalk = referenceMultiHopBfs(graph, [computeNode.id], { depth });
                assert.deepStrictEqual(sqlWalk.edges, refWalk.edges, `multi-hop edges mismatch at depth=${depth}`);
                assert.deepStrictEqual([...sqlWalk.nodesById.entries()].sort((a, b) => cmpStr(a[0], b[0])), [...refWalk.nodesById.entries()].sort((a, b) => cmpStr(a[0], b[0])));
                assert.equal(sqlWalk.truncated, refWalk.truncated);
            }
            const truncWalk = queryMultiHopCallersSqlite(outDir, [computeNode.id], { depth: 3, maxNodes: 1 });
            assert.equal(truncWalk.truncated, true);

            // queryFileBlastSqlite (depth 1 and 2)
            for (const depth of [1, 2]) {
                const blastSql = queryFileBlastSqlite(outDir, ["src/core/math.js"], { depth });
                const expectedTouched = sortNodesLikeSqliteQuery(graph.nodes.filter((n) => n.path === "src/core/math.js"));
                const refSeedIds = [...new Set(["src/core/math.js", ...expectedTouched.map((n) => n.id)])];
                const refWalk = referenceMultiHopBfs(graph, refSeedIds, { depth, relations: WALK_RELATIONS });
                const expFiles = new Set();
                const expTests = new Set();
                for (const e of refWalk.edges) {
                    const srcPath = refWalk.nodesById.get(e.source)?.path ?? e.source.split("#")[0];
                    if (!srcPath || srcPath === "src/core/math.js") continue;
                    if (isTestPath(srcPath)) expTests.add(srcPath);
                    else expFiles.add(srcPath);
                }
                assert.deepStrictEqual(blastSql.touchedNodes, expectedTouched);
                assert.deepStrictEqual(blastSql.impactedFiles, [...expFiles].sort());
                assert.deepStrictEqual(blastSql.impactedTests, [...expTests].sort());
                assert.deepStrictEqual(blastSql.edges, refWalk.edges);
            }
        });
    });

    it("2. Randomized property equivalence over synthetic SQLite graphs with rich metadata & >250 node batches", () => {
        withTempDir("plexer-zh-prop-", (dir) => {
            const outDir = contextDirFor(dir);
            const rng = createMulberry32(0x5a3e91c7);
            const rels = ["calls", "references", "imports", "reexports", "extends", "doc_link", "interface_dispatch"];
            const confs = ["extracted", "inferred", "ambiguous", "interface_dispatch"];
            const files = Array.from({ length: 18 }, (_, i) => (i % 5 === 0 ? `test/mod_${i}.test.js` : `src/pkg_${i % 3}/mod_${i}.js`));
            const nodes = [];
            for (let i = 0; i < files.length; i++) {
                const p = files[i];
                nodes.push({ id: p, path: p, kind: "file", name: p.split("/").pop(), span: "L1-L200", exported: false, origin: "ast" });
                for (let s = 0; s < 16; s++) {
                    const start = 5 + s * 10;
                    const symName = s % 4 === 0 ? `shared_fn_${s}` : `sym_${i}_${s}`;
                    const owner = s % 3 === 0 ? `Cls${i}` : undefined;
                    const id = owner ? `${p}#${owner}.${symName}` : `${p}#${symName}`;
                    nodes.push({
                        id,
                        path: p,
                        kind: owner ? "method" : "function",
                        name: symName,
                        span: `L${start}-L${start + 6}`,
                        signature: `function ${symName}(a)`,
                        exported: rng() > 0.4,
                        origin: "ast",
                        ...(owner ? { owner } : {}),
                        ...(rng() > 0.5 ? { summary: `Summary for ${symName}` } : {}),
                        ...(rng() > 0.7 ? { defaultExport: true } : {}),
                    });
                }
            }
            // Total nodes = 18 * 17 = 306 (> 250 chunk boundary!)
            const edgeSet = new Set();
            const edges = [];
            for (let k = 0; k < 420; k++) {
                const src = nodes[Math.floor(rng() * nodes.length)];
                const tgt = nodes[Math.floor(rng() * nodes.length)];
                if (src.id === tgt.id) continue;
                const rel = rels[Math.floor(rng() * rels.length)];
                const key = `${src.id}\0${rel}\0${tgt.id}`;
                if (edgeSet.has(key)) continue;
                edgeSet.add(key);
                const conf = rel === "interface_dispatch" ? "interface_dispatch" : confs[Math.floor(rng() * 3)];
                edges.push({
                    source: src.id,
                    target: tgt.id,
                    relation: rel,
                    confidence: conf,
                    ...(rng() > 0.7 ? { typeOnly: true } : {}),
                    ...(rng() > 0.5 ? { sites: [1 + Math.floor(rng() * 190)] } : {}),
                });
            }

            const store = openSqliteStore(outDir, { create: true, readOnly: false });
            writeGraphToSqlite(store, { meta: { root: dir, languages: ["javascript"] }, nodes, edges });
            invalidateGraphCaches(outDir);

            const hydrated = loadGraphCached(outDir);
            assert.equal(getSqliteNodeCount(outDir), hydrated.nodes.length);

            // >250 IDs batch fetch equivalence
            const allMap = queryNodesByIdsSqlite(outDir, hydrated.nodes.map((n) => n.id));
            assert.equal(allMap.size, hydrated.nodes.length);
            for (const n of hydrated.nodes) assert.deepStrictEqual(allMap.get(n.id), n);

            // Multi-hop BFS & file blast equivalence across random seeds
            for (let t = 0; t < 8; t++) {
                const seed = hydrated.nodes[Math.floor(rng() * hydrated.nodes.length)];
                const sqlWalk = queryMultiHopCallersSqlite(outDir, [seed.id], { depth: 2 });
                const refWalk = referenceMultiHopBfs(hydrated, [seed.id], { depth: 2 });
                assert.deepStrictEqual(sqlWalk.edges, refWalk.edges);
                assert.equal(sqlWalk.truncated, refWalk.truncated);
                assert.equal(sqlWalk.nodesById.size, refWalk.nodesById.size);
            }

            // WAL invalidation: mutate SQLite with a new node and verify LRU immediately updates
            const extraNode = { id: "src/new_file.js#freshFn", path: "src/new_file.js", kind: "function", name: "freshFn", span: "L1-L3", exported: true, origin: "ast" };
            const rwStore = openSqliteStore(outDir, { create: false, readOnly: false });
            writeGraphToSqlite(rwStore, { meta: { root: dir, languages: ["javascript"] }, nodes: [...nodes, extraNode], edges });
            assert.equal(getSqliteNodeCount(outDir), nodes.length + 1);
            assert.equal(queryNodeByIdSqlite(outDir, extraNode.id)?.name, "freshFn");
            assert.ok(queryIndexedFilesSqlite(outDir).includes("src/new_file.js"));
        });
    });

    it("3. Adaptive dual-path mode: cold SQLite -> sqlite, warm small -> ram, warm over threshold -> sqlite", async () => {
        await withTempDirAsync("plexer-zh-mode-", async (repo) => {
            createSampleRepo(repo);
            const outDir = contextDirFor(repo);
            await buildGraph(repo, { outDir });
            invalidateGraphCaches(outDir);

            assert.equal(LARGE_REPO_HYDRATION_THRESHOLD, 15000);

            let hydratedCount = 0;
            registerGraphLoadedHook((loadedDir) => {
                if (resolve(loadedDir) === resolve(outDir)) hydratedCount++;
            });

            // Cold SQLite: no warm graph, resolves to sqlite with ZERO hydration
            assert.equal(getWarmGraphIfCached(outDir), null);
            assert.equal(shouldUseZeroHydration(outDir, { hasWarmGraph: false }), true);
            const coldMode = resolveFastQueryMode(outDir);
            assert.equal(coldMode.mode, "sqlite");
            assert.equal(coldMode.outDir, resolve(outDir));
            assert.equal(hydratedCount, 0, "resolveFastQueryMode on cold SQLite must not hydrate");
            assert.equal(getWarmGraphIfCached(outDir), null);

            // Warm RAM graph (small repo <= threshold): resolves to ram reusing exact graph
            const warmGraph = loadGraphCached(outDir);
            assert.equal(hydratedCount, 1);
            assert.equal(getWarmGraphIfCached(outDir), warmGraph);
            assert.equal(shouldUseZeroHydration(outDir, { hasWarmGraph: true }), false);
            const warmMode = resolveFastQueryMode(outDir);
            assert.equal(warmMode.mode, "ram");
            assert.equal(warmMode.graph, warmGraph);

            // Threshold exceeded (simulated via custom threshold < nodeCount): switches to sqlite!
            const nodeCount = getSqliteNodeCount(outDir);
            assert.ok(nodeCount > 5, `expected >5 nodes, got ${nodeCount}`);
            assert.equal(shouldUseZeroHydration(outDir, { hasWarmGraph: true, threshold: 3 }), true);
            const largeMode = resolveFastQueryMode(outDir, { threshold: 3 });
            assert.equal(largeMode.mode, "sqlite");
            assert.equal(largeMode.outDir, resolve(outDir));

            // Boundary: nodeCount === threshold stays in ram
            assert.equal(shouldUseZeroHydration(outDir, { hasWarmGraph: true, threshold: nodeCount }), false);
            assert.equal(resolveFastQueryMode(outDir, { threshold: nodeCount }).mode, "ram");
        });
    });

    it("4. Zero-hydration end-to-end parity: skeleton, read <file:sym>, grep, and callers execute cold with ZERO loadGraphCached hydration", async () => {
        await withTempDirAsync("plexer-zh-e2e-", async (repo) => {
            createSampleRepo(repo);
            const outDir = contextDirFor(repo);
            await buildGraph(repo, { outDir });

            let hydrations = 0;
            registerGraphLoadedHook((loadedDir) => {
                if (resolve(loadedDir) === resolve(outDir)) hydrations++;
            });

            // --- Phase A: COLD SQLite execution (must trigger ZERO hydrations!) ---
            invalidateGraphCaches(outDir);
            hydrations = 0;

            const coldSkelExact = skeleton(repo, "src/core/math.js");
            const coldSkelSuffix = skeleton(repo, "math.js");
            const coldSkelDir = skeleton(repo, "src/app/");
            const skelCliCtx = makeFakeCliCtx(repo);
            await executeSkeletonAction(skelCliCtx, ["src/core/math.js"], { json: true, refresh: false });
            const coldSkelCliJson = JSON.parse(skelCliCtx.getOutput());

            const coldReadSym = readSpans(repo, "src/core/math.js:compute_total");
            const coldReadMethod = readSpans(repo, "math.js:Calculator.add");
            const coldReadCallers = readSpans(repo, "src/core/math.js:compute_total", { callers: true });

            const captureGrepJson = (pattern, extraOpts = {}) => {
                const origLog = console.log;
                let buf = "";
                console.log = (s) => { buf += String(s); };
                try { runGrepCommand(pattern, repo, { json: true, skipIgnoredScan: true, ...extraOpts }); }
                finally { console.log = origLog; }
                return JSON.parse(buf);
            };
            const coldGrepAll = captureGrepJson("compute_total");
            const coldGrepScoped = captureGrepJson("helperScale", { in: "src/app" });

            const coldCallersCtx = makeFakeCliCtx(repo);
            await runCallersAction(coldCallersCtx, ["compute_total"], { json: true, refresh: false });
            const coldCallersJson = JSON.parse(coldCallersCtx.getOutput());

            const coldCallersScopedCtx = makeFakeCliCtx(repo);
            await runCallersAction(coldCallersScopedCtx, ["helperScale"], { in: "src/app", json: true, refresh: false });
            const coldCallersScopedJson = JSON.parse(coldCallersScopedCtx.getOutput());

            const coldCalleesCtx = makeFakeCliCtx(repo);
            coldCalleesCtx.invokedName = "callees";
            await runCallersAction(coldCalleesCtx, ["runInvoice"], { json: true, refresh: false }, "out");
            const coldCalleesJson = JSON.parse(coldCalleesCtx.getOutput());

            const coldCallersTextCtx = makeFakeCliCtx(repo);
            await runCallersAction(coldCallersTextCtx, ["compute_total"], { refresh: false });
            const coldCallersText = coldCallersTextCtx.getOutput();

            assert.equal(hydrations, 0, "cold skeleton/read/grep/callers must perform ZERO full graph hydrations");
            assert.equal(getWarmGraphIfCached(outDir), null, "graphCache must remain completely unhydrated after cold queries");

            // --- Phase B: WARM RAM execution (hydrate once, then compare 100% parity) ---
            const warmGraph = loadGraphCached(outDir);
            assert.ok(warmGraph);
            assert.equal(hydrations, 1);

            const warmSkelExact = skeleton(repo, "src/core/math.js");
            const warmSkelSuffix = skeleton(repo, "math.js");
            const warmSkelDir = skeleton(repo, "src/app/");
            const warmSkelCliCtx = makeFakeCliCtx(repo);
            await executeSkeletonAction(warmSkelCliCtx, ["src/core/math.js"], { json: true, refresh: false });
            const warmSkelCliJson = JSON.parse(warmSkelCliCtx.getOutput());

            const warmReadSym = readSpans(repo, "src/core/math.js:compute_total");
            const warmReadMethod = readSpans(repo, "math.js:Calculator.add");
            const warmReadCallers = readSpans(repo, "src/core/math.js:compute_total", { callers: true });

            const warmGrepAll = captureGrepJson("compute_total");
            const warmGrepScoped = captureGrepJson("helperScale", { in: "src/app" });

            const warmCallersCtx = makeFakeCliCtx(repo);
            await runCallersAction(warmCallersCtx, ["compute_total"], { json: true, refresh: false });
            const warmCallersJson = JSON.parse(warmCallersCtx.getOutput());

            const warmCallersScopedCtx = makeFakeCliCtx(repo);
            await runCallersAction(warmCallersScopedCtx, ["helperScale"], { in: "src/app", json: true, refresh: false });
            const warmCallersScopedJson = JSON.parse(warmCallersScopedCtx.getOutput());

            const warmCalleesCtx = makeFakeCliCtx(repo);
            warmCalleesCtx.invokedName = "callees";
            await runCallersAction(warmCalleesCtx, ["runInvoice"], { json: true, refresh: false }, "out");
            const warmCalleesJson = JSON.parse(warmCalleesCtx.getOutput());

            const warmCallersTextCtx = makeFakeCliCtx(repo);
            await runCallersAction(warmCallersTextCtx, ["compute_total"], { refresh: false });
            const warmCallersText = warmCallersTextCtx.getOutput();

            // Assert 100% behavioral parity between zero-hydration SQLite and hydrated RAM
            assert.deepStrictEqual(coldSkelExact, warmSkelExact);
            assert.deepStrictEqual(coldSkelSuffix, warmSkelSuffix);
            assert.deepStrictEqual(coldSkelDir, warmSkelDir);
            assert.deepStrictEqual(coldSkelCliJson, warmSkelCliJson);
            assert.ok(coldSkelExact.entries.some((e) => e.name === "compute_total"));

            assert.deepStrictEqual(coldReadSym, warmReadSym);
            assert.deepStrictEqual(coldReadMethod, warmReadMethod);
            assert.deepStrictEqual(coldReadCallers, warmReadCallers);
            assert.match(coldReadSym.blocks[0].code, /compute_total/);
            assert.ok(coldReadCallers.blocks[0].callers?.length > 0);

            assert.deepStrictEqual(coldGrepAll, warmGrepAll);
            assert.deepStrictEqual(coldGrepScoped, warmGrepScoped);
            assert.ok(coldGrepAll.totalHits >= 3);
            assert.ok(coldGrepAll.groups.some((g) => g.symbol?.name === "runInvoice"));

            assert.deepStrictEqual(coldCallersJson, warmCallersJson);
            assert.deepStrictEqual(coldCallersScopedJson, warmCallersScopedJson);
            assert.deepStrictEqual(coldCalleesJson, warmCalleesJson);
            assert.equal(coldCallersText, warmCallersText);
            assert.ok(coldCallersJson.matches[0].hits.length >= 2);
            assert.ok(coldCalleesJson.matches[0].hits.length >= 1);
        });
    });
});
