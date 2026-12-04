import { existsSync, readFileSync, statSync } from 'node:fs';
import { basename, delimiter, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { computeStats, readStats, readWiring } from '../../src/util/state.js';
import { hasPlexerIndex, nearestPlexerRoot } from '../../src/graph/root.js';
import { isFileLikeNode, isWithinRoot, tryLstatSync, tryRealpath, tryStatSync, tryUnlinkSync } from '../../src/util/fs.js';
import { contextDirFor, fileUriToPath } from '../../src/util/paths.js';
import {
    buildVizHealthPayload,
    getCachedCodeGraphPayload,
    getCachedTreemapDataPayload,
    getCachedTreemapPayload,
    readJailedSourceExcerpt,
} from '../../src/viz/serve.js';
import { loadGraphCached } from '../../src/context/graph-store.js';
import { readAgySession, readAgyLastRepo } from '../../src/agy/session.js';
import { resolveAgyWorkspaceDirs } from '../../src/agy/multi-workspace.js';
import { buildAgyContextGraph, computeSidecarRev } from '../../src/agy/context-graph.js';

const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const VIEWER_DIR = resolve(PACKAGE_ROOT, 'src', 'viewer');

function parseMultiWorkspaceRawValue(rawMulti) {
    if (typeof rawMulti !== 'string') return [];
    const trimmed = rawMulti.trim();
    if (!trimmed) return [];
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
    if (Array.isArray(sess?.orientedDirs))
        candidates.push(...sess.orientedDirs);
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
        const startDir = existsSync(touched)
            ? (statSync(touched).isDirectory() ? touched : dirname(touched))
            : dirname(touched);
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
    const rawRoots = Array.isArray(allowedRoots)
        ? allowedRoots.map(fileUriToPath).filter(Boolean)
        : collectActiveWorkspaceRoots({ sessionId: sid, env: hostEnv });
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

const SIDECAR_JS_ASSETS = [
    'app.js',
    'state.js',
    'transport.js',
    'spatial.js',
    'lod.js',
    'gl-renderer.js',
    'renderer.js',
    'outline.js',
    'inspector.js',
    'treemap.js',
    'sidecar.js',
];

const TREEMAP_CSP =
    "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; object-src 'none'; base-uri 'none'; frame-ancestors 'self'";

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
    const serveAsset = (name, contentType, transform = null) => () => {
        const asset = readViewerAsset(name);
        const body = transform ? transform(asset.body) : asset.body;
        return makeResponse(ResponseClass, body, {
            contentType,
            status: 200,
            headers: { ...baseSecHeaders, etag: asset.etag, 'cache-control': 'no-cache' },
        });
    };
    const serveIndex = serveAsset('index.html', 'text/html; charset=utf-8', injectPreloadScript);
    const pages = {
        '/': serveIndex,
        '/index.html': serveIndex,
        '/style.css': serveAsset('style.css', 'text/css; charset=utf-8'),
    };
    for (const assetName of SIDECAR_JS_ASSETS) {
        pages[`/${assetName}`] = serveAsset(assetName, 'text/javascript; charset=utf-8');
    }
    return pages;
}

function buildCodeGraphApiResponse(ResponseClass, repo) {
    const cached = getCachedCodeGraphPayload(contextDirFor(repo), repo);
    if (!cached) {
        return makeResponse(ResponseClass, JSON.stringify({ nodes: [], edges: [] }), {
            contentType: 'application/json; charset=utf-8',
            status: 200,
            headers: { 'cache-control': 'no-cache' },
        });
    }
    return makeResponse(ResponseClass, cached.json, {
        contentType: 'application/json; charset=utf-8',
        status: 200,
        headers: { etag: cached.etag, 'cache-control': 'no-cache' },
    });
}

function buildSourceApiResponse(ResponseClass, repo, data) {
    const { status, body } = readJailedSourceExcerpt(repo, tryRealpath(repo), contextDirFor(repo), {
        relPath: data?.path ?? '',
        spanParam: data?.span ?? '',
        full: data?.full === '1' || data?.full === true,
    });
    return makeResponse(ResponseClass, JSON.stringify(body), {
        contentType: 'application/json; charset=utf-8',
        status,
    });
}

function buildTreemapDataApiResponse(ResponseClass, repo) {
    const cached = hasPlexerIndex(repo) ? getCachedTreemapDataPayload(repo, contextDirFor(repo)) : null;
    if (!cached?.json) {
        return makeResponse(
            ResponseClass,
            JSON.stringify({ error: 'treemap unavailable — build index first' }),
            { contentType: 'application/json; charset=utf-8', status: 404 },
        );
    }
    return makeResponse(ResponseClass, cached.json, {
        contentType: 'application/json; charset=utf-8',
        status: 200,
        headers: { etag: cached.etag, 'cache-control': 'no-cache' },
    });
}

function buildTreemapHtmlApiResponse(ResponseClass, repo) {
    const cached = hasPlexerIndex(repo) ? getCachedTreemapPayload(repo, contextDirFor(repo)) : null;
    if (!cached?.html) {
        return makeResponse(
            ResponseClass,
            'treemap unavailable — build index first',
            { contentType: 'text/plain; charset=utf-8', status: 404 },
        );
    }
    return makeResponse(ResponseClass, cached.html, {
        contentType: 'text/html; charset=utf-8',
        status: 200,
        headers: {
            etag: cached.etag,
            'cache-control': 'no-cache',
            'x-content-type-options': 'nosniff',
            'x-frame-options': 'SAMEORIGIN',
            'content-security-policy': TREEMAP_CSP,
        },
    });
}

function buildSidecarApis({ ResponseClass, authorizeRepoOf, sessionIdOf, forbiddenResponse, appDataDirs }) {
    const withAuth = (handler) => (data) => {
        const auth = authorizeRepoOf(data);
        if (!auth.ok) return forbiddenResponse();
        return handler(auth.repo, data);
    };
    return {
        '/api/rev': withAuth((repo, data) => ({
            rev: computeSidecarRev({ repoRoot: repo, sid: sessionIdOf(data), appDataDirs }),
            repo,
        })),
        '/api/code-graph': withAuth((repo) => buildCodeGraphApiResponse(ResponseClass, repo)),
        '/api/context-graph': withAuth((repo, data) =>
            buildAgyContextGraph({ repoRoot: repo, sid: sessionIdOf(data), appDataDirs })),
        '/api/health': withAuth((repo) =>
            buildVizHealthPayload(contextDirFor(repo)) ?? { open_count: 0, by_file: {}, scores: null }),
        '/api/source': withAuth((repo, data) => buildSourceApiResponse(ResponseClass, repo, data)),
        '/api/treemap-data': withAuth((repo) => buildTreemapDataApiResponse(ResponseClass, repo)),
        '/api/treemap': withAuth((repo) => buildTreemapHtmlApiResponse(ResponseClass, repo)),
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
    const envSid = () => String(hostEnv.ANTIGRAVITY_CONVERSATION_ID || '');
    const sessionIdOf = (data) => (hasPinnedRoots ? envSid() : String(data?.sid || envSid()));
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
        import('../../src/daemon/socket-path.js'),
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
    }
}

const isEntry = process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (isEntry) {
    await runMain();
}
