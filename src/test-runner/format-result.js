/**
 * Runner flag mapping and output formatting for `plexer test`.
 */
import { formatLocalizedFailure } from "../blast/localize.js";
import { formatSpillHint, normalizeTerminalOutput } from "../exec/filters/ansi.js";
import { extractPassingTestCounts, hasPassingTestSummary } from "../exec/filters/tests.js";
import { stripAnsi } from "../util/ansi.js";
import { truncateUtf8Bytes } from "../util/truncate.js";

const FILTER_FLAGS = {
    "node-test": "--test-name-pattern",
    vitest: "-t",
    jest: "-t",
    bun: "-t",
    "go-test": "-run",
    pytest: "-k",
    unittest: "-k",
};

const BAIL_FLAGS = {
    pytest: "-x",
    unittest: "-x",
    "go-test": "-failfast",
    vitest: "--bail",
    jest: "--bail",
    bun: "--bail",
};

export function mapFilterFlagForRunner(runnerKind, pattern, rawFlag) {
    if (!pattern) return [];
    if (runnerKind === "cargo-test") return [pattern];
    return [FILTER_FLAGS[runnerKind] || rawFlag || "-k", pattern];
}

export function resolveRunnerExtraArgs(
    runner,
    { runnerArgs = [], filter, grep, goRun, testNamePattern, verbose, bail } = {},
) {
    const out = [];
    const kind = runner?.kind || "unknown";
    const filterPairs = [
        [filter, "-k"],
        [grep, "--grep"],
        [goRun, "-run"],
        [testNamePattern, "--test-name-pattern"],
    ];
    for (const [pat, rawFlag] of filterPairs) {
        if (pat) out.push(...mapFilterFlagForRunner(kind, String(pat), rawFlag));
    }
    if (verbose) {
        if (kind === "vitest" || kind === "jest") out.push("--verbose");
        else if (kind === "cargo-test") out.push("--", "--nocapture");
        else if (kind !== "node-test") out.push("-v");
    }
    if (bail && BAIL_FLAGS[kind]) out.push(BAIL_FLAGS[kind]);
    if (Array.isArray(runnerArgs)) {
        for (const a of runnerArgs) if (a !== undefined && a !== null && String(a) !== "") out.push(String(a));
    }
    return out;
}

export function distantTestsLine(tests) {
    if (!tests?.length) return [];
    const shown = tests.slice(0, 3).join(", ") + (tests.length > 3 ? ", …" : "");
    return [
        `not run: ${tests.length} test file${tests.length === 1 ? "" : "s"} further away (${shown}). \`plexer test --all\` runs everything.`,
    ];
}

export function formatDurationCompact(durationMs) {
    const ms = Math.max(0, Number(durationMs) || 0);
    return ms >= 100 ? `${(ms / 1000).toFixed(1)}s` : `${Math.round(ms)}ms`;
}

function describeTestScope(res) {
    if (res.all) return "all tests";
    if (res.coupledTests?.length)
        return `${res.coupledTests.length} coupled test${res.coupledTests.length === 1 ? "" : "s"}`;
    return res.runnerArgs?.length ? "filtered tests" : "0 coupled tests";
}

function trimOutputTailLines(text, maxBytes) {
    if (!text || maxBytes <= 0) return "";
    if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
    const lines = text.split("\n");
    const kept = [];
    let used = 0;
    const suffix = "\n...";
    const suffixBytes = Buffer.byteLength(suffix, "utf8");
    for (const ln of lines) {
        const add = Buffer.byteLength(ln, "utf8") + (kept.length > 0 ? 1 : 0);
        if (used + add + suffixBytes > maxBytes) break;
        kept.push(ln);
        used += add;
    }
    if (kept.length > 0) return `${kept.join("\n")}${suffix}`;
    return truncateUtf8Bytes(text, maxBytes, "...");
}

function fitFailureNeverWorse(res, status, dur, spillHint, rawBytes) {
    const candidates = [
        [`[plexer test] ${status} (${dur})`, res.rootCause, res.output, spillHint],
        [`[plexer test] ${status} (${dur})`, res.rootCause, res.output],
    ];
    for (const parts of candidates) {
        const text = parts.filter(Boolean).join("\n");
        if (Buffer.byteLength(text, "utf8") <= rawBytes) return text;
    }
    const norm = normalizeTerminalOutput(res.rawOutput);
    const fallback = Buffer.byteLength(norm, "utf8") <= rawBytes ? norm : res.rawOutput;
    const hasLocalized = Boolean(res.localized?.frames?.length);
    if ((!res.rootCause && !hasLocalized) || rawBytes < 180) return fallback;

    const statusHeader = `[plexer test] ${status}`;
    const statusHeaderBytes = Buffer.byteLength(statusHeader, "utf8");
    const outputText = res.output || fallback || "";
    const outputBytes = Buffer.byteLength(outputText, "utf8");
    const spillBytes = spillHint ? Buffer.byteLength(spillHint, "utf8") + 1 : 0;

    let rootCause = res.rootCause || "";
    let head = rootCause ? `${statusHeader}\n${rootCause}` : statusHeader;
    let headBytes = Buffer.byteLength(head, "utf8");

    const needsRefit =
        hasLocalized &&
        (!rootCause ||
            headBytes > rawBytes ||
            (rawBytes >= 220 && rawBytes - headBytes - 1 < Math.min(120, outputBytes)));
    if (needsRefit) {
        const maxAllowedRc = rawBytes - statusHeaderBytes - 1;
        const reservedOut = rawBytes >= 260 ? Math.min(240, outputBytes) : Math.min(60, outputBytes);
        const reservedSpill = spillHint && rawBytes >= 600 ? spillBytes : 0;
        const targetRcBytes = Math.min(
            maxAllowedRc,
            Math.max(140, rawBytes - statusHeaderBytes - reservedOut - reservedSpill - 8),
        );
        if (targetRcBytes >= 80) {
            const refit =
                formatLocalizedFailure(res.localized, { maxBytes: targetRcBytes }) ||
                (maxAllowedRc > targetRcBytes ? formatLocalizedFailure(res.localized, { maxBytes: maxAllowedRc }) : "");
            if (refit) {
                rootCause = refit;
                head = `${statusHeader}\n${rootCause}`;
                headBytes = Buffer.byteLength(head, "utf8");
            }
        }
    }

    if (!rootCause || headBytes > rawBytes) return fallback;
    const rem = rawBytes - headBytes - 1;
    if (spillHint && rem >= spillBytes + 48) {
        const trimmedOut = trimOutputTailLines(outputText, rem - spillBytes);
        const withSpill = `${head}\n${trimmedOut}\n${spillHint}`;
        if (Buffer.byteLength(withSpill, "utf8") <= rawBytes) return withSpill;
    }
    if (rem >= 32) {
        const trimmedOut = trimOutputTailLines(outputText, rem);
        const combined = `${head}\n${trimmedOut}`;
        if (Buffer.byteLength(combined, "utf8") <= rawBytes) return combined;
    }
    return head;
}

export function formatImpactTestResult(res) {
    if (!res) return "[plexer test] no result";
    const budget = Math.max(300, Number(res.maxBytes) || 6000);

    if (res.skipped) {
        const lines = [
            `[plexer test] SKIPPED (${res.reason || "skipped"} · exit ${res.exitCode ?? 0})`,
            ...(res.changedFiles?.length ? [`changed: ${res.changedFiles.join(", ")}`] : []),
            ...(res.hint ? [res.hint] : []),
            ...distantTestsLine(res.distantTests),
        ];
        return truncateUtf8Bytes(lines.join("\n"), budget, "...");
    }

    if (res.dryRun) {
        const tests = res.coupledTests ?? [];
        const unlisted = tests.filter((file) => !res.command.includes(file));
        const lines = [
            `[plexer test] DRY RUN · ${res.runner?.name || "runner"} · ${res.all ? "all tests" : `${tests.length} test file${tests.length === 1 ? "" : "s"}`}`,
            `cmd: ${res.command}`,
            ...(unlisted.length ? [`tests: ${tests.join(", ")}`] : []),
            ...distantTestsLine(res.distantTests),
        ];
        return truncateUtf8Bytes(lines.join("\n"), budget, "...");
    }

    const plainRaw = stripAnsi(res.rawOutput ?? res.output ?? "");
    const dur = formatDurationCompact(res.durationMs);
    const runnerName = res.runner?.name || "runner";
    const scope = describeTestScope(res);

    if (res.ok && hasPassingTestSummary(plainRaw)) {
        const counts = extractPassingTestCounts(plainRaw);
        const passedDesc = counts
            ? `${counts.passed}/${counts.total} ${counts.unit || "tests"} passed`
            : `${scope} passed`;
        const rendered = [
            `[plexer test] PASS: OK ${passedDesc} (${dur}) · ${runnerName} · 0 breaks`,
            ...distantTestsLine(res.distantTests),
        ].join("\n");
        return Buffer.byteLength(rendered, "utf8") <= budget ? rendered : truncateUtf8Bytes(rendered, budget, "...");
    }

    const status = res.ok ? "exit 0" : res.timedOut ? "TIMEOUT" : `FAIL (exit ${res.exitCode})`;
    const rawBytes = typeof res.rawOutput === "string" ? Buffer.byteLength(res.rawOutput, "utf8") : 0;
    const spillHint = !res.ok && res.spillPath && rawBytes > 0 ? formatSpillHint(rawBytes, res.spillPath) : "";
    const parts = [
        `[plexer test] ${status} (${dur}) · ${runnerName} · ${scope}`,
        `cmd: ${res.command}`,
        ...distantTestsLine(res.distantTests),
    ];
    if (!res.ok && res.rootCause) parts.push("", res.rootCause);
    if (res.output) parts.push("", res.output);
    if (spillHint) parts.push("", spillHint);

    let rendered = parts.join("\n");
    if (!res.ok && rawBytes > 0 && Buffer.byteLength(rendered, "utf8") > rawBytes) {
        rendered = fitFailureNeverWorse(res, status, dur, spillHint, rawBytes);
    }
    const maxCap = !res.ok && rawBytes > 0 ? Math.min(budget, rawBytes) : budget;
    return Buffer.byteLength(rendered, "utf8") <= maxCap ? rendered : truncateUtf8Bytes(rendered, maxCap, "...");
}
