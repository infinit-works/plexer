import { existsSync, readdirSync, readFileSync, statSync, unlinkSync, writeSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { incomingEdges } from './format.js';
import { loadGraphCached } from '../context/graph-store.js';
import { isBoundaryDir } from '../graph/root.js';
import { agyTempDir, emptyAgySession, readAgyLastRepo, readAgySession, writeAgySession } from './session.js';
import { buildUniqueRepoLabels, findNearestRepoAncestor, resolveAgyWorkspaceDirs } from './agy/multi-workspace.js';
import { isFileLikeNode, tryRealpath } from '../util/fs.js';
import { isSpanCovered, normalizeRelFile, spanRange, unquoteArg } from '../util/spans.js';
import { closeUnclosedFence } from '../util/truncate.js';
import { projectDir } from '../util/state.js';
import { isIgnoredTouchedPath, normalizePromptKey, parseAgyTranscript } from './agy-transcript.js';

export { findNearestRepoAncestor, normalizePromptKey, unquoteArg };

const DEFAULT_PLUGIN_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const sessionJsonByCache = new WeakMap();

export const HOST_KINDS = {
    claude: { id: 'claude', turn0Event: 'UserPromptSubmit', preToolEvent: 'PreToolUse', postToolEvent: 'PostToolUse', defaultPostToolName: '', emptyTurn0: '', emptyPostTool: '', emitOrientationOnTurn0: false },
    gemini: { id: 'gemini', turn0Event: 'BeforeAgent', preToolEvent: 'BeforeTool', postToolEvent: 'AfterTool', defaultPostToolName: '', emptyTurn0: '{}\n', emptyPostTool: '', emitOrientationOnTurn0: true },
    cursor: { id: 'cursor', turn0Event: null, preToolEvent: null, postToolEvent: null, defaultPostToolName: 'afterFileEdit', emptyTurn0: `${JSON.stringify({ continue: true })}\n`, emptyPostTool: '{}\n', emitOrientationOnTurn0: true },
};

const realPosix = (p) => (typeof p === 'string' && p ? tryRealpath(p).replace(/\\/g, '/') : null);

export function isIsolatedBenchDir(dir, envFlags = null) {
    if (typeof dir !== 'string' || !dir) return false;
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
        ?? envFlags?.plexerSessionId ?? envFlags?.sessionId ?? envFlags?.antigravityConversationId ?? envFlags?.claudeSessionId ?? envFlags?.cursorTraceId
        ?? (useEnv ? (process.env.PLEXER_SESSION_ID ?? process.env.ANTIGRAVITY_CONVERSATION_ID ?? process.env.CLAUDE_SESSION_ID ?? process.env.CURSOR_TRACE_ID) : null)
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
    const dir = agyTempDir();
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

const serializeForDirty = (st) => (st && typeof st === 'object' ? JSON.stringify({ ...st, lastPreEditToolAtMs: 0 }) : JSON.stringify(st));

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

export const isInteractiveAgyAppInput = (input) => /(?:^|[\\/])antigravity(?:-ide)?[\\/]/.test(String(input?.transcriptPath || input?.artifactDirectoryPath || ''));

export function fitAgyEphemeral(text, maxChars = 12000) {
    if (!text || text.length <= maxChars) return text;
    let out = String(text);
    const dropLast = (re) => {
        const blocks = [...out.matchAll(re)];
        if (!blocks.length) return false;
        const last = blocks[blocks.length - 1];
        out = `${out.slice(0, last.index)}${out.slice(last.index + last[0].length)}`.trim();
        return true;
    };
    while (out.length > maxChars && (
        dropLast(/\n\n\/\/ [^\n]+\n(?:L?\d+:[^\n]*\n?)+/g)
        || dropLast(/\n\s*\d+\.\s[^\n]+(?:\n(?!\s*\d+\.\s|likely co-edits \/ tests:)[^\n]*)*/g)
        || dropLast(/\n\n## [^\n]+\n[\s\S]*?(?=\n\n## |$)/g)
    ));
    if (out.length <= maxChars) return out;
    return `${closeUnclosedFence(out.slice(0, maxChars - 16).replace(/\s+$/, ''), { dropTrailingFenceThreshold: maxChars * 0.5 })}\n...(truncated)`;
}

export function formatAgyUserMarkdown({ retrievalCount = 0, files = [], coEditCount = 0, blastFile = null, midLoopFile = null, oriented = false, weakScore = null } = {}, { includeSidecarLink = false } = {}) {
    const fl = files.slice(0, 3).map((f) => `\`${basename(f)}\``).join(', ');
    const parts = [
        retrievalCount > 0 && `${retrievalCount} span${retrievalCount === 1 ? '' : 's'}${fl ? ` in ${fl}` : ''}`,
        coEditCount > 0 && `${coEditCount} co-edit pointer${coEditCount === 1 ? '' : 's'}`,
        blastFile && `blast radius for \`${basename(blastFile)}\``,
        midLoopFile && `graph context for \`${basename(midLoopFile)}\``,
        oriented && 'repo orientation',
        weakScore !== null && weakScore < 0.25 && retrievalCount === 0 && 'low lexical match',
    ].filter(Boolean);
    return parts.length ? `[plexer] ${parts.join(' · ')}${includeSidecarLink ? ' · [Graph](sidecar://plexer/viz/?tab=context)' : ''}` : '';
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
    const appDataDir = cid && /^[A-Za-z0-9_.-]+$/.test(cid) ? resolveAgyAppDataDir(input) : null;
    const pbtxtPath = appDataDir ? join(appDataDir, 'annotations', `${cid}.pbtxt`) : null;
    if (!pbtxtPath || !existsSync(pbtxtPath)) return null;
    try {
        const st = statSync(pbtxtPath);
        if (!st.isFile() || st.size > 16384) return null;
        return /\bplan_execute\s*:\s*true\b/i.test(st.size > 0 ? readFileSync(pbtxtPath, 'utf8') : '');
    } catch { return null; }
}
