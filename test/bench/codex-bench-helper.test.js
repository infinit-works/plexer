import '../helpers/surface-helpers.js';
import assert from "node:assert/strict";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
    buildCodexExecArgs,
    createSterileCodexHome,
    isCodexModelAlias,
    normalizeCodexModelAlias,
    parseCodexTranscript,
    resolveCodexModelConfig,
} from "../../bench/codex-bench-helper.js";
import { computeApiCostUsd } from "../../bench/cost-model.js";

describe("Codex / codex-tier benchmark helper", () => {
    it("resolves Codex-Tier model aliases and efforts deterministically", () => {
        assert.equal(isCodexModelAlias("codex-tier-medium"), true);
        assert.equal(isCodexModelAlias("codex-tier"), true);
        assert.equal(isCodexModelAlias("codex:codex-tier-high"), true);
        assert.equal(isCodexModelAlias("frontier-a-high"), false);

        assert.equal(normalizeCodexModelAlias("codex-tier"), "codex-tier-medium");
        assert.equal(normalizeCodexModelAlias("codex-tier-high"), "codex-tier-high");
        assert.deepEqual(resolveCodexModelConfig("codex-tier-medium"), {
            canonicalAlias: "codex-tier-medium",
            model: "codex-tier",
            effort: "medium",
            isOrchestrator: false,
            orchestrator: null,
            harness: "codex",
        });
    });

    it("creates sterile cold vs plexer CODEX_HOME directories with proper isolation", () => {
        const tmp = mkdtempSync(join(tmpdir(), "plexer-codex-test-"));
        const fakeSource = join(tmp, "src-codex");
        mkdirSync(fakeSource, { recursive: true });
        writeFileSync(join(fakeSource, "auth.json"), '{"tokens":{}}\n', "utf8");
        const cfg = resolveCodexModelConfig("codex-tier-medium");

        let coldHome;
        let plexerHome;
        let mcpHome;
        try {
            coldHome = createSterileCodexHome({
                tag: "unit",
                tmpRoot: tmp,
                arm: "cold",
                modelCfg: cfg,
                basePrompt: "Solve the task.",
                cacheIsolateNonce: "abc123",
                sourceCodexHome: fakeSource,
            });
            assert.equal(lstatSync(join(coldHome.dir, "auth.json")).isSymbolicLink(), true);
            assert.equal(existsSync(join(coldHome.dir, "hooks.json")), false);
            const coldToml = readFileSync(join(coldHome.dir, "config.toml"), "utf8");
            assert.match(coldToml, /codex_hooks = false/);
            assert.doesNotMatch(coldToml, /mcp_servers\.plexer/);
            const coldAgents = readFileSync(join(coldHome.dir, "AGENTS.md"), "utf8");
            assert.match(coldAgents, /bench-isolate-nonce: abc123/);
            assert.doesNotMatch(coldAgents, /\bplexer\b/i);

            plexerHome = createSterileCodexHome({
                tag: "unit",
                tmpRoot: tmp,
                arm: "plexer",
                modelCfg: cfg,
                basePrompt: "Solve the task.",
                cacheIsolateNonce: "def456",
                enableMcp: false,
                sourceCodexHome: fakeSource,
            });
            assert.equal(existsSync(join(plexerHome.dir, "hooks.json")), true);
            const plexerToml = readFileSync(join(plexerHome.dir, "config.toml"), "utf8");
            assert.match(plexerToml, /codex_hooks = true/);
            assert.doesNotMatch(plexerToml, /mcp_servers\.plexer/);
            const hooks = JSON.parse(readFileSync(join(plexerHome.dir, "hooks.json"), "utf8")).hooks;
            assert.ok(hooks.PreToolUse?.[0]?.matcher?.includes("exec_command"));
            assert.ok(hooks.UserPromptSubmit?.length > 0);
            assert.ok(hooks.Stop?.length > 0);

            mcpHome = createSterileCodexHome({
                tag: "unit-mcp",
                tmpRoot: tmp,
                arm: "plexer",
                modelCfg: cfg,
                basePrompt: "Solve the task.",
                enableMcp: true,
                sourceCodexHome: fakeSource,
            });
            assert.match(readFileSync(join(mcpHome.dir, "config.toml"), "utf8"), /\[mcp_servers\.plexer\]/);
        } finally {
            coldHome?.cleanup();
            plexerHome?.cleanup();
            mcpHome?.cleanup();
            rmSync(tmp, { recursive: true, force: true });
        }
    });

    it("builds Turn-1 and resume codex exec CLI args correctly", () => {
        const cfg = resolveCodexModelConfig("codex-tier-medium");
        const t1 = buildCodexExecArgs({
            promptText: "Fix bug",
            modelCfg: cfg,
            workDir: "/tmp/repo",
            sandbox: "workspace-write",
            approveForMe: true,
            addDirs: ["/tmp/sockdir"],
        });
        assert.equal(t1[0], "exec");
        assert.ok(t1.includes("--json"));
        assert.ok(t1.includes("--approve-for-me"));
        assert.equal(t1.includes("-s"), false);
        assert.ok(t1.includes("--dangerously-bypass-hook-trust"));
        assert.ok(t1.includes("/tmp/sockdir"));
        assert.equal(t1.at(-1), "Fix bug");

        const t2 = buildCodexExecArgs({
            promptText: "Follow up",
            modelCfg: cfg,
            workDir: "/tmp/repo",
            resumeSessionId: "01999999-aaaa-bbbb-cccc-dddddddddddd",
        });
        assert.deepEqual(t2.slice(0, 3), ["exec", "resume", "--json"]);
        assert.equal(t2.includes("-s"), false);
        assert.equal(t2.includes("-C"), false);
        assert.equal(t2.at(-2), "01999999-aaaa-bbbb-cccc-dddddddddddd");
        assert.equal(t2.at(-1), "Follow up");
    });

    it("parses Codex rollout JSONL token counts, deduplicates snapshots, and prices codex-tier USD accurately", () => {
        const tmp = mkdtempSync(join(tmpdir(), "plexer-codex-parse-"));
        const threadId = "019abcde-0000-7000-8000-111122223333";
        try {
            const sessionsDir = join(tmp, "sessions", "2026", "12", "15");
            mkdirSync(sessionsDir, { recursive: true });
            const rolloutPath = join(sessionsDir, `rollout-2026-12-15T02-00-00-${threadId}.jsonl`);
            const rolloutLines = [
                JSON.stringify({
                    type: "response_item",
                    payload: {
                        type: "message",
                        role: "user",
                        content: [{ type: "input_text", text: "[plexer] auto-context src/billing.js:L10-L25" }],
                    },
                }),
                JSON.stringify({
                    type: "event_msg",
                    payload: {
                        type: "token_count",
                        info: {
                            total_token_usage: { input_tokens: 10000, cached_input_tokens: 0, cache_write_input_tokens: 0, output_tokens: 200, reasoning_output_tokens: 80 },
                            last_token_usage: { input_tokens: 10000, cached_input_tokens: 0, cache_write_input_tokens: 0, output_tokens: 200, reasoning_output_tokens: 80 },
                        },
                    },
                }),
                // Duplicate snapshot must be ignored
                JSON.stringify({
                    type: "event_msg",
                    payload: {
                        type: "token_count",
                        info: {
                            total_token_usage: { input_tokens: 10000, cached_input_tokens: 0, cache_write_input_tokens: 0, output_tokens: 200, reasoning_output_tokens: 80 },
                            last_token_usage: { input_tokens: 10000, cached_input_tokens: 0, cache_write_input_tokens: 0, output_tokens: 200, reasoning_output_tokens: 80 },
                        },
                    },
                }),
                JSON.stringify({
                    type: "response_item",
                    payload: {
                        type: "function_call",
                        name: "exec_command",
                        arguments: JSON.stringify({ cmd: "plexer callers computeTotal" }),
                    },
                }),
                JSON.stringify({
                    type: "response_item",
                    payload: {
                        type: "function_call_output",
                        output: "[plexer] post-edit impact for src/billing.js:computeTotal [WILL BREAK:1]",
                    },
                }),
                JSON.stringify({
                    type: "event_msg",
                    payload: {
                        type: "token_count",
                        info: {
                            total_token_usage: { input_tokens: 22000, cached_input_tokens: 9000, cache_write_input_tokens: 0, output_tokens: 500, reasoning_output_tokens: 180 },
                            last_token_usage: { input_tokens: 12000, cached_input_tokens: 9000, cache_write_input_tokens: 0, output_tokens: 300, reasoning_output_tokens: 100 },
                        },
                    },
                }),
                JSON.stringify({
                    type: "response_item",
                    payload: {
                        type: "message",
                        role: "assistant",
                        content: [{ type: "output_text", text: "Updated computeTotal and verified tests." }],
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
                durationMs: 4200,
            });
            assert.equal(parsed.turns, 2);
            assert.equal(parsed.calls, 1);
            assert.equal(parsed.plexerCliCalls, 1);
            assert.equal(parsed.plexerSubcommands.callers, 1);
            assert.equal(parsed.turn1ContextTokens, 10000);
            assert.equal(parsed.turn1UncachedTokens, 10000);
            assert.equal(parsed.turn1CacheReadTokens, 0);
            assert.equal(parsed.postTurn1UncachedTokens, 3000);
            assert.equal(parsed.uncachedInputTokens, 13000);
            assert.equal(parsed.cacheReadTokens, 9000);
            assert.equal(parsed.cumulativeInputTokens, 22000);
            assert.equal(parsed.totalModelOutputTokens, 500);
            assert.equal(parsed.thinkingTokens, 180);
            assert.equal(parsed.postToolDriftTriggered, true);
            assert.ok(parsed.turn0DeliveredBytes > 0);
            assert.equal(parsed.finalResponse, "Updated computeTotal and verified tests.");

            const cost = computeApiCostUsd(parsed, "codex-tier");
            // 13k * 2.5/1e6 ($0.0325) + 9k * 0.25/1e6 ($0.00225) + 500 * 15/1e6 ($0.0075) = $0.04225
            assert.equal(cost.totalUsd, 0.04225);
        } finally {
            rmSync(tmp, { recursive: true, force: true });
        }
    });
});
