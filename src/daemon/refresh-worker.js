/** Refreshes an index in its own process, so that the daemon keeps answering meanwhile. */
import { ensureFreshGraph } from "../graph/refresh.js";

let queue = Promise.resolve();

function sendSafe(payload) {
    if (typeof process.send !== "function" || !process.connected) return;
    try {
        process.send(payload);
    } catch {
        /* parent disconnected */
    }
}

process.on("message", (msg) => {
    if (!msg || typeof msg !== "object") return;
    if (msg.type === "shutdown") {
        queue.finally(() => process.exit(0));
        return;
    }
    const id = msg.id;
    const repoRoot = typeof msg.repoRoot === "string" ? msg.repoRoot : "";
    if (!repoRoot) {
        sendSafe({ id, ok: false, error: "missing repoRoot" });
        return;
    }
    queue = queue.then(async () => {
        try {
            const refreshed = await ensureFreshGraph(repoRoot);
            sendSafe({
                id,
                ok: true,
                refreshed: {
                    refreshed: Boolean(refreshed?.refreshed),
                    note: typeof refreshed?.note === "string" ? refreshed.note : null,
                },
            });
        } catch (err) {
            sendSafe({
                id,
                ok: false,
                error: err instanceof Error ? err.message : String(err),
            });
        }
    });
});

process.on("disconnect", () => process.exit(0));
