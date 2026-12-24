import { existsSync, readdirSync, readFileSync, statSync, unlinkSync, writeSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { incomingEdges } from './format.js';
import { loadGraphCached } from '../context/graph-store.js';
import { isBoundaryDir } from '../graph/root.js';
import { agyTempDir, emptyAgySession, readAgyLastRepo, readAgySession, writeAgySession } from './session.js';
import { buildUniqueRepoLabels, findNearestRepoAncestor, resolveAgyWorkspaceDirs } from './agy/workspace-paths.js';
import { loadMiddlewareConfig } from '../config/middleware.js';
import { isFileLikeNode, tryRealpath } from '../util/fs.js';
import { isSpanCovered, normalizeRelFile, spanRange, unquoteArg } from '../util/spans.js';
import { closeUnclosedFence } from '../util/truncate.js';
import { projectDir } from '../util/state.js';
import { isIgnoredTouchedPath, normalizePromptKey, parseAgyTranscript } from './agy-transcript.js';
import { isValidConversationId } from './tool-names.js';

export { findNearestRepoAncestor, normalizePromptKey, unquoteArg };

const ENV_DISABLE_FLAG_PAIRS = [
    ['noExecCompress', 'execCompress'], ['noSyntaxGuard', 'syntaxGuard'], ['noDossier', 'dossier'],
    ['noTurn2Starvation', 'turn2Starvation'], ['noAntiDoublePay', 'antiDoublePayTurn0'], ['noExecCache', 'execCache'],
];

export function resolveHookMiddlewareCfg(repoRoot, opts) {
    const ef = opts?.envFlags;
    const loadOpts = {
        ...(opts?.globalConfigPath ? { globalPath: opts.globalConfigPath } : {}),
        ...(ef?.middlewareEnv ? { env: { ...process.env, ...ef.middlewareEnv } } : {}),
    };
    const cfg = loadMiddlewareConfig(repoRoot || null, Object.keys(loadOpts).length ? loadOpts : undefined);
    if (!ef || typeof ef !== 'object') return cfg;
    for (const [envKey, cfgKey] of ENV_DISABLE_FLAG_PAIRS) if (ef[envKey] === true) cfg[cfgKey] = false;
    for (const key of ['execCompress', 'execCache', 'syntaxGuard', 'dossier', 'turn2Starvation', 'antiDoublePayTurn0', 'terse', 'midLoop', 'exploreGuard']) {
        if (typeof ef[key] === 'boolean') cfg[key] = ef[key];
    }
    const clampInt = (raw, lo, hi) => (raw !== undefined && raw !== null && raw !== '' && Number.isFinite(Number(raw)) ? Math.max(lo, Math.min(hi, Math.floor(Number(raw)))) : null);
    const execMax = clampInt(ef.execMaxBytes, 1500, 32000);
    if (execMax !== null) cfg.execMaxBytes = execMax;
    const cacheTtl = clampInt(ef.execCacheTtlMs, 5000, 300_000);
    if (cacheTtl !== null) cfg.execCacheTtlMs = cacheTtl;
    if (typeof ef.qualityProfile === 'string') {
        const qp = ef.qualityProfile.trim().toLowerCase();
        if (qp === 'compact' || qp === 'default' || qp === 'high') cfg.qualityProfile = qp;
    }
    const editStage1 = clampInt(ef.exploreEditStage1At, 2, 12);
    if (editStage1 !== null) cfg.exploreEditStage1At = editStage1;
    const hubMinCallers = clampInt(ef.postEditHubMinCallers, 1, 20);
    if (hubMinCallers !== null) cfg.postEditHubMinCallers = hubMinCallers;
    return cfg;
}

const DEFAULT_PLUGIN_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const sessionJsonByCache = new WeakMap();

export const HOST_KINDS = {
    claude: { id: 'claude', turn0Event: 'UserPromptSubmit', preToolEvent: 'PreToolUse', postToolEvent: 'PostToolUse', defaultPostToolName: '', emptyTurn0: '', emptyPostTool: '', emitOrientationOnTurn0: false },
    codex: { id: 'codex', turn0Event: 'UserPromptSubmit', preToolEvent: 'PreToolUse', postToolEvent: 'PostToolUse', defaultPostToolName: '', emptyTurn0: '', emptyPostTool: '', emitOrientationOnTurn0: false },
    gemini: { id: 'gemini', turn0Event: 'BeforeAgent', preToolEvent: 'BeforeTool', postToolEvent: 'AfterTool', defaultPostToolName: '', emptyTurn0: '{}\n', emptyPostTool: '', emitOrientationOnTurn0: true },
    cursor: { id: 'cursor', turn0Event: null, preToolEvent: null, postToolEvent: null, defaultPostToolName: 'afterFileEdit', emptyTurn0: `${JSON.stringify({ continue: true })}\n`, emptyPostTool: '{}\n', emitOrientationOnTurn0: true },
};

const realPosix = (p) => (typeof p === 'string' && p ? tryRealpath(p).replace(/\\/g, '/') : null);

export function isIsolatedBenchDir(_dir, envFlags = null) {
    return envFlags?.disableHooks !== undefined
        ? Boolean(envFlags.disableHooks)
        : ((!envFlags || typeof envFlags !== 'object') && (process.env.PLEXER_DISABLE_HOOKS === '1' || process.env.PLEXER_DISABLED === '1'));
}

export function resolveHostProjectDir(input, envFlags = null) {
    const useEnv = !envFlags || typeof envFlags !== 'object';
    const candidates = [
        input?.cwd, input?.projectDir, input?.workspace_roots?.[0], input?.workspacePaths?.[0],
        envFlags?.codexProjectDir, envFlags?.geminiProjectDir, envFlags?.claudeProjectDir, envFlags?.cursorProjectDir, envFlags?.antigravityProjectDir,
        ...(useEnv ? [process.env.CODEX_PROJECT_DIR, process.env.GEMINI_PROJECT_DIR, process.env.CLAUDE_PROJECT_DIR, process.env.CURSOR_PROJECT_DIR, process.env.ANTIGRAVITY_PROJECT_DIR] : []),
    ];
    return candidates.find((c) => typeof c === 'string' && c.trim())?.trim() || envFlags?.callerCwd || (useEnv ? projectDir() : process.cwd());
}

export function resolveHostSessionId(input, envFlags = null) {
    const useEnv = !envFlags || typeof envFlags !== 'object';
    const raw = input?.conversationId ?? input?.conversation_id ?? input?.session_id ?? input?.sessionId ?? input?.trace_id
        ?? envFlags?.plexerSessionId ?? envFlags?.sessionId ?? envFlags?.antigravityConversationId ?? envFlags?.claudeSessionId ?? envFlags?.codexThreadId ?? envFlags?.codexSessionId ?? envFlags?.cursorTraceId
        ?? (useEnv ? (process.env.PLEXER_SESSION_ID ?? process.env.ANTIGRAVITY_CONVERSATION_ID ?? process.env.CLAUDE_CODE_SESSION_ID ?? process.env.CLAUDE_SESSION_ID ?? process.env.CODEX_THREAD_ID ?? process.env.CODEX_SESSION_ID ?? process.env.CURSOR_TRACE_ID) : null)
        ?? 'default';
    return String(raw || 'default').replace(/[^A-Za-z0-9_.-]/g, '_');
}

export function emitHookPayload(payloadStr, opts = {}) {
    if (!opts.captureStdout) {
        const buf = Buffer.from(payloadStr, 'utf8');
        for (let off = 0; off < buf.length;) {
            try { off += writeSync(1, buf, off, buf.length - off); }
            catch (err) { if (err?.code === 'EAGAIN' || err?.code === 'EINTR') continue; break; }
        }
    }
    return payloadStr;
}

export function resolveAgyRepoDir(input, sessionState, opts = {}) {
    const wsRoot = input?.workspacePaths?.[0] || null;
    const touched = sessionState?.lastTouchedPath && !isIgnoredTouchedPath(sessionState.lastTouchedPath, wsRoot) ? sessionState.lastTouchedPath : null;
    const useEnvPlugin = !opts.envFlags || typeof opts.envFlags !== 'object';
    const realPlugin = realPosix(opts.pluginRoot || opts.envFlags?.pluginRoot || (useEnvPlugin ? process.env.PLUGIN_ROOT : null) || DEFAULT_PLUGIN_ROOT);
    const rawCallerCwd = opts.callerCwd ?? opts.envFlags?.callerCwd ?? process.cwd();
    const insidePlugin = (r) => Boolean(r && realPlugin && (r === realPlugin || r.startsWith(`${realPlugin}/`)));
    const callerCwd = insidePlugin(realPosix(rawCallerCwd)) && !insidePlugin(realPosix(wsRoot)) ? null : rawCallerCwd;
    const emptyWs = Array.isArray(input?.workspacePaths) && input.workspacePaths.length === 0;
    const candidates = emptyWs
        ? [touched, input?.cwd].filter(Boolean)
        : [touched, input?.cwd, wsRoot, callerCwd, ...(wsRoot && existsSync(wsRoot) ? [] : [readAgyLastRepo()])].filter(Boolean);
    for (const c of candidates) { const hit = findNearestRepoAncestor(c); if (hit) return hit; }
    if (emptyWs) return input?.cwd && !isBoundaryDir(input.cwd) ? input.cwd : null;
    return wsRoot || input?.cwd || callerCwd || process.cwd();
}

export function activeWorkspaceDirs(input, agyState, primaryDir, opts = {}) {
    const dirs = resolveAgyWorkspaceDirs(input, agyState, opts);
    if (primaryDir && !dirs.some((d) => resolve(d) === resolve(primaryDir))) dirs.unshift(resolve(primaryDir));
    return dirs.length ? dirs : (primaryDir ? [resolve(primaryDir)] : []);
}

export function resolveToolTargetPath(input) {
    const args = input?.toolCall?.args ?? input?.tool_input ?? input?.args ?? {};
    return unquoteArg(args?.Path ?? args?.AbsolutePath ?? args?.TargetFile ?? args?.file_path ?? args?.path ?? args?.Cwd ?? '');
}

export function isEarlyIsolatedBenchCall(input, opts = {}) {
    const tp = resolveToolTargetPath(input);
    return [input?.cwd, input?.toolCall?.args?.Cwd, tp, (!tp && !input?.cwd) ? (input?.workspacePaths?.[0] || null) : null]
        .filter(Boolean).some((c) => isIsolatedBenchDir(c, opts.envFlags));
}

export function labelPrefixForRepo(workspaceDirs, repoRoot) {
    if (workspaceDirs.length <= 1) return '';
    const labels = buildUniqueRepoLabels(workspaceDirs);
    const idx = workspaceDirs.findIndex((d) => resolve(d) === resolve(repoRoot));
    const lbl = idx >= 0 ? labels[idx] : labels[0];
    return lbl ? `${lbl}/` : '';
}

export function pruneStaleAgySessions() {
    const dir = agyTempDir({ create: false });
    if (!existsSync(dir)) return;
    const cutoff = Date.now() - 14 * 24 * 60 * 60 * 1000;
    let entries;
    try { entries = readdirSync(dir); } catch (err) { if (err?.code === 'ENOENT' || err?.code === 'EACCES') return; throw err; }
    for (const f of entries) {
        if (!f.endsWith('.json')) continue;
        const fp = join(dir, f), st = statSync(fp, { throwIfNoEntry: false });
        if (!st || st.mtimeMs >= cutoff) continue;
        try { unlinkSync(fp); } catch (err) { if (err?.code !== 'ENOENT') throw err; }
    }
}

const serializeForDirty = (st) => JSON.stringify(st);

function recordSessionCacheJson(cache, sid, state) {
    if (!cache) return;
    const bySid = sessionJsonByCache.get(cache) ?? sessionJsonByCache.set(cache, new Map()).get(cache);
    if (bySid.size >= 256 && !bySid.has(sid)) bySid.clear();
    bySid.set(sid, serializeForDirty(state));
}

export function readEngineSession(sid, opts = {}) {
    if (opts.sessionStore) return opts.sessionStore.get(sid) ?? emptyAgySession();
    if (opts.sessionCache?.has(sid)) return opts.sessionCache.get(sid);
    const loaded = readAgySession(sid);
    if (opts.sessionCache) { opts.sessionCache.set(sid, loaded); recordSessionCacheJson(opts.sessionCache, sid, loaded); }
    return loaded;
}

export function loadAgyContext(input, opts = {}) {
    const sid = resolveHostSessionId(input, opts.envFlags);
    const agyState = readEngineSession(sid, opts);
    if (input?.transcriptPath && !(opts.skipTranscriptParse && (agyState?.transcriptOffset ?? 0) > 0 && !input?.forceTranscriptParse)) {
        parseAgyTranscript(input.transcriptPath, agyState);
    }
    return { sid, agyState, dir: resolveAgyRepoDir(input, agyState, opts) };
}

export function saveAgyContext(sid, agyState, opts = {}) {
    if (agyState && typeof agyState === 'object' && '_dirtyTranscriptOffset' in agyState) agyState._dirtyTranscriptOffset = false;
    if (opts.sessionStore) { opts.sessionStore.set(sid, agyState); return; }
    if (opts.sessionCache) {
        opts.sessionCache.set(sid, agyState);
        if (opts.sessionCache._deferDiskWrite) return;
        const bySid = sessionJsonByCache.get(opts.sessionCache);
        const nextJson = serializeForDirty(agyState);
        if (bySid?.get(sid) === nextJson) return;
        writeAgySession(sid, agyState);
        recordSessionCacheJson(opts.sessionCache, sid, agyState);
        return;
    }
    writeAgySession(sid, agyState);
}

export function buildMidLoopHint(repoRoot, ctxDir, relFile, opts = {}) {
    if (!repoRoot || !ctxDir || !relFile || !existsSync(ctxDir)) return null;
    let graph;
    try {
        graph = typeof opts.getGraph === 'function' ? opts.getGraph(repoRoot) : loadGraphCached(ctxDir);
    } catch (err) {
        if (!err || typeof err !== 'object' || (!('code' in err) && !(err instanceof SyntaxError))) throw err;
        return null;
    }
    if (!graph) return null;
    const byId = graph._byId ?? new Map((graph.nodes ?? []).map((n) => [n.id, n]));
    const callers = [...new Set((incomingEdges(graph, resolve(repoRoot, relFile), repoRoot) ?? [])
        .map((e) => byId.get(e.source))
        .filter((src) => src && src.kind !== 'doc' && !/\.(?:md|mdx|txt|rst|adoc)$/i.test(String(src.path || src.name || '')))
        .map((src) => src.name || src.path || '')
        .filter(Boolean))].slice(0, 6);
    const pathNodes = graph._nodesByPath?.get(relFile) ?? (graph.nodes ?? []).filter((n) => n.path === relFile);
    const fileNode = pathNodes.find((n) => isFileLikeNode(n));
    const totalLines = Number(fileNode?.lines ?? fileNode?.lineCount ?? spanRange(fileNode?.span)?.end ?? 0);
    const norm = normalizeRelFile(relFile), effEnd = Math.max(1, totalLines - 1), seen = opts.seenSpans;
    const fullSeen = Boolean(seen && totalLines > 0 && (isSpanCovered(seen, norm, 1, effEnd, 0.85) || (opts.spanKey && isSpanCovered(seen, opts.spanKey, 1, effEnd, 0.85))
        || Object.keys(seen).some((k) => normalizeRelFile(k).endsWith(`/${norm}`) && isSpanCovered(seen, k, 1, effEnd, 0.85))));
    const syms = fullSeen ? [] : pathNodes.filter((n) => !isFileLikeNode(n)).slice(0, 5).map((n) => `${n.name}(${n.span || ''})`);
    const parts = [...(callers.length ? [`callers: ${callers.join(', ')}`] : []), ...(syms.length ? [`symbols: ${syms.join(', ')}`] : [])];
    if (!parts.length) return null;
    const msg = `[plexer] graph context for ${relFile}: ${parts.join(' | ')}`;
    return Buffer.byteLength(msg, 'utf8') > 600 ? `${msg.slice(0, 585)}...` : msg;
}

const RETRIEVAL_SECTION = /^\[plexer\] (?:targets|context|retrieved context|pointers|plan targets|candidate map)\b.*:$/;

// Remove whole retrieval entries, never the linked artifacts or warnings
// that follow them. Numbered lines inside source fences are data.
function fitRetrievalEntries(text, limit) {
    const lines = text.split('\n');
    const entries = [];
    let fenceChar = null, fenceLen = 0, inRetrieval = false, active = null;
    for (const [i, line] of lines.entries()) {
        const fm = /^\s*(`{3,}|~{3,})(.*)$/.exec(line);
        if (fm) {
            if (!fenceChar) {
                fenceChar = fm[1][0];
                fenceLen = fm[1].length;
            } else if (fm[1][0] === fenceChar && fm[1].length >= fenceLen && fm[2].trim() === '') {
                fenceChar = null;
                fenceLen = 0;
            }
        } else if (!fenceChar && inRetrieval && /^\s*\d+\.\s/.test(line)) {
            active = { start: i, end: i };
            entries.push(active);
        } else if (!fenceChar && /^\S/.test(line)) {
            active = null;
            inRetrieval = RETRIEVAL_SECTION.test(line);
        }
        if (active) active.end = i + 1;
    }
    let size = text.length;
    for (let i = entries.length - 1; i >= 0 && size > limit; i--) {
        const { start, end } = entries[i];
        for (let j = start; j < end; j++) {
            size -= lines[j].length + 1;
            lines[j] = null;
        }
        if (start && RETRIEVAL_SECTION.test(lines[start - 1])) {
            size -= lines[start - 1].length + 1;
            lines[start - 1] = null;
        }
    }
    return lines.filter((line) => line !== null).join('\n').trim();
}

export function fitAgyEphemeral(text, maxChars = 12000) {
    if (maxChars <= 0) return '';
    if (!text || text.length <= maxChars) return text;
    const out = fitRetrievalEntries(String(text), maxChars);
    if (out && out.length <= maxChars) return out;
    const suffix = '\n...(truncated)';
    const room = maxChars - suffix.length - 4;
    if (room < 1) return '…';
    const prefix = (out || text).slice(0, room).replace(/[\uD800-\uDBFF]$/, '').trimEnd();
    const safe = prefix.replace(/^(\s*\d+\. [^\n]*?:L\d+(?:-L?\d+)?) \(complete\)/gm, '$1');
    return closeUnclosedFence(safe, { dropTrailingFenceThreshold: maxChars * 0.5 }) + suffix;
}

export function fitTurnContext(state, text, limit) {
    const fitted = fitAgyEphemeral(text, limit);
    if (fitted !== text && state.injectedPointers?.length) {
        const headers = (value) => value.split('\n').filter((line) => /^\s*\d+\. /.test(line));
        const kept = new Set(headers(fitted));
        const removed = headers(text).filter((line) => !kept.has(line));
        state.injectedPointers = state.injectedPointers.filter((ptr) => {
            const needle = ` ${ptr.split(',')[0].trim()} `;
            return !removed.some((line) => (line + ' ').includes(needle));
        });
    }
    return fitted;
}

function resolveAgyAppDataDir(input) {
    const art = typeof input?.artifactDirectoryPath === 'string' ? input.artifactDirectoryPath.trim() : '';
    if (art && basename(dirname(resolve(art))) === 'brain') return dirname(dirname(resolve(art)));
    const tx = typeof input?.transcriptPath === 'string' ? input.transcriptPath.trim() : '';
    if (tx) { const c = resolve(tx, '..', '..', '..', '..', '..'); if (existsSync(join(c, 'brain'))) return c; }
    return null;
}

export function readAgyPlanExecuteFlag(input) {
    const cid = String(input?.conversationId ?? input?.conversation_id ?? '').trim();
    const appDataDir = isValidConversationId(cid) ? resolveAgyAppDataDir(input) : null;
    const pbtxtPath = appDataDir ? join(appDataDir, 'annotations', `${cid}.pbtxt`) : null;
    if (!pbtxtPath || !existsSync(pbtxtPath)) return null;
    try {
        const st = statSync(pbtxtPath);
        if (!st.isFile() || st.size > 16384) return null;
        return /\bplan_execute\s*:\s*true\b/i.test(st.size > 0 ? readFileSync(pbtxtPath, 'utf8') : '');
    } catch { return null; }
}
