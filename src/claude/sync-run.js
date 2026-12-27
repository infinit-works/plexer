import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { buildGraph } from "../graph/build.js";
import { contextDirFor } from "../util/paths.js";
import { computeStats, patchStats, releaseLock } from "../util/state.js";
import { readWiring } from "../context/graph-store.js";

async function realBuild(dir) {
    const testCli = process.env.PLEXER_TEST_CLI;
    if (testCli) {
        const args = [testCli, "build", "."];
        if (process.env.PLEXER_DIR) args.push("--dir", contextDirFor(dir));
        execFileSync(process.execPath, args, { cwd: dir, stdio: "ignore", timeout: 120000 });
        return;
    }
    await buildGraph(dir, { contextDir: contextDirFor(dir), _lockToken: process.argv[3] });
}

async function runSync(dir, build = realBuild) {
    const ctxDir = contextDirFor(dir);
    if (!existsSync(dir) || !existsSync(ctxDir)) return;
    try {
        await build(dir);
        if (!existsSync(dir) || !existsSync(ctxDir)) return;
        const w = readWiring(dir);
        patchStats(
            dir,
            w
                ? {
                      dirty: false,
                      staleCount: 0,
                      syncing: false,
                      syncedAt: new Date().toISOString(),
                      ...computeStats(w),
                  }
                : { syncing: false },
        );
    } catch {
        if (existsSync(dir) && existsSync(ctxDir)) patchStats(dir, { syncing: false });
    } finally {
        if (existsSync(dir) && existsSync(ctxDir)) releaseLock(dir, process.pid, process.argv[3]);
    }
}

export async function main() {
    if (process.argv[2]) await runSync(process.argv[2]);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
