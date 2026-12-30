/**
 * Hot-RAM local daemon (`plexerd`) keeping repo graphs and session state cached
 * across multi-host hook steps and CLI queries over a user-scoped Unix socket.
 */
import { fork, spawn } from "node:child_process";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, constants, existsSync, openSync, renameSync, writeSync } from "node:fs";
import { createConnection, createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, extname, join, resolve } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import { MUTATING_BATCH_OPS } from "../cli/batch.js";
import { isMutatingHealth } from "../cli/daemon-rules.js";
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
import {
    clearReadCache,
    invalidateRepoFileCache,
    readSourceFileCached,
    registerCleanRepoChecker,
} from "../util/read-cache.js";
import { isProvablyReadOnlyCommand, registerWatchEpochProvider } from "../hooks/engine/post-tool/changed-files.js";
import { coalesceEditSnapshots } from "../hooks/engine/post-tool/edit-blast.js";
import {
    computeCodeStamp,
    daemonTokenPath,
    ensureSocketParentDir,
    resolveDaemonSocketPath,
} from "../util/socket-path.js";
import { createLspPool } from "../lsp/pool.js";
import { computeShimHash } from "../util/shim.js";
import { isNativeClient, serveNativeClient } from "./native-client.js";
import { createWorkingCapsuleStore } from "./working-capsule.js";
import { createWorkspaceWatcher } from "./workspace-cache.js";

export const READ_ONLY_REFRESH_AWAIT_MS = 120;
const MUTATING_REFRESH_AWAIT_MS = 1500;

const DEFAULT_IDLE_TIMEOUT_MS = 15 * 60 * 1000;
const IDLE_MAINTENANCE_DELAY_MS = 45_000;
const IDLE_MAINTENANCE_MIN_INTERVAL_MS = 5 * 60 * 1000;
const PREFETCH_SLICE_BUDGET_MS = 50;
const PREFETCH_IDLE_DELAY_MS = 10;
const PREFETCH_MAX_TARGETS = 5;
const PREFETCH_MAX_SLICES = 2;
const PREFETCH_DEDUP_MAX = 256;
const PREFETCH_DEDUP_TTL_MS = 60_000;
const PREFETCH_FOLD_MAX_ENTRIES = 64;
const PREFETCH_FOLD_MAX_BYTES = 2 * 1024 * 1024;
const DEFAULT_SHADOW_CHECK_TIMEOUT_MS = 1500;
const SESSION_CACHE_MAX_ENTRIES = 64;
const SESSION_CACHE_TTL_MS = 30 * 60 * 1000;
const SESSION_FLUSH_IDLE_MS = 150;
const ROOT_CACHE_MAX_ENTRIES = 64;
const ROOT_CACHE_TTL_MS = 5000;
const DEV_CODE_STAMP_THROTTLE_MS = 15_000;
const DRIFT_STAMP_TTL_MS = 3000;
const MAX_LINE_BYTES = 16 * 1024 * 1024;
const MAX_CONN_PENDING = 16;
const PKG_ROOT = resolve(fileURLToPath(new URL("../../", import.meta.url)));
const REFRESH_WORKER_PATH = fileURLToPath(new URL("./refresh-worker.js", import.meta.url));
const EDIT_WORKER_PATH = fileURLToPath(new URL("./edit-worker.js", import.meta.url));
const REFRESH_WORKER_IDLE_MS = 30_000;
const EDIT_WORKER_IDLE_MS = 30_000;
const EDIT_WORKER_JOB_TIMEOUT_MS = 15_000;
const REFRESH_WORKER_JOB_TIMEOUT_MS = 60_000;
const REFRESH_WORKER_COLD_BUILD_TIMEOUT_MS = 600_000;
const REFRESH_DEBOUNCE_BASE_MS = 40;
const REFRESH_DEBOUNCE_BURST_MS = 250;
const EDIT_BURST_WINDOW_MS = 1500;
const AGY_EDIT_TOOL_RE = /^(?:edit_file|write_file|replace_file_content|multi_replace_file_content|write_to_file)$/i;
const VALID_SHIM_HASH_RE = /^[0-9a-f]{64}$/i;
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
const FILE_CHANGING_CLI_SUBS = new Set(["patch", "rename", "move", "refactor", "build"]);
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
let prefetchMods = null;
let prefetchModsPromise = null;
const activeWorkspaceWatchers = new Set();

function syncGlobalCleanRepoChecker() {
    if (activeWorkspaceWatchers.size === 0) {
        registerCleanRepoChecker(null);
        registerWatchEpochProvider(null);
        return;
    }
    registerCleanRepoChecker((absPath) => {
        for (const watcher of activeWorkspaceWatchers) {
            if (watcher.isFileInCleanWatchedRepo(absPath)) return true;
        }
        return false;
    });
    registerWatchEpochProvider(
        process.platform === "linux"
            ? (absRoot) => {
                  if (process.env.PLEXER_NO_WATCH === "1") return null;
                  for (const watcher of activeWorkspaceWatchers) {
                      const entry = watcher.getRepoEntry(absRoot);
                      if (entry?.state === "active") {
                          return { epoch: entry.watchEpoch, clean: entry.isStillClean() };
                      }
                  }
                  return null;
              }
            : null,
    );
}

function loadRuntimeMods() {
    if (runtimeMods) return Promise.resolve(runtimeMods);
    return (runtimeModsPromise ??= Promise.all([
        import("../util/session.js"),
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
    ]).then(([agySess, agySpans, cliBatch, graphStore, nodeFile, fp, refresh, root, agyCtx, sqliteStore, grammars]) => {
        sqliteStore.setSqliteReadOnlyCacheSize?.(sqliteStore.DAEMON_READ_CACHE_SIZE_KB);
        return (runtimeMods = {
            readAgySession: agySess.readAgySession,
            writeAgySession: agySess.writeAgySession,
            mergeSpan: agySpans.mergeSpan,
            decodeBatchPayload: cliBatch.decodeBatchPayload,
            loadGraphCached: graphStore.loadGraphCached,
            getWarmGraphIfCached: graphStore.getWarmGraphIfCached,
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
            checkpointSqliteStore: sqliteStore.checkpointSqliteStore,
            checkpointAllSqliteStores: sqliteStore.checkpointAllSqliteStores,
            checkpointSqlitePath: sqliteStore.checkpointSqlitePath,
            closeSqliteStores: sqliteStore.closeSqliteStores,
            pruneOrphanedWorktrees: sqliteStore.pruneOrphanedWorktrees,
            warmGrammars: grammars.warmGrammars,
            areGrammarsLoaded: grammars.areGrammarsLoaded,
        });
    }));
}

function loadPrefetchMods() {
    if (prefetchMods) return Promise.resolve(prefetchMods);
    return (prefetchModsPromise ??= Promise.all([
        import("../ask/rank.js"),
        import("../ask/fold.js"),
        import("../context/test-links.js"),
        import("../graph/extract-any.js"),
        import("../blast/project.js"),
        import("../util/id.js"),
    ]).then(
        ([rankMod, foldMod, testLinksMod, extractMod, projectMod, idMod]) =>
            (prefetchMods = {
                warmSearchIndexCache: rankMod.warmSearchIndexCache,
                buildFoldedFileView: foldMod.buildFoldedFileView,
                linkTestsForGraph: testLinksMod.linkTestsForGraph,
                extractAnyFile: extractMod.extractAnyFile,
                Project: projectMod.Project,
                contentHash: idMod.contentHash,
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

async function runCliInProcess(runCli, argv, cwd, io) {
    let stdout = "",
        stderr = "",
        exitCode = 0;
    const dec = (chunk, enc) =>
        Buffer.isBuffer(chunk) ? chunk.toString(typeof enc === "string" ? enc : "utf8") : String(chunk ?? "");
    try {
        await runCli(["node", "plexer", ...argv], {
            isCaptured: true,
            inDaemon: true,
            cwd: cwd && existsSync(cwd) ? cwd : process.cwd(),
            ...io,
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

function hasInFlightEditWork(state) {
    return Boolean(
        state.deferredSessionTasks?.size > 0 || state.pendingEditBatches?.size > 0 || state.editWorker?.hasInFlight?.(),
    );
}

function flushDeferredRefreshesIfIdle(state) {
    if (state.closing || state.draining || hasInFlightEditWork(state) || !state.deferredRefreshRepos?.size) return;
    const repos = [...state.deferredRefreshRepos];
    state.deferredRefreshRepos.clear();
    for (const absRoot of repos) scheduleRefreshForState(state, absRoot);
}

function flushDirtySession(state, sid = null) {
    if (!state.dirtySessionFlushes?.size) return;
    const targets = sid ? (state.dirtySessionFlushes.has(sid) ? [sid] : []) : [...state.dirtySessionFlushes.keys()];
    for (const key of targets) {
        const timer = state.dirtySessionFlushes.get(key);
        if (timer) clearTimeout(timer);
        state.dirtySessionFlushes.delete(key);
        const live = state.sessionCache?.get(key);
        if (live && runtimeMods?.writeAgySession) {
            try {
                runtimeMods.writeAgySession(key, live);
            } catch (err) {
                debugDaemonError("dirty session flush", err);
            }
        }
    }
}

function scheduleDirtySessionFlush(state, sid) {
    if (!sid || !state.dirtySessionFlushes) return;
    if (state.closing || state.draining) {
        flushDirtySession(state, sid);
        return;
    }
    const prev = state.dirtySessionFlushes.get(sid);
    if (prev) clearTimeout(prev);
    const timer = unrefTimer(
        setTimeout(() => {
            flushDirtySession(state, sid);
        }, SESSION_FLUSH_IDLE_MS),
    );
    state.dirtySessionFlushes.set(sid, timer);
}

function enqueueDeferredSessionTask(state, sid, taskFn) {
    if (state.closing) return null;
    const key = sid ? String(sid) : "__default__";
    const prev = state.deferredSessionTasks.get(key) || Promise.resolve();
    resetDaemonIdleTimer(state);
    state.inFlight += 1;
    const next = prev.then(
        () =>
            new Promise((done) => {
                setImmediate(async () => {
                    try {
                        if (!state.closing) await taskFn();
                    } catch (err) {
                        debugDaemonError("deferred session task", err);
                    } finally {
                        state.inFlight -= 1;
                        closeIfDrained(state);
                        resetDaemonIdleTimer(state);
                        done();
                    }
                });
            }),
    );
    const tracked = next.finally(() => {
        if (state.deferredSessionTasks.get(key) === tracked) state.deferredSessionTasks.delete(key);
        flushDeferredRefreshesIfIdle(state);
    });
    state.deferredSessionTasks.set(key, tracked);
    return tracked;
}

function enqueueDeferredEditBatch(state, sid, { snapshots, run }) {
    if (state.closing || !Array.isArray(snapshots) || !snapshots.length) return null;
    const key = sid ? String(sid) : "__default__";
    const existing = state.pendingEditBatches.get(key);
    if (existing) {
        existing.snapshots.push(...snapshots);
        existing.run = run;
        return null;
    }
    const batch = { snapshots: [...snapshots], run };
    state.pendingEditBatches.set(key, batch);
    return enqueueDeferredSessionTask(state, sid, async () => {
        if (state.pendingEditBatches.get(key) === batch) state.pendingEditBatches.delete(key);
        await batch.run(batch.snapshots);
    });
}

async function drainDeferredSessionTasks(state, sid) {
    const key = sid ? String(sid) : "__default__";
    while (state.deferredSessionTasks?.has(key)) {
        await state.deferredSessionTasks.get(key);
    }
    if (sid) flushDirtySession(state, sid);
}

function snapshotFileKeys(snapshots) {
    const keys = new Set();
    for (const s of snapshots ?? []) {
        if (s?.repoRoot && s?.rel) keys.add(`${resolve(s.repoRoot)}\0${s.rel}`);
    }
    return keys;
}

/** Runs post-edit analysis off the daemon event loop in a warm worker thread with queued same-file coalescing. */
class BackgroundEditRunner {
    #state;
    #worker = null;
    #idleTimer = null;
    #nextId = 1;
    #workerUnavailable = false;
    #active = null; // { id, snapshots, resolve, timer }
    #pending = []; // [{ payload, resolve }]

    constructor(state) {
        this.#state = state;
    }

    hasInFlight() {
        return Boolean(this.#active || this.#pending.length > 0);
    }

    async run(payload) {
        if (this.#state.inProcessRefresh || this.#workerUnavailable || process.env.PLEXER_NO_WORKERS === "1") {
            return null;
        }
        try {
            this.#ensureWorker();
        } catch (err) {
            this.#workerUnavailable = true;
            debugDaemonError("edit worker fallback", err);
            return null;
        }
        return new Promise((resolveJob) => {
            const coalescedPayload = this.#coalesceIntoPending(payload);
            this.#pending.push({ payload: coalescedPayload, resolve: resolveJob });
            this.#dispatchNext();
        });
    }

    close() {
        this.#stopWorker();
    }

    #coalesceIntoPending(payload) {
        const sid = payload?.callOpts?.sessionId ?? null;
        const incomingKeys = snapshotFileKeys(payload?.snapshots);
        if (!incomingKeys.size || !this.#pending.length) {
            return { ...payload, snapshots: coalesceEditSnapshots(payload?.snapshots ?? []) };
        }
        let combinedSnaps = [];
        let matched = false;
        const kept = [];
        for (const item of this.#pending) {
            const itemSid = item.payload?.callOpts?.sessionId ?? null;
            const sameSession = sid === itemSid;
            const overlaps =
                sameSession && [...snapshotFileKeys(item.payload?.snapshots)].some((k) => incomingKeys.has(k));
            if (overlaps) {
                matched = true;
                combinedSnaps.push(...(item.payload.snapshots ?? []));
                item.resolve({ ok: true, coalesced: true, results: [], stateDelta: null });
            } else {
                kept.push(item);
            }
        }
        if (!matched) return { ...payload, snapshots: coalesceEditSnapshots(payload?.snapshots ?? []) };
        this.#pending = kept;
        combinedSnaps.push(...(payload.snapshots ?? []));
        return { ...payload, snapshots: coalesceEditSnapshots(combinedSnaps) };
    }

    #dispatchNext() {
        if (this.#active || !this.#pending.length || !this.#worker) return;
        const next = this.#pending.shift();
        const id = this.#nextId++;
        const snapshots = coalesceEditSnapshots(next.payload?.snapshots ?? []);
        const job = { id, snapshots, resolve: next.resolve, timer: null };
        job.timer = unrefTimer(
            setTimeout(() => {
                if (this.#active?.id !== id) return;
                this.#active = null;
                job.resolve({ ok: false, snapshots: job.snapshots });
                this.#stopWorker();
            }, EDIT_WORKER_JOB_TIMEOUT_MS),
        );
        this.#active = job;
        try {
            this.#worker.postMessage({ id, ...next.payload, snapshots });
        } catch (err) {
            debugDaemonError("edit worker postMessage", err);
            clearTimeout(job.timer);
            this.#active = null;
            job.resolve({ ok: false, snapshots: job.snapshots });
            this.#stopWorker();
        }
    }

    #ensureWorker() {
        if (this.#worker) {
            clearTimeout(this.#idleTimer);
            return;
        }
        const worker = new Worker(EDIT_WORKER_PATH);
        worker.unref();
        worker.on("message", (msg) => this.#finishJob(msg));
        const onDrop = (err) => {
            if (err) debugDaemonError("edit worker error", err);
            if (this.#worker !== worker) return;
            this.#worker = null;
            clearTimeout(this.#idleTimer);
            this.#failAllJobs();
        };
        worker.once("exit", () => onDrop(null));
        worker.once("error", onDrop);
        this.#worker = worker;
    }

    #finishJob({ id, ok, results, stateDelta }) {
        const job = this.#active;
        if (!job || job.id !== id) return;
        this.#active = null;
        clearTimeout(job.timer);
        job.resolve(
            ok ? { ok: true, results, stateDelta, snapshots: job.snapshots } : { ok: false, snapshots: job.snapshots },
        );
        if (this.#pending.length > 0) {
            this.#dispatchNext();
            return;
        }
        flushDeferredRefreshesIfIdle(this.#state);
        clearTimeout(this.#idleTimer);
        this.#idleTimer = unrefTimer(setTimeout(() => this.#retireWorker(), EDIT_WORKER_IDLE_MS));
    }

    #failAllJobs() {
        if (this.#active) {
            clearTimeout(this.#active.timer);
            this.#active.resolve({ ok: false, snapshots: this.#active.snapshots });
            this.#active = null;
        }
        for (const item of this.#pending) item.resolve({ ok: false, snapshots: item.payload?.snapshots ?? [] });
        this.#pending = [];
        flushDeferredRefreshesIfIdle(this.#state);
    }

    #stopWorker() {
        clearTimeout(this.#idleTimer);
        const worker = this.#worker;
        this.#worker = null;
        this.#failAllJobs();
        if (worker) void worker.terminate().catch(() => {});
    }

    #retireWorker() {
        const worker = this.#worker;
        this.#worker = null;
        if (!worker) return;
        const killTimer = unrefTimer(setTimeout(() => void worker.terminate().catch(() => {}), 200));
        worker.once("exit", () => clearTimeout(killTimer));
        try {
            worker.postMessage({ type: "shutdown" });
        } catch {
            clearTimeout(killTimer);
            void worker.terminate().catch(() => {});
        }
    }
}

export const createBackgroundEditRunner = (state) => new BackgroundEditRunner(state);

function maybeBuildPrivateSocketShim(state) {
    if (
        state.privateShimAttempted ||
        state.closing ||
        state.draining ||
        process.platform === "win32" ||
        process.env.PLEXER_NO_AUTO_SHIM === "1" ||
        !isUnixSocketPath(state.socketPath)
    )
        return;
    state.privateShimAttempted = true;
    const sockDir = resolve(dirname(state.socketPath));
    if (
        sockDir === "/tmp" ||
        sockDir === "/var/tmp" ||
        sockDir === "/private/tmp" ||
        sockDir === resolve(tmpdir()) ||
        (process.env.XDG_RUNTIME_DIR && sockDir === resolve(process.env.XDG_RUNTIME_DIR))
    )
        return;
    const st = tryLstatSync(sockDir);
    if (!st || st.isSymbolicLink() || !st.isDirectory()) return;
    if (typeof process.getuid === "function" && st.uid !== process.getuid()) return;
    const outPath = join(sockDir, "plexer-shim");
    if (existsSync(outPath)) return;
    const buildScript = join(state.pkgRoot, "scripts", "build-shim.js");
    if (!existsSync(buildScript)) return;
    try {
        const child = spawn(process.execPath, [buildScript, "--quiet", "--out", outPath], {
            stdio: "ignore",
            env: { ...process.env, PLEXER_NO_DAEMON: "1" },
        });
        state.privateShimChild = child;
        child.once("exit", () => {
            if (state.privateShimChild === child) state.privateShimChild = null;
        });
        child.unref();
    } catch (err) {
        debugDaemonError("private shim build", err);
    }
}

function unwrapPrefetchText(rawStdout) {
    const raw = String(rawStdout ?? "").trim();
    if (!raw) return "";
    if (!raw.startsWith("{")) return raw;
    try {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed?.injectSteps)) {
            return parsed.injectSteps
                .map((s) => s?.systemMessage?.systemMessage ?? "")
                .filter(Boolean)
                .join("\n");
        }
        return String(
            parsed?.hookSpecificOutput?.additionalContext ?? parsed?.additionalContext ?? parsed?.systemMessage ?? "",
        );
    } catch {
        return raw;
    }
}

const PREFETCH_PATH_TOKEN_RE = /([A-Za-z0-9_@.-]+(?:\/[A-Za-z0-9_@.-]+)*\.[A-Za-z0-9]+)(?::L?\d+(?:-L?\d+)?)?/g;

function extractPrefetchTargetsFromText(rawStdout, graph, maxTargets = PREFETCH_MAX_TARGETS) {
    const byPath = graph?._nodesByPath;
    if (!byPath?.size || !rawStdout) return [];
    const text = unwrapPrefetchText(rawStdout);
    if (!text) return [];
    const out = [];
    const seen = new Set();
    for (const m of text.matchAll(PREFETCH_PATH_TOKEN_RE)) {
        const cand = m[1].replace(/^\.\//, "");
        if (!cand || seen.has(cand) || !byPath.has(cand)) continue;
        seen.add(cand);
        out.push(cand);
        if (out.length >= maxTargets) break;
    }
    return out;
}

function collectOneHopImporters(graph, relFiles, limit = 8) {
    const inEdges = graph?._inEdges;
    const byId = graph?._byId;
    if (!inEdges || !byId) return [];
    const targetSet = new Set(relFiles);
    const out = [];
    const seen = new Set(targetSet);
    for (const rel of relFiles) {
        for (const edge of inEdges.get(rel) ?? []) {
            const srcPath = byId.get(edge.source)?.path;
            if (!srcPath || seen.has(srcPath)) continue;
            seen.add(srcPath);
            out.push(srcPath);
            if (out.length >= limit) return out;
        }
    }
    return out;
}

/**
 * Low-priority, strictly bounded speculative think-time prefetch queue.
 * Warms folded views, read-cache entries, coupled test links, hot search centrality,
 * and AST parses / blast facts in RAM during LLM think time without blocking requests or writing disk.
 */
class SpeculativePrefetchQueue {
    #state;
    #sliceBudgetMs;
    #idleDelayMs;
    #maxTargets;
    #generation = 0;
    #timer = null;
    #pendingJob = null;
    #dedup = new Map(); // `${absRoot}\0${rel}\0g${gen}` -> ts
    #foldCache = new Map(); // `${absRoot}\0${rel}\0g${gen}` -> { text, bytes, ts }
    #foldBytes = 0;
    #stats = {
        scheduled: 0,
        completedSlices: 0,
        cancelled: 0,
        deduped: 0,
        filesWarmed: 0,
        foldsWarmed: 0,
        testsLinked: 0,
        astWarmed: 0,
        lastSliceMs: 0,
    };

    constructor(
        state,
        {
            sliceBudgetMs = PREFETCH_SLICE_BUDGET_MS,
            idleDelayMs = PREFETCH_IDLE_DELAY_MS,
            maxTargets = PREFETCH_MAX_TARGETS,
        } = {},
    ) {
        this.#state = state;
        const rawBudget = Number(sliceBudgetMs);
        this.#sliceBudgetMs =
            Number.isFinite(rawBudget) && rawBudget > 0
                ? Math.min(rawBudget, PREFETCH_SLICE_BUDGET_MS)
                : PREFETCH_SLICE_BUDGET_MS;
        const rawDelay = Number(idleDelayMs);
        this.#idleDelayMs =
            Number.isFinite(rawDelay) && rawDelay >= 0 ? Math.min(rawDelay, 500) : PREFETCH_IDLE_DELAY_MS;
        this.#maxTargets = Math.max(1, Math.min(Number(maxTargets) || PREFETCH_MAX_TARGETS, 10));
    }

    cancel(countCancel = true) {
        const hadPending = Boolean(this.#timer || this.#pendingJob);
        this.#generation += 1;
        if (this.#timer) {
            clearTimeout(this.#timer);
            this.#timer = null;
        }
        this.#pendingJob = null;
        if (hadPending && countCancel) this.#stats.cancelled += 1;
    }

    invalidateRepo(absRoot) {
        if (!absRoot) return this.clear();
        const abs = resolve(absRoot);
        if (this.#pendingJob?.absRoot === abs) this.cancel(true);
        const prefix = `${abs}\0`;
        for (const k of [...this.#dedup.keys()]) if (k.startsWith(prefix)) this.#dedup.delete(k);
        for (const [k, entry] of [...this.#foldCache.entries()]) {
            if (!k.startsWith(prefix)) continue;
            this.#foldCache.delete(k);
            this.#foldBytes = Math.max(0, this.#foldBytes - entry.bytes);
        }
    }

    clear() {
        this.cancel(false);
        this.#dedup.clear();
        this.#foldCache.clear();
        this.#foldBytes = 0;
    }

    close() {
        this.clear();
    }

    scheduleFromOutput(repoRoot, rawStdout, trigger = "explore") {
        if (!repoRoot || !rawStdout || this.#state.closing || this.#state.draining) return false;
        if (process.env.PLEXER_NO_PREFETCH === "1") return false;
        const absRoot = resolve(repoRoot);
        const graph = runtimeMods?.getWarmGraphIfCached?.(contextDirFor(absRoot));
        if (!graph?.nodes?.length) return false;
        const targets = extractPrefetchTargetsFromText(rawStdout, graph, this.#maxTargets);
        if (!targets.length) return false;
        return this.schedule(absRoot, targets, trigger);
    }

    schedule(repoRoot, targetFiles, trigger = "manual") {
        if (!repoRoot || !Array.isArray(targetFiles) || !targetFiles.length) return false;
        if (this.#state.closing || this.#state.draining || process.env.PLEXER_NO_PREFETCH === "1") return false;
        const absRoot = resolve(repoRoot);
        const editGen = getRepoEditGen(this.#state, absRoot);
        const now = Date.now();
        const fresh = [];
        for (const raw of targetFiles) {
            const rel = String(raw || "").replace(/^\.\//, "");
            if (!rel || fresh.includes(rel)) continue;
            const dKey = `${absRoot}\0${rel}\0g${editGen}`;
            const seenAt = this.#dedup.get(dKey);
            if (seenAt !== undefined && now - seenAt < PREFETCH_DEDUP_TTL_MS) {
                this.#stats.deduped += 1;
                continue;
            }
            fresh.push(rel);
            if (fresh.length >= this.#maxTargets) break;
        }
        if (!fresh.length) return false;

        this.cancel(true);
        const gen = this.#generation;
        this.#stats.scheduled += 1;
        this.#pendingJob = {
            absRoot,
            editGen,
            targets: fresh,
            trigger,
            gen,
            cursor: 0,
            slicesRun: 0,
            testsDone: false,
            projectDone: false,
        };
        setImmediate(() => {
            if (this.#abortIfStale(gen)) return;
            this.#timer = unrefTimer(
                setTimeout(() => {
                    this.#timer = null;
                    void this.#runSlice(gen);
                }, this.#idleDelayMs),
            );
        });
        return true;
    }

    #isStale(gen) {
        return (
            gen !== this.#generation ||
            this.#state.closing ||
            this.#state.draining ||
            this.#state.inFlight > 0 ||
            !this.#pendingJob ||
            this.#pendingJob.gen !== gen
        );
    }

    #abortIfStale(gen) {
        if (!this.#isStale(gen)) return false;
        if (this.#pendingJob?.gen === gen) {
            this.#pendingJob = null;
            this.#stats.cancelled += 1;
        }
        return true;
    }

    #markDedup(absRoot, rel, editGen) {
        const key = `${absRoot}\0${rel}\0g${editGen}`;
        this.#dedup.delete(key);
        this.#dedup.set(key, Date.now());
        while (this.#dedup.size > PREFETCH_DEDUP_MAX) {
            this.#dedup.delete(this.#dedup.keys().next().value);
        }
    }

    #putFoldCache(absRoot, rel, editGen, text) {
        const bytes = Buffer.byteLength(text, "utf8");
        if (bytes > PREFETCH_FOLD_MAX_BYTES / 4) return;
        const key = `${absRoot}\0${rel}\0g${editGen}`;
        const prev = this.#foldCache.get(key);
        if (prev) {
            this.#foldCache.delete(key);
            this.#foldBytes = Math.max(0, this.#foldBytes - prev.bytes);
        }
        while (
            (this.#foldCache.size >= PREFETCH_FOLD_MAX_ENTRIES || this.#foldBytes + bytes > PREFETCH_FOLD_MAX_BYTES) &&
            this.#foldCache.size > 0
        ) {
            const oldestKey = this.#foldCache.keys().next().value;
            const oldest = this.#foldCache.get(oldestKey);
            this.#foldCache.delete(oldestKey);
            if (oldest) this.#foldBytes = Math.max(0, this.#foldBytes - oldest.bytes);
        }
        this.#foldCache.set(key, { text, bytes, ts: Date.now() });
        this.#foldBytes += bytes;
    }

    async #runSlice(gen) {
        if (this.#abortIfStale(gen)) return;
        const job = this.#pendingJob;
        let mods;
        try {
            mods = await loadPrefetchMods();
        } catch (err) {
            debugDaemonError("prefetch mod load", err);
            if (this.#pendingJob === job) this.#pendingJob = null;
            return;
        }
        if (this.#abortIfStale(gen)) return;

        const sliceStart = performance.now();
        const withinBudget = () => !this.#isStale(gen) && performance.now() - sliceStart < this.#sliceBudgetMs;
        const ctxDir = contextDirFor(job.absRoot);
        const graph = runtimeMods?.getWarmGraphIfCached?.(ctxDir);
        if (!graph?.nodes?.length) {
            this.#pendingJob = null;
            return;
        }

        try {
            let testLinks = null;
            if (!job.testsDone && withinBudget()) {
                mods.warmSearchIndexCache(ctxDir, graph);
                testLinks = mods.linkTestsForGraph(graph);
                job.testsDone = true;
                this.#stats.testsLinked += 1;
            }
            const loadedTexts = this.#warmTargetFiles(job, graph, testLinks, mods, withinBudget);
            if (!job.projectDone && withinBudget()) {
                this.#warmProjectAndAsts(job, graph, loadedTexts, mods, withinBudget);
                job.projectDone = true;
            }
        } catch (err) {
            debugDaemonError("prefetch slice", err);
        }

        this.#stats.lastSliceMs = Math.round((performance.now() - sliceStart) * 100) / 100;
        this.#stats.completedSlices += 1;
        job.slicesRun += 1;

        const hasMore = job.cursor < job.targets.length || !job.projectDone;
        if (hasMore && job.slicesRun < PREFETCH_MAX_SLICES && !this.#isStale(gen)) {
            this.#timer = unrefTimer(
                setTimeout(() => {
                    this.#timer = null;
                    void this.#runSlice(gen);
                }, 8),
            );
        } else if (this.#pendingJob === job) {
            this.#pendingJob = null;
        }
    }

    #warmTargetFiles(job, graph, testLinks, mods, withinBudget) {
        const loadedTexts = new Map();
        const warmedTestFiles = new Set();
        while (job.cursor < job.targets.length && withinBudget()) {
            const rel = job.targets[job.cursor++];
            const absPath = join(job.absRoot, rel);
            try {
                const text = readSourceFileCached(absPath);
                if (typeof text === "string") {
                    loadedTexts.set(rel, text);
                    this.#stats.filesWarmed += 1;
                }
            } catch {
                /* file missing or unreadable */
            }
            if (!withinBudget()) break;
            try {
                const folded = mods.buildFoldedFileView(job.absRoot, rel, { graph, maxBytes: 4096 });
                if (folded?.text && !folded.error) {
                    this.#putFoldCache(job.absRoot, rel, job.editGen, folded.text);
                    this.#stats.foldsWarmed += 1;
                }
            } catch {
                /* best-effort fold warm */
            }
            this.#markDedup(job.absRoot, rel, job.editGen);
            const topTest = testLinks?.testsForFile?.(rel)?.[0]?.testFile;
            if (topTest && !warmedTestFiles.has(topTest) && withinBudget()) {
                warmedTestFiles.add(topTest);
                try {
                    readSourceFileCached(join(job.absRoot, topTest));
                } catch {
                    /* ignore missing test file */
                }
            }
        }
        return loadedTexts;
    }

    #warmProjectAndAsts(job, graph, loadedTexts, mods, withinBudget) {
        if (!withinBudget()) return;
        try {
            const project = mods.Project.open(job.absRoot);
            if (project && withinBudget()) {
                const callers = collectOneHopImporters(graph, job.targets, 8);
                project.take([...job.targets, ...callers]);
            }
        } catch {
            /* best-effort project facts warm */
        }
        if (!withinBudget()) return;
        if (runtimeMods?.areGrammarsLoaded?.(job.targets)) {
            for (const [rel, text] of loadedTexts) {
                if (!withinBudget()) break;
                if (text.length < 2000 || text.length > 120_000) continue;
                try {
                    mods.extractAnyFile(rel, text, { hash: mods.contentHash(text) });
                    this.#stats.astWarmed += 1;
                } catch {
                    /* best-effort AST parse warm */
                }
            }
        } else if (runtimeMods?.warmGrammars) {
            void runtimeMods.warmGrammars(job.targets.slice(0, 3)).catch(() => {});
        }
    }

    getStats() {
        return {
            ...this.#stats,
            foldCacheEntries: this.#foldCache.size,
            foldCacheBytes: this.#foldBytes,
            dedupEntries: this.#dedup.size,
            active: Boolean(this.#pendingJob),
        };
    }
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
        state.workspaceWatcher?.syncRepoWatch(absRoot, graph);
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
    const normOut = outDir ? resolve(outDir) : "";
    const key = `${absRoot}::${normOut}`;
    const now = Date.now();
    // The last observation is useful for exec stamps. Only the watcher can
    // establish that no file changed between independent requests.
    const defaultOut = resolve(contextDirFor(absRoot));
    const isDefaultOut = !normOut || normOut === defaultOut;
    const graph = isDefaultOut && state.workspaceWatcher ? getHotGraphForState(state, absRoot) : null;
    const epochBefore = state.workspaceWatcher?.getWatchEpoch(absRoot) ?? 0;
    const drift = runtimeMods.probeDrift(absRoot, outDir);
    if (graph && drift && runtimeMods.isClean(drift)) {
        // getHotGraphForState already synchronized watches before the synchronous probe.
        state.workspaceWatcher.markRepoVerifiedClean(absRoot, epochBefore);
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
    state.prefetchQueue?.invalidateRepo(abs);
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

function recordRepoEditBurst(state, repoRoot, now = Date.now()) {
    if (!repoRoot || !state.repoEditBurst) return 0;
    const abs = resolve(repoRoot);
    const prev = state.repoEditBurst.get(abs);
    const count = prev && now - prev.lastMs <= EDIT_BURST_WINDOW_MS ? prev.count + 1 : 1;
    if (!prev && state.repoEditBurst.size >= 64) {
        state.repoEditBurst.delete(state.repoEditBurst.keys().next().value);
    }
    state.repoEditBurst.delete(abs);
    state.repoEditBurst.set(abs, { count, lastMs: now });
    return count;
}

export function computeRefreshDebounceMs(stats, now = Date.now(), { editBurstCount = 0 } = {}) {
    if (stats && Number.isFinite(stats.lastFinishMs) && now - stats.lastFinishMs < REFRESH_COOLDOWN_WINDOW_MS) {
        const burst = Math.max(1, Number(stats.burstCount) || 1);
        return Math.min(REFRESH_DEBOUNCE_MAX_MS, 400 * 2 ** Math.min(burst - 1, 4));
    }
    const activeBurst = Math.max(Number(editBurstCount) || 0, Number(stats?.editBurstCount) || 0);
    return activeBurst >= 2 ? REFRESH_DEBOUNCE_BURST_MS : REFRESH_DEBOUNCE_BASE_MS;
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

/** Runs graph refreshes one at a time in a child process. It starts on demand and ends when idle. */
class BackgroundRefreshRunner {
    #state;
    #workerPath;
    #jobTimeoutMs;
    #coldBuildTimeoutMs;
    #child = null;
    #idleTimer = null;
    #nextId = 1;
    #forkUnavailable = false;
    #jobs = new Map(); // id -> { resolve, timer, timeoutMs }, oldest first

    constructor(state, limits) {
        this.#state = state;
        this.#workerPath = limits.workerPath ?? REFRESH_WORKER_PATH;
        this.#jobTimeoutMs = limits.jobTimeoutMs ?? REFRESH_WORKER_JOB_TIMEOUT_MS;
        this.#coldBuildTimeoutMs = limits.coldBuildTimeoutMs ?? REFRESH_WORKER_COLD_BUILD_TIMEOUT_MS;
    }

    async run(absRoot, rt) {
        if (this.#state.inProcessRefresh || this.#forkUnavailable || process.env.PLEXER_NO_WORKERS === "1") {
            return rt.ensureFreshGraph(absRoot);
        }
        try {
            this.#ensureChild();
        } catch (err) {
            this.#forkUnavailable = true;
            debugDaemonError("refresh worker fork fallback", err);
            return rt.ensureFreshGraph(absRoot);
        }
        const id = this.#nextId++;
        const timeoutMs = this.#timeoutFor(absRoot, rt);
        return new Promise((resolveJob) => {
            const job = { resolve: resolveJob, timer: null, timeoutMs };
            this.#jobs.set(id, job);
            this.#armOldestJob();
            try {
                this.#child.send({ id, repoRoot: absRoot });
            } catch (err) {
                // Without free file handles, fork returns a child that has no IPC channel.
                debugDaemonError("refresh worker send", err);
                this.#jobs.delete(id);
                clearTimeout(job.timer);
                resolveJob({ refreshed: false, note: "graph refresh skipped: worker IPC send failed" });
                this.#stopChild("background worker stopped");
            }
        });
    }

    close() {
        this.#stopChild("daemon closing");
    }

    #timeoutFor(absRoot, rt) {
        const outDir = contextDirFor(absRoot);
        try {
            const isCold = !rt.sqliteHasGraph(outDir) || rt.hasIncompatibleExtractor(outDir);
            return isCold ? this.#coldBuildTimeoutMs : this.#jobTimeoutMs;
        } catch (err) {
            // A locked database must not cancel the refresh.
            debugDaemonError("index version check", err);
            return this.#jobTimeoutMs;
        }
    }

    #ensureChild() {
        if (this.#child?.connected) {
            clearTimeout(this.#idleTimer);
            return;
        }
        this.#stopChild("background worker stopped");
        const env = { ...process.env, PLEXER_NO_DAEMON: "1" };
        delete env.NODE_TEST_CONTEXT;
        const child = fork(this.#workerPath, [], {
            execArgv: ["--v8-pool-size=2"],
            stdio: ["ignore", "ignore", "ignore", "ipc"],
            env,
        });
        child.unref();
        child.on("message", (msg) => this.#finishJob(msg));
        const onDrop = () => {
            // A replaced worker already failed its own jobs. Its late exit must not fail the new worker's.
            if (this.#child !== child) return;
            this.#child = null;
            clearTimeout(this.#idleTimer);
            this.#failAllJobs("worker exited");
        };
        child.once("exit", onDrop);
        child.once("error", onDrop);
        this.#child = child;
    }

    // The worker runs one job at a time, so only the oldest job's clock may run.
    // Otherwise a small refresh queued behind a long build would time out and kill it.
    #armOldestJob() {
        const [id, job] = this.#jobs.entries().next().value ?? [];
        if (!job || job.timer) return;
        job.timer = unrefTimer(
            setTimeout(() => {
                this.#jobs.delete(id);
                job.resolve({ refreshed: false, note: "graph refresh skipped: background worker timed out" });
                this.#stopChild("background worker stopped");
            }, job.timeoutMs),
        );
    }

    #finishJob({ id, ok, refreshed, error }) {
        const job = this.#jobs.get(id);
        if (!job) return;
        this.#jobs.delete(id);
        clearTimeout(job.timer);
        job.resolve(ok ? refreshed : { refreshed: false, note: `graph refresh skipped: ${error || "worker error"}` });
        this.#armOldestJob();
        if (this.#jobs.size > 0) return;
        clearTimeout(this.#idleTimer);
        this.#idleTimer = unrefTimer(setTimeout(() => this.#retireChild(), REFRESH_WORKER_IDLE_MS));
    }

    #failAllJobs(reason) {
        for (const job of this.#jobs.values()) {
            clearTimeout(job.timer);
            job.resolve({ refreshed: false, note: `graph refresh skipped: ${reason}` });
        }
        this.#jobs.clear();
    }

    #stopChild(reason) {
        clearTimeout(this.#idleTimer);
        const child = this.#child;
        this.#child = null;
        this.#failAllJobs(reason);
        if (child?.connected) child.disconnect();
        child?.kill();
    }

    /** Lets the idle worker end on its own and kills it if it does not. */
    #retireChild() {
        const child = this.#child;
        this.#child = null;
        const killTimer = unrefTimer(setTimeout(() => child.kill(), 200));
        child.once("exit", () => clearTimeout(killTimer));
        child.send({ type: "shutdown" });
    }
}

/** `limits` overrides the worker script and its timeouts in tests. */
export const createBackgroundRefreshRunner = (state, limits = {}) => new BackgroundRefreshRunner(state, limits);

export function hasActiveDirtyRefresh(state, rt, repoRoot) {
    if (!repoRoot) return false;
    const abs = resolve(repoRoot);
    if (!state.repoRefreshChains.has(abs)) return false;
    const outDir = resolve(contextDirFor(abs));
    if (state.workspaceWatcher?.isRepoWatcherClean(abs, outDir)) return false;
    const cached = state.driftCache.get(`${abs}::${outDir}`) ?? state.driftCache.get(`${abs}::`);
    if (cached?.drift && Date.now() - cached.ts <= DRIFT_STAMP_TTL_MS && rt.isClean(cached.drift)) return false;
    return true;
}

function launchRepoRefreshJob(state, absRoot) {
    if (state.closing || state.draining || !absRoot) return null;
    if (state.workspaceWatcher?.isRepoWatcherClean(absRoot)) return null;
    return runSerializedForRepo(state, absRoot, async () => {
        if (state.closing || state.draining || state.workspaceWatcher?.isRepoWatcherClean(absRoot)) return;
        try {
            const rt = await loadRuntimeMods();
            const outDir = contextDirFor(absRoot);
            const epochBefore = state.workspaceWatcher?.getWatchEpoch(absRoot) ?? 0;
            const refreshed = state.refreshWorker
                ? await state.refreshWorker.run(absRoot, rt)
                : await rt.ensureFreshGraph(absRoot);
            if (state.closing || state.draining) return;
            invalidateDriftCache(state, absRoot);
            if (refreshed?.refreshed) {
                rt.invalidateGraphCaches(outDir);
                rt.checkpointSqlitePath?.(outDir, "TRUNCATE");
            }
            const graph = getHotGraphForState(state, absRoot);
            const refreshFailed = Boolean(
                refreshed?.note && /skipped|already in flight|still copying/i.test(refreshed.note),
            );
            if (!refreshFailed && graph && state.workspaceWatcher) {
                state.workspaceWatcher.markRepoVerifiedClean(absRoot, epochBefore);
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
    if (prev) {
        clearTimeout(prev);
        state.pendingRefreshTimers.delete(absRoot);
    }
    if (hasInFlightEditWork(state)) {
        state.deferredRefreshRepos?.add(absRoot);
        return;
    }
    const now = Date.now();
    const burstEntry = state.repoEditBurst?.get(absRoot);
    const editBurstCount = burstEntry && now - burstEntry.lastMs <= EDIT_BURST_WINDOW_MS ? burstEntry.count : 0;
    const delayMs = computeRefreshDebounceMs(state.repoRefreshStats?.get(absRoot), now, { editBurstCount });
    const timer = unrefTimer(
        setTimeout(() => {
            state.pendingRefreshTimers.delete(absRoot);
            if (hasInFlightEditWork(state)) {
                state.deferredRefreshRepos?.add(absRoot);
                return;
            }
            void launchRepoRefreshJob(state, absRoot);
        }, delayMs),
    );
    state.pendingRefreshTimers.set(absRoot, timer);
}

async function closeDaemonServer(state) {
    return (state.closePromise ??= (async () => {
        state.closing = true;
        flushDirtySession(state);
        if (state.idleTimer) {
            clearTimeout(state.idleTimer);
            state.idleTimer = null;
        }
        if (state.maintenanceTimer) {
            clearTimeout(state.maintenanceTimer);
            state.maintenanceTimer = null;
        }
        for (const t of state.pendingRefreshTimers.values()) clearTimeout(t);
        state.pendingRefreshTimers.clear();
        state.deferredRefreshRepos?.clear();
        state.pendingEditBatches?.clear();
        state.editWorker?.close();
        if (state.privateShimChild) {
            try {
                state.privateShimChild.kill();
            } catch {
                /* ignore */
            }
            state.privateShimChild = null;
        }
        if (state.workspaceWatcher) {
            state.workspaceWatcher.closeAllWatchers();
            activeWorkspaceWatchers.delete(state.workspaceWatcher);
            syncGlobalCleanRepoChecker();
        }
        state.refreshWorker?.close();
        state.prefetchQueue?.close();
        state.workingCapsule?.clear();
        try {
            await state.lspPool?.shutdownAll();
        } catch {
            /* ignore shutdown errors */
        }
        try {
            runtimeMods?.checkpointAllSqliteStores?.("TRUNCATE");
            for (const absRoot of state.warmedRepos) {
                runtimeMods?.checkpointSqlitePath?.(contextDirFor(absRoot), "TRUNCATE");
            }
            runtimeMods?.closeSqliteStores?.();
        } catch (err) {
            debugDaemonError("close sqlite checkpoint", err);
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

function runDaemonIdleMaintenance(state) {
    if (state.closing || state.draining || state.inFlight > 0 || !runtimeMods) return;
    const now = Date.now();
    if (now - (state.lastMaintenanceMs || 0) < IDLE_MAINTENANCE_MIN_INTERVAL_MS) return;
    state.lastMaintenanceMs = now;
    try {
        runtimeMods.checkpointAllSqliteStores?.("TRUNCATE");
        for (const absRoot of state.warmedRepos) {
            if (state.closing || state.draining || state.inFlight > 0) break;
            runtimeMods.pruneOrphanedWorktrees?.(absRoot, { compactLive: true, pruneWiring: true });
        }
    } catch (err) {
        debugDaemonError("idle maintenance", err);
    }
}

function resetDaemonIdleTimer(state) {
    if (state.maintenanceTimer) {
        clearTimeout(state.maintenanceTimer);
        state.maintenanceTimer = null;
    }
    if (!state.closing && !state.draining && state.inFlight === 0 && runtimeMods) {
        state.maintenanceTimer = unrefTimer(
            setTimeout(() => {
                state.maintenanceTimer = null;
                runDaemonIdleMaintenance(state);
            }, IDLE_MAINTENANCE_DELAY_MS),
        );
    }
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

function maybeScheduleTurn0Prefetch(state, rt, { promptEvent, outText, hookCwd, sid }) {
    if (!promptEvent || outText.length <= 4 || state.closing || state.draining) return;
    const turn0Root =
        (hookCwd && existsSync(hookCwd) ? resolveCachedRepoRoot(state, rt, resolve(hookCwd)) : null) ??
        state.sessionCache.get(sid)?.workspaceIndexedDirs?.[0] ??
        null;
    if (turn0Root) state.prefetchQueue?.scheduleFromOutput(turn0Root, outText, "turn0");
}

function maybeScheduleExplorePrefetch(state, { sub, res, targetRoot }) {
    if (sub === "explore" && res.ok && targetRoot && res.stdout && !state.closing && !state.draining) {
        state.prefetchQueue?.scheduleFromOutput(targetRoot, res.stdout, "explore");
    }
}

async function handleHookMessage(state, msg) {
    state.prefetchQueue?.cancel(true);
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
    const agyDeferredEdit = msg.event === "agy-post-tool" && AGY_EDIT_TOOL_RE.test(toolName ?? "");
    const shouldDrainDeferred =
        msg.event === "agy-pre-invocation" ||
        msg.event === "agy-stop" ||
        msg.event === "agy-post-cascade-response" ||
        msg.event === "agy-pre-compress" ||
        msg.event === "agy-post-edit" ||
        (msg.event === "agy-post-tool" && !agyDeferredEdit && !fileRead);
    const shellPostTool =
        process.platform === "linux" &&
        /^(?:agy-post-tool|post-tool-use|post-tool|codex-post-tool|gemini-after-tool)$/.test(msg.event) &&
        /^(?:run_command|Bash|run_shell_command|shell|exec|exec_command|shell_command|execute_command|local_shell)$/i.test(
            toolName ?? "",
        ) &&
        !isProvablyReadOnlyCommand(msg.input);
    const agyShellPreTool =
        msg.event === "agy-pre-tool" &&
        /^(?:run_command|Bash|run_shell_command|shell|exec|exec_command|shell_command|execute_command|local_shell)$/i.test(
            toolName ?? "",
        );
    // Let prompt handlers decide whether the task needs a graph or a drift probe.
    const promptEvent =
        /^(?:prompt|user-prompt-submit|agy-pre-invocation|gemini-before-agent|cursor-before-submit)$/.test(msg.event);
    const skipEagerGraph = fileRead || promptEvent || msg.event === "agy-pre-tool" || agyDeferredEdit;
    if (!skipEagerGraph && hookCwd && existsSync(hookCwd)) {
        const hookRoot = resolveCachedRepoRoot(state, rt, resolve(hookCwd));
        if (hookRoot && !state.warmedRepos.has(resolve(hookRoot))) getHotGraphForState(state, hookRoot);
    }
    // Drain libuv's poll phase before checking watchEpoch so pending kernel inotify events land first.
    if (shellPostTool && activeWorkspaceWatchers.size > 0) {
        await new Promise((r) => setImmediate(r));
    }
    const stdout = await runSerializedForSession(state, sid, async () => {
        if (shouldDrainDeferred) await drainDeferredSessionTasks(state, sid);
        else if (agyShellPreTool) flushDirtySession(state, sid);
        const resOut = await state.hookDispatchCached(msg.event, msg.input ?? {}, {
            captureStdout: true,
            pluginRoot: msg.envFlags?.pluginRoot,
            callerCwd: msg.envFlags?.callerCwd,
            envFlags: msg.envFlags,
            sessionCache: state.sessionCache,
            sessionId: sid,
            workingCapsule: state.workingCapsule,
            lspPool: state.lspPool,
            getGraph: fileRead ? undefined : (r) => getHotGraphForState(state, r),
            getWarmGraph: (r) => (r ? rt.getWarmGraphIfCached(contextDirFor(resolve(r))) : null),
            probeDrift: (r, o) => probeDriftCached(state, r, o),
            withRepoLock: (r, fn) => runSerializedForRepo(state, r, fn),
            coldBuild: (r) => runColdBuildInWorker(state, rt, r),
            scheduleRefresh: (r) => scheduleRefreshForState(state, r),
            hasInFlightRefresh: (r) => hasActiveDirtyRefresh(state, rt, r),
            deferSessionTask: agyDeferredEdit ? (taskFn) => enqueueDeferredSessionTask(state, sid, taskFn) : undefined,
            deferEditSnapshots: agyDeferredEdit ? (entry) => enqueueDeferredEditBatch(state, sid, entry) : undefined,
            scheduleSessionFlush: agyDeferredEdit ? (s) => scheduleDirtySessionFlush(state, s) : undefined,
            runEditInWorker:
                agyDeferredEdit && state.editWorker ? (payload) => state.editWorker.run(payload) : undefined,
            onFileMutated: (r) => {
                recordRepoEditBurst(state, r);
                bumpRepoEditGen(state, r);
                invalidateDriftCache(state, r);
            },
            onFileEdited: (r) => {
                recordRepoEditBurst(state, r);
                bumpRepoEditGen(state, r);
                invalidateDriftCache(state, r);
                scheduleRefreshForState(state, r);
            },
            onGraphRefreshed: (r) => {
                invalidateDriftCache(state, r);
                rt.invalidateGraphCaches(contextDirFor(resolve(r)));
            },
        });
        if (msg.event === "agy-stop" || msg.event === "stop") flushDirtySession(state, sid);
        return resOut;
    });
    const outText = String(stdout ?? "");
    maybeScheduleTurn0Prefetch(state, rt, { promptEvent, outText, hookCwd, sid });
    return {
        id: msg.id,
        ok: true,
        exitCode: 0,
        stdout: outText,
        stderr: "",
        version: state.version,
        codeStamp: state.codeStamp,
    };
}

/** Undefined if the flag is not there. */
function globalFlagValue(argv, flag) {
    for (let i = 0; i < argv.length; i++) {
        const tok = argv[i];
        if (tok === "--") return undefined;
        if (tok === flag && argv[i + 1]) return argv[i + 1];
        if (tok.startsWith(`${flag}=`)) return tok.slice(flag.length + 1);
        if (GLOBAL_VALUE_FLAGS.has(tok)) i++;
    }
    return undefined;
}

function findCliSubcommandIndex(argv) {
    for (let i = 0; i < argv.length; i++) {
        const tok = argv[i];
        if (tok === "--") return i + 1 < argv.length ? i + 1 : -1;
        if (GLOBAL_VALUE_FLAGS.has(tok)) i++;
        else if (!tok.startsWith("-")) return i;
    }
    return argv.length > 0 ? 0 : -1;
}

function findCliSubcommand(argv) {
    const idx = findCliSubcommandIndex(argv);
    return idx >= 0 ? argv[idx] : argv[0];
}

function isMutatingBatchOp(opArgv) {
    if (!Array.isArray(opArgv) || opArgv.length === 0) return false;
    const op = opArgv[0];
    if (op === "health") return isMutatingHealth(opArgv);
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
    } else if (state.deferredRefreshRepos?.has(absRoot) && !hasInFlightEditWork(state)) {
        state.deferredRefreshRepos.delete(absRoot);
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

/** Read-only commands run side by side, so each gets a copy of the session. What it saw is merged back. */
async function runReadOnlyCli(state, rt, sid, sub, run) {
    if (!sid) return run(null);
    const snap = snapshotSessionForCli(state.sessionCache.get(sid));
    const baseVersions = { ...snap?.seenVersions };
    const sessionCache = new Map(snap ? [[sid, snap]] : []);
    sessionCache._deferDiskWrite = true;
    const res = await run(sessionCache);
    if (SPAN_WRITING_CLI_SUBS.has(sub)) {
        await runSerializedForSession(state, sid, () => {
            try {
                const after = sessionCache.get(sid) ?? rt.readAgySession(sid);
                mergeSeenSpansFromSnapshot(rt, state, sid, after, baseVersions);
            } catch (err) {
                debugDaemonError("session span merge", err);
            }
        });
    }
    return res;
}

function resolveClientPipeCap(msg) {
    if (typeof msg?.antigravityPipeCap === "boolean") return msg.antigravityPipeCap;
    const env = msg?.env;
    if (env && typeof env === "object") {
        if (env.AGY_PIPE_CAP === "0" || env.ANTIGRAVITY_AGENT === "0") return false;
        if (env.ANTIGRAVITY_AGENT === "1" || env.AGY_PIPE_CAP === "1") return true;
    }
    return false;
}

function withClientCompactHashesArgv(argv, sub, msg) {
    if (msg?.env?.PLEXER_COMPACT_HASHES !== "1") return argv;
    if (sub !== "read" && sub !== "view" && sub !== "batch" && sub !== "_batch") return argv;
    const dd = argv.indexOf("--");
    const head = dd >= 0 ? argv.slice(0, dd) : argv;
    if (head.includes("--compact-hashes") || head.includes("--hashes")) return argv;
    const subIdx = findCliSubcommandIndex(head);
    if (subIdx < 0 || head[subIdx] !== sub) return argv;
    return [...argv.slice(0, subIdx + 1), "--compact-hashes", ...argv.slice(subIdx + 1)];
}

async function handleCliMessage(state, msg) {
    state.prefetchQueue?.cancel(true);
    const startedAt = performance.now();
    const [rt] = await Promise.all([
        loadRuntimeMods(),
        state.runCliCached ?? import("../cli/cli-main.js").then((m) => (state.runCliCached = m.runCli)),
    ]);
    const rawArgv = Array.isArray(msg.argv) ? msg.argv.map(String) : [];
    const baseCwd = msg.cwd && existsSync(msg.cwd) ? resolve(msg.cwd) : null;
    const cliDir = globalFlagValue(rawArgv, "--dir");
    const targetRoot = resolveCachedRepoRoot(state, rt, cliDir ? resolve(baseCwd || process.cwd(), cliDir) : baseCwd);
    const sid = (globalFlagValue(rawArgv, "--session") ?? String(msg.sessionId || "")) || null;
    const sub = findCliSubcommand(rawArgv);
    const argv = withClientCompactHashesArgv(rawArgv, sub, msg);
    const isMutating =
        isMutatingBatchCli(rt, sub, argv, msg.stdinText) || isMutatingHealth(argv.slice(argv.indexOf(sub)));
    const isReadOnlyCli = READ_ONLY_CLI_SUBS.has(sub) && !isMutating;
    const refreshWait = await awaitPendingRepoBuildForCli(state, rt, targetRoot, isReadOnlyCli);
    if (targetRoot && !state.warmedRepos.has(resolve(targetRoot))) getHotGraphForState(state, targetRoot);

    const antigravityPipeCap = resolveClientPipeCap(msg);
    const run = (sessionCache) =>
        runCliInProcess(state.runCliCached, argv, msg.cwd, {
            sessionId: msg.sessionId ? String(msg.sessionId) : null,
            sessionCache,
            antigravityPipeCap,
            probeDrift: (r, o) => probeDriftCached(state, r, o),
            lspPool: state.lspPool,
            workingCapsule: state.workingCapsule,
            coldBuild: (r) => runColdBuildInWorker(state, rt, r),
            ...(isReadOnlyCli && refreshWait.timedOut ? { refreshLockWaitMs: 0 } : {}),
            ...(typeof msg.stdinText === "string" ? { stdinText: msg.stdinText } : {}),
        });
    let res;
    if (isReadOnlyCli) {
        res = await runReadOnlyCli(state, rt, sid, sub, run);
    } else {
        const runInSession = () => runSerializedForSession(state, sid, () => run(state.sessionCache));
        res = await (targetRoot ? runSerializedForRepo(state, targetRoot, runInSession) : runInSession());
        if (targetRoot && (isMutating || FILE_CHANGING_CLI_SUBS.has(sub))) {
            bumpRepoEditGen(state, targetRoot);
            invalidateDriftCache(state, targetRoot);
        }
        if (sid && SPAN_WRITING_CLI_SUBS.has(sub)) state.sessionCache.set(sid, rt.readAgySession(sid));
    }
    maybeRecordDaemonCliFriction(rt, targetRoot, argv, res, performance.now() - startedAt);
    maybeScheduleExplorePrefetch(state, { sub, res, targetRoot });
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
    return [
        watch.execId,
        readGitHeadSig(absRepo),
        stSig(dbPath),
        stSig(`${dbPath}-wal`),
        `${isDirty ? "1" : "0"}:${dCount}`,
        `g${getRepoEditGen(state, absRepo)}`,
    ].join("|");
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
            state.lspPool?.invalidateShadowCache?.(abs);
            rt.invalidateGraphCaches(contextDirFor(abs));
        };
        if (msg.repoRoot) inv(resolve(msg.repoRoot));
        else {
            state.driftCache.clear();
            state.repoRootCache.clear();
            state.repoEditGen?.clear();
            state.execCache?.clear();
            state.prefetchQueue?.clear();
            state.lspPool?.invalidateShadowCache?.();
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

/** True when the program changed on disk. The process then finishes its work and ends, so that a new one starts. */
function programChanged(state, force = false) {
    if (state.fixedCodeStamp || state.draining) return false;
    const rootStamp = readRootFastStamp(state.pkgRoot);
    const due = force || (state.isDevInstall && Date.now() - state.lastCodeStampCheckMs >= DEV_CODE_STAMP_THROTTLE_MS);
    if (state.codeStamp && !due && rootStamp === state.rootFastStamp) return false;
    const before = state.codeStamp;
    state.codeStamp = computeCodeStamp(state.pkgRoot);
    state.rootFastStamp = rootStamp;
    state.lastCodeStampCheckMs = Date.now();
    if (!before || before === state.codeStamp) return false;
    beginDaemonDrain(state);
    return true;
}

/** Why a request is not answered, or null. */
function refusal(state, msg) {
    if (!verifyDaemonToken(state.authToken, msg.token)) {
        return {
            ok: false,
            exitCode: 1,
            stdout: "",
            stderr: "unauthorized: invalid daemon token",
            unauthorized: true,
        };
    }
    const outdated = () => ({ version: state.version, codeStamp: state.codeStamp, ok: false, restartRequired: true });
    if (programChanged(state) || state.draining) return outdated();
    const otherVersion = msg.version && msg.version !== state.version;
    if (otherVersion && compareSemver(msg.version, state.version) > 0) {
        beginDaemonDrain(state);
        return outdated();
    }
    if (!otherVersion && msg.codeStamp && msg.codeStamp !== state.codeStamp && programChanged(state, true))
        return outdated();
    return otherVersion || (msg.codeStamp && msg.codeStamp !== state.codeStamp)
        ? { ...outdated(), restartRequired: false, reason: "version_mismatch" }
        : null;
}

async function processDaemonMessage(state, msg) {
    if (!msg || typeof msg !== "object") {
        return { id: null, ok: false, exitCode: 1, stdout: "", stderr: "invalid request" };
    }
    const refused = refusal(state, msg);
    if (refused) return { id: msg.id ?? null, ...refused };
    const meta = { id: msg.id, version: state.version, codeStamp: state.codeStamp };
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

/** The process does not end while this runs. */
async function whileBusy(state, work) {
    resetDaemonIdleTimer(state);
    state.inFlight += 1;
    try {
        return await work();
    } finally {
        state.inFlight -= 1;
        closeIfDrained(state);
        resetDaemonIdleTimer(state);
    }
}

/** Leaves time to send the last answer. */
function closeIfDrained(state) {
    if (state.draining && state.inFlight === 0) setImmediate(() => void closeDaemonServer(state));
}

function enqueueDaemonRequest(state, conn, msg, onDone = null) {
    const closeAfter = Boolean(msg?.close);
    void whileBusy(state, async () => {
        const res = await processDaemonMessage(state, msg).catch((err) => ({
            id: msg?.id ?? null,
            ok: false,
            exitCode: 1,
            stdout: "",
            stderr: errMsg(err),
        }));
        sendConnLine(conn, res, closeAfter || state.draining);
    }).finally(() => onDone?.());
}

function answerNativeClient(state, conn, chunk) {
    let clientEnv = null;
    void serveNativeClient(conn, chunk, {
        version: state.version,
        accepts: (request) => {
            const { token, root, hash } = request;
            if (root !== state.pkgRoot || refusal(state, { token })) return false;
            const expected = (state.shimHash ??= computeShimHash(root));
            if (hash === expected) {
                clientEnv = request.env ?? null;
                return true;
            }
            if (typeof hash === "string" && VALID_SHIM_HASH_RE.test(hash)) maybeBuildPrivateSocketShim(state);
            return false;
        },
        answer: (msg) =>
            whileBusy(state, () =>
                DAEMON_MSG_HANDLERS[msg.type](
                    state,
                    msg.type === "cli" && clientEnv ? { ...msg, env: clientEnv } : msg,
                ),
            ),
    })
        .catch((err) => {
            debugDaemonError("native client", err);
            conn.destroy();
        })
        .finally(() => closeIfDrained(state));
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
        sendConnLine(conn, { id: null, ok: false, stderr: "request exceeds 16MB line limit" }, true);
    };
    conn.on("end", () => {
        if (connPending === 0 && !conn.destroyed) conn.end();
    });
    const onData = (chunk) => {
        if (tooBig || state.closing) return;
        const rawChunk = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8");
        if (!buf && isNativeClient(rawChunk)) {
            conn.off("data", onData);
            answerNativeClient(state, conn, rawChunk);
            return;
        }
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
    };
    conn.on("data", onData);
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

function createDaemonState(socketPath, opts) {
    const pkgRoot = opts.pkgRoot || PKG_ROOT;
    const persistent =
        opts.persistent || process.argv.includes("--persistent") || process.env.ANTIGRAVITY_SIDECAR_WEB_PORT;
    const state = {
        socketPath,
        tokenPath: daemonTokenPath(socketPath),
        authToken: opts.authToken || randomBytes(32).toString("hex"),
        tokenIdentity: null,
        pkgRoot,
        version: opts.version || readCurrentVersion(import.meta.url),
        idleTimeoutMs: persistent
            ? 0
            : Number(opts.idleTimeoutMs ?? process.env.PLEXER_DAEMON_IDLE_MS) || DEFAULT_IDLE_TIMEOUT_MS,
        isDevInstall: existsSync(join(pkgRoot, ".git")),
        codeStamp: opts.codeStamp || "",
        rootFastStamp: "",
        fixedCodeStamp: Boolean(opts.codeStamp),
        lastCodeStampCheckMs: 0,
        sessionCache: createSessionLru(),
        sessionChains: new Map(),
        deferredSessionTasks: new Map(),
        pendingEditBatches: new Map(),
        deferredRefreshRepos: new Set(),
        repoEditBurst: new Map(),
        dirtySessionFlushes: new Map(),
        privateShimAttempted: false,
        privateShimChild: null,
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
        runCliCached: null,
        hookDispatchCached: null,
        idleTimer: null,
        maintenanceTimer: null,
        lastMaintenanceMs: 0,
        workingCapsule: createWorkingCapsuleStore(),
        lspPool: createLspPool({
            shadowCheckTimeoutMs: opts.shadowCheckTimeoutMs ?? DEFAULT_SHADOW_CHECK_TIMEOUT_MS,
        }),
        prefetchQueue: null,
        closing: false,
        draining: false,
        closePromise: null,
        inFlight: 0,
        server: null,
        socketIdentity: null,
    };
    state.prefetchQueue = new SpeculativePrefetchQueue(state, {
        sliceBudgetMs: opts.prefetchSliceBudgetMs ?? PREFETCH_SLICE_BUDGET_MS,
        idleDelayMs: opts.prefetchDelayMs ?? PREFETCH_IDLE_DELAY_MS,
    });
    state.refreshWorker = createBackgroundRefreshRunner(state);
    state.editWorker = new BackgroundEditRunner(state);
    state.workspaceWatcher = createWorkspaceWatcher({
        onInvalidate: (absRoot) => {
            invalidateExecResults(state, absRoot);
            invalidateDriftCache(state, absRoot);
        },
        onDebouncedDirty: (absRoot) => scheduleRefreshForState(state, absRoot),
    });
    return state;
}

export async function startDaemon(opts = {}) {
    keepLastTrees();
    const socketPath = opts.socketPath || resolveDaemonSocketPath();
    const alreadyRunning = { socketPath, alreadyRunning: true, close: async () => {} };

    ensureSocketParentDir(socketPath);
    if (await isSocketAlive(socketPath)) return alreadyRunning;
    const bindLock = await acquireDaemonBindLock(socketPath);
    if (!bindLock.acquired) {
        if (bindLock.alreadyRunning || (await isSocketAlive(socketPath))) return alreadyRunning;
        throw new Error(`timed out waiting for daemon lock: ${socketPath}.lock`);
    }
    try {
        if (await cleanStaleSocketOrDetectLive(socketPath)) return alreadyRunning;
        const state = createDaemonState(socketPath, opts);
        state.tokenIdentity = writeDaemonTokenAtomic(state.tokenPath, state.authToken);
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
        programChanged(state);
        return {
            socketPath,
            version: state.version,
            codeStamp: state.codeStamp,
            alreadyRunning: false,
            close: () => closeDaemonServer(state),
            getWatcherStats: () => state.workspaceWatcher.getStats(),
            getPrefetchStats: () => state.prefetchQueue.getStats(),
        };
    } finally {
        bindLock.release();
    }
}
