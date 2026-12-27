import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { globalConfigPath } from "../../config/middleware.js";
import { cacheDir } from "../../util/state.js";
import { escapeRegExp } from "../../util/spans.js";
import { capHeadTailBytes, foldRepeatedLines, stripLeadingCmdWrappers } from "./ansi.js";

export { stripLeadingCmdWrappers };

const TEST_CMD_RE =
    /^(?:node\s+(?:[^\s;|&]*\s+)?--test\b|npm\s+(?:run\s+)?test\b|pnpm\s+(?:run\s+)?test\b|yarn\s+(?:run\s+)?test\b|bun\s+test\b|pytest\b|python3?\s+-m\s+(?:pytest|unittest)\b|vitest\b|jest\b|go\s+test\b|cargo\s+test\b|mocha\b|ava\b|luau\b[^\n;|&]*test|lune\s+run\b[^\n;|&]*test)/i;
const PASSING_CASE_RE =
    /^(?:\s*(?:✔|✓|ok\s+\d+|PASS\s+\S|---\s+PASS:|test\S*\s+.*\.\.\.\s+ok\s*$|\+\s+PASS\b|\[PASS\]|PASSED\b)|\s*▶\s+)/;
const PASSING_SUMMARY_KEEP_RE =
    /(?:^(?:ℹ|#)\s+(?:tests|suites|pass|fail|cancelled|skipped|todo|duration_ms)\b|^\s*(?:Test Files|Tests|Snapshots|Duration\b|Ran \d+ tests?|passed|failed|skipped|errors?|ok\s+(?!\d+\b)\S+\s+\d|FAIL\s+|test result:|Executed\s+\d+|Summary:)|\b\d+\s+(?:passed|failed|passing|failing|skipped|tests?)\b|^OK\b(?!\s+\d+\b)|^FAILED\b)/i;
const FAILURE_MARKER_RE =
    /(?:^\s*(?:✖|✗|×|❌|(?:---\s+)?FAIL(?:ED)?\b|ERROR\b|E\s+|not ok\s+\d+)|AssertionError|Error:|Traceback\b|panic:|Expected|Actual|Received|diff:|failing tests:|short test summary info|\bexpect\s*\(|\bassert\.\w+\()/i;
const TEST_NOTICE_RE =
    /(?:^\s*PASS\s*$|#\s*SKIP\b|^\s*(?:---\s+)?(?:SKIP|PENDING)\b|\b(?:warn|warning|deprecated|skipped|todo|no tests?|collected 0|\d+ pending)\b)/i;
const INCOMPLETE_SUMMARY_RE =
    /(?:\b(?:no tests?|collected 0|0 tests?|[1-9]\d*\s+(?:failed|errors?|skipped|pending|cancelled|todo))\b|^(?:ℹ|#)\s+(?:fail|skipped|cancelled|todo)\s+[1-9]|^\s*(?:---\s+)?(?:SKIP|PENDING)\b|^\s*ok\s+\d+.*#\s*(?:SKIP|TODO)\b)/i;
const INTERNAL_FRAME_RE = /^\s*at\s+(?:Test\.|Suite\.|node:internal\/|async\s+node:internal\/|process\.)/;

function readExtraTestRunnersFromConfig(filePath) {
    if (!filePath || !existsSync(filePath)) return [];
    try {
        const parsed = JSON.parse(readFileSync(filePath, "utf8"));
        const list = Array.isArray(parsed?.extraTestRunners)
            ? parsed.extraTestRunners
            : Array.isArray(parsed?.testRunners)
              ? parsed.testRunners
              : [];
        return list.filter(
            (entry) =>
                entry && (typeof entry === "string" || (typeof entry === "object" && typeof entry.cmd === "string")),
        );
    } catch {
        return [];
    }
}

export function loadConfiguredTestRunners(repoRoot = null, opts = {}) {
    const out = [];
    if (Array.isArray(opts.extraTestRunners)) out.push(...opts.extraTestRunners);
    if (Array.isArray(opts.testRunners)) out.push(...opts.testRunners);
    out.push(...readExtraTestRunnersFromConfig(opts.globalPath ?? globalConfigPath(opts.env ?? process.env)));
    if (repoRoot)
        out.push(...readExtraTestRunnersFromConfig(join(cacheDir(repoRoot, opts.overrideDir), "middleware.json")));
    return out;
}

export function matchesConfiguredTestRunner(coreCmd, runners) {
    if (!coreCmd || !Array.isArray(runners) || runners.length === 0) return false;
    for (const entry of runners) {
        const pat =
            typeof entry === "string"
                ? entry.trim()
                : String(entry?.pattern ?? entry?.match ?? entry?.cmd ?? "").trim();
        if (!pat) continue;
        if (pat.length <= 160 && !/[()*+?[\]{}\\]/.test(pat)) {
            if (new RegExp(`^(?:${escapeRegExp(pat)})(?:\\s|$)`, "i").test(coreCmd)) return true;
        } else if (coreCmd.toLowerCase().startsWith(pat.toLowerCase())) {
            return true;
        }
    }
    return false;
}

export function isTestRunnerCommand(cmd, opts = {}) {
    const core = stripLeadingCmdWrappers(cmd);
    if (!core || /^(?:git|bash|sh|zsh|dash|echo|printf)\b/i.test(core)) return false;
    if (TEST_CMD_RE.test(core)) return true;
    const runners =
        opts.extraTestRunners || opts.testRunners || opts.repoRoot
            ? loadConfiguredTestRunners(opts.repoRoot ?? null, opts)
            : [];
    return matchesConfiguredTestRunner(core, runners);
}

export function hasPassingTestSummary(output) {
    let passed = false;
    for (const line of output.split("\n")) {
        if (INCOMPLETE_SUMMARY_RE.test(line)) return false;
        if (PASSING_CASE_RE.test(line)) continue;
        if (FAILURE_MARKER_RE.test(line)) return false;
        if (/^(?:ℹ|#)\s+pass\s+[1-9]|^\s*PASS\s*$|\b[1-9]\d*\s+(?:passed|passing)\b/.test(line)) passed = true;
    }
    return passed;
}

function filterPassingTestOutput(lines, maxBytes, spillHint) {
    const kept = [];
    let droppedPasses = 0;
    for (const line of lines) {
        const passingCase = PASSING_CASE_RE.test(line);
        if (!passingCase && FAILURE_MARKER_RE.test(line)) {
            return filterFailingTestOutput(lines, 0, maxBytes, spillHint);
        }
        if (PASSING_SUMMARY_KEEP_RE.test(line) || TEST_NOTICE_RE.test(line)) kept.push(line);
        else if (passingCase || /^\s*(?:npm notice|npm warn|>\s+\S+@)/.test(line)) droppedPasses++;
        else if (kept.length < 40 && line.trim().length > 0 && lines.length <= 80) kept.push(line);
        else if (line.trim().length > 0) droppedPasses++;
    }
    if (kept.length === 0) {
        const tail = lines.slice(-16);
        kept.push(...tail);
        droppedPasses = Math.max(0, lines.length - tail.length);
    }
    const header = droppedPasses > 0 ? `[plexer exec · exit 0 · ${droppedPasses} lines collapsed]\n` : "";
    const capped = capHeadTailBytes(
        header + foldRepeatedLines(kept, 3).join("\n"),
        Math.min(maxBytes, 3000),
        spillHint,
    );
    return { text: capped.text, truncated: capped.truncated || droppedPasses > 0, filtered: droppedPasses > 0 };
}

export function filterFailingTestOutput(lines, exitCode, maxBytes, spillHint) {
    const contextLines = [],
        failureLines = [];
    let droppedPasses = 0,
        droppedFrames = 0,
        inFailure = false;
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        if (FAILURE_MARKER_RE.test(line)) {
            inFailure = true;
            failureLines.push(line);
        } else if (PASSING_SUMMARY_KEEP_RE.test(line) || TEST_NOTICE_RE.test(line)) failureLines.push(line);
        else if (PASSING_CASE_RE.test(line)) {
            inFailure = false;
            droppedPasses++;
        } else if (inFailure && INTERNAL_FRAME_RE.test(line)) droppedFrames++;
        else if (inFailure || i >= lines.length - 30) failureLines.push(line);
        else if (/^\s*(?:npm notice|>\s+\S+@|\.+)$/.test(line) || contextLines.length >= 24) droppedPasses++;
        else contextLines.push(line);
    }
    const foldedFailures = foldRepeatedLines(failureLines, 3);
    const foldedContext = foldRepeatedLines(contextLines, 3);
    let keptLines = foldedContext;
    if (foldedFailures.length > 0) {
        const setupCap = Math.max(
            0,
            Math.min(Math.floor(maxBytes * 0.2), maxBytes - Buffer.byteLength(foldedFailures.join("\n"), "utf8") - 320),
        );
        const keptSetup = [];
        let setupBytes = 0;
        for (const l of foldedContext) {
            const lb = Buffer.byteLength(l, "utf8") + 1;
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
    const status = exitCode === 0 ? "exit 0" : `test FAIL (exit ${exitCode})`;
    const header = meta.length ? `[plexer exec · ${status} · ${meta.join(", ")}]\n` : "";
    const capped = capHeadTailBytes(header + keptLines.join("\n"), maxBytes, spillHint);
    return { text: capped.text, truncated: capped.truncated || meta.length > 0, filtered: meta.length > 0 };
}

export function filterTestOutput(normalized, { exitCode = 0, maxBytes = 6000, spillHint = "" } = {}) {
    const lines = normalized.split("\n");
    if (lines.length <= 24 && Buffer.byteLength(normalized, "utf8") <= Math.min(maxBytes, 1800)) {
        return { text: normalized, truncated: false, filtered: false };
    }
    return exitCode === 0
        ? filterPassingTestOutput(lines, maxBytes, spillHint)
        : filterFailingTestOutput(lines, exitCode, maxBytes, spillHint);
}
