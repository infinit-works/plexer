/**
 * Adaptive zero-hydration `node:sqlite` query layer (`src/storage/sqlite-query.js`).
 *
 * Executes point, prefix, edge-walk, and file-blast queries directly against indexed
 * SQLite tables without hydrating all graph nodes/edges into V8 heap RAM.
 */
import { resolve } from "node:path";
import { WALK_RELATIONS, isArtifactNode, isInterfaceDispatchEdge } from "../util/graph-types.js";
import { isFileLikeNode, lruMapSet, registerGraphCacheClearer } from "../util/fs.js";
import { stripNodeOrdinals } from "../util/id.js";
import { isTestPath, normalizePathPrefix, pathUnderPrefix, toPosixPath } from "../util/paths.js";
import { spanStart } from "../util/spans.js";
import {
    SQLITE_SCHEMA_VERSION,
    decodeEdgeRow,
    decodeNodeRow,
    getSqliteMeta,
    openSqliteStore,
    padBucketArgs,
    prepareStmt,
    queryDecodedRows,
    readGraphMetaFromSqlite,
    registerSqliteQueryCacheInvalidator,
    sameWalRevision,
    sqliteStoreExists,
    sqliteWalRevision,
} from "./sqlite-store.js";

export const LARGE_REPO_HYDRATION_THRESHOLD = 15000;

const MAX_CACHED_DIRS = 12;
const MAX_FILE_NODES_CACHE = 256;
const MAX_NODE_BY_ID_CACHE = 1024;
const MAX_NODES_BY_NAME_CACHE = 128;
const MAX_IN_DEGREE_CACHE = 512;
const VALID_MEMO_TTL_MS = 25;

const NODE_COLS_SQL = "id, path, kind, name, span, signature, exported, origin, owner, body_hash, chars, summary, extra_json";
const EDGE_COLS_SQL = "source, relation, target, confidence, type_only, sites_blob, meta_json";
const FILE_LIKE_KINDS_SQL = "'file','doc','manifest','workflow','web','asset','config','other'";
const WALK_NO_DISPATCH_RELATIONS_SQL = "'calls','references','imports','dynamic_load','implements','extends','reexports','schema_link'";
const WALK_ALL_RELATIONS_SQL = "'calls','references','imports','dynamic_load','implements','extends','reexports','interface_dispatch','schema_link'";

const dirCaches = new Map();

registerGraphCacheClearer((outDir) => {
    if (outDir !== undefined && outDir !== null) dirCaches.delete(resolve(outDir));
    else dirCaches.clear();
});
registerSqliteQueryCacheInvalidator((outDir) => {
    if (outDir !== undefined && outDir !== null) dirCaches.delete(resolve(outDir));
    else dirCaches.clear();
});


const cmpStr = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const escapeSqlLike = (s) => String(s).replace(/[\\%_]/g, "\\$&");

const decodeNodeObj = (r) => decodeNodeRow(r.id, r.path, r.kind, r.name, r.span, r.signature, r.exported, r.origin, r.owner, r.body_hash, r.chars, r.summary, r.extra_json);

const queryDecodedNodes = (store, sql, args) => queryDecodedRows(
    store, sql, args,
    (r) => decodeNodeRow(r[0], r[1], r[2], r[3], r[4], r[5], r[6], r[7], r[8], r[9], r[10], r[11], r[12]),
    decodeNodeObj,
);
const queryDecodedEdges = (store, sql, args) => queryDecodedRows(
    store, sql, args,
    (r) => decodeEdgeRow(r[0], r[1], r[2], r[3], r[4], r[5], r[6]),
    (r) => decodeEdgeRow(r.source, r.relation, r.target, r.confidence, r.type_only, r.sites_blob, r.meta_json),
);

function sortFileNodes(nodes) {
    return nodes.sort((a, b) =>
        spanStart(a.span, 0) - spanStart(b.span, 0)
        || (a.kind === "file" ? -1 : b.kind === "file" ? 1 : 0)
        || cmpStr(a.id, b.id));
}

function sortEdgesDeterministic(edges) {
    return edges.sort((a, b) => cmpStr(a.source, b.source) || cmpStr(a.relation, b.relation) || cmpStr(a.target, b.target));
}

function createEmptyDirCache(rev) {
    return {
        rev,
        store: null,
        validatedAt: 0,
        nodeCount: null,
        meta: undefined,
        indexedFiles: null,
        codeFileEntries: null,
        fileNodes: new Map(),
        nodeById: new Map(),
        nodesByName: new Map(),
        inDegree: new Map(),
    };
}

function isSameSqliteRevision(a, b) {
    return sameWalRevision(a, b);
}

function getValidStoreAndCache(outDir) {
    if (!outDir) return null;
    const absDir = resolve(outDir);
    const now = Date.now();
    const existing = dirCaches.get(absDir);
    if (existing?.store && !existing.store.closed && (now - existing.validatedAt) < VALID_MEMO_TTL_MS) {
        return { store: existing.store, cache: existing, absDir };
    }
    if (!sqliteStoreExists(absDir)) {
        if (existing) dirCaches.delete(absDir);
        return null;
    }
    let store;
    try {
        store = openSqliteStore(absDir, { create: false, readOnly: true });
        if (!store || store.closed) return null;
        if (getSqliteMeta(store, "schema_version") !== String(SQLITE_SCHEMA_VERSION)) return null;
        if (!getSqliteMeta(store, "graph_meta_json")) return null;
    } catch (err) {
        if (err && typeof err === "object" && ("code" in err || "errcode" in err)) return null;
        throw err;
    }
    const rev = sqliteWalRevision(absDir, store);
    if (!rev) return null;
    let cache = dirCaches.get(absDir);
    if (!cache || !isSameSqliteRevision(cache.rev, rev)) {
        cache = createEmptyDirCache(rev);
        lruMapSet(dirCaches, absDir, cache, MAX_CACHED_DIRS);
    } else {
        cache.rev = rev;
        lruMapSet(dirCaches, absDir, cache, MAX_CACHED_DIRS);
    }
    cache.store = store;
    cache.validatedAt = now;
    return { store, cache, absDir };
}

function normalizeIdList(ids) {
    if (typeof ids === "string") return ids ? [ids] : [];
    if (!ids || typeof ids[Symbol.iterator] !== "function") return [];
    const seen = new Set();
    const out = [];
    for (const id of ids) {
        if (typeof id === "string" && id.length > 0 && !seen.has(id)) {
            seen.add(id);
            out.push(id);
        }
    }
    return out;
}

function normalizeRelationList(relations) {
    if (relations === null || relations === undefined || relations === "*") return null;
    if (typeof relations === "string") return relations ? [relations] : [];
    if (typeof relations[Symbol.iterator] === "function") {
        const seen = new Set();
        const out = [];
        for (const r of relations) {
            if (typeof r === "string" && r.length > 0 && !seen.has(r)) {
                seen.add(r);
                out.push(r);
            }
        }
        return out;
    }
    return null;
}


export function getSqliteNodeCount(outDir) {
    const ctx = getValidStoreAndCache(outDir);
    if (!ctx) return 0;
    if (ctx.cache.nodeCount !== null) return ctx.cache.nodeCount;
    const count = Number(prepareStmt(ctx.store, "SELECT COUNT(*) AS c FROM graph_nodes").get()?.c ?? 0);
    ctx.cache.nodeCount = count;
    return count;
}

export function queryGraphMetaSqlite(outDir) {
    const ctx = getValidStoreAndCache(outDir);
    if (!ctx) return null;
    if (ctx.cache.meta !== undefined) return ctx.cache.meta;
    const meta = readGraphMetaFromSqlite(ctx.store);
    ctx.cache.meta = meta;
    return meta;
}

export function shouldUseZeroHydration(outDir, { hasWarmGraph = false, threshold = LARGE_REPO_HYDRATION_THRESHOLD } = {}) {
    if (!outDir || !sqliteStoreExists(outDir)) return false;
    const ctx = getValidStoreAndCache(outDir);
    if (!ctx) return false;
    if (!hasWarmGraph) return true;
    const limit = Number.isFinite(Number(threshold)) ? Number(threshold) : LARGE_REPO_HYDRATION_THRESHOLD;
    return getSqliteNodeCount(outDir) > limit;
}

export function queryFileNodesSqlite(outDir, relPath) {
    if (!relPath || typeof relPath !== "string") return [];
    const ctx = getValidStoreAndCache(outDir);
    if (!ctx) return [];
    const cached = ctx.cache.fileNodes.get(relPath);
    if (cached !== undefined) {
        lruMapSet(ctx.cache.fileNodes, relPath, cached, MAX_FILE_NODES_CACHE);
        return cached.slice();
    }
    const rows = sortFileNodes(queryDecodedNodes(
        ctx.store,
        `SELECT ${NODE_COLS_SQL} FROM graph_nodes WHERE path = ?`,
        [relPath],
    ));
    lruMapSet(ctx.cache.fileNodes, relPath, rows, MAX_FILE_NODES_CACHE);
    for (const n of rows) lruMapSet(ctx.cache.nodeById, n.id, n, MAX_NODE_BY_ID_CACHE);
    return rows.slice();
}

export function queryNodeByIdSqlite(outDir, id) {
    if (!id || typeof id !== "string") return null;
    const ctx = getValidStoreAndCache(outDir);
    if (!ctx) return null;
    if (ctx.cache.nodeById.has(id)) {
        const hit = ctx.cache.nodeById.get(id);
        lruMapSet(ctx.cache.nodeById, id, hit, MAX_NODE_BY_ID_CACHE);
        return hit;
    }
    const row = prepareStmt(ctx.store, `SELECT ${NODE_COLS_SQL} FROM graph_nodes WHERE id = ?`).get(id);
    const decoded = row ? decodeNodeObj(row) : null;
    lruMapSet(ctx.cache.nodeById, id, decoded, MAX_NODE_BY_ID_CACHE);
    return decoded;
}

export function queryNodesByIdsSqlite(outDir, ids) {
    const out = new Map();
    const idList = normalizeIdList(ids);
    if (idList.length === 0) return out;
    const ctx = getValidStoreAndCache(outDir);
    if (!ctx) return out;
    const missing = [];
    for (const id of idList) {
        if (ctx.cache.nodeById.has(id)) {
            const hit = ctx.cache.nodeById.get(id);
            lruMapSet(ctx.cache.nodeById, id, hit, MAX_NODE_BY_ID_CACHE);
            if (hit) out.set(id, hit);
        } else {
            missing.push(id);
        }
    }
    if (missing.length > 0) {
        const found = new Set();
        for (let off = 0; off < missing.length; off += 250) {
            const slice = missing.slice(off, off + 250);
            const ph = slice.map(() => "?").join(",");
            const rows = queryDecodedNodes(ctx.store, `SELECT ${NODE_COLS_SQL} FROM graph_nodes WHERE id IN (${ph})`, slice);
            for (const n of rows) {
                found.add(n.id);
                out.set(n.id, n);
                lruMapSet(ctx.cache.nodeById, n.id, n, MAX_NODE_BY_ID_CACHE);
            }
        }
        for (const id of missing) {
            if (!found.has(id)) lruMapSet(ctx.cache.nodeById, id, null, MAX_NODE_BY_ID_CACHE);
        }
    }
    return out;
}

function matchesSymbolNameQuery(n, lowerQuery, hasHash, suffixHash, suffixDot) {
    if (isFileLikeNode(n) || isArtifactNode(n)) return false;
    if (n.name.toLowerCase() === lowerQuery) return true;
    const cid = stripNodeOrdinals(n);
    return hasHash ? (cid === lowerQuery || cid.endsWith(`/${lowerQuery}`)) : (cid.endsWith(suffixHash) || cid.endsWith(suffixDot));
}

function buildPathPrefixSqlClause(normPrefix) {
    if (Array.isArray(normPrefix)) {
        const list = normPrefix.filter((p) => typeof p === "string" && p.length > 0);
        if (list.length === 0) return { sql: "", args: [] };
        const parts = [];
        const args = [];
        for (const p of list) {
            parts.push("(path = ? OR (path >= ? AND path < ?))");
            args.push(p, `${p}/`, `${p}0`);
        }
        return { sql: ` AND (${parts.join(" OR ")})`, args };
    }
    if (typeof normPrefix === "string" && normPrefix.length > 0) {
        return { sql: " AND (path = ? OR (path >= ? AND path < ?))", args: [normPrefix, `${normPrefix}/`, `${normPrefix}0`] };
    }
    return { sql: "", args: [] };
}

function filterSymbolCandidatesByName(candidates, trimmed, lowerQuery, hasHash, hasColon, suffixHash, suffixDot) {
    let matched = candidates.filter((n) => matchesSymbolNameQuery(n, lowerQuery, hasHash, suffixHash, suffixDot));
    if (matched.length === 0 && (hasColon || hasHash)) {
        const sepIdx = Math.max(lowerQuery.lastIndexOf(":"), lowerQuery.lastIndexOf("#"));
        const left = lowerQuery.slice(0, sepIdx).replace(/[:#]$/, "");
        const right = lowerQuery.slice(sepIdx + 1);
        const rightShort = right.includes(".") ? right.slice(right.lastIndexOf(".") + 1) : right;
        if (left && right) {
            if (left.includes("/") || /\.[a-z0-9]+$/.test(left)) {
                matched = candidates.filter((n) => !isFileLikeNode(n) && !isArtifactNode(n)
                    && (n.path.toLowerCase() === left || n.path.toLowerCase().endsWith(`/${left}`))
                    && (n.name.toLowerCase() === right || n.name.toLowerCase() === rightShort
                        || n.id.toLowerCase().endsWith(`#${right}`) || n.id.toLowerCase().endsWith(`.${right}`)));
            }
            if (matched.length === 0) {
                const dotted = `${left}.${right}`;
                matched = candidates.filter((n) => matchesSymbolNameQuery(n, dotted, false, `#${dotted}`, `.${dotted}`));
            }
        }
    }
    if (matched.length === 0 && (trimmed.includes(".") || trimmed.includes(":"))) {
        const lastSep = Math.max(trimmed.lastIndexOf("."), trimmed.lastIndexOf(":"));
        const prefix = trimmed.slice(0, lastSep).toLowerCase();
        const seg = trimmed.slice(lastSep + 1).toLowerCase();
        if (seg) {
            const allSeg = candidates.filter((n) => !isFileLikeNode(n) && !isArtifactNode(n) && n.name.toLowerCase() === seg);
            matched = prefix
                ? allSeg.filter((n) => n.owner?.toLowerCase() === prefix
                    || n.signature?.toLowerCase().includes(`${prefix}.${seg}`)
                    || n.path.toLowerCase().includes(prefix.replace(/\./g, "/")))
                : allSeg;
        }
    }
    return matched;
}

function querySymbolCandidatesByName(store, trimmed, lowerQuery, pathClause) {
    const hasHash = lowerQuery.includes("#");
    const hasColon = lowerQuery.includes(":");
    const hasDot = lowerQuery.includes(".");
    const suffixHash = `#${lowerQuery}`;
    const suffixDot = `.${lowerQuery}`;
    const esc = escapeSqlLike(lowerQuery);

    const exactTerms = new Set([lowerQuery]);
    let likeWhere = "";
    let likeArgs = [];

    if (hasHash || hasColon) {
        const sepIdx = Math.max(lowerQuery.lastIndexOf(":"), lowerQuery.lastIndexOf("#"));
        const left = lowerQuery.slice(0, sepIdx).replace(/[:#]$/, "");
        const right = lowerQuery.slice(sepIdx + 1);
        const rightShort = right.includes(".") ? right.slice(right.lastIndexOf(".") + 1) : right;
        const dotted = left && right ? `${left}.${right}` : "";
        if (right) exactTerms.add(right);
        if (rightShort) exactTerms.add(rightShort);
        if (dotted) exactTerms.add(dotted);
        const escDot = escapeSqlLike(dotted);
        const clauses = ["LOWER(id) LIKE ? ESCAPE '\\'"];
        likeArgs = [`%${esc}%`];
        if (dotted) { clauses.push("LOWER(id) LIKE ? ESCAPE '\\'"); likeArgs.push(`%${escDot}%`); }
        if (right) { clauses.push("LOWER(id) LIKE ? ESCAPE '\\'"); likeArgs.push(`%${escapeSqlLike(right)}%`); }
        likeWhere = ` AND (${clauses.join(" OR ")})`;
    } else if (hasDot) {
        const lastDot = lowerQuery.lastIndexOf(".");
        const seg = lowerQuery.slice(lastDot + 1);
        if (seg) exactTerms.add(seg);
        likeWhere = " AND (LOWER(id) LIKE ? ESCAPE '\\' OR LOWER(id) LIKE ? ESCAPE '\\')";
        likeArgs = [`%#${esc}%`, `%.${esc}%`];
    } else {
        likeWhere = " AND (LOWER(id) LIKE ? ESCAPE '\\' OR LOWER(id) LIKE ? ESCAPE '\\')";
        likeArgs = [`%#${esc}%`, `%.${esc}%`];
    }

    // 1. Fast indexed pass on LOWER(name) using idx_graph_nodes_name_lower.
    const termList = [...exactTerms].filter(Boolean);
    if (termList.length > 0) {
        const nameClause = termList.length === 1
            ? " AND LOWER(name) = ?"
            : ` AND LOWER(name) IN (${termList.map(() => "?").join(",")})`;
        const exactSql = `SELECT ${NODE_COLS_SQL} FROM graph_nodes WHERE kind NOT IN (${FILE_LIKE_KINDS_SQL})${pathClause.sql}${nameClause} ORDER BY id`;
        const exactCandidates = queryDecodedNodes(store, exactSql, [...pathClause.args, ...termList]);
        const exactMatched = filterSymbolCandidatesByName(exactCandidates, trimmed, lowerQuery, hasHash, hasColon, suffixHash, suffixDot);
        if (exactMatched.length > 0) return exactMatched;
    }

    // 2. Fallback LIKE scan on LOWER(id) only when indexed LOWER(name) found no match.
    const fallbackSql = `SELECT ${NODE_COLS_SQL} FROM graph_nodes WHERE kind NOT IN (${FILE_LIKE_KINDS_SQL})${pathClause.sql}${likeWhere} ORDER BY id`;
    const fallbackCandidates = queryDecodedNodes(store, fallbackSql, [...pathClause.args, ...likeArgs]);
    return filterSymbolCandidatesByName(fallbackCandidates, trimmed, lowerQuery, hasHash, hasColon, suffixHash, suffixDot);
}

export function queryNodesByNameSqlite(outDir, name, { pathPrefix = null, limit = 64 } = {}) {
    const trimmed = String(name ?? "").trim();
    if (!trimmed) return [];
    const ctx = getValidStoreAndCache(outDir);
    if (!ctx) return [];
    const normPrefix = pathPrefix ? normalizePathPrefix(pathPrefix) : "";
    const cap = limit === Infinity || limit === null || Number(limit) <= 0 ? Infinity : Math.floor(Number(limit));
    const cacheKey = `${trimmed.toLowerCase()}\0${Array.isArray(normPrefix) ? normPrefix.join(",") : normPrefix}\0${cap}`;
    const cached = ctx.cache.nodesByName.get(cacheKey);
    if (cached !== undefined) {
        lruMapSet(ctx.cache.nodesByName, cacheKey, cached, MAX_NODES_BY_NAME_CACHE);
        return cached.slice();
    }
    const lowerQuery = trimmed.toLowerCase();
    const pathClause = buildPathPrefixSqlClause(normPrefix);
    let matched = querySymbolCandidatesByName(ctx.store, trimmed, lowerQuery, pathClause);
    if (normPrefix && normPrefix.length > 0) {
        matched = matched.filter((n) => pathUnderPrefix(n.path, normPrefix));
    }
    if (matched.length > 1) {
        matched.sort((a, b) => Number(Boolean(b.exported)) - Number(Boolean(a.exported)) || cmpStr(a.id, b.id));
    }
    const finalList = Number.isFinite(cap) && matched.length > cap ? matched.slice(0, cap) : matched;
    lruMapSet(ctx.cache.nodesByName, cacheKey, finalList, MAX_NODES_BY_NAME_CACHE);
    for (const n of finalList) lruMapSet(ctx.cache.nodeById, n.id, n, MAX_NODE_BY_ID_CACHE);
    return finalList.slice();
}

const EDGE_IN_CHUNK_MAX = 256;
const POW2_PLACEHOLDERS = new Map();
function placeholdersForBucket(size) {
    let ph = POW2_PLACEHOLDERS.get(size);
    if (!ph) {
        ph = Array(size).fill("?").join(",");
        POW2_PLACEHOLDERS.set(size, ph);
    }
    return ph;
}

function queryDirectionalEdges(outDir, column, ids, { relations = null, maxEdges = 500 } = {}) {
    const idList = normalizeIdList(ids);
    if (idList.length === 0) return [];
    const relList = normalizeRelationList(relations);
    if (relList !== null && relList.length === 0) return [];
    const ctx = getValidStoreAndCache(outDir);
    if (!ctx) return [];

    const cap = maxEdges === Infinity || maxEdges === null || Number(maxEdges) <= 0 ? Infinity : Math.floor(Number(maxEdges));
    const relClause = relList ? ` AND relation IN (${relList.map(() => "?").join(",")})` : "";
    const out = [];
    for (let off = 0; off < idList.length; off += EDGE_IN_CHUNK_MAX) {
        if (out.length >= cap) break;
        const slice = idList.slice(off, off + EDGE_IN_CHUNK_MAX);
        let bucket = 1;
        while (bucket < slice.length && bucket < EDGE_IN_CHUNK_MAX) bucket <<= 1;
        const padded = padBucketArgs(slice, bucket);
        const ph = placeholdersForBucket(bucket);
        const remaining = Number.isFinite(cap) ? cap - out.length : null;
        const limitClause = remaining !== null ? " ORDER BY source, relation, target LIMIT ?" : "";
        const sql = `SELECT ${EDGE_COLS_SQL} FROM graph_edges WHERE ${column} IN (${ph})${relClause}${limitClause}`;
        const args = relList ? [...padded, ...relList] : [...padded];
        if (remaining !== null) args.push(remaining);
        const rows = queryDecodedEdges(ctx.store, sql, args);
        for (let i = 0; i < rows.length; i++) out.push(rows[i]);
    }
    return sortEdgesDeterministic(out);
}

export function queryIncomingEdgesSqlite(outDir, targetIds, { relations = null, maxEdges = 500 } = {}) {
    return queryDirectionalEdges(outDir, "target", targetIds, { relations, maxEdges });
}

export function queryOutgoingEdgesSqlite(outDir, sourceIds, { relations = null, maxEdges = 500 } = {}) {
    return queryDirectionalEdges(outDir, "source", sourceIds, { relations, maxEdges });
}

export function queryInDegreeSqlite(outDir, nodeId, { includeInterfaceDispatch = false } = {}) {
    if (!nodeId || typeof nodeId !== "string") return 0;
    const ctx = getValidStoreAndCache(outDir);
    if (!ctx) return 0;
    const key = includeInterfaceDispatch ? `d:${nodeId}` : nodeId;
    const cached = ctx.cache.inDegree.get(key);
    if (cached !== undefined) {
        lruMapSet(ctx.cache.inDegree, key, cached, MAX_IN_DEGREE_CACHE);
        return cached;
    }
    const sql = includeInterfaceDispatch
        ? `SELECT COUNT(*) AS c FROM graph_edges WHERE target = ? AND relation IN (${WALK_ALL_RELATIONS_SQL})`
        : `SELECT COUNT(*) AS c FROM graph_edges WHERE target = ? AND relation IN (${WALK_NO_DISPATCH_RELATIONS_SQL}) AND confidence != 'interface_dispatch'`;
    const deg = Number(prepareStmt(ctx.store, sql).get(nodeId)?.c ?? 0);
    lruMapSet(ctx.cache.inDegree, key, deg, MAX_IN_DEGREE_CACHE);
    return deg;
}

export function queryCodeFileEntriesSqlite(outDir, { prefix = null } = {}) {
    const ctx = getValidStoreAndCache(outDir);
    if (!ctx) return [];
    let entries = ctx.cache.codeFileEntries;
    if (!entries) {
        const rows = prepareStmt(ctx.store, "SELECT id, path FROM graph_nodes WHERE kind = 'file' AND path != '' ORDER BY id").all();
        entries = rows.map((r) => ({ id: r.id, kind: "file", path: r.path }));
        ctx.cache.codeFileEntries = entries;
    }
    if (!prefix) return entries.slice();
    const norm = normalizePathPrefix(prefix);
    if (!norm || (Array.isArray(norm) && norm.length === 0)) return entries.slice();
    return entries.filter((f) => pathUnderPrefix(f.path, norm));
}

export function queryIndexedFilesSqlite(outDir, { prefix = null, codeFilesOnly = false } = {}) {
    const ctx = getValidStoreAndCache(outDir);
    if (!ctx) return [];
    let allPaths;
    if (codeFilesOnly) {
        const entries = queryCodeFileEntriesSqlite(outDir);
        allPaths = [...new Set(entries.map((e) => e.path))].sort();
    } else {
        allPaths = ctx.cache.indexedFiles;
        if (!allPaths) {
            const rows = prepareStmt(ctx.store, "SELECT DISTINCT path FROM graph_nodes WHERE path != '' ORDER BY path").all();
            allPaths = rows.map((r) => r.path);
            ctx.cache.indexedFiles = allPaths;
        }
    }
    if (!prefix) return allPaths.slice();
    const norm = normalizePathPrefix(prefix);
    if (!norm || (Array.isArray(norm) && norm.length === 0)) return allPaths.slice();
    return allPaths.filter((p) => pathUnderPrefix(p, norm));
}

function edgePassesConfidence(edge, confidence) {
    if (!edge) return false;
    if (confidence === "all") return true;
    if (isInterfaceDispatchEdge(edge)) return false;
    return confidence !== "extracted" || !edge.confidence || edge.confidence === "extracted";
}

export function queryMultiHopCallersSqlite(outDir, seedIds, { depth = 2, relations = null, maxNodes = 400, direction = "in", confidence = "all" } = {}) {
    const seeds = normalizeIdList(seedIds);
    if (seeds.length === 0) return { edges: [], nodesById: new Map(), truncated: false };
    const ctx = getValidStoreAndCache(outDir);
    if (!ctx) return { edges: [], nodesById: new Map(), truncated: false };

    const numDepth = Number(depth);
    const maxHops = depth === Number.POSITIVE_INFINITY ? Number.POSITIVE_INFINITY : (Number.isFinite(numDepth) ? Math.max(0, Math.floor(numDepth)) : 1);
    const numMaxNodes = Number(maxNodes);
    const nodeCap = maxNodes === Number.POSITIVE_INFINITY || maxNodes === null ? Number.POSITIVE_INFINITY : (Number.isFinite(numMaxNodes) ? Math.max(0, Math.floor(numMaxNodes)) : 400);
    const effectiveRels = relations === "*" ? null : (relations !== null && relations !== undefined ? normalizeRelationList(relations) : [...WALK_RELATIONS]);
    if (effectiveRels !== null && effectiveRels.length === 0) {
        return { edges: [], nodesById: queryNodesByIdsSqlite(outDir, seeds), truncated: false };
    }

    const isOut = direction === "out";
    const visited = new Set(seeds);
    const seedCount = seeds.length;
    const seenEdgeKeys = new Set();
    const collectedEdges = [];
    let frontier = seeds;
    let truncated = false;

    for (let hop = 1; hop <= maxHops && frontier.length > 0 && !truncated; hop++) {
        const rawEdges = isOut
            ? queryOutgoingEdgesSqlite(outDir, frontier, { relations: effectiveRels, maxEdges: Infinity })
            : queryIncomingEdgesSqlite(outDir, frontier, { relations: effectiveRels, maxEdges: Infinity });
        const nextFrontier = [];
        for (let i = 0; i < rawEdges.length; i++) {
            const e = rawEdges[i];
            if (!edgePassesConfidence(e, confidence)) continue;
            const other = isOut ? e.target : e.source;
            if (!visited.has(other)) {
                if (visited.size - seedCount >= nodeCap) {
                    truncated = true;
                    break;
                }
                visited.add(other);
                nextFrontier.push(other);
            }
            const edgeKey = `${e.source}\0${e.relation}\0${e.target}`;
            if (!seenEdgeKeys.has(edgeKey)) {
                seenEdgeKeys.add(edgeKey);
                collectedEdges.push(e);
            }
        }
        frontier = nextFrontier;
    }

    const nodesById = queryNodesByIdsSqlite(outDir, visited);
    return { edges: sortEdgesDeterministic(collectedEdges), nodesById, truncated };
}

export function queryFileBlastSqlite(outDir, changedRelPaths, { depth = 1, maxNodes = 400 } = {}) {
    const rawPaths = typeof changedRelPaths === "string" ? [changedRelPaths] : (changedRelPaths ? [...changedRelPaths] : []);
    const changedList = [...new Set(rawPaths.map((p) => toPosixPath(String(p ?? "")).replace(/^\.\//, "").replace(/^\/+/, "")).filter(Boolean))].sort();
    if (changedList.length === 0) return { touchedNodes: [], impactedFiles: [], impactedTests: [], edges: [], truncated: false };
    const ctx = getValidStoreAndCache(outDir);
    if (!ctx) return { touchedNodes: [], impactedFiles: [], impactedTests: [], edges: [], truncated: false };

    const changedSet = new Set(changedList);
    const touchedNodes = [];
    const seedIds = new Set();
    for (const rel of changedList) {
        seedIds.add(rel);
        const nodes = queryFileNodesSqlite(outDir, rel);
        for (const n of nodes) {
            touchedNodes.push(n);
            seedIds.add(n.id);
        }
    }

    const walk = queryMultiHopCallersSqlite(outDir, seedIds, {
        depth,
        relations: WALK_RELATIONS,
        maxNodes,
        direction: "in",
        confidence: "all",
    });

    const impactedFileSet = new Set();
    const impactedTestSet = new Set();
    for (const e of walk.edges) {
        const srcNode = walk.nodesById.get(e.source);
        let srcPath = srcNode?.path;
        if (!srcPath && typeof e.source === "string") {
            const hashIdx = e.source.indexOf("#");
            srcPath = hashIdx > 0 ? e.source.slice(0, hashIdx) : e.source;
        }
        if (!srcPath || changedSet.has(srcPath)) continue;
        if (isTestPath(srcPath)) impactedTestSet.add(srcPath);
        else impactedFileSet.add(srcPath);
    }

    return {
        touchedNodes,
        impactedFiles: [...impactedFileSet].sort(),
        impactedTests: [...impactedTestSet].sort(),
        edges: walk.edges,
        truncated: walk.truncated,
    };
}
