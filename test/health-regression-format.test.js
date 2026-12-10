import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
    classifyDiffRegressions,
    evaluateRatchet,
    extractFindingNumericMetric,
    findingRegressionKey,
} from "../src/health/regression.js";
import { computeHealthScore } from "../src/health/scoring.js";
import { formatHealthText, formatHealthTrend } from "../src/health/format.js";

describe("health regression classifier (src/health/regression.js)", () => {
    it("builds line-number-independent and metric-normalized regression keys", () => {
        const pre = {
            rule: "cognitive_complexity",
            file: "./src\\core\\engine.js",
            line: 12,
            endLine: 50,
            symbol: null,
            message: "High cognitive complexity (110) in `run` (threshold: 22).",
        };
        const shifted = {
            rule: "cognitive_complexity",
            file: "src/core/engine.js",
            line: 32,
            endLine: 70,
            symbol: null,
            message: "High cognitive complexity (110) in `run` (threshold: 22).",
        };
        const worsened = {
            ...shifted,
            message: "High cognitive complexity (125) in `run` (threshold: 22).",
        };
        assert.equal(findingRegressionKey(pre), findingRegressionKey(shifted));
        assert.equal(findingRegressionKey(pre), findingRegressionKey(worsened));

        const paramsA = {
            rule: "param_bloat",
            file: "src/a.js",
            line: 5,
            symbol: null,
            message: "Single-caller helper `foo` takes 12 positional parameters (Anti-Goodhart check).",
        };
        const paramsB = {
            rule: "param_bloat",
            file: "src/a.js",
            line: 25,
            symbol: null,
            message: "Single-caller helper `foo` takes 14 positional parameters (Anti-Goodhart check).",
        };
        assert.equal(findingRegressionKey(paramsA), findingRegressionKey(paramsB));
    });

    it("extracts numeric severity metrics for quantitative rules and returns null for non-quantitative rules", () => {
        assert.equal(
            extractFindingNumericMetric({
                rule: "cognitive_complexity",
                message: "High cognitive complexity (45) in `compute` (threshold: 22).",
            }),
            45,
        );
        assert.equal(
            extractFindingNumericMetric({
                rule: "param_bloat",
                message: "Single-caller helper `pack` takes 9 positional parameters.",
            }),
            9,
        );
        assert.equal(
            extractFindingNumericMetric({
                rule: "file_bloat",
                message: "File exceeds limit (740 lines).",
            }),
            740,
        );
        assert.equal(
            extractFindingNumericMetric({
                rule: "deep_nesting",
                message: "Deep control-flow nesting (depth 8) in `loop`.",
            }),
            8,
        );
        assert.equal(
            extractFindingNumericMetric({
                rule: "empty_catch",
                message: "Empty catch block at L14.",
            }),
            null,
        );
    });

    it("keeps shifted pre-existing findings non-introduced, flags new findings, and flags worsened quantitative findings", () => {
        const preImage = [
            {
                rule: "empty_catch",
                category: "slop_correctness",
                severity: "high",
                file: "src/app.js",
                line: 10,
                endLine: 12,
                symbol: "loadData",
                message: "Empty catch block swallows error.",
            },
            {
                rule: "cognitive_complexity",
                category: "slop_correctness",
                severity: "low",
                file: "src/app.js",
                line: 40,
                endLine: 95,
                symbol: "processOrder",
                message: "High cognitive complexity (30) in `processOrder` (threshold: 22).",
            },
            {
                rule: "param_bloat",
                category: "slop_correctness",
                severity: "low",
                file: "src/app.js",
                line: 100,
                endLine: 110,
                symbol: "formatRow",
                message: "Single-caller helper `formatRow` takes 7 positional parameters.",
            },
            {
                rule: "cognitive_complexity",
                category: "slop_correctness",
                severity: "low",
                file: "src/app.js",
                line: 120,
                endLine: 160,
                symbol: "parseInput",
                message: "High cognitive complexity (30) in `parseInput` (threshold: 22).",
            },
        ];

        const current = [
            // Shifted down by +20 lines — must stay pre-existing
            {
                rule: "empty_catch",
                category: "slop_correctness",
                severity: "high",
                file: "src/app.js",
                line: 30,
                endLine: 32,
                symbol: "loadData",
                message: "Empty catch block swallows error.",
            },
            // Second empty_catch added in same symbol — multiset consumes 1, flags 2nd as introduced
            {
                rule: "empty_catch",
                category: "slop_correctness",
                severity: "high",
                file: "src/app.js",
                line: 36,
                endLine: 38,
                symbol: "loadData",
                message: "Empty catch block swallows error.",
            },
            // Worsened cognitive_complexity (30 -> 45)
            {
                rule: "cognitive_complexity",
                category: "slop_correctness",
                severity: "medium",
                file: "src/app.js",
                line: 60,
                endLine: 130,
                symbol: "processOrder",
                message: "High cognitive complexity (45) in `processOrder` (threshold: 22).",
            },
            // Worsened param_bloat (7 -> 9)
            {
                rule: "param_bloat",
                category: "slop_correctness",
                severity: "medium",
                file: "src/app.js",
                line: 140,
                endLine: 152,
                symbol: "formatRow",
                message: "Single-caller helper `formatRow` takes 9 positional parameters.",
            },
            // Improved cognitive_complexity (30 -> 25) — must remain pre-existing
            {
                rule: "cognitive_complexity",
                category: "slop_correctness",
                severity: "low",
                file: "src/app.js",
                line: 160,
                endLine: 195,
                symbol: "parseInput",
                message: "High cognitive complexity (25) in `parseInput` (threshold: 22).",
            },
            // Brand new finding
            {
                rule: "debug_log",
                category: "slop_correctness",
                severity: "low",
                file: "src/app.js",
                line: 205,
                endLine: 205,
                symbol: "init",
                message: "Leftover console.log statement.",
            },
        ];

        const res = classifyDiffRegressions(current, preImage);
        assert.equal(res.findings.length, 6);
        assert.equal(res.preExistingCount, 2);
        assert.equal(res.introducedCount, 4);

        const [shiftedCatch, addedCatch, worsenedCc, worsenedParams, improvedCc, newDebug] = res.findings;
        assert.equal(shiftedCatch.introduced, false);
        assert.equal(shiftedCatch.worsened, false);

        assert.equal(addedCatch.introduced, true);
        assert.equal(addedCatch.worsened, false);

        assert.equal(worsenedCc.introduced, true);
        assert.equal(worsenedCc.worsened, true);
        assert.equal(worsenedCc.previousMetric, 30);

        assert.equal(worsenedParams.introduced, true);
        assert.equal(worsenedParams.worsened, true);
        assert.equal(worsenedParams.previousMetric, 7);

        assert.equal(improvedCc.introduced, false);
        assert.equal(improvedCc.worsened, false);

        assert.equal(newDebug.introduced, true);
        assert.equal(newDebug.worsened, false);
    });

    it("evaluates ratchet and new-only gates accurately across pass and fail scenarios", () => {
        const baseline = { objectiveScore: 95.0 };

        // Disabled by default
        const inactive = evaluateRatchet(
            { score: { objective: 90.0 }, findings: [{ rule: "empty_catch", severity: "high", introduced: true }] },
            baseline,
        );
        assert.equal(inactive.active, false);
        assert.equal(inactive.passed, true);
        assert.equal(inactive.introducedCount, 1);
        assert.equal(inactive.scoreDelta, -5);

        // Ratchet PASS: 0 active introduced (waived introduced ignored), score within -0.1 tolerance
        const passTol = evaluateRatchet(
            {
                score: { objective: 94.9 },
                findings: [
                    { rule: "empty_catch", severity: "high", introduced: false },
                    { rule: "debug_log", severity: "low", introduced: true, waived: true },
                ],
            },
            baseline,
            { ratchet: true },
        );
        assert.equal(passTol.active, true);
        assert.equal(passTol.passed, true);
        assert.equal(passTol.introducedCount, 0);
        assert.equal(passTol.scoreDelta, -0.1);
        assert.deepEqual(passTol.reasons, []);

        // Ratchet FAIL on introduced finding
        const failNew = evaluateRatchet(
            {
                score: { objective: 95.0 },
                findings: [{ rule: "empty_catch", severity: "high", introduced: true }],
            },
            baseline,
            { ratchet: true },
        );
        assert.equal(failNew.active, true);
        assert.equal(failNew.passed, false);
        assert.equal(failNew.introducedCount, 1);
        assert.ok(failNew.reasons.some((r) => /1 newly introduced/i.test(r)));

        // Ratchet FAIL on score drop below baseline (> 0.1) even with 0 introduced findings
        const failDrop = evaluateRatchet(
            {
                score: { objective: 94.2 },
                findings: [{ rule: "empty_catch", severity: "high", introduced: false }],
            },
            baseline,
            { ratchet: true },
        );
        assert.equal(failDrop.active, true);
        assert.equal(failDrop.passed, false);
        assert.equal(failDrop.scoreDelta, -0.8);
        assert.ok(failDrop.reasons.some((r) => /score dropped/i.test(r)));

        // --new-only without --ratchet ignores pre-existing critical, fails only if introduced breaches failOn
        const newOnlyPass = evaluateRatchet(
            {
                score: { objective: 94.0 },
                findings: [
                    { rule: "hardcoded_secret", severity: "critical", introduced: false },
                    { rule: "debug_log", severity: "low", introduced: true },
                ],
                failCheck: { failed: true, threshold: "high", breaches: 1 },
            },
            baseline,
            { newOnly: true },
        );
        assert.equal(newOnlyPass.active, true);
        assert.equal(newOnlyPass.passed, true);

        const newOnlyFail = evaluateRatchet(
            {
                score: { objective: 94.0 },
                findings: [
                    { rule: "empty_catch", severity: "high", introduced: true },
                ],
                failCheck: { failed: true, threshold: "high", breaches: 1 },
            },
            baseline,
            { newOnly: true },
        );
        assert.equal(newOnlyFail.active, true);
        assert.equal(newOnlyFail.passed, false);
        assert.ok(newOnlyFail.reasons.some((r) => /--fail-on high/i.test(r)));
    });
});

describe("health text & trend formatters (src/health/format.js)", () => {
    it("renders check triage header, collapses pre-existing findings by default, honors --include-preexisting, and renders badges & ratchet footer", () => {
        const findings = [
            {
                rule: "debug_log",
                category: "slop_correctness",
                severity: "medium",
                file: "src/app.js",
                line: 14,
                endLine: 14,
                symbol: "boot",
                message: "Remove leftover console.log.",
                introduced: true,
                worsened: false,
                riskScore: 18.4,
                meta: { fanIn: 12, churn: 5 },
            },
            {
                rule: "custom_luau_rule",
                category: "slop_correctness",
                severity: "high",
                file: "src/server.luau",
                line: 20,
                endLine: 20,
                symbol: "tick",
                message: "Replace deprecated helper.",
                introduced: true,
                worsened: true,
                previousMetric: 30,
                autofixable: true,
            },
            {
                rule: "empty_catch",
                category: "slop_correctness",
                severity: "high",
                file: "src/legacy.js",
                line: 88,
                endLine: 90,
                symbol: "oldSync",
                message: "Empty catch block swallows error.",
                introduced: false,
                worsened: false,
            },
        ];
        const score = computeHealthScore(findings, { prodFileCount: 5 });
        const checkResult = {
            mode: "check",
            scope: "diff",
            basis: "HEAD",
            changedFilesCount: 2,
            durationMs: 42,
            score,
            findings,
            introducedCount: 2,
            preExistingCount: 1,
            ratchet: { active: true, passed: false, reasons: ["2 newly introduced finding(s)"] },
        };

        // Default check output collapses pre-existing findings
        const defaultOut = formatHealthText(checkResult);
        assert.match(defaultOut, /^plexer health check \(HEAD, 2 file\(s\)\) — Objective \d+(?:\.\d+)?\/100 \([A-F]\)/);
        assert.match(
            defaultOut,
            /Triage: 2 introduced · 2 autofixable \(run `plexer health fix --apply`\) · 1 pre-existing/,
        );
        assert.match(defaultOut, /Top 2 of 2 introduced findings:/);
        assert.match(defaultOut, /debug_log src\/app\.js:L14 \(boot\) — Remove leftover console\.log\. \[autofix\] \(callers=12 churn=5\)/);
        assert.match(defaultOut, /custom_luau_rule src\/server\.luau:L20 \(tick\) — Replace deprecated helper\. \[worsened from 30\] \[autofix\]/);
        assert.equal(defaultOut.includes("src/legacy.js:L88-L90"), false, "pre-existing finding must be collapsed by default");
        assert.match(defaultOut, /… 1 pre-existing finding\(s\) collapsed \(pass --include-preexisting to show\)/);
        assert.match(defaultOut, /Ratchet: FAIL — 2 newly introduced finding\(s\)/);

        // --include-preexisting expands pre-existing findings after introduced findings
        const expandedOut = formatHealthText(checkResult, { includePreexisting: true });
        assert.match(expandedOut, /Top 3 of 3 active findings:/);
        assert.ok(expandedOut.includes("src/legacy.js:L88-L90"), "pre-existing finding must appear with includePreexisting");
        assert.ok(
            expandedOut.indexOf("src/app.js:L14") < expandedOut.indexOf("src/legacy.js:L88-L90"),
            "introduced findings must appear before pre-existing findings",
        );
        assert.equal(expandedOut.includes("pre-existing finding(s) collapsed"), false);

        // Ratchet PASS footer when passing
        const passOut = formatHealthText({
            ...checkResult,
            findings: [findings[2]],
            introducedCount: 0,
            preExistingCount: 1,
            ratchet: { active: true, passed: true, reasons: [] },
        });
        assert.match(passOut, /No introduced findings\./);
        assert.match(passOut, /… 1 pre-existing finding\(s\) collapsed/);
        assert.match(passOut, /Ratchet: PASS/);
    });

    it("preserves backwards-compatible output format on mode: scan", () => {
        const findings = [
            {
                rule: "empty_catch",
                category: "slop_correctness",
                severity: "high",
                file: "src/a.js",
                line: 5,
                endLine: 5,
                symbol: "run",
                message: "Empty catch block.",
            },
            {
                rule: "unused_import",
                category: "dead_code",
                severity: "low",
                file: "src/a.js",
                line: 1,
                endLine: 1,
                symbol: "foo",
                message: "Unused import `foo`.",
            },
        ];
        const score = computeHealthScore(findings, { prodFileCount: 4 });
        const out = formatHealthText({
            mode: "scan",
            scope: "repo",
            durationMs: 18,
            score,
            findings,
        });
        assert.match(out, /^plexer health \(repo\) — Objective \d+(?:\.\d+)?\/100 \([A-F]\) · 2 active · 0 waived · 18ms/);
        assert.match(out, /Architecture & Coupling\s+\[[█░]{16}\]/);
        assert.equal(out.includes("Triage:"), false, "scan mode must not emit diff triage header");
        assert.equal(out.includes("collapsed"), false, "scan mode must not collapse findings");
        assert.match(out, /Top 2 of 2 active findings:/);
        assert.match(out, /\[HIGH\s+\] empty_catch src\/a\.js:L5 \(run\) — Empty catch block\./);
        assert.match(out, /\[LOW\s+\] unused_import src\/a\.js:L1 \(foo\) — Unused import `foo`\. \[autofix\]/);
    });

    it("formats health trend across 0, 1, and 3 runs", () => {
        // 0 runs: empty-state hint
        const emptyOut = formatHealthTrend({ scope: "repo", runs: [], direction: "initial" });
        assert.match(emptyOut, /no saved health runs/i);
        assert.match(emptyOut, /plexer health/);

        // 1 run: initial baseline
        const oneRun = {
            id: 1,
            createdAt: Date.UTC(2026, 11, 1),
            gitSha: "abc123456789",
            scope: "repo",
            objectiveScore: 92.4,
            findingsCount: 13,
            waivedCount: 1,
        };
        const singleOut = formatHealthTrend({
            scope: "repo",
            runs: [oneRun],
            latest: oneRun,
            previous: null,
            scoreDelta: null,
            findingsDelta: null,
            direction: "initial",
        });
        assert.match(singleOut, /plexer health trend \(repo\) — initial · 1 run\(s\)/);
        assert.match(singleOut, /92\.4 \(initial\)/);
        assert.match(singleOut, /12 active \(baseline\)/);
        assert.match(singleOut, /#1\s+2026-12-01\s+abc1234\s+\[[█░]{16}\]\s+92\.4/);

        // 3 runs: improving trajectory
        const runs = [
            oneRun,
            {
                id: 2,
                createdAt: Date.UTC(2026, 11, 3),
                gitSha: "def567890123",
                scope: "repo",
                objectiveScore: 94.8,
                findingsCount: 9,
                waivedCount: 1,
            },
            {
                id: 3,
                createdAt: Date.UTC(2026, 11, 6),
                gitSha: "9876543210ab",
                scope: "repo",
                objectiveScore: 96.1,
                findingsCount: 5,
                waivedCount: 0,
            },
        ];
        const multiOut = formatHealthTrend({
            scope: "repo",
            runs,
            latest: runs[2],
            previous: runs[1],
            scoreDelta: 1.3,
            findingsDelta: -3,
            direction: "improving",
        });
        assert.match(multiOut, /plexer health trend \(repo\) — improving · 3 run\(s\)/);
        assert.match(multiOut, /92\.4 -> 94\.8 -> 96\.1 \(\+1\.3\)/);
        assert.match(multiOut, /5 active \(-3 vs previous\)/);
        assert.match(multiOut, /#1\s+2026-12-01\s+abc1234/);
        assert.match(multiOut, /#2\s+2026-12-03\s+def5678/);
        assert.match(multiOut, /#3\s+2026-12-06\s+9876543/);

        // Regressing & stable directions
        const regOut = formatHealthTrend({
            scope: "src",
            runs: [runs[1], runs[0]],
        });
        assert.match(regOut, /plexer health trend \(src\) — regressing · 2 run\(s\)/);
        assert.match(regOut, /94\.8 -> 92\.4 \(-2\.4\)/);
        assert.match(regOut, /12 active \(\+4 vs previous\)/);
    });
});
