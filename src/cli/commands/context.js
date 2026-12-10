/**
 * Shared CLI execution context, captured I/O bridge, root resolution, and refresh helpers (`src/cli/commands/context.js`).
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { existsSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { contextDirFor } from "../../context/node-file.js";
import { hasPlexerIndex, isAutoBuildableRepo, nearestPlexerRoot } from "../../graph/root.js";
import { readCurrentVersion } from "../../util/cli-meta.js";

let cachedCliVersion = null;
export const getCliVersion = () => (cachedCliVersion ??= readCurrentVersion(import.meta.url));

const rootLookupCache = new Map();

export function cachedNearestPlexerRoot(dirPath, globalDir) {
    const key = `${resolve(dirPath)}\0${globalDir ?? ""}`;
    const now = Date.now(), hit = rootLookupCache.get(key);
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

const resolveSessionIdFromEnv = (env = process.env) =>
    env.PLEXER_SESSION_ID || env.ANTIGRAVITY_CONVERSATION_ID || env.CLAUDE_SESSION_ID || env.CURSOR_TRACE_ID || null;

export async function loadSessionStoreHelpers() {
    try {
        const mod = await import("../../hooks/agy-context.js");
        if (mod?.readEngineSession && mod?.saveAgyContext) return mod;
    } catch { /* ignore */ }
    return { readEngineSession: () => ({ seenSpans: {} }), saveAgyContext: () => {} };
}

async function triggerBgSyncCompat(root) {
    try {
        const mod = await import("../../hooks/engine/post-tool.js");
        if (typeof mod?.triggerBackgroundSync === "function") mod.triggerBackgroundSync(root);
    } catch { /* non-fatal */ }
}

function createIoContext(ioCtx = null) {
    const writeOut = ioCtx?.writeOut || ((chunk) => process.stdout.write(String(chunk ?? "")));
    const writeErr = ioCtx?.writeErr || ((chunk) => process.stderr.write(String(chunk ?? "")));
    return {
        isCaptured: Boolean(ioCtx?.isCaptured || ioCtx?.writeOut || ioCtx?.writeErr || ioCtx?.exit),
        inDaemon: Boolean(ioCtx?.inDaemon),
        cwd: ioCtx?.cwd || process.cwd(),
        sessionId: ioCtx?.sessionId ?? null,
        sessionCache: ioCtx?.sessionCache ?? null,
        stdinText: typeof ioCtx?.stdinText === "string" ? ioCtx.stdinText : null,
        probeDrift: typeof ioCtx?.probeDrift === "function" ? ioCtx.probeDrift : null,
        antigravityPipeCap: Boolean(ioCtx?.antigravityPipeCap),
        skipIgnoredScan: Boolean(ioCtx?.skipIgnoredScan),
        skipPeelScopes: Boolean(ioCtx?.skipPeelScopes),
        cacheGet: typeof ioCtx?.cacheGet === "function" ? ioCtx.cacheGet : null,
        cacheSet: typeof ioCtx?.cacheSet === "function" ? ioCtx.cacheSet : null,
        speculativeOracle: ioCtx?.speculativeOracle ?? null,
        lspPool: ioCtx?.lspPool ?? null,
        workingCapsule: ioCtx?.workingCapsule ?? null,
        getEditGen: typeof ioCtx?.getEditGen === "function" ? ioCtx.getEditGen : null,
        writeOut, writeErr,
        exit: ioCtx?.exit || ((code = 0) => process.exit(code)),
        outLine: (line = "") => writeOut(`${line}\n`),
        errLine: (line = "") => writeErr(`${line}\n`),
    };
}

class ExternalCliExitSignal extends Error {
    constructor(code = 0) { super(`external CLI exit ${code}`); this.code = code; }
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
        if (typeof enc === "function") enc(); else if (typeof cb === "function") cb();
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
    try { return await capturedIoStorage.run(io, fn); }
    catch (err) {
        if (err instanceof ExternalCliExitSignal) { io.exit(err.code); return undefined; }
        throw err;
    }
}

function splitTrailingDirFromArg(io, getGlobalDir, arg, { requirePlexerDir = true } = {}) {
    const rawList = Array.isArray(arg) ? [...arg] : [arg];
    let dirArg;
    if (rawList.length >= 2) {
        try {
            const absCand = resolve(io.cwd, rawList[rawList.length - 1]);
            if (existsSync(absCand) && statSync(absCand).isDirectory()) {
                const hasIdx = hasPlexerIndex(absCand) || existsSync(join(absCand, "plexer")) || Boolean(getGlobalDir());
                if (hasIdx || (!requirePlexerDir && isAutoBuildableRepo(absCand))) dirArg = rawList.pop();
            }
        } catch { /* treat as argument */ }
    }
    return { rawList, dirArg };
}

export function resolveQueryRootDir(io, getGlobalDir, dir) {
    if (dir !== undefined) {
        const resolved = resolve(io.cwd, dir);
        let isDir = false;
        try { isDir = statSync(resolved).isDirectory(); } catch { isDir = false; }
        if (!isDir) { io.errLine(`✗ directory not found: ${dir}`); io.exit(1); }
        const { root, levels } = cachedNearestPlexerRoot(resolved, getGlobalDir());
        if (levels > 0) io.errLine(`[plexer] no plexer/ in ${dir} — answering from ${root}/plexer`);
        return root;
    }
    const { root, levels } = cachedNearestPlexerRoot(io.cwd, getGlobalDir());
    if (levels > 0) io.errLine(`[plexer] no plexer/ here — answering from ${root}/plexer`);
    return root;
}

function targetsIntersectDrift(root, targetPaths, drift) {
    if (!drift || !targetPaths?.length) return false;
    const dirty = [...(drift.changed ?? []), ...(drift.added ?? [])].map((p) => String(p).replace(/\\/g, "/").replace(/^\.\//, ""));
    if (dirty.length === 0) return false;
    return targetPaths.some((raw) => {
        const spec = String(raw ?? "").trim();
        if (!spec) return false;
        const colonIdx = spec.lastIndexOf(":");
        const filePart = colonIdx > 1 ? spec.slice(0, colonIdx) : spec;
        const norm = (isAbsolute(filePart) ? relative(root, filePart) : filePart).replace(/\\/g, "/").replace(/^\.\//, "");
        return norm && norm !== ".." && !norm.startsWith("../") && !norm.startsWith("..\\") && dirty.some((d) => d === norm || d.endsWith(`/${norm}`));
    });
}

async function runBoundedSingleGraphRefresh(root, globalDir, io, ensureFreshGraph, refreshNote, targetPaths = []) {
    const outDir = contextDirFor(root, globalDir);
    const [{ wiringPath }, { sqliteHasGraph }, { probeDrift, isClean, driftCount }] = await Promise.all([
        import("../../context/node-file.js"), import("../../storage/sqlite-store.js"), import("../../graph/fingerprint.js"),
    ]);
    if (!sqliteHasGraph(outDir) && !existsSync(wiringPath(outDir))) return false;
    const drift = io.probeDrift ? io.probeDrift(root, outDir) : probeDrift(root, outDir);
    if (drift !== null && isClean(drift)) return true;
    const intersects = targetsIntersectDrift(root, targetPaths, drift);
    // Stale-while-revalidate: large drift (>3 files) refreshes asynchronously unless target intersects;
    // even intersecting targets cap foreground wait to 250ms so grep/read never stall 6-19s.
    if (!intersects && (drift === null || driftCount(drift) > 3)) {
        if (!globalDir) void triggerBgSyncCompat(root);
        return true;
    }
    const budgetMs = intersects ? 250 : 150;
    let timedOut = false, timer = null;
    const winner = await Promise.race([
        ensureFreshGraph(root, { contextDir: globalDir, disabled: false }).catch(() => ({ timedOut: true })),
        new Promise((res) => { timer = setTimeout(() => { timedOut = true; res({ timedOut: true }); }, budgetMs); timer.unref?.(); }),
    ]);
    if (timer) clearTimeout(timer);
    if (winner?.timedOut || timedOut) { if (!globalDir) void triggerBgSyncCompat(root); return true; }
    const note = refreshNote(winner);
    if (note) io.errLine(note);
    return true;
}

async function refreshGraphBeforeCommand(io, getGlobalDir, dir, opts, { bounded = false, targetPaths = [] } = {}) {
    if (opts.refresh === false) return;
    const globalDir = getGlobalDir(), root = resolve(io.cwd, dir);
    const [{ readWorkspaceMeta }, { ensureFreshChildren, ensureFreshGraph, refreshNote }] = await Promise.all([
        import("../../context/workspace-path.js"), import("../../graph/refresh.js"),
    ]);
    const ws = readWorkspaceMeta(root, globalDir);
    if (ws) {
        const note = refreshNote(await ensureFreshChildren(root, ws.children, { contextDir: globalDir, disabled: false }));
        if (note) io.errLine(note);
        return;
    }
    if (bounded && await runBoundedSingleGraphRefresh(root, globalDir, io, ensureFreshGraph, refreshNote, targetPaths)) return;
    const note = refreshNote(await ensureFreshGraph(root, { contextDir: globalDir, disabled: false }));
    if (note) io.errLine(note);
}

export function parseNonNegIntOption(raw, flagName, ctx, min = 0) {
    if (raw === undefined) return undefined;
    const parsed = Number(raw);
    if (!Number.isInteger(parsed) || parsed < min) {
        ctx.errLine(`✗ invalid ${flagName} "${raw}" — expected a ${min >= 1 ? "positive" : "non-negative"} integer`);
        ctx.exit(1);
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
            for (const mapKey of ["seenMtimes", "fileSliceCounts", "lastFileReadEnd"]) {
                if (st[mapKey] && norm in st[mapKey]) { delete st[mapKey][norm]; changed = true; }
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
    const getGlobalDir = () => globalOpts?.dir;
    const getSessionId = () => globalOpts?.session || io.sessionId || (io.inDaemon ? null : resolveSessionIdFromEnv()) || null;
    const isBlastRepoDir = (candidate) => {
        try {
            const abs = resolve(io.cwd, candidate);
            return statSync(abs).isDirectory() && (Boolean(getGlobalDir()) || hasPlexerIndex(abs) || isAutoBuildableRepo(abs));
        } catch { return false; }
    };
    return {
        globalOpts, explicitOpts, runCliFn, currentVersion, io,
        cwd: io.cwd, writeOut: io.writeOut, writeErr: io.writeErr, outLine: io.outLine, errLine: io.errLine, exit: io.exit,
        runExternal: (fn) => withCapturedExternalCli(io, fn),
        getGlobalDir, getSessionId, cliConfig: () => ({ contextDir: getGlobalDir() }),
        splitTrailingDir: (arg, opts) => splitTrailingDirFromArg(io, getGlobalDir, arg, opts),
        queryRoot: (dir) => resolveQueryRootDir(io, getGlobalDir, dir),
        isBlastRepoDir,
        refreshBefore: (dir, opts, refOpts) => refreshGraphBeforeCommand(io, getGlobalDir, dir, opts, refOpts),
    };
}
