/**
 * The `plexer viz` local server. Zero runtime dependencies: node:http serves
 * the viewer bundle, JSON endpoints, and an SSE channel that pings the browser
 * whenever `plexer/` changes on disk.
 *
 *   GET /                  viewer (index.html, app.js, style.css from viewerDir)
 *   GET /api/context-graph empty metadata envelope (blast graph in exported view)
 *   GET /api/code-graph    plexer/.graph/wiring.json passthrough (404 until generated)
 *   GET /api/source        repo-jailed source line excerpt for inspector preview
 *   GET /api/health        health snapshot + per-file findings from plexer/.health/state.json
 *   GET /events            SSE; fs.watch on the context dir, debounced 300ms
 */
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { readFileSync, existsSync, statSync, watch } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { deflateSync, gzipSync } from "node:zlib";
import { loadGraphCached } from "../context/graph-store.js";
import { sqliteHasGraph, sqliteWalRevision } from "../storage/sqlite-store.js";
import { computeScoreSnapshot } from "../health/scoring.js";
import { loadHealthConfig, loadHealthState, stateFilePath } from "../health/state.js";
import { buildZoneMap } from "../health/health.js";
import { buildCompactTreemapData, generateHealthTreemapHtml } from "../health/viz.js";
import { tryRealpath } from "../util/fs.js";
import { relPosix } from "../util/paths.js";
import { readSourceFile } from "../util/source.js";
import { fileReader, isSensitiveOrDotPath, MAX_SOURCE_READ_BYTES } from "../util/span.js";

const HEALTH_SEV_RANK = { critical: 4, high: 3, medium: 2, low: 1 };
const HEALTH_TIER_URGENCY = { T1: 4, T2: 3, T3: 2, T4: 1 };
const MAX_HEALTH_ISSUES_PER_FILE = 100;

function normalizeHealthRelPath(filePath) {
    return String(filePath ?? "").replace(/\\/g, "/").replace(/^\.\//, "");
}

function recordHealthIssueForFile(byFile, iss) {
    const fileKey = normalizeHealthRelPath(iss.file);
    if (!fileKey) return;
    const entry = (byFile[fileKey] ??= {
        count: 0, total_issues: 0, max_severity: "low", max_tier: iss.tier || "T4",
        zone: iss.zone || "production", issues: [],
    });
    entry.count += 1;
    entry.total_issues = entry.count;
    if ((HEALTH_SEV_RANK[iss.severity] || 1) > (HEALTH_SEV_RANK[entry.max_severity] || 1))
        entry.max_severity = iss.severity || "medium";
    if ((HEALTH_TIER_URGENCY[iss.tier] || 0) > (HEALTH_TIER_URGENCY[entry.max_tier] || 0))
        entry.max_tier = iss.tier || "T2";
    entry.issues.push({
        id: iss.id, detector: iss.detector, tier: iss.tier, severity: iss.severity,
        span: iss.span, zone: iss.zone || entry.zone || "production", summary: iss.summary,
    });
}

export function buildVizHealthPayload(contextDir) {
    if (!contextDir || !existsSync(stateFilePath(contextDir))) return null;
    const state = loadHealthState(contextDir);
    const scores = computeScoreSnapshot(state);
    const byFile = Object.create(null);
    let openCount = 0;
    for (const iss of Object.values(state.issues || {})) {
        if (!iss || typeof iss !== "object" || iss.status !== "open" || iss.suppressed || typeof iss.file !== "string" || !iss.file) continue;
        openCount += 1;
        recordHealthIssueForFile(byFile, iss);
    }
    for (const entry of Object.values(byFile)) {
        if (entry.issues.length > 1) {
            entry.issues.sort((a, b) =>
                (HEALTH_SEV_RANK[b.severity] || 0) - (HEALTH_SEV_RANK[a.severity] || 0) ||
                (HEALTH_TIER_URGENCY[b.tier] || 0) - (HEALTH_TIER_URGENCY[a.tier] || 0),
            );
        }
        if (entry.issues.length > MAX_HEALTH_ISSUES_PER_FILE) {
            entry.issues.length = MAX_HEALTH_ISSUES_PER_FILE;
        }
    }
    return {
        scan_count: state.scan_count || 0,
        open_count: openCount,
        scores: { strict: scores.strict, overall: scores.overall, objective: scores.objective, verified: scores.verified },
        by_file: byFile,
    };
}
const PORT_ATTEMPTS = 10;
const MAX_SSE_CLIENTS = 32;
const WATCH_DEBOUNCE_MS = 300;
const SSE_HEARTBEAT_MS = 25000;
const LOOPBACK_HOST_RE = /^(?:127\.0\.0\.1|localhost|\[::1\])(?::(\d+))?$/i;
const LOOPBACK_ORIGIN_RE = /^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::(\d+))?$/i;
const SECRET_DIR_SEGMENTS = new Set([".git", ".aws", ".ssh", ".gnupg", ".kube"]);
const SECRET_BASENAME_RE = /^(?:\.env(?:\..+)?|\.npmrc|\.pypirc|\.netrc|id_rsa|id_ed25519|id_ecdsa|id_dsa|credentials(?:\..+)?|secrets?(?:\..+)?)$|\.(?:pem|key|p12|pfx|jks|keystore)$/i;

/**
 * True when a repo-relative path targets VCS internals, credential stores, `.env*`, or key files.
 * Unlike `isSensitiveOrDotPath`, legitimately indexed config/CI dotfiles (`.eslintrc.js`, `.github/...`)
 * remain readable when they are explicitly indexed in the codebase graph.
 */
export function isSensitiveSecretPath(relPath) {
    const raw = String(relPath ?? "").replace(/^\.\//, "");
    if (!raw) return true;
    const parts = raw.split(/[\\/]+/).filter(Boolean);
    if (parts.length === 0) return true;
    for (let i = 0; i < parts.length; i++) {
        const seg = parts[i].toLowerCase();
        if (SECRET_DIR_SEGMENTS.has(seg)) return true;
    }
    const base = parts[parts.length - 1];
    return SECRET_BASENAME_RE.test(base) || isSensitiveOrDotPath(`safe/${base}`) && SECRET_BASENAME_RE.test(base);
}
const SECURITY_HEADERS = {
    "content-security-policy":
        "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-src 'self'; frame-ancestors 'none'",
    "cross-origin-resource-policy": "same-origin",
    "x-content-type-options": "nosniff",
    "x-frame-options": "DENY",
};
const TREEMAP_FRAME_HEADERS = {
    "content-security-policy":
        "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; object-src 'none'; base-uri 'none'; frame-ancestors 'self'",
    "cross-origin-resource-policy": "same-origin",
    "x-content-type-options": "nosniff",
    "x-frame-options": "SAMEORIGIN",
    "cache-control": "no-store",
};
const STATIC_FILES = {
    "/": { file: "index.html", type: "text/html; charset=utf-8" },
    "/index.html": { file: "index.html", type: "text/html; charset=utf-8" },
    "/app.js": { file: "app.js", type: "text/javascript; charset=utf-8" },
    "/state.js": { file: "state.js", type: "text/javascript; charset=utf-8" },
    "/transport.js": { file: "transport.js", type: "text/javascript; charset=utf-8" },
    "/spatial.js": { file: "spatial.js", type: "text/javascript; charset=utf-8" },
    "/lod.js": { file: "lod.js", type: "text/javascript; charset=utf-8" },
    "/gl-renderer.js": { file: "gl-renderer.js", type: "text/javascript; charset=utf-8" },
    "/renderer.js": { file: "renderer.js", type: "text/javascript; charset=utf-8" },
    "/outline.js": { file: "outline.js", type: "text/javascript; charset=utf-8" },
    "/inspector.js": { file: "inspector.js", type: "text/javascript; charset=utf-8" },
    "/treemap.js": { file: "treemap.js", type: "text/javascript; charset=utf-8" },
    "/sidecar.js": { file: "sidecar.js", type: "text/javascript; charset=utf-8" },
    "/style.css": { file: "style.css", type: "text/css; charset=utf-8" },
};
function sendJson(res, status, body) {
    const payload = JSON.stringify(body);
    res.writeHead(status, {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
        ...SECURITY_HEADERS,
    });
    if (String(res.req?.method ?? "GET").toUpperCase() === "HEAD") {
        res.end();
        return;
    }
    res.end(payload);
}
function listen(server, port) {
    return new Promise((resolve, reject) => {
        const onListening = () => {
            server.removeListener("error", onError);
            resolve(true);
        };
        const onError = (err) => {
            server.removeListener("listening", onListening);
            if (err.code === "EADDRINUSE")
                resolve(false);
            else
                reject(err);
        };
        server.once("error", onError);
        server.listen(port, "127.0.0.1", onListening);
    });
}
export function readJailedSourceExcerpt(repoRoot, realRepoRoot, contextDir, opts = {}) {
    const relPath = String(opts.relPath ?? "").trim();
    const spanParam = String(opts.spanParam ?? "").trim();
    const full = opts.full === true || opts.full === "1";
    if (!relPath) {
        return { status: 400, body: { error: "missing path parameter" } };
    }
    const absFile = resolve(repoRoot, relPath);
    const relCheck = relPosix(repoRoot, absFile);
    if (!relCheck || relCheck.startsWith("..") || isAbsolute(relCheck) || isSensitiveSecretPath(relCheck)) {
        return { status: 403, body: { error: "path outside repository root or restricted" } };
    }
    const graph = contextDir ? loadGraphCached(contextDir) : null;
    const isIndexed = graph?._nodesByPath ? graph._nodesByPath.has(relCheck) : graph?.nodes?.some((n) => n.path === relCheck);
    if (!isIndexed) {
        return { status: 403, body: { error: "file is not indexed in the codebase graph" } };
    }
    try {
        if (!existsSync(absFile)) {
            return { status: 404, body: { error: "source file not found" } };
        }
        const realFile = tryRealpath(absFile);
        const realRel = relPosix(realRepoRoot, realFile);
        if (!realRel || realRel.startsWith("..") || isAbsolute(realRel) || isSensitiveSecretPath(realRel)) {
            return { status: 403, body: { error: "path outside repository root or restricted" } };
        }
        const realStat = statSync(realFile);
        if (!realStat.isFile()) {
            return { status: 404, body: { error: "source file not found" } };
        }
        if (realStat.size > MAX_SOURCE_READ_BYTES) {
            return { status: 413, body: { error: "source file too large or not a regular file" } };
        }
        const raw = readSourceFile(realFile);
        if (raw === null) {
            return { status: 500, body: { error: "unable to read source file" } };
        }
        if (raw.length === 0) {
            return {
                status: 200,
                body: {
                    path: relCheck,
                    span: spanParam || "0-0",
                    startLine: 0,
                    endLine: 0,
                    spanEndLine: 0,
                    totalLines: 0,
                    truncated: false,
                    lines: [],
                },
            };
        }
        const allLines = raw.split(/\r?\n/);
        if (allLines.length > 1 && allLines[allLines.length - 1] === "") {
            allLines.pop();
        }
        const totalLines = allLines.length;
        let startLine = 1;
        let endLine = Math.min(totalLines, full ? 250 : 45);
        const m = /^[Ll]?(\d+)(?:[-:][Ll]?(\d+))?$/.exec(spanParam);
        if (m) {
            startLine = Math.max(1, Math.min(totalLines || 1, Number(m[1])));
            endLine = m[2]
                ? Math.max(startLine, Math.min(totalLines, Number(m[2])))
                : Math.min(totalLines, startLine + 34);
        }
        const maxLines = full ? 300 : 120;
        const cappedEnd = Math.min(totalLines, endLine, startLine + maxLines - 1);
        const lines = [];
        for (let ln = startLine; ln <= cappedEnd; ln++) {
            lines.push({ n: ln, text: allLines[ln - 1] ?? "" });
        }
        return {
            status: 200,
            body: {
                path: relCheck,
                span: spanParam || `${startLine}-${cappedEnd}`,
                startLine,
                endLine: cappedEnd,
                spanEndLine: endLine,
                totalLines,
                truncated: endLine > cappedEnd,
                lines,
            },
        };
    }
    catch {
        return { status: 500, body: { error: "unable to read source file" } };
    }
}

const MAX_VIZ_PAYLOAD_CACHE = 8;
const codeGraphPayloadCache = new Map();
const treemapPayloadCache = new Map();
const treemapDataPayloadCache = new Map();

function internStringTable(table, indexMap, val) {
    const str = val == null ? "" : String(val);
    let idx = indexMap.get(str);
    if (idx === undefined) {
        idx = table.length;
        table.push(str);
        indexMap.set(str, idx);
    }
    return idx;
}

const COMPACT_CORE_NODE_KEYS = new Set(["id", "path", "kind", "name", "span", "signature", "summary", "exported", "chars"]);

function extractNodeExtraProps(nd) {
    let nodeExtra = null;
    for (const k in nd) {
        if (COMPACT_CORE_NODE_KEYS.has(k) || nd[k] === undefined || !Object.hasOwn(nd, k)) continue;
        (nodeExtra ??= {})[k] = nd[k];
    }
    return nodeExtra;
}

function encodeCompactNodesColumnar(rawNodes, paths, pathMap, kinds, kindMap) {
    const n = rawNodes.length;
    const nodeIdxById = new Map();
    const id = new Array(n);
    const pathIdx = new Array(n);
    const kindIdx = new Array(n);
    const name = new Array(n);
    const span = new Array(n);
    const sig = new Array(n);
    const sum = new Array(n);
    const exp = new Array(n);
    const chars = new Array(n);
    let hasSig = false, hasSum = false, hasChars = false, extra = null;
    for (let i = 0; i < n; i++) {
        const nd = rawNodes[i];
        id[i] = nd.id ?? "";
        nodeIdxById.set(id[i], i);
        pathIdx[i] = nd.path ? internStringTable(paths, pathMap, nd.path) : -1;
        kindIdx[i] = internStringTable(kinds, kindMap, nd.kind ?? "symbol");
        name[i] = nd.name ?? "";
        span[i] = nd.span ?? "";
        sig[i] = nd.signature ?? "";
        if (sig[i]) hasSig = true;
        sum[i] = nd.summary ?? "";
        if (sum[i]) hasSum = true;
        exp[i] = nd.exported ? 1 : 0;
        chars[i] = nd.chars ?? 0;
        if (chars[i]) hasChars = true;
        const nodeExtra = extractNodeExtraProps(nd);
        if (nodeExtra) (extra ??= {})[i] = nodeExtra;
    }
    const nodesCol = { n, id, pathIdx, kindIdx, name, span, exp };
    if (hasSig) nodesCol.sig = sig;
    if (hasSum) nodesCol.sum = sum;
    if (hasChars) nodesCol.chars = chars;
    if (extra) nodesCol.extra = extra;
    return { nodesCol, nodeIdxById };
}

function encodeCompactEdgesColumnar(rawEdges, nodeIdxById, rels, relMap, confs, confMap) {
    const m = rawEdges.length;
    const src = new Array(m), tgt = new Array(m), relIdx = new Array(m), confIdx = new Array(m), typeOnly = new Array(m);
    let hasTypeOnly = false, extSrc = null, extTgt = null, sites = null;
    for (let i = 0; i < m; i++) {
        const e = rawEdges[i];
        const sIdx = nodeIdxById.get(e.source);
        src[i] = sIdx ?? -1;
        if (sIdx === undefined) (extSrc ??= {})[i] = e.source;
        const tIdx = nodeIdxById.get(e.target);
        tgt[i] = tIdx ?? -1;
        if (tIdx === undefined) (extTgt ??= {})[i] = e.target;
        relIdx[i] = internStringTable(rels, relMap, e.relation ?? "calls");
        confIdx[i] = internStringTable(confs, confMap, e.confidence ?? "extracted");
        typeOnly[i] = e.typeOnly ? 1 : 0;
        if (typeOnly[i]) hasTypeOnly = true;
        if (Array.isArray(e.sites) && e.sites.length > 0) (sites ??= {})[i] = e.sites;
    }
    const edgesCol = { m, src, tgt, relIdx, confIdx };
    if (extSrc) edgesCol.extSrc = extSrc;
    if (extTgt) edgesCol.extTgt = extTgt;
    if (hasTypeOnly) edgesCol.typeOnly = typeOnly;
    if (sites) edgesCol.sites = sites;
    return edgesCol;
}

/**
 * Encode a GraphV1 payload into compact columnar `plexer-cg-v2` JSON structure
 * deduplicating paths, kinds, relations, confidence tiers, and edge endpoints.
 */
export function encodeCompactCodeGraph(graph) {
    const rawNodes = Array.isArray(graph?.nodes) ? graph.nodes : [];
    const rawEdges = Array.isArray(graph?.edges) ? graph.edges : [];
    const paths = [], pathMap = new Map(), kinds = [], kindMap = new Map();
    const rels = [], relMap = new Map(), confs = [], confMap = new Map();
    const { nodesCol, nodeIdxById } = encodeCompactNodesColumnar(rawNodes, paths, pathMap, kinds, kindMap);
    const edgesCol = encodeCompactEdgesColumnar(rawEdges, nodeIdxById, rels, relMap, confs, confMap);
    return { format: "plexer-cg-v2", meta: graph?.meta ?? {}, paths, kinds, rels, confs, nodes: nodesCol, edges: edgesCol };
}

function statStamp(filePath) {
    try {
        const st = statSync(filePath);
        return `${st.dev}:${st.ino}:${st.size}:${Math.round(st.mtimeMs)}`;
    }
    catch {
        return "missing";
    }
}

function makeVizEtag(prefix, revKey) {
    return `"${prefix}-${createHash("sha1").update(revKey).digest("hex").slice(0, 16)}"`;
}

function lruSetViz(cache, key, value) {
    if (cache.has(key)) cache.delete(key);
    else if (cache.size >= MAX_VIZ_PAYLOAD_CACHE) {
        const oldest = cache.keys().next().value;
        if (oldest !== undefined) cache.delete(oldest);
    }
    cache.set(key, value);
}

function graphRevStamp(absDir) {
    if (sqliteHasGraph(absDir)) {
        const r = sqliteWalRevision(absDir);
        if (r)
            return `sql:${r.ino}:${r.size}:${Math.round(r.mtimeMs)}:${r.walSize}:${Math.round(r.walMtimeMs)}`;
    }
    return statStamp(join(absDir, ".graph", "wiring.json"));
}

/** Return cached compact columnar `/api/code-graph` JSON + gzip/deflate buffers and ETag. */
export function getCachedCodeGraphPayload(contextDir) {
    if (!contextDir) return null;
    const absDir = resolve(contextDir);
    const rev = graphRevStamp(absDir);
    const hit = codeGraphPayloadCache.get(absDir);
    if (hit && hit.rev === rev) {
        codeGraphPayloadCache.delete(absDir);
        codeGraphPayloadCache.set(absDir, hit);
        return hit.value;
    }
    const parsed = loadGraphCached(absDir);
    if (!parsed) {
        lruSetViz(codeGraphPayloadCache, absDir, { rev, value: null });
        return null;
    }
    const compact = encodeCompactCodeGraph(parsed);
    const json = JSON.stringify(compact);
    const gzip = gzipSync(json, { level: 6 });
    const deflate = deflateSync(json, { level: 6 });
    const value = {
        rev,
        format: "plexer-cg-v2",
        json,
        gzip,
        deflate,
        etag: makeVizEtag("cg2", rev),
    };
    lruSetViz(codeGraphPayloadCache, absDir, { rev, value });
    return value;
}

function treemapRevStamp(absRoot, absCtx) {
    return `${graphRevStamp(absCtx)}|${statStamp(join(absCtx, ".health", "state.json"))}|${statStamp(join(absCtx, ".health", "config.json"))}|${statStamp(join(absRoot, ".git", "HEAD"))}|${statStamp(join(absRoot, ".git", "logs", "HEAD"))}|${statStamp(join(absRoot, ".git", "packed-refs"))}`;
}

/** Return cached `/api/treemap` HTML and ETag keyed by graph + health state/config + git stats. */
export function getCachedTreemapPayload(repoRoot, contextDir) {
    if (!repoRoot || !contextDir) return null;
    const absRoot = resolve(repoRoot);
    const absCtx = resolve(contextDir);
    const key = `${absRoot}|${absCtx}`;
    const rev = treemapRevStamp(absRoot, absCtx);
    const hit = treemapPayloadCache.get(key);
    if (hit && hit.rev === rev) {
        treemapPayloadCache.delete(key);
        treemapPayloadCache.set(key, hit);
        return hit.value;
    }
    const html = renderHealthTreemapHtml(absRoot, absCtx);
    const value = html ? { rev, html, etag: makeVizEtag("tm", rev) } : null;
    lruSetViz(treemapPayloadCache, key, { rev, value });
    return value;
}

/** Return cached compact JSON `/api/treemap-data` payload and ETag keyed by graph + health + git stats. */
export function getCachedTreemapDataPayload(repoRoot, contextDir) {
    if (!repoRoot || !contextDir) return null;
    const absRoot = resolve(repoRoot);
    const absCtx = resolve(contextDir);
    const key = `${absRoot}|${absCtx}`;
    const rev = treemapRevStamp(absRoot, absCtx);
    const hit = treemapDataPayloadCache.get(key);
    if (hit && hit.rev === rev) {
        treemapDataPayloadCache.delete(key);
        treemapDataPayloadCache.set(key, hit);
        return hit.value;
    }
    const data = renderHealthTreemapData(absRoot, absCtx);
    if (!data) {
        lruSetViz(treemapDataPayloadCache, key, { rev, value: null });
        return null;
    }
    const json = JSON.stringify(data);
    const gzip = gzipSync(json, { level: 6 });
    const deflate = deflateSync(json, { level: 6 });
    const value = { rev, data, json, gzip, deflate, etag: makeVizEtag("tmd", rev) };
    lruSetViz(treemapDataPayloadCache, key, { rev, value });
    return value;
}

function etagMatches(req, etag) {
    const raw = String(req?.headers?.["if-none-match"] ?? "").trim();
    if (!raw) return false;
    if (raw === "*") return true;
    return raw.split(",").some((part) => part.trim().replace(/^W\//, "") === etag);
}

export function renderHealthTreemapData(repoRoot, contextDir) {
    if (!repoRoot || !contextDir) return null;
    const graph = loadGraphCached(contextDir);
    if (!graph) return null;
    const state = loadHealthState(contextDir);
    const config = loadHealthConfig(contextDir);
    const zoneMap = buildZoneMap(graph, config, repoRoot);
    const readLines = fileReader(repoRoot);
    return buildCompactTreemapData(contextDir, graph, state, zoneMap, readLines, { rootDir: repoRoot });
}

export function renderHealthTreemapHtml(repoRoot, contextDir) {
    if (!repoRoot || !contextDir)
        return null;
    const graph = loadGraphCached(contextDir);
    if (!graph)
        return null;
    const state = loadHealthState(contextDir);
    const config = loadHealthConfig(contextDir);
    const zoneMap = buildZoneMap(graph, config, repoRoot);
    const readLines = fileReader(repoRoot);
    const res = generateHealthTreemapHtml(contextDir, graph, state, zoneMap, readLines, {
        rootDir: repoRoot,
        write: false,
    });
    return res?.html || null;
}

function handleSourceApiRequest(parsedUrl, res, repoRoot, realRepoRoot, contextDir) {
    const { status, body } = readJailedSourceExcerpt(repoRoot, realRepoRoot, contextDir, {
        relPath: parsedUrl.searchParams.get("path") ?? "",
        spanParam: parsedUrl.searchParams.get("span") ?? "",
        full: parsedUrl.searchParams.get("full") === "1",
    });
    sendJson(res, status, body);
}

function handleVizEventsRequest(req, res, method, sseClients) {
    res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        connection: "keep-alive",
        ...SECURITY_HEADERS,
    });
    if (method === "HEAD") {
        res.end();
        return;
    }
    res.write(": connected\n\n");
    while (sseClients.size >= MAX_SSE_CLIENTS) {
        const oldest = sseClients.values().next().value;
        if (!oldest) break;
        sseClients.delete(oldest);
        try {
            oldest.end();
        }
        catch { /* ignore close error */ }
    }
    sseClients.add(res);
    const cleanup = () => sseClients.delete(res);
    req.on("close", cleanup);
    res.on("close", cleanup);
    res.on("error", cleanup);
}

function acceptVizHttpRequest(req, res, boundPort) {
    const hostHeader = String(req.headers?.host ?? "").trim();
    const hostMatch = LOOPBACK_HOST_RE.exec(hostHeader);
    if (!hostMatch || (boundPort && Number(hostMatch[1] || 80) !== boundPort)) {
        sendJson(res, 403, { error: "forbidden Host header" });
        return null;
    }
    const secFetchSite = String(req.headers?.["sec-fetch-site"] ?? "").trim().toLowerCase();
    const originHeader = String(req.headers?.origin ?? "").trim();
    const originMatch = originHeader ? LOOPBACK_ORIGIN_RE.exec(originHeader) : null;
    const originPortMismatch = Boolean(originHeader) && (!originMatch || (boundPort && Number(originMatch[1] || 80) !== boundPort));
    if ((secFetchSite && secFetchSite !== "same-origin" && secFetchSite !== "none") || originPortMismatch) {
        sendJson(res, 403, { error: "cross-site requests are forbidden" });
        return null;
    }
    const method = String(req.method ?? "GET").toUpperCase();
    if (method !== "GET" && method !== "HEAD") {
        sendJson(res, 405, { error: "method not allowed" });
        return null;
    }
    const rawTarget = String(req.url ?? "/");
    if (!rawTarget.startsWith("/") || rawTarget.startsWith("//")) {
        sendJson(res, 400, { error: "invalid request URL" });
        return null;
    }
    try {
        return { method, parsedUrl: new URL(rawTarget, "http://127.0.0.1") };
    } catch {
        sendJson(res, 400, { error: "invalid request URL" });
        return null;
    }
}

const staticAssetCache = new Map();

function serveVizStaticAsset(path, method, req, res, viewerDir) {
    const asset = Object.hasOwn(STATIC_FILES, path) ? STATIC_FILES[path] : null;
    if (!asset) return false;
    const file = join(viewerDir, asset.file);
    if (!existsSync(file)) {
        res.writeHead(404, { "content-type": "text/plain", ...SECURITY_HEADERS });
        res.end(method === "HEAD" ? undefined : "viewer bundle missing — run the package build");
        return true;
    }
    let stamp = "0";
    try {
        const st = statSync(file);
        stamp = `${st.size}:${Math.round(st.mtimeMs)}`;
    } catch { /* fallback */ }
    let cached = staticAssetCache.get(file);
    if (!cached || cached.stamp !== stamp) {
        const buf = readFileSync(file);
        cached = { stamp, buf, etag: makeVizEtag("st", `${file}|${stamp}`) };
        if (staticAssetCache.size > 64) staticAssetCache.clear();
        staticAssetCache.set(file, cached);
    }
    if (etagMatches(req, cached.etag)) {
        res.writeHead(304, { etag: cached.etag, "cache-control": "no-cache", ...SECURITY_HEADERS });
        res.end();
        return true;
    }
    res.writeHead(200, {
        "content-type": asset.type,
        "content-length": cached.buf.byteLength,
        "cache-control": "no-cache",
        etag: cached.etag,
        ...SECURITY_HEADERS,
    });
    res.end(method === "HEAD" ? undefined : cached.buf);
    return true;
}

function selectNegotiatedBody(req, cached) {
    const ae = String(req?.headers?.["accept-encoding"] ?? "").toLowerCase();
    if (cached.gzip && /\bgzip\b/.test(ae)) {
        return { body: cached.gzip, encoding: "gzip" };
    }
    if (cached.deflate && /\bdeflate\b/.test(ae)) {
        return { body: cached.deflate, encoding: "deflate" };
    }
    return { body: cached.json, encoding: null };
}

function sendCachedJsonResponse(req, method, res, cached) {
    if (etagMatches(req, cached.etag)) {
        res.writeHead(304, { etag: cached.etag, "cache-control": "no-cache", vary: "Accept-Encoding", ...SECURITY_HEADERS });
        res.end();
        return;
    }
    const { body, encoding } = selectNegotiatedBody(req, cached);
    const headers = {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-cache",
        vary: "Accept-Encoding",
        etag: cached.etag,
        ...SECURITY_HEADERS,
    };
    if (encoding) headers["content-encoding"] = encoding;
    res.writeHead(200, headers);
    res.end(method === "HEAD" ? undefined : body);
}

function serveTreemapHtmlApi(req, method, res, repoRoot, contextDir) {
    const cached = getCachedTreemapPayload(repoRoot, contextDir);
    if (!cached?.html) {
        res.writeHead(404, { "content-type": "text/plain; charset=utf-8", ...TREEMAP_FRAME_HEADERS });
        res.end(method === "HEAD" ? undefined : "treemap unavailable — build index first");
        return;
    }
    if (etagMatches(req, cached.etag)) {
        res.writeHead(304, { ...TREEMAP_FRAME_HEADERS, "cache-control": "no-cache", etag: cached.etag });
        res.end();
        return;
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", ...TREEMAP_FRAME_HEADERS, "cache-control": "no-cache", etag: cached.etag });
    res.end(method === "HEAD" ? undefined : cached.html);
}

function serveTreemapDataApi(req, method, res, repoRoot, contextDir) {
    const cached = getCachedTreemapDataPayload(repoRoot, contextDir);
    if (!cached?.json) sendJson(res, 404, { error: "treemap unavailable — build index first" });
    else sendCachedJsonResponse(req, method, res, cached);
}

function dispatchVizApiRoute(parsedUrl, method, req, res, opts, repoRoot, realRepoRoot, sseClients, onGraphServed) {
    const path = parsedUrl.pathname;
    if (path === "/api/context-graph") { sendJson(res, 200, { nodes: [], edges: [], meta: { repoName: opts.repoName } }); return; }
    if (path === "/api/code-graph") {
        const cached = getCachedCodeGraphPayload(opts.contextDir);
        if (!cached) { sendJson(res, 404, { error: "no wiring graph in this context dir — run `plexer build` first" }); return; }
        onGraphServed?.(cached.rev);
        sendCachedJsonResponse(req, method, res, cached);
        return;
    }
    if (path === "/api/source") { handleSourceApiRequest(parsedUrl, res, repoRoot, realRepoRoot, opts.contextDir); return; }
    if (path === "/api/health") { sendJson(res, 200, buildVizHealthPayload(opts.contextDir) ?? { open_count: 0, by_file: {}, scores: null }); return; }
    if (path === "/api/treemap-data" || (path === "/api/treemap" && parsedUrl.searchParams.get("format") === "json")) {
        serveTreemapDataApi(req, method, res, repoRoot, opts.contextDir);
        return;
    }
    if (path === "/api/treemap") { serveTreemapHtmlApi(req, method, res, repoRoot, opts.contextDir); return; }
    if (path === "/events") { handleVizEventsRequest(req, res, method, sseClients); return; }
    res.writeHead(404, { "content-type": "text/plain", ...SECURITY_HEADERS });
    res.end(method === "HEAD" ? undefined : "not found");
}

function handleVizHttpRequest(req, res, opts, repoRoot, realRepoRoot, sseClients, boundPort, onGraphServed) {
    const validated = acceptVizHttpRequest(req, res, boundPort);
    if (!validated) return;
    if (serveVizStaticAsset(validated.parsedUrl.pathname, validated.method, req, res, opts.viewerDir)) return;
    dispatchVizApiRoute(validated.parsedUrl, validated.method, req, res, opts, repoRoot, realRepoRoot, sseClients, onGraphServed);
}

function edgeDeltaKey(e) {
    const siteCount = Array.isArray(e.sites) ? e.sites.length : 0;
    return `${e.source}\0${e.relation ?? ""}\0${e.target}\0${e.confidence ?? ""}\0${e.typeOnly ? 1 : 0}\0${siteCount}`;
}

function snapshotGraphForDelta(graph, rev) {
    if (!graph) return null;
    const nodesById = new Map();
    for (const n of graph.nodes ?? []) {
        nodesById.set(n.id, [
            n.id,
            n.path ?? "",
            n.kind ?? "",
            n.name ?? "",
            n.span ?? "",
            n.signature ?? "",
            n.summary ?? "",
            n.exported ? 1 : 0,
            n.chars ?? 0,
            n.lineCount ?? 0,
        ]);
    }
    const edgesByKey = new Map();
    for (const e of graph.edges ?? []) {
        edgesByKey.set(edgeDeltaKey(e), e);
    }
    return { rev, nodesById, edgesByKey };
}

function nodeSnapshotChanged(prev, n) {
    return prev[1] !== (n.path ?? "") || prev[2] !== (n.kind ?? "") || prev[3] !== (n.name ?? "") ||
        prev[4] !== (n.span ?? "") || prev[5] !== (n.signature ?? "") || prev[6] !== (n.summary ?? "") ||
        prev[7] !== (n.exported ? 1 : 0) || prev[8] !== (n.chars ?? 0) || prev[9] !== (n.lineCount ?? 0);
}

function diffGraphNodesForDelta(prevNodesById, nextNodes) {
    const addedNodes = [], updatedNodes = [], removedNodeIds = [], nextIds = new Set();
    for (const n of nextNodes ?? []) {
        nextIds.add(n.id);
        const prev = prevNodesById.get(n.id);
        if (!prev) addedNodes.push(n);
        else if (nodeSnapshotChanged(prev, n)) updatedNodes.push(n);
    }
    for (const id of prevNodesById.keys()) {
        if (!nextIds.has(id)) removedNodeIds.push(id);
    }
    return { addedNodes, updatedNodes, removedNodeIds };
}

function diffGraphEdgesForDelta(prevEdgesByKey, nextEdges) {
    const addedEdges = [], removedEdges = [], nextEdgeKeys = new Set();
    for (const e of nextEdges ?? []) {
        const key = edgeDeltaKey(e);
        nextEdgeKeys.add(key);
        if (!prevEdgesByKey.has(key)) addedEdges.push(e);
    }
    for (const [key, e] of prevEdgesByKey) {
        if (!nextEdgeKeys.has(key)) removedEdges.push({ source: e.source, target: e.target, relation: e.relation });
    }
    return { addedEdges, removedEdges };
}

function computeGraphDelta(prevSnap, nextGraph, nextRev) {
    if (!prevSnap || !nextGraph) return null;
    const { addedNodes, updatedNodes, removedNodeIds } = diffGraphNodesForDelta(prevSnap.nodesById, nextGraph.nodes);
    const { addedEdges, removedEdges } = diffGraphEdgesForDelta(prevSnap.edgesByKey, nextGraph.edges);
    if (addedNodes.length + updatedNodes.length + removedNodeIds.length > 250 || addedEdges.length + removedEdges.length > 1000)
        return null;
    return { rev: nextRev, addedNodes, updatedNodes, removedNodeIds, addedEdges, removedEdges };
}

async function bindVizPortWithFallback(server, requestedPort) {
    if (requestedPort === 0) {
        if (await listen(server, 0)) {
            const addr = server.address();
            if (addr && typeof addr === "object" && addr.port) return addr.port;
        }
    }
    const basePort = Number.isInteger(requestedPort) && requestedPort > 0 && requestedPort <= 65535 ? requestedPort : 4400;
    for (let i = 0; i < PORT_ATTEMPTS && basePort + i <= 65535; i++) {
        const candidate = basePort + i;
        if (await listen(server, candidate)) return candidate;
    }
    const maxTried = Math.min(65535, basePort + PORT_ATTEMPTS - 1);
    throw new Error(`no free port in ${basePort}–${maxTried}`);
}

function broadcastVizSseFrame(sseClients, frame) {
    for (const client of sseClients) {
        if (client.destroyed || client.writableEnded) { sseClients.delete(client); continue; }
        try { client.write(frame); } catch { sseClients.delete(client); }
    }
}

function dirInodeKey(dir) {
    try {
        const st = statSync(dir);
        return `${st.dev}:${st.ino}`;
    } catch {
        return null;
    }
}

function watchDirSafe(watchers, dir, onEvent) {
    const ino = dirInodeKey(dir);
    const existing = watchers.get(dir);
    if (existing) {
        if (ino && existing.ino === ino) return;
        try { existing.watcher.close(); } catch { /* ignore */ }
        watchers.delete(dir);
    }
    if (!ino) return;
    try {
        const w = watch(dir, (eventType, filename) => onEvent(eventType, filename));
        w.on("error", () => {
            try { w.close(); } catch { /* ignore */ }
            if (watchers.get(dir)?.watcher === w) watchers.delete(dir);
        });
        watchers.set(dir, { watcher: w, ino });
    } catch { /* ignore watch errors */ }
}

export async function startVizServer(opts) {
    const repoRoot = resolve(opts.root ?? dirname(opts.contextDir));
    const realRepoRoot = tryRealpath(repoRoot);
    const sseClients = new Set();
    let port = 0, lastDeltaSnap = null;
    let lastHealthStamp = statStamp(join(opts.contextDir, ".health", "state.json"));
    const refreshDeltaBaseline = (rev) => {
        if (lastDeltaSnap?.rev === rev) return;
        const g = loadGraphCached(opts.contextDir);
        if (g) lastDeltaSnap = snapshotGraphForDelta(g, rev);
    };
    const server = createServer((req, res) => {
        try { handleVizHttpRequest(req, res, opts, repoRoot, realRepoRoot, sseClients, port, refreshDeltaBaseline); }
        catch {
            if (!res.headersSent) sendJson(res, 500, { error: "internal server error" });
            else res.destroy();
        }
    });
    port = await bindVizPortWithFallback(server, opts?.port);
    const watchers = new Map();
    let debounce;
    const emitDeltaOrChange = () => {
        if (sseClients.size === 0) return;
        const nextRev = graphRevStamp(resolve(opts.contextDir));
        const nextHealthStamp = statStamp(join(opts.contextDir, ".health", "state.json"));
        const healthChanged = nextHealthStamp !== lastHealthStamp;
        lastHealthStamp = nextHealthStamp;
        if (lastDeltaSnap && nextRev !== lastDeltaSnap.rev) {
            const nextGraph = loadGraphCached(opts.contextDir);
            const delta = computeGraphDelta(lastDeltaSnap, nextGraph, nextRev);
            if (nextGraph) lastDeltaSnap = snapshotGraphForDelta(nextGraph, nextRev);
            if (delta) { broadcastVizSseFrame(sseClients, `event: delta\ndata: ${JSON.stringify({ ...delta, healthChanged })}\n\n`); return; }
        } else if (lastDeltaSnap && healthChanged) {
            broadcastVizSseFrame(sseClients, `event: delta\ndata: ${JSON.stringify({ rev: nextRev, addedNodes: [], updatedNodes: [], removedNodeIds: [], addedEdges: [], removedEdges: [], healthChanged: true })}\n\n`);
            return;
        }
        broadcastVizSseFrame(sseClients, "data: change\n\n");
    };
    const notifyChange = () => { clearTimeout(debounce); debounce = setTimeout(emitDeltaOrChange, WATCH_DEBOUNCE_MS); debounce.unref?.(); };
    const ensureAllWatchers = () => {
        const ctxDir = opts.contextDir;
        if (existsSync(ctxDir)) {
            watchDirSafe(watchers, ctxDir, () => { ensureAllWatchers(); notifyChange(); });
        } else {
            watchDirSafe(watchers, dirname(ctxDir), () => { ensureAllWatchers(); notifyChange(); });
        }
        for (const subDir of [join(ctxDir, ".graph"), join(ctxDir, ".health")]) {
            watchDirSafe(watchers, subDir, (eventType) => {
                if (eventType === "rename") ensureAllWatchers();
                notifyChange();
            });
        }
    };
    ensureAllWatchers();
    const heartbeatTimer = setInterval(() => {
        if (sseClients.size > 0) broadcastVizSseFrame(sseClients, ": ping\n\n");
    }, SSE_HEARTBEAT_MS);
    heartbeatTimer.unref?.();
    let closePromise = null;
    return {
        url: `http://127.0.0.1:${port}`, port,
        close() {
            if (closePromise) return closePromise;
            clearTimeout(debounce);
            clearInterval(heartbeatTimer);
            for (const entry of watchers.values()) {
                try { entry.watcher.close(); } catch { /* ignore */ }
            }
            watchers.clear();
            for (const client of sseClients) client.end();
            sseClients.clear();
            server.closeAllConnections?.();
            closePromise = new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
            return closePromise;
        },
    };
}
