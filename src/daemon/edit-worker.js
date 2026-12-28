/** Runs heavy post-edit AST/contract/drift analysis off the daemon event loop. */
import { parentPort } from "node:worker_threads";
import { whenReady } from "../blast/breaks.js";
import { keepLastTrees } from "../graph/last-trees.js";
import { analyzeAgyEditSnapshotForWorker } from "../hooks/engine/post-tool/edit-blast.js";
import { closeSqliteStores } from "../storage/sqlite-store.js";

keepLastTrees();

let queue = Promise.resolve();

parentPort?.on("message", (msg) => {
    if (!msg || typeof msg !== "object") return;
    if (msg.type === "shutdown") {
        queue.finally(() => {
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
            const readyTargets = snapshots.map(({ repoRoot: root, rel: file }) => ({ root, file }));
            const state = stateSlice && typeof stateSlice === "object" ? stateSlice : {};
            const results = await whenReady(readyTargets, () =>
                snapshots.map((snap) => analyzeAgyEditSnapshotForWorker(snap, state, callOpts ?? {})),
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
