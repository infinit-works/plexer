import '../helpers/surface-helpers.js';
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";

const REPO_ROOT = resolve(import.meta.dirname, "..", "..");
const EVAL_SCRIPT = join(REPO_ROOT, "bench", "peak-eval.js");

function listPeakTempDirs() {
    return readdirSync(tmpdir()).filter((name) => name.startsWith("plexer-peak-eval-"));
}

function cleanChildEnv() {
    const env = { ...process.env, PLEXER_NO_DAEMON: "1" };
    for (const key of Object.keys(env)) {
        if (key === "NODE_TEST_CONTEXT" || key.startsWith("NODE_TEST_")) delete env[key];
    }
    // Under an isolated empty HOME, link only the host toolchain dir (.rokit) into a scratch HOME
    // so rokit's luau-lsp shim resolves its manifest while keeping plexer config/state isolated (TR-003).
    let scratchHome = null;
    try {
        const curHome = env.HOME || "";
        const hostHome = userInfo().homedir;
        if (hostHome && curHome !== hostHome && !existsSync(join(curHome, ".rokit")) && existsSync(join(hostHome, ".rokit"))) {
            scratchHome = mkdtempSync(join(tmpdir(), "plexer-rokit-home-"));
            symlinkSync(join(hostHome, ".rokit"), join(scratchHome, ".rokit"), process.platform === "win32" ? "junction" : "dir");
            env.HOME = scratchHome;
            env.ROKIT_ROOT = join(hostHome, ".rokit");
        }
    } catch { /* best-effort */ }
    return { env, cleanup: () => { if (scratchHome) rmSync(scratchHome, { recursive: true, force: true }); } };
}

describe("Peak-Ceiling Deterministic $0 Benchmark Gate (`bench/peak-eval.js`)", () => {
    it("supports --help and exits 0", () => {
        const child = cleanChildEnv();
        const res = (() => {
            try {
                return spawnSync(process.execPath, [EVAL_SCRIPT, "--help"], {
                    cwd: REPO_ROOT,
                    env: child.env,
                    encoding: "utf8",
                    timeout: 10_000,
                });
            } finally {
                child.cleanup();
            }
        })();
        assert.equal(res.status, 0, res.stderr);
        assert.match(res.stdout, /Usage: node bench\/peak-eval\.js/);
        assert.match(res.stdout, /--gate/);
        assert.match(res.stdout, /--json/);
    });

    it("passes all 8 Peak Pillars under --json --gate and leaves 0 stray temp dirs", () => {
        const beforeDirs = new Set(listPeakTempDirs());
        const child = cleanChildEnv();
        const res = (() => {
            try {
                return spawnSync(process.execPath, [EVAL_SCRIPT, "--json", "--gate"], {
                    cwd: REPO_ROOT,
                    env: child.env,
                    encoding: "utf8",
                    timeout: 30_000,
                    maxBuffer: 8 * 1024 * 1024,
                });
            } finally {
                child.cleanup();
            }
        })();

        assert.equal(res.status, 0, `peak-eval exited ${res.status}:\nstderr=${res.stderr}\nstdout=${res.stdout}`);

        const report = JSON.parse(res.stdout);
        assert.equal(report.ok, true, `expected overall ok=true, got: ${JSON.stringify(report.pillars.filter((p) => !p.ok), null, 2)}`);
        assert.equal(report.total, 8);
        assert.equal(report.passed, 8);
        assert.ok(report.totalMs < 15_000, `expected totalMs < 15000ms, got ${report.totalMs}ms`);
        assert.equal(report.pillars.length, 8);

        for (let i = 0; i < 8; i++) {
            const p = report.pillars[i];
            assert.equal(p.id, i + 1, `pillar ${i + 1} id mismatch`);
            assert.equal(p.ok, true, `pillar ${p.id} (${p.name}) failed: ${p.summary}`);
        }

        // Spot-check critical invariants per pillar
        const [p1, p2, p3, p4, p5, p6, p7, p8] = report.pillars;
        assert.equal(p1.exactnessPct, 100);
        assert.equal(p1.syntaxErrors, 0);
        assert.ok(p1.callReductionPct >= 85);
        assert.ok(p1.byteReductionPct >= 80);

        assert.equal(p2.impactedRecall, 2);
        assert.equal(p2.unrelatedRun, 0);
        assert.ok(p2.wallReductionPct >= 60);
        assert.ok(p2.outputReductionPct >= 85);

        assert.equal(p3.reachedHops, 6);
        assert.equal(p3.reachedHop6, true);
        assert.equal(p3.dagOk, true);
        assert.ok(p3.tracePackMs < 500);
        assert.ok(p3.byteReductionPct >= 75);

        assert.equal(p4.brokenLinks, 0);
        assert.equal(p4.runtimeTestsOk, true);
        assert.ok(p4.callReductionPct >= 85);

        assert.equal(p5.reposFoundInAsk, 3);
        assert.equal(p5.reposFoundInRead, 3);
        assert.ok(p5.federatedQueryMs < 250);
        assert.ok(p5.byteReductionPct >= 70);

        assert.equal(p6.silentDrops, 0);
        assert.equal(p6.deltaEmitCount, 9);
        assert.ok(p6.cumulativeReductionPct >= 85);

        assert.equal(p7.deadPruned, 20);
        assert.equal(p7.falsePositivePruned, 0);
        assert.equal(p7.testsPassed, true);
        assert.ok(p7.scoreAfter > p7.scoreBefore);
        assert.ok(p7.findingsAfter < p7.findingsBefore);

        assert.equal(p8.unavailableOk, true);
        if (p8.lspAvailable) {
            assert.equal(p8.detectedConsumers, 6);
            assert.equal(p8.falseClean, false);
            assert.ok(p8.elapsedMs < 3000);
        }

        // Verify 0 stray temp directories were left behind
        const leakedDirs = listPeakTempDirs().filter((name) => !beforeDirs.has(name));
        assert.deepEqual(leakedDirs, [], `stray temp dirs leaked: ${leakedDirs.join(", ")}`);
    });
});
