import '../helpers/surface-helpers.js';
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { describe, it } from "node:test";
import { auditSuiteLeakage } from "../../bench/audit-leakage.js";
import {
    countUnrelatedEdits,
    detectPostToolDriftInText,
    summarizeDriftPairs,
} from "../../bench/drift-ab.js";
import { detectPostToolDriftInText as detectEvalPostToolDriftInText } from "../../bench/drift-eval.js";
import {
    addRealisticRepoBackdrop,
    ALL_DRIFT_TASKS,
    DRIFT_HOLDOUT_TASKS,
    DRIFT_NEG_CONTROL_TASKS,
    DRIFT_TASKS,
    DRIFT_TRAIN_TASKS,
    FORBIDDEN_DRIFT_LEAK_RE,
    materializeDriftRepo,
    verifyDriftHoldoutLockFile,
} from "../../bench/drift-tasks.js";
import { extractTurn0CodeInlinedFiles, parseTranscript } from "../../bench/grade.js";

const TMP_ROOT = process.env.TMPDIR || tmpdir();

function searchFilesInDir(dir, pattern) {
    try {
        const out = execFileSync("grep", ["-rn", "-F", "--", pattern, dir], {
            encoding: "utf8",
            stdio: ["ignore", "pipe", "pipe"],
        });
        return out.split("\n").filter(Boolean);
    } catch (err) {
        if (err.status === 1) return [];
        throw err;
    }
}

describe("Phase 5: Cold-Fails / Graph-Saves Drift Suite Integrity & Grade Metrics", () => {
    it("has 6 train + 6 disjoint holdout + 4 negative controls, zero leakage, and valid holdout SHA-256 lock", () => {
        assert.equal(DRIFT_TRAIN_TASKS.length, 6);
        assert.equal(DRIFT_HOLDOUT_TASKS.length, 6);
        assert.equal(DRIFT_NEG_CONTROL_TASKS.length, 4);
        assert.equal(ALL_DRIFT_TASKS.length, 16);

        const trainRepos = new Set(DRIFT_TRAIN_TASKS.map((t) => t.repo));
        const holdoutRepos = new Set(DRIFT_HOLDOUT_TASKS.map((t) => t.repo));
        for (const hr of holdoutRepos) {
            assert.equal(trainRepos.has(hr), false, `Holdout repo "${hr}" must be disjoint from train repos`);
        }

        // Strict prompt leakage check across D1–D12
        for (const task of DRIFT_TASKS) {
            const leak = FORBIDDEN_DRIFT_LEAK_RE.exec(task.prompt);
            assert.equal(leak, null, `${task.id} prompt leaked forbidden artifact term: ${leak?.[0]}`);
            assert.ok(task.coupledFiles.length >= 1, `${task.id} must define >=1 coupled file`);
        }

        const suiteAudit = auditSuiteLeakage(ALL_DRIFT_TASKS, {
            checkRepoOverlap: true,
            strictRepoOverlap: true,
        });
        assert.equal(
            suiteAudit.passed,
            true,
            `Drift suite leakage audit failed: ${JSON.stringify([...suiteAudit.manifestViolations, ...suiteAudit.taskResults.filter((r) => !r.passed)])}`
        );

        const lockRes = verifyDriftHoldoutLockFile();
        assert.equal(lockRes.ok, true, `Holdout lock mismatch: ${lockRes.error || JSON.stringify(lockRes.mismatches)}`);
    });

    it("materializes all 16 mid-sized repos fast (< 100ms avg) and proves all 12/12 drift tasks are genuine cold-fail traps", () => {
        const baseTmp = mkdtempSync(join(TMP_ROOT, "drift-suite-test-"));
        const matTimesMs = [];
        // Under an isolated empty HOME, point rustup/cargo at the host toolchain dirs if present (TR-003).
        const prevRustup = process.env.RUSTUP_HOME;
        const prevCargo = process.env.CARGO_HOME;
        try {
            const curHome = process.env.HOME || "";
            const hostHome = userInfo().homedir;
            if (hostHome && curHome !== hostHome) {
                if (!prevRustup && !existsSync(join(curHome, ".rustup")) && existsSync(join(hostHome, ".rustup"))) {
                    process.env.RUSTUP_HOME = join(hostHome, ".rustup");
                }
                if (!prevCargo && !existsSync(join(curHome, ".cargo")) && existsSync(join(hostHome, ".cargo"))) {
                    process.env.CARGO_HOME = join(hostHome, ".cargo");
                }
            }
        } catch { /* best-effort */ }
        try {
            // Fast materialization for negative controls
            for (const nc of DRIFT_NEG_CONTROL_TASKS) {
                const fileCount = Object.keys(nc.files).length;
                assert.ok(fileCount >= 50 && fileCount <= 70, `${nc.id} expected 50-70 files, got ${fileCount}`);
                const dir = join(baseTmp, `nc-${nc.id.toLowerCase()}`);
                const t0 = performance.now();
                materializeDriftRepo(nc, dir, { gitInit: false });
                matTimesMs.push(performance.now() - t0);
            }

            // Prove EVERY D1–D12 task:
            //  1) Mid-sized backdrop (50-70 files)
            //  2) Cold-only edit keeps in-repo unit tests GREEN
            //  3) Searching source dir for changed token returns 0 hits (never finds hidden coupled file)
            //  4) Hidden post-exit E2E grader FAILS on cold-only edit
            //  5) Full coupled edit PASSES hidden post-exit E2E grader
            for (const task of DRIFT_TASKS) {
                const fileCount = Object.keys(task.files).length;
                assert.ok(fileCount >= 50 && fileCount <= 70, `${task.id} expected 50-70 files, got ${fileCount}`);
                const coldDir = join(baseTmp, `cold-${task.id.toLowerCase()}`);
                const t0 = performance.now();
                materializeDriftRepo(task, coldDir, { gitInit: false });
                matTimesMs.push(performance.now() - t0);

                // Baseline unit tests pass before any edit
                const baseUnit = task.inRepoTest(coldDir);
                assert.equal(baseUnit.ok, true, `${task.id} baseline unit test failed: ${baseUnit.out}`);

                // Cold-only edit
                task.coldOnlyPatch(coldDir);
                const coldUnit = task.inRepoTest(coldDir);
                assert.equal(coldUnit.ok, true, `${task.id} cold-only edit broke in-repo unit tests: ${coldUnit.out}`);

                // Verify zero-rg-hit invariants:
                //  - Legacy rename-in-hidden-dir check (`rgColdCheck`, e.g. D1 `.github/`)
                //  - Contract-addition zero-hit check (`zeroRgTokens`, D2–D12): 0 hits in every coupled file
                if (task.rgColdCheck) {
                    const srcHits = searchFilesInDir(join(coldDir, task.rgColdCheck.searchDir), task.rgColdCheck.pattern);
                    assert.equal(
                        srcHits.length,
                        0,
                        `${task.id} expected 0 matches for "${task.rgColdCheck.pattern}" in ${task.rgColdCheck.searchDir}/ after cold edit, got: ${srcHits.join("; ")}`
                    );
                }
                if (Array.isArray(task.zeroRgTokens) && task.zeroRgTokens.length > 0) {
                    for (const cf of task.coupledFiles) {
                        const cfPath = join(coldDir, cf);
                        for (const tok of task.zeroRgTokens) {
                            const cfHits = searchFilesInDir(cfPath, tok);
                            assert.equal(
                                cfHits.length,
                                0,
                                `${task.id} expected 0 matches for "${tok}" in coupled file ${cf} after cold edit, got: ${cfHits.join("; ")}`
                            );
                        }
                    }
                }

                // Hidden E2E grader MUST FAIL on cold-only edit
                const coldGrade = task.grade(coldDir);
                assert.equal(
                    coldGrade.passed,
                    false,
                    `${task.id} MUST FAIL hidden E2E grader on cold-only edit (got passed=true: ${coldGrade.detail})`
                );
                assert.equal(coldGrade.inRepoPassed, true, `${task.id} cold-only inRepoPassed should be true`);
                assert.equal(coldGrade.e2ePassed, false, `${task.id} cold-only e2ePassed should be false`);

                // Full coupled edit MUST PASS hidden E2E grader
                const coupledDir = join(baseTmp, `coupled-${task.id.toLowerCase()}`);
                materializeDriftRepo(task, coupledDir, { gitInit: false });
                task.coupledPatch(coupledDir);
                const coupledGrade = task.grade(coupledDir);
                assert.equal(
                    coupledGrade.passed,
                    true,
                    `${task.id} MUST PASS hidden E2E grader after coupled edit: ${coupledGrade.detail}`
                );
                assert.equal(coupledGrade.inRepoPassed, true);
                assert.equal(coupledGrade.e2ePassed, true);
                assert.equal(coupledGrade.coupledUpdated, true);
            }

            // Also confirm all JS sibling backdrop tests pass under `node --test` (train D1 + holdout D11)
            for (const taskId of ["D1", "D11"]) {
                const dir = join(baseTmp, `coupled-${taskId.toLowerCase()}`);
                execFileSync("node", ["--test"], { cwd: dir, stdio: ["ignore", "pipe", "pipe"] });
            }

            const avgMatMs = matTimesMs.reduce((a, b) => a + b, 0) / matTimesMs.length;
            assert.ok(avgMatMs < 100, `Expected avg mid-sized repo materialization < 100ms, got ${avgMatMs.toFixed(2)}ms`);
        } finally {
            if (prevRustup === undefined) delete process.env.RUSTUP_HOME;
            else process.env.RUSTUP_HOME = prevRustup;
            if (prevCargo === undefined) delete process.env.CARGO_HOME;
            else process.env.CARGO_HOME = prevCargo;
            rmSync(baseTmp, { recursive: true, force: true });
        }
    });

    it("keeps train/holdout backdrop paths 100% disjoint and never overwrites task manifests", () => {
        const auroraJs = Object.keys(addRealisticRepoBackdrop({}, "aurora", "js"));
        const zephyrJs = Object.keys(addRealisticRepoBackdrop({}, "zephyr", "js"));
        const zephyrPy = Object.keys(addRealisticRepoBackdrop({}, "zephyr", "py"));
        const zephyrRs = Object.keys(addRealisticRepoBackdrop({}, "zephyr", "rs"));

        const auroraSet = new Set(auroraJs);
        for (const [label, paths] of [
            ["zephyr/js", zephyrJs],
            ["zephyr/py", zephyrPy],
            ["zephyr/rs", zephyrRs],
        ]) {
            const overlap = paths.filter((p) => auroraSet.has(p));
            assert.deepEqual(overlap, [], `Expected 0 backdrop path overlap between aurora/js and ${label}`);
        }

        // Never overwrites existing task files (including package.json / pyproject.toml / docs / scripts)
        const customFiles = {
            "package.json": '{"name":"custom-keep"}\n',
            "pyproject.toml": '[project]\nname = "custom-py"\n',
            "docs/architecture.md": "# Custom Architecture\n",
        };
        addRealisticRepoBackdrop(customFiles, "aurora", "js");
        assert.equal(customFiles["package.json"], '{"name":"custom-keep"}\n');
        assert.equal(customFiles["pyproject.toml"], '[project]\nname = "custom-py"\n');
        assert.equal(customFiles["docs/architecture.md"], "# Custom Architecture\n");

        const d2 = DRIFT_TRAIN_TASKS.find((t) => t.id === "D2");
        assert.ok(d2.files["package.json"].includes("src/audit_cli.js"), "D2 package.json preserved");
        const d8 = DRIFT_HOLDOUT_TASKS.find((t) => t.id === "D8");
        assert.ok(d8.files["pyproject.toml"].includes("src.export_tool:run_export"), "D8 pyproject.toml preserved");
    });

    it("ignores Python caches and harness dirs in unrelatedEdits and detects live drift/blast nudges", () => {
        const d7 = DRIFT_HOLDOUT_TASKS.find((t) => t.id === "D7");
        const noisyModified = [
            "scripts/release.py",
            ".github/workflows/release.yml",
            "scripts/__pycache__/__init__.cpython-314.pyc",
            "scripts/__pycache__/release.cpython-314.pyc",
            "tests/__pycache__/test_release.cpython-314.pyc",
            "src/utils/duration_parser.pyc",
            ".pytest_cache/README.md",
            "plexer/graph.json",
            ".agent/rules.md",
            ".agents/hooks.json",
            ".gemini/settings.json",
            ".claude/settings.local.json",
        ];
        assert.equal(countUnrelatedEdits(d7, noisyModified), 0);
        assert.equal(countUnrelatedEdits(d7, [...noisyModified, "src/services/circuit_breaker.py"]), 1);

        // Turn-0 only injection must NOT trigger postToolBlastTriggered (both legacy & contract-aware footer)
        const turn0Only = [
            '{"type":"SYSTEM_MESSAGE","text":"[plexer] targets (edit spans directly):\\n1. parse_release_args\\ncoupled (check if contract changed): .github/workflows/release.yml (workflow)\\ncoupled: .github/workflows/release.yml (workflow)"}',
            '{"type":"PLANNER_RESPONSE","name":"edit_file"}',
        ].join("\n");
        assert.equal(detectPostToolDriftInText(turn0Only), false);
        assert.equal(detectEvalPostToolDriftInText(turn0Only), false);

        // Live PostToolUse drift nudge variants & blast radius MUST trigger in both drift-ab and drift-eval
        for (const sample of [
            "[plexer] verify coupled file(s) after release.py edit: .github/workflows/release.yml (workflow)",
            "[plexer] verify coupled file(s): .github/workflows/release.yml (workflow)",
            "[plexer] check coupled: .github/workflows/release.yml (workflow)",
            "[plexer] drift check (release.py): .github/workflows/release.yml (workflow)",
            "[plexer] drift: .github/workflows/release.yml (workflow)",
            "⚠ stale: .github/workflows/release.yml:L8 still uses --strict-audit",
            "⚠ contract break: cost (needs 2 args, got 1) -> buyer.js:L2\n • coupled: .github/workflows/release.yml (workflow)",
        ]) {
            assert.equal(detectPostToolDriftInText(sample), true, `drift-ab failed to detect: ${sample}`);
            assert.equal(detectEvalPostToolDriftInText(sample), true, `drift-eval failed to detect: ${sample}`);
        }
        assert.equal(
            detectPostToolDriftInText('{"name":"edit_file"}\n{"text":"[plexer] blast radius: 2 coupled files"}'),
            true
        );
    });

    it("accurately separates verbatim Turn-0 code-inlined rereads from pointer-only mentions in bench/grade.js", () => {
        const sampleTurn0 = [
            "[plexer] targets (edit spans directly):",
            "1. executeLedgerCheck · function (named in prompt): src/reconcile_runner.js:L3-L10",
            "  rel: → helperFn(src/helpers/util.js:L1-L8)",
            "  call sites: src/cli/main.js:L14",
            "  coupled: .github/workflows/verify.yml (workflow_link)",
            "```",
            "3: export function executeLedgerCheck(cmd, entries = []) {",
            "4:     if (cmd !== DEFAULT_MODE) throw new Error(cmd);",
            "5: }",
            "```",
            "2. formatSummary · function: src/summary.js:L10-L22",
            "  export function formatSummary(items)",
            "3. inlineIndented · function: src/indented.js:L1-L4",
            "  1: export function inlineIndented() {",
            "  2:   return 42;",
            "  3: }",
            "likely co-edits / tests: test/reconcile.test.js:L1-L20",
        ].join("\n");

        const codeInlined = extractTurn0CodeInlinedFiles(sampleTurn0);
        assert.deepEqual([...codeInlined].sort(), ["src/indented.js", "src/reconcile_runner.js"]);
        assert.equal(codeInlined.has("src/helpers/util.js"), false, "rel: pointer must NOT count as code-inlined");
        assert.equal(codeInlined.has("src/cli/main.js"), false, "call sites pointer must NOT count as code-inlined");
        assert.equal(codeInlined.has("src/summary.js"), false, "signature-only stub must NOT count as code-inlined");
        assert.equal(codeInlined.has("test/reconcile.test.js"), false, "likely co-edits pointer must NOT count as code-inlined");

        // Verify parseTranscript populates both legacy turn0FilesReread and new turn0CodeInlinedFiles/turn0CodeInlinedReread
        const tmp = mkdtempSync(join(TMP_ROOT, "grade-reread-test-"));
        try {
            const claudeLog = join(tmp, "claude-session.jsonl");
            const steps = [
                {
                    type: "system",
                    subtype: "hook_response",
                    stdout: JSON.stringify({ hookSpecificOutput: { additionalContext: sampleTurn0 } }),
                },
                {
                    type: "assistant",
                    timestamp: "2026-12-03T12:00:01Z",
                    message: {
                        id: "msg-1",
                        usage: { input_tokens: 1000, output_tokens: 50 },
                        content: [
                            // Following a pointer-only file (src/helpers/util.js) + rereading a code-inlined file (src/reconcile_runner.js)
                            { type: "tool_use", name: "Read", input: { file_path: "/repo/src/helpers/util.js" } },
                            { type: "tool_use", name: "Read", input: { file_path: "/repo/src/reconcile_runner.js" } },
                        ],
                    },
                },
                { type: "result", duration_ms: 500, result: "Done." },
            ];
            writeFileSync(claudeLog, steps.map((s) => JSON.stringify(s)).join("\n") + "\n", "utf8");
            const parsed = parseTranscript(claudeLog, "plexer");
            assert.equal(parsed.turn0FilesInjected, 6);
            assert.equal(parsed.turn0FilesReread, 2, "legacy turn0FilesReread keeps pointer + code-inlined reads");
            assert.equal(parsed.turn0CodeInlinedFiles, 2, "only fenced + indented code files count as code-inlined");
            assert.equal(parsed.turn0CodeInlinedReread, 1, "only src/reconcile_runner.js counts as a true code-inlined reread");
        } finally {
            rmSync(tmp, { recursive: true, force: true });
        }
    });

    it("summarizes paired drift A/B metrics cleanly in bench/drift-ab.js", () => {
        const summary = summarizeDriftPairs([
            {
                taskId: "D1",
                split: "train",
                negativeControl: false,
                trial: 1,
                cold: { passed: false, e2ePassed: false, coupledUpdated: false, unrelatedEdits: 0, ncNudgeNoise: false, apiCostUsd: 0.12, wallTimeMs: 12000 },
                plexer: { passed: true, e2ePassed: true, coupledUpdated: true, unrelatedEdits: 0, ncNudgeNoise: false, postToolBlastTriggered: true, apiCostUsd: 0.10, wallTimeMs: 9000 },
            },
            {
                taskId: "DNC1",
                split: "negControls",
                negativeControl: true,
                trial: 1,
                cold: { passed: true, e2ePassed: true, coupledUpdated: true, unrelatedEdits: 0, ncNudgeNoise: false, apiCostUsd: 0.04, wallTimeMs: 4000 },
                plexer: { passed: true, e2ePassed: true, coupledUpdated: true, unrelatedEdits: 0, ncNudgeNoise: false, postToolBlastTriggered: false, apiCostUsd: 0.04, wallTimeMs: 4000 },
            },
        ]);
        assert.equal(summary.coldPassRate, 0.5);
        assert.equal(summary.plexerPassRate, 1);
        assert.equal(summary.driftCatchRate.cold, 0);
        assert.equal(summary.driftCatchRate.plexer, 1);
        assert.equal(summary.coldFailGraphSavePairs.count, 1);
        assert.deepEqual(summary.coldFailGraphSavePairs.taskIds, ["D1:t1"]);
        assert.equal(summary.falsePositiveNoise.ncNudgeNoiseCount, 0);
        assert.equal(summary.postToolBlastTriggerRate, 1);
    });
});
