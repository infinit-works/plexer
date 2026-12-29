/**
 * Bounded private cross-worktree Health AST content-addressed store (CAS).
 */
import { createHash } from "node:crypto";
import {
    casRelExt,
    pruneCasDirectory,
    readShardedCasJson,
    replacePathTokens,
    resolvePrivateCasDir,
    transformObjectFields,
    writeShardedCasJson,
} from "../util/cas.js";
import { isCliOutputPath, isSidecarPath } from "./ast-slop.js";

const HEALTH_CAS_FORMAT_VERSION = 1;
export const HEALTH_CAS_PATH_SENTINEL = "__PLEXER_HCAS_PATH__";
export const HEALTH_CAS_TTL_MS = 14 * 24 * 60 * 60 * 1000;
export const HEALTH_CAS_LIMITS = {
    maxBytes: 64 * 1024 * 1024,
    maxEntries: 15000,
    maxAgeMs: HEALTH_CAS_TTL_MS,
    maxEntryBytes: 2 * 1024 * 1024,
};

const DOUBLE_DTS_RE = /\.d\.(?:[cm]?ts|luau)$/i;
const INDEX_FILE_RE = /(?:^|\/)index\.[a-z]+$/i;
const RECORD_FIELDS = ["file", "id", "symbolId"];

export function isHealthCasEnabled() {
    return process.env.PLEXER_NO_HEALTH_CAS !== "1";
}

export function resolveHealthCasDir(overrideDir = null) {
    return resolvePrivateCasDir({
        enabled: isHealthCasEnabled(),
        overrideDir,
        envVar: "PLEXER_HEALTH_CAS_DIR",
        subdir: "health-cas",
    });
}

const posixRel = (relPath) => (typeof relPath === "string" ? relPath.replace(/\\/g, "/").replace(/^\.\//, "") : "");

const healthCasRelExt = (relPath) => casRelExt(relPath, DOUBLE_DTS_RE);

export function computeHealthCasKey({
    version,
    relPath = "",
    relExt = healthCasRelExt(relPath),
    zone,
    robloxActive,
    contentHash,
}) {
    if (!version || !contentHash) return null;
    const rel = posixRel(relPath),
        flags = [robloxActive, INDEX_FILE_RE.test(rel), isCliOutputPath(rel), isSidecarPath(rel)].map((flag) =>
            flag ? "1" : "0",
        );
    return createHash("sha256")
        .update([version, relExt, zone, ...flags, contentHash].join("\0"))
        .digest("hex");
}

const canRebasePath = (relPath) => {
    const p = posixRel(relPath);
    return p.length > 0 && !p.includes(HEALTH_CAS_PATH_SENTINEL);
};

function mapHealthItem(item, from, to, copyTypedHashes = false) {
    const out = transformObjectFields(item, RECORD_FIELDS, (v) => replacePathTokens(v, from, to));
    if (copyTypedHashes && out && ArrayBuffer.isView(out.hashes)) out.hashes = Array.from(out.hashes);
    return out;
}

function normalizeHealthCasPayload(relPath, findings, imports = null, subblocks = []) {
    const origRel = posixRel(relPath);
    return {
        v: HEALTH_CAS_FORMAT_VERSION,
        f: (Array.isArray(findings) ? findings : []).map((item) =>
            mapHealthItem(item, origRel, HEALTH_CAS_PATH_SENTINEL),
        ),
        im: imports ?? null,
        sb: (Array.isArray(subblocks) ? subblocks : []).map((item) =>
            mapHealthItem(item, origRel, HEALTH_CAS_PATH_SENTINEL, true),
        ),
    };
}

function rebaseHealthCasPayload(payload, targetRelPath) {
    if (!payload || payload.v !== HEALTH_CAS_FORMAT_VERSION || !Array.isArray(payload.f) || !Array.isArray(payload.sb))
        return null;
    const targetRel = posixRel(targetRelPath);
    return {
        findings: payload.f.map((item) => mapHealthItem(item, HEALTH_CAS_PATH_SENTINEL, targetRel)),
        imports: payload.im ?? null,
        subblocks: payload.sb.map((item) => mapHealthItem(item, HEALTH_CAS_PATH_SENTINEL, targetRel)),
    };
}

export function readHealthCasEntry({ casDir, ...entry }) {
    if (!isHealthCasEnabled() || !canRebasePath(entry.relPath)) return null;
    const dir = resolveHealthCasDir(casDir),
        key = computeHealthCasKey(entry);
    return dir && key
        ? rebaseHealthCasPayload(readShardedCasJson(dir, key, { maxAgeMs: HEALTH_CAS_TTL_MS }), entry.relPath)
        : null;
}

export function writeHealthCasEntry({ findings, imports, subblocks, casDir, ...entry }) {
    if (!isHealthCasEnabled() || !canRebasePath(entry.relPath)) return false;
    const dir = resolveHealthCasDir(casDir),
        key = computeHealthCasKey(entry);
    if (!dir || !key) return false;
    return writeShardedCasJson(
        dir,
        key,
        () => normalizeHealthCasPayload(entry.relPath, findings, imports, subblocks),
        HEALTH_CAS_LIMITS,
    );
}

export function pruneHealthCas(overrideDir = null) {
    const dir = resolveHealthCasDir(overrideDir);
    return dir ? pruneCasDirectory(dir, HEALTH_CAS_LIMITS) : null;
}
