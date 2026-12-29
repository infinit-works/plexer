import { loadConfiguredTestRunners } from "../../config/test-runner.js";
import { escapeRegExp } from "../../util/spans.js";
import { capHeadTailBytes, foldRepeatedLines, stripLeadingCmdWrappers } from "./ansi.js";

export { loadConfiguredTestRunners };

const TEST_CMD_RE =
    /^(?:node\s+(?:[^\s;|&]*\s+)?--test\b|npm\s+(?:run\s+)?test(?::\S+)?\b|pnpm\s+(?:(?:run|exec)\s+)?(?:test(?::\S+)?|vitest|jest)\b|yarn\s+(?:(?:run|exec)\s+)?(?:test(?::\S+)?|vitest|jest)\b|(?:bunx|pnpx)\s+(?:vitest|jest)\b|bun\s+test\b|turbo\s+(?:run\s+)?test(?::\S+)?\b|(?:uv|poetry)\s+run\s+(?:pytest|python3?\s+-m\s+(?:pytest|unittest))\b|pytest\b|python3?\s+-m\s+(?:pytest|unittest)\b|vitest\b|jest\b|go\s+test\b|cargo\s+(?:test|nextest)\b|mocha\b|ava\b|luau\b[^\n;|&]*test|lune\s+run\b[^\n;|&]*test)/i;
const PASSING_CASE_RE =
    /^(?:\s*(?:✔|✓|ok\s+\d+|PASS\s+\S|---\s+PASS:|test\S*\s+.*\.\.\.\s+ok\s*$|\+\s+PASS\b|\[PASS\]|PASSED\b|\S+::\S+\s+PASSED(?:\s+\[\s*\d+%\])?\s*$)|\s*▶\s+)/;
const PASSING_SUMMARY_KEEP_RE =
    /(?:^(?:ℹ|#)\s+(?:tests|suites|pass|fail|cancelled|skipped|todo|duration_ms)\b|^\s*(?:Test Files(?::|\s)|Tests(?::|\s)|Snapshots(?::|\s)|Duration\b|Ran \d+ tests?|passed\b|failed\b|skipped\b|errors?\b|ok\s+(?!\d+\b)\S+\s+\d|FAIL\s+|test result:|Executed\s+\d+|Summary:)|\b\d+\s+(?:passed|failed|passing|failing|skipped|tests?)\b|^OK\b(?!\s+\d+\b)|^FAILED\b)/i;
const FAILURE_MARKER_RE =
    /(?:^\s*(?:✖|✗|×|❌|(?:---\s+)?FAIL(?:ED)?\b|ERROR\b|E\s+|not ok\s+\d+|----\s+\S+\s+stdout\s+----)|AssertionError|Error:|Traceback\b|panic:|panicked at\b|thread\s+'[^']+'\s+panicked|assertion\s+`[^`]+`\s+failed|Expected|Actual|Received|diff:|failing tests:|short test summary info|\bexpect\s*\(|\bassert\.\w+\()/i;
const TEST_NOTICE_RE =
    /(?:^\s*PASS\s*$|#\s*SKIP\b|^\s*(?:---\s+)?(?:SKIP|PENDING)\b|\b(?:warn|warning|deprecated|skipped|todo|no tests?|collected 0|\d+ pending)\b)/i;
const INCOMPLETE_SUMMARY_RE =
    /(?:\b(?:no tests?|collected 0|0 tests?|[1-9]\d*\s+(?:failed|errors?|skipped|pending|cancelled|todo))\b|^(?:ℹ|#)\s+(?:fail|skipped|cancelled|todo)\s+[1-9]|^\s*(?:---\s+)?(?:SKIP|PENDING)\b|^\s*ok\s+\d+.*#\s*(?:SKIP|TODO)\b)/i;
const INTERNAL_FRAME_RE =
    /^\s*at\s+(?:Test\.|Suite\.|startSubtestAfterBootstrap\b|node:internal\/|async\s+node:internal\/|process\.)/;
export const CARGO_PROGRESS_RE =
    /^\s*(?:(?:Compiling|Checking|Fresh|Documenting|Packaging|Archiving|Downloaded|Downloading)\s+[A-Za-z0-9_.-]+\s+v\d+\.\d+|(?:Updating|Fetching)\s+(?:crates\.io\b|\S+\s+index\b|git\b)|Locking\s+\d+\s+packages?\b|Blocking\s+waiting\s+for\s+file\s+lock\b|Finished\s+(?:`[^`]+`\s+profile|(?:dev|test|release|bench)\s+\[)|Running\s+(?:unittests|tests|doctests|`[^`]+`)\s+\S+|Doc-tests\s+\S+\s*$|running\s+\d+\s+tests?\s*$)/;
export const RUSTC_FOOTER_RE =
    /^\s*(?:note:\s+run with `RUST_BACKTRACE=(?:1|full)`|For more information about (?:this error|an error), try `rustc --explain\b|Some errors have detailed explanations:\s*)/;
const RUNNER_PREAMBLE_RE =
    /^(?:=+\s*test session starts\s*=+|platform\s+\S+\s+--\s+Python\b|(?:rootdir|configfile|testpaths|cachedir|plugins|asyncio|hypothesis)\s*:|collecting\s*\.\.\.\s*$|collected\s+[1-9]\d*\s+items?\b|\s*(?:RUN|DEV)\s+v\d+\.\d+\.\d+\s+\S+|Determining test suites to run\.\.\.|>\s+\S+@[\d.]+\s+\S+|npm\s+(?:notice|warn)\b|Node\.js\s+v\d+\.\d+\.\d+\s*$|\s*⎯{8,}\s*$)/;

function isFailureBoilerplateLine(line, inFailure) {
    if (RUSTC_FOOTER_RE.test(line) || CARGO_PROGRESS_RE.test(line)) return true;
    if (RUNNER_PREAMBLE_RE.test(line)) return !inFailure || /^(?:Node\.js\s+v\d|\s*⎯{8,}\s*$)/.test(line);
    return false;
}

export function compactRuleBanner(line) {
    return line
        .replace(
            /^([=_⎯─━═-]{6,})\s+(.+?)\s+([=_⎯─━═-]{6,})$/,
            (_, l, mid, r) => `${l.slice(0, 3)} ${mid} ${r.slice(0, 3)}`,
        )
        .replace(/^([=_⎯─━═]{12,})$/, (m) => m.slice(0, 3))
        .replace(/(\s)([━═─⎯]{6,})\s*$/, (_, sp, bar) => `${sp}${bar.slice(0, 3)}`);
}

export function collapseExtraBlanks(lines) {
    const out = [];
    let prevBlank = true;
    for (const line of lines) {
        const blank = line.trim().length === 0;
        if (blank && prevBlank) continue;
        out.push(line);
        prevBlank = blank;
    }
    while (out.length > 0 && out[out.length - 1].trim().length === 0) out.pop();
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

export function stripLeadingBinDir(core) {
    return String(core || "").replace(/^(?:\.?\.?\/|[A-Za-z]:[\\/])?(?:[^\s/\\]+[/\\])+([^\s/\\]+)/, "$1");
}

export function isTestRunnerCommand(cmd, opts = {}) {
    const core = stripLeadingCmdWrappers(cmd);
    if (!core || /^(?:git|bash|sh|zsh|dash|echo|printf)\b/i.test(core)) return false;
    if (TEST_CMD_RE.test(core) || TEST_CMD_RE.test(stripLeadingBinDir(core))) return true;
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
        if (/^(?:ℹ|#)\s+pass\s+[1-9]|^\s*(?:PASS|OK)\s*$|\b[1-9]\d*\s+(?:passed|passing|pass)\b/.test(line))
            passed = true;
    }
    return passed;
}

/** Extracts clean passing test counts from runner summaries (null when indeterminate). */
export function extractPassingTestCounts(output) {
    if (!output) return null;
    const lines = String(output).split("\n");
    let cargoPassed = 0;
    let cargoMatches = 0;
    let nodePass = 0;
    let nodeTotal = 0;
    let unittestRan = 0;
    let unittestOk = false;
    let goOkPkgs = 0;
    for (const raw of lines) {
        const line = raw.trim();
        if (!line) continue;
        // node --test TAP/spec
        const mNodePass = /^(?:ℹ|#)\s+pass\s+(\d+)$/.exec(line);
        if (mNodePass) {
            nodePass = Number(mNodePass[1]);
            continue;
        }
        const mNodeTests = /^(?:ℹ|#)\s+tests\s+(\d+)$/.exec(line);
        if (mNodeTests) {
            nodeTotal = Number(mNodeTests[1]);
            continue;
        }
        // cargo test (may have multiple test binaries)
        const mCargo = /^test result:\s+ok\.\s+(\d+)\s+passed;\s+0\s+failed/i.exec(line);
        if (mCargo) {
            cargoPassed += Number(mCargo[1]);
            cargoMatches++;
            continue;
        }
        const mVitest = /^Tests:?\s+(\d+)\s+passed(?:\s*\((\d+)\)|,\s*(\d+)\s+total)/i.exec(line);
        if (mVitest) {
            const p = Number(mVitest[1]);
            const t = Number(mVitest[2] || mVitest[3] || p);
            if (p > 0) return { passed: p, total: t };
        }
        // pytest: "12 passed in 0.42s"
        const mPytest = /^=*\s*(\d+)\s+passed\b/i.exec(line);
        if (mPytest) {
            const p = Number(mPytest[1]);
            if (p > 0) return { passed: p, total: p };
        }
        // bun test: "12 pass"
        const mBun = /^(\d+)\s+pass$/i.exec(line);
        if (mBun) {
            const p = Number(mBun[1]);
            if (p > 0) return { passed: p, total: p };
        }
        // python unittest
        const mUni = /^Ran\s+(\d+)\s+tests?\s+in\b/i.exec(line);
        if (mUni) unittestRan = Number(mUni[1]);
        if (line === "OK") unittestOk = true;
        // go test package summary
        if (/^ok\s+\S+\s+[\d.]+s/.test(line)) goOkPkgs++;
    }
    if (nodePass > 0) return { passed: nodePass, total: nodeTotal || nodePass };
    if (cargoMatches > 0 && cargoPassed > 0) return { passed: cargoPassed, total: cargoPassed };
    if (unittestOk && unittestRan > 0) return { passed: unittestRan, total: unittestRan };
    if (goOkPkgs > 0) return { passed: goOkPkgs, total: goOkPkgs, unit: "packages" };
    return null;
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
        droppedBoilerplate = 0,
        inFailure = false;
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        if (PASSING_CASE_RE.test(line)) {
            inFailure = false;
            droppedPasses++;
        } else if (FAILURE_MARKER_RE.test(line)) {
            inFailure = true;
            const compacted = compactRuleBanner(line);
            if (compacted !== line) droppedBoilerplate++;
            failureLines.push(compacted);
        } else if (isFailureBoilerplateLine(line, inFailure)) {
            droppedBoilerplate++;
        } else if (PASSING_SUMMARY_KEEP_RE.test(line) || TEST_NOTICE_RE.test(line)) {
            const compacted = compactRuleBanner(line);
            if (compacted !== line) droppedBoilerplate++;
            failureLines.push(compacted);
        } else if (INTERNAL_FRAME_RE.test(line)) {
            droppedFrames++;
        } else if (inFailure || i >= lines.length - 30) {
            const compacted = compactRuleBanner(line);
            if (compacted !== line) droppedBoilerplate++;
            failureLines.push(compacted);
        } else if (/^\s*(?:npm notice|>\s+\S+@|\.+)$/.test(line) || contextLines.length >= 24) {
            droppedPasses++;
        } else {
            contextLines.push(line);
        }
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
    if (droppedBoilerplate > 0) keptLines = collapseExtraBlanks(keptLines);
    const meta = [];
    if (droppedPasses > 0) meta.push(`${droppedPasses} passing/setup lines collapsed`);
    if (droppedFrames > 0) meta.push(`${droppedFrames} internal stack frames omitted`);
    const emitHeader = droppedPasses > 0 || droppedFrames >= 8;
    const status = exitCode === 0 ? "exit 0" : `test FAIL (exit ${exitCode})`;
    const header = emitHeader && meta.length ? `[plexer exec · ${status} · ${meta.join(", ")}]\n` : "";
    const capped = capHeadTailBytes(header + keptLines.join("\n"), maxBytes, spillHint);
    return {
        text: capped.text,
        truncated: capped.truncated || emitHeader,
        filtered: meta.length > 0 || droppedBoilerplate > 0,
    };
}

export function filterTestOutput(normalized, { exitCode = 0, maxBytes = 6000, spillHint = "" } = {}) {
    const lines = normalized.split("\n");
    if (exitCode === 0 && lines.length <= 24 && Buffer.byteLength(normalized, "utf8") <= Math.min(maxBytes, 1800)) {
        return { text: normalized, truncated: false, filtered: false };
    }
    return exitCode === 0
        ? filterPassingTestOutput(lines, maxBytes, spillHint)
        : filterFailingTestOutput(lines, exitCode, maxBytes, spillHint);
}
