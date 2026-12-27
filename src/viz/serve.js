/**
 * Local `plexer viz` HTTP/SSE server (zero runtime dependencies).
 */
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { existsSync, openSync, readdirSync, readFileSync, readSync, watch } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { deflateSync, gzipSync } from "node:zlib";
import { loadGraphCached } from "../context/graph-store.js";
import { classifyRepoFileKind as classifySourceRepoFileKind } from "../graph/source-files.js";
import { getLatestHealthRun, openSqliteStore, sqliteHasGraph, sqliteWalRevision } from "../storage/sqlite-store.js";
import { buildHealthSummaryFromSqlite, buildHealthTreemapFromSqlite } from "../health/index.js";
export { buildHealthSummaryFromSqlite as buildVizHealthPayload };
import {
    lruMapSet,
    resolveGitDirPath,
    SKIP_DIRS,
    tryCloseSync,
    tryLstatSync,
    tryReadFileSync,
    tryRealpath,
    tryStatSync,
} from "../util/fs.js";
import { git } from "../util/git.js";
import { relPosix, toPosixPath } from "../util/paths.js";
import { readSourceFile } from "../util/source.js";
import { MAX_SOURCE_READ_BYTES } from "../util/spans.js";
import { VIEWER_ESM_ORDER } from "./viewer-assets.js";

export const FILE_NODE_KINDS = new Set(["file", "doc", "manifest", "workflow", "web", "asset", "config", "other"]);

const DEFAULT_VIEWER_DIR = fileURLToPath(new URL("../viewer/", import.meta.url));
const PORT_ATTEMPTS = 10;
const MAX_SSE_CLIENTS = 32;
const WATCH_DEBOUNCE_MS = 300;
const SSE_HEARTBEAT_MS = 25000;
const MAX_VIZ_REPO_WALK_FILES = 50_000;
const MAX_VIZ_PAYLOAD_CACHE = 8;
const REPO_INVENTORY_TTL_MS = 3000;

const LOOPBACK_HOST_RE = /^(?:127\.0\.0\.1|localhost|\[::1\])(?::(\d+))?$/i;
const LOOPBACK_ORIGIN_RE = /^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::(\d+))?$/i;
const SECRET_DIR_SEGMENTS = new Set([
    ".git",
    ".aws",
    ".ssh",
    ".gnupg",
    ".kube",
    ".docker",
    ".azure",
    ".gcloud",
    ".gem",
]);
const ENV_TEMPLATE_BASENAME_RE = /^\.env\.(?:example|sample|template|defaults|dist|schema)$/i;
const SECRET_BASENAME_RE =
    /^(?:\.env(?:$|[._-].*)|\.envrc(?:\..+)?|\.npmrc|\.pypirc|\.netrc|\.htpasswd|\.pgpass|\.my\.cnf|\.git-credentials|\.dockercfg|id_(?:rsa|ed25519|ecdsa|dsa).*|service-account.*\.json|client_secret.*\.json|terraform\.tfstate.*)$/i;
const SECRET_DATA_BASENAME_RE =
    /^(?:(?:credentials|secrets?|auth|tokens?|api[_-]key)|.+_(?:credentials|secrets?))(?:$|(?:[._-][^./]+)*\.(?:json|jsonc|ya?ml|toml|ini|cfg|conf|xml|txt|env|properties|bak|local|prod|dev|staging))$/i;
const SECRET_EXT_RE = /\.(?:pem|key|p12|pfx|jks|keystore|kdbx|ppk|ovpn|gpg|age|tfvars)$/i;
const BINARY_EXT_RE =
    /\.(?:png|jpe?g|gif|webp|avif|ico|bmp|tiff?|psd|pdf|zip|tar|gz|tgz|bz2|xz|7z|rar|woff2?|ttf|otf|eot|mp3|mp4|m4a|m4v|mov|avi|mkv|webm|wav|ogg|flac|wasm|sqlite3?|db|exe|dll|so|dylib|bin|class|pyc|pyo|o|a|obj|lib|rbxl|rbxm|icns|cur)$/i;
const VIZ_WALK_SKIP_DIRS = new Set([
    ...SKIP_DIRS,
    ...SECRET_DIR_SEGMENTS,
    ".hg",
    ".svn",
    ".venv",
    ".next",
    ".nuxt",
    ".turbo",
    ".parcel-cache",
    ".cache",
    ".pytest_cache",
    ".mypy_cache",
    ".ruff_cache",
    ".idea",
    ".vscode",
    "__snapshots__",
]);
const COMPACT_CORE_NODE_KEYS = new Set([
    "id",
    "path",
    "kind",
    "name",
    "span",
    "signature",
    "summary",
    "exported",
    "chars",
]);
const SECURITY_HEADERS = {
    "content-security-policy":
        "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-src 'self'; frame-ancestors 'none'",
    "cross-origin-resource-policy": "same-origin",
    "x-content-type-options": "nosniff",
    "x-frame-options": "DENY",
};
const STATIC_FILES = {
    "/": { file: "index.html", type: "text/html; charset=utf-8" },
    "/index.html": { file: "index.html", type: "text/html; charset=utf-8" },
    ...Object.fromEntries(
        VIEWER_ESM_ORDER.map((file) => [`/${file}`, { file, type: "text/javascript; charset=utf-8" }]),
    ),
    "/style.css": { file: "style.css", type: "text/css; charset=utf-8" },
};

const repoInventoryCache = new Map();
const codeGraphPayloadCache = new Map();
const treemapDataPayloadCache = new Map();
const staticAssetCache = new Map();

const statStamp = (filePath) => {
    const st = tryStatSync(filePath);
    return st ? `${st.dev}:${st.ino}:${st.size}:${Math.round(st.mtimeMs)}` : "missing";
};
const makeVizEtag = (prefix, revKey) => `"${prefix}-${createHash("sha1").update(revKey).digest("hex").slice(0, 16)}"`;
const isEscapingRel = (rel) =>
    !rel || rel === "." || rel === ".." || rel.startsWith("../") || rel.startsWith("..\\") || isAbsolute(rel);

export function classifyRepoFileKind(relPath) {
    const kind = classifySourceRepoFileKind(toPosixPath(String(relPath ?? "")).replace(/^\.\//, ""));
    return kind === "code" ? "file" : kind;
}

function isBinaryFile(relPath, absFile) {
    if (BINARY_EXT_RE.test(relPath)) return true;
    let fd = -1;
    try {
        fd = openSync(absFile, "r");
        const buf = Buffer.allocUnsafe(8192),
            n = readSync(fd, buf, 0, buf.length, 0);
        if (n === 0 || (n >= 2 && buf[0] === 0xff && buf[1] === 0xfe)) return false;
        return (n >= 2 && buf[0] === 0xfe && buf[1] === 0xff) || buf.subarray(0, n).includes(0);
    } catch (err) {
        if (err && typeof err === "object" && "code" in err) return false;
        throw err;
    } finally {
        tryCloseSync(fd);
    }
}

const GLOB_TOKENS = [
    [/[.+^${}()|[\]\\]/g, "\\$&"],
    [/\/\*\*\//g, "\0A\0"],
    [/\*\*\//g, "\0B\0"],
    [/\/\*\*$/g, "\0C\0"],
    [/\*\*/g, "\0D\0"],
    [/\*/g, "[^/]*"],
    [/\?/g, "[^/]"],
    [/\0A\0/g, "(?:/|/.+/)"],
    [/\0B\0/g, "(?:.*/)?"],
    [/\0C\0/g, "/.*"],
    [/\0D\0/g, ".*"],
];

export function compileGitignoreRules(rootDir) {
    const raw = tryReadFileSync(join(rootDir, ".gitignore"), "utf8");
    if (!raw) return [];
    const rules = [];
    for (const rawLine of raw.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line || line.startsWith("#")) continue;
        const negated = line.startsWith("!");
        let pat = negated ? line.slice(1).trim() : line;
        if (!pat) continue;
        const dirOnly = pat.endsWith("/"),
            anchored = pat.startsWith("/");
        pat = pat.replace(/\/+$/, "").replace(/^\//, "");
        const esc = GLOB_TOKENS.reduce((s, [re, rep]) => s.replace(re, rep), pat);
        rules.push({
            negated,
            dirOnly,
            re: new RegExp(`${anchored || pat.includes("/") ? "^" : "(?:^|/)"}${esc}(?:$|/)`),
        });
    }
    return rules;
}

export function isIgnoredByGitignore(relPosixPath, isDir, rules) {
    let ignored = false;
    for (const r of rules) {
        if ((!r.dirOnly || isDir) && r.re.test(relPosixPath)) ignored = !r.negated;
    }
    return ignored;
}

export function isSensitiveSecretPath(relPath) {
    const parts = String(relPath ?? "")
        .replace(/^\.\//, "")
        .split(/[\\/]+/)
        .filter(Boolean);
    if (parts.length === 0) return true;
    if (parts.some((seg) => SECRET_DIR_SEGMENTS.has(seg.toLowerCase()))) return true;
    const base = parts[parts.length - 1];
    if (ENV_TEMPLATE_BASENAME_RE.test(base)) return false;
    return SECRET_BASENAME_RE.test(base) || SECRET_DATA_BASENAME_RE.test(base) || SECRET_EXT_RE.test(base);
}

function shouldSkipVizRepoPath(relPosixPath, contextRelPrefix) {
    if (isEscapingRel(relPosixPath) || isSensitiveSecretPath(relPosixPath)) return true;
    if (contextRelPrefix && (relPosixPath === contextRelPrefix || relPosixPath.startsWith(`${contextRelPrefix}/`)))
        return true;
    const segs = relPosixPath.split("/"),
        base = segs.at(-1);
    return base === ".DS_Store" || base === "Thumbs.db" || segs.slice(0, -1).some((s) => VIZ_WALK_SKIP_DIRS.has(s));
}

function resolveContextRelPrefix(absRoot, contextDir) {
    if (!contextDir) return "";
    const relCtx = relPosix(absRoot, resolve(contextDir)).replace(/\/+$/, "");
    return isEscapingRel(relCtx) ? "" : relCtx;
}

function collectGitRepoFiles(absRoot, contextRelPrefix, files) {
    if (!existsSync(join(absRoot, ".git"))) return false;
    const stdout = git(absRoot, ["ls-files", "--cached", "--others", "--exclude-standard", "-z", "--"]);
    if (stdout === null) return false;
    for (const raw of stdout.split("\0")) {
        if (!raw) continue;
        const rel = toPosixPath(raw).replace(/^\.\//, "");
        if (shouldSkipVizRepoPath(rel, contextRelPrefix) || !tryLstatSync(resolve(absRoot, rel))?.isFile()) continue;
        files.add(rel);
        if (files.size >= MAX_VIZ_REPO_WALK_FILES) break;
    }
    return true;
}

function shouldWalkSubdir(name, rel, contextRelPrefix, rules) {
    return (
        !VIZ_WALK_SKIP_DIRS.has(name) &&
        !SECRET_DIR_SEGMENTS.has(name.toLowerCase()) &&
        !(contextRelPrefix && (rel === contextRelPrefix || rel.startsWith(`${contextRelPrefix}/`))) &&
        !isIgnoredByGitignore(rel, true, rules)
    );
}

function walkRepoFilesFallback(absRoot, contextRelPrefix, files) {
    const rules = compileGitignoreRules(absRoot),
        stack = [""];
    while (stack.length > 0 && files.size < MAX_VIZ_REPO_WALK_FILES) {
        const relDir = stack.pop();
        let entries;
        try {
            entries = readdirSync(relDir ? join(absRoot, relDir) : absRoot, { withFileTypes: true });
        } catch {
            continue;
        }
        for (const ent of entries) {
            if (files.size >= MAX_VIZ_REPO_WALK_FILES) break;
            if (ent.isSymbolicLink()) continue;
            const rel = relDir ? `${relDir}/${ent.name}` : ent.name;
            if (ent.isDirectory()) {
                if (shouldWalkSubdir(ent.name, rel, contextRelPrefix, rules)) stack.push(rel);
            } else if (
                ent.isFile() &&
                !shouldSkipVizRepoPath(rel, contextRelPrefix) &&
                !isIgnoredByGitignore(rel, false, rules)
            )
                files.add(rel);
        }
    }
}

export function collectRepoFileInventory(repoRoot, contextDir = null, opts = {}) {
    const absRoot = repoRoot ? resolve(repoRoot) : "";
    if (!absRoot || !tryStatSync(absRoot)?.isDirectory()) return new Set();
    const contextRelPrefix = resolveContextRelPrefix(absRoot, contextDir),
        cacheKey = `${absRoot}|${contextRelPrefix}`;
    const gitDir = resolveGitDirPath(absRoot);
    // Untracked files created inside nested subdirectories refresh after the 3s inventory TTL (or immediately on /api/source miss).
    const stamp = gitDir
        ? `git:${statStamp(join(gitDir, "index"))}|${statStamp(join(gitDir, "HEAD"))}|${statStamp(absRoot)}`
        : `nogit:${statStamp(absRoot)}`;
    const now = Date.now(),
        hit = !opts?.bypassCache && repoInventoryCache.get(cacheKey);
    if (hit && hit.stamp === stamp && now - hit.ts < REPO_INVENTORY_TTL_MS) {
        lruMapSet(repoInventoryCache, cacheKey, hit, MAX_VIZ_PAYLOAD_CACHE);
        return hit.files;
    }
    const files = new Set();
    if (!collectGitRepoFiles(absRoot, contextRelPrefix, files)) walkRepoFilesFallback(absRoot, contextRelPrefix, files);
    lruMapSet(repoInventoryCache, cacheKey, { stamp, ts: now, files }, MAX_VIZ_PAYLOAD_CACHE);
    return files;
}

export function augmentGraphWithRepoFiles(graph, repoRoot, contextDir = null) {
    if (!graph || !repoRoot) return graph;
    const rawNodes = Array.isArray(graph.nodes) ? graph.nodes : [],
        existing = new Set(),
        added = [];
    for (const n of rawNodes)
        if (n?.path && FILE_NODE_KINDS.has(n.kind)) existing.add(toPosixPath(n.path).replace(/^\.\//, ""));
    for (const rel of collectRepoFileInventory(repoRoot, contextDir)) {
        if (!existing.has(rel))
            added.push({
                id: rel,
                kind: classifyRepoFileKind(rel),
                name: basename(rel),
                path: rel,
                span: "",
                exported: false,
            });
    }
    if (!added.length) return graph;
    added.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    return { ...graph, nodes: [...rawNodes, ...added] };
}

function isPathAllowedInRepoInventory(relCheck, repoRoot, contextDir) {
    const graph = contextDir ? loadGraphCached(contextDir) : null;
    if (
        graph?._nodesByPath ? graph._nodesByPath.has(relCheck) : Boolean(graph?.nodes?.some((n) => n.path === relCheck))
    ) {
        return true;
    }
    if (collectRepoFileInventory(repoRoot, contextDir).has(relCheck)) return true;
    return Boolean(
        tryLstatSync(resolve(repoRoot, relCheck))?.isFile() &&
            collectRepoFileInventory(repoRoot, contextDir, { bypassCache: true }).has(relCheck),
    );
}

function buildSourceExcerptSuccess(relCheck, spanParam, raw, full) {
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
    if (allLines.length > 1 && allLines[allLines.length - 1] === "") allLines.pop();
    const totalLines = allLines.length;
    const m = /^[Ll]?(\d+)(?:[-:][Ll]?(\d+))?$/.exec(spanParam);
    const startLine = m ? Math.max(1, Math.min(totalLines || 1, Number(m[1]))) : 1;
    const endLine = m
        ? m[2]
            ? Math.max(startLine, Math.min(totalLines, Number(m[2])))
            : Math.min(totalLines, startLine + 34)
        : Math.min(totalLines, full ? 250 : 45);
    const cappedEnd = Math.min(totalLines, endLine, startLine + (full ? 300 : 120) - 1);
    const lines = [];
    for (let ln = startLine; ln <= cappedEnd; ln++) lines.push({ n: ln, text: allLines[ln - 1] ?? "" });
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

const errRes = (status, error, extra = null) => ({ status, body: extra ? { error, ...extra } : { error } });

export function readJailedSourceExcerpt(repoRoot, realRepoRoot, contextDir, opts = {}) {
    const relPath = String(opts.relPath ?? "").trim();
    if (!relPath) return errRes(400, "missing path parameter");
    const absFile = resolve(repoRoot, relPath),
        relCheck = relPosix(repoRoot, absFile);
    if (isEscapingRel(relCheck) || isSensitiveSecretPath(relCheck))
        return errRes(403, "path outside repository root or restricted");
    if (!isPathAllowedInRepoInventory(relCheck, repoRoot, contextDir))
        return errRes(403, "file is not in the repository file inventory");
    try {
        if (!existsSync(absFile)) return errRes(404, "source file not found");
        const realFile = tryRealpath(absFile),
            realRel = relPosix(realRepoRoot, realFile);
        if (isEscapingRel(realRel) || isSensitiveSecretPath(realRel))
            return errRes(403, "path outside repository root or restricted");
        const realStat = tryStatSync(realFile);
        if (!realStat?.isFile()) return errRes(404, "source file not found");
        if (realStat.size > MAX_SOURCE_READ_BYTES) return errRes(413, "source file too large or not a regular file");
        if (isBinaryFile(relCheck, realFile))
            return errRes(415, "binary file preview is not supported", { binary: true });
        const raw = readSourceFile(realFile);
        if (raw === null) return errRes(500, "unable to read source file");
        return buildSourceExcerptSuccess(
            relCheck,
            String(opts.spanParam ?? "").trim(),
            raw,
            opts.full === true || opts.full === "1",
        );
    } catch {
        return errRes(500, "unable to read source file");
    }
}

function internStr(table, map, val) {
    const str = val == null ? "" : String(val);
    let idx = map.get(str);
    if (idx === undefined) {
        idx = table.length;
        table.push(str);
        map.set(str, idx);
    }
    return idx;
}

function encodeNodesColumnar(rawNodes, paths, pathMap, kinds, kindMap) {
    const n = rawNodes.length,
        nodeIdxById = new Map();
    const id = new Array(n),
        pathIdx = new Array(n),
        kindIdx = new Array(n);
    const name = new Array(n),
        span = new Array(n),
        sig = new Array(n),
        sum = new Array(n),
        exp = new Array(n),
        chars = new Array(n);
    let hasSig = false,
        hasSum = false,
        hasChars = false,
        extra = null;
    for (let i = 0; i < n; i++) {
        const nd = rawNodes[i];
        id[i] = nd.id ?? "";
        nodeIdxById.set(id[i], i);
        pathIdx[i] = nd.path ? internStr(paths, pathMap, nd.path) : -1;
        kindIdx[i] = internStr(kinds, kindMap, nd.kind ?? "symbol");
        name[i] = nd.name ?? "";
        span[i] = nd.span ?? "";
        sig[i] = nd.signature ?? "";
        if (sig[i]) hasSig = true;
        sum[i] = nd.summary ?? "";
        if (sum[i]) hasSum = true;
        exp[i] = nd.exported ? 1 : 0;
        chars[i] = nd.chars ?? 0;
        if (chars[i]) hasChars = true;
        let nodeExtra = null;
        for (const k in nd)
            if (!COMPACT_CORE_NODE_KEYS.has(k) && nd[k] !== undefined && Object.hasOwn(nd, k))
                (nodeExtra ??= {})[k] = nd[k];
        if (nodeExtra) (extra ??= {})[i] = nodeExtra;
    }
    const nodesCol = { n, id, pathIdx, kindIdx, name, span, exp };
    if (hasSig) nodesCol.sig = sig;
    if (hasSum) nodesCol.sum = sum;
    if (hasChars) nodesCol.chars = chars;
    if (extra) nodesCol.extra = extra;
    return { nodesCol, nodeIdxById };
}

function recordEdgeSparse(i, e, sIdx, tIdx, sparse) {
    if (sIdx === undefined) (sparse.extSrc ??= {})[i] = e.source;
    if (tIdx === undefined) (sparse.extTgt ??= {})[i] = e.target;
    if (Array.isArray(e.sites) && e.sites.length > 0) (sparse.sites ??= {})[i] = e.sites;
    if (e.broken) (sparse.broken ??= {})[i] = 1;
    if (e.rawRef !== undefined || e.refKind !== undefined || e.reason !== undefined) {
        const entry = {};
        for (const k of ["rawRef", "refKind", "reason"]) if (e[k] !== undefined) entry[k] = e[k];
        (sparse.meta ??= {})[i] = entry;
    }
}

function encodeEdgesColumnar(rawEdges, nodeIdxById, rels, relMap, confs, confMap) {
    const m = rawEdges.length,
        sparse = { extSrc: null, extTgt: null, sites: null, broken: null, meta: null };
    const src = new Array(m),
        tgt = new Array(m),
        relIdx = new Array(m),
        confIdx = new Array(m),
        typeOnly = new Array(m);
    let hasTypeOnly = false;
    for (let i = 0; i < m; i++) {
        const e = rawEdges[i],
            sIdx = nodeIdxById.get(e.source),
            tIdx = nodeIdxById.get(e.target);
        src[i] = sIdx ?? -1;
        tgt[i] = tIdx ?? -1;
        relIdx[i] = internStr(rels, relMap, e.relation ?? "calls");
        confIdx[i] = internStr(confs, confMap, e.confidence ?? "extracted");
        typeOnly[i] = e.typeOnly ? 1 : 0;
        if (typeOnly[i]) hasTypeOnly = true;
        recordEdgeSparse(i, e, sIdx, tIdx, sparse);
    }
    const edgesCol = { m, src, tgt, relIdx, confIdx };
    if (hasTypeOnly) edgesCol.typeOnly = typeOnly;
    for (const [k, v] of Object.entries(sparse)) if (v) edgesCol[k] = v;
    return edgesCol;
}

export function encodeCompactCodeGraph(graph) {
    const paths = [],
        pathMap = new Map(),
        kinds = [],
        kindMap = new Map();
    const rels = [],
        relMap = new Map(),
        confs = [],
        confMap = new Map();
    const { nodesCol, nodeIdxById } = encodeNodesColumnar(
        Array.isArray(graph?.nodes) ? graph.nodes : [],
        paths,
        pathMap,
        kinds,
        kindMap,
    );
    const edgesCol = encodeEdgesColumnar(
        Array.isArray(graph?.edges) ? graph.edges : [],
        nodeIdxById,
        rels,
        relMap,
        confs,
        confMap,
    );
    return {
        format: "plexer-cg-v2",
        meta: graph?.meta ?? {},
        paths,
        kinds,
        rels,
        confs,
        nodes: nodesCol,
        edges: edgesCol,
    };
}

export function graphRevStamp(absDir) {
    if (sqliteHasGraph(absDir)) {
        const r = sqliteWalRevision(absDir);
        if (r) return `sql:v${r.graphVersion || 0}:d${r.dataVersion ?? 0}:${r.ino}:${r.size}:${r.walSize}`;
    }
    return statStamp(join(absDir, ".graph", "wiring.json"));
}

export function healthRevStamp(absRoot, absCtx) {
    let runStamp = "none";
    try {
        const store = openSqliteStore(absCtx, { create: false, readOnly: true });
        const run = store ? getLatestHealthRun(store, "repo") : null;
        if (run)
            runStamp = `${run.id}:${run.createdAt ?? ""}:${run.objectiveScore ?? ""}:${run.findingsCount ?? 0}:${run.waivedCount ?? 0}`;
    } catch {
        runStamp = "none";
    }
    return `${runStamp}|${statStamp(join(absRoot, ".plexerignore"))}`;
}

export function treemapRevStamp(absRoot, absCtx) {
    const gitDir = resolveGitDirPath(absRoot);
    const commonRaw = gitDir ? tryReadFileSync(join(gitDir, "commondir"), "utf8")?.trim() : null;
    const packedDir = gitDir && commonRaw ? (isAbsolute(commonRaw) ? commonRaw : resolve(gitDir, commonRaw)) : gitDir;
    const gitStamp = gitDir
        ? `${statStamp(join(gitDir, "HEAD"))}|${statStamp(join(gitDir, "logs", "HEAD"))}|${statStamp(join(packedDir, "packed-refs"))}`
        : "missing|missing|missing";
    return `${graphRevStamp(absCtx)}|${healthRevStamp(absRoot, absCtx)}|${gitStamp}`;
}

function getCachedCompressedPayload(cache, key, rev, etagPrefix, buildFn) {
    const hit = cache.get(key);
    if (hit && hit.rev === rev) {
        lruMapSet(cache, key, hit, MAX_VIZ_PAYLOAD_CACHE);
        return hit.value;
    }
    const built = buildFn();
    if (!built) {
        lruMapSet(cache, key, { rev, value: null }, MAX_VIZ_PAYLOAD_CACHE);
        return null;
    }
    const json = JSON.stringify(built.payload);
    let gzipBuf = null,
        deflateBuf = null;
    const value = {
        rev,
        ...built.extra,
        json,
        get gzip() {
            return (gzipBuf ??= gzipSync(json, { level: 6 }));
        },
        get deflate() {
            return (deflateBuf ??= deflateSync(json, { level: 6 }));
        },
        etag: makeVizEtag(etagPrefix, rev),
    };
    lruMapSet(cache, key, { rev, value }, MAX_VIZ_PAYLOAD_CACHE);
    return value;
}

export function getCachedCodeGraphPayload(contextDir, repoRoot = null) {
    if (!contextDir) return null;
    const absDir = resolve(contextDir);
    const inferredRoot = repoRoot ? resolve(repoRoot) : basename(absDir) === "plexer" ? dirname(absDir) : null;
    const key = inferredRoot ? `${absDir}|${inferredRoot}` : absDir;
    return getCachedCompressedPayload(codeGraphPayloadCache, key, graphRevStamp(absDir), "cg2", () => {
        const parsed = loadGraphCached(absDir);
        if (!parsed) return null;
        const augmented = inferredRoot ? augmentGraphWithRepoFiles(parsed, inferredRoot, absDir) : parsed;
        return { payload: encodeCompactCodeGraph(augmented), extra: { format: "plexer-cg-v2" } };
    });
}

export function renderHealthTreemapData(repoRoot, contextDir) {
    if (!repoRoot || !contextDir) return null;
    const graph = loadGraphCached(contextDir);
    return graph ? buildHealthTreemapFromSqlite(repoRoot, contextDir, graph) : null;
}

export function getCachedTreemapDataPayload(repoRoot, contextDir) {
    if (!repoRoot || !contextDir) return null;
    const absRoot = resolve(repoRoot),
        absCtx = resolve(contextDir);
    return getCachedCompressedPayload(
        treemapDataPayloadCache,
        `${absRoot}|${absCtx}`,
        treemapRevStamp(absRoot, absCtx),
        "tmd",
        () => {
            const data = renderHealthTreemapData(absRoot, absCtx);
            return data ? { payload: data, extra: { data } } : null;
        },
    );
}

function sendJson(res, status, body) {
    res.writeHead(status, {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
        ...SECURITY_HEADERS,
    });
    res.end(String(res.req?.method ?? "GET").toUpperCase() === "HEAD" ? undefined : JSON.stringify(body));
}

function etagMatches(req, etag) {
    const raw = String(req?.headers?.["if-none-match"] ?? "").trim();
    return Boolean(raw) && (raw === "*" || raw.split(",").some((p) => p.trim().replace(/^W\//, "") === etag));
}

function sendWithEtag(req, method, res, etag, headers, body) {
    if (etagMatches(req, etag)) {
        const h304 = { etag, "cache-control": "no-cache", ...SECURITY_HEADERS };
        if (headers.vary) h304.vary = headers.vary;
        res.writeHead(304, h304);
        res.end();
        return;
    }
    res.writeHead(200, { "cache-control": "no-cache", etag, ...SECURITY_HEADERS, ...headers });
    res.end(method === "HEAD" ? undefined : body);
}

function sendCachedJsonResponse(req, method, res, cached) {
    const ae = String(req?.headers?.["accept-encoding"] ?? "").toLowerCase();
    const enc = /\bgzip\b/.test(ae) ? "gzip" : /\bdeflate\b/.test(ae) ? "deflate" : null;
    const headers = { "content-type": "application/json; charset=utf-8", vary: "Accept-Encoding" };
    if (enc) headers["content-encoding"] = enc;
    const body = etagMatches(req, cached.etag) || method === "HEAD" ? undefined : enc ? cached[enc] : cached.json;
    sendWithEtag(req, method, res, cached.etag, headers, body);
}

function serveVizStaticAsset(path, method, req, res, viewerDir) {
    const asset = Object.hasOwn(STATIC_FILES, path) ? STATIC_FILES[path] : null;
    if (!asset) return false;
    const file = join(viewerDir, asset.file);
    if (!existsSync(file)) {
        res.writeHead(404, { "content-type": "text/plain", ...SECURITY_HEADERS });
        res.end(method === "HEAD" ? undefined : "viewer bundle missing — run the package build");
        return true;
    }
    const st = tryStatSync(file),
        stamp = st ? `${st.size}:${Math.round(st.mtimeMs)}` : "0";
    let cached = staticAssetCache.get(file);
    if (!cached || cached.stamp !== stamp) {
        cached = { stamp, buf: readFileSync(file), etag: makeVizEtag("st", `${file}|${stamp}`) };
        if (staticAssetCache.size > 64) staticAssetCache.clear();
        staticAssetCache.set(file, cached);
    }
    sendWithEtag(
        req,
        method,
        res,
        cached.etag,
        { "content-type": asset.type, "content-length": cached.buf.byteLength },
        cached.buf,
    );
    return true;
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
        } catch {
            oldest.destroy?.();
        }
    }
    sseClients.add(res);
    const cleanup = () => sseClients.delete(res);
    req.on("close", cleanup);
    res.on("close", cleanup);
    res.on("error", cleanup);
}

function acceptVizHttpRequest(req, res, boundPort) {
    const fail = (code, msg) => (sendJson(res, code, { error: msg }), null);
    const hostMatch = LOOPBACK_HOST_RE.exec(String(req.headers?.host ?? "").trim());
    if (!hostMatch || (boundPort && Number(hostMatch[1] || 80) !== boundPort))
        return fail(403, "forbidden Host header");
    const sfs = String(req.headers?.["sec-fetch-site"] ?? "")
        .trim()
        .toLowerCase();
    const origin = String(req.headers?.origin ?? "").trim(),
        om = origin ? LOOPBACK_ORIGIN_RE.exec(origin) : null;
    if (
        (sfs && sfs !== "same-origin" && sfs !== "none") ||
        (origin && (!om || (boundPort && Number(om[1] || 80) !== boundPort)))
    ) {
        return fail(403, "cross-site requests are forbidden");
    }
    const method = String(req.method ?? "GET").toUpperCase();
    if (method !== "GET" && method !== "HEAD") return fail(405, "method not allowed");
    const rawTarget = String(req.url ?? "/");
    if (!rawTarget.startsWith("/") || rawTarget.startsWith("//")) return fail(400, "invalid request URL");
    try {
        return { method, parsedUrl: new URL(rawTarget, "http://127.0.0.1") };
    } catch {
        return fail(400, "invalid request URL");
    }
}

const nodeDeltaKey = (n) =>
    `${n.path ?? ""}\0${n.kind ?? ""}\0${n.name ?? ""}\0${n.span ?? ""}\0${n.signature ?? ""}\0${n.summary ?? ""}\0${n.exported ? 1 : 0}\0${n.chars ?? 0}\0${n.lineCount ?? 0}`;
const edgeDeltaKey = (e) =>
    `${e.source}\0${e.relation ?? ""}\0${e.target}\0${e.confidence ?? ""}\0${e.typeOnly ? 1 : 0}\0${Array.isArray(e.sites) ? e.sites.length : 0}\0${e.broken ? 1 : 0}\0${e.rawRef ?? ""}\0${e.refKind ?? ""}\0${e.reason ?? ""}`;

function snapshotGraphForDelta(graph, rev) {
    if (!graph) return null;
    const nodesById = new Map();
    for (const n of graph.nodes ?? []) nodesById.set(n.id, nodeDeltaKey(n));
    const edgesByKey = new Map();
    for (const e of graph.edges ?? []) edgesByKey.set(edgeDeltaKey(e), e);
    return { rev, nodesById, edgesByKey };
}

function diffEdgesForDelta(prevEdgesByKey, nextEdges) {
    const addedEdges = [],
        removedEdges = [],
        nextEdgeKeys = new Set();
    for (const e of nextEdges ?? []) {
        const key = edgeDeltaKey(e);
        nextEdgeKeys.add(key);
        if (!prevEdgesByKey.has(key)) addedEdges.push(e);
    }
    for (const [key, e] of prevEdgesByKey) {
        if (nextEdgeKeys.has(key)) continue;
        const removed = { source: e.source, target: e.target, relation: e.relation };
        if (e.broken) removed.broken = true;
        if (e.rawRef !== undefined) removed.rawRef = e.rawRef;
        removedEdges.push(removed);
    }
    return { addedEdges, removedEdges };
}

function computeGraphDelta(prevSnap, nextGraph, nextRev) {
    if (!prevSnap || !nextGraph) return null;
    const addedNodes = [],
        updatedNodes = [],
        removedNodeIds = [],
        nextNodeIds = new Set();
    for (const n of nextGraph.nodes ?? []) {
        nextNodeIds.add(n.id);
        const prev = prevSnap.nodesById.get(n.id);
        if (prev === undefined) addedNodes.push(n);
        else if (prev !== nodeDeltaKey(n)) updatedNodes.push(n);
    }
    for (const id of prevSnap.nodesById.keys()) if (!nextNodeIds.has(id)) removedNodeIds.push(id);
    const { addedEdges, removedEdges } = diffEdgesForDelta(prevSnap.edgesByKey, nextGraph.edges);
    if (
        addedNodes.length + updatedNodes.length + removedNodeIds.length > 250 ||
        addedEdges.length + removedEdges.length > 1000
    ) {
        return null;
    }
    return { rev: nextRev, addedNodes, updatedNodes, removedNodeIds, addedEdges, removedEdges };
}

function broadcastVizSseFrame(sseClients, frame) {
    for (const client of sseClients) {
        if (client.destroyed || client.writableEnded) {
            sseClients.delete(client);
            continue;
        }
        try {
            client.write(frame);
        } catch {
            sseClients.delete(client);
        }
    }
}

function closeWatcherSafe(watcher) {
    if (!watcher) return;
    try {
        watcher.close();
    } catch {
        /* ignore */
    }
}

function watchDirSafe(watchers, dir, onEvent, mapKey = dir) {
    const st = tryStatSync(dir),
        ino = st ? `${st.dev}:${st.ino}` : null,
        existing = watchers.get(mapKey);
    if (existing) {
        if (ino && existing.ino === ino) return true;
        closeWatcherSafe(existing.watcher);
        watchers.delete(mapKey);
    }
    if (!ino) return false;
    try {
        const w = watch(dir, (eventType, filename) => onEvent(eventType, filename));
        w.on("error", () => {
            closeWatcherSafe(w);
            if (watchers.get(mapKey)?.watcher === w) watchers.delete(mapKey);
        });
        watchers.set(mapKey, { watcher: w, ino });
        return true;
    } catch (err) {
        if (err && typeof err === "object" && "code" in err) return false;
        return false;
    }
}

export function ensureAllVizWatchers(ctxDir, watchers, notifyChange, repoRoot = null) {
    const reensure = () => ensureAllVizWatchers(ctxDir, watchers, notifyChange, repoRoot);
    if (existsSync(ctxDir)) {
        const parentDir = dirname(ctxDir);
        if (watchers.has(parentDir)) {
            closeWatcherSafe(watchers.get(parentDir).watcher);
            watchers.delete(parentDir);
        }
        watchDirSafe(watchers, ctxDir, () => {
            reensure();
            notifyChange();
        });
    } else {
        const expectedName = basename(ctxDir);
        watchDirSafe(watchers, dirname(ctxDir), (_ev, filename) => {
            if (!filename || String(filename) === expectedName) {
                reensure();
                notifyChange();
            }
        });
    }
    for (const subDir of [join(ctxDir, ".graph"), join(ctxDir, ".cache")]) {
        watchDirSafe(watchers, subDir, (ev) => {
            if (ev === "rename") reensure();
            notifyChange();
        });
    }
    const effectiveRoot = repoRoot ? resolve(repoRoot) : basename(ctxDir) === "plexer" ? dirname(ctxDir) : null;
    if (effectiveRoot) {
        const ignoreFile = join(effectiveRoot, ".plexerignore");
        const ignoreDirKey = `ignore-dir:${effectiveRoot}`;
        if (existsSync(ignoreFile)) {
            if (watchers.has(ignoreDirKey)) {
                closeWatcherSafe(watchers.get(ignoreDirKey).watcher);
                watchers.delete(ignoreDirKey);
            }
            watchDirSafe(watchers, ignoreFile, (ev) => {
                if (ev === "rename") reensure();
                notifyChange();
            });
        } else {
            if (watchers.has(ignoreFile)) {
                closeWatcherSafe(watchers.get(ignoreFile).watcher);
                watchers.delete(ignoreFile);
            }
            if (repoRoot) {
                watchDirSafe(
                    watchers,
                    effectiveRoot,
                    (_ev, filename) => {
                        if (!filename || String(filename) === ".plexerignore") {
                            reensure();
                            notifyChange();
                        }
                    },
                    ignoreDirKey,
                );
            }
        }
    }
}

function createVizDeltaBroadcaster(opts, repoRoot, sseClients) {
    const absCtx = resolve(opts.contextDir);
    let lastDeltaSnap = null,
        lastHealthStamp = healthRevStamp(repoRoot, absCtx),
        debounce = null;
    const loadAugmented = () => {
        const g = loadGraphCached(opts.contextDir);
        return g ? augmentGraphWithRepoFiles(g, repoRoot, opts.contextDir) : null;
    };
    const sendDelta = (payload) =>
        broadcastVizSseFrame(sseClients, `event: delta\ndata: ${JSON.stringify(payload)}\n\n`);
    const emitDeltaOrChange = () => {
        if (sseClients.size === 0) return;
        const nextRev = graphRevStamp(absCtx),
            nextHealth = healthRevStamp(repoRoot, absCtx);
        const healthChanged = nextHealth !== lastHealthStamp;
        lastHealthStamp = nextHealth;
        if (lastDeltaSnap && nextRev !== lastDeltaSnap.rev) {
            const nextGraph = loadAugmented(),
                delta = computeGraphDelta(lastDeltaSnap, nextGraph, nextRev);
            if (nextGraph) lastDeltaSnap = snapshotGraphForDelta(nextGraph, nextRev);
            if (delta) {
                sendDelta({ ...delta, healthChanged });
                return;
            }
        } else if (lastDeltaSnap && healthChanged) {
            sendDelta({
                rev: nextRev,
                addedNodes: [],
                updatedNodes: [],
                removedNodeIds: [],
                addedEdges: [],
                removedEdges: [],
                healthChanged: true,
            });
            return;
        }
        broadcastVizSseFrame(sseClients, "data: change\n\n");
    };
    return {
        refreshDeltaBaseline(rev) {
            if (lastDeltaSnap?.rev !== rev) {
                const g = loadAugmented();
                if (g) lastDeltaSnap = snapshotGraphForDelta(g, rev);
            }
        },
        notifyChange() {
            clearTimeout(debounce);
            debounce = setTimeout(emitDeltaOrChange, WATCH_DEBOUNCE_MS);
            debounce.unref?.();
        },
        clearPending: () => clearTimeout(debounce),
    };
}

function listen(server, port) {
    return new Promise((resolveListen, rejectListen) => {
        const onListening = () => {
            server.removeListener("error", onError);
            resolveListen(true);
        };
        const onError = (err) => {
            server.removeListener("listening", onListening);
            if (err.code === "EADDRINUSE") resolveListen(false);
            else rejectListen(err);
        };
        server.once("error", onError);
        server.listen(port, "127.0.0.1", onListening);
    });
}

async function bindVizPortWithFallback(server, requestedPort) {
    if (requestedPort !== undefined && requestedPort !== null) {
        if (!Number.isInteger(requestedPort) || requestedPort < 0 || requestedPort > 65535) {
            throw new RangeError(`Invalid viz port "${requestedPort}" — expected integer 0..65535.`);
        }
    }
    if (requestedPort === 0 && (await listen(server, 0))) {
        const addr = server.address();
        if (addr && typeof addr === "object" && addr.port) return addr.port;
    }
    const basePort =
        Number.isInteger(requestedPort) && requestedPort > 0 && requestedPort <= 65535 ? requestedPort : 4400;
    for (let i = 0; i < PORT_ATTEMPTS && basePort + i <= 65535; i++) {
        if (await listen(server, basePort + i)) return basePort + i;
    }
    throw new Error(`no free port in ${basePort}–${Math.min(65535, basePort + PORT_ATTEMPTS - 1)}`);
}

export async function startVizServer(opts) {
    const resolvedOpts = { ...opts, viewerDir: opts?.viewerDir || DEFAULT_VIEWER_DIR };
    const repoRoot = resolve(resolvedOpts.root ?? dirname(resolvedOpts.contextDir));
    const realRepoRoot = tryRealpath(repoRoot);
    const sseClients = new Set();
    let port = 0;
    const broadcaster = createVizDeltaBroadcaster(resolvedOpts, repoRoot, sseClients);

    const apiRoutes = {
        "/api/context-graph": (_u, _m, _req, res) =>
            sendJson(res, 200, { nodes: [], edges: [], meta: { repoName: resolvedOpts.repoName, standalone: true } }),
        "/api/code-graph": (_u, method, req, res) => {
            const cached = getCachedCodeGraphPayload(resolvedOpts.contextDir, repoRoot);
            if (!cached) {
                sendJson(res, 404, { error: "no wiring graph in this context dir — run `plexer build` first" });
                return;
            }
            broadcaster.refreshDeltaBaseline(cached.rev);
            sendCachedJsonResponse(req, method, res, cached);
        },
        "/api/source": (parsedUrl, _m, _req, res) => {
            const { status, body } = readJailedSourceExcerpt(repoRoot, realRepoRoot, resolvedOpts.contextDir, {
                relPath: parsedUrl.searchParams.get("path") ?? "",
                spanParam: parsedUrl.searchParams.get("span") ?? "",
                full: parsedUrl.searchParams.get("full") === "1",
            });
            sendJson(res, status, body);
        },
        "/api/health": (_u, _m, _req, res) =>
            sendJson(
                res,
                200,
                buildHealthSummaryFromSqlite(resolvedOpts.contextDir) ?? { open_count: 0, by_file: {}, scores: null },
            ),
        "/api/treemap-data": (_u, method, req, res) => {
            const cached = getCachedTreemapDataPayload(repoRoot, resolvedOpts.contextDir);
            if (!cached?.json) sendJson(res, 404, { error: "treemap unavailable — build index first" });
            else sendCachedJsonResponse(req, method, res, cached);
        },
        "/events": (_u, method, req, res) => handleVizEventsRequest(req, res, method, sseClients),
    };

    const server = createServer((req, res) => {
        try {
            const v = acceptVizHttpRequest(req, res, port);
            if (!v || serveVizStaticAsset(v.parsedUrl.pathname, v.method, req, res, resolvedOpts.viewerDir)) return;
            const handler = Object.hasOwn(apiRoutes, v.parsedUrl.pathname) ? apiRoutes[v.parsedUrl.pathname] : null;
            if (handler) {
                handler(v.parsedUrl, v.method, req, res);
                return;
            }
            res.writeHead(404, { "content-type": "text/plain", ...SECURITY_HEADERS });
            res.end(v.method === "HEAD" ? undefined : "not found");
        } catch {
            if (!res.headersSent) sendJson(res, 500, { error: "internal server error" });
            else res.destroy();
        }
    });

    port = await bindVizPortWithFallback(server, resolvedOpts?.port);
    const watchers = new Map();
    ensureAllVizWatchers(resolvedOpts.contextDir, watchers, broadcaster.notifyChange, repoRoot);
    const heartbeatTimer = setInterval(() => {
        if (sseClients.size > 0) broadcastVizSseFrame(sseClients, ": ping\n\n");
    }, SSE_HEARTBEAT_MS);
    heartbeatTimer.unref?.();

    let closePromise = null;
    return {
        url: `http://127.0.0.1:${port}`,
        port,
        close() {
            if (closePromise) return closePromise;
            broadcaster.clearPending();
            clearInterval(heartbeatTimer);
            for (const entry of watchers.values()) closeWatcherSafe(entry.watcher);
            watchers.clear();
            for (const client of sseClients) client.end();
            sseClients.clear();
            server.closeAllConnections?.();
            closePromise = new Promise((ok, err) => server.close((e) => (e ? err(e) : ok())));
            return closePromise;
        },
    };
}
