import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { rank, warmSearchIndexCache } from "../../src/ask/rank.js";
import { invalidateGraphCaches, loadGraphCached } from "../../src/context/graph-store.js";
import { startDaemon } from "../../src/daemon/plexerd.js";
import { buildGraph } from "../../src/graph/build.js";
import {
    DAEMON_READ_CACHE_SIZE_KB,
    closeSqliteStores,
    openSqliteStore,
    prepareStmt,
    setSqliteReadOnlyCacheSize,
} from "../../src/storage/sqlite-store.js";
import { contextDirFor } from "../../src/util/paths.js";
import { clearReadCache, getReadCacheStats, resetReadCacheStats } from "../../src/util/read-cache.js";
import { waitFor } from "../helpers/process.js";

function sendDaemonMsg(socketPath, payload) {
    return new Promise((resolve, reject) => {
        const sock = createConnection(socketPath);
        let buf = "";
        sock.on("connect", () => sock.write(`${JSON.stringify(payload)}\n`));
        sock.on("data", (chunk) => {
            buf += chunk.toString("utf8");
            const nl = buf.indexOf("\n");
            if (nl >= 0) {
                sock.end();
                try {
                    resolve(JSON.parse(buf.slice(0, nl)));
                } catch (err) {
                    reject(err);
                }
            }
        });
        sock.on("error", reject);
    });
}

describe("w6b hot-RAM centrality, SQLite 16MB read cache, and speculative think-time prefetch", () => {
    let tmpRoot;
    let fixtureRepo;
    let ctxDir;

    before(async () => {
        tmpRoot = mkdtempSync(join(tmpdir(), "plexer-w6b-daemon-"));
        fixtureRepo = join(tmpRoot, "sample-repo");
        mkdirSync(join(fixtureRepo, "src"), { recursive: true });
        mkdirSync(join(fixtureRepo, "tests"), { recursive: true });

        // Core hub symbol (called by many callers) vs leaf helper with identical lexical terms
        writeFileSync(
            join(fixtureRepo, "src", "hub.js"),
            [
                "export function dispatchRequest(payload, options) {",
                "    // route incoming request payload through pipeline middleware",
                "    if (!payload) return { ok: false, reason: 'missing' };",
                "    return { ok: true, routed: payload, mode: options?.mode ?? 'default' };",
                "}",
            ].join("\n") + "\n",
            "utf8",
        );
        writeFileSync(
            join(fixtureRepo, "src", "leaf.js"),
            [
                "export function obscureLeafHelper(payload, options) {",
                "    // route incoming request payload through pipeline middleware",
                "    if (!payload) return { ok: false, reason: 'missing' };",
                "    return { ok: true, routed: payload, mode: options?.mode ?? 'default' };",
                "}",
            ].join("\n") + "\n",
            "utf8",
        );
        for (let i = 1; i <= 6; i++) {
            writeFileSync(
                join(fixtureRepo, "src", `caller${i}.js`),
                [
                    'import { dispatchRequest } from "./hub.js";',
                    `export function endpoint${i}(req) {`,
                    "    return dispatchRequest(req, { mode: 'http' });",
                    "}",
                ].join("\n") + "\n",
                "utf8",
            );
        }
        writeFileSync(
            join(fixtureRepo, "tests", "hub.test.js"),
            [
                'import { dispatchRequest } from "../src/hub.js";',
                "export function testDispatch() {",
                "    const out = dispatchRequest({ id: 1 });",
                "    if (!out.ok) throw new Error('failed');",
                "}",
            ].join("\n") + "\n",
            "utf8",
        );

        await buildGraph(fixtureRepo);
        ctxDir = contextDirFor(fixtureRepo);
    });

    after(() => {
        setSqliteReadOnlyCacheSize(2000);
        closeSqliteStores();
        invalidateGraphCaches();
        rmSync(tmpRoot, { recursive: true, force: true });
    });

    it("tunes SQLite PRAGMA cache_size to -16000 for daemon read-only stores while keeping mmap_size=0 and CLI lightweight", () => {
        setSqliteReadOnlyCacheSize(2000);
        closeSqliteStores(ctxDir);

        // Cold CLI read-only default stays 2MB (-2000) with mmap_size = 0
        const roCli = openSqliteStore(ctxDir, { create: false, readOnly: true });
        assert.ok(roCli);
        assert.equal(Number(prepareStmt(roCli, "PRAGMA cache_size").get().cache_size), -2000);
        assert.equal(Number(prepareStmt(roCli, "PRAGMA mmap_size").get().mmap_size), 0);

        // Enabling daemon read cache updates active and future read-only stores to -16000 (16MB)
        const applied = setSqliteReadOnlyCacheSize(DAEMON_READ_CACHE_SIZE_KB);
        assert.equal(applied, 16_000);
        assert.equal(Number(prepareStmt(roCli, "PRAGMA cache_size").get().cache_size), -16_000);
        assert.equal(Number(prepareStmt(roCli, "PRAGMA mmap_size").get().mmap_size), 0);

        closeSqliteStores(ctxDir);
        const roDaemon = openSqliteStore(ctxDir, { create: false, readOnly: true });
        assert.equal(Number(prepareStmt(roDaemon, "PRAGMA cache_size").get().cache_size), -16_000);
        assert.equal(Number(prepareStmt(roDaemon, "PRAGMA mmap_size").get().mmap_size), 0);

        // Read-write connections stay lightweight (-2000) with mmap_size = 0
        closeSqliteStores(ctxDir);
        const rw = openSqliteStore(ctxDir, { create: false, readOnly: false });
        assert.equal(Number(prepareStmt(rw, "PRAGMA cache_size").get().cache_size), -2000);
        assert.equal(Number(prepareStmt(rw, "PRAGMA mmap_size").get().mmap_size), 0);

        // Reset back to CLI default and verify per-call opt-in cacheSizeKb
        setSqliteReadOnlyCacheSize(2000);
        closeSqliteStores(ctxDir);
        const roOpt = openSqliteStore(ctxDir, { create: false, readOnly: true, cacheSizeKb: 16_000 });
        assert.equal(Number(prepareStmt(roOpt, "PRAGMA cache_size").get().cache_size), -16_000);
        assert.equal(Number(prepareStmt(roOpt, "PRAGMA mmap_size").get().mmap_size), 0);
        closeSqliteStores(ctxDir);
    });

    it("caches hot-RAM inverted index + static centrality by graph_version and ranks hubs above identical leaves without hurting exact symbol queries", () => {
        invalidateGraphCaches(ctxDir);
        const graph = loadGraphCached(ctxDir);
        assert.ok(graph?.nodes?.length > 0);
        const idx = { inEdges: graph._inEdges, outEdges: graph._outEdges };
        const nodeOf = (id) => graph._byId.get(id);

        // First warm populates RAM cache; second call hits cache
        const warm1 = warmSearchIndexCache(ctxDir, graph);
        assert.ok(warm1);
        assert.equal(warm1.cached, false);
        assert.ok(warm1.docCount > 0);
        assert.ok(warm1.centrality instanceof Map);

        const hubNode = graph.nodes.find((n) => n.name === "dispatchRequest");
        const leafNode = graph.nodes.find((n) => n.name === "obscureLeafHelper");
        assert.ok(hubNode && leafNode);
        const hubCentrality = warm1.centrality.get(hubNode.id) ?? 0;
        const leafCentrality = warm1.centrality.get(leafNode.id) ?? 0;
        assert.ok(hubCentrality > 0 && hubCentrality <= 1, `expected hub centrality in (0, 1], got ${hubCentrality}`);
        assert.ok(
            hubCentrality > leafCentrality,
            `hub centrality (${hubCentrality}) should exceed leaf (${leafCentrality})`,
        );

        const warm2 = warmSearchIndexCache(ctxDir, graph);
        assert.equal(warm2.cached, true);
        assert.equal(
            warm2.centrality,
            warm1.centrality,
            "centrality map must be reused in RAM for unchanged graph_version",
        );

        // Broad conceptual query (names neither symbol): hub ranks strictly above identical leaf
        const conceptual = rank(ctxDir, "route incoming request payload through pipeline middleware", {
            nodeOf,
            idx,
            root: fixtureRepo,
            graph,
        });
        assert.ok(conceptual?.ranked?.length >= 2);
        const hubPos = conceptual.ranked.findIndex((r) => r.node.id === hubNode.id);
        const leafPos = conceptual.ranked.findIndex((r) => r.node.id === leafNode.id);
        assert.ok(hubPos >= 0 && leafPos >= 0);
        assert.ok(hubPos < leafPos, `expected hub (${hubPos}) to outrank leaf (${leafPos}) on conceptual query`);

        // Exact symbol-name query naming the leaf: leaf MUST still rank #1!
        const exact = rank(ctxDir, "where is obscureLeafHelper defined and what does it do", {
            nodeOf,
            idx,
            root: fixtureRepo,
            graph,
        });
        assert.equal(
            exact.ranked[0].node.id,
            leafNode.id,
            "exact symbol-name query must never regress due to centrality",
        );
    });

    it("invalidates hot-RAM search and centrality cache cleanly when graph_version advances after rebuild", async () => {
        const dynRepo = join(tmpRoot, "rebuild-repo");
        mkdirSync(join(dynRepo, "src"), { recursive: true });
        writeFileSync(join(dynRepo, "src", "a.js"), "export function alphaRoutine() { return 1; }\n", "utf8");
        await buildGraph(dynRepo);
        const dynCtx = contextDirFor(dynRepo);
        const g1 = loadGraphCached(dynCtx);
        const w1 = warmSearchIndexCache(dynCtx, g1);
        assert.ok(w1 && !w1.cached);
        assert.equal(warmSearchIndexCache(dynCtx, g1).cached, true);

        // Edit file and rebuild -> graph_version advances -> cache refreshes automatically
        writeFileSync(
            join(dynRepo, "src", "a.js"),
            "export function alphaRoutine() { return betaRoutine(); }\nexport function betaRoutine() { return 2; }\n",
            "utf8",
        );
        await buildGraph(dynRepo);
        const g2 = loadGraphCached(dynCtx);
        const w2 = warmSearchIndexCache(dynCtx, g2);
        assert.ok(w2 && !w2.cached, "rebuilt graph_version must invalidate stale hot-RAM search cache");
        assert.notEqual(w2.graphVersion, w1.graphVersion);
        assert.ok(w2.docCount > w1.docCount);
    });

    it("speculatively warms folded views, read-cache, test links, and AST facts after explore/turn0 with strict dedup, cancellation, <=50ms budget, and 0 disk mutations", async () => {
        const sockPath = join(tmpRoot, "w6b-prefetch.sock");
        const token = "w6b-test-token-1234567890abcdef";
        const daemon = await startDaemon({
            socketPath: sockPath,
            authToken: token,
            idleTimeoutMs: 0,
            inProcessRefresh: true,
            prefetchSliceBudgetMs: 50,
        });

        try {
            clearReadCache();
            resetReadCacheStats();
            const hubStatBefore = statSync(join(fixtureRepo, "src", "hub.js"));

            // 1. Explore request triggers non-blocking think-time prefetch
            const exploreRes = await sendDaemonMsg(sockPath, {
                id: 1,
                type: "cli",
                token,
                cwd: fixtureRepo,
                argv: ["explore", "route incoming request payload through pipeline middleware"],
            });
            assert.equal(exploreRes.ok, true);
            assert.match(exploreRes.stdout, /dispatchRequest/);

            await waitFor(() => daemon.getPrefetchStats().completedSlices >= 1, 2000);
            const stats1 = daemon.getPrefetchStats();
            assert.ok(stats1.scheduled >= 1, `expected scheduled >= 1, got ${JSON.stringify(stats1)}`);
            assert.ok(stats1.filesWarmed >= 1, `expected filesWarmed >= 1, got ${JSON.stringify(stats1)}`);
            assert.ok(stats1.foldsWarmed >= 1, `expected foldsWarmed >= 1, got ${JSON.stringify(stats1)}`);
            assert.ok(stats1.testsLinked >= 1, `expected testsLinked >= 1, got ${JSON.stringify(stats1)}`);
            assert.ok(stats1.foldCacheEntries >= 1);
            assert.ok(stats1.lastSliceMs <= 120, `expected bounded idle slice, got ${stats1.lastSliceMs}ms`);
            assert.ok(getReadCacheStats().entries >= 1, "speculative prefetch should populate read-cache in RAM");

            // Zero disk mutations on target files
            const hubStatAfter = statSync(join(fixtureRepo, "src", "hub.js"));
            assert.equal(hubStatAfter.mtimeMs, hubStatBefore.mtimeMs);
            assert.equal(hubStatAfter.size, hubStatBefore.size);

            // 2. Repeating the exact same explore deduplicates already-warmed files
            const exploreRes2 = await sendDaemonMsg(sockPath, {
                id: 2,
                type: "cli",
                token,
                cwd: fixtureRepo,
                argv: ["explore", "route incoming request payload through pipeline middleware"],
            });
            assert.equal(exploreRes2.ok, true);
            const stats2 = daemon.getPrefetchStats();
            assert.ok(stats2.deduped >= 1, `expected deduped >= 1 on repeat explore, got ${JSON.stringify(stats2)}`);

            // 3. Invalidate clears prefetch fold/dedup caches, and Turn-0 hook triggers prefetch cleanly
            const invRes = await sendDaemonMsg(sockPath, {
                id: 3,
                type: "invalidate",
                token,
                repoRoot: fixtureRepo,
            });
            assert.equal(invRes.ok, true);
            assert.equal(daemon.getPrefetchStats().foldCacheEntries, 0);

            const hookRes = await sendDaemonMsg(sockPath, {
                id: 4,
                type: "hook",
                token,
                event: "agy-pre-invocation",
                input: {
                    conversation_id: "w6b-turn0-prefetch-sess",
                    cwd: fixtureRepo,
                    prompt: "How does dispatchRequest route incoming request payloads?",
                },
            });
            assert.equal(hookRes.ok, true);
            if (hookRes.stdout && hookRes.stdout.includes("dispatchRequest")) {
                await waitFor(() => daemon.getPrefetchStats().foldCacheEntries >= 1, 2000);
                assert.ok(daemon.getPrefetchStats().foldCacheEntries >= 1);
            }

            // 4. Rapid incoming request cancels scheduled speculative prefetch deterministically
            const cancelSock = join(tmpRoot, "w6b-prefetch-cancel.sock");
            const cancelDaemon = await startDaemon({
                socketPath: cancelSock,
                authToken: token,
                idleTimeoutMs: 0,
                inProcessRefresh: true,
                prefetchSliceBudgetMs: 50,
                prefetchDelayMs: 200,
            });
            try {
                await sendDaemonMsg(cancelSock, {
                    id: 6,
                    type: "cli",
                    token,
                    cwd: fixtureRepo,
                    argv: ["explore", "route incoming request payload through pipeline middleware"],
                });
                const beforeCancel = cancelDaemon.getPrefetchStats();
                assert.equal(beforeCancel.scheduled, 1);
                assert.equal(beforeCancel.active, true);
                await sendDaemonMsg(cancelSock, {
                    id: 7,
                    type: "cli",
                    token,
                    cwd: fixtureRepo,
                    argv: ["status"],
                });
                const afterCancel = cancelDaemon.getPrefetchStats();
                assert.ok(
                    afterCancel.cancelled >= 1,
                    `newer foreground request must cancel pending speculative prefetch, got ${JSON.stringify(afterCancel)}`,
                );
                assert.equal(afterCancel.active, false);

                // 5. Concurrent non-cancelling request (ping increments inFlight without calling cancel()) must never leave active stuck true
                await sendDaemonMsg(cancelSock, { id: 8, type: "invalidate", token, repoRoot: fixtureRepo });
                await sendDaemonMsg(cancelSock, {
                    id: 9,
                    type: "cli",
                    token,
                    cwd: fixtureRepo,
                    argv: ["explore", "route incoming request payload through pipeline middleware"],
                });
                await Promise.all([
                    sendDaemonMsg(cancelSock, { id: 10, type: "ping", token }),
                    sendDaemonMsg(cancelSock, { id: 11, type: "ping", token }),
                ]);
                await waitFor(() => cancelDaemon.getPrefetchStats().active === false, 2000);
                assert.equal(cancelDaemon.getPrefetchStats().active, false);
            } finally {
                await cancelDaemon.close();
            }
        } finally {
            await daemon.close();
        }
    });
});
