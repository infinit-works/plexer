/**
 * Revision-aware, canonical span coverage helpers shared by Turn-0,
 * PreTool/PostTool hooks, shell reads, and `plexer read` (`src/ask/coverage.js`).
 */
import { resolve } from "node:path";
import { tryStatSync } from "../util/fs.js";
import { fileVersion, mergeSpan, normalizeRelFile, stampSeenMtime } from "../util/spans.js";

/**
 * Look up seen intervals for `relFile` using exact path or explicit workspace
 * prefix, falling back only to a unique single-segment workspace label prefix
 * (e.g. `my-repo/src/a.js` for `src/a.js`) to avoid cross-directory suffix collisions.
 * Always returns the raw key in `seenSpans` so downstream lookups match verbatim.
 */
export function findCoverageEntry(seenSpans, relFile, opts = {}) {
    if (!seenSpans || typeof seenSpans !== "object") return null;
    const norm = normalizeRelFile(relFile);
    if (!norm) return null;
    if (Array.isArray(seenSpans[norm])) return { key: norm, intervals: seenSpans[norm] };
    const prefix = opts.relPrefix ? normalizeRelFile(opts.relPrefix).replace(/\/+$/, "") : "";
    if (prefix) {
        const prefixed = `${prefix}/${norm}`;
        if (Array.isArray(seenSpans[prefixed])) return { key: prefixed, intervals: seenSpans[prefixed] };
    }
    const suffix = `/${norm}`;
    let uniqueMatch = null;
    for (const [k, intervals] of Object.entries(seenSpans)) {
        if (!Array.isArray(intervals)) continue;
        const nk = normalizeRelFile(k);
        if (nk === norm) return { key: k, intervals };
        if (nk.endsWith(suffix)) {
            const head = nk.slice(0, nk.length - suffix.length);
            if (head && !head.includes("/")) {
                if (uniqueMatch) return null;
                uniqueMatch = { key: k, intervals };
            }
        }
    }
    return uniqueMatch;
}

/**
 * Verify whether a recorded seen entry is still fresh against the on-disk file
 * revision (`seenVersions` dev:ino:ctimeMs:size + `seenMtimes` mtimeMs/size).
 */
export function isCoverageRevisionFresh(seenMtimes, key, absPath, relFile = "", seenVersions = null) {
    if (!absPath) return true;
    const normKey = normalizeRelFile(key);
    const normRel = relFile ? normalizeRelFile(relFile) : "";
    const hasVerMap = Boolean(seenVersions && typeof seenVersions === "object");
    const hasMtMap = Boolean(seenMtimes && typeof seenMtimes === "object");
    if (!hasVerMap && !hasMtMap) return true;
    const recordedVer = hasVerMap
        ? (seenVersions[key] ?? seenVersions[normKey] ?? (normRel ? seenVersions[normRel] : undefined))
        : undefined;
    const recordedMt = hasMtMap
        ? (seenMtimes[key] ?? seenMtimes[normKey] ?? (normRel ? seenMtimes[normRel] : undefined))
        : undefined;
    if (recordedVer === undefined && (recordedMt === undefined || recordedMt === null)) return false;
    const st = tryStatSync(absPath);
    if (!st?.isFile()) return false;
    if (typeof recordedVer === "string" && recordedVer && fileVersion(st) !== recordedVer) return false;
    if (typeof recordedMt === "number") return st.mtimeMs === recordedMt;
    if (recordedMt && typeof recordedMt === "object") {
        const mtOk = typeof recordedMt.mtimeMs === "number" ? st.mtimeMs === recordedMt.mtimeMs : true;
        const szOk = typeof recordedMt.size === "number" ? st.size === recordedMt.size : true;
        return mtOk && szOk;
    }
    return true;
}

/**
 * Record confirmed delivered coverage for a repo-relative file after a tool
 * or CLI read succeeds, stamping the current file mtime/version revision.
 */
export function recordConfirmedCoverage(agyState, repoRoot, key, relFile, start, end, stat = null) {
    if (!agyState || typeof agyState !== "object" || !key) return false;
    const s = Math.max(1, Number(start) || 1);
    const e = Math.max(s, Number(end) || s);
    agyState.seenSpans = agyState.seenSpans && typeof agyState.seenSpans === "object" ? agyState.seenSpans : {};
    mergeSpan(agyState.seenSpans, key, s, e);
    const st = stat ?? (repoRoot && relFile ? tryStatSync(resolve(repoRoot, relFile)) : null);
    if (st?.isFile?.()) stampSeenMtime(agyState, key, st);
    return true;
}
