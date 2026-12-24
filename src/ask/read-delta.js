/**
 * Guarded delta-only re-reads for `plexer read` (`src/ask/read-delta.js`).
 *
 * When an agent re-reads a file it already read within the last `maxTurnGap`
 * turns and the file has changed, computes a compact unified-style line delta
 * with `±contextLines` anchor lines over the requested `[startLine..endLine]`
 * window. Automatically falls back (`null`) on large rewrites, small spans
 * (`> maxDeltaRatio`), stale turns, unchanged files, unread regions, or `--full`.
 */
import { contentHash } from "../util/id.js";
import { fmtLine, normalizeRelFile } from "../util/spans.js";

const DEFAULT_MAX_TURN_GAP = 8;
const DEFAULT_CONTEXT_LINES = 3;
const DEFAULT_MAX_DELTA_RATIO = 0.55;

const MAX_SNAPSHOT_FILES = 24;
const MAX_SINGLE_SNAPSHOT_BYTES = 128 * 1024;
const MAX_SNAPSHOT_TOTAL_BYTES = 512 * 1024;

function estimateSnapshotBytes(entry) {
    if (!entry || !Array.isArray(entry.lines)) return 0;
    if (typeof entry.bytes === "number") return entry.bytes;
    let total = 0;
    for (let i = 0; i < entry.lines.length; i++) total += Buffer.byteLength(String(entry.lines[i] ?? ""), "utf8") + 1;
    return total;
}

function mergeRangeLists(existing, extra) {
    const list = [];
    for (const r of Array.isArray(existing) ? existing : []) {
        if (Array.isArray(r) && r.length >= 2 && r[0] <= r[1]) list.push([r[0], r[1]]);
    }
    for (const r of Array.isArray(extra) ? extra : []) {
        if (Array.isArray(r) && r.length >= 2 && r[0] <= r[1]) list.push([r[0], r[1]]);
    }
    if (list.length === 0) return [];
    list.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    const out = [];
    for (const [s, e] of list) {
        const prev = out[out.length - 1];
        if (prev && s <= prev[1] + 1) {
            if (e > prev[1]) prev[1] = e;
        } else {
            out.push([s, e]);
        }
    }
    return out;
}

function mergeRanges(existing, start, end) {
    return mergeRangeLists(existing, [[start, end]]);
}

export function getReadSnapshot(readSnapshots, relFile) {
    if (!readSnapshots || typeof readSnapshots !== "object") return null;
    const key = normalizeRelFile(relFile);
    if (!key) return null;
    if (readSnapshots instanceof Map) return readSnapshots.get(key) ?? null;
    return Object.hasOwn(readSnapshots, key) ? readSnapshots[key] : null;
}

export function recordReadSnapshot(readSnapshots, relFile, { hash, lines, turn, start, end, projectedRanges } = {}) {
    if (!readSnapshots || typeof readSnapshots !== "object") return false;
    const key = normalizeRelFile(relFile);
    if (!key || !Array.isArray(lines)) return false;
    const estBytes = estimateSnapshotBytes({ lines });
    if (estBytes > MAX_SINGLE_SNAPSHOT_BYTES) {
        if (readSnapshots instanceof Map) readSnapshots.delete(key);
        else delete readSnapshots[key];
        return false;
    }
    const effHash = typeof hash === "string" && hash ? hash : contentHash(lines.join("\n"));
    const effTurn = Number.isFinite(Number(turn)) ? Number(turn) : 0;
    const effStart = Math.max(1, Number.isFinite(Number(start)) ? Math.floor(Number(start)) : 1);
    const effEnd = Math.max(effStart, Number.isFinite(Number(end)) ? Math.floor(Number(end)) : Math.max(1, lines.length));
    const prev = getReadSnapshot(readSnapshots, key);
    let ranges;
    if (prev && prev.hash === effHash) {
        ranges = mergeRanges(prev.ranges ?? (prev.start != null && prev.end != null ? [[prev.start, prev.end]] : []), effStart, effEnd);
    } else if (Array.isArray(projectedRanges) && projectedRanges.length > 0) {
        ranges = mergeRanges(projectedRanges, effStart, effEnd);
    } else {
        ranges = [[effStart, effEnd]];
    }
    const entry = {
        hash: effHash,
        lines: [...lines],
        bytes: estBytes,
        turn: effTurn,
        start: ranges[0][0],
        end: ranges[ranges.length - 1][1],
        ranges,
    };
    if (readSnapshots instanceof Map) {
        readSnapshots.delete(key);
        readSnapshots.set(key, entry);
        let totalBytes = 0;
        for (const v of readSnapshots.values()) totalBytes += estimateSnapshotBytes(v);
        while (readSnapshots.size > MAX_SNAPSHOT_FILES || (readSnapshots.size > 1 && totalBytes > MAX_SNAPSHOT_TOTAL_BYTES)) {
            const oldest = readSnapshots.keys().next().value;
            if (oldest === undefined) break;
            totalBytes -= estimateSnapshotBytes(readSnapshots.get(oldest));
            readSnapshots.delete(oldest);
        }
    } else {
        if (key === "__proto__" || key === "constructor" || key === "prototype") return false;
        delete readSnapshots[key];
        Object.defineProperty(readSnapshots, key, { value: entry, enumerable: true, writable: true, configurable: true });
        const keys = Object.keys(readSnapshots);
        let totalBytes = 0;
        for (const k of keys) totalBytes += estimateSnapshotBytes(readSnapshots[k]);
        let idx = 0;
        while ((keys.length - idx) > MAX_SNAPSHOT_FILES || ((keys.length - idx) > 1 && totalBytes > MAX_SNAPSHOT_TOTAL_BYTES)) {
            const k = keys[idx++];
            totalBytes -= estimateSnapshotBytes(readSnapshots[k]);
            delete readSnapshots[k];
        }
    }
    return true;
}

/** @internal */
export function clearReadSnapshots(readSnapshots) {
    if (!readSnapshots || typeof readSnapshots !== "object") return;
    if (readSnapshots instanceof Map) {
        readSnapshots.clear();
        return;
    }
    for (const k of Object.keys(readSnapshots)) delete readSnapshots[k];
}

function getSnapshotRanges(prevSnapshot) {
    const prevLen = prevSnapshot.lines.length;
    const raw = Array.isArray(prevSnapshot.ranges) && prevSnapshot.ranges.length > 0
        ? prevSnapshot.ranges
        : (prevSnapshot.start != null && prevSnapshot.end != null
            ? [[prevSnapshot.start, prevSnapshot.end]]
            : [[1, Math.max(1, prevLen)]]);
    return mergeRangeLists(raw, []);
}

function isOldLineInRanges(ranges, oldLine) {
    for (let i = 0; i < ranges.length; i++) {
        const [rs, re] = ranges[i];
        if (oldLine >= rs && oldLine <= re) return true;
        if (oldLine < rs) break;
    }
    return false;
}

function isInsertCoveredByRanges(ranges, oldLine, prevLen, hunkHasSeenDelete, hunkHasUnseenDelete) {
    if (ranges.length === 0) return false;
    for (let i = 0; i < ranges.length; i++) {
        const [rs, re] = ranges[i];
        if (oldLine > rs && oldLine <= re) return true;
    }
    if (hunkHasSeenDelete && !hunkHasUnseenDelete) return true;
    if (oldLine === 1 && ranges[0][0] === 1) return true;
    if (oldLine === prevLen + 1 && ranges[ranges.length - 1][1] >= prevLen) return true;
    return false;
}

function projectRangesThroughDiffOps(prevRanges, allOps, prevLen, effStart, effEnd) {
    const projectedRanges = [];
    let coveredInWindow = 0;
    const expectedWindowCount = effEnd - effStart + 1;
    let hunkHasSeenDelete = false;
    let hunkHasUnseenDelete = false;

    const recordCoveredNewLine = (ln) => {
        const last = projectedRanges[projectedRanges.length - 1];
        if (last && ln === last[1] + 1) last[1] = ln;
        else if (!last || ln > last[1]) projectedRanges.push([ln, ln]);
        if (ln >= effStart && ln <= effEnd) coveredInWindow++;
    };

    for (let i = 0; i < allOps.length; i++) {
        const op = allOps[i];
        if (op.type === "equal") {
            hunkHasSeenDelete = false;
            hunkHasUnseenDelete = false;
            if (isOldLineInRanges(prevRanges, op.oldLine)) recordCoveredNewLine(op.newLine);
        } else if (op.type === "delete") {
            if (isOldLineInRanges(prevRanges, op.oldLine)) hunkHasSeenDelete = true;
            else hunkHasUnseenDelete = true;
        } else if (op.type === "insert") {
            if (isInsertCoveredByRanges(prevRanges, op.oldLine, prevLen, hunkHasSeenDelete, hunkHasUnseenDelete)) {
                recordCoveredNewLine(op.newLine);
            }
        }
    }
    return {
        projectedRanges,
        coversWindow: coveredInWindow === expectedWindowCount,
    };
}

function myersDiffOps(a, b, maxD) {
    const n = a.length;
    const m = b.length;
    if (n === 0 && m === 0) return [];
    if (n === 0) {
        if (m > maxD) return null;
        return b.map((_, bi) => ({ type: "insert", bi }));
    }
    if (m === 0) {
        if (n > maxD) return null;
        return a.map((_, ai) => ({ type: "delete", ai }));
    }
    const offset = maxD;
    const v = new Int32Array(2 * maxD + 1);
    const trace = [];
    let foundD = -1;

    for (let d = 0; d <= maxD; d++) {
        for (let k = -d; k <= d; k += 2) {
            let x;
            if (k === -d || (k !== d && v[k - 1 + offset] < v[k + 1 + offset])) {
                x = v[k + 1 + offset];
            } else {
                x = v[k - 1 + offset] + 1;
            }
            let y = x - k;
            while (x < n && y < m && a[x] === b[y]) {
                x++;
                y++;
            }
            v[k + offset] = x;
            if (x >= n && y >= m) {
                foundD = d;
                trace.push(v.slice(offset - d, offset + d + 1));
                break;
            }
        }
        if (foundD >= 0) break;
        trace.push(v.slice(offset - d, offset + d + 1));
    }
    if (foundD < 0) return null;

    const rev = [];
    let x = n;
    let y = m;
    for (let d = foundD; d > 0; d--) {
        const prevSlice = trace[d - 1];
        const prevOff = d - 1;
        const k = x - y;
        const prevK = (k === -d || (k !== d && prevSlice[k - 1 + prevOff] < prevSlice[k + 1 + prevOff]))
            ? k + 1
            : k - 1;
        const prevX = prevSlice[prevK + prevOff];
        const prevY = prevX - prevK;
        while (x > prevX && y > prevY) {
            rev.push({ type: "equal", ai: x - 1, bi: y - 1 });
            x--;
            y--;
        }
        if (x === prevX) {
            rev.push({ type: "insert", bi: prevY });
            y--;
        } else {
            rev.push({ type: "delete", ai: prevX });
            x--;
        }
    }
    while (x > 0 && y > 0) {
        rev.push({ type: "equal", ai: x - 1, bi: y - 1 });
        x--;
        y--;
    }
    rev.reverse();
    return rev;
}

function buildLineDiffOps(prevLines, curLines, maxD) {
    const prevLen = prevLines.length;
    const curLen = curLines.length;
    let pre = 0;
    while (pre < prevLen && pre < curLen && prevLines[pre] === curLines[pre]) pre++;
    let suf = 0;
    while (suf < (prevLen - pre) && suf < (curLen - pre) && prevLines[prevLen - 1 - suf] === curLines[curLen - 1 - suf]) suf++;

    const midA = prevLines.slice(pre, prevLen - suf);
    const midB = curLines.slice(pre, curLen - suf);
    const midOps = myersDiffOps(midA, midB, maxD);
    if (midOps === null) return null;

    const ops = [];
    for (let i = 0; i < pre; i++) {
        ops.push({ type: "equal", oldLine: i + 1, newLine: i + 1, text: curLines[i] });
    }
    let oldLn = pre + 1;
    let newLn = pre + 1;
    for (const op of midOps) {
        if (op.type === "equal") {
            ops.push({ type: "equal", oldLine: oldLn++, newLine: newLn++, text: midB[op.bi] });
        } else if (op.type === "delete") {
            ops.push({ type: "delete", oldLine: oldLn++, newLine: newLn, text: midA[op.ai] });
        } else {
            ops.push({ type: "insert", oldLine: oldLn, newLine: newLn++, text: midB[op.bi] });
        }
    }
    for (let i = 0; i < suf; i++) {
        ops.push({ type: "equal", oldLine: oldLn++, newLine: newLn++, text: curLines[curLen - suf + i] });
    }
    return ops;
}

function buildHunkRanges(windowOps, contextLines) {
    const changedIndices = [];
    for (let i = 0; i < windowOps.length; i++) {
        if (windowOps[i].type !== "equal") changedIndices.push(i);
    }
    if (changedIndices.length === 0) return [];
    const rawRanges = [];
    for (const idx of changedIndices) {
        let lo = idx;
        let eqBefore = 0;
        while (lo > 0 && eqBefore < contextLines) {
            lo--;
            if (windowOps[lo].type === "equal") eqBefore++;
        }
        let hi = idx;
        let eqAfter = 0;
        while (hi < windowOps.length - 1 && eqAfter < contextLines) {
            hi++;
            if (windowOps[hi].type === "equal") eqAfter++;
        }
        rawRanges.push({ lo, hi });
    }
    const merged = [];
    for (const r of rawRanges) {
        const prev = merged[merged.length - 1];
        if (prev && r.lo <= prev.hi + 1) {
            if (r.hi > prev.hi) prev.hi = r.hi;
        } else {
            merged.push({ ...r });
        }
    }
    return merged;
}

export function computeGuardedReadDelta(
    prevSnapshot,
    curLines,
    startLine,
    endLine,
    curTurn,
    {
        maxTurnGap = DEFAULT_MAX_TURN_GAP,
        contextLines = DEFAULT_CONTEXT_LINES,
        maxDeltaRatio = DEFAULT_MAX_DELTA_RATIO,
        curHash = null,
        full = false,
    } = {},
) {
    if (full) return null;
    if (!prevSnapshot || !Array.isArray(prevSnapshot.lines) || !Array.isArray(curLines) || curLines.length === 0) return null;
    const prevTurn = Number(prevSnapshot.turn);
    const turn = Number(curTurn);
    if (!Number.isFinite(prevTurn) || !Number.isFinite(turn)) return null;
    if (turn < prevTurn || (turn - prevTurn) > maxTurnGap) return null;

    const effStart = Math.max(1, Math.min(Math.floor(Number(startLine) || 1), curLines.length));
    const effEnd = Math.max(effStart, Math.min(Math.floor(Number(endLine) || curLines.length), curLines.length));

    const effCurHash = typeof curHash === "string" && curHash ? curHash : contentHash(curLines.join("\n"));
    const effPrevHash = typeof prevSnapshot.hash === "string" && prevSnapshot.hash
        ? prevSnapshot.hash
        : contentHash(prevSnapshot.lines.join("\n"));
    if (effPrevHash === effCurHash) return null;

    let fullSpanBytes = 0;
    for (let ln = effStart; ln <= effEnd; ln++) {
        fullSpanBytes += Buffer.byteLength(fmtLine(ln, curLines[ln - 1]), "utf8") + (ln < effEnd ? 1 : 0);
    }
    if (fullSpanBytes <= 0) return null;

    const fileLen = Math.max(prevSnapshot.lines.length, curLines.length);
    const lenDelta = Math.abs(curLines.length - prevSnapshot.lines.length);
    const maxD = Math.max(64, Math.min(1024, lenDelta + Math.ceil(fileLen * 0.35) + 64));
    const allOps = buildLineDiffOps(prevSnapshot.lines, curLines, maxD);
    if (!allOps) return null;

    const prevRanges = getSnapshotRanges(prevSnapshot);
    const { projectedRanges, coversWindow } = projectRangesThroughDiffOps(
        prevRanges,
        allOps,
        prevSnapshot.lines.length,
        effStart,
        effEnd,
    );
    if (!coversWindow) return null;

    const includeTrailingDel = effEnd === curLines.length;
    const windowOps = allOps.filter((op) => {
        if (op.type === "delete") {
            return op.newLine >= effStart && (op.newLine <= effEnd || (includeTrailingDel && op.newLine === effEnd + 1));
        }
        return op.newLine >= effStart && op.newLine <= effEnd;
    });

    const footer = `[plexer delta vs turn ${prevTurn} — pass --full for complete span]`;
    const hunks = buildHunkRanges(windowOps, Math.max(0, Math.floor(contextLines)));

    let outLines;
    let changedLines = 0;
    if (hunks.length === 0) {
        outLines = [`// (no changes in L${effStart}-L${effEnd} vs turn ${prevTurn})`, footer];
    } else {
        outLines = [];
        for (let hi = 0; hi < hunks.length; hi++) {
            const { lo, hi: endIdx } = hunks[hi];
            const hunkOps = windowOps.slice(lo, endIdx + 1);
            let minNew = Infinity;
            let maxNew = 0;
            for (const op of hunkOps) {
                const ln = op.type === "delete" ? Math.min(effEnd, op.newLine) : op.newLine;
                if (ln < minNew) minNew = ln;
                if (ln > maxNew) maxNew = ln;
            }
            if (hunks.length > 1 || minNew > effStart || maxNew < effEnd) {
                outLines.push(`@@ L${minNew}-L${maxNew} @@`);
            }
            for (const op of hunkOps) {
                if (op.type === "equal") outLines.push(` L${op.newLine}: ${op.text}`);
                else if (op.type === "delete") { outLines.push(`-L${op.oldLine}: ${op.text}`); changedLines++; }
                else { outLines.push(`+L${op.newLine}: ${op.text}`); changedLines++; }
            }
        }
        outLines.push(footer);
    }

    const code = outLines.join("\n");
    const deltaBytes = Buffer.byteLength(code, "utf8");
    if (deltaBytes > fullSpanBytes * maxDeltaRatio) return null;

    return {
        code,
        bytes: deltaBytes,
        fullBytes: fullSpanBytes,
        ratio: deltaBytes / fullSpanBytes,
        prevTurn,
        curTurn: turn,
        hunkCount: hunks.length,
        changedLines,
        footer,
        projectedRanges,
    };
}
