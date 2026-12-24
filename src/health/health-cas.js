/**
 * Bounded private cross-worktree Health AST content-addressed store (CAS).
 */
import { createHash } from "node:crypto";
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
import { isCliOutputPath as matchCliOutputPath, isSidecarPath as matchSidecarPath } from "./ast-slop.js";

const HEALTH_CAS_FORMAT_VERSION = 1;
export const HEALTH_CAS_PATH_SENTINEL = "__PLEXER_HCAS_PATH__";
const MAX_HEALTH_CAS_BYTES = 64 * 1024 * 1024;
const MAX_HEALTH_CAS_ENTRIES = 15000;

const DOUBLE_DTS_RE = /\.d\.(?:[cm]?ts|luau)$/i;
const INDEX_FILE_RE = /(?:^|\/)index\.[a-z]+$/i;
const RECORD_FIELDS = ["file", "id", "symbolId"];
const casState = { writesSincePrune: 0 };

export function isHealthCasEnabled() {
    return process.env.PLEXER_NO_HEALTH_CAS !== "1";
}

export function resolveHealthCasDir(overrideDir = null) {
    return resolvePrivateCasDir({ enabled: isHealthCasEnabled(), overrideDir, envVar: "PLEXER_HEALTH_CAS_DIR", subdir: "health-cas" });
}

const posixRel = (relPath) => (typeof relPath === "string" ? relPath.replace(/\\/g, "/").replace(/^\.\//, "") : "");

const healthCasRelExt = (relPath) => casRelExt(relPath, DOUBLE_DTS_RE);

export function computeHealthCasKey({
    version, relPath = "", relExt = null, zone = "production", robloxActive = false, isIndexFile = null,
    isCliOutputPath = null, isSidecarPath = null, contentHash = null, hash = null,
} = {}) {
    const ch = contentHash ?? hash;
    if (!version || !ch) return null;
    const normRel = posixRel(relPath);
    const ext = relExt !== null && relExt !== undefined ? String(relExt) : healthCasRelExt(relPath);
    const indexFlag = isIndexFile !== null && isIndexFile !== undefined
        ? Boolean(isIndexFile)
        : INDEX_FILE_RE.test(normRel);
    const cliFlag = isCliOutputPath !== null && isCliOutputPath !== undefined
        ? Boolean(isCliOutputPath)
        : matchCliOutputPath(normRel);
    const sidecarFlag = isSidecarPath !== null && isSidecarPath !== undefined
        ? Boolean(isSidecarPath)
        : matchSidecarPath(normRel);
    return createHash("sha256")
        .update(`${version}\0${ext}\0${String(zone || "production")}\0${robloxActive ? "1" : "0"}\0${indexFlag ? "1" : "0"}\0${cliFlag ? "1" : "0"}\0${sidecarFlag ? "1" : "0"}\0${ch}`)
        .digest("hex");
}

const canRebasePath = (relPath) => { const p = posixRel(relPath); return p.length > 0 && !p.includes(HEALTH_CAS_PATH_SENTINEL); };

function mapHealthItem(item, from, to, copyTypedHashes = false) {
    const out = transformObjectFields(item, RECORD_FIELDS, (v) => replacePathTokens(v, from, to));
    if (copyTypedHashes && out && ArrayBuffer.isView(out.hashes)) out.hashes = Array.from(out.hashes);
    return out;
}

function normalizeHealthCasPayload(relPath, findings, imports = null, subblocks = []) {
    const origRel = posixRel(relPath);
    return {
        v: HEALTH_CAS_FORMAT_VERSION,
        f: (Array.isArray(findings) ? findings : []).map((item) => mapHealthItem(item, origRel, HEALTH_CAS_PATH_SENTINEL)),
        im: imports ?? null,
        sb: (Array.isArray(subblocks) ? subblocks : []).map((item) => mapHealthItem(item, origRel, HEALTH_CAS_PATH_SENTINEL, true)),
    };
}

function rebaseHealthCasPayload(payload, targetRelPath) {
    if (!payload || payload.v !== HEALTH_CAS_FORMAT_VERSION || !Array.isArray(payload.f) || !Array.isArray(payload.sb)) return null;
    const targetRel = posixRel(targetRelPath);
    return {
        findings: payload.f.map((item) => mapHealthItem(item, HEALTH_CAS_PATH_SENTINEL, targetRel)),
        imports: payload.im ?? null,
        subblocks: payload.sb.map((item) => mapHealthItem(item, HEALTH_CAS_PATH_SENTINEL, targetRel)),
    };
}

export function readHealthCasEntry({
    version, relPath, relExt = null, zone = "production", robloxActive = false, isIndexFile = null,
    isCliOutputPath = null, isSidecarPath = null, contentHash = null, hash = null, casDir = null,
} = {}) {
    if (!isHealthCasEnabled() || !canRebasePath(relPath)) return null;
    const dir = resolveHealthCasDir(casDir);
    const key = computeHealthCasKey({ version, relPath, relExt, zone, robloxActive, isIndexFile, isCliOutputPath, isSidecarPath, contentHash, hash });
    if (!dir || !key) return null;
    return rebaseHealthCasPayload(readShardedCasJson(dir, key), relPath);
}

export function pruneHealthCas(casDir = null, opts = {}) {
    const dir = typeof casDir === "string" && casDir.trim() ? resolve(casDir) : resolveHealthCasDir(null);
    const maxBytes = Number.isFinite(opts.maxBytes) && opts.maxBytes >= 0 ? opts.maxBytes : MAX_HEALTH_CAS_BYTES;
    const maxEntries = Number.isFinite(opts.maxEntries) && opts.maxEntries >= 0 ? opts.maxEntries : MAX_HEALTH_CAS_ENTRIES;
    return pruneShardedCasDir(dir, { maxBytes, maxEntries });
}

export function writeHealthCasEntry({
    version, relPath, relExt = null, zone = "production", robloxActive = false, isIndexFile = null,
    isCliOutputPath = null, isSidecarPath = null, contentHash = null, hash = null,
    findings = undefined, imports = undefined, subblocks = undefined, f = undefined, im = undefined, sb = undefined,
    casDir = null, maxBytes = MAX_HEALTH_CAS_BYTES, maxEntries = MAX_HEALTH_CAS_ENTRIES, pruneInterval = null,
} = {}) {
    if (!isHealthCasEnabled() || !canRebasePath(relPath)) return false;
    const rawFindings = findings !== undefined ? findings : (f !== undefined ? f : []);
    const rawImports = imports !== undefined ? imports : (im !== undefined ? im : null);
    const rawSubblocks = subblocks !== undefined ? subblocks : (sb !== undefined ? sb : []);
    if (!Array.isArray(rawFindings) || !Array.isArray(rawSubblocks)) return false;
    const dir = resolveHealthCasDir(casDir);
    const key = computeHealthCasKey({ version, relPath, relExt, zone, robloxActive, isIndexFile, isCliOutputPath, isSidecarPath, contentHash, hash });
    if (!dir || !key) return false;
    return writeShardedCasJson(dir, key, () => normalizeHealthCasPayload(relPath, rawFindings, rawImports, rawSubblocks), {
        maxBytes, maxEntries, defaultMaxBytes: MAX_HEALTH_CAS_BYTES, defaultMaxEntries: MAX_HEALTH_CAS_ENTRIES,
        pruneInterval, state: casState, onPrune: pruneHealthCas,
    });
}
