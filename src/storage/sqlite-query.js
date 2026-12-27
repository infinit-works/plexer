/**
 * Adaptive zero-hydration `node:sqlite` query layer (`src/storage/sqlite-query.js`).
 *
 * Executes point, prefix, edge-walk, and file-blast queries directly against indexed
 * SQLite tables without hydrating all graph nodes/edges into V8 heap RAM.
 */
import { resolve } from "node:path";
import { lruMapSet, registerGraphCacheClearer } from "../util/fs.js";
import { compareUtf16, normalizePathPrefix, pathUnderPrefix } from "../util/paths.js";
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
const MAX_IN_DEGREE_CACHE = 512;
const VALID_MEMO_TTL_MS = 25;

const NODE_COLS_SQL = "id, path, kind, name, span, signature, exported, owner, body_hash, chars, summary, extra_json";
const EDGE_COLS_SQL = "source, relation, target, confidence, type_only, sites_blob, meta_json";
const WALK_NO_DISPATCH_RELATIONS_SQL =
    "'calls','references','imports','dynamic_load','implements','extends','reexports','schema_link'";
const WALK_ALL_RELATIONS_SQL =
    "'calls','references','imports','dynamic_load','implements','extends','reexports','interface_dispatch','schema_link'";

const dirCaches = new Map();

const clearDirCache = (outDir) => {
    if (outDir != null) dirCaches.delete(resolve(outDir));
    else dirCaches.clear();
};
registerGraphCacheClearer(clearDirCache);
registerSqliteQueryCacheInvalidator(clearDirCache);

const decodeNodeObj = (r) =>
    decodeNodeRow(
        r.id,
        r.path,
        r.kind,
        r.name,
        r.span,
        r.signature,
        r.exported,
        r.owner,
        r.body_hash,
        r.chars,
        r.summary,
        r.extra_json,
    );

const queryDecodedNodes = (store, sql, args) =>
    queryDecodedRows(
        store,
        sql,
        args,
        (r) => decodeNodeRow(r[0], r[1], r[2], r[3], r[4], r[5], r[6], r[7], r[8], r[9], r[10], r[11], r[12]),
        decodeNodeObj,
    );
const queryDecodedEdges = (store, sql, args) =>
    queryDecodedRows(
        store,
        sql,
        args,
        (r) => decodeEdgeRow(r[0], r[1], r[2], r[3], r[4], r[5], r[6]),
        (r) => decodeEdgeRow(r.source, r.relation, r.target, r.confidence, r.type_only, r.sites_blob, r.meta_json),
    );

function sortFileNodes(nodes) {
    return nodes.sort(
        (a, b) =>
            spanStart(a.span, 0) - spanStart(b.span, 0) ||
            (a.kind === "file" ? -1 : b.kind === "file" ? 1 : 0) ||
            compareUtf16(a.id, b.id),
    );
}

function sortEdgesDeterministic(edges) {
    return edges.sort(
        (a, b) =>
            compareUtf16(a.source, b.source) ||
            compareUtf16(a.relation, b.relation) ||
            compareUtf16(a.target, b.target),
    );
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
        inDegree: new Map(),
    };
}

function getValidStoreAndCache(outDir) {
    if (!outDir) return null;
    const absDir = resolve(outDir);
    const now = Date.now();
    const existing = dirCaches.get(absDir);
    if (existing?.store && !existing.store.closed && now - existing.validatedAt < VALID_MEMO_TTL_MS) {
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
    if (!cache || !sameWalRevision(cache.rev, rev)) {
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

export function shouldUseZeroHydration(
    outDir,
    { hasWarmGraph = false, threshold = LARGE_REPO_HYDRATION_THRESHOLD } = {},
) {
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
    const rows = sortFileNodes(
        queryDecodedNodes(ctx.store, `SELECT ${NODE_COLS_SQL} FROM graph_nodes WHERE path = ?`, [relPath]),
    );
    lruMapSet(ctx.cache.fileNodes, relPath, rows, MAX_FILE_NODES_CACHE);
    for (const n of rows) lruMapSet(ctx.cache.nodeById, n.id, n, MAX_NODE_BY_ID_CACHE);
    return rows.slice();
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
            const rows = queryDecodedNodes(
                ctx.store,
                `SELECT ${NODE_COLS_SQL} FROM graph_nodes WHERE id IN (${ph})`,
                slice,
            );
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

export function queryIncomingEdgesSqlite(outDir, targetIds, { relations = null, maxEdges = 500 } = {}) {
    const idList = normalizeIdList(targetIds);
    if (idList.length === 0) return [];
    const relList = normalizeRelationList(relations);
    if (relList !== null && relList.length === 0) return [];
    const ctx = getValidStoreAndCache(outDir);
    if (!ctx) return [];

    const cap =
        maxEdges === Infinity || maxEdges === null || Number(maxEdges) <= 0 ? Infinity : Math.floor(Number(maxEdges));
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
        const sql = `SELECT ${EDGE_COLS_SQL} FROM graph_edges WHERE target IN (${ph})${relClause}${limitClause}`;
        const args = relList ? [...padded, ...relList] : [...padded];
        if (remaining !== null) args.push(remaining);
        const rows = queryDecodedEdges(ctx.store, sql, args);
        for (let i = 0; i < rows.length; i++) out.push(rows[i]);
    }
    return sortEdgesDeterministic(out);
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
        const rows = prepareStmt(
            ctx.store,
            "SELECT id, path FROM graph_nodes WHERE kind = 'file' AND path != '' ORDER BY id",
        ).all();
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
            const rows = prepareStmt(
                ctx.store,
                "SELECT DISTINCT path FROM graph_nodes WHERE path != '' ORDER BY path",
            ).all();
            allPaths = rows.map((r) => r.path);
            ctx.cache.indexedFiles = allPaths;
        }
    }
    if (!prefix) return allPaths.slice();
    const norm = normalizePathPrefix(prefix);
    if (!norm || (Array.isArray(norm) && norm.length === 0)) return allPaths.slice();
    return allPaths.filter((p) => pathUnderPrefix(p, norm));
}
