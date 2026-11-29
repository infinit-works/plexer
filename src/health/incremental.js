/**
 * SQLite v4 incremental health scan helpers and persistent per-file cache.
 * Allows `plexer health scan` to skip re-scanning unchanged files when the
 * SQLite v4 `graph_version`, per-file `body_hash`, file stat, and health config
 * signature match.
 */
import { createHash } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { loadGraphCached } from "../context/graph-store.js";
import {
    getSqliteMeta,
    openSqliteStore,
    prepareStmt,
    queryEdgesBySourcePathFromSqlite,
    queryIncomingEdgesFromSqlite,
    queryNodesByPathFromSqlite,
    readGraphFromSqlite,
    readGraphMetaFromSqlite,
    sqliteHasGraph,
} from "../storage/sqlite-store.js";
import { readJson, writeJsonAtomic } from "../util/state.js";
import { HEALTH_DIR, SCORE_MODEL_VERSION } from "./constants.js";

const SCAN_CACHE_FILE = "scan-cache.json";
const SCAN_CACHE_VERSION = 1;

export function scanCacheFilePath(contextDir) {
    return join(contextDir, HEALTH_DIR, SCAN_CACHE_FILE);
}

/**
 * Load the canonical graph from SQLite v4 (via `loadGraphCached` or direct `readGraphFromSqlite`).
 */
export function loadHealthGraph(contextDir) {
    if (!contextDir) return null;
    const cached = loadGraphCached(contextDir);
    if (cached) return cached;
    if (sqliteHasGraph(contextDir)) {
        return readGraphFromSqlite(contextDir)?.graph ?? null;
    }
    return null;
}

/**
 * Read SQLite v4 `graph_version`, `config_hash`, and per-file `body_hash` map without
 * hydrating edges or full node payloads. Returns `null` when SQLite v4 is absent.
 */
export function readSqliteFileHashes(contextDir) {
    if (!contextDir || !sqliteHasGraph(contextDir)) return null;
    try {
        const store = openSqliteStore(contextDir, { create: false, readOnly: true });
        if (!store) return null;
        const graphVersion = Number(getSqliteMeta(store, "graph_version") ?? 0);
        const meta = readGraphMetaFromSqlite(store);
        const fileHashes = new Map();
        const rows = prepareStmt(store, "SELECT path, body_hash FROM graph_nodes WHERE kind = 'file'").all();
        for (const r of rows) {
            if (r.path) fileHashes.set(r.path, r.body_hash || null);
        }
        return {
            graphVersion,
            configHash: meta?.config_hash || null,
            fileHashes,
        };
    } catch {
        return null;
    }
}

/**
 * Targeted SQLite v4 lookup of nodes and edges touching `relPaths` without full graph hydration.
 */
export function queryFileContextFromSqlite(contextDir, relPaths) {
    if (!contextDir || !sqliteHasGraph(contextDir) || !Array.isArray(relPaths) || relPaths.length === 0) {
        return null;
    }
    try {
        const store = openSqliteStore(contextDir, { create: false, readOnly: true });
        if (!store) return null;
        const nodes = [];
        const outEdges = [];
        const nodeIds = [];
        for (const p of relPaths) {
            for (const n of queryNodesByPathFromSqlite(store, p)) {
                nodes.push(n);
                nodeIds.push(n.id);
            }
            for (const e of queryEdgesBySourcePathFromSqlite(store, p)) {
                outEdges.push(e);
            }
        }
        const inEdges = nodeIds.length > 0 ? queryIncomingEdgesFromSqlite(store, nodeIds) : [];
        return { nodes, outEdges, inEdges };
    } catch {
        return null;
    }
}

/**
 * Compute a deterministic signature of all health config fields that affect mechanical detectors.
 */
export function computeHealthConfigSignature(config, zoneMap = null, ignoreRules = null) {
    const payload = {
        model: SCORE_MODEL_VERSION,
        excludes: Array.isArray(config?.excludes) ? [...config.excludes].sort() : [],
        zones: config?.zones && typeof config.zones === "object" ? config.zones : {},
        layers: Array.isArray(config?.layers) ? config.layers : [],
        layer_rules: Array.isArray(config?.layer_rules) ? config.layer_rules : [],
        dependencyZones: zoneMap
            ? [...zoneMap.entries()].filter(([, z]) => z === "vendor").map(([p]) => p).sort()
            : [],
        ignoreRules: Array.isArray(ignoreRules?.rules)
            ? ignoreRules.rules.map((r) => `${r.category || ""}:${r.pattern}:${r.fromConfigExclude ? 1 : 0}`)
            : [],
    };
    return createHash("sha256").update(JSON.stringify(payload)).digest("hex").slice(0, 16);
}

export function loadHealthScanCache(contextDir, configSig) {
    if (!contextDir) return { version: SCAN_CACHE_VERSION, configSig, files: {} };
    const p = scanCacheFilePath(contextDir);
    if (!existsSync(p)) return { version: SCAN_CACHE_VERSION, configSig, files: {} };
    const raw = readJson(p);
    if (!raw || raw.version !== SCAN_CACHE_VERSION || raw.configSig !== configSig || typeof raw.files !== "object") {
        return { version: SCAN_CACHE_VERSION, configSig, files: {} };
    }
    return {
        version: SCAN_CACHE_VERSION,
        configSig,
        graphVersion: raw.graphVersion ?? null,
        files: { ...raw.files },
    };
}

export function saveHealthScanCache(contextDir, cache) {
    if (!contextDir || !cache) return;
    try {
        writeJsonAtomic(scanCacheFilePath(contextDir), cache, true);
    } catch {
        /* non-fatal cache write */
    }
}

export function statRepoFileFast(rootDir, relPath) {
    if (!rootDir || !relPath) return null;
    try {
        const st = statSync(join(resolve(rootDir), relPath));
        return { mtimeMs: st.mtimeMs, size: st.size };
    } catch {
        return null;
    }
}

export function getCachedFileEntry(cache, relPath, section, bodyHash, stat) {
    if (!cache || !cache.files) return null;
    const fileRec = cache.files[relPath];
    const entry = fileRec && section ? fileRec[section] : fileRec;
    if (!entry) return null;
    if (bodyHash && entry.bodyHash && entry.bodyHash !== bodyHash) return null;
    if (stat) {
        if (entry.mtimeMs !== stat.mtimeMs || entry.size !== stat.size) return null;
    } else if (!bodyHash || !entry.bodyHash) {
        return null;
    }
    return entry;
}

export function setCachedFileEntry(cache, relPath, section, bodyHash, stat, data) {
    if (!cache || !cache.files) return;
    const fileRec = cache.files[relPath] || (cache.files[relPath] = {});
    fileRec[section] = {
        ...data,
        bodyHash: bodyHash || null,
        mtimeMs: stat?.mtimeMs ?? null,
        size: stat?.size ?? null,
    };
}
