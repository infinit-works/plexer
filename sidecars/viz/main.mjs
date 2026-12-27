import { existsSync, readFileSync } from 'node:fs';
import { basename, delimiter, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { computeStats, readStats } from '../../src/util/state.js';
import { readWiring } from '../../src/context/graph-store.js';
import { hasPlexerIndex, nearestPlexerRoot } from '../../src/graph/root.js';
import { isFileLikeNode, isWithinRoot, tryLstatSync, tryRealpath, tryStatSync, tryUnlinkSync } from '../../src/util/fs.js';
import { contextDirFor, fileUriToPath } from '../../src/util/paths.js';
import {
    buildVizHealthPayload,
    getCachedCodeGraphPayload,
    getCachedTreemapDataPayload,
    readJailedSourceExcerpt,
} from '../../src/viz/serve.js';
import { VIEWER_ESM_ORDER } from '../../src/viz/viewer-assets.js';
import { loadGraphCached } from '../../src/context/graph-store.js';
import { readAgySession, readAgyLastRepo } from '../../src/hooks/session.js';
import { resolveAgyWorkspaceDirs } from '../../src/hooks/agy/workspace-paths.js';
import { buildAgyContextGraph, computeSidecarRev } from '../../src/hooks/agy/context-graph.js';

const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const VIEWER_DIR = resolve(PACKAGE_ROOT, 'src', 'viewer');

const VALID_SID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const sanitizeSid = (raw) => {
    const s = String(raw ?? '').trim();
    return VALID_SID_RE.test(s) ? s : '';
};

function parseMultiWorkspaceRawValue(rawMulti) {
    if (typeof rawMulti !== 'string') return [];
    const trimmed = rawMulti.trim();
    if (!trimmed) return [];
    if (trimmed.includes(',') && existsSync(trimmed)) return [trimmed];
    const splitRe = delimiter === ':' ? /[,\n]|(?<!\bfile):(?!\/\/)/ : /[,\n;]/;
    if (trimmed.startsWith('[')) {
        try {
            const arr = JSON.parse(trimmed);
            if (Array.isArray(arr)) return arr.filter((item) => typeof item === 'string');
        } catch {
            return trimmed.split(splitRe);
        }
    }
    return trimmed.split(splitRe);
}

export function parseEnvWorkspacePaths(env = {}) {
    const out = [];
    const seen = new Set();
    const candidates = parseMultiWorkspaceRawValue(env?.ANTIGRAVITY_WORKSPACE_PATHS);
    if (env?.ANTIGRAVITY_PROJECT_DIR) candidates.push(env.ANTIGRAVITY_PROJECT_DIR);
    for (const rawPath of candidates) {
        const trimmed = String(rawPath ?? '').trim();
        if (!trimmed || seen.has(trimmed)) continue;
        seen.add(trimmed);
        out.push(trimmed);
    }
    return out;
}

function collectActiveWorkspaceRoots({ sessionId, env = {} } = {}) {
    const candidates = [...parseEnvWorkspacePaths(env)];
    const sess = sessionId ? readAgySession(sessionId) : null;
    if (Array.isArray(sess?.workspaceIndexedDirs))
        candidates.push(...sess.workspaceIndexedDirs);
    if (sess?.lastTouchedPath)
        candidates.push(sess.lastTouchedPath);
    const cleaned = candidates.map((c) => fileUriToPath(c)).filter(Boolean);
    if (cleaned.length === 0)
        return [];
    return resolveAgyWorkspaceDirs({ workspacePaths: cleaned });
}

export function resolveSidecarRepo(wsUri, sessionId = null, fallbackWsUri = null) {
    if (wsUri) {
        const p = fileUriToPath(wsUri);
        if (p) {
            const { root } = nearestPlexerRoot(resolve(p));
            return root;
        }
    }
    const sess = sessionId ? readAgySession(sessionId) : null;
    if (sess?.lastTouchedPath) {
        const touched = resolve(sess.lastTouchedPath);
        const startDir = tryStatSync(touched)?.isDirectory() ? touched : dirname(touched);
        const { root } = nearestPlexerRoot(startDir);
        if (hasPlexerIndex(root))
            return root;
    }
    const candidate = readAgyLastRepo() || fileUriToPath(fallbackWsUri) || process.cwd();
    const { root } = nearestPlexerRoot(resolve(candidate));
    return root;
}

export function buildSidecarSummary(repoDir, sessionId) {
    const root = resolve(repoDir || process.cwd());
    const indexed = hasPlexerIndex(root);
    const ctxDir = contextDirFor(root);
    const stats = indexed ? (readStats(root) ?? computeStats(readWiring(root) ?? {})) : null;
    const health = indexed ? buildVizHealthPayload(ctxDir) : null;
    const session = sessionId ? readAgySession(sessionId) : null;

    let hotspots = [];
    if (indexed) {
        try {
            const g = loadGraphCached(ctxDir);
            const inDeg = new Map();
            for (const e of g?.edges ?? [])
                inDeg.set(e.target, (inDeg.get(e.target) || 0) + 1);
            hotspots = (g?.nodes ?? [])
                .filter((n) => !isFileLikeNode(n) && n.name)
                .map((n) => ({ name: n.name, kind: n.kind, path: n.path, span: n.span, fanIn: inDeg.get(n.id) || 0 }))
                .sort((a, b) => b.fanIn - a.fanIn)
                .slice(0, 12);
        } catch {
            hotspots = [];
        }
    }

    return {
        repo: root,
        repoName: basename(root),
        indexed,
        stats,
        health: health ? { openCount: health.open_count, scores: health.scores } : null,
        session: session
            ? {
                seenFiles: Object.keys(session.seenSpans ?? {}),
                emittedBlastFiles: session.emittedBlastFiles ?? [],
                lastReadRelFile: session.lastReadRelFile ?? null,
            }
            : null,
        hotspots,
    };
}

function makeResponse(ResponseClass, body, opts) {
    if (ResponseClass)
        return new ResponseClass(body, opts);
    return { body, ...opts };
}

function injectPreloadScript(html) {
    if (html.includes('/preload.js'))
        return html;
    if (html.includes('</head>'))
        return html.replace('</head>', '  <script src="/preload.js"></script>\n</head>');
    return `<script src="/preload.js"></script>\n${html}`;
}

function resolveScopedRepoRoot(realReq, matchingRoot) {
    let start = realReq;
    const st = tryStatSync(realReq);
    if (st && !st.isDirectory()) {
        start = dirname(realReq);
    }
    let cur = start;
    while (isWithinRoot(cur, matchingRoot)) {
        if (hasPlexerIndex(cur)) return cur;
        if (cur === matchingRoot) break;
        const up = dirname(cur);
        if (up === cur) break;
        cur = up;
    }
    const nearest = tryRealpath(nearestPlexerRoot(start).root);
    if (isWithinRoot(nearest, matchingRoot)) return nearest;
    return matchingRoot;
}

function authorizeSidecarRepo(data, { allowedRoots, strictWs, hostEnv, envSid, sid }) {
    const hasExplicitScope = strictWs || Array.isArray(allowedRoots);
    const authSid = strictWs ? envSid : sid;
    const rawRoots = Array.isArray(allowedRoots)
        ? allowedRoots.map(fileUriToPath).filter(Boolean)
        : collectActiveWorkspaceRoots({ sessionId: authSid, env: hostEnv });
    const roots = [...new Set(rawRoots.map((r) => tryRealpath(resolve(r))))];
    if (strictWs && !Array.isArray(allowedRoots) && roots.length === 0) {
        const startup = resolveSidecarRepo(null, envSid, null);
        if (startup) roots.push(tryRealpath(resolve(startup)));
    }
    if (data?.ws && (hasExplicitScope || roots.length > 0)) {
        const requested = fileUriToPath(data.ws);
        if (!requested) return { ok: false };
        const realReq = tryRealpath(resolve(requested));
        const matchingRoot = roots.find((root) => isWithinRoot(realReq, root));
        if (!matchingRoot) return { ok: false };
        return { ok: true, repo: resolveScopedRepoRoot(realReq, matchingRoot) };
    }
    if (hasExplicitScope) {
        if (roots.length === 0) return { ok: false };
        const candidate = tryRealpath(resolveSidecarRepo(null, envSid, null));
        const matchingRoot = roots.find((root) => isWithinRoot(candidate, root));
        return { ok: true, repo: matchingRoot ? resolveScopedRepoRoot(candidate, matchingRoot) : roots[0] };
    }
    const fallback = resolveSidecarRepo(data?.ws, sid, data?.fallback_ws);
    if (roots.length > 0 && !roots.some((root) => isWithinRoot(tryRealpath(fallback), root))) {
        return { ok: true, repo: roots[0] };
    }
    return { ok: true, repo: fallback };
}

// Allow auxiliary-pane webview ancestors while keeping scripts, base URI, and object loads locked down.
const PAGE_CSP =
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-src 'self'; frame-ancestors 'self' vscode-webview: http://127.0.0.1:* http://localhost:* https://*.vscode-cdn.net";

function createViewerAssetReader(viewerDir) {
    const staticCache = new Map();
    return (name) => {
        const full = resolve(viewerDir, name);
        const st = tryStatSync(full);
        const mtimeMs = st ? st.mtimeMs : 0;
        const size = st ? st.size : 0;
        const hit = staticCache.get(name);
        if (hit && hit.mtimeMs === mtimeMs && hit.size === size) return hit;
        const body = readFileSync(full, 'utf8');
        const etag = `"sv-${Math.round(mtimeMs).toString(36)}-${size.toString(36)}"`;
        const entry = { body, mtimeMs, size, etag };
        staticCache.set(name, entry);
        return entry;
    };
}

function buildSidecarPages(ResponseClass, readViewerAsset, baseSecHeaders) {
    const serveAsset = (name, contentType, transform = null, extraHeaders = null) => () => {
        const asset = readViewerAsset(name);
        const body = transform ? transform(asset.body) : asset.body;
        return makeResponse(ResponseClass, body, {
            contentType,
            status: 200,
            headers: { ...baseSecHeaders, ...(extraHeaders ?? {}), etag: asset.etag, 'cache-control': 'no-cache' },
        });
    };
    const serveIndex = serveAsset('index.html', 'text/html; charset=utf-8', injectPreloadScript, {
        'content-security-policy': PAGE_CSP,
    });
    const pages = {
        '/': serveIndex,
        '/index.html': serveIndex,
        '/style.css': serveAsset('style.css', 'text/css; charset=utf-8'),
    };
    for (const assetName of VIEWER_ESM_ORDER) {
        pages[`/${assetName}`] = serveAsset(assetName, 'text/javascript; charset=utf-8');
    }
    return pages;
}

function jsonApiResponse(ResponseClass, body, { status = 200, etag = null, noCache = false, gzip = false } = {}) {
    const headers = {};
    if (etag) headers.etag = etag;
    if (noCache) headers['cache-control'] = 'no-cache';
    if (gzip) {
        headers['content-encoding'] = 'gzip';
        headers.vary = 'Accept-Encoding';
    }
    const payload = gzip ? body : (typeof body === 'string' ? body : JSON.stringify(body));
    return makeResponse(ResponseClass, payload, {
        contentType: 'application/json; charset=utf-8',
        status,
        headers: Object.keys(headers).length ? headers : undefined,
    });
}

function readHeaderCaseInsensitive(headers, name) {
    if (!headers) return '';
    if (typeof headers.get === 'function') return String(headers.get(name) ?? '');
    const lower = name.toLowerCase();
    for (const [k, v] of Object.entries(headers)) {
        if (k.toLowerCase() === lower) return Array.isArray(v) ? v.join(', ') : String(v ?? '');
    }
    return '';
}

function etagMatchesHeader(rawHeader, etag) {
    const raw = String(rawHeader || '').trim();
    if (!raw || !etag) return false;
    return raw === '*' || raw.split(',').some((p) => p.trim().replace(/^W\//, '') === etag);
}

function readIfNoneMatch(data, req) {
    return readHeaderCaseInsensitive(req?.headers, 'if-none-match')
        || readHeaderCaseInsensitive(data?.headers, 'if-none-match')
        || (typeof data?.ifNoneMatch === 'string' ? data.ifNoneMatch : '')
        || (typeof data?.['if-none-match'] === 'string' ? data['if-none-match'] : '');
}

function notModifiedResponse(ResponseClass, etag) {
    const body = ResponseClass && ResponseClass === globalThis.Response ? null : '';
    return makeResponse(ResponseClass, body, {
        contentType: 'application/json; charset=utf-8',
        status: 304,
        headers: { etag, 'cache-control': 'no-cache' },
    });
}

function wantsGzip(data, req) {
    const ae = readHeaderCaseInsensitive(req?.headers, 'accept-encoding')
        || readHeaderCaseInsensitive(data?.headers, 'accept-encoding');
    return /\bgzip\b/i.test(ae);
}

function buildCodeGraphApiResponse(ResponseClass, repo, data, req) {
    const cached = getCachedCodeGraphPayload(contextDirFor(repo), repo);
    if (!cached) return jsonApiResponse(ResponseClass, { nodes: [], edges: [] }, { noCache: true });
    if (cached.etag && etagMatchesHeader(readIfNoneMatch(data, req), cached.etag)) {
        return notModifiedResponse(ResponseClass, cached.etag);
    }
    const useGzip = Boolean(ResponseClass) && wantsGzip(data, req) && Boolean(cached.gzip);
    return jsonApiResponse(ResponseClass, useGzip ? cached.gzip : cached.json, { etag: cached.etag, noCache: true, gzip: useGzip });
}

function buildSourceApiResponse(ResponseClass, repo, data) {
    const { status, body } = readJailedSourceExcerpt(repo, tryRealpath(repo), contextDirFor(repo), {
        relPath: data?.path ?? '',
        spanParam: data?.span ?? '',
        full: data?.full === '1' || data?.full === true,
    });
    return jsonApiResponse(ResponseClass, body, { status });
}

function buildTreemapDataApiResponse(ResponseClass, repo, data, req) {
    const cached = hasPlexerIndex(repo) ? getCachedTreemapDataPayload(repo, contextDirFor(repo)) : null;
    if (!cached?.json) return jsonApiResponse(ResponseClass, { error: 'treemap unavailable — build index first' }, { status: 404 });
    if (cached.etag && etagMatchesHeader(readIfNoneMatch(data, req), cached.etag)) {
        return notModifiedResponse(ResponseClass, cached.etag);
    }
    const useGzip = Boolean(ResponseClass) && wantsGzip(data, req) && Boolean(cached.gzip);
    return jsonApiResponse(ResponseClass, useGzip ? cached.gzip : cached.json, { etag: cached.etag, noCache: true, gzip: useGzip });
}

function buildSidecarApis({ ResponseClass, authorizeRepoOf, sessionIdOf, forbiddenResponse, appDataDirs }) {
    const withAuth = (handler) => (data, req) => {
        const auth = authorizeRepoOf(data);
        if (!auth.ok) return forbiddenResponse();
        return handler(auth.repo, data, req);
    };
    return {
        '/api/rev': withAuth((repo, data) => ({
            rev: computeSidecarRev({ repoRoot: repo, sid: sessionIdOf(data), appDataDirs }),
            repo,
        })),
        '/api/code-graph': withAuth((repo, data, req) => buildCodeGraphApiResponse(ResponseClass, repo, data, req)),
        '/api/context-graph': withAuth((repo, data) =>
            buildAgyContextGraph({ repoRoot: repo, sid: sessionIdOf(data), appDataDirs })),
        '/api/health': withAuth((repo) =>
            buildVizHealthPayload(contextDirFor(repo)) ?? { open_count: 0, by_file: {}, scores: null }),
        '/api/source': withAuth((repo, data) => buildSourceApiResponse(ResponseClass, repo, data)),
        '/api/treemap-data': withAuth((repo, data, req) => buildTreemapDataApiResponse(ResponseClass, repo, data, req)),
    };
}

/**
 * Pure route builder used by both `SidecarApp` in `runMain()` and unit tests.
 */
export function createSidecarHandlers({
    ResponseClass,
    viewerDir = VIEWER_DIR,
    appDataDirs,
    allowedRoots,
    strictWs = false,
    env = null,
} = {}) {
    const readViewerAsset = createViewerAssetReader(viewerDir);
    const hostEnv = env ?? {};
    const hasPinnedRoots = Array.isArray(allowedRoots);
    const envSid = () => sanitizeSid(hostEnv.ANTIGRAVITY_CONVERSATION_ID);
    const sessionIdOf = (data) => ((hasPinnedRoots || strictWs) ? envSid() : (sanitizeSid(data?.sid) || envSid()));
    const authorizeRepoOf = (data) => authorizeSidecarRepo(data, {
        allowedRoots,
        strictWs,
        hostEnv,
        envSid: envSid(),
        sid: sessionIdOf(data),
    });
    const baseSecHeaders = { 'x-content-type-options': 'nosniff' };
    const forbiddenResponse = () => makeResponse(
        ResponseClass,
        JSON.stringify({ error: 'workspace outside active scope' }),
        { contentType: 'application/json; charset=utf-8', status: 403, headers: baseSecHeaders },
    );

    return {
        pages: buildSidecarPages(ResponseClass, readViewerAsset, baseSecHeaders),
        apis: buildSidecarApis({ ResponseClass, authorizeRepoOf, sessionIdOf, forbiddenResponse, appDataDirs }),
    };
}

function readOwnedSocketIdentity(daemon) {
    if (typeof daemon?.socketDev === 'number' && typeof daemon?.socketIno === 'number') {
        return { dev: daemon.socketDev, ino: daemon.socketIno };
    }
    if (typeof daemon?.socketStat?.dev === 'number' && typeof daemon?.socketStat?.ino === 'number') {
        return { dev: daemon.socketStat.dev, ino: daemon.socketStat.ino };
    }
    const sock = daemon?.socketPath;
    if (!sock || process.platform === 'win32' || sock.startsWith('\\\\.\\pipe\\')) {
        return null;
    }
    const st = tryLstatSync(sock);
    return st ? { dev: st.dev, ino: st.ino } : null;
}

export function attachDaemonShutdownHooks(daemon, proc = process) {
    if (!daemon || daemon.alreadyRunning) return async () => {};
    const ownedSocket = readOwnedSocketIdentity(daemon);
    let closedAsync = false;
    const cleanupSync = () => {
        const socketPath = daemon.socketPath;
        if (daemon.draining || !socketPath || process.platform === 'win32' || socketPath.startsWith('\\\\.\\pipe\\')) {
            return;
        }
        if (!ownedSocket) return;
        const cur = tryLstatSync(socketPath);
        if (!cur || cur.dev !== ownedSocket.dev || cur.ino !== ownedSocket.ino) return;
        tryUnlinkSync(socketPath);
    };
    const cleanupAsync = async () => {
        if (!closedAsync) {
            closedAsync = true;
            try {
                await daemon.close?.();
            } catch (err) {
                if (process.env.PLEXER_DEBUG) {
                    process.stderr.write(`[plexer-viz] daemon close failed: ${err?.message || err}\n`);
                }
            }
        }
        cleanupSync();
    };
    const onSignal = (sig) => {
        void cleanupAsync().finally(() => {
            proc.exit?.(sig === 'SIGINT' ? 130 : 143);
        });
    };
    proc.once('SIGINT', onSignal);
    proc.once('SIGTERM', onSignal);
    proc.once('exit', cleanupSync);
    return cleanupAsync;
}

async function runMain() {
    const sidecarEnv = { ...process.env };
    const [{ startDaemon }, { stripPoisonedDaemonEnv }] = await Promise.all([
        import('../../src/daemon/plexerd.js'),
        import('../../src/util/socket-path.js'),
    ]);
    stripPoisonedDaemonEnv(process.env, { keepSidecarEnv: true });
    if (sidecarEnv.ANTIGRAVITY_SIDECAR_WEB_PORT) {
        const daemon = await startDaemon({ persistent: true, argv: ['--persistent'] });
        const cleanupDaemon = attachDaemonShutdownHooks(daemon);
        try {
            const { SidecarApp, Response } = await import('sidecar_sdk');
            const app = new SidecarApp();
            const handlers = createSidecarHandlers({
                ResponseClass: Response,
                strictWs: true,
                env: sidecarEnv,
            });
            for (const [route, fn] of Object.entries(handlers.pages)) {
                app.page(route, fn);
            }
            for (const [route, fn] of Object.entries(handlers.apis)) {
                app.api(route, fn, 'GET');
            }
            await app.run();
        } finally {
            await cleanupDaemon();
        }
        return;
    }
    if (process.argv.includes('--daemon')) {
        const daemon = await startDaemon({ persistent: true, argv: ['--persistent'] });
        attachDaemonShutdownHooks(daemon);
        return;
    }
    process.stderr.write('[plexer-viz] Missing ANTIGRAVITY_SIDECAR_WEB_PORT and --daemon; exiting.\n');
    process.exitCode = 1;
}

const isEntry = Boolean(process.argv[1])
    && tryRealpath(resolve(process.argv[1])) === tryRealpath(resolve(fileURLToPath(import.meta.url)));
if (isEntry) {
    await runMain();
}
