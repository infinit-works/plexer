import '../helpers/surface-helpers.js';
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";
import { auditSourceAntiGaming, auditSuiteLeakage } from "../../bench/audit-leakage.js";
import { extractReadPathsFromShellCmd, parseCodexTranscript } from "../../bench/codex-bench-helper.js";
import {
    collectBenchProvenance,
    computeApiCostUsd,
    MODEL_PRICING_METADATA,
    PRICING_TABLE_VERSION,
    resolveModelPricing,
} from "../../bench/cost-model.js";
import { buildPillarsResultPayload, selectPillarTasks } from "../../bench/pillars-ab.js";
import { runPillarsEval } from "../../bench/pillars-eval.js";
import {
    PILLARS,
    PILLARS_HOLDOUT_TASKS,
    PILLARS_TASKS,
    PILLARS_TRAIN_TASKS,
    verifyPillarsHoldoutLockFile,
} from "../../bench/pillars-tasks.js";

const REPO_ROOT = resolve(import.meta.dirname, "..", "..");

describe("v44 Benchmark Integrity: Codex Telemetry, Provenance, and Value Pillars", () => {
    it("parses real Codex Turn-0 injected/inlined files, shell & tool rereads, advisories, and pre-tool rewrites", () => {
        const tmp = mkdtempSync(join(tmpdir(), "plexer-v44-codex-"));
        const threadId = "019deadb-0000-7000-8000-abcdef123456";
        try {
            const sessionsDir = join(tmp, "sessions", "2026", "12", "16");
            mkdirSync(sessionsDir, { recursive: true });
            const rolloutPath = join(sessionsDir, `rollout-2026-12-16T05-00-00-${threadId}.jsonl`);

            const turn0Payload = [
                "[plexer] targets",
                "1. src/billing.js:L10-L22 computeTotal",
                "```js",
                "10: export function computeTotal(items) {",
                "11:   return items.reduce((a, b) => a + b.cents, 0);",
                "12: }",
                "```",
                "2. src/tax.js:L1-L15 applyTax",
                "rel: src/invoice.js:L5-L20",
                "coupled: .github/workflows/ci.yml",
            ].join("\n");

            const rolloutLines = [
                // Turn-0 injection: 3 file spans cited (billing.js, tax.js, invoice.js), 1 code-inlined (billing.js)
                JSON.stringify({
                    type: "response_item",
                    payload: {
                        type: "message",
                        role: "user",
                        content: [{ type: "input_text", text: turn0Payload }],
                    },
                }),
                // Pre-tool hook advisory as developer/system message
                JSON.stringify({
                    type: "response_item",
                    payload: {
                        type: "message",
                        role: "developer",
                        content: [{ type: "input_text", text: "[plexer] Tip: use `plexer grep` or `plexer batch` for bounded code search." }],
                    },
                }),
                // Step 1 tokens
                JSON.stringify({
                    type: "event_msg",
                    payload: {
                        type: "token_count",
                        info: {
                            total_token_usage: { input_tokens: 14000, cached_input_tokens: 8000, cache_write_input_tokens: 0, output_tokens: 250, reasoning_output_tokens: 100 },
                            last_token_usage: { input_tokens: 14000, cached_input_tokens: 8000, cache_write_input_tokens: 0, output_tokens: 250, reasoning_output_tokens: 100 },
                        },
                    },
                }),
                // Shell reread of code-inlined file `src/billing.js` via sed -n AND hook rewrite to plexer read
                JSON.stringify({
                    type: "response_item",
                    payload: {
                        type: "function_call",
                        call_id: "call_1",
                        name: "exec_command",
                        arguments: JSON.stringify({ cmd: "sed -n '1,40p' src/billing.js" }),
                    },
                }),
                JSON.stringify({
                    type: "response_item",
                    payload: {
                        type: "function_call_output",
                        call_id: "call_1",
                        output: "src/billing.js:L1-L40 (of 80 lines)\n10: export function computeTotal(items) {}",
                    },
                }),
                // Raw rg command rewritten by hook into plexer grep
                JSON.stringify({
                    type: "response_item",
                    payload: {
                        type: "function_call",
                        call_id: "call_2",
                        name: "exec_command",
                        arguments: JSON.stringify({ cmd: "rg computeTotal src/" }),
                    },
                }),
                JSON.stringify({
                    type: "response_item",
                    payload: {
                        type: "function_call_output",
                        call_id: "call_2",
                        output: "computeTotal — 3 hits in 2 symbols across 2 files",
                    },
                }),
                // Test command rewritten by hook into plexer exec (via exec_command_begin + output)
                JSON.stringify({
                    type: "response_item",
                    payload: {
                        type: "function_call",
                        call_id: "call_3",
                        name: "exec_command",
                        arguments: JSON.stringify({ cmd: "node --test test/billing.test.js" }),
                    },
                }),
                JSON.stringify({
                    type: "response_item",
                    payload: {
                        type: "function_call_output",
                        call_id: "call_3",
                        output: "A pre-tool hook changed the arguments of this tool call before it ran. Changed: command.\n[plexer exec: 1 passed, 0 failed]",
                    },
                }),
                // Reread of pointer-only injected file `src/tax.js` via read_file tool (unbounded)
                JSON.stringify({
                    type: "response_item",
                    payload: {
                        type: "function_call",
                        call_id: "call_4",
                        name: "read_file",
                        arguments: JSON.stringify({ file_path: "/var/tmp/repo/src/tax.js" }),
                    },
                }),
                JSON.stringify({
                    type: "response_item",
                    payload: {
                        type: "function_call_output",
                        call_id: "call_4",
                        output: "[plexer] Capped unbounded read to L1-L80 of 120L",
                    },
                }),
                // Non-read command referencing src/invoice.js (heredoc write) must NOT count as reread
                JSON.stringify({
                    type: "response_item",
                    payload: {
                        type: "function_call",
                        call_id: "call_5",
                        name: "exec_command",
                        arguments: JSON.stringify({ cmd: "cat << 'EOF' > src/invoice.js\nexport const x = 1;\nEOF" }),
                    },
                }),
                JSON.stringify({
                    type: "response_item",
                    payload: {
                        type: "function_call_output",
                        call_id: "call_5",
                        output: "[plexer] post-edit impact for src/invoice.js [WILL BREAK:1]",
                    },
                }),
                // Step 2 tokens
                JSON.stringify({
                    type: "event_msg",
                    payload: {
                        type: "token_count",
                        info: {
                            total_token_usage: { input_tokens: 30000, cached_input_tokens: 21000, cache_write_input_tokens: 0, output_tokens: 600, reasoning_output_tokens: 220 },
                            last_token_usage: { input_tokens: 16000, cached_input_tokens: 13000, cache_write_input_tokens: 0, output_tokens: 350, reasoning_output_tokens: 120 },
                        },
                    },
                }),
                JSON.stringify({
                    type: "response_item",
                    payload: {
                        type: "message",
                        role: "assistant",
                        content: [{ type: "output_text", text: "Fixed computeTotal and verified tests." }],
                    },
                }),
            ];

            writeFileSync(rolloutPath, `${rolloutLines.join("\n")}\n`, "utf8");
            const stdoutLog = join(tmp, "stdout.jsonl");
            writeFileSync(stdoutLog, `${JSON.stringify({ type: "thread.started", thread_id: threadId })}\n`, "utf8");

            const parsed = parseCodexTranscript({
                logPath: stdoutLog,
                codexHomeDir: tmp,
                threadId,
                arm: "plexer",
                durationMs: 6500,
            });

            assert.equal(parsed.turn0FilesInjected, 3, "billing.js, tax.js, invoice.js cited in Turn-0");
            assert.equal(parsed.turn0CodeInlinedFiles, 1, "only billing.js had fenced code inlined");
            assert.equal(parsed.turn0FilesReread, 2, "billing.js (sed -n) and tax.js (read_file) reread; invoice.js write excluded");
            assert.equal(parsed.turn0CodeInlinedReread, 1, "billing.js code-inlined file was reread");
            assert.equal(parsed.preToolHookAdvisories, 2, "developer Tip + Capped unbounded read advisory");
            assert.equal(parsed.preToolOverwrites, 3, "plexerRead + plexerGrep + plexerExec overwrites");
            assert.equal(parsed.rewriteBreakdown.plexerRead, 1);
            assert.equal(parsed.rewriteBreakdown.plexerGrep, 1);
            assert.equal(parsed.rewriteBreakdown.plexerExec, 1);
            assert.equal(parsed.codeGrepTotal, 1);
            assert.equal(parsed.codeGrepRewritten, 1);
            assert.equal(parsed.shellSliceTotal, 1);
            assert.equal(parsed.shellSliceRewritten, 1);
            assert.equal(parsed.unboundedCodeReads, 1);
            assert.equal(parsed.postToolDriftTriggered, true);
            assert.equal(parsed.didModifyFile, true);
            assert.equal(parsed.totalMs, 6500);
            assert.ok(parsed.toolOutputTokens > 0);
        } finally {
            rmSync(tmp, { recursive: true, force: true });
        }
    });

    it("extractReadPathsFromShellCmd handles bash -lc wrappers, plexer read, and excludes write redirections", () => {
        assert.deepEqual(extractReadPathsFromShellCmd(["bash", "-lc", "nl -ba src/foo.js | head -n 30"]), ["src/foo.js"]);
        assert.deepEqual(extractReadPathsFromShellCmd("plexer read src/bar.js:L10-L40"), ["src/bar.js"]);
        assert.deepEqual(extractReadPathsFromShellCmd("cat > src/write_only.js"), []);
        assert.deepEqual(extractReadPathsFromShellCmd("node --test test/a.test.js"), []);
    });

    it("stamps complete reproducible provenance and verified pricing metadata for Codex-Tier & Frontier-A", () => {
        const codexPricing = resolveModelPricing("codex-tier");
        assert.equal(codexPricing.uncachedInput, 2.5);
        assert.equal(codexPricing.cacheRead, 0.25);
        assert.equal(codexPricing.output, 15.0);
        assert.match(MODEL_PRICING_METADATA.models["codex-tier"].source, /Codex-Tier/);

        const frontierAPricing = resolveModelPricing("frontier-a");
        assert.equal(frontierAPricing.uncachedInput, 3.0);
        assert.equal(frontierAPricing.cacheRead, 0.15);
        assert.equal(frontierAPricing.output, 15.0);
        assert.match(MODEL_PRICING_METADATA.models["frontier-a"].source, /Frontier-A/);

        const prov = collectBenchProvenance({
            suiteName: "plexer-value-pillars-v1",
            split: "train",
            harness: "codex",
            model: "codex-tier",
            repoRoot: REPO_ROOT,
            hostCliVersion: "codex-cli 0.99.0-test",
        });

        assert.equal(typeof prov.gitSha, "string");
        assert.ok(prov.gitSha.length >= 7);
        assert.equal(typeof prov.gitDirty, "boolean");
        assert.equal(prov.nodeVersion, process.version);
        assert.ok(prov.plexerVersion && prov.plexerVersion !== "unknown");
        assert.equal(prov.hostCliVersion, "codex-cli 0.99.0-test");
        assert.equal(prov.pricingTableUsed.version, PRICING_TABLE_VERSION);
        assert.equal(prov.pricingTableUsed.modelKey, "codex-tier");
        assert.equal(prov.pricingTableUsed.rates.uncachedInput, 2.5);
        assert.equal(prov.suiteName, "plexer-value-pillars-v1");
        assert.equal(prov.split, "train");
        assert.ok(!Number.isNaN(Date.parse(prov.timestamp)));

        // Verify Pillars result payload stamps provenance + stats cleanly
        const sampleCost = computeApiCostUsd(
            { uncachedInputTokens: 10000, cacheWriteTokens: 0, cacheReadTokens: 20000, totalModelOutputTokens: 1000, thinkingTokens: 200 },
            "codex-tier"
        );
        assert.equal(sampleCost.totalUsd, 0.045);

        const payload = buildPillarsResultPayload({
            modelCfg: { canonicalAlias: "codex-tier-high", model: "codex-tier", effort: "high", harness: "codex" },
            harness: "codex",
            opts: { split: "train", trials: 1, pillar: null },
            pairs: [
                {
                    taskId: "PL1",
                    pillar: "large_trace",
                    split: "train",
                    negativeControl: false,
                    repo: "solaris-telemetry",
                    trial: 1,
                    order: ["cold", "plexer"],
                    cacheIsolation: { passed: true, status: "cache-observed" },
                    cold: { passed: true, apiCostUsd: 0.12, wallTimeMs: 40000, turns: 12, uncachedInputTokens: 20000 },
                    plexer: { passed: true, apiCostUsd: 0.06, wallTimeMs: 20000, turns: 6, uncachedInputTokens: 10000 },
                },
            ],
            budgetTripped: false,
            cumulativeRunSpendUsd: 0.18,
        });
        assert.equal(payload.provenance.suiteName, "plexer-value-pillars-v1");
        assert.equal(payload.provenance.split, "train");
        assert.equal(payload.summary.overall.apiCostUsd.deltaPct, -50);
        assert.equal(payload.summary.byPillar.large_trace.wallTimeMs.deltaPct, -50);
    });

    it("passes Plexer Value Pillars offline eval (12/12, 6 pillars, locked holdout, 0B on NC)", async () => {
        assert.equal(PILLARS.length, 6);
        assert.equal(PILLARS_TASKS.length, 12);
        assert.equal(PILLARS_TRAIN_TASKS.length, 6);
        assert.equal(PILLARS_HOLDOUT_TASKS.length, 6);
        assert.equal(selectPillarTasks({ split: "train", pillar: "large_trace" }).length, 1);

        const lockRes = verifyPillarsHoldoutLockFile();
        assert.equal(lockRes.ok, true, `Holdout lock mismatch: ${JSON.stringify(lockRes)}`);
        assert.equal(lockRes.lockedCount, 6);

        const report = await runPillarsEval({ split: "all" });
        assert.equal(report.gatePassed, true, `Pillars eval failed: ${JSON.stringify(report.tasks.filter((t) => !t.passed), null, 2)}`);
        assert.equal(report.passedTasks, 12);

        const largeRows = report.tasks.filter((t) => t.pillar === "large_trace");
        assert.equal(largeRows.length, 2);
        for (const r of largeRows) {
            assert.ok(r.fileCount >= 120 && r.fileCount <= 170, `${r.id} fileCount=${r.fileCount}`);
            assert.equal(r.graderSanityOk, true);
        }

        const blastRows = report.tasks.filter((t) => t.pillar === "wide_blast");
        for (const r of blastRows) {
            assert.equal(r.blastRecall, 1, `${r.id} wide_blast recall expected 1.0, got ${r.blastRecall}`);
        }

        const ncRows = report.tasks.filter((t) => t.pillar === "zero_drag_nc");
        assert.equal(ncRows.length, 2);
        for (const r of ncRows) {
            assert.equal(r.turn0Bytes, 0, `${r.id} zero_drag_nc must emit 0 B Turn-0`);
        }
    });

    it("passes bench/audit-leakage.js with 0 violations on Pillars and repo-wide anti-gaming", () => {
        const leakAudit = auditSuiteLeakage(PILLARS_TASKS, { checkRepoOverlap: true, strictRepoOverlap: true });
        assert.equal(leakAudit.passed, true, `Pillars leakage violations: ${JSON.stringify(leakAudit, null, 2)}`);
        assert.equal(leakAudit.totalViolations, 0);
        assert.equal(leakAudit.repoOverlap.overlapCount, 0);

        const srcAudit = auditSourceAntiGaming(REPO_ROOT);
        assert.equal(srcAudit.passed, true, `Production anti-gaming violations: ${JSON.stringify(srcAudit.violations, null, 2)}`);

        const cliJson = execFileSync(process.execPath, [join(REPO_ROOT, "bench", "audit-leakage.js"), "--suite", "pillars", "--json"], {
            cwd: REPO_ROOT,
            encoding: "utf8",
        });
        const parsed = JSON.parse(cliJson);
        assert.equal(parsed.gatePassed, true);
        assert.equal(parsed.pillars.totalViolations, 0);
        assert.equal(parsed.srcAudit.violations.length, 0);
    });
});
