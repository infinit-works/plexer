import { existsSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { plural } from "../util/spans.js";
import { CACHE_DIR, contextDirFor, envTruthy, wiringPath } from "../context/node-file.js";
import { sqliteHasGraph } from "../storage/sqlite-store.js";
import { acquireLockIn, releaseLockIn } from "../util/state.js";
import { driftCount, isClean, probeDrift, readFingerprint } from "./fingerprint.js";
import { invalidateGraphCaches } from "../context/graph-store.js";
import { isAutoBuildableRepo } from "./root.js";

const LOCK_WAIT_MS = 2000;
const LOCK_POLL_MS = 50;
const CLEAN = { refreshed: false };
let buildModPromise, seedModPromise;
const loadBuildMod = () => (buildModPromise ??= import("./build.js"));
const loadSeedMod = () => (seedModPromise ??= import("./seed.js"));
const hasBuiltGraph = (outDir) => sqliteHasGraph(outDir) || existsSync(wiringPath(outDir));

const activeLockRegistry = new Map();
const LOCK_SIGNALS = ["SIGTERM", "SIGINT"];
const signalHandlers = new Map();

function ensureSignalHandlers() {
    if (signalHandlers.size > 0) return;
    for (const sig of LOCK_SIGNALS) {
        const handler = () => {
            for (const [token, cache] of activeLockRegistry) {
                releaseLockIn(cache, process.pid, token);
            }
            activeLockRegistry.clear();
            detachSignalHandlers();
            process.kill(process.pid, sig);
        };
        signalHandlers.set(sig, handler);
        process.once(sig, handler);
    }
}

function detachSignalHandlers() {
    for (const [sig, handler] of signalHandlers) process.removeListener(sig, handler);
    signalHandlers.clear();
}

function releaseOnSignal(cache, token) {
    activeLockRegistry.set(token, cache);
    ensureSignalHandlers();
    return () => {
        activeLockRegistry.delete(token);
        if (activeLockRegistry.size === 0) detachSignalHandlers();
    };
}

async function withGraphLock(outDir, fn) {
    const token = crypto.randomUUID();
    const cache = join(outDir, CACHE_DIR);
    let waited = false;
    if (!acquireLockIn(cache, token)) {
        waited = true;
        const deadline = Date.now() + LOCK_WAIT_MS;
        while (!acquireLockIn(cache, token)) {
            if (Date.now() >= deadline) return { acquired: false, waited };
            await new Promise((r) => setTimeout(r, LOCK_POLL_MS));
        }
    }
    const unhook = releaseOnSignal(cache, token);
    try {
        return { acquired: true, waited, value: await fn(waited, token) };
    } finally {
        unhook();
        releaseLockIn(cache, process.pid, token);
    }
}

async function autoBuildMissingGraph(dir, outDir, opts, seed) {
    if (opts.autoBuild !== false && isAutoBuildableRepo(dir)) {
        const res = await withGraphLock(outDir, async (_, token) => {
            if (!hasBuiltGraph(outDir)) {
                const [{ buildGraph }, { detectGitWorktree }] = await Promise.all([loadBuildMod(), import("../storage/worktree.js")]);
                const isWt = detectGitWorktree(dir).isWorktree;
                await buildGraph(dir, {
                    contextDir: opts.contextDir, _lockToken: token,
                    ...(isWt ? { graphOnly: true, skipAggregateCounts: true } : {}),
                });
            }
            invalidateGraphCaches(outDir);
            return { refreshed: true, note: `indexed repo into ${outDir}` };
        });
        if (res.acquired) return res.value;
    }
    return seed.busy
        ? { refreshed: false, note: "another process is still copying the graph into this worktree — retry the query in a moment" }
        : CLEAN;
}

async function rebuildExistingGraphUnderLock(dir, outDir, drift, seedNote, opts) {
    const res = await withGraphLock(outDir, async (waited, token) => {
        // A writer can replace or remove the fingerprint while we wait.
        // An unknown result requires a full walk, even if the first probe was bounded.
        const activeDrift = waited ? probeDrift(dir, outDir) : drift;
        if (waited && activeDrift && isClean(activeDrift)) {
            invalidateGraphCaches(outDir);
            return seedNote ? { refreshed: false, note: seedNote } : CLEAN;
        }
        const fp = readFingerprint(outDir);
        const { buildGraph } = await loadBuildMod();
        const needWalked = !(activeDrift?._configsUnchanged && activeDrift?._docsUnchanged && activeDrift?._artifactsUnchanged && activeDrift?._noFileAddRemove);
        await buildGraph(dir, {
            contextDir: opts.contextDir, graphOnly: true, skipAggregateCounts: true,
            onlyDirs: fp?.onlyDirs, extensions: fp?.extensions,
            skipWalk: !needWalked, walked: needWalked ? activeDrift?._walked : undefined,
            sourceStats: activeDrift?._sourceStats, dirMtimes: activeDrift?._dirMtimes,
            configsUnchanged: activeDrift?._configsUnchanged, docsUnchanged: activeDrift?._docsUnchanged,
            artifactsUnchanged: activeDrift?._artifactsUnchanged, noFileAddRemove: activeDrift?._noFileAddRemove,
            knownDrift: activeDrift ?? undefined, skipSeed: true, _lockToken: token,
        });
        invalidateGraphCaches(outDir, { keepSqlite: true, keepPriorNodes: true, keepFingerprint: true });
        return { refreshed: true, drift: activeDrift ?? undefined, note: seedNote };
    });
    if (res.acquired) return res.value;
    const busy = "a graph rebuild is already in flight — answering from the current graph";
    return { refreshed: false, drift: drift ?? undefined, note: seedNote ? `${seedNote}; ${busy}` : busy };
}

export async function ensureFreshGraph(root, opts = {}) {
    if (opts.disabled || envTruthy("PLEXER_NO_REFRESH")) return CLEAN;
    try {
        const dir = resolve(root), outDir = contextDirFor(dir, opts.contextDir);
        let seededFrom;
        if (!hasBuiltGraph(outDir)) {
            const { canSeedGraph, seedGraph } = await loadSeedMod();
            let seed = { seeded: false };
            if (canSeedGraph(dir, { contextDir: opts.contextDir })) {
                const locked = await withGraphLock(outDir, () => (
                    hasBuiltGraph(outDir) ? { seeded: false } : seedGraph(dir, { contextDir: opts.contextDir })
                ));
                seed = locked.acquired ? locked.value : { seeded: false, busy: true };
            }
            seededFrom = seed.from;
            if (seed.seeded) invalidateGraphCaches(outDir);
            if (!hasBuiltGraph(outDir)) return await autoBuildMissingGraph(dir, outDir, opts, seed);
        }
        const seedNote = seededFrom ? `copied the graph from the main checkout (${seededFrom})` : undefined;
        const drift = (opts.probeDrift ?? probeDrift)(dir, outDir);
        if (drift && isClean(drift)) return seedNote ? { refreshed: false, note: seedNote } : CLEAN;
        return await rebuildExistingGraphUnderLock(dir, outDir, drift, seedNote, opts);
    } catch (err) {
        if (err instanceof TypeError || err instanceof ReferenceError || err instanceof RangeError) throw err;
        return { refreshed: false, note: `graph refresh skipped: ${err instanceof Error ? err.message : String(err)}` };
    }
}

export async function ensureFreshChildren(root, children, opts = {}) {
    if (opts.disabled || envTruthy("PLEXER_NO_REFRESH")) return CLEAN;
    const warnings = [], refreshedIn = [], refreshedChildren = [];
    const contextDir = opts.contextDir && isAbsolute(opts.contextDir) ? undefined : opts.contextDir;
    let files = 0;
    for (const child of children) {
        const r = await ensureFreshGraph(resolve(root, child), { ...opts, contextDir });
        if (!r.refreshed) {
            if (r.note) warnings.push(`${child}: ${r.note}`);
            continue;
        }
        refreshedIn.push(child);
        refreshedChildren.push({ child, drift: r.drift ?? undefined });
        files += r.drift ? driftCount(r.drift) : 0;
    }
    if (!refreshedIn.length) return warnings.length ? { refreshed: false, note: warnings.join("; ") } : CLEAN;
    return {
        refreshed: true, children: refreshedChildren,
        note: `refreshed ${refreshedIn.join(", ")} (${files ? plural(files, "file") : "? files"} changed) before answering` + (warnings.length ? `; ${warnings.join("; ")}` : ""),
    };
}

export function refreshNote(r) {
    if (!r.refreshed) return r.note ? `[plexer] ${r.note}` : null;
    if (!r.drift && r.note && (Array.isArray(r.children) || /^(?:refreshed |indexed )/.test(r.note))) return `[plexer] ${r.note}`;
    const n = r.drift ? driftCount(r.drift) : 0;
    const built = `refreshed the graph (${n ? plural(n, "file") : "? files"} changed) before answering`;
    return r.note ? `[plexer] ${built} — ${r.note}` : `[plexer] ${built}`;
}
