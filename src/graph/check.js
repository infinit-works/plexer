import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { contextDirFor, wiringPath } from "../context/node-file.js";
import { isArtifactNode } from "../context/symbol-query.js";
import {
    getSqliteMeta, NON_CODE_FILE_NODE_KINDS, openSqliteStore,
    prepareArrayStmt, prepareStmt, readGraphMetaFromSqlite,
} from "../storage/sqlite-store.js";
import { walkDir } from "../util/fs.js";
import { contentHash } from "../util/id.js";
import { invalidateRepoFileCache } from "../util/read-cache.js";
import { readWalkConfig } from "./walk-config.js";
import { computeRepoConfigHash } from "./build.js";
import { extractorStamp } from "./extractor-stamp.js";
import { listSourceStats } from "./source-files.js";
import { emptyExtractCache, extractSourceFiles, readExtractCache, readExtractCacheStats } from "./extract-cache.js";
import { isClean, probeDrift, readFingerprint } from "./fingerprint.js";

const NON_CODE_KINDS_SQL = [...NON_CODE_FILE_NODE_KINDS].map((k) => `'${k}'`).join(", ");

function isGraphHashAligned(fromSqlite, outDir, roStore, wiringRaw) {
    if (fromSqlite) return true;
    const store = roStore ?? openSqliteStore(outDir, { create: false, readOnly: true });
    if (!store || !wiringRaw) return false;
    try {
        const h = getSqliteMeta(store, "graph_hash");
        return Boolean(h && h === contentHash(wiringRaw));
    } catch { return false; }
}

function tryFastFingerprintCleanCheck(root, outDir, roStore, fp, opts) {
    if (!roStore || !fp?.dirs || opts.extensions) return null;
    const sqlMeta = readGraphMetaFromSqlite(roStore);
    const stamp = extractorStamp();
    if (!sqlMeta || !stamp || getSqliteMeta(roStore, "extractor_stamp") !== stamp) return null;
    if (sqlMeta.config_hash && fp.configHash !== sqlMeta.config_hash) return null;
    const drift = typeof opts.probeDrift === "function" ? opts.probeDrift(root, outDir) : probeDrift(root, outDir);
    if (!drift || !isClean(drift) || drift._configsUnchanged === false) return null;
    const row = prepareStmt(roStore, `SELECT COUNT(*) AS cnt FROM graph_nodes WHERE kind NOT IN (${NON_CODE_KINDS_SQL})`).get();
    return { ok: true, nodes: Number(row?.cnt ?? 0) };
}

function loadCommittedGraphForCheck(outDir, roStore) {
    if (roStore) {
        try {
            const sqlMeta = readGraphMetaFromSqlite(roStore);
            if (sqlMeta) {
                const sql = "SELECT id, path, kind, body_hash FROM graph_nodes ORDER BY id";
                const arrStmt = prepareArrayStmt(roStore, sql);
                const rows = arrStmt
                    ? arrStmt.all().map((r) => ({ id: r[0], path: r[1], kind: r[2], body_hash: r[3] }))
                    : prepareStmt(roStore, sql).all().map((r) => ({ id: r.id, path: r.path, kind: r.kind, body_hash: r.body_hash }));
                return { committed: { meta: sqlMeta, nodes: rows.filter((n) => !isArtifactNode(n)) }, fromSqlite: true, wiringRaw: null };
            }
        } catch { /* fall through to wiring.json */ }
    }
    try {
        const wiringRaw = readFileSync(wiringPath(outDir), "utf8");
        const parsed = JSON.parse(wiringRaw);
        if (Array.isArray(parsed?.nodes)) parsed.nodes = parsed.nodes.filter((n) => !isArtifactNode(n));
        return { committed: parsed, fromSqlite: false, wiringRaw };
    } catch { return { committed: null, fromSqlite: false, wiringRaw: null }; }
}

async function tryFastIncrementalCheck(committed, sourceStats, outDir, roStore, fromSqlite, wiringRaw, walkCfg, fp, opts) {
    if (!fp || opts.extensions?.length) return null;
    const stamp = extractorStamp();
    if (!roStore || !stamp || getSqliteMeta(roStore, "extractor_stamp") !== stamp) return null;
    if (committed.meta?.config_hash && fp.configHash !== committed.meta.config_hash) return null;
    const statsInfo = readExtractCacheStats(outDir);
    if (statsInfo.source !== "sqlite" || !isGraphHashAligned(fromSqlite, outDir, roStore, wiringRaw)) return null;
    const seenPaths = new Set();
    let hasDirty = false;
    for (const f of sourceStats) {
        seenPaths.add(f.rel);
        const st = statsInfo.stats.get(f.rel);
        if (!st?.hash || st.size !== f.size || st.mtimeMs !== f.mtimeMs) hasDirty = true;
    }
    const committedByPath = new Map();
    let allPathsMatch = !hasDirty;
    for (const n of committed.nodes) {
        if (!n?.path) continue;
        if (allPathsMatch && !seenPaths.has(n.path)) allPathsMatch = false;
        let list = committedByPath.get(n.path);
        if (!list) committedByPath.set(n.path, (list = []));
        list.push(n);
    }
    if (allPathsMatch && committedByPath.size === seenPaths.size) return { fastClean: true, extractedNodes: null };

    const dirtyCheck = [], cleanNodes = [];
    for (const f of sourceStats) {
        const st = statsInfo.stats.get(f.rel);
        if (st?.hash && st.size === f.size && st.mtimeMs === f.mtimeMs && committedByPath.has(f.rel)) cleanNodes.push(...committedByPath.get(f.rel));
        else dirtyCheck.push(f);
    }
    const dirtyExtracted = dirtyCheck.length
        ? (await extractSourceFiles(dirtyCheck, emptyExtractCache(), {
            trustStat: false, hasRojoProject: walkCfg.manifestMounts?.hasRojoProject,
            rojoMountPrefixes: walkCfg.manifestMounts?.rojoMountPrefixes,
        })).nodes
        : [];
    return { fastClean: false, extractedNodes: [...cleanNodes, ...dirtyExtracted] };
}

function checkConfigStale(result, committed, root, nodes, opts, onlyDirs, walked) {
    const hash = computeRepoConfigHash(root, nodes, { contextDir: opts.contextDir, onlyDirs, walked });
    if (committed.meta?.config_hash && committed.meta.config_hash !== hash) {
        result.configStale = true;
        result.stale.push("config_hash");
    }
}

export async function checkGraph(dir, opts = {}) {
    const root = resolve(dir);
    const outDir = contextDirFor(root, opts.contextDir);
    const result = { ok: false, missing: false, configStale: false, added: [], removed: [], changed: [], stale: [], nodes: 0 };
    const roStore = openSqliteStore(outDir, { create: false, readOnly: true });
    const strict = Boolean(opts.strict) || process.env.PLEXER_REFRESH === "hash";
    if (strict) invalidateRepoFileCache(root);
    const fp = readFingerprint(outDir);
    if (!strict) {
        const fastFp = tryFastFingerprintCleanCheck(root, outDir, roStore, fp, opts);
        if (fastFp) return Object.assign(result, fastFp);
    }
    const { committed, fromSqlite, wiringRaw } = loadCommittedGraphForCheck(outDir, roStore);
    if (!Array.isArray(committed?.nodes)) { result.missing = true; return result; }
    const onlyDirs = fp?.onlyDirs?.length > 0 ? new Set(fp.onlyDirs) : undefined;
    const extensions = opts.extensions ?? (fp?.extensions?.length > 0 ? fp.extensions : undefined);
    const walkCfg = readWalkConfig(root, opts.contextDir);
    const walked = walkDir(root, walkCfg.includeDirs, { followSubmodules: walkCfg.followSubmodules, followNestedRepos: walkCfg.followNestedRepos });
    const sourceStats = listSourceStats(root, outDir, walked, onlyDirs, extensions);
    const fast = !strict ? await tryFastIncrementalCheck(committed, sourceStats, outDir, roStore, fromSqlite, wiringRaw, walkCfg, fp, opts) : null;
    if (fast?.fastClean) {
        result.nodes = committed.nodes.length;
        checkConfigStale(result, committed, root, committed.nodes, opts, onlyDirs, walked);
        result.ok = !result.configStale;
        return result;
    }
    const extractedNodes = fast?.extractedNodes ?? (await extractSourceFiles(sourceStats, readExtractCache(outDir), {
        trustStat: false, hasRojoProject: walkCfg.manifestMounts?.hasRojoProject,
        rojoMountPrefixes: walkCfg.manifestMounts?.rojoMountPrefixes,
    })).nodes;
    const current = new Map(extractedNodes.map((n) => [n.id, n.body_hash]));
    const committedById = new Map(committed.nodes.map((n) => [n.id, n]));
    result.nodes = committedById.size;
    for (const [id, node] of committedById) {
        const now = current.get(id);
        if (now === undefined) result.removed.push(id);
        else if (now !== node.body_hash) result.changed.push(id);
    }
    for (const id of current.keys()) if (!committedById.has(id)) result.added.push(id);
    for (const arr of [result.added, result.removed, result.changed]) arr.sort();
    checkConfigStale(result, committed, root, extractedNodes, opts, onlyDirs, walked);
    result.ok = !result.configStale && !result.added.length && !result.removed.length && !result.changed.length;
    return result;
}

export function formatGraphCheckReport(r) {
    if (r.missing) return "graph check: NO GRAPH\n\nNo plexer/.cache/index.sqlite or plexer/.graph/wiring.json found. Run `plexer build` first.";
    if (r.ok) return `graph check: OK — the wiring graph is in sync with the code (${r.nodes} nodes).`;
    const lines = ["graph check: STALE", ""];
    if (r.configStale) lines.push("config (1):", "  ~ resolver config / scopes changed (config_hash mismatch)");
    for (const [label, sym, list] of [["changed", "~", r.changed], ["added", "+", r.added], ["removed", "-", r.removed]]) {
        if (!list.length) continue;
        lines.push(`${label} (${list.length}):`, ...list.map((id) => `  ${sym} ${id}`));
    }
    lines.push("", "Run `plexer build` to rebuild the structure.");
    return lines.join("\n");
}
