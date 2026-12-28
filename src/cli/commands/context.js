/** What every command needs: output, the repository it is about, and a fresh index. */
import { AsyncLocalStorage } from "node:async_hooks";
import { existsSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { AUTO_SESSION_PREFIX, sessionIdFrom } from "../daemon-rules.js";
import { contextDirFor } from "../../util/paths.js";
import { parseWalkDepth } from "../../graph/traverse.js";
import { hasPlexerIndex, isAutoBuildableRepo, nearestPlexerRoot } from "../../graph/root.js";
import { readCurrentVersion } from "../../util/cli-meta.js";

let cachedCliVersion = null;
export const getCliVersion = () => (cachedCliVersion ??= readCurrentVersion(import.meta.url));

const rootLookupCache = new Map();

export function cachedNearestPlexerRoot(dirPath, globalDir) {
    const key = `${resolve(dirPath)}\0${globalDir ?? ""}`;
    const now = Date.now(),
        hit = rootLookupCache.get(key);
    if (hit && now - hit.ts < 2000) {
        if (!hit.verifyDir || existsSync(hit.verifyDir)) return hit.val;
        rootLookupCache.delete(key);
    }
    const val = nearestPlexerRoot(dirPath, globalDir);
    const verifyDir = val.root ? contextDirFor(val.root, globalDir) : null;
    if (!verifyDir || existsSync(verifyDir)) {
        if (rootLookupCache.size >= 64) rootLookupCache.delete(rootLookupCache.keys().next().value);
        rootLookupCache.set(key, { ts: now, val, verifyDir });
    }
    return val;
}

const AUTO_SESSION_TTL_MS = 15 * 60 * 1000;

export async function loadSessionStoreHelpers(root = null) {
    try {
        const mod = await import("../../hooks/agy-context.js");
        if (!root) return mod;
        const { invalidateSpanIfModified, stampSeenMtime } = await import("../../util/spans.js");
        const dirs = [root];
        return {
            readEngineSession(sid, opts) {
                const state = mod.readEngineSession(sid, opts);
                if (
                    typeof sid === "string" &&
                    sid.startsWith(AUTO_SESSION_PREFIX) &&
                    typeof state.autoSessionTs === "number" &&
                    Date.now() - state.autoSessionTs > AUTO_SESSION_TTL_MS
                ) {
                    state.seenSpans = {};
                    state.seenMtimes = {};
                    state.seenVersions = {};
                    state.readSnapshots = {};
                    state.readTurn = 0;
                    state.autoSessionTs = Date.now();
                    return state;
                }
                for (const file of Object.keys(state.seenSpans ?? {})) invalidateSpanIfModified(state, file, dirs);
                return state;
            },
            saveAgyContext(sid, state, opts) {
                if (typeof sid === "string" && sid.startsWith(AUTO_SESSION_PREFIX)) state.autoSessionTs = Date.now();
                for (const file of Object.keys(state.seenSpans ?? {})) {
                    if (state.seenMtimes?.[file] == null) stampSeenMtime(state, file, dirs);
                }
                mod.saveAgyContext(sid, state, opts);
            },
        };
    } catch {
        /* ignore */
    }
    return { readEngineSession: () => ({ seenSpans: {} }), saveAgyContext: () => {} };
}

function createIoContext(ioCtx = null) {
    const writeOut = ioCtx?.writeOut || ((chunk) => process.stdout.write(String(chunk ?? "")));
    const writeErr = ioCtx?.writeErr || ((chunk) => process.stderr.write(String(chunk ?? "")));
    return {
        isCaptured: Boolean(ioCtx?.isCaptured || ioCtx?.writeOut || ioCtx?.writeErr || ioCtx?.exit),
        inBatch: Boolean(ioCtx?.inBatch),
        batchMaxBytes: Number.isFinite(ioCtx?.batchMaxBytes) && ioCtx.batchMaxBytes > 0 ? ioCtx.batchMaxBytes : null,
        inDaemon: Boolean(ioCtx?.inDaemon),
        cwd: ioCtx?.cwd || process.cwd(),
        sessionId: ioCtx?.sessionId ?? null,
        sessionCache: ioCtx?.sessionCache ?? null,
        stdinText: typeof ioCtx?.stdinText === "string" ? ioCtx.stdinText : null,
        probeDrift: typeof ioCtx?.probeDrift === "function" ? ioCtx.probeDrift : null,
        checkedGraphs: ioCtx?.checkedGraphs,
        antigravityPipeCap:
            ioCtx?.antigravityPipeCap !== undefined
                ? Boolean(ioCtx.antigravityPipeCap)
                : process.env.ANTIGRAVITY_AGENT === "1",
        skipIgnoredScan: Boolean(ioCtx?.skipIgnoredScan),
        skipPeelScopes: Boolean(ioCtx?.skipPeelScopes),
        cacheGet: typeof ioCtx?.cacheGet === "function" ? ioCtx.cacheGet : null,
        cacheSet: typeof ioCtx?.cacheSet === "function" ? ioCtx.cacheSet : null,
        lspPool: ioCtx?.lspPool ?? null,
        workingCapsule: ioCtx?.workingCapsule ?? null,
        coldBuild: typeof ioCtx?.coldBuild === "function" ? ioCtx.coldBuild : undefined,
        refreshLockWaitMs: Number.isFinite(ioCtx?.refreshLockWaitMs) ? Math.max(0, ioCtx.refreshLockWaitMs) : undefined,
        writeOut,
        writeErr,
        exit: ioCtx?.exit || ((code = 0) => process.exit(code)),
        outLine: (line = "") => writeOut(`${line}\n`),
        errLine: (line = "") => writeErr(`${line}\n`),
    };
}

class ExternalCliExitSignal extends Error {
    constructor(code = 0) {
        super(`external CLI exit ${code}`);
        this.code = code;
    }
}

const capturedIoStorage = new AsyncLocalStorage();
let capturedStdioBridgeInstalled = false;

function installCapturedStdioBridge() {
    if (capturedStdioBridgeInstalled) return;
    capturedStdioBridgeInstalled = true;
    const origOut = process.stdout.write.bind(process.stdout);
    const origErr = process.stderr.write.bind(process.stderr);
    const origExit = process.exit.bind(process);
    const wrap = (orig, key) => (chunk, enc, cb) => {
        const io = capturedIoStorage.getStore();
        if (!io) return orig(chunk, enc, cb);
        io[key](Buffer.isBuffer(chunk) ? chunk.toString(typeof enc === "string" ? enc : "utf8") : String(chunk ?? ""));
        if (typeof enc === "function") enc();
        else if (typeof cb === "function") cb();
        return true;
    };
    process.stdout.write = wrap(origOut, "writeOut");
    process.stderr.write = wrap(origErr, "writeErr");
    process.exit = (code = 0) => {
        if (capturedIoStorage.getStore()) throw new ExternalCliExitSignal(Number(code) || 0);
        return origExit(code);
    };
}

async function withCapturedExternalCli(io, fn) {
    if (!io.isCaptured) return fn();
    installCapturedStdioBridge();
    try {
        return await capturedIoStorage.run(io, fn);
    } catch (err) {
        if (err instanceof ExternalCliExitSignal) {
            io.exit(err.code);
            return undefined;
        }
        throw err;
    }
}

function splitTrailingDirFromArg(io, getGlobalDir, arg) {
    const rawList = Array.isArray(arg) ? [...arg] : [arg];
    let dirArg;
    if (rawList.length >= 2) {
        try {
            const absCand = resolve(io.cwd, rawList[rawList.length - 1]);
            if (existsSync(absCand) && statSync(absCand).isDirectory()) {
                if (hasPlexerIndex(absCand) || existsSync(join(absCand, "plexer")) || getGlobalDir())
                    dirArg = rawList.pop();
            }
        } catch {
            /* treat as argument */
        }
    }
    return { rawList, dirArg };
}

export function resolveQueryRootDir(io, getGlobalDir, dir) {
    if (dir !== undefined) {
        const resolved = resolve(io.cwd, dir);
        let isDir = false;
        try {
            isDir = statSync(resolved).isDirectory();
        } catch {
            isDir = false;
        }
        if (!isDir) {
            io.errLine(`✗ directory not found: ${dir}`);
            io.exit(1);
            return resolved;
        }
        return cachedNearestPlexerRoot(resolved, getGlobalDir()).root;
    }
    return cachedNearestPlexerRoot(io.cwd, getGlobalDir()).root;
}

async function refreshGraphBeforeCommand(io, getGlobalDir, dir, opts, { bounded = false, force = false } = {}) {
    if (opts.refresh === false) return;
    const globalDir = getGlobalDir(),
        root = resolve(io.cwd, dir);
    const outDir = contextDirFor(root, globalDir);
    const graphKey = io.checkedGraphs && JSON.stringify([root, outDir]);
    const forceExplicit = Boolean(force);
    if (graphKey && !forceExplicit) {
        if (io.checkedGraphs.has(graphKey)) return;
        const inFlight = io.checkedGraphs._inFlight;
        if (inFlight?.has(graphKey)) {
            await inFlight.get(graphKey);
            return;
        }
    }
    const run = (async () => {
        const [{ readWorkspaceMeta }, { ensureFreshChildren, ensureFreshGraph, refreshNote }] = await Promise.all([
            import("../../context/workspace-path.js"),
            import("../../graph/refresh.js"),
        ]);
        const lockOpt = io.refreshLockWaitMs !== undefined ? { lockWaitMs: io.refreshLockWaitMs } : {};
        const ws = readWorkspaceMeta(root, globalDir);
        if (ws) {
            const note = refreshNote(
                await ensureFreshChildren(root, ws.children, {
                    contextDir: undefined,
                    disabled: false,
                    coldBuild: io.coldBuild,
                    ...lockOpt,
                }),
            );
            if (note) io.errLine(note);
            return;
        }
        // A clean graph can serve subsequent reads in this batch. If changes cannot
        // be bounded, finish the refresh before resolving any more symbols.
        const result = await ensureFreshGraph(root, {
            contextDir: globalDir,
            disabled: false,
            probeDrift: bounded ? io.probeDrift : null,
            coldBuild: io.coldBuild,
            ...lockOpt,
        });
        if (graphKey && (result.refreshed || !result.note)) io.checkedGraphs.add(graphKey);
        const note = refreshNote(result);
        if (note) io.errLine(note);
    })();
    if (graphKey) {
        const inFlight = (io.checkedGraphs._inFlight ??= new Map());
        inFlight.set(graphKey, run);
        try {
            await run;
        } finally {
            if (inFlight.get(graphKey) === run) inFlight.delete(graphKey);
        }
        return;
    }
    await run;
}

/** The source that this session has already printed, by file. */
export async function readSeenSpans(ctx, root) {
    const sessionId = ctx.getSessionId();
    if (!sessionId) return null;
    return (
        (await loadSessionStoreHelpers(root)).readEngineSession(sessionId, { sessionCache: ctx.io.sessionCache })
            .seenSpans ?? null
    );
}

/** A later command in the same session does not repeat source that this one printed. */
export async function rememberShownSource(ctx, root, text, relPrefix) {
    const sessionId = ctx.getSessionId();
    if (!sessionId) return;
    const [{ readEngineSession, saveAgyContext }, { recordShownSource, stampSeenMtime }] = await Promise.all([
        loadSessionStoreHelpers(root),
        import("../../util/spans.js"),
    ]);
    const cache = { sessionCache: ctx.io.sessionCache },
        session = readEngineSession(sessionId, cache);
    const files = recordShownSource((session.seenSpans ??= {}), text, relPrefix);
    for (const file of files) stampSeenMtime(session, file, [root]);
    if (files.length) saveAgyContext(sessionId, session, cache);
}

export function parseChoiceOption(raw, flagName, allowed, ctx) {
    if (raw === undefined || allowed.includes(raw)) return raw;
    ctx.errLine(`✗ ${flagName} must be ${allowed.map((choice) => `"${choice}"`).join(" or ")}, got "${raw}"`);
    ctx.exit(1);
    return undefined;
}

export function parseDepthOption(raw, flagName, ctx) {
    if (raw === undefined) return undefined;
    const depth = parseWalkDepth(raw);
    if (!Number.isNaN(depth)) return depth;
    ctx.errLine(`✗ ${flagName} must be a positive number or "all", got "${raw}"`);
    ctx.exit(1);
    return undefined;
}

export function parseNonNegIntOption(raw, flagName, ctx, min = 0) {
    if (raw === undefined) return undefined;
    const parsed = Number(raw);
    if (!Number.isInteger(parsed) || parsed < min) {
        ctx.errLine(`✗ invalid ${flagName} "${raw}" — expected a ${min >= 1 ? "positive" : "non-negative"} integer`);
        ctx.exit(1);
        return undefined;
    }
    return parsed;
}

export async function invalidateSessionFilesAfterEdit(ctx, files) {
    const relFiles = (files ?? []).filter(Boolean);
    if (relFiles.length === 0) return;
    const { invalidateEditedSpans, normalizeRelFile } = await import("../../util/spans.js");
    const invalidateState = (st) => {
        if (!st || typeof st !== "object") return false;
        let changed = false;
        for (const f of relFiles) {
            if (st.seenSpans && invalidateEditedSpans(st.seenSpans, f, 1)) changed = true;
            const norm = normalizeRelFile(f);
            for (const mapKey of ["seenMtimes", "seenVersions", "fileSliceCounts", "lastFileReadEnd"]) {
                if (st[mapKey] && norm in st[mapKey]) {
                    delete st[mapKey][norm];
                    changed = true;
                }
            }
        }
        return changed;
    };
    const sessionId = ctx.getSessionId();
    if (sessionId) {
        const cached = ctx.io.sessionCache?.get?.(sessionId);
        const cachedChanged = cached ? invalidateState(cached) : false;
        const { readEngineSession, saveAgyContext } = await loadSessionStoreHelpers();
        const st = cached ?? readEngineSession(sessionId, { sessionCache: ctx.io.sessionCache });
        if (invalidateState(st) || cachedChanged) saveAgyContext(sessionId, st, { sessionCache: ctx.io.sessionCache });
    } else if (typeof ctx.io.sessionCache?.values === "function") {
        for (const st of ctx.io.sessionCache.values()) invalidateState(st);
    }
}

export function createCliContext(globalOpts, currentVersion, ioCtx = null, explicitOpts = new Set(), runCliFn = null) {
    const io = createIoContext(ioCtx);
    if (explicitOpts.has("refresh")) io.checkedGraphs?.clear();
    const getGlobalDir = () => globalOpts?.dir;
    const getSessionId = () =>
        globalOpts?.session ||
        io.sessionId ||
        (io.inDaemon ? null : sessionIdFrom(process.env, resolve(io.cwd))) ||
        null;
    const isBlastRepoDir = (candidate) => {
        try {
            const abs = resolve(io.cwd, candidate);
            return (
                statSync(abs).isDirectory() &&
                (Boolean(getGlobalDir()) || hasPlexerIndex(abs) || isAutoBuildableRepo(abs))
            );
        } catch {
            return false;
        }
    };
    return {
        globalOpts,
        explicitOpts,
        runCliFn,
        currentVersion,
        io,
        cwd: io.cwd,
        writeOut: io.writeOut,
        writeErr: io.writeErr,
        outLine: io.outLine,
        errLine: io.errLine,
        exit: io.exit,
        runExternal: (fn) => withCapturedExternalCli(io, fn),
        getGlobalDir,
        getSessionId,
        cliConfig: () => ({ contextDir: getGlobalDir() }),
        splitTrailingDir: (arg) => splitTrailingDirFromArg(io, getGlobalDir, arg),
        queryRoot: (dir) => resolveQueryRootDir(io, getGlobalDir, dir),
        isBlastRepoDir,
        refreshBefore: (dir, opts, refOpts) =>
            refreshGraphBeforeCommand(io, getGlobalDir, dir, opts, { ...refOpts, force: explicitOpts.has("refresh") }),
    };
}
