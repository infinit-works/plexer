/**
 * What the last build extracted from each file, in the table `files` of the index, and what else it needed to link
 * them.
 */
import { join, relative } from "node:path";
import { deserialize, serialize } from "node:v8";
import {
    createBatchInserter,
    decodeRawEdges,
    encodeRawEdges,
    getSqliteMeta,
    prepareStmt,
    queryNodesByPathFromSqlite,
    setSqliteMeta,
    withSqliteTransaction,
} from "../storage/sqlite-store.js";
import { extractorStamp } from "./extractor-stamp.js";

const MAX_PATHS = 250;

/** `{ size, mtimeMs, hash }` by path, or null when other code built the index. */
export function readKnownFiles(store) {
    const stamp = extractorStamp();
    if (!store || !stamp || getSqliteMeta(store, "extractor_stamp") !== stamp) return null;
    const rows = prepareStmt(store, "SELECT path, mtime_ms, size, content_hash FROM files").all();
    return new Map(rows.map((row) => [row.path, { size: row.size, mtimeMs: row.mtime_ms, hash: row.content_hash }]));
}

/** The nodes and raw edges of files, by path. */
export function readExtraction(store, paths) {
    const list = [...paths],
        found = new Map();
    for (let i = 0; i < list.length; i += MAX_PATHS) {
        const part = list.slice(i, i + MAX_PATHS);
        const rows = store.db
            .prepare(
                `SELECT path, mtime_ms, size, content_hash, raw_edges FROM files WHERE path IN (${part.map(() => "?").join(",")})`,
            )
            .all(...part);
        for (const { path, size, mtime_ms: mtimeMs, content_hash: hash, raw_edges: rawEdges } of rows) {
            found.set(path, {
                size,
                mtimeMs,
                hash,
                nodes: queryNodesByPathFromSqlite(store, path),
                rawEdges: decodeRawEdges(rawEdges),
            });
        }
    }
    return found;
}

/** Stores the options of `linkCode`. The project can be in another folder when they are read. */
export function writeResolveOptions(store, { root, configFiles, ...options }) {
    const value = { ...options, configFiles: configFiles.map((path) => relative(root, path)) };
    setSqliteMeta(store, "resolve_options", serialize(value).toString("base64"));
}

export function readResolveOptions(store, root) {
    const stored = getSqliteMeta(store, "resolve_options");
    if (!stored) return null;
    const { configFiles, ...options } = deserialize(Buffer.from(stored, "base64"));
    return { ...options, root, configFiles: configFiles.map((path) => join(root, path)) };
}

/**
 * Stores `entries` as they come from `extractSourceFiles`. The nodes are in the table `graph_nodes`. With `replaceAll`,
 * nothing else stays.
 */
export function writeExtraction(store, { entries = {}, statUpdates = [], deleted = [], replaceAll = false }) {
    withSqliteTransaction(store, () => {
        setSqliteMeta(store, "extractor_stamp", extractorStamp() ?? "");
        if (replaceAll) store.db.exec("DELETE FROM files");
        const remove = prepareStmt(store, "DELETE FROM files WHERE path = ?"),
            touch = prepareStmt(store, "UPDATE files SET mtime_ms = ?, size = ? WHERE path = ?");
        for (const path of deleted) remove.run(path);
        for (const { rel, size, mtimeMs } of statUpdates) touch.run(mtimeMs, size, rel);
        const batch = createBatchInserter(
            store,
            "INSERT OR REPLACE INTO files(path, mtime_ms, size, content_hash, raw_edges)",
            5,
            140,
        );
        for (const [path, { size, mtimeMs, hash, rawEdges }] of Object.entries(entries))
            batch.push(path, mtimeMs, size, hash, encodeRawEdges(rawEdges));
        batch.flush();
    });
}
