/** Analyzes files in a worker thread. */
import { parentPort, workerData } from "node:worker_threads";
import { warmGrammars } from "../graph/grammars.js";
import { analyzeFile } from "./analyze-file.js";

async function run() {
    const { items, repoRoot, robloxActive } = workerData;
    await warmGrammars(items.map((item) => item.relPath));
    parentPort.postMessage(
        items.map((item) => ({ relPath: item.relPath, ...analyzeFile(repoRoot, item, robloxActive) })),
    );
}

run().catch((err) => parentPort.postMessage({ error: String(err?.stack || err) }));
