import '../helpers/surface-helpers.js';
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";
import { DEFAULT_THRESHOLDS, runHealthEval } from "../../bench/health-eval.js";
import { runRefactorEval } from "../../bench/refactor-eval.js";
import { computeScaleThresholds } from "../../bench/scale-stress.js";

const REPO_ROOT = resolve(import.meta.dirname, "..", "..");

describe("Wave 2A: $0 Offline Benchmark Suites (health, refactor, ladder, scale)", () => {
    it("bench/health-eval.js enforces 5-dimension precision/recall, clean control, diff latency, and autofix safety", async () => {
        // Under 84-suite parallel `node --test` CPU contention, allow headroom on the subprocess git-diff latency check;
        // standalone `npm run bench:health` strictly enforces <= 150ms.
        const res = await runHealthEval({
            gate: true,
            json: true,
            thresholds: { ...DEFAULT_THRESHOLDS, maxDiffCheckMs: 500 },
        });
        assert.equal(res.gate.passed, true, `health-eval gate failed: ${res.gate.failures.join("; ")}`);
        assert.ok(res.sloppy.precision >= 0.9);
        assert.ok(res.sloppy.recall >= 0.9);
        assert.ok(res.sloppy.objectiveScore < 55);
        assert.equal(Object.keys(res.sloppy.byDimension).length, 5);
        assert.ok(res.cleanControl.objectiveScore >= 92);
        assert.ok(res.cleanControl.fpCount <= 1);
        assert.ok(res.cleanControl.fpr <= 0.05);
        assert.ok(res.diffCheck.latencyMs <= 500);
        assert.equal(res.diffCheck.detectedNewSlop, true);
        assert.ok(res.autofix.scoreAfter > res.autofix.scoreBefore);
        assert.equal(res.autofix.syntaxRegressions, 0);
    });

    it("bench/refactor-eval.js verifies rename disambiguation, move + zero broken links, patch rollback, and batch", async () => {
        const res = await runRefactorEval({ gate: true, json: true });
        assert.equal(res.gate.passed, true, `refactor-eval gate failed: ${res.gate.failures.join("; ")}`);
        assert.equal(res.exactness, 1);
        assert.equal(res.primitives.rename.disambiguationSafe, true);
        assert.equal(res.primitives.move.brokenLinksAfterMove, 0);
        assert.equal(res.primitives.patch.syntaxRollbackIntact, true);
        assert.equal(res.syntaxRegressions, 0);
        assert.ok(res.savings.toolCallReductionPct >= 50);
        assert.ok(res.savings.tokenSavingsPct >= 40);
    });

    it("bench/scale-stress.js preserves strict query/incremental gates with honest Node 26 + SQLite v4 calibration", () => {
        const t = computeScaleThresholds(25000);
        assert.equal(t.dirtyCone1FileMs, 50);
        assert.equal(t.askSourceP50Ms, 8);
        assert.equal(t.callersD2P50Ms, 25);
        assert.equal(t.turn0HookMs, 90);
        assert.equal(t.daemonRpcMs, 12);
        assert.equal(t.coldBuildMs, 2200);
        assert.equal(t.peakRssMb, 350);
    });

    it("all offline benchmark CLIs support --help cleanly and contain zero hardcoded personal paths", () => {
        const scripts = [
            "bench/health-eval.js",
            "bench/refactor-eval.js",
            "bench/latency-ladder.js",
            "bench/scale-stress.js",
        ];
        for (const rel of scripts) {
            const abs = join(REPO_ROOT, rel);
            const out = execFileSync(process.execPath, [abs, "--help"], { encoding: "utf8" });
            assert.match(out, /Usage:/i, `${rel} --help must print Usage`);

            const src = readFileSync(abs, "utf8");
            assert.equal(/(?:\/home\/|\/Users\/|[A-Za-z]:(?:\\{1,2}|\/)Users(?:\\{1,2}|\/))/i.test(src), false, `${rel} must not contain personal paths`);
        }
    });
});
