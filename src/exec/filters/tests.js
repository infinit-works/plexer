/**
 * Deterministic test-runner output filter (`src/exec/filters/tests.js`).
 *
 * Strips passing test lines while preserving every failure, assertion diff,
 * summary counter, and non-internal stack frame.
 */
import { capHeadTailBytes, foldRepeatedLines } from './ansi.js';

const TEST_CMD_RE = /\b(?:node\s+--test|npm\s+(?:run\s+)?test\b|pnpm\s+test\b|yarn\s+test\b|bun\s+test\b|pytest\b|python3?\s+-m\s+(?:pytest|unittest)\b|vitest\b|jest\b|go\s+test\b|cargo\s+test\b|mocha\b|ava\b|luau\b.*test|lune\s+run\b.*test|studio\s+run\b)/i;

// Lines representing strictly passing individual test cases (safe to drop)
const PASSING_CASE_RE = /^(?:\s*(?:✔|✓|ok\s+\d+|PASS\s+\S|---\s+PASS:|test\S*\s+.*\.\.\.\s+ok\s*$|\+\s+PASS\b|\[PASS\]|PASSED\b)|\s*▶\s+)/;
const PASSING_SUMMARY_KEEP_RE = /(?:^(?:ℹ|#)\s+(?:tests|suites|pass|fail|cancelled|skipped|todo|duration_ms)\b|^\s*(?:Test Files|Tests|Snapshots|Duration|Ran \d+ tests?|passed|failed|skipped|errors?|ok\s+\S+\s+\d|FAIL\s+|test result:|Executed\s+\d+|Summary:)|\b\d+\s+(?:passed|failed|passing|failing|skipped|tests?)\b|^OK\b|^FAILED\b)/i;
const FAILURE_MARKER_RE = /(?:^✖|^✗|^×|^\s*FAIL\b|^FAILED\b|^ERROR\b|AssertionError|AssertionError\s*\[|Error:|Traceback\b|panic:|Expected|Actual|diff:|failing tests:|short test summary info|^E\s+|^\s*not ok\s+\d+)/i;
const INTERNAL_FRAME_RE = /^\s*at\s+(?:Test\.|Suite\.|node:internal\/|async\s+node:internal\/|process\.)/;

export function isTestRunnerCommand(cmd) {
    return TEST_CMD_RE.test(String(cmd || ''));
}

function filterPassingTestOutput(lines, maxBytes, spillHint) {
    const kept = [];
    let droppedPasses = 0;
    for (const line of lines) {
        if (PASSING_SUMMARY_KEEP_RE.test(line) || /\b(?:warn|warning|deprecated|skipped|todo)\b/i.test(line)) {
            kept.push(line);
        } else if (PASSING_CASE_RE.test(line) || /^\s*(?:npm notice|npm warn|>\s+\S+@)/.test(line)) {
            droppedPasses++;
        } else if (kept.length < 40 && line.trim().length > 0 && lines.length <= 80) {
            kept.push(line);
        } else if (line.trim().length > 0) {
            droppedPasses++;
        }
    }
    if (kept.length === 0) {
        const tail = lines.slice(-16);
        kept.push(...tail);
        droppedPasses = Math.max(0, lines.length - tail.length);
    }
    const folded = foldRepeatedLines(kept, 3);
    const header = droppedPasses > 0 ? `[plexer exec · test PASS · ${droppedPasses} passing/verbose lines collapsed]\n` : '';
    const capped = capHeadTailBytes(header + folded.join('\n'), Math.min(maxBytes, 3000), spillHint);
    return { text: capped.text, truncated: capped.truncated || droppedPasses > 0, filtered: droppedPasses > 0 };
}

function processFailingTestLine(line, index, totalLines, state) {
    if (FAILURE_MARKER_RE.test(line)) {
        state.inFailureBlock = true;
        state.failureLines.push(line);
        return;
    }
    if (PASSING_SUMMARY_KEEP_RE.test(line)) {
        state.failureLines.push(line);
        return;
    }
    if (PASSING_CASE_RE.test(line)) {
        state.inFailureBlock = false;
        state.droppedPasses++;
        return;
    }
    if (state.inFailureBlock && INTERNAL_FRAME_RE.test(line)) {
        state.droppedFrames++;
        return;
    }
    if (state.inFailureBlock || index >= totalLines - 30) {
        state.failureLines.push(line);
        return;
    }
    if (/^\s*(?:npm notice|>\s+\S+@|\.+)$/.test(line) || state.contextLines.length >= 24) {
        state.droppedPasses++;
        return;
    }
    state.contextLines.push(line);
}

function filterFailingTestOutput(lines, exitCode, maxBytes, spillHint) {
    const state = { contextLines: [], failureLines: [], droppedPasses: 0, droppedFrames: 0, inFailureBlock: false };
    for (let i = 0; i < lines.length; i++) {
        processFailingTestLine(lines[i], i, lines.length, state);
    }
    const foldedFailures = foldRepeatedLines(state.failureLines, 3);
    const foldedContext = foldRepeatedLines(state.contextLines, 3);
    let keptLines;
    if (foldedFailures.length > 0) {
        // Reserve primary budget for failure assertions and summary lines so >180 setup lines never crowd them out.
        const failureBytes = Buffer.byteLength(foldedFailures.join('\n'), 'utf8');
        const setupCapBytes = Math.max(0, Math.min(Math.floor(maxBytes * 0.2), maxBytes - failureBytes - 320));
        const keptSetup = [];
        let setupBytes = 0;
        for (const l of foldedContext) {
            const lb = Buffer.byteLength(l, 'utf8') + 1;
            if (setupBytes + lb > setupCapBytes) break;
            keptSetup.push(l);
            setupBytes += lb;
        }
        const droppedSetup = foldedContext.length - keptSetup.length;
        if (droppedSetup > 0) state.droppedPasses += droppedSetup;
        keptLines = [...keptSetup, ...foldedFailures];
    } else {
        keptLines = foldedContext;
    }
    const meta = [];
    if (state.droppedPasses > 0) meta.push(`${state.droppedPasses} passing/setup lines collapsed`);
    if (state.droppedFrames > 0) meta.push(`${state.droppedFrames} internal stack frames omitted`);
    const header = meta.length ? `[plexer exec · test FAIL (exit ${exitCode}) · ${meta.join(', ')}]\n` : '';
    const capped = capHeadTailBytes(header + keptLines.join('\n'), maxBytes, spillHint);
    return { text: capped.text, truncated: capped.truncated || meta.length > 0, filtered: meta.length > 0 };
}

export function filterTestOutput(normalized, { exitCode = 0, maxBytes = 6000, spillHint = '' } = {}) {
    const lines = normalized.split('\n');
    const rawBytes = Buffer.byteLength(normalized, 'utf8');
    if (lines.length <= 24 && rawBytes <= Math.min(maxBytes, 1800)) {
        return { text: normalized, truncated: false, filtered: false };
    }
    if (exitCode === 0) {
        return filterPassingTestOutput(lines, maxBytes, spillHint);
    }
    return filterFailingTestOutput(lines, exitCode, maxBytes, spillHint);
}
