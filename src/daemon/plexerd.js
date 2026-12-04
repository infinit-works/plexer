/**
 * Hot-RAM local daemon (`plexerd`) keeping repo graphs and session state cached
 * across multi-host hook steps and CLI queries over a user-scoped Unix socket.
 */
import { chmodSync, constants, existsSync, openSync, writeSync } from 'node:fs';
import { createConnection, createServer } from 'node:net';
import { extname, join, resolve } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { fileURLToPath } from 'node:url';
import { readCurrentVersion } from '../util/cli-meta.js';
import {
    resolveGitDirPath,
    tryCloseSync,
    tryLstatSync,
    tryReadFileSync,
    tryStatSync,
    tryUnlinkSync,
} from '../util/fs.js';
import { contextDirFor } from '../util/paths.js';
import { computeCodeStamp, ensureSocketParentDir, resolveDaemonSocketPath } from './socket-path.js';

let runtimeMods = null;
let runtimeModsPromise = null;

async function loadRuntimeMods() {
    if (runtimeMods)
        return runtimeMods;
    if (!runtimeModsPromise) {
        runtimeModsPromise = Promise.all([
            import('../agy/session.js'),
            import('../agy/spans.js'),
            import('../cli/batch.js'),
            import('../context/graph-store.js'),
            import('../context/node-file.js'),
            import('../graph/fingerprint.js'),
            import('../graph/refresh.js'),
            import('../graph/root.js'),
            import('../hosts/engine/agy-context.js'),
            import('../storage/sqlite-store.js'),
            import('../util/ast-guard.js'),
        ]).then(([agySess, agySpans, cliBatch, graphStore, nodeFile, fp, refresh, root, agyCtx, sqliteStore, astGuard]) => {
            runtimeMods = {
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
                ensureFreshGraph: refresh.ensureFreshGraph,
                nearestPlexerRoot: root.nearestPlexerRoot,
                resolveHostSessionId: agyCtx.resolveHostSessionId,
                sqliteHasGraph: sqliteStore.sqliteHasGraph,
                warmAstGuardGrammars: astGuard.warmAstGuardGrammars,
            };
            return runtimeMods;
        });
    }
    return runtimeModsPromise;
}

const DEFAULT_IDLE_TIMEOUT_MS = 15 * 60 * 1000;
const SESSION_CACHE_MAX_ENTRIES = 64;
const SESSION_CACHE_TTL_MS = 30 * 60 * 1000;
const ROOT_CACHE_MAX_ENTRIES = 64;
const ROOT_CACHE_TTL_MS = 5000;
const DEV_CODE_STAMP_THROTTLE_MS = 15_000;
const PROD_CODE_STAMP_THROTTLE_MS = 30_000;
const DRIFT_COALESCE_TTL_MS = 300;
const MAX_LINE_BYTES = 2 * 1024 * 1024;
const PKG_ROOT = resolve(fileURLToPath(new URL('../../', import.meta.url)));

class CliExitSignal extends Error {
    constructor(code = 0) {
        super(`CLI exit ${code}`);
        this.code = code;
    }
}

function createSessionLru(maxEntries = SESSION_CACHE_MAX_ENTRIES, ttlMs = SESSION_CACHE_TTL_MS) {
    const store = new Map();
    const prune = (now = Date.now()) => {
        for (const [k, entry] of store) {
            if (now - entry.ts > ttlMs)
                store.delete(k);
        }
    };
    return {
        get(key) {
            const entry = store.get(key);
            if (!entry)
                return undefined;
            const now = Date.now();
            if (now - entry.ts > ttlMs) {
                store.delete(key);
                return undefined;
            }
            store.delete(key);
            entry.ts = now;
            store.set(key, entry);
            return entry.value;
        },
        set(key, value) {
            const now = Date.now();
            prune(now);
            if (store.has(key))
                store.delete(key);
            store.set(key, { value, ts: now });
            while (store.size > maxEntries) {
                const oldest = store.keys().next().value;
                store.delete(oldest);
            }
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
    return new Promise((resolveDone) => {
        const sock = createConnection(sockPath);
        const timer = setTimeout(() => {
            sock.destroy();
            resolveDone(false);
        }, timeoutMs);
        sock.on('connect', () => {
            clearTimeout(timer);
            sock.end();
            resolveDone(true);
        });
        sock.on('error', () => {
            clearTimeout(timer);
            resolveDone(false);
        });
    });
}

async function runCliInProcess(argv, cwd, runCliFn, sessionId = null, sessionCache = null, probeDriftFn = null) {
    let stdout = '';
    let stderr = '';
    let exitCode = 0;

    const writeOut = (chunk, enc) => {
        if (Buffer.isBuffer(chunk))
            stdout += chunk.toString(typeof enc === 'string' ? enc : 'utf8');
        else
            stdout += String(chunk ?? '');
    };
    const writeErr = (chunk, enc) => {
        if (Buffer.isBuffer(chunk))
            stderr += chunk.toString(typeof enc === 'string' ? enc : 'utf8');
        else
            stderr += String(chunk ?? '');
    };

    try {
        await runCliFn(['node', 'plexer', ...argv], {
            isCaptured: true,
            cwd: cwd && existsSync(cwd) ? cwd : process.cwd(),
            sessionId: sessionId ? String(sessionId) : null,
            sessionCache,
            probeDrift: probeDriftFn,
            writeOut,
            writeErr,
            exit: (code = 0) => {
                throw new CliExitSignal(Number(code) || 0);
            },
        });
    }
    catch (err) {
        if (err instanceof CliExitSignal) {
            exitCode = err.code;
        }
        else {
            exitCode = 1;
            stderr += `${err instanceof Error ? err.message : String(err)}\n`;
        }
    }

    return { ok: exitCode === 0, exitCode, stdout, stderr };
}

function isUnixSocketPath(socketPath) {
    return process.platform !== 'win32' && Boolean(socketPath) && !socketPath.startsWith('\\\\.\\pipe\\');
}

function captureSocketIdentity(socketPath) {
    if (!isUnixSocketPath(socketPath))
        return null;
    const st = tryLstatSync(socketPath);
    return st ? { dev: st.dev, ino: st.ino } : null;
}

function unlinkOwnedSocket(state) {
    if (!isUnixSocketPath(state.socketPath) || !state.socketIdentity)
        return false;
    const cur = tryLstatSync(state.socketPath);
    if (!cur || cur.dev !== state.socketIdentity.dev || cur.ino !== state.socketIdentity.ino)
        return false;
    const removed = tryUnlinkSync(state.socketPath);
    if (removed)
        state.socketIdentity = null;
    return removed;
}

function debugDaemonError(scope, err) {
    if (process.env.PLEXER_DEBUG)
        process.stderr.write(`[plexerd] ${scope}: ${err instanceof Error ? err.message : String(err)}\n`);
}

async function cleanStaleSocketOrDetectLive(socketPath) {
    if (!isUnixSocketPath(socketPath) || !existsSync(socketPath))
        return false;
    if (await isSocketAlive(socketPath))
        return true;
    tryUnlinkSync(socketPath);
    return false;
}

function runSerializedForRepo(state, repoRoot, fn) {
    const key = repoRoot ? resolve(repoRoot) : '__default__';
    const prev = state.repoRefreshChains.get(key) || Promise.resolve();
    const next = prev.then(fn, fn);
    const tracked = next.finally(() => {
        if (state.repoRefreshChains.get(key) === tracked)
            state.repoRefreshChains.delete(key);
    });
    state.repoRefreshChains.set(key, tracked);
    return next;
}

function runSerializedForSession(state, sid, fn) {
    const key = sid ? String(sid) : null;
    if (!key || key === 'default')
        return Promise.resolve().then(fn);
    const prev = state.sessionChains.get(key) || Promise.resolve();
    const next = prev.then(fn, fn);
    const tracked = next.finally(() => {
        if (state.sessionChains.get(key) === tracked)
            state.sessionChains.delete(key);
    });
    state.sessionChains.set(key, tracked);
    return next;
}

function warmRepoPrimaryGrammarsAsync(state, rt, repoRoot, graph) {
    if (!repoRoot || !graph?.nodes?.length || !rt?.warmAstGuardGrammars || state.closing || state.draining)
        return;
    const absRoot = resolve(repoRoot);
    if (state.warmedRepos.has(absRoot))
        return;
    if (state.warmedRepos.size >= 64) {
        const oldest = state.warmedRepos.values().next().value;
        if (oldest !== undefined) state.warmedRepos.delete(oldest);
    }
    state.warmedRepos.add(absRoot);
    const byExt = new Map();
    for (const n of graph.nodes) {
        if (n.kind !== 'file' || !n.path) continue;
        const ext = extname(n.path).toLowerCase();
        if (!ext) continue;
        const slot = byExt.get(ext);
        if (slot) slot.count += 1;
        else byExt.set(ext, { count: 1, sample: n.path });
    }
    const samplePaths = [...byExt.values()]
        .sort((a, b) => b.count - a.count)
        .slice(0, 3)
        .map((s) => s.sample);
    if (samplePaths.length > 0) {
        void rt.warmAstGuardGrammars(samplePaths).catch((err) => debugDaemonError('grammar warm', err));
    }
}

function getHotGraphForState(state, repoRoot) {
    if (!repoRoot || !runtimeMods)
        return null;
    const ctxDir = contextDirFor(resolve(repoRoot));
    if (!existsSync(ctxDir))
        return null;
    const graph = runtimeMods.loadGraphCached(ctxDir);
    if (graph) warmRepoPrimaryGrammarsAsync(state, runtimeMods, repoRoot, graph);
    return graph;
}

function probeDriftCached(state, repoRoot, outDir) {
    if (!runtimeMods)
        return null;
    const absRoot = resolve(repoRoot);
    const key = `${absRoot}::${outDir || ''}`;
    const now = Date.now();
    const cached = state.driftCache.get(key);
    if (cached && now - cached.ts < DRIFT_COALESCE_TTL_MS)
        return cached.drift;
    const drift = runtimeMods.probeDrift(absRoot, outDir);
    if (state.driftCache.size >= 64)
        state.driftCache.delete(state.driftCache.keys().next().value);
    state.driftCache.set(key, { drift, ts: now });
    return drift;
}

function getRepoEditGen(state, absRepo) {
    return state.repoEditGen?.get(absRepo) ?? 0;
}

function bumpRepoEditGen(state, repoRoot) {
    if (!repoRoot) return;
    const abs = resolve(repoRoot);
    if (state.repoEditGen) {
        state.repoEditGen.set(abs, (state.repoEditGen.get(abs) ?? 0) + 1);
    }
    if (state.execCache) {
        const prefix = `${abs}\0`;
        for (const k of state.execCache.keys()) {
            if (k.startsWith(prefix)) state.execCache.delete(k);
        }
    }
}

function invalidateDriftCache(state, repoRoot) {
    if (!repoRoot)
        return;
    const abs = resolve(repoRoot);
    const prefix = `${abs}::`;
    for (const k of state.driftCache.keys()) {
        if (k.startsWith(prefix))
            state.driftCache.delete(k);
    }
    state.repoRootCache?.clear();
}

function resolveCachedRepoRoot(state, rt, baseCwd) {
    if (!baseCwd)
        return null;
    const now = Date.now();
    const hit = state.repoRootCache.get(baseCwd);
    if (hit && now - hit.ts < ROOT_CACHE_TTL_MS) {
        state.repoRootCache.delete(baseCwd);
        state.repoRootCache.set(baseCwd, hit);
        return hit.root;
    }
    const root = rt.nearestPlexerRoot(baseCwd)?.root ?? baseCwd;
    if (!state.repoRootCache.has(baseCwd) && state.repoRootCache.size >= ROOT_CACHE_MAX_ENTRIES) {
        const oldest = state.repoRootCache.keys().next().value;
        if (oldest !== undefined)
            state.repoRootCache.delete(oldest);
    }
    state.repoRootCache.delete(baseCwd);
    state.repoRootCache.set(baseCwd, { root, ts: now });
    return root;
}

function pruneIdleDaemonCaches(state) {
    const now = Date.now();
    for (const [k, v] of state.driftCache) {
        if (now - v.ts > DRIFT_COALESCE_TTL_MS * 10)
            state.driftCache.delete(k);
    }
    for (const [k, v] of state.repoRootCache) {
        if (now - v.ts > ROOT_CACHE_TTL_MS)
            state.repoRootCache.delete(k);
    }
}

function scheduleRefreshForState(state, repoRoot) {
    if (state.closing || state.draining || !repoRoot)
        return;
    const absRoot = resolve(repoRoot);
    invalidateDriftCache(state, absRoot);
    const prev = state.pendingRefreshTimers.get(absRoot);
    if (prev)
        clearTimeout(prev);
    const timer = setTimeout(() => {
        state.pendingRefreshTimers.delete(absRoot);
        if (state.closing || state.draining)
            return;
        void runSerializedForRepo(state, absRoot, async () => {
            if (state.closing || state.draining)
                return;
            try {
                const rt = await loadRuntimeMods();
                await rt.ensureFreshGraph(absRoot);
                invalidateDriftCache(state, absRoot);
                rt.invalidateGraphCaches(contextDirFor(absRoot));
                getHotGraphForState(state, absRoot);
            }
            catch (err) {
                debugDaemonError('background refresh', err);
            }
        });
    }, 40);
    if (typeof timer.unref === 'function')
        timer.unref();
    state.pendingRefreshTimers.set(absRoot, timer);
}

async function closeDaemonServer(state) {
    if (state.closePromise)
        return state.closePromise;
    state.closePromise = (async () => {
        state.closing = true;
        if (state.idleTimer) {
            clearTimeout(state.idleTimer);
            state.idleTimer = null;
        }
        for (const t of state.pendingRefreshTimers.values())
            clearTimeout(t);
        state.pendingRefreshTimers.clear();
        const closed = new Promise((resolveClose) => {
            if (state.server?.listening)
                state.server.close(() => resolveClose());
            else
                resolveClose();
        });
        if (!state.draining)
            unlinkOwnedSocket(state);
        for (const c of state.activeConns) {
            if (!c.destroyed && c.writable)
                c.end();
        }
        if (state.activeConns.size > 0) {
            const killTimer = setTimeout(() => {
                for (const c of state.activeConns) {
                    if (!c.destroyed)
                        c.destroy();
                }
            }, 250);
            if (typeof killTimer.unref === 'function')
                killTimer.unref();
        }
        await closed;
    })();
    return state.closePromise;
}

function resetDaemonIdleTimer(state) {
    if (!state.idleTimeoutMs || state.closing || state.draining)
        return;
    if (state.idleTimer)
        clearTimeout(state.idleTimer);
    state.idleTimer = setTimeout(() => {
        pruneIdleDaemonCaches(state);
        if (state.inFlight === 0)
            void closeDaemonServer(state);
    }, state.idleTimeoutMs);
    if (typeof state.idleTimer.unref === 'function')
        state.idleTimer.unref();
}

async function handleHookMessage(state, msg) {
    const [rt] = await Promise.all([
        loadRuntimeMods(),
        state.hookDispatchCached
            ? Promise.resolve(state.hookDispatchCached)
            : import('../hosts/engine/dispatcher.js').then((mod) => {
                state.hookDispatchCached = mod.dispatchHostEvent;
                return state.hookDispatchCached;
            }),
    ]);
    const sid = rt.resolveHostSessionId(msg.input ?? {}, msg.envFlags ?? {});
    const hookCwd = msg.input?.cwd || msg.input?.workspacePaths?.[0] || msg.envFlags?.callerCwd || null;
    if (hookCwd && existsSync(hookCwd)) {
        const hookRoot = resolveCachedRepoRoot(state, rt, resolve(hookCwd));
        if (hookRoot && !state.warmedRepos.has(resolve(hookRoot))) {
            getHotGraphForState(state, hookRoot);
        }
    }
    const stdout = await runSerializedForSession(state, sid, () => state.hookDispatchCached(msg.event, msg.input ?? {}, {
        captureStdout: true,
        pluginRoot: msg.envFlags?.pluginRoot,
        callerCwd: msg.envFlags?.callerCwd,
        envFlags: msg.envFlags,
        sessionCache: state.sessionCache,
        getGraph: (repoRoot) => getHotGraphForState(state, repoRoot),
        probeDrift: (repoRoot, outDir) => probeDriftCached(state, repoRoot, outDir),
        withRepoLock: (repoRoot, fn) => runSerializedForRepo(state, repoRoot, fn),
        scheduleRefresh: (repoRoot) => scheduleRefreshForState(state, repoRoot),
        hasInFlightRefresh: (repoRoot) => Boolean(repoRoot && state.repoRefreshChains.has(resolve(repoRoot))),
        onFileEdited: (repoRoot) => {
            bumpRepoEditGen(state, repoRoot);
            invalidateDriftCache(state, repoRoot);
            scheduleRefreshForState(state, repoRoot);
        },
        onGraphRefreshed: (repoRoot) => {
            invalidateDriftCache(state, repoRoot);
            rt.invalidateGraphCaches(contextDirFor(resolve(repoRoot)));
        },
    }));
    return {
        id: msg.id, ok: true, exitCode: 0, stdout: String(stdout ?? ''), stderr: '',
        version: state.version, codeStamp: state.codeStamp,
    };
}

function extractCliSessionId(argv, msgSessionId) {
    const idx = argv.indexOf('--session');
    if (idx !== -1 && argv[idx + 1])
        return String(argv[idx + 1]);
    const eq = argv.find((a) => a.startsWith('--session='));
    if (eq)
        return eq.slice('--session='.length) || null;
    return msgSessionId ? String(msgSessionId) : null;
}

const READ_ONLY_CLI_SUBS = new Set([
    'read', 'view', 'ask', 'callers', 'callees', 'impact', 'skeleton', 'grep', 'map', 'blast', 'dossier', '_batch', 'batch',
]);
const SPAN_WRITING_CLI_SUBS = new Set(['read', 'view', 'callers', 'callees', 'impact', 'grep', '_batch', 'batch']);
const MUTATING_BATCH_OPS = new Set(['patch', 'rename']);

function isMutatingBatchCli(rt, sub, argv) {
    if (sub !== '_batch' && sub !== 'batch') return false;
    const subIdx = argv.indexOf(sub);
    const rest = subIdx >= 0 ? argv.slice(subIdx + 1) : [];
    const payloadArgs = [];
    for (let i = 0; i < rest.length; i++) {
        const tok = rest[i];
        if (tok === '--session' || tok === '--dir') { i++; continue; }
        if (tok.startsWith('--session=') || tok.startsWith('--dir=') || tok === '--no-refresh') continue;
        payloadArgs.push(tok);
    }
    try {
        const ops = rt.decodeBatchPayload(payloadArgs);
        return ops.some((opArgv) => MUTATING_BATCH_OPS.has(opArgv[0]));
    } catch (err) {
        debugDaemonError('batch decode', err);
        return true;
    }
}

function snapshotSessionForCli(cached) {
    if (!cached || typeof cached !== 'object') return null;
    const seen = {};
    if (cached.seenSpans && typeof cached.seenSpans === 'object') {
        for (const [k, intervals] of Object.entries(cached.seenSpans)) {
            if (Array.isArray(intervals)) seen[k] = intervals.map((p) => (Array.isArray(p) ? [...p] : p));
        }
    }
    return { ...cached, seenSpans: seen };
}

function mergeSeenSpansFromSnapshot(rt, state, sid, postState) {
    if (!sid || !postState?.seenSpans) return;
    const live = state.sessionCache.get(sid) ?? rt.readAgySession(sid);
    if (!live.seenSpans || typeof live.seenSpans !== 'object') live.seenSpans = {};
    let mergedAny = false;
    for (const [k, intervals] of Object.entries(postState.seenSpans)) {
        if (!Array.isArray(intervals)) continue;
        for (const pair of intervals) {
            if (!Array.isArray(pair) || pair.length < 2) continue;
            const s = Number(pair[0]);
            const e = Number(pair[1]);
            if (Number.isFinite(s) && Number.isFinite(e) && s >= 1 && e >= s) {
                if (rt.mergeSpan(live.seenSpans, k, s, e)) mergedAny = true;
            }
        }
    }
    state.sessionCache.set(sid, live);
    if (mergedAny) {
        rt.writeAgySession(sid, live);
    }
}

async function awaitPendingRepoBuildForCli(state, rt, targetRoot, isReadOnlyCli) {
    const pending = targetRoot ? state.repoRefreshChains.get(resolve(targetRoot)) : null;
    if (!pending) return;
    const targetCtxDir = contextDirFor(targetRoot);
    const hasGraph = Boolean(targetRoot && (rt.sqliteHasGraph(targetCtxDir) || existsSync(rt.wiringPath(targetCtxDir))));
    const safePending = pending.catch((err) => debugDaemonError('pending repo refresh', err));
    if (!hasGraph) await safePending;
    else if (!isReadOnlyCli) await Promise.race([safePending, new Promise((r) => setTimeout(r, 1500))]);
}

async function runReadOnlyCliMessage(state, rt, msg, argv, sid, sub) {
    const snap = sid ? snapshotSessionForCli(state.sessionCache.get(sid)) : null;
    const reqSessionCache = sid ? new Map(snap ? [[sid, snap]] : []) : null;
    const res = await runCliInProcess(
        argv, msg.cwd, state.runCliCached, msg.sessionId || null, reqSessionCache,
        (repoRoot, outDir) => probeDriftCached(state, repoRoot, outDir),
    );
    if (sid && SPAN_WRITING_CLI_SUBS.has(sub)) {
        await runSerializedForSession(state, sid, () => {
            try {
                mergeSeenSpansFromSnapshot(rt, state, sid, reqSessionCache?.get(sid) ?? rt.readAgySession(sid));
            } catch (err) {
                debugDaemonError('session span merge', err);
            }
        });
    }
    return { id: msg.id, ...res, version: state.version, codeStamp: state.codeStamp };
}

async function handleCliMessage(state, msg) {
    const [rt] = await Promise.all([
        loadRuntimeMods(),
        state.runCliCached
            ? Promise.resolve(state.runCliCached)
            : import('../cli/cli-main.js').then((mod) => { state.runCliCached = mod.runCli; return state.runCliCached; }),
    ]);
    const baseCwd = msg.cwd && existsSync(msg.cwd) ? resolve(msg.cwd) : null;
    const targetRoot = resolveCachedRepoRoot(state, rt, baseCwd);
    const argv = Array.isArray(msg.argv) ? msg.argv.map(String) : [];
    const sid = extractCliSessionId(argv, msg.sessionId);
    const sub = argv.find((a) => !a.startsWith('-')) || argv[0];
    const isMutatingBatch = isMutatingBatchCli(rt, sub, argv);
    const isReadOnlyCli = READ_ONLY_CLI_SUBS.has(sub) && !isMutatingBatch;
    await awaitPendingRepoBuildForCli(state, rt, targetRoot, isReadOnlyCli);
    if (targetRoot && !state.warmedRepos.has(resolve(targetRoot))) {
        getHotGraphForState(state, targetRoot);
    }
    if (isReadOnlyCli) return runReadOnlyCliMessage(state, rt, msg, argv, sid, sub);
    const execMutatingCli = () => runSerializedForSession(state, sid, () => runCliInProcess(
        argv, msg.cwd, state.runCliCached, msg.sessionId || null, state.sessionCache,
        (repoRoot, outDir) => probeDriftCached(state, repoRoot, outDir),
    ));
    const res = targetRoot ? await runSerializedForRepo(state, targetRoot, execMutatingCli) : await execMutatingCli();
    if (targetRoot && (isMutatingBatch || sub === 'patch' || sub === 'rename')) {
        bumpRepoEditGen(state, targetRoot);
        invalidateDriftCache(state, targetRoot);
    }
    if (sid && SPAN_WRITING_CLI_SUBS.has(sub)) {
        state.sessionCache.set(sid, rt.readAgySession(sid));
    }
    return { id: msg.id, ...res, version: state.version, codeStamp: state.codeStamp };
}

function beginDaemonDrain(state) {
    if (!state.draining)
        unlinkOwnedSocket(state);
    state.draining = true;
    if (state.server?.listening)
        state.server.close();
}

function readGitHeadSig(absRepo) {
    const gitDir = resolveGitDirPath(absRepo);
    if (!gitDir)
        return '';
    const rawHead = tryReadFileSync(join(gitDir, 'HEAD'), 'utf8')?.trim() ?? '';
    if (!rawHead)
        return '';
    if (!rawHead.startsWith('ref:'))
        return rawHead;
    const refPath = rawHead.slice(4).trim();
    const directRef = tryReadFileSync(join(gitDir, refPath), 'utf8')?.trim();
    if (directRef)
        return `${rawHead}:${directRef}`;
    const commonRel = tryReadFileSync(join(gitDir, 'commondir'), 'utf8')?.trim();
    const commonDir = commonRel ? resolve(gitDir, commonRel) : null;
    const commonRef = commonDir ? tryReadFileSync(join(commonDir, refPath), 'utf8')?.trim() : null;
    return commonRef ? `${rawHead}:${commonRef}` : rawHead;
}

function computeRepoExecStamp(state, absRepo, rt = runtimeMods) {
    const headSig = readGitHeadSig(absRepo);
    const outDir = contextDirFor(absRepo);
    const dbPath = join(outDir, '.cache', 'index.sqlite');
    const dbSt = tryStatSync(dbPath);
    const walSt = tryStatSync(`${dbPath}-wal`);
    const dbSig = `${dbSt ? `${dbSt.mtimeMs}:${dbSt.size}` : '0'}|${walSt ? `${walSt.mtimeMs}:${walSt.size}` : '0'}`;
    const driftEntry = state.driftCache.get(`${absRepo}::${outDir}`) ?? state.driftCache.get(`${absRepo}::`);
    const drift = driftEntry?.drift ?? null;
    const isDirty = drift
        ? (rt?.isClean ? !rt.isClean(drift) : ((drift.changed?.length ?? 0) + (drift.added?.length ?? 0) + (drift.removed?.length ?? 0)) > 0)
        : false;
    const dCount = drift
        ? (rt?.driftCount ? rt.driftCount(drift) : ((drift.changed?.length ?? 0) + (drift.added?.length ?? 0) + (drift.removed?.length ?? 0)))
        : 0;
    const driftSig = `${isDirty ? '1' : '0'}:${dCount}`;
    return `${headSig}|${dbSig}|${driftSig}|g${getRepoEditGen(state, absRepo)}`;
}

const DAEMON_MSG_HANDLERS = {
    ping: (state, _msg, meta) => ({ ...meta, ok: true, sessions: state.sessionCache.size }),
    shutdown: (state, _msg, meta) => {
        beginDaemonDrain(state);
        return { ...meta, ok: true };
    },
    exec_cache_get: async (state, msg, meta) => {
        const absRepo = msg.repoRoot ? resolve(msg.repoRoot) : '';
        const cmd = String(msg.cmd || '').trim();
        if (!absRepo || !cmd || !state.execCache) return { ...meta, ok: true, hit: null };
        const rt = await loadRuntimeMods();
        const key = `${absRepo}\0${cmd}`;
        const entry = state.execCache.get(key);
        if (!entry) return { ...meta, ok: true, hit: null };
        const ttlMs = Math.max(5000, Math.min(300_000, Number(msg.ttlMs) || 60_000));
        if (Date.now() - entry.at > ttlMs) {
            state.execCache.delete(key);
            return { ...meta, ok: true, hit: null };
        }
        const curEditGen = getRepoEditGen(state, absRepo);
        if (entry.editGen !== curEditGen) {
            state.execCache.delete(key);
            return { ...meta, ok: true, hit: null };
        }
        // Skip synchronous `probeDrift` filesystem walks when edit-generation is unchanged
        // within the short TTL window; still verify the O(1) repo stamp (.git/HEAD, sqlite mtime, editGen).
        const stamp = computeRepoExecStamp(state, absRepo, rt);
        if (!stamp || stamp !== entry.stamp) {
            state.execCache.delete(key);
            return { ...meta, ok: true, hit: null };
        }
        return { ...meta, ok: true, hit: entry.value };
    },
    exec_cache_set: async (state, msg, meta) => {
        const absRepo = msg.repoRoot ? resolve(msg.repoRoot) : '';
        const cmd = String(msg.cmd || '').trim();
        if (!absRepo || !cmd || !msg.value || !state.execCache) return { ...meta, ok: true };
        const rt = await loadRuntimeMods();
        const stamp = computeRepoExecStamp(state, absRepo, rt);
        if (!stamp) return { ...meta, ok: true };
        if (state.execCache.size >= 128) {
            const oldestKey = state.execCache.keys().next().value;
            if (oldestKey !== undefined) state.execCache.delete(oldestKey);
        }
        state.execCache.set(`${absRepo}\0${cmd}`, { stamp, editGen: getRepoEditGen(state, absRepo), at: Date.now(), value: msg.value });
        return { ...meta, ok: true };
    },
    invalidate: async (state, msg, meta) => {
        const rt = await loadRuntimeMods();
        if (msg.repoRoot) {
            const absRepo = resolve(msg.repoRoot);
            bumpRepoEditGen(state, absRepo);
            invalidateDriftCache(state, msg.repoRoot);
            rt.invalidateGraphCaches(contextDirFor(absRepo));
        }
        else {
            state.driftCache.clear();
            state.repoRootCache.clear();
            state.repoEditGen?.clear();
            state.execCache?.clear();
            rt.invalidateGraphCaches();
        }
        if (Array.isArray(msg.children)) {
            for (const child of msg.children) {
                if (child) {
                    const absChild = msg.repoRoot ? resolve(msg.repoRoot, child) : resolve(child);
                    bumpRepoEditGen(state, absChild);
                    invalidateDriftCache(state, absChild);
                    rt.invalidateGraphCaches(contextDirFor(absChild));
                }
            }
        }
        return { ...meta, ok: true };
    },
    hook: (state, msg) => handleHookMessage(state, msg),
    cli: (state, msg) => handleCliMessage(state, msg),
};

function readRootFastStamp(pkgRoot) {
    let sig = '';
    for (const rel of ['package.json', 'bin', 'src']) {
        const st = tryStatSync(join(pkgRoot, rel));
        sig += st ? `${Math.round(st.mtimeMs)}:${st.size}|` : '0|';
    }
    return sig;
}

function refreshDaemonCodeStampIfDue(state) {
    if (state.fixedCodeStamp || state.draining)
        return false;
    if (!state.codeStamp) {
        state.codeStamp = computeCodeStamp(state.pkgRoot);
        state.rootFastStamp = readRootFastStamp(state.pkgRoot);
        state.lastCodeStampCheckMs = Date.now();
        return false;
    }
    const now = Date.now();
    const throttleMs = state.isDevInstall ? DEV_CODE_STAMP_THROTTLE_MS : PROD_CODE_STAMP_THROTTLE_MS;
    if (now - state.lastCodeStampCheckMs < throttleMs)
        return false;
    state.lastCodeStampCheckMs = now;
    const fastSig = state.isDevInstall ? null : readRootFastStamp(state.pkgRoot);
    if (!state.isDevInstall && fastSig === state.rootFastStamp)
        return false;
    if (fastSig !== null)
        state.rootFastStamp = fastSig;
    const freshStamp = computeCodeStamp(state.pkgRoot);
    if (freshStamp === state.codeStamp)
        return false;
    state.codeStamp = freshStamp;
    beginDaemonDrain(state);
    return true;
}

async function processDaemonMessage(state, msg) {
    if (refreshDaemonCodeStampIfDue(state))
        return { id: msg.id, version: state.version, codeStamp: state.codeStamp, ok: false, restartRequired: true };
    const meta = { id: msg.id, version: state.version, codeStamp: state.codeStamp };
    const versionMismatch = Boolean(msg.version && msg.version !== state.version);
    const stampMismatch = Boolean(msg.codeStamp && msg.codeStamp !== state.codeStamp);
    if (state.draining || versionMismatch || stampMismatch) {
        if (!state.draining)
            beginDaemonDrain(state);
        return { ...meta, ok: false, restartRequired: true };
    }
    const handler = Object.hasOwn(DAEMON_MSG_HANDLERS, msg.type) ? DAEMON_MSG_HANDLERS[msg.type] : null;
    if (handler)
        return await handler(state, msg, meta);
    return { ...meta, ok: false, exitCode: 1, stdout: '', stderr: `unknown request type: ${msg.type}` };
}

function enqueueDaemonRequest(state, conn, msg, onDone = null) {
    resetDaemonIdleTimer(state);
    state.inFlight += 1;
    const shouldCloseAfterReply = Boolean(msg?.close);
    Promise.resolve()
        .then(() => processDaemonMessage(state, msg))
        .then((res) => {
            if (!conn.destroyed) {
                const line = `${JSON.stringify(res)}\n`;
                if (shouldCloseAfterReply)
                    conn.end(line);
                else
                    conn.write(line);
            }
        })
        .catch((err) => {
            if (!conn.destroyed) {
                const errMsg = err instanceof Error ? err.message : String(err);
                const line = `${JSON.stringify({ id: msg?.id ?? null, ok: false, exitCode: 1, stdout: '', stderr: errMsg })}\n`;
                if (shouldCloseAfterReply)
                    conn.end(line);
                else
                    conn.write(line);
            }
        })
        .finally(() => {
            if (typeof onDone === 'function')
                onDone();
            state.inFlight -= 1;
            if (state.draining && state.inFlight === 0) {
                if (!conn.destroyed)
                    conn.end();
                void closeDaemonServer(state);
            }
            else {
                resetDaemonIdleTimer(state);
            }
        });
}

function handleDaemonRawLine(state, conn, rawLine, onStart = null, onDone = null) {
    if (state.draining || state.closing) {
        let id = null;
        try {
            id = JSON.parse(rawLine)?.id ?? null;
        }
        catch (err) {
            if (!(err instanceof SyntaxError))
                throw err;
            if (!conn.destroyed)
                conn.end();
            return;
        }
        if (!conn.destroyed) {
            const payload = {
                id, ok: false, restartRequired: true,
                version: state.version, codeStamp: state.codeStamp,
            };
            conn.end(`${JSON.stringify(payload)}\n`);
        }
        return;
    }
    let msg;
    try {
        msg = JSON.parse(rawLine);
    }
    catch (err) {
        if (!(err instanceof SyntaxError))
            throw err;
        if (!conn.destroyed) {
            const line = `${JSON.stringify({ id: null, ok: false, stderr: 'invalid json' })}\n`;
            if (conn.readableEnded) conn.end(line);
            else conn.write(line);
        }
        return;
    }
    if (typeof onStart === 'function')
        onStart();
    enqueueDaemonRequest(state, conn, msg, onDone);
}

function endOversizedConnection(conn) {
    if (!conn.destroyed) {
        conn.end(`${JSON.stringify({ id: null, ok: false, stderr: 'request exceeds 2MB line limit' })}\n`);
    }
}

function attachDaemonConnection(state, conn) {
    state.activeConns.add(conn);
    conn.on('error', () => { /* ignore client EPIPE/ECONNRESET */ });
    conn.on('close', () => state.activeConns.delete(conn));
    const decoder = new StringDecoder('utf8');
    let buf = '';
    let tooBig = false;
    let connPending = 0;
    const onReqStart = () => { connPending += 1; };
    const onReqDone = () => {
        connPending = Math.max(0, connPending - 1);
        if (connPending === 0 && conn.readableEnded && !conn.destroyed)
            conn.end();
    };
    conn.on('end', () => {
        if (connPending === 0 && !conn.destroyed)
            conn.end();
    });
    conn.on('data', (chunk) => {
        if (tooBig || state.closing)
            return;
        buf += Buffer.isBuffer(chunk) ? decoder.write(chunk) : String(chunk);
        let nl;
        while ((nl = buf.indexOf('\n')) !== -1) {
            const rawLine = buf.slice(0, nl);
            buf = buf.slice(nl + 1);
            if (Buffer.byteLength(rawLine, 'utf8') > MAX_LINE_BYTES) {
                tooBig = true;
                buf = '';
                endOversizedConnection(conn);
                return;
            }
            if (rawLine.trim())
                handleDaemonRawLine(state, conn, rawLine.trim(), onReqStart, onReqDone);
        }
        if (Buffer.byteLength(buf, 'utf8') > MAX_LINE_BYTES) {
            tooBig = true;
            buf = '';
            endOversizedConnection(conn);
        }
    });
}

async function listenDaemonSocket(server, socketPath) {
    const attemptListen = () => new Promise((resolveListen, rejectListen) => {
        server.once('error', rejectListen);
        server.listen(socketPath, () => {
            server.off('error', rejectListen);
            if (isUnixSocketPath(socketPath)) {
                try {
                    chmodSync(socketPath, 0o600);
                }
                catch (err) {
                    if (!err || typeof err !== 'object' || !('code' in err))
                        throw err;
                }
            }
            resolveListen(captureSocketIdentity(socketPath));
        });
    });
    try {
        return await attemptListen();
    }
    catch (err) {
        if (err?.code === 'EADDRINUSE' && !(await cleanStaleSocketOrDetectLive(socketPath))) {
            return await attemptListen();
        }
        throw err;
    }
}

function isPidAlive(pid) {
    if (!Number.isInteger(pid) || pid <= 0)
        return false;
    try {
        process.kill(pid, 0);
        return true;
    }
    catch (err) {
        return err?.code === 'EPERM';
    }
}

function createDaemonLockHandle(lockPath) {
    const fd = openSync(lockPath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
    let dev = null;
    let ino = null;
    try {
        writeSync(fd, `${process.pid}\n`);
    }
    catch (err) {
        if (!err || typeof err !== 'object' || !('code' in err))
            throw err;
    }
    finally {
        tryCloseSync(fd);
    }
    const st = tryStatSync(lockPath);
    if (st) {
        dev = st.dev;
        ino = st.ino;
    }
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
    const rawText = tryReadFileSync(lockPath, 'utf8');
    const rawPid = rawText !== null ? Number.parseInt(rawText.trim(), 10) : NaN;
    const stale = Date.now() - st.mtimeMs > 5000 || (Number.isInteger(rawPid) && rawPid > 0 && !isPidAlive(rawPid));
    if (!stale) return false;
    const cur = tryStatSync(lockPath);
    if (cur && cur.dev === st.dev && cur.ino === st.ino) {
        return tryUnlinkSync(lockPath);
    }
    return false;
}

async function acquireDaemonBindLock(socketPath, timeoutMs = 2000) {
    if (process.platform === 'win32' || socketPath.startsWith('\\\\.\\pipe\\'))
        return { acquired: true, alreadyRunning: false, release: () => {} };
    const lockPath = `${socketPath}.lock`;
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        try {
            return createDaemonLockHandle(lockPath);
        } catch (err) {
            if (err?.code !== 'EEXIST') throw err;
            if (tryEvictStaleDaemonLock(lockPath)) continue;
            if (await isSocketAlive(socketPath, 40)) return { acquired: false, alreadyRunning: true, release: () => {} };
            await new Promise((r) => setTimeout(r, 20));
        }
    }
    return { acquired: false, alreadyRunning: await isSocketAlive(socketPath, 40), release: () => {} };
}

export async function startDaemon(opts = {}) {
    const socketPath = opts.socketPath || resolveDaemonSocketPath();
    const pkgRoot = opts.pkgRoot || PKG_ROOT;
    const version = opts.version || readCurrentVersion(import.meta.url);
    const persistent = Boolean(opts.persistent || process.argv.includes('--persistent') || process.env.ANTIGRAVITY_SIDECAR_WEB_PORT);
    const idleTimeoutMs = persistent
        ? 0
        : (Number(opts.idleTimeoutMs ?? process.env.PLEXER_DAEMON_IDLE_MS) || DEFAULT_IDLE_TIMEOUT_MS);

    ensureSocketParentDir(socketPath);
    if (await isSocketAlive(socketPath))
        return { socketPath, alreadyRunning: true, close: async () => {} };

    const bindLock = await acquireDaemonBindLock(socketPath);
    if (!bindLock.acquired) {
        if (bindLock.alreadyRunning || await isSocketAlive(socketPath))
            return { socketPath, alreadyRunning: true, close: async () => {} };
        throw new Error(`timed out waiting for daemon lock: ${socketPath}.lock`);
    }

    try {
        if (await cleanStaleSocketOrDetectLive(socketPath))
            return { socketPath, alreadyRunning: true, close: async () => {} };

        const state = {
            socketPath,
            pkgRoot,
            version,
            isDevInstall: existsSync(join(pkgRoot, '.git')),
            codeStamp: opts.codeStamp || '',
            rootFastStamp: '',
            fixedCodeStamp: Boolean(opts.codeStamp),
            lastCodeStampCheckMs: opts.codeStamp ? Date.now() : 0,
            idleTimeoutMs,
            sessionCache: createSessionLru(SESSION_CACHE_MAX_ENTRIES, SESSION_CACHE_TTL_MS),
            sessionChains: new Map(),
            driftCache: new Map(),
            repoEditGen: new Map(),
            execCache: new Map(),
            repoRootCache: new Map(),
            warmedRepos: new Set(),
            pendingRefreshTimers: new Map(),
            repoRefreshChains: new Map(),
            activeConns: new Set(),
            runCliCached: null,
            hookDispatchCached: null,
            idleTimer: null,
            closing: false,
            draining: false,
            closePromise: null,
            inFlight: 0,
            server: null,
            socketIdentity: null,
        };
        state.server = createServer({ allowHalfOpen: true }, (conn) => attachDaemonConnection(state, conn));
        state.socketIdentity = await listenDaemonSocket(state.server, socketPath);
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
        };
    }
    finally {
        bindLock.release();
    }
}
