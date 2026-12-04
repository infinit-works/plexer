/**
 * Pure leaf line-span tracking and session-state persistence helpers.
 * Zero imports from `src/graph/` or `src/agy/` so CLI/graph layers can share
 * seen-span deduplication without directory import cycles.
 */
import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { readJson, tryStatSync, tryUnlinkSync } from './fs.js';
import { LINE_PREFIX_RE, isSpanCovered, normalizeRelFile } from './span.js';

export { isSpanCovered, normalizeRelFile };

const MAX_SEEN_FILES = 60;
const MAX_INTERVALS_PER_FILE = 16;

export const AGY_READ_MAX_LINES = 800;
export const AGY_READ_MAX_BYTES = 46080;

let atomicSeq = 0;

function sessionSpansTempDir() {
    const uid = typeof process.getuid === 'function' ? process.getuid() : 'user';
    const dir = join(tmpdir(), `plexer-agy-${uid}`);
    try {
        mkdirSync(dir, { recursive: true, mode: 0o700 });
    }
    catch (err) {
        if (!err || typeof err !== 'object' || !('code' in err))
            throw err;
    }
    return dir;
}

export function sessionStatePath(sessionId) {
    const safeId = String(sessionId || 'default').replace(/[^a-zA-Z0-9._-]/g, '_');
    return join(sessionSpansTempDir(), `plexer-agy-${safeId}.json`);
}

export function readSessionState(sessionId) {
    return { seenSpans: {}, ...(readJson(sessionStatePath(sessionId)) ?? {}) };
}

export function writeSessionState(sessionId, state) {
    const filePath = sessionStatePath(sessionId);
    const tmp = `${filePath}.${process.pid}.${++atomicSeq}.tmp`;
    try {
        mkdirSync(dirname(filePath), { recursive: true });
        writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
        renameSync(tmp, filePath);
    }
    catch (err) {
        tryUnlinkSync(tmp);
        if (!err || typeof err !== 'object' || !('code' in err))
            throw err;
    }
}

/**
 * Compute the 1-based end line reachable from `startLine` within `AGY_READ_MAX_LINES`
 * and `AGY_READ_MAX_BYTES` (shared by PreToolUse read widening and PostToolUse tracking).
 * When `lines` begins at `startLine` (rather than line 1), pass `arrayStartsAtStartLine = true`.
 */
export function computeBoundedLinesEndLine(
    lines,
    startLine = 1,
    maxRequestedEnd = Infinity,
    arrayStartsAtStartLine = false,
) {
    if (!Array.isArray(lines) || lines.length === 0)
        return Math.max(1, startLine);
    const reqCap = Number.isFinite(maxRequestedEnd) && maxRequestedEnd >= startLine
        ? Math.min(maxRequestedEnd, startLine + AGY_READ_MAX_LINES - 1)
        : startLine + AGY_READ_MAX_LINES - 1;
    const maxCount = arrayStartsAtStartLine
        ? Math.min(lines.length, reqCap - startLine + 1)
        : Math.min(lines.length - (startLine - 1), reqCap - startLine + 1);
    const baseIdx = arrayStartsAtStartLine ? 0 : Math.max(0, startLine - 1);
    let bytes = 0;
    let end = startLine - 1;
    for (let i = 0; i < maxCount; i++) {
        const lb = Buffer.byteLength(lines[baseIdx + i], 'utf8') + 1;
        if (end >= startLine && bytes + lb > AGY_READ_MAX_BYTES)
            break;
        bytes += lb;
        end = startLine + i;
    }
    return Math.max(startLine, end);
}

/**
 * Parse a pointer like "src/ask/ask.js:L10-L45" or "src/ask/ask.js:10-45" or "src/ask/ask.js:L10".
 */
export function parsePointerSpan(ptr) {
    if (!ptr || typeof ptr !== 'string')
        return null;
    const head = ptr.split(',')[0].trim();
    const m = /^(.+?):L?(\d+)(?:-L?(\d+))?$/.exec(head);
    if (!m)
        return null;
    const file = normalizeRelFile(m[1]);
    const start = Number(m[2]);
    const end = m[3] ? Number(m[3]) : start;
    if (!file || !Number.isFinite(start) || !Number.isFinite(end) || start < 1)
        return null;
    return { file, start, end: Math.max(start, end) };
}

/**
 * Merge a [startLine, endLine] interval into `seenSpans` for `relFile`, keeping intervals
 * sorted, coalesced (adjacent intervals merged), and bounded via LRU eviction.
 */
export function mergeSpan(seenSpans, relFile, startLine, endLine) {
    const file = normalizeRelFile(relFile);
    const s = Math.max(1, Math.floor(Number(startLine) || 0));
    const e = Math.max(s, Math.floor(Number(endLine) || 0));
    if (!file || !Number.isFinite(s) || !Number.isFinite(e) || s < 1 || !seenSpans || typeof seenSpans !== 'object')
        return false;

    const prevList = Array.isArray(seenSpans[file]) ? seenSpans[file] : null;
    const existing = prevList ? prevList.map((pair) => (Array.isArray(pair) ? [pair[0], pair[1]] : pair)) : [];
    if (file in seenSpans)
        delete seenSpans[file];

    existing.push([s, e]);
    existing.sort((a, b) => a[0] - b[0] || a[1] - b[1]);

    const merged = [];
    for (const [cs, ce] of existing) {
        if (merged.length === 0) {
            merged.push([cs, ce]);
            continue;
        }
        const prev = merged[merged.length - 1];
        if (cs <= prev[1] + 1) {
            if (ce > prev[1])
                prev[1] = ce;
        }
        else {
            merged.push([cs, ce]);
        }
    }

    while (merged.length > MAX_INTERVALS_PER_FILE)
        merged.shift();

    const changed = !prevList
        || prevList.length !== merged.length
        || prevList.some((p, idx) => !Array.isArray(p) || p[0] !== merged[idx][0] || p[1] !== merged[idx][1]);

    seenSpans[file] = merged;

    const keys = Object.keys(seenSpans);
    if (keys.length > MAX_SEEN_FILES) {
        for (let i = 0; i < keys.length - MAX_SEEN_FILES; i++) {
            delete seenSpans[keys[i]];
        }
    }
    return changed;
}

const SECTION_HDR_PAREN_RE = /^\/\/ (?:same-file (?:helper|caller)|cross-file (?:callee|caller)|exported type): .+ \(([^():]+):L?\d+/;
const SECTION_HDR_MOD_RE = /^\/\/ module (?:context|return) \(([^():]+)(?::L?\d+[^)]*)?\):/;
const SECTION_HDR_IN_RE = /^\/\/ (?:caller|delegator|constructor) in ([^:\s]+):L?\d+/;
const RETRIEVAL_HIT_HDR_RE = /^\s*\d+\.\s+(?:.+?\s)?((?:[A-Za-z]:[\\/])?[^\s:]+):L\d+(?:-L?\d+)?(?:\s|,|$)/;

function matchSectionHeaderFile(line) {
    const m = SECTION_HDR_PAREN_RE.exec(line)
        ?? SECTION_HDR_MOD_RE.exec(line)
        ?? SECTION_HDR_IN_RE.exec(line);
    return m?.[1] ? normalizeRelFile(m[1]) : null;
}

/**
 * Extract contiguous per-file line runs from an inlined retrieval `code` block
 * without bridging omitted crux gaps or mixing cross-file callee sections.
 */
export function extractInlinedSpansByFile(code, primaryFile = '') {
    if (!code || typeof code !== 'string')
        return [];
    const defaultFile = normalizeRelFile(primaryFile);
    let currentFile = defaultFile;
    let activeRun = null;
    const runs = [];
    const flushRun = () => {
        if (activeRun && activeRun.file)
            runs.push(activeRun);
        activeRun = null;
    };

    for (const line of code.split(/\r?\n/)) {
        const hdrFile = matchSectionHeaderFile(line);
        if (hdrFile) {
            flushRun();
            currentFile = hdrFile;
            continue;
        }
        const lm = LINE_PREFIX_RE.exec(line);
        if (lm) {
            const ln = Number(lm[1]);
            if (activeRun && activeRun.file === currentFile && ln >= activeRun.start && ln <= activeRun.end + 1) {
                if (ln > activeRun.end)
                    activeRun.end = ln;
            }
            else {
                flushRun();
                if (currentFile)
                    activeRun = { file: currentFile, start: ln, end: ln };
            }
            continue;
        }
        flushRun();
    }
    flushRun();
    return runs;
}

function prefixSpanKey(file, relPrefix = '') {
    if (!relPrefix || file.startsWith(relPrefix))
        return file;
    return `${relPrefix}${file}`;
}

/**
 * Record contiguous per-file line spans for all hits with inlined code in an ask/retrieval result.
 */
export function recordRetrievalSpans(seenSpans, askResult, relPrefix = '') {
    if (!seenSpans || !askResult || !Array.isArray(askResult.hits))
        return;
    for (const h of askResult.hits) {
        if (!h?.code)
            continue;
        const parsed = parsePointerSpan(h.pointer);
        const primaryFile = parsed?.file || '';
        const runs = extractInlinedSpansByFile(h.code, primaryFile);
        if (runs.length > 0) {
            for (const r of runs) {
                mergeSpan(seenSpans, prefixSpanKey(r.file, relPrefix), r.start, r.end);
            }
        }
        else if (parsed) {
            mergeSpan(seenSpans, prefixSpanKey(parsed.file, relPrefix), parsed.start, parsed.end);
        }
    }
}

/**
 * Record contiguous per-file `L<n>:` line spans actually present inside rendered retrieval
 * code blocks so spans dropped by budget fitting never mark files as already seen.
 */
export function recordEmittedRetrievalTextSpans(seenSpans, renderedText, relPrefix = '') {
    if (!seenSpans || !renderedText || typeof renderedText !== 'string')
        return [];
    const touched = new Set();
    let currentHitFile = '';
    let inFence = false;
    let codeBuf = [];
    const flushFence = () => {
        if (!currentHitFile || codeBuf.length === 0) {
            codeBuf = [];
            return;
        }
        const runs = extractInlinedSpansByFile(codeBuf.join('\n'), currentHitFile);
        for (const r of runs) {
            const k = prefixSpanKey(r.file, relPrefix);
            mergeSpan(seenSpans, k, r.start, r.end);
            touched.add(k);
        }
        codeBuf = [];
    };
    for (const line of renderedText.split(/\r?\n/)) {
        const hitMatch = !inFence ? RETRIEVAL_HIT_HDR_RE.exec(line) : null;
        if (hitMatch?.[1]) {
            currentHitFile = normalizeRelFile(hitMatch[1]);
            continue;
        }
        if (/^```/.test(line)) {
            if (inFence) {
                flushFence();
                inFence = false;
            }
            else if (currentHitFile) {
                inFence = true;
                codeBuf = [];
            }
            continue;
        }
        if (inFence) {
            codeBuf.push(line);
        }
        else if (!/^\s/.test(line) && line.trim() !== '') {
            currentHitFile = '';
        }
    }
    if (inFence)
        flushFence();
    return [...touched];
}

function resolveSpanKeyPath(spanKey, workspaceDirs = []) {
    const norm = normalizeRelFile(spanKey);
    if (!norm) return null;
    const dirs = (Array.isArray(workspaceDirs) ? workspaceDirs : [workspaceDirs]).filter(Boolean);
    if (dirs.length === 0) return null;
    for (const d of dirs) {
        const direct = resolve(d, norm);
        if (tryStatSync(direct)?.isFile()) return direct;
    }
    const slash = norm.indexOf('/');
    if (slash > 0) {
        const stripped = norm.slice(slash + 1);
        for (const d of dirs) {
            const candidate = resolve(d, stripped);
            if (tryStatSync(candidate)?.isFile()) return candidate;
        }
    }
    return null;
}

export function stampSeenMtime(agyState, spanKey, absPathOrDirs) {
    if (!agyState || typeof agyState !== 'object' || !spanKey) return;
    const key = normalizeRelFile(spanKey);
    if (!key) return;
    const absPath = typeof absPathOrDirs === 'string'
        ? absPathOrDirs
        : resolveSpanKeyPath(key, absPathOrDirs);
    if (!absPath) return;
    const st = tryStatSync(absPath);
    if (st?.isFile()) {
        if (!agyState.seenMtimes || typeof agyState.seenMtimes !== 'object')
            agyState.seenMtimes = {};
        agyState.seenMtimes[key] = st.mtimeMs;
    }
}

export function invalidateSpanIfModified(agyState, spanKey, absPathOrDirs) {
    if (!agyState || typeof agyState !== 'object' || !spanKey) return false;
    const key = normalizeRelFile(spanKey);
    const recorded = agyState.seenMtimes?.[key];
    if (typeof recorded !== 'number' || !Number.isFinite(recorded)) return false;
    const absPath = typeof absPathOrDirs === 'string'
        ? absPathOrDirs
        : resolveSpanKeyPath(key, absPathOrDirs);
    if (!absPath) return false;
    const st = tryStatSync(absPath);
    if (st?.isFile() && Math.abs(recorded - st.mtimeMs) > 1) {
        if (agyState.seenSpans) delete agyState.seenSpans[key];
        if (agyState.fileSliceCounts) delete agyState.fileSliceCounts[key];
        if (agyState.lastFileReadEnd) delete agyState.lastFileReadEnd[key];
        delete agyState.seenMtimes[key];
        return true;
    }
    return false;
}

function isIntervalsCoveringLineSet(intervals, lineSet) {
    if (!Array.isArray(intervals) || intervals.length === 0 || lineSet.size === 0)
        return false;
    let covered = 0;
    for (const ln of lineSet) {
        for (const [is, ie] of intervals) {
            if (ie < ln)
                continue;
            if (is > ln)
                break;
            covered += 1;
            break;
        }
    }
    return covered / lineSet.size >= 0.85;
}

/**
 * Replace already-seen inlined hit code with a compact pointer placeholder when
 * >= 85% of unique inlined lines for every referenced file are already covered.
 * Returns { ask, dedupedCount }.
 */
export function applySeenSpansFilter(askResult, seenSpans, relPrefix = '') {
    if (!askResult || !Array.isArray(askResult.hits) || !seenSpans)
        return { ask: askResult, dedupedCount: 0 };

    let dedupedCount = 0;
    const hits = askResult.hits.map((h) => {
        if (!h?.code || h.alreadySeen)
            return h;
        const parsed = parsePointerSpan(h.pointer);
        if (!parsed)
            return h;
        const runs = extractInlinedSpansByFile(h.code, parsed.file);
        if (runs.length === 0)
            return h;
        const linesByFile = new Map();
        for (const r of runs) {
            let set = linesByFile.get(r.file);
            if (!set) {
                set = new Set();
                linesByFile.set(r.file, set);
            }
            for (let ln = r.start; ln <= r.end; ln++)
                set.add(ln);
        }
        let allCovered = true;
        for (const [file, lineSet] of linesByFile) {
            const prefixed = prefixSpanKey(file, relPrefix);
            const cov = isIntervalsCoveringLineSet(seenSpans[file], lineSet)
                || (prefixed !== file && isIntervalsCoveringLineSet(seenSpans[prefixed], lineSet));
            if (!cov) {
                allCovered = false;
                break;
            }
        }
        if (!allCovered)
            return h;
        const primaryRuns = runs.filter((r) => r.file === parsed.file);
        const spanStart = primaryRuns.length > 0 ? primaryRuns[0].start : runs[0].start;
        const spanEnd = primaryRuns.length > 0 ? primaryRuns[primaryRuns.length - 1].end : runs[runs.length - 1].end;
        dedupedCount += 1;
        const ptr = `${parsed.file}:L${spanStart}-L${spanEnd}`;
        return {
            ...h,
            code: `// [seen: ${ptr}]`,
            alreadySeen: true,
        };
    });

    if (dedupedCount === 0)
        return { ask: askResult, dedupedCount: 0 };
    return { ask: { ...askResult, hits }, dedupedCount };
}

function trimSeenSpanPairsForEdit(prev, cutoff, hasEndCutoff, endCutoff) {
    const kept = [];
    for (const pair of prev) {
        if (!Array.isArray(pair) || pair.length < 2)
            continue;
        const s = Number(pair[0]);
        const e = Number(pair[1]);
        if (hasEndCutoff) {
            if (e < cutoff || s > endCutoff) {
                kept.push([s, e]);
                continue;
            }
            if (s < cutoff)
                kept.push([s, cutoff - 1]);
            if (e > endCutoff)
                kept.push([endCutoff + 1, e]);
        } else if (s < cutoff) {
            kept.push([s, Math.min(e, cutoff - 1)]);
        }
    }
    return kept;
}

function matchesSpanTargetKey(key, normTarget) {
    const normKey = normalizeRelFile(key);
    return normKey === normTarget
        || normKey.endsWith(`/${normTarget}`)
        || normTarget.endsWith(`/${normKey}`);
}

/**
 * Invalidate or truncate `seenSpans` entries for `relFile` at or after `firstChangedLine`
 * after an edit so post-edit reads and `[plan review]` handoffs are never marked seen.
 */
export function invalidateEditedSpans(seenSpans, relFile, firstChangedLine = 1, lastChangedLine = null) {
    if (!seenSpans || typeof seenSpans !== 'object' || !relFile)
        return false;
    const normTarget = normalizeRelFile(relFile);
    if (!normTarget)
        return false;
    const cutoff = Number.isFinite(Number(firstChangedLine)) ? Math.floor(Number(firstChangedLine)) : 1;
    const hasEndCutoff = lastChangedLine !== null && lastChangedLine !== undefined
        && Number.isFinite(Number(lastChangedLine)) && Math.floor(Number(lastChangedLine)) >= cutoff;
    const endCutoff = hasEndCutoff ? Math.floor(Number(lastChangedLine)) : null;
    let changed = false;
    for (const key of Object.keys(seenSpans)) {
        if (!matchesSpanTargetKey(key, normTarget))
            continue;
        changed = true;
        if (cutoff <= 1 && !hasEndCutoff) {
            delete seenSpans[key];
            continue;
        }
        const prev = Array.isArray(seenSpans[key]) ? seenSpans[key] : [];
        const kept = trimSeenSpanPairsForEdit(prev, cutoff, hasEndCutoff, endCutoff);
        if (kept.length > 0)
            seenSpans[key] = kept;
        else
            delete seenSpans[key];
    }
    return changed;
}
