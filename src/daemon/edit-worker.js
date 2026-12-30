/** Runs heavy post-edit AST/contract/drift analysis off the daemon event loop. */
import { join, resolve } from "node:path";
import { parentPort } from "node:worker_threads";
import { whenReady } from "../blast/breaks.js";
import { loadGraphCached } from "../context/graph-store.js";
import { keepLastTrees } from "../graph/last-trees.js";
import { analyzeAgyEditSnapshotForWorker, coalesceEditSnapshots } from "../hooks/engine/post-tool/edit-blast.js";
import { closeSqliteStores } from "../storage/sqlite-store.js";
import { tryStatSync } from "../util/fs.js";
import { contextDirFor } from "../util/paths.js";

keepLastTrees();

const MAX_WORKER_GRAPH_CACHE = 8;
const workerGraphCache = new Map(); // absRoot -> { stamp, graph }

function readGraphWalStamp(absRoot) {
    const ctxDir = contextDirFor(absRoot);
    const dbPath = join(ctxDir, ".cache", "index.sqlite");
    const wal = tryStatSync(`${dbPath}-wal`);
    const db = tryStatSync(dbPath);
    const wiring = !db ? tryStatSync(join(ctxDir, ".graph", "wiring.json")) : null;
    const fmt = (st) => (st ? `${st.mtimeMs}:${st.size}` : "0");
    return `${fmt(wal)}|${fmt(db)}|${fmt(wiring)}`;
}

function getCachedWorkerGraph(repoRoot) {
    if (!repoRoot) return null;
    const absRoot = resolve(repoRoot);
    const stamp = readGraphWalStamp(absRoot);
    const hit = workerGraphCache.get(absRoot);
    if (hit && hit.stamp === stamp) {
        workerGraphCache.delete(absRoot);
        workerGraphCache.set(absRoot, hit);
        return hit.graph;
    }
    const graph = loadGraphCached(contextDirFor(absRoot), { repoRoot: absRoot });
    if (!graph) {
        workerGraphCache.delete(absRoot);
        return null;
    }
    workerGraphCache.delete(absRoot);
    workerGraphCache.set(absRoot, { stamp, graph });
    while (workerGraphCache.size > MAX_WORKER_GRAPH_CACHE) {
        workerGraphCache.delete(workerGraphCache.keys().next().value);
    }
    return graph;
}

const EMPTY_COALESCED_RESULT = Object.freeze({
    advisory: null,
    editedSyms: [],
    contractBreakMsgs: [],
    driftLinkTargets: [],
    touchedLines: [],
    coalesced: true,
});

function analyzeCoalescedBatch(snapshots, coalesced, state, callOpts) {
    const workerOpts = { ...(callOpts ?? {}), getGraph: getCachedWorkerGraph };
    const analyzed = coalesced.map((snap) => analyzeAgyEditSnapshotForWorker(snap, state, workerOpts));
    if (coalesced.length === snapshots.length) return analyzed;
    const resultByKey = new Map();
    for (let i = 0; i < coalesced.length; i++) {
        resultByKey.set(`${resolve(coalesced[i].repoRoot)}\0${coalesced[i].rel}`, analyzed[i]);
    }
    const lastIdxByKey = new Map();
    for (let i = 0; i < snapshots.length; i++) {
        const s = snapshots[i];
        if (s?.repoRoot && s?.rel) lastIdxByKey.set(`${resolve(s.repoRoot)}\0${s.rel}`, i);
    }
    return snapshots.map((s, idx) => {
        const key = s?.repoRoot && s?.rel ? `${resolve(s.repoRoot)}\0${s.rel}` : "";
        return lastIdxByKey.get(key) === idx
            ? (resultByKey.get(key) ?? EMPTY_COALESCED_RESULT)
            : EMPTY_COALESCED_RESULT;
    });
}

let queue = Promise.resolve();

parentPort?.on("message", (msg) => {
    if (!msg || typeof msg !== "object") return;
    if (msg.type === "shutdown") {
        queue.finally(() => {
            workerGraphCache.clear();
            closeSqliteStores();
            process.exit(0);
        });
        return;
    }
    const { id, snapshots, stateSlice, callOpts } = msg;
    if (!Array.isArray(snapshots)) {
        parentPort.postMessage({ id, ok: false, error: "invalid edit worker request" });
        return;
    }
    queue = queue.then(async () => {
        try {
            const coalesced = coalesceEditSnapshots(snapshots);
            const readyTargets = coalesced.map(({ repoRoot: root, rel: file }) => ({ root, file }));
            const state = stateSlice && typeof stateSlice === "object" ? stateSlice : {};
            const results = await whenReady(readyTargets, () =>
                analyzeCoalescedBatch(snapshots, coalesced, state, callOpts),
            );
            parentPort.postMessage({ id, ok: true, results, stateDelta: state });
        } catch (err) {
            parentPort.postMessage({
                id,
                ok: false,
                error: err instanceof Error ? err.message : String(err),
            });
        }
    });
});
