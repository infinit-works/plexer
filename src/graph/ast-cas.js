/**
 * Bounded private cross-worktree global AST content-addressed store (CAS).
 */
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import {
    casRelExt,
    pruneShardedCasDir,
    readShardedCasJson,
    replacePathTokens,
    resolvePrivateCasDir,
    transformObjectFields,
    writeShardedCasJson,
} from "../util/cas.js";

const CAS_FORMAT_VERSION = 1;
export const CAS_PATH_SENTINEL = "__PLEXER_CAS_PATH__";
const CAS_BASENAME_SENTINEL = "__PLEXER_CAS_BASENAME__";
const MAX_CAS_BYTES = 128 * 1024 * 1024;
const MAX_CAS_ENTRIES = 20000;

const DOUBLE_DTS_RE = /\.d\.[cm]?ts$/i;
const EDGE_FIELDS = ["file", "source", "targetId", "target", "path"];
const META_FIELDS = ["file", "path", "source"];
const casState = { writesSincePrune: 0, pendingAsyncPrune: null };

export function isAstCasEnabled() {
    return process.env.PLEXER_NO_AST_CAS !== "1";
}

function resolveAstCasDir(overrideDir = null) {
    return resolvePrivateCasDir({ enabled: isAstCasEnabled(), overrideDir, envVar: "PLEXER_AST_CAS_DIR", subdir: "ast-cas" });
}

export function hasAstCasDir(overrideDir = null) {
    const dir = resolveAstCasDir(overrideDir);
    if (!dir) return false;
    try { return existsSync(dir); }
    catch { return false; }
}

const posixRel = (relPath) => (typeof relPath === "string" ? relPath.replace(/\\/g, "/") : "");
const posixBasename = (relPath) => { const p = posixRel(relPath); const idx = p.lastIndexOf("/"); return idx >= 0 ? p.slice(idx + 1) : p; };

const astCasRelExt = (relPath) => casRelExt(relPath, DOUBLE_DTS_RE);

export function astCasLangKey(classified) {
    if (!classified) return null;
    if (classified.lang) return `depth:${classified.lang}`;
    if (classified.container?.name) return `container:${classified.container.name}`;
    if (classified.generic?.name) return `generic:${classified.generic.name}${classified.luauMode ? ":luau" : ""}`;
    return null;
}

export function computeAstCasKey({ stamp, relPath = "", relExt = null, hash, langKey }) {
    if (!stamp || !hash || !langKey) return null;
    const ext = relExt !== null && relExt !== undefined ? String(relExt) : astCasRelExt(relPath);
    return createHash("sha256").update(`${stamp}\0${ext}\0${hash}\0${langKey}`).digest("hex");
}

const canRebasePath = (relPath) => typeof relPath === "string"
    && relPath.length > 0 && !relPath.includes(CAS_PATH_SENTINEL) && !relPath.includes(CAS_BASENAME_SENTINEL);

const normalizePathToken = (value, origRel) => replacePathTokens(value, origRel, CAS_PATH_SENTINEL, { structured: true });
const rebasePathToken = (value, targetRel) => replacePathTokens(value, CAS_PATH_SENTINEL, targetRel, { structured: true });

function mapAstNode(node, fromRel, toRel, fromBase, toBase) {
    if (!node || typeof node !== "object") return node;
    const out = transformObjectFields(node, ["path", "id"], (v) => replacePathTokens(v, fromRel, toRel, { structured: true }));
    if (out.kind === "file" && out.name === fromBase) out.name = toBase;
    return out;
}

function mapAstMeta(meta, fromRel, toRel) {
    if (!meta || typeof meta !== "object") return meta;
    if (Array.isArray(meta)) return meta.map((v) => replacePathTokens(v, fromRel, toRel, { structured: true }));
    return transformObjectFields(meta, META_FIELDS, (v) => replacePathTokens(v, fromRel, toRel, { structured: true }));
}

export function normalizeCasPayload(relPath, nodes, rawEdges, meta = undefined) {
    const origRel = posixRel(relPath), origBase = posixBasename(origRel);
    const payload = {
        v: CAS_FORMAT_VERSION,
        nodes: (Array.isArray(nodes) ? nodes : []).map((n) => mapAstNode(n, origRel, CAS_PATH_SENTINEL, origBase, CAS_BASENAME_SENTINEL)),
        rawEdges: (Array.isArray(rawEdges) ? rawEdges : []).map((e) => transformObjectFields(e, EDGE_FIELDS, (v) => normalizePathToken(v, origRel))),
    };
    if (meta !== undefined) payload.meta = mapAstMeta(meta, origRel, CAS_PATH_SENTINEL);
    return payload;
}

export function rebaseCasPayload(payload, targetRelPath) {
    if (!payload || payload.v !== CAS_FORMAT_VERSION || !Array.isArray(payload.nodes) || !Array.isArray(payload.rawEdges)) return null;
    const targetRel = posixRel(targetRelPath), targetBase = posixBasename(targetRel);
    const out = {
        nodes: payload.nodes.map((n) => mapAstNode(n, CAS_PATH_SENTINEL, targetRel, CAS_BASENAME_SENTINEL, targetBase)),
        rawEdges: payload.rawEdges.map((e) => transformObjectFields(e, EDGE_FIELDS, (v) => rebasePathToken(v, targetRel))),
    };
    if (payload.meta !== undefined) out.meta = mapAstMeta(payload.meta, CAS_PATH_SENTINEL, targetRel);
    return out;
}

export function readAstCasEntry({ stamp, relPath, relExt = null, hash, langKey, casDir = null } = {}) {
    if (!isAstCasEnabled() || !canRebasePath(relPath)) return null;
    const dir = resolveAstCasDir(casDir);
    const key = computeAstCasKey({ stamp, relPath, relExt, hash, langKey });
    if (!dir || !key) return null;
    return rebaseCasPayload(readShardedCasJson(dir, key), relPath);
}

export function pruneAstCas(casDir = null, opts = {}) {
    const dir = typeof casDir === "string" && casDir.trim() ? resolve(casDir) : resolveAstCasDir(null);
    const maxBytes = Number.isFinite(opts.maxBytes) && opts.maxBytes >= 0 ? opts.maxBytes : MAX_CAS_BYTES;
    const maxEntries = Number.isFinite(opts.maxEntries) && opts.maxEntries >= 0 ? opts.maxEntries : MAX_CAS_ENTRIES;
    return pruneShardedCasDir(dir, { maxBytes, maxEntries });
}

export function writeAstCasEntry({
    stamp, relPath, relExt = null, hash, langKey, nodes, rawEdges, meta = undefined,
    casDir = null, maxBytes = MAX_CAS_BYTES, maxEntries = MAX_CAS_ENTRIES, pruneInterval = null,
} = {}) {
    if (!isAstCasEnabled() || !canRebasePath(relPath) || !Array.isArray(nodes) || !Array.isArray(rawEdges)) return false;
    const dir = resolveAstCasDir(casDir);
    const key = computeAstCasKey({ stamp, relPath, relExt, hash, langKey });
    if (!dir || !key) return false;
    return writeShardedCasJson(dir, key, () => normalizeCasPayload(relPath, nodes, rawEdges, meta), {
        maxBytes, maxEntries, defaultMaxBytes: MAX_CAS_BYTES, defaultMaxEntries: MAX_CAS_ENTRIES,
        pruneInterval, state: casState, onPrune: pruneAstCas,
    });
}
