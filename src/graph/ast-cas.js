/** What was extracted from a file, by its content, for the other checkouts and worktrees of the same user. */
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { posix } from "node:path";
import {
    casRelExt,
    pruneCasDirectory,
    readShardedCasJson,
    replacePathTokens,
    resolvePrivateCasDir,
    transformObjectFields,
    writeShardedCasJson,
} from "../util/cas.js";

const CAS_FORMAT_VERSION = 1;
export const CAS_PATH_SENTINEL = "__PLEXER_CAS_PATH__";
const CAS_BASENAME_SENTINEL = "__PLEXER_CAS_BASENAME__";
export const AST_CAS_TTL_MS = 14 * 24 * 60 * 60 * 1000;
export const AST_CAS_LIMITS = {
    maxBytes: 128 * 1024 * 1024,
    maxEntries: 20000,
    maxAgeMs: AST_CAS_TTL_MS,
    maxEntryBytes: 4 * 1024 * 1024,
};

const DOUBLE_DTS_RE = /\.d\.[cm]?ts$/i;
const NODE_FIELDS = ["path", "id"];
const EDGE_FIELDS = ["file", "source", "targetId", "target", "path"];

export function isAstCasEnabled() {
    return process.env.PLEXER_NO_AST_CAS !== "1";
}

function resolveAstCasDir(overrideDir = null) {
    return resolvePrivateCasDir({
        enabled: isAstCasEnabled(),
        overrideDir,
        envVar: "PLEXER_AST_CAS_DIR",
        subdir: "ast-cas",
    });
}

export function pruneAstCas(overrideDir = null) {
    const dir = resolveAstCasDir(overrideDir);
    return dir ? pruneCasDirectory(dir, AST_CAS_LIMITS) : null;
}

export function hasAstCasDir() {
    const dir = resolveAstCasDir();
    return dir !== null && existsSync(dir);
}

/** The same text gives other results in a file with another extension, and in a `.lua` file that is Luau. */
function computeAstCasKey({ stamp, relPath, hash, isLuau }) {
    return createHash("sha256")
        .update(`${stamp}\0${casRelExt(relPath, DOUBLE_DTS_RE)}\0${hash}\0${isLuau ? "luau" : ""}`)
        .digest("hex");
}

const canRebasePath = (rel) => !rel.includes(CAS_PATH_SENTINEL) && !rel.includes(CAS_BASENAME_SENTINEL);

/** The nodes and raw edges of a file, with the name of the file itself changed from `from` to `to`. */
function moved({ nodes, rawEdges }, from, to) {
    const rename = (item, fields) =>
        transformObjectFields(item, fields, (value) =>
            replacePathTokens(value, from.path, to.path, { structured: true }),
        );
    return {
        nodes: nodes.map((node) => {
            const copy = rename(node, NODE_FIELDS);
            return copy.kind === "file" && copy.name === from.name ? { ...copy, name: to.name } : copy;
        }),
        rawEdges: rawEdges.map((edge) => rename(edge, EDGE_FIELDS)),
    };
}

const NOWHERE = { path: CAS_PATH_SENTINEL, name: CAS_BASENAME_SENTINEL };
const placeOf = (path) => ({ path, name: posix.basename(path) });

export const normalizeCasPayload = (rel, nodes, rawEdges) => ({
    v: CAS_FORMAT_VERSION,
    ...moved({ nodes, rawEdges }, placeOf(rel), NOWHERE),
});

export function rebaseCasPayload(payload, rel) {
    const isValid =
        payload?.v === CAS_FORMAT_VERSION && Array.isArray(payload.nodes) && Array.isArray(payload.rawEdges);
    return isValid ? moved(payload, NOWHERE, placeOf(rel)) : null;
}

export function readAstCasEntry({ stamp, relPath, hash, isLuau }) {
    const dir = resolveAstCasDir();
    return dir && canRebasePath(relPath)
        ? rebaseCasPayload(
              readShardedCasJson(dir, computeAstCasKey({ stamp, relPath, hash, isLuau }), {
                  maxAgeMs: AST_CAS_TTL_MS,
              }),
              relPath,
          )
        : null;
}

/** Stores what was extracted now, so that other checkouts with the same files don't have to do it again. */
export function shareExtraction(items, results, { writeStamp: stamp }) {
    const dir = resolveAstCasDir();
    if (!stamp || !dir) return;
    results.forEach(({ rel, hash, nodes, rawEdges, isShared, error, warning }, i) => {
        if (!nodes.length || isShared || error || warning || !canRebasePath(rel)) return;
        writeShardedCasJson(
            dir,
            computeAstCasKey({ stamp, relPath: rel, hash, isLuau: items[i].isLuau }),
            () => normalizeCasPayload(rel, nodes, rawEdges),
            AST_CAS_LIMITS,
        );
    });
}
