/**
 * Hot-RAM local daemon (`plexerd`) keeping repo graphs and session state cached
 * across multi-host hook steps and CLI queries over a user-scoped Unix socket.
 */
import { fork } from "node:child_process";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, constants, existsSync, openSync, renameSync, writeSync } from "node:fs";
import { createConnection, createServer } from "node:net";
import { dirname, extname, join, resolve } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath } from "node:url";
import { MUTATING_BATCH_OPS } from "../cli/batch.js";
import { isDagBatchPayload, parseDagSteps } from "../cli/dag-batch.js";
import { keepLastTrees } from "../graph/last-trees.js";
import { readCurrentVersion } from "../util/cli-meta.js";
import {
    resolveGitDirPath,
    tryCloseSync,
    tryLstatSync,
    tryReadFileSync,
    tryStatSync,
    tryUnlinkSync,
} from "../util/fs.js";
import { contextDirFor } from "../util/paths.js";
import { clearReadCache, invalidateRepoFileCache, registerCleanRepoChecker } from "../util/read-cache.js";
import {
    computeCodeStamp,
    daemonTokenPath,
    ensureSocketParentDir,
    resolveDaemonSocketPath,
} from "../util/socket-path.js";
import { createLspPool } from "../lsp/pool.js";
import { createWorkingCapsuleStore } from "./working-capsule.js";
import { createWorkspaceWatcher } from "./workspace-cache.js";

export { MUTATING_BATCH_OPS };
export const READ_ONLY_REFRESH_AWAIT_MS = 120;
const MUTATING_REFRESH_AWAIT_MS = 1500;

const DEFAULT_IDLE_TIMEOUT_MS = 15 * 60 * 1000;
const SESSION_CACHE_MAX_ENTRIES = 64;
const SESSION_CACHE_TTL_MS = 30 * 60 * 1000;
const ROOT_CACHE_MAX_ENTRIES = 64;
const ROOT_CACHE_TTL_MS = 5000;
const DEV_CODE_STAMP_THROTTLE_MS = 15_000;
const PROD_CODE_STAMP_THROTTLE_MS = 30_000;
const DRIFT_STAMP_TTL_MS = 3000;
const MAX_LINE_BYTES = 2 * 1024 * 1024;
const MAX_CONN_PENDING = 16;
const PKG_ROOT = resolve(fileURLToPath(new URL("../../", import.meta.url)));
const REFRESH_WORKER_PATH = fileURLToPath(new URL("./refresh-worker.js", import.meta.url));
const REFRESH_WORKER_IDLE_MS = 30_000;
const REFRESH_WORKER_JOB_TIMEOUT_MS = 60_000;
const REFRESH_WORKER_COLD_BUILD_TIMEOUT_MS = 600_000;
const REFRESH_DEBOUNCE_BASE_MS = 40;
const REFRESH_COOLDOWN_WINDOW_MS = 3000;
const REFRESH_COOLDOWN_RESET_MS = 5000;
const REFRESH_DEBOUNCE_MAX_MS = 4000;
const EXEC_SPILL_RE = /plexer-exec-logs-|full output saved to/i;
const READ_ONLY_CLI_SUBS = new Set([
    "read",
    "view",
    "explore",
    "callers",
    "callees",
    "impact",
    "grep",
    "map",
    "tree",
    "ls",
    "files",
    "overview",
    "blast",
    "diff",
    "diag",
    "_batch",
    "batch",
    "status",
    "check",
    "health",
]);
const SPAN_WRITING_CLI_SUBS = new Set(["read", "view", "callers", "callees", "impact", "grep", "_batch", "batch"]);
const BATCH_VALUE_FLAGS = new Set([
    "--session",
    "--dir",
    "--max-bytes",
    "--max-lines",
    "--read",
    "--view",
    "--grep",
    "--callers",
    "--blast",
    "--files",
]);
const GLOBAL_VALUE_FLAGS = new Set(["--session", "--dir"]);
const BATCH_BOOL_FLAGS = new Set([
    "--no-refresh",
    "--refresh",
    "--json",
    "--stdin",
    "--no-daemon",
    "--daemon",
    "--full",
]);

let runtimeMods = null;
let runtimeModsPromise = null;
const activeWorkspaceWatchers = new Set();

function syncGlobalCleanRepoChecker() {
    if (activeWorkspaceWatchers.size === 0) {
        registerCleanRepoChecker(null);
        return;
    }
    registerCleanRepoChecker((absPath) => {
        for (const watcher of activeWorkspaceWatchers) {
            if (watcher.isFileInCleanWatchedRepo(absPath)) return true;
        }
        return false;
    });
}

function loadRuntimeMods() {
    if (runtimeMods) return Promise.resolve(runtimeMods);
    return (runtimeModsPromise ??= Promise.all([
        import("../hooks/session.js"),
        import("../util/spans.js"),
        import("../cli/batch.js"),
        import("../context/graph-store.js"),
        import("../context/node-file.js"),
        import("../graph/fingerprint.js"),
        import("../graph/refresh.js"),
        import("../graph/root.js"),
        import("../hooks/agy-context.js"),
        import("../storage/sqlite-store.js"),
        import("../graph/grammars.js"),
    ]).then(
        ([agySess, agySpans, cliBatch, graphStore, nodeFile, fp, refresh, root, agyCtx, sqliteStore, grammars]) =>
            (runtimeMods = {
                readAgySession: agySess.readAgySession,
                writeAgySession: agySess.writeAgySession,
                mergeSpan: agySpans.mergeSpan,
                decodeBatchPayload: cliBatch.decodeBatchPayload,
                loadGraphCached: graphStore.loadGraphCached,
                invalidateGraphCaches: graphStore.invalidateGraphCaches,
                wiringPath: nodeFile.wiringPath,
                probeDrift: fp.probeDrift,
                isClean: fp.isClean,
                driftCount: fp.driftCount,
                hasIncompatibleExtractor: fp.hasIncompatibleExtractor,
                ensureFreshGraph: refresh.ensureFreshGraph,
                nearestPlexerRoot: root.nearestPlexerRoot,
                resolveHostSessionId: agyCtx.resolveHostSessionId,
                sqliteHasGraph: sqliteStore.sqliteHasGraph,
                sqliteStoreExists: sqliteStore.sqliteStoreExists,
                recordFrictionEvent: sqliteStore.recordFrictionEvent,
                warmGrammars: grammars.warmGrammars,
            }),
    ));
}

class CliExitSignal extends Error {
    constructor(code = 0) {
        super(`CLI exit ${code}`);
        this.code = code;
    }
}

const isUnixSocketPath = (p) => process.platform !== "win32" && Boolean(p) && !p.startsWith("\\\\.\\pipe\\");
const errMsg = (e) => (e instanceof Error ? e.message : String(e));
const debugDaemonError = (scope, err) => {
    if (process.env.PLEXER_DEBUG) process.stderr.write(`[plexerd] ${scope}: ${errMsg(err)}\n`);
};
const unrefTimer = (t) => {
    if (typeof t?.unref === "function") t.unref();
    return t;
};

function createSessionLru(maxEntries = SESSION_CACHE_MAX_ENTRIES, ttlMs = SESSION_CACHE_TTL_MS) {
    const store = new Map();
    const prune = (now = Date.now()) => {
        for (const [k, e] of store) if (now - e.ts > ttlMs) store.delete(k);
    };
    return {
        get(key) {
            const e = store.get(key);
            if (!e) return undefined;
            const now = Date.now();
            if (now - e.ts > ttlMs) {
                store.delete(key);
                return undefined;
            }
            store.delete(key);
            e.ts = now;
            store.set(key, e);
            return e.value;
        },
        set(key, value) {
            const now = Date.now();
            prune(now);
            store.delete(key);
            store.set(key, { value, ts: now });
            while (store.size > maxEntries) store.delete(store.keys().next().value);
            return this;
        },
        has(key) {
            return this.get(key) !== undefined;
        },
        delete: store.delete.bind(store),
        clear() {
            store.clear();
        },
        get size() {
            prune();
            return store.size;
        },
    };
}

function isSocketAlive(sockPath, timeoutMs = 150) {
    return new Promise((done) => {
        const sock = createConnection(sockPath);
        const timer = setTimeout(() => {
            sock.destroy();
            done(false);
        }, timeoutMs);
        sock.on("connect", () => {
            clearTimeout(timer);
            sock.end();
            done(true);
        });
        sock.on("error", () => {
            clearTimeout(timer);
            done(false);
        });
    });
}

async function runCliInProcess(
    argv,
    cwd,
    runCliFn,
    sessionId = null,
    sessionCache = null,
    probeDriftFn = null,
    stdinText = undefined,
    daemonExtras = null,
) {
    let stdout = "",
        stderr = "",
        exitCode = 0;
    const dec = (chunk, enc) =>
        Buffer.isBuffer(chunk) ? chunk.toString(typeof enc === "string" ? enc : "utf8") : String(chunk ?? "");
    try {
        await runCliFn(["node", "plexer", ...argv], {
            isCaptured: true,
            inDaemon: true,
            cwd: cwd && existsSync(cwd) ? cwd : process.cwd(),
            sessionId: sessionId ? String(sessionId) : null,
            sessionCache,
            probeDrift: probeDriftFn,
            ...(daemonExtras && typeof daemonExtras === "object" ? daemonExtras : {}),
            ...(typeof stdinText === "string" ? { stdinText } : {}),
            writeOut: (c, e) => {
                stdout += dec(c, e);
            },
            writeErr: (c, e) => {
                stderr += dec(c, e);
            },
            exit: (code = 0) => {
                throw new CliExitSignal(Number(code) || 0);
            },
        });
    } catch (err) {
        if (err instanceof CliExitSignal) exitCode = err.code;
        else {
            exitCode = 1;
            stderr += `${errMsg(err)}\n`;
        }
    }
    return { ok: exitCode === 0, exitCode, stdout, stderr };
}

function unlinkOwnedSocket(state) {
    if (!isUnixSocketPath(state.socketPath) || !state.socketIdentity) return false;
    const cur = tryLstatSync(state.socketPath);
    if (!cur || cur.dev !== state.socketIdentity.dev || cur.ino !== state.socketIdentity.ino) return false;
    const removed = tryUnlinkSync(state.socketPath);
    if (removed) state.socketIdentity = null;
    return removed;
}

function writeDaemonTokenAtomic(tokenPath, token) {
    ensureSocketParentDir(tokenPath);
    const tmp = join(dirname(tokenPath), `.daemon.token.tmp.${process.pid}.${randomBytes(6).toString("hex")}`);
    const fd = openSync(tmp, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
    try {
        writeSync(fd, `${token}\n`);
    } finally {
        tryCloseSync(fd);
    }
    try {
        renameSync(tmp, tokenPath);
    } catch (err) {
        tryUnlinkSync(tmp);
        throw err;
    }
    const st = tryLstatSync(tokenPath);
    return st ? { dev: st.dev, ino: st.ino } : null;
}

function unlinkOwnedToken(state) {
    if (!state.tokenPath || !state.tokenIdentity) return false;
    const cur = tryLstatSync(state.tokenPath);
    if (!cur || cur.dev !== state.tokenIdentity.dev || cur.ino !== state.tokenIdentity.ino) return false;
    const removed = tryUnlinkSync(state.tokenPath);
    if (removed) state.tokenIdentity = null;
    return removed;
}

function verifyDaemonToken(expected, provided) {
    if (typeof expected !== "string" || !expected || typeof provided !== "string" || !provided) return false;
    const a = Buffer.from(expected, "utf8");
    const b = Buffer.from(provided, "utf8");
    if (a.length !== b.length) return false;
    return timingSafeEqual(a, b);
}

function compareSemver(a, b) {
    const parse = (s) => {
        const m = /^v?(\d+)\.(\d+)\.(\d+)/.exec(String(s ?? "").trim());
        return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
    };
    const pa = parse(a),
        pb = parse(b);
    if (!pa || !pb) return 0;
    for (let i = 0; i < 3; i++) {
        if (pa[i] !== pb[i]) return pa[i] > pb[i] ? 1 : -1;
    }
    return 0;
}

async function cleanStaleSocketOrDetectLive(socketPath) {
    if (!isUnixSocketPath(socketPath) || !existsSync(socketPath)) return false;
    if (await isSocketAlive(socketPath)) return true;
    tryUnlinkSync(socketPath);
    return false;
}

function runSerialized(map, key, fn) {
    const prev = map.get(key) || Promise.resolve();
    const next = prev.then(fn, fn);
    const tracked = next
        .catch(() => {})
        .finally(() => {
            if (map.get(key) === tracked) map.delete(key);
        });
    map.set(key, tracked);
    return next;
}

export function runSerializedForRepo(state, repoRoot, fn) {
    return runSerialized(state.repoRefreshChains, repoRoot ? resolve(repoRoot) : "__default__", fn);
}

export function runSerializedForSession(state, sid, fn) {
    const key = sid ? String(sid) : null;
    return !key || key === "default" ? Promise.resolve().then(fn) : runSerialized(state.sessionChains, key, fn);
}

function warmRepoPrimaryGrammarsAsync(state, rt, repoRoot, graph) {
    if (!repoRoot || !graph?.nodes?.length || !rt?.warmGrammars || state.closing || state.draining) return;
    const absRoot = resolve(repoRoot);
    if (state.warmedRepos.has(absRoot)) return;
    if (state.warmedRepos.size >= 64) state.warmedRepos.delete(state.warmedRepos.values().next().value);
    state.warmedRepos.add(absRoot);
    const byExt = new Map();
    for (const n of graph.nodes) {
        if (n.kind !== "file" || !n.path) continue;
        const ext = extname(n.path).toLowerCase();
        if (!ext) continue;
        const slot = byExt.get(ext);
        if (slot) slot.count += 1;
        else byExt.set(ext, { count: 1, sample: n.path });
    }
    const samples = [...byExt.values()]
        .sort((a, b) => b.count - a.count)
        .slice(0, 3)
        .map((s) => s.sample);
    if (samples.length) {
        unrefTimer(
            setTimeout(() => {
                if (!state.closing && !state.draining) {
                    void rt.warmGrammars(samples).catch((err) => debugDaemonError("grammar warm", err));
                }
            }, 150),
        );
    }
}

function getHotGraphForState(state, repoRoot) {
    if (!repoRoot || !runtimeMods) return null;
    const absRoot = resolve(repoRoot);
    const ctxDir = contextDirFor(absRoot);
    if (!existsSync(ctxDir)) return null;
    const graph = runtimeMods.loadGraphCached(ctxDir);
    if (graph) {
        state.workspaceWatcher?.syncRepoWatch(absRoot, graph, ctxDir);
        warmRepoPrimaryGrammarsAsync(state, runtimeMods, absRoot, graph);
    }
    return graph;
}

function probeDriftCached(state, repoRoot, outDir) {
    if (!runtimeMods) return null;
    const absRoot = resolve(repoRoot);
    if (state.workspaceWatcher?.isRepoWatcherClean(absRoot, outDir)) {
        return { changed: [], added: [], removed: [] };
    }
    const key = `${absRoot}::${outDir || ""}`;
    const now = Date.now();
    // The last observation is useful for exec stamps. Only the watcher can
    // establish that no file changed between independent requests.
    const defaultOut = resolve(contextDirFor(absRoot));
    const isDefaultOut = !outDir || resolve(outDir) === defaultOut;
    const graph = isDefaultOut && state.workspaceWatcher ? getHotGraphForState(state, absRoot) : null;
    const epochBefore = state.workspaceWatcher?.getWatchEpoch(absRoot) ?? 0;
    const drift = runtimeMods.probeDrift(absRoot, outDir);
    if (graph && drift && runtimeMods.isClean(drift)) {
        // getHotGraphForState already synchronized watches before the synchronous probe.
        state.workspaceWatcher.markRepoVerifiedClean(absRoot, epochBefore, null, outDir);
    }
    if (state.driftCache.size >= 64) state.driftCache.delete(state.driftCache.keys().next().value);
    state.driftCache.set(key, { drift, ts: now });
    return drift;
}

const getRepoEditGen = (state, absRepo) => state.repoEditGen?.get(absRepo) ?? 0;

function bumpRepoEditGen(state, repoRoot) {
    if (!repoRoot) return;
    const abs = resolve(repoRoot);
    invalidateExecResults(state, abs);
    invalidateRepoFileCache(abs);
    state.workspaceWatcher?.markDirty(abs);
}

function invalidateExecResults(state, abs) {
    state.repoEditGen?.set(abs, (state.repoEditGen.get(abs) ?? 0) + 1);
    if (state.execCache) {
        const prefix = `${abs}\0`;
        for (const k of state.execCache.keys()) if (k.startsWith(prefix)) state.execCache.delete(k);
    }
}

function invalidateDriftCache(state, repoRoot) {
    if (!repoRoot) return;
    const prefix = `${resolve(repoRoot)}::`;
    for (const k of state.driftCache.keys()) if (k.startsWith(prefix)) state.driftCache.delete(k);
    state.repoRootCache?.clear();
}

function resolveCachedRepoRoot(state, rt, baseCwd) {
    if (!baseCwd) return null;
    const now = Date.now();
    const hit = state.repoRootCache.get(baseCwd);
    if (hit && now - hit.ts < ROOT_CACHE_TTL_MS && (!hit.hasIndex || existsSync(contextDirFor(hit.root)))) {
        state.repoRootCache.delete(baseCwd);
        state.repoRootCache.set(baseCwd, hit);
        return hit.root;
    }
    const root = rt.nearestPlexerRoot(baseCwd)?.root ?? baseCwd;
    const hasIndex = Boolean(root && existsSync(contextDirFor(root)));
    if (!state.repoRootCache.has(baseCwd) && state.repoRootCache.size >= ROOT_CACHE_MAX_ENTRIES) {
        state.repoRootCache.delete(state.repoRootCache.keys().next().value);
    }
    state.repoRootCache.delete(baseCwd);
    state.repoRootCache.set(baseCwd, { root, ts: now, hasIndex });
    return root;
}

export function computeRefreshDebounceMs(stats, now = Date.now()) {
    if (!stats || !Number.isFinite(stats.lastFinishMs) || now - stats.lastFinishMs >= REFRESH_COOLDOWN_WINDOW_MS) {
        return REFRESH_DEBOUNCE_BASE_MS;
    }
    const burst = Math.max(1, Number(stats.burstCount) || 1);
    return Math.min(REFRESH_DEBOUNCE_MAX_MS, 400 * 2 ** Math.min(burst - 1, 4));
}

function recordRepoRefreshFinish(state, absRoot, now = Date.now()) {
    if (!state.repoRefreshStats) return;
    const prev = state.repoRefreshStats.get(absRoot);
    const burstCount = prev && now - prev.lastFinishMs < REFRESH_COOLDOWN_RESET_MS ? (prev.burstCount || 1) + 1 : 1;
    if (!prev && state.repoRefreshStats.size >= 64) {
        state.repoRefreshStats.delete(state.repoRefreshStats.keys().next().value);
    }
    state.repoRefreshStats.delete(absRoot);
    state.repoRefreshStats.set(absRoot, { lastFinishMs: now, burstCount });
}

/** Runs graph refreshes one at a time in a child process. `limits` overrides the worker script and its timeouts in tests. */
export function createBackgroundRefreshRunner(state, limits = {}) {
    const {
        workerPath = REFRESH_WORKER_PATH,
        jobTimeoutMs = REFRESH_WORKER_JOB_TIMEOUT_MS,
        coldBuildTimeoutMs = REFRESH_WORKER_COLD_BUILD_TIMEOUT_MS,
    } = limits;
    let child = null;
    let idleTimer = null;
    let nextId = 1;
    let forkUnavailable = false;
    const pending = new Map();

    const clearIdle = () => {
        if (idleTimer) {
            clearTimeout(idleTimer);
            idleTimer = null;
        }
    };

    const failAllPending = (reason) => {
        for (const entry of pending.values()) {
            clearTimeout(entry.timer);
            entry.resolve({ refreshed: false, note: reason });
        }
        pending.clear();
    };

    // The worker runs one job at a time, so only the oldest job's clock may run.
    // Otherwise a small refresh queued behind a long build would time out and kill it.
    const armOldestJob = () => {
        const [id, entry] = pending.entries().next().value ?? [];
        if (!entry || entry.timer) return;
        entry.timer = unrefTimer(
            setTimeout(() => {
                if (!pending.delete(id)) return;
                entry.resolve({ refreshed: false, note: "graph refresh skipped: background worker timed out" });
                disposeChild(false);
            }, entry.timeoutMs),
        );
    };

    const disposeChild = (graceful = false) => {
        clearIdle();
        const cur = child;
        child = null;
        if (!graceful) failAllPending("graph refresh skipped: background worker stopped");
        if (!cur) return;
        if (graceful && cur.connected && cur.exitCode === null && !cur.killed) {
            try {
                cur.send({ type: "shutdown" });
                const killTimer = unrefTimer(
                    setTimeout(() => {
                        if (cur.exitCode === null && !cur.killed)
                            try {
                                cur.kill();
                            } catch {
                                /* ignore */
                            }
                    }, 200),
                );
                cur.once("exit", () => clearTimeout(killTimer));
                return;
            } catch {
                /* fall through to hard terminate */
            }
        }
        if (cur.connected)
            try {
                cur.disconnect();
            } catch {
                /* ignore */
            }
        if (cur.exitCode === null && !cur.killed)
            try {
                cur.kill();
            } catch {
                /* ignore */
            }
    };

    const scheduleIdleEvict = () => {
        clearIdle();
        if (!child || pending.size > 0) return;
        idleTimer = unrefTimer(
            setTimeout(() => {
                if (pending.size === 0) disposeChild(true);
            }, REFRESH_WORKER_IDLE_MS),
        );
    };

    const ensureChild = () => {
        if (child && child.connected && child.exitCode === null && !child.killed) {
            clearIdle();
            return child;
        }
        disposeChild(false);
        const workerEnv = { ...process.env, PLEXER_NO_DAEMON: "1" };
        delete workerEnv.NODE_TEST_CONTEXT;
        const spawned = fork(workerPath, [], {
            execArgv: ["--v8-pool-size=2"],
            stdio: ["ignore", "ignore", "ignore", "ipc"],
            env: workerEnv,
        });
        spawned.unref();
        spawned.on("message", (msg) => {
            if (!msg || typeof msg !== "object") return;
            const entry = pending.get(msg.id);
            if (!entry) return;
            pending.delete(msg.id);
            clearTimeout(entry.timer);
            if (msg.ok) entry.resolve(msg.refreshed ?? { refreshed: false });
            else entry.resolve({ refreshed: false, note: `graph refresh skipped: ${msg.error || "worker error"}` });
            armOldestJob();
            scheduleIdleEvict();
        });
        const onDrop = () => {
            // A replaced worker already failed its own jobs. Its late exit must not fail the new worker's.
            if (child !== spawned) return;
            child = null;
            clearIdle();
            failAllPending("graph refresh skipped: worker exited");
        };
        spawned.once("exit", onDrop);
        spawned.once("error", onDrop);
        child = spawned;
        return spawned;
    };

    return {
        async run(absRoot, rt) {
            if (state.inProcessRefresh || forkUnavailable || process.env.PLEXER_NO_WORKERS === "1") {
                return rt.ensureFreshGraph(absRoot);
            }
            let proc;
            try {
                proc = ensureChild();
            } catch (err) {
                forkUnavailable = true;
                debugDaemonError("refresh worker fork fallback", err);
                return rt.ensureFreshGraph(absRoot);
            }
            const id = nextId++;
            // This only picks the timeout, so a locked database must not cancel the refresh.
            let cold = false;
            try {
                const outDir = contextDirFor(absRoot);
                cold = !rt.sqliteHasGraph(outDir) || rt.hasIncompatibleExtractor(outDir);
            } catch (err) {
                debugDaemonError("index version check", err);
            }
            return new Promise((resolveJob) => {
                const entry = { resolve: resolveJob, timer: null, timeoutMs: cold ? coldBuildTimeoutMs : jobTimeoutMs };
                pending.set(id, entry);
                armOldestJob();
                try {
                    proc.send({ id, repoRoot: absRoot });
                } catch (err) {
                    if (pending.delete(id)) {
                        clearTimeout(entry.timer);
                        disposeChild(false);
                        debugDaemonError("refresh worker send", err);
                        resolveJob({ refreshed: false, note: "graph refresh skipped: worker IPC send failed" });
                    }
                }
            });
        },
        close() {
            failAllPending("graph refresh skipped: daemon closing");
            disposeChild(false);
        },
    };
}

function launchRepoRefreshJob(state, absRoot) {
    if (state.closing || state.draining || !absRoot) return null;
    return runSerializedForRepo(state, absRoot, async () => {
        if (state.closing || state.draining) return;
        try {
            const rt = await loadRuntimeMods();
            const outDir = contextDirFor(absRoot);
            const epochBefore = state.workspaceWatcher?.getWatchEpoch(absRoot) ?? 0;
            const refreshed = state.refreshWorker
                ? await state.refreshWorker.run(absRoot, rt)
                : await rt.ensureFreshGraph(absRoot);
            if (state.closing || state.draining) return;
            invalidateDriftCache(state, absRoot);
            rt.invalidateGraphCaches(outDir);
            const graph = getHotGraphForState(state, absRoot);
            const refreshFailed = Boolean(
                refreshed?.note && /skipped|already in flight|still copying/i.test(refreshed.note),
            );
            if (!refreshFailed && graph && state.workspaceWatcher) {
                state.workspaceWatcher.markRepoVerifiedClean(absRoot, epochBefore, null, outDir);
            }
        } catch (err) {
            debugDaemonError("background refresh", err);
        } finally {
            recordRepoRefreshFinish(state, absRoot);
        }
    });
}

/** Runs a full build off the event loop, so one repo's upgrade never stalls hooks and commands for the others. */
async function runColdBuildInWorker(state, rt, repoRoot) {
    const absRoot = resolve(repoRoot);
    try {
        return await state.refreshWorker.run(absRoot, rt);
    } finally {
        invalidateDriftCache(state, absRoot);
    }
}

function scheduleRefreshForState(state, repoRoot) {
    if (state.closing || state.draining || !repoRoot) return;
    const absRoot = resolve(repoRoot);
    invalidateDriftCache(state, absRoot);
    const prev = state.pendingRefreshTimers.get(absRoot);
    if (prev) clearTimeout(prev);
    const delayMs = computeRefreshDebounceMs(state.repoRefreshStats?.get(absRoot));
    const timer = unrefTimer(
        setTimeout(() => {
            state.pendingRefreshTimers.delete(absRoot);
            void launchRepoRefreshJob(state, absRoot);
        }, delayMs),
    );
    state.pendingRefreshTimers.set(absRoot, timer);
}

async function closeDaemonServer(state) {
    return (state.closePromise ??= (async () => {
        state.closing = true;
        if (state.idleTimer) {
            clearTimeout(state.idleTimer);
            state.idleTimer = null;
        }
        for (const t of state.pendingRefreshTimers.values()) clearTimeout(t);
        state.pendingRefreshTimers.clear();
        if (state.workspaceWatcher) {
            state.workspaceWatcher.closeAllWatchers();
            activeWorkspaceWatchers.delete(state.workspaceWatcher);
            syncGlobalCleanRepoChecker();
        }
        state.refreshWorker?.close();
        state.workingCapsule?.clear();
        try {
            await state.lspPool?.shutdownAll();
        } catch {
            /* ignore shutdown errors */
        }
        const closed = new Promise((done) => (state.server?.listening ? state.server.close(done) : done()));
        if (!state.draining) unlinkOwnedSocket(state);
        unlinkOwnedToken(state);
        for (const c of state.activeConns) if (!c.destroyed && c.writable) c.end();
        if (state.activeConns.size > 0) {
            unrefTimer(
                setTimeout(() => {
                    for (const c of state.activeConns) if (!c.destroyed) c.destroy();
                }, 250),
            );
        }
        await closed;
    })());
}

function resetDaemonIdleTimer(state) {
    if (!state.idleTimeoutMs || state.closing || state.draining) return;
    if (state.idleTimer) clearTimeout(state.idleTimer);
    state.idleTimer = unrefTimer(
        setTimeout(() => {
            const now = Date.now();
            for (const [k, v] of state.driftCache) if (now - v.ts > DRIFT_STAMP_TTL_MS) state.driftCache.delete(k);
            for (const [k, v] of state.repoRootCache) if (now - v.ts > ROOT_CACHE_TTL_MS) state.repoRootCache.delete(k);
            if (state.inFlight === 0) void closeDaemonServer(state);
        }, state.idleTimeoutMs),
    );
}

async function handleHookMessage(state, msg) {
    if (typeof msg.event !== "string" || !msg.event) {
        return {
            id: msg.id,
            ok: false,
            exitCode: 1,
            stdout: "",
            stderr: "invalid hook request: event must be a non-empty string",
            version: state.version,
            codeStamp: state.codeStamp,
        };
    }
    if (msg.input !== undefined && (!msg.input || typeof msg.input !== "object" || Array.isArray(msg.input))) {
        return {
            id: msg.id,
            ok: false,
            exitCode: 1,
            stdout: "",
            stderr: "invalid hook request: input must be an object",
            version: state.version,
            codeStamp: state.codeStamp,
        };
    }
    const [rt] = await Promise.all([
        loadRuntimeMods(),
        state.hookDispatchCached ??
            import("../hooks/dispatch.js").then((m) => (state.hookDispatchCached = m.dispatchHostEvent)),
    ]);
    const sid = rt.resolveHostSessionId(msg.input ?? {}, msg.envFlags ?? {});
    const hookCwd = msg.input?.cwd || msg.input?.workspacePaths?.[0] || msg.envFlags?.callerCwd || null;
    const toolName = msg.input?.toolCall?.name ?? msg.input?.tool_name ?? msg.input?.toolName;
    const fileRead = /^(?:read|read_file|view_file)$/i.test(toolName ?? "");
    // Let prompt handlers decide whether the task needs a graph or a drift probe.
    const promptEvent =
        /^(?:prompt|user-prompt-submit|agy-pre-invocation|gemini-before-agent|cursor-before-submit)$/.test(msg.event);
    if (!fileRead && !promptEvent && hookCwd && existsSync(hookCwd)) {
        const hookRoot = resolveCachedRepoRoot(state, rt, resolve(hookCwd));
        if (hookRoot && !state.warmedRepos.has(resolve(hookRoot))) getHotGraphForState(state, hookRoot);
    }
    const stdout = await runSerializedForSession(state, sid, () =>
        state.hookDispatchCached(msg.event, msg.input ?? {}, {
            captureStdout: true,
            pluginRoot: msg.envFlags?.pluginRoot,
            callerCwd: msg.envFlags?.callerCwd,
            envFlags: msg.envFlags,
            sessionCache: state.sessionCache,
            sessionId: sid,
            workingCapsule: state.workingCapsule,
            lspPool: state.lspPool,
            getGraph: fileRead ? undefined : (r) => getHotGraphForState(state, r),
            probeDrift: (r, o) => probeDriftCached(state, r, o),
            withRepoLock: (r, fn) => runSerializedForRepo(state, r, fn),
            coldBuild: (r) => runColdBuildInWorker(state, rt, r),
            scheduleRefresh: (r) => scheduleRefreshForState(state, r),
            hasInFlightRefresh: (r) => Boolean(r && state.repoRefreshChains.has(resolve(r))),
            onFileEdited: (r) => {
                bumpRepoEditGen(state, r);
                invalidateDriftCache(state, r);
                scheduleRefreshForState(state, r);
            },
            onGraphRefreshed: (r) => {
                invalidateDriftCache(state, r);
                rt.invalidateGraphCaches(contextDirFor(resolve(r)));
            },
        }),
    );
    return {
        id: msg.id,
        ok: true,
        exitCode: 0,
        stdout: String(stdout ?? ""),
        stderr: "",
        version: state.version,
        codeStamp: state.codeStamp,
    };
}

function extractCliSessionId(argv, msgSessionId) {
    for (let i = 0; i < argv.length; i++) {
        const tok = argv[i];
        if (tok === "--") break;
        if (tok === "--session" && argv[i + 1]) return String(argv[i + 1]);
        if (tok.startsWith("--session=")) return tok.slice("--session=".length) || null;
        if (GLOBAL_VALUE_FLAGS.has(tok)) i++;
    }
    return msgSessionId ? String(msgSessionId) : null;
}

function extractCliDirOverride(argv) {
    for (let i = 0; i < argv.length; i++) {
        const tok = argv[i];
        if (tok === "--") break;
        if (tok === "--dir" && argv[i + 1]) return String(argv[i + 1]);
        if (tok.startsWith("--dir=")) return tok.slice("--dir=".length) || null;
        if (GLOBAL_VALUE_FLAGS.has(tok)) i++;
    }
    return null;
}

function isMutatingHealthCli(sub, argv) {
    if (sub !== "health") return false;
    const subIdx = argv.indexOf("health");
    const args = subIdx >= 0 ? argv.slice(subIdx + 1) : argv;
    let verb = null;
    let stateless = false;
    for (let i = 0; i < args.length; i++) {
        const tok = args[i];
        if (tok === "--") break;
        if (tok === "--apply" || tok === "--import" || tok.startsWith("--import=") || tok === "--save") return true;
        if (tok === "--stateless" || tok === "--no-save") stateless = true;
        if (!verb && !tok.startsWith("-")) verb = tok;
    }
    if (stateless || verb === "trend" || verb === "next") return false;
    return true;
}

function isMutatingBatchOp(opArgv) {
    if (!Array.isArray(opArgv) || opArgv.length === 0) return false;
    const op = opArgv[0];
    if (op === "health") return isMutatingHealthCli("health", opArgv);
    const dd = opArgv.indexOf("--");
    const opts = dd >= 0 ? opArgv.slice(0, dd) : opArgv;
    if (op === "refactor") return opts.includes("--apply");
    if (MUTATING_BATCH_OPS.has(op)) return !opts.includes("--dry-run");
    return false;
}

function isBatchValueFlagEquals(tok) {
    const eq = tok.indexOf("=");
    return eq > 0 && BATCH_VALUE_FLAGS.has(tok.slice(0, eq));
}

export function isMutatingBatchCli(rt, sub, argv, stdinText = "") {
    if (sub !== "_batch" && sub !== "batch") return false;
    const subIdx = argv.indexOf(sub);
    const rest = subIdx >= 0 ? argv.slice(subIdx + 1) : [];
    const payloadArgs = [];
    let afterDashDash = false;
    for (let i = 0; i < rest.length; i++) {
        const tok = rest[i];
        if (!afterDashDash && tok === "--") {
            afterDashDash = true;
            continue;
        }
        if (!afterDashDash) {
            if (BATCH_VALUE_FLAGS.has(tok)) {
                i++;
                continue;
            }
            if (BATCH_BOOL_FLAGS.has(tok) || isBatchValueFlagEquals(tok)) continue;
        }
        payloadArgs.push(tok);
    }
    try {
        const decodeOpts = typeof stdinText === "string" && stdinText ? { stdinText } : undefined;
        if (isDagBatchPayload(payloadArgs, decodeOpts)) {
            const steps = parseDagSteps(payloadArgs, decodeOpts);
            return steps.some((step) => isMutatingBatchOp(step.argv));
        }
        const ops = rt.decodeBatchPayload(payloadArgs, decodeOpts);
        return ops.some((opArgv) => isMutatingBatchOp(opArgv));
    } catch (err) {
        debugDaemonError("batch decode", err);
        return true;
    }
}

function snapshotSessionForCli(cached) {
    if (!cached || typeof cached !== "object") return null;
    const seen = {};
    if (cached.seenSpans && typeof cached.seenSpans === "object") {
        for (const [k, ivs] of Object.entries(cached.seenSpans)) {
            if (Array.isArray(ivs)) seen[k] = ivs.map((p) => (Array.isArray(p) ? [...p] : p));
        }
    }
    const readSnapshots =
        cached.readSnapshots && typeof cached.readSnapshots === "object" ? { ...cached.readSnapshots } : undefined;
    return {
        ...cached,
        seenSpans: seen,
        ...(readSnapshots ? { readSnapshots } : {}),
        seenMtimes: { ...cached.seenMtimes },
        seenVersions: { ...cached.seenVersions },
        fileSliceCounts: { ...cached.fileSliceCounts },
        lastFileReadEnd: { ...cached.lastFileReadEnd },
    };
}

function mergeSeenSpansFromSnapshot(rt, state, sid, postState, baseVersions = null) {
    if (!sid || !postState || typeof postState !== "object") return;
    const live = state.sessionCache.get(sid) ?? rt.readAgySession(sid);
    if (!live.seenSpans || typeof live.seenSpans !== "object") live.seenSpans = {};
    let mergedAny = false;
    if (postState.seenSpans && typeof postState.seenSpans === "object") {
        for (const [k, ivs] of Object.entries(postState.seenSpans)) {
            if (!Array.isArray(ivs)) continue;
            // Never union line ranges from two revisions of the same file or roll back a newer live revision.
            const version = postState.seenVersions?.[k];
            const mtime = postState.seenMtimes?.[k];
            const liveVersion = live.seenVersions?.[k];
            const liveMtime = live.seenMtimes?.[k];
            if (version && (version !== liveVersion || mtime !== liveMtime)) {
                const hasLive = liveVersion !== undefined || liveMtime !== undefined;
                const snapMtime = Number(mtime);
                const curMtime = Number(liveMtime);
                const baseVer = baseVersions?.[k];
                if (hasLive && Number.isFinite(curMtime) && (!Number.isFinite(snapMtime) || snapMtime < curMtime)) {
                    continue;
                }
                if (
                    hasLive &&
                    liveVersion !== undefined &&
                    baseVer !== undefined &&
                    liveVersion !== baseVer &&
                    version === baseVer
                ) {
                    continue;
                }
                if (
                    hasLive &&
                    liveVersion !== undefined &&
                    Number.isFinite(snapMtime) &&
                    Number.isFinite(curMtime) &&
                    snapMtime === curMtime &&
                    version !== liveVersion &&
                    (baseVer === undefined || version === baseVer)
                ) {
                    continue;
                }
                delete live.seenSpans[k];
                delete live.fileSliceCounts?.[k];
                delete live.lastFileReadEnd?.[k];
                (live.seenVersions ??= {})[k] = version;
                (live.seenMtimes ??= {})[k] = mtime;
                mergedAny = true;
            } else if (!version && liveVersion !== undefined) {
                continue;
            }
            for (const pair of ivs) {
                if (!Array.isArray(pair) || pair.length < 2) continue;
                const s = Number(pair[0]),
                    e = Number(pair[1]);
                if (
                    Number.isFinite(s) &&
                    Number.isFinite(e) &&
                    s >= 1 &&
                    e >= s &&
                    rt.mergeSpan(live.seenSpans, k, s, e)
                )
                    mergedAny = true;
            }
        }
    }
    if (typeof postState.readTurn === "number" && postState.readTurn > (Number(live.readTurn) || 0)) {
        live.readTurn = postState.readTurn;
        mergedAny = true;
    }
    if (postState.readSnapshots && typeof postState.readSnapshots === "object") {
        if (!live.readSnapshots || typeof live.readSnapshots !== "object") live.readSnapshots = {};
        for (const [k, entry] of Object.entries(postState.readSnapshots)) {
            if (!entry || typeof entry !== "object") continue;
            const prev = live.readSnapshots[k];
            if (!prev || (Number(entry.turn) || 0) >= (Number(prev.turn) || 0)) {
                if (prev !== entry) {
                    live.readSnapshots[k] = entry;
                    mergedAny = true;
                }
            }
        }
    }
    state.sessionCache.set(sid, live);
    if (mergedAny) {
        if (state.closing || state.draining) {
            rt.writeAgySession(sid, live);
        } else {
            setImmediate(() => {
                try {
                    rt.writeAgySession(sid, state.sessionCache.get(sid) ?? live);
                } catch (err) {
                    debugDaemonError("deferred session write", err);
                }
            });
        }
    }
}

export async function awaitPendingRepoBuildForCli(state, rt, targetRoot, isReadOnlyCli, opts = {}) {
    if (!targetRoot) return { awaited: false, timedOut: false };
    const absRoot = resolve(targetRoot);
    const debouncedTimer = state.pendingRefreshTimers?.get(absRoot);
    if (debouncedTimer) {
        clearTimeout(debouncedTimer);
        state.pendingRefreshTimers.delete(absRoot);
        void launchRepoRefreshJob(state, absRoot);
    }
    const pending = state.repoRefreshChains?.get(absRoot);
    if (!pending) return { awaited: false, timedOut: false };
    const ctxDir = contextDirFor(absRoot);
    const hasGraph = Boolean(rt?.sqliteHasGraph?.(ctxDir) || (rt?.wiringPath && existsSync(rt.wiringPath(ctxDir))));
    const safePending = pending.catch((err) => debugDaemonError("pending repo refresh", err));
    if (!hasGraph) {
        await safePending;
        return { awaited: true, timedOut: false };
    }
    const boundMs = Number.isFinite(Number(opts.boundMs))
        ? Math.max(1, Number(opts.boundMs))
        : isReadOnlyCli
          ? READ_ONLY_REFRESH_AWAIT_MS
          : MUTATING_REFRESH_AWAIT_MS;
    let timedOut = false,
        timer = null;
    await Promise.race([
        safePending,
        new Promise((r) => {
            timer = setTimeout(() => {
                timedOut = true;
                r();
            }, boundMs);
        }),
    ]);
    if (timer) clearTimeout(timer);
    return { awaited: true, timedOut };
}

export function maybeRecordDaemonCliFriction(rt, targetRoot, argv, res, durationMs) {
    if (process.env.PLEXER_TELEMETRY === "0" || !targetRoot || !rt?.recordFrictionEvent || !rt?.sqliteStoreExists)
        return false;
    const exitCode = Number(res?.exitCode ?? 0);
    const stdout = typeof res?.stdout === "string" ? res.stdout : "";
    const stderr = typeof res?.stderr === "string" ? res.stderr : "";
    const hasSpill = EXEC_SPILL_RE.test(stdout) || EXEC_SPILL_RE.test(stderr);
    const isSlow = Number.isFinite(durationMs) && durationMs > 1000;
    const isErr = exitCode !== 0;
    if (!isErr && !isSlow && !hasSpill) return false;
    const kind = isErr ? "cli_error" : hasSpill ? "exec_spill" : "slow_cli";
    const command = Array.isArray(argv) ? argv.join(" ").slice(0, 240) : "";
    const detail = isErr
        ? `exit=${exitCode}${stderr ? ` ${stderr.trim().slice(0, 200)}` : ""}`
        : hasSpill
          ? "exec output spilled to temp log"
          : `duration_ms=${Math.round(durationMs)}`;
    const ctxDir = contextDirFor(resolve(targetRoot));
    setImmediate(() => {
        try {
            if (rt.sqliteStoreExists(ctxDir)) rt.recordFrictionEvent(ctxDir, { kind, command, durationMs, detail });
        } catch {
            /* telemetry must never disrupt daemon */
        }
    });
    return true;
}

async function handleCliMessage(state, msg) {
    const startedAt = performance.now();
    const [rt] = await Promise.all([
        loadRuntimeMods(),
        state.runCliCached ?? import("../cli/cli-main.js").then((m) => (state.runCliCached = m.runCli)),
    ]);
    const argv = Array.isArray(msg.argv) ? msg.argv.map(String) : [];
    const baseCwd = msg.cwd && existsSync(msg.cwd) ? resolve(msg.cwd) : null;
    const cliDir = extractCliDirOverride(argv);
    const resolvedDirBase = cliDir ? resolve(baseCwd || process.cwd(), cliDir) : baseCwd;
    const targetRoot = resolveCachedRepoRoot(state, rt, resolvedDirBase);
    const sid = extractCliSessionId(argv, msg.sessionId);
    let sub = null;
    for (let i = 0; i < argv.length; i++) {
        const tok = argv[i];
        if (tok === "--") {
            sub = argv[i + 1] ?? null;
            break;
        }
        if (GLOBAL_VALUE_FLAGS.has(tok)) {
            i++;
            continue;
        }
        if (tok.startsWith("-")) continue;
        sub = tok;
        break;
    }
    sub ??= argv[0];
    const isMutatingBatch = isMutatingBatchCli(rt, sub, argv, msg.stdinText);
    const isMutatingHealth = isMutatingHealthCli(sub, argv);
    const isReadOnlyCli = READ_ONLY_CLI_SUBS.has(sub) && !isMutatingBatch && !isMutatingHealth;
    const refreshWait = await awaitPendingRepoBuildForCli(state, rt, targetRoot, isReadOnlyCli);
    if (targetRoot && !state.warmedRepos.has(resolve(targetRoot))) getHotGraphForState(state, targetRoot);
    const probe = (r, o) => probeDriftCached(state, r, o);
    const daemonExtras = {
        lspPool: state.lspPool,
        workingCapsule: state.workingCapsule,
        coldBuild: (r) => runColdBuildInWorker(state, rt, r),
        ...(isReadOnlyCli && refreshWait.timedOut ? { refreshLockWaitMs: 0 } : {}),
    };
    let res;
    if (isReadOnlyCli) {
        const snap = sid ? snapshotSessionForCli(state.sessionCache.get(sid)) : null;
        const baseVersions = snap?.seenVersions ? { ...snap.seenVersions } : {};
        const reqSessionCache = sid ? new Map(snap ? [[sid, snap]] : []) : null;
        if (reqSessionCache) reqSessionCache._deferDiskWrite = true;
        res = await runCliInProcess(
            argv,
            msg.cwd,
            state.runCliCached,
            msg.sessionId || null,
            reqSessionCache,
            probe,
            msg.stdinText,
            daemonExtras,
        );
        if (sid && SPAN_WRITING_CLI_SUBS.has(sub)) {
            await runSerializedForSession(state, sid, () => {
                try {
                    mergeSeenSpansFromSnapshot(
                        rt,
                        state,
                        sid,
                        reqSessionCache?.get(sid) ?? rt.readAgySession(sid),
                        baseVersions,
                    );
                } catch (err) {
                    debugDaemonError("session span merge", err);
                }
            });
        }
    } else {
        const execMut = () =>
            runSerializedForSession(state, sid, () =>
                runCliInProcess(
                    argv,
                    msg.cwd,
                    state.runCliCached,
                    msg.sessionId || null,
                    state.sessionCache,
                    probe,
                    msg.stdinText,
                    daemonExtras,
                ),
            );
        res = targetRoot ? await runSerializedForRepo(state, targetRoot, execMut) : await execMut();
        if (
            targetRoot &&
            (isMutatingBatch ||
                isMutatingHealth ||
                sub === "patch" ||
                sub === "rename" ||
                sub === "move" ||
                sub === "refactor" ||
                sub === "build")
        ) {
            bumpRepoEditGen(state, targetRoot);
            invalidateDriftCache(state, targetRoot);
        }
        if (sid && SPAN_WRITING_CLI_SUBS.has(sub)) state.sessionCache.set(sid, rt.readAgySession(sid));
    }
    maybeRecordDaemonCliFriction(rt, targetRoot, argv, res, performance.now() - startedAt);
    return { id: msg.id, ...res, version: state.version, codeStamp: state.codeStamp };
}

function beginDaemonDrain(state) {
    if (!state.draining) unlinkOwnedSocket(state);
    state.draining = true;
    if (state.server?.listening) state.server.close();
}

function readGitHeadSig(absRepo) {
    const gitDir = resolveGitDirPath(absRepo);
    if (!gitDir) return "";
    const rawHead = tryReadFileSync(join(gitDir, "HEAD"), "utf8")?.trim() ?? "";
    if (!rawHead || !rawHead.startsWith("ref:")) return rawHead;
    const refPath = rawHead.slice(4).trim();
    const directRef = tryReadFileSync(join(gitDir, refPath), "utf8")?.trim();
    if (directRef) return `${rawHead}:${directRef}`;
    const commonRel = tryReadFileSync(join(gitDir, "commondir"), "utf8")?.trim();
    const commonRef = commonRel ? tryReadFileSync(join(resolve(gitDir, commonRel), refPath), "utf8")?.trim() : null;
    return commonRef ? `${rawHead}:${commonRef}` : rawHead;
}

function computeRepoExecStamp(state, absRepo, rt = runtimeMods) {
    // A command can be the first request for a repo. Arm watches before it starts.
    if (!state.workspaceWatcher?.getRepoEntry(absRepo)) getHotGraphForState(state, absRepo);
    const watch = state.workspaceWatcher?.getRepoEntry(absRepo);
    if (watch?.state !== "active" || process.env.PLEXER_NO_WATCH === "1") return null;
    watch.execId ??= crypto.randomUUID();
    const outDir = contextDirFor(absRepo);
    const dbPath = join(outDir, ".cache", "index.sqlite");
    const stSig = (p) => {
        const s = tryStatSync(p);
        return s ? `${s.mtimeMs}:${s.size}` : "0";
    };
    const drift =
        (state.driftCache.get(`${absRepo}::${outDir}`) ?? state.driftCache.get(`${absRepo}::`))?.drift ?? null;
    const sumDrift = (d) => (d.changed?.length ?? 0) + (d.added?.length ?? 0) + (d.removed?.length ?? 0);
    const isDirty = drift ? (rt?.isClean ? !rt.isClean(drift) : sumDrift(drift) > 0) : false;
    const dCount = drift ? (rt?.driftCount ? rt.driftCount(drift) : sumDrift(drift)) : 0;
    return `${watch.execId}|${readGitHeadSig(absRepo)}|${stSig(dbPath)}|${stSig(`${dbPath}-wal`)}|${isDirty ? "1" : "0"}:${dCount}|g${getRepoEditGen(state, absRepo)}`;
}

const DAEMON_MSG_HANDLERS = {
    ping: (state, _msg, meta) => ({ ...meta, ok: true, sessions: state.sessionCache.size }),
    shutdown: (state, _msg, meta) => {
        beginDaemonDrain(state);
        return { ...meta, ok: true };
    },
    exec_cache_get: async (state, msg, meta) => {
        const absRepo = msg.repoRoot ? resolve(msg.repoRoot) : "",
            cmd = String(msg.cmd || "").trim();
        if (!absRepo || !cmd || !state.execCache) return { ...meta, ok: true, hit: null };
        const rt = await loadRuntimeMods();
        const key = `${absRepo}\0${cmd}`,
            entry = state.execCache.get(key);
        const stamp = computeRepoExecStamp(state, absRepo, rt);
        if (!entry) return { ...meta, ok: true, hit: null, stamp };
        const ttlMs = Math.max(5000, Math.min(300_000, Number(msg.ttlMs) || 60_000));
        if (!stamp || stamp !== entry.stamp || Date.now() - entry.at > ttlMs) {
            state.execCache.delete(key);
            return { ...meta, ok: true, hit: null, stamp };
        }
        return { ...meta, ok: true, hit: entry.value };
    },
    exec_cache_set: async (state, msg, meta) => {
        const absRepo = msg.repoRoot ? resolve(msg.repoRoot) : "",
            cmd = String(msg.cmd || "").trim();
        if (!absRepo || !cmd || !msg.value || !state.execCache) return { ...meta, ok: true };
        const stamp = computeRepoExecStamp(state, absRepo, await loadRuntimeMods());
        if (!stamp || (msg.expectedStamp !== undefined && msg.expectedStamp !== stamp)) return { ...meta, ok: true };
        if (state.execCache.size >= 128) state.execCache.delete(state.execCache.keys().next().value);
        state.execCache.set(`${absRepo}\0${cmd}`, { stamp, at: Date.now(), value: msg.value });
        return { ...meta, ok: true };
    },
    invalidate: async (state, msg, meta) => {
        const rt = await loadRuntimeMods();
        const inv = (abs) => {
            bumpRepoEditGen(state, abs);
            invalidateDriftCache(state, abs);
            rt.invalidateGraphCaches(contextDirFor(abs));
        };
        if (msg.repoRoot) inv(resolve(msg.repoRoot));
        else {
            state.driftCache.clear();
            state.repoRootCache.clear();
            state.repoEditGen?.clear();
            state.execCache?.clear();
            clearReadCache();
            state.workspaceWatcher?.markAllDirty();
            rt.invalidateGraphCaches();
        }
        if (Array.isArray(msg.children)) {
            for (const c of msg.children) if (c) inv(msg.repoRoot ? resolve(msg.repoRoot, c) : resolve(c));
        }
        return { ...meta, ok: true };
    },
    hook: (state, msg) => handleHookMessage(state, msg),
    cli: (state, msg) => handleCliMessage(state, msg),
};

function readRootFastStamp(pkgRoot) {
    return ["package.json", "bin", "src", "grammars", "hooks.json"]
        .map((rel) => {
            const st = tryStatSync(join(pkgRoot, rel));
            return st ? `${Math.round(st.mtimeMs)}:${st.size}` : "0";
        })
        .join("|");
}

function refreshDaemonCodeStampIfDue(state, force = false) {
    if (state.fixedCodeStamp || state.draining) return false;
    const now = Date.now();
    if (!state.codeStamp) {
        state.codeStamp = computeCodeStamp(state.pkgRoot);
        state.rootFastStamp = readRootFastStamp(state.pkgRoot);
        state.lastCodeStampCheckMs = now;
        return false;
    }
    if (
        !force &&
        now - state.lastCodeStampCheckMs <
            (state.isDevInstall ? DEV_CODE_STAMP_THROTTLE_MS : PROD_CODE_STAMP_THROTTLE_MS)
    )
        return false;
    state.lastCodeStampCheckMs = now;
    if (!force && !state.isDevInstall) {
        const fastSig = readRootFastStamp(state.pkgRoot);
        if (fastSig === state.rootFastStamp) return false;
        state.rootFastStamp = fastSig;
    }
    const freshStamp = computeCodeStamp(state.pkgRoot);
    if (freshStamp === state.codeStamp) return false;
    state.codeStamp = freshStamp;
    beginDaemonDrain(state);
    return true;
}

async function processDaemonMessage(state, msg) {
    if (!msg || typeof msg !== "object") {
        return { id: null, ok: false, exitCode: 1, stdout: "", stderr: "invalid request" };
    }
    if (!verifyDaemonToken(state.authToken, msg.token)) {
        return {
            id: msg.id ?? null,
            ok: false,
            exitCode: 1,
            stdout: "",
            stderr: "unauthorized: invalid daemon token",
            unauthorized: true,
        };
    }
    if (refreshDaemonCodeStampIfDue(state)) {
        return { id: msg.id, version: state.version, codeStamp: state.codeStamp, ok: false, restartRequired: true };
    }
    const meta = { id: msg.id, version: state.version, codeStamp: state.codeStamp };
    if (state.draining) {
        return { ...meta, ok: false, restartRequired: true };
    }
    if (msg.version && msg.version !== state.version) {
        if (compareSemver(msg.version, state.version) > 0) {
            beginDaemonDrain(state);
            return { ...meta, ok: false, restartRequired: true };
        }
        return { ...meta, ok: false, restartRequired: false, reason: "version_mismatch" };
    }
    if (msg.codeStamp && msg.codeStamp !== state.codeStamp) {
        if (refreshDaemonCodeStampIfDue(state, true)) {
            return { id: msg.id, version: state.version, codeStamp: state.codeStamp, ok: false, restartRequired: true };
        }
        return { ...meta, ok: false, restartRequired: false, reason: "version_mismatch" };
    }
    const handler = Object.hasOwn(DAEMON_MSG_HANDLERS, msg.type) ? DAEMON_MSG_HANDLERS[msg.type] : null;
    return handler
        ? handler(state, msg, meta)
        : { ...meta, ok: false, exitCode: 1, stdout: "", stderr: `unknown request type: ${msg.type}` };
}

function sendConnLine(conn, payload, close) {
    if (conn.destroyed) return;
    const line = `${JSON.stringify(payload)}\n`;
    if (close) conn.end(line);
    else conn.write(line);
}

function enqueueDaemonRequest(state, conn, msg, onDone = null) {
    resetDaemonIdleTimer(state);
    state.inFlight += 1;
    const closeAfter = Boolean(msg?.close);
    Promise.resolve()
        .then(() => processDaemonMessage(state, msg))
        .then((res) => sendConnLine(conn, res, closeAfter))
        .catch((err) =>
            sendConnLine(
                conn,
                { id: msg?.id ?? null, ok: false, exitCode: 1, stdout: "", stderr: errMsg(err) },
                closeAfter,
            ),
        )
        .finally(() => {
            onDone?.();
            state.inFlight -= 1;
            if (state.draining && state.inFlight === 0) {
                if (!conn.destroyed) conn.end();
                void closeDaemonServer(state);
            } else {
                resetDaemonIdleTimer(state);
            }
        });
}

function handleDaemonRawLine(state, conn, rawLine, onStart = null, onDone = null) {
    let msg;
    try {
        msg = JSON.parse(rawLine);
    } catch (err) {
        if (!(err instanceof SyntaxError)) throw err;
        if (state.draining || state.closing) {
            if (!conn.destroyed) conn.end();
        } else sendConnLine(conn, { id: null, ok: false, stderr: "invalid json" }, conn.readableEnded);
        return;
    }
    if (state.draining || state.closing) {
        sendConnLine(
            conn,
            {
                id: msg?.id ?? null,
                ok: false,
                restartRequired: true,
                version: state.version,
                codeStamp: state.codeStamp,
            },
            true,
        );
        return;
    }
    onStart?.();
    enqueueDaemonRequest(state, conn, msg, onDone);
}

function attachDaemonConnection(state, conn) {
    state.activeConns.add(conn);
    conn.on("error", () => {});
    conn.on("close", () => state.activeConns.delete(conn));
    const decoder = new StringDecoder("utf8");
    let buf = "",
        bufBytes = 0,
        tooBig = false,
        connPending = 0,
        paused = false;
    const onReqDone = () => {
        connPending = Math.max(0, connPending - 1);
        if (paused && connPending < MAX_CONN_PENDING && !tooBig && !conn.destroyed && !state.closing) {
            paused = false;
            conn.resume();
        }
        if (connPending === 0 && conn.readableEnded && !conn.destroyed) conn.end();
    };
    const rejectOversized = () => {
        tooBig = true;
        buf = "";
        bufBytes = 0;
        sendConnLine(conn, { id: null, ok: false, stderr: "request exceeds 2MB line limit" }, true);
    };
    conn.on("end", () => {
        if (connPending === 0 && !conn.destroyed) conn.end();
    });
    conn.on("data", (chunk) => {
        if (tooBig || state.closing) return;
        const rawChunk = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8");
        let start = 0;
        while (start < rawChunk.length) {
            const nl = rawChunk.indexOf(0x0a, start);
            if (nl === -1) {
                const rem = rawChunk.length - start;
                bufBytes += rem;
                if (bufBytes > MAX_LINE_BYTES) {
                    rejectOversized();
                    return;
                }
                buf += decoder.write(rawChunk.subarray(start));
                return;
            }
            const segLen = nl - start;
            if (bufBytes + segLen > MAX_LINE_BYTES) {
                rejectOversized();
                return;
            }
            const line = buf + decoder.write(rawChunk.subarray(start, nl));
            buf = "";
            bufBytes = 0;
            start = nl + 1;
            const trimmed = line.trim();
            if (trimmed) {
                handleDaemonRawLine(
                    state,
                    conn,
                    trimmed,
                    () => {
                        connPending += 1;
                        if (!paused && connPending >= MAX_CONN_PENDING && !conn.destroyed) {
                            paused = true;
                            conn.pause();
                        }
                    },
                    onReqDone,
                );
            }
        }
    });
}

async function listenDaemonSocket(server, socketPath, onRuntimeError) {
    const attempt = () =>
        new Promise((ok, fail) => {
            server.once("error", fail);
            server.listen(socketPath, () => {
                server.off("error", fail);
                if (isUnixSocketPath(socketPath)) {
                    try {
                        chmodSync(socketPath, 0o600);
                    } catch (err) {
                        const st = tryLstatSync(socketPath);
                        if (st?.isSocket?.()) tryUnlinkSync(socketPath);
                        server.close(() => fail(err));
                        return;
                    }
                }
                if (onRuntimeError) server.on("error", onRuntimeError);
                const st = isUnixSocketPath(socketPath) ? tryLstatSync(socketPath) : null;
                ok(st ? { dev: st.dev, ino: st.ino } : null);
            });
        });
    try {
        return await attempt();
    } catch (err) {
        if (err?.code === "EADDRINUSE" && !(await cleanStaleSocketOrDetectLive(socketPath))) return attempt();
        throw err;
    }
}

function createDaemonLockHandle(lockPath) {
    const fd = openSync(lockPath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
    try {
        writeSync(fd, `${process.pid}\n`);
    } catch (err) {
        if (!err || typeof err !== "object" || !("code" in err)) throw err;
    } finally {
        tryCloseSync(fd);
    }
    const st = tryStatSync(lockPath);
    const dev = st?.dev ?? null,
        ino = st?.ino ?? null;
    return {
        acquired: true,
        alreadyRunning: false,
        release: () => {
            if (dev !== null && ino !== null) {
                const cur = tryStatSync(lockPath);
                if (!cur || cur.dev !== dev || cur.ino !== ino) return;
            }
            tryUnlinkSync(lockPath);
        },
    };
}

function tryEvictStaleDaemonLock(lockPath) {
    const st = tryStatSync(lockPath);
    if (!st) return false;
    const rawPid = Number.parseInt(tryReadFileSync(lockPath, "utf8")?.trim() ?? "", 10);
    let pidAlive = false;
    if (Number.isInteger(rawPid) && rawPid > 0) {
        try {
            process.kill(rawPid, 0);
            pidAlive = true;
        } catch (err) {
            pidAlive = err?.code === "EPERM";
        }
    }
    const stale = Date.now() - st.mtimeMs > 5000 || (Number.isInteger(rawPid) && rawPid > 0 && !pidAlive);
    if (!stale) return false;
    const cur = tryStatSync(lockPath);
    return Boolean(cur && cur.dev === st.dev && cur.ino === st.ino && tryUnlinkSync(lockPath));
}

async function acquireDaemonBindLock(socketPath, timeoutMs = 2000) {
    if (!isUnixSocketPath(socketPath)) return { acquired: true, alreadyRunning: false, release: () => {} };
    const lockPath = `${socketPath}.lock`,
        deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        try {
            return createDaemonLockHandle(lockPath);
        } catch (err) {
            if (err?.code !== "EEXIST") throw err;
            if (tryEvictStaleDaemonLock(lockPath)) continue;
            if (await isSocketAlive(socketPath, 40))
                return { acquired: false, alreadyRunning: true, release: () => {} };
            await new Promise((r) => setTimeout(r, 20));
        }
    }
    return { acquired: false, alreadyRunning: await isSocketAlive(socketPath, 40), release: () => {} };
}

export async function startDaemon(opts = {}) {
    keepLastTrees();
    const socketPath = opts.socketPath || resolveDaemonSocketPath();
    const pkgRoot = opts.pkgRoot || PKG_ROOT;
    const version = opts.version || readCurrentVersion(import.meta.url);
    const persistent = Boolean(
        opts.persistent || process.argv.includes("--persistent") || process.env.ANTIGRAVITY_SIDECAR_WEB_PORT,
    );
    const idleTimeoutMs = persistent
        ? 0
        : Number(opts.idleTimeoutMs ?? process.env.PLEXER_DAEMON_IDLE_MS) || DEFAULT_IDLE_TIMEOUT_MS;

    ensureSocketParentDir(socketPath);
    if (await isSocketAlive(socketPath)) return { socketPath, alreadyRunning: true, close: async () => {} };
    const bindLock = await acquireDaemonBindLock(socketPath);
    if (!bindLock.acquired) {
        if (bindLock.alreadyRunning || (await isSocketAlive(socketPath)))
            return { socketPath, alreadyRunning: true, close: async () => {} };
        throw new Error(`timed out waiting for daemon lock: ${socketPath}.lock`);
    }
    try {
        if (await cleanStaleSocketOrDetectLive(socketPath))
            return { socketPath, alreadyRunning: true, close: async () => {} };
        const authToken = opts.authToken || randomBytes(32).toString("hex");
        const tokenPath = daemonTokenPath(socketPath);
        const state = {
            socketPath,
            tokenPath,
            authToken,
            tokenIdentity: null,
            pkgRoot,
            version,
            idleTimeoutMs,
            isDevInstall: existsSync(join(pkgRoot, ".git")),
            codeStamp: opts.codeStamp || "",
            rootFastStamp: "",
            fixedCodeStamp: Boolean(opts.codeStamp),
            lastCodeStampCheckMs: opts.codeStamp ? Date.now() : 0,
            sessionCache: createSessionLru(),
            sessionChains: new Map(),
            driftCache: new Map(),
            repoEditGen: new Map(),
            execCache: new Map(),
            repoRootCache: new Map(),
            warmedRepos: new Set(),
            pendingRefreshTimers: new Map(),
            repoRefreshChains: new Map(),
            repoRefreshStats: new Map(),
            activeConns: new Set(),
            inProcessRefresh: Boolean(opts.inProcessRefresh),
            refreshWorker: null,
            runCliCached: null,
            hookDispatchCached: null,
            idleTimer: null,
            workspaceWatcher: null,
            workingCapsule: createWorkingCapsuleStore(),
            lspPool: createLspPool({ maxServers: 2, idleMs: 5 * 60_000 }),
            closing: false,
            draining: false,
            closePromise: null,
            inFlight: 0,
            server: null,
            socketIdentity: null,
        };
        state.refreshWorker = createBackgroundRefreshRunner(state);
        state.workspaceWatcher = createWorkspaceWatcher({
            onInvalidate: (absRoot) => {
                invalidateExecResults(state, absRoot);
                invalidateDriftCache(state, absRoot);
            },
            onDebouncedDirty: (absRoot) => scheduleRefreshForState(state, absRoot),
        });
        state.tokenIdentity = writeDaemonTokenAtomic(tokenPath, authToken);
        state.server = createServer({ allowHalfOpen: true }, (conn) => attachDaemonConnection(state, conn));
        try {
            state.socketIdentity = await listenDaemonSocket(state.server, socketPath, (err) => {
                debugDaemonError("server", err);
            });
        } catch (err) {
            unlinkOwnedToken(state);
            state.workspaceWatcher.closeAllWatchers();
            throw err;
        }
        activeWorkspaceWatchers.add(state.workspaceWatcher);
        syncGlobalCleanRepoChecker();
        resetDaemonIdleTimer(state);
        if (!state.codeStamp) {
            state.codeStamp = computeCodeStamp(pkgRoot);
            state.rootFastStamp = readRootFastStamp(pkgRoot);
            state.lastCodeStampCheckMs = Date.now();
        }
        return {
            socketPath,
            version,
            codeStamp: state.codeStamp,
            alreadyRunning: false,
            close: () => closeDaemonServer(state),
            getWatcherStats: () => state.workspaceWatcher?.getStats() ?? null,
        };
    } finally {
        bindLock.release();
    }
}
