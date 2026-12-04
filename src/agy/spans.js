import { resetSessionForCompaction } from './session.js';
export {
    AGY_READ_MAX_BYTES,
    AGY_READ_MAX_LINES,
    applySeenSpansFilter,
    computeBoundedLinesEndLine,
    extractInlinedSpansByFile,
    invalidateEditedSpans,
    invalidateSpanIfModified,
    isSpanCovered,
    mergeSpan,
    normalizeRelFile,
    parsePointerSpan,
    recordEmittedRetrievalTextSpans,
    recordRetrievalSpans,
    stampSeenMtime,
} from '../util/spans.js';

/**
 * Session-level line-span tracking and compaction reset detection for Antigravity hooks.
 */

/**
 * Reset trajectory-scoped session caches when Antigravity `/compact` drops `initialNumSteps`.
 */
export function detectCompactionReset(agyState, input, opts = {}) {
    if (!agyState || typeof agyState !== 'object')
        return false;
    const cur = input?.initialNumSteps;
    if (typeof cur !== 'number' || !Number.isFinite(cur))
        return false;
    const prev = agyState.lastInitialNumSteps;
    const compacted = typeof prev === 'number' && Number.isFinite(prev) && cur < prev;
    if (compacted) {
        resetSessionForCompaction(agyState, opts);
    }
    agyState.lastInitialNumSteps = cur;
    return compacted;
}
