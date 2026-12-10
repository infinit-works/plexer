import { capHeadTailBytes, foldRepeatedLines } from './ansi.js';

const CMD_PREFIX_RE = /^(?:[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|[^\s]+)\s+|env\s+(?:-[A-Za-z]+\s+\S+\s+|[A-Za-z_][A-Za-z0-9_]*=\S+\s+)*|time\s+|timeout\s+(?:-\S+\s+)*\S+\s+|npx\s+(?:--no-install\s+)?|pnpm\s+exec\s+|yarn\s+exec\s+)*/i;
const TEST_CMD_RE = /^(?:node\s+(?:[^\s;|&]*\s+)?--test\b|npm\s+(?:run\s+)?test\b|pnpm\s+(?:run\s+)?test\b|yarn\s+(?:run\s+)?test\b|bun\s+test\b|pytest\b|python3?\s+-m\s+(?:pytest|unittest)\b|(?:python3?\s+)?(?:\S*\/)?sert(?:\.py)?\b|vitest\b|jest\b|go\s+test\b|cargo\s+test\b|mocha\b|ava\b|luau\b[^\n;|&]*test|lune\s+run\b[^\n;|&]*test|studio\s+run\b)/i;
const PASSING_CASE_RE = /^(?:\s*(?:✔|✓|ok\s+\d+|PASS\s+\S|---\s+PASS:|test\S*\s+.*\.\.\.\s+ok\s*$|\+\s+PASS\b|\[PASS\]|PASSED\b)|\s*▶\s+)/;
const PASSING_SUMMARY_KEEP_RE = /(?:^(?:ℹ|#)\s+(?:tests|suites|pass|fail|cancelled|skipped|todo|duration_ms)\b|^\s*(?:Test Files|Tests|Snapshots|Duration|Ran \d+ tests?|passed|failed|skipped|errors?|ok\s+\S+\s+\d|FAIL\s+|test result:|Executed\s+\d+|Summary:)|\b\d+\s+(?:passed|failed|passing|failing|skipped|tests?)\b|^OK\b|^FAILED\b)/i;
const FAILURE_MARKER_RE = /(?:^✖|^✗|^×|^\s*FAIL\b|^FAILED\b|^ERROR\b|AssertionError|Error:|Traceback\b|panic:|Expected|Actual|Received|diff:|failing tests:|short test summary info|^E\s+|^\s*not ok\s+\d+|\bexpect\s*\(|\bassert\.\w+\()/i;
const INTERNAL_FRAME_RE = /^\s*at\s+(?:Test\.|Suite\.|node:internal\/|async\s+node:internal\/|process\.)/;

export function stripLeadingCmdWrappers(cmd) {
    const unquoted = String(cmd || '').replace(/'[^']*'|"[^"\\]*(?:\\.[^"\\]*)*"/g, '""').trim();
    const tail = unquoted.split(/&&|\|\||;|\n/).map((s) => s.trim()).filter(Boolean).pop() ?? '';
    return tail.replace(CMD_PREFIX_RE, '').trim();
}

export function isTestRunnerCommand(cmd) {
    const core = stripLeadingCmdWrappers(cmd);
    if (!core || /^(?:git|bash|sh|zsh|dash|echo|printf)\b/i.test(core)) return false;
    return TEST_CMD_RE.test(core);
}

function filterPassingTestOutput(lines, maxBytes, spillHint) {
    const kept = [];
    let droppedPasses = 0;
    for (const line of lines) {
        if (PASSING_SUMMARY_KEEP_RE.test(line) || /\b(?:warn|warning|deprecated|skipped|todo)\b/i.test(line)) kept.push(line);
        else if (PASSING_CASE_RE.test(line) || /^\s*(?:npm notice|npm warn|>\s+\S+@)/.test(line)) droppedPasses++;
        else if (kept.length < 40 && line.trim().length > 0 && lines.length <= 80) kept.push(line);
        else if (line.trim().length > 0) droppedPasses++;
    }
    if (kept.length === 0) {
        const tail = lines.slice(-16);
        kept.push(...tail);
        droppedPasses = Math.max(0, lines.length - tail.length);
    }
    const header = droppedPasses > 0 ? `[plexer exec · test PASS · ${droppedPasses} passing/verbose lines collapsed]\n` : '';
    const capped = capHeadTailBytes(header + foldRepeatedLines(kept, 3).join('\n'), Math.min(maxBytes, 3000), spillHint);
    return { text: capped.text, truncated: capped.truncated || droppedPasses > 0, filtered: droppedPasses > 0 };
}

function filterFailingTestOutput(lines, exitCode, maxBytes, spillHint) {
    const contextLines = [], failureLines = [];
    let droppedPasses = 0, droppedFrames = 0, inFailure = false;
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        if (FAILURE_MARKER_RE.test(line)) { inFailure = true; failureLines.push(line); }
        else if (PASSING_SUMMARY_KEEP_RE.test(line)) failureLines.push(line);
        else if (PASSING_CASE_RE.test(line)) { inFailure = false; droppedPasses++; }
        else if (inFailure && INTERNAL_FRAME_RE.test(line)) droppedFrames++;
        else if (inFailure || i >= lines.length - 30) failureLines.push(line);
        else if (/^\s*(?:npm notice|>\s+\S+@|\.+)$/.test(line) || contextLines.length >= 24) droppedPasses++;
        else contextLines.push(line);
    }
    const foldedFailures = foldRepeatedLines(failureLines, 3);
    const foldedContext = foldRepeatedLines(contextLines, 3);
    let keptLines = foldedContext;
    if (foldedFailures.length > 0) {
        const setupCap = Math.max(0, Math.min(Math.floor(maxBytes * 0.2), maxBytes - Buffer.byteLength(foldedFailures.join('\n'), 'utf8') - 320));
        const keptSetup = [];
        let setupBytes = 0;
        for (const l of foldedContext) {
            const lb = Buffer.byteLength(l, 'utf8') + 1;
            if (setupBytes + lb > setupCap) break;
            keptSetup.push(l);
            setupBytes += lb;
        }
        droppedPasses += foldedContext.length - keptSetup.length;
        keptLines = [...keptSetup, ...foldedFailures];
    }
    const meta = [];
    if (droppedPasses > 0) meta.push(`${droppedPasses} passing/setup lines collapsed`);
    if (droppedFrames > 0) meta.push(`${droppedFrames} internal stack frames omitted`);
    const header = meta.length ? `[plexer exec · test FAIL (exit ${exitCode}) · ${meta.join(', ')}]\n` : '';
    const capped = capHeadTailBytes(header + keptLines.join('\n'), maxBytes, spillHint);
    return { text: capped.text, truncated: capped.truncated || meta.length > 0, filtered: meta.length > 0 };
}

export function filterTestOutput(normalized, { exitCode = 0, maxBytes = 6000, spillHint = '' } = {}) {
    const lines = normalized.split('\n');
    if (lines.length <= 24 && Buffer.byteLength(normalized, 'utf8') <= Math.min(maxBytes, 1800)) {
        return { text: normalized, truncated: false, filtered: false };
    }
    return exitCode === 0 ? filterPassingTestOutput(lines, maxBytes, spillHint) : filterFailingTestOutput(lines, exitCode, maxBytes, spillHint);
}
