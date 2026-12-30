import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
    chmodSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    rmSync,
    statSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";
import {
    buildAgyCliArgs,
    buildCodegraphMcpConfig,
    buildPlexerAgyHooksJson,
    computeAgyCostUsd,
    configureAgyArm,
    createSterileBenchHome,
    isAgyModel,
    makeAgyAgentMd,
    parseAgyStreamJson,
    parseAgyTranscript,
    parsePlexerEnvOverrides,
    resolveAgyEffort,
    resolveAgyPricing,
    verifyAgyIsolation,
    writeCodegraphMcpConfig,
} from "../../bench/live/agy-runner.js";
import {
    compareLive,
    computeKvCacheHitRate,
    computeMcNemarFlips,
    computeUsdBuckets,
    computeWinCounts,
    reportLive,
} from "../../bench/live/report.js";
import { OUTSIDE, tokensOf } from "../../bench/live/session.js";

const ROOT = resolve(import.meta.dirname, "../..");

function withTempDir(fn) {
    const dir = mkdtempSync(join(tmpdir(), "plexer-live-agy-test-"));
    try {
        return fn(dir);
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
}

describe("live agy harness", () => {
    it("detects agy models and resolves effort from model suffixes", () => {
        assert.equal(isAgyModel("gemini-4-neon-high"), true);
        assert.equal(isAgyModel("gemini-helium-high"), true);
        assert.equal(isAgyModel("claude-opus-4-6"), false);
        assert.equal(resolveAgyEffort("gemini-4-neon-medium", "high", false), "medium");
        assert.equal(resolveAgyEffort("gemini-4-neon-medium", "xhigh", true), "xhigh");
        assert.equal(resolveAgyEffort("gemini-helium-high", "high", false), "high");

        const args = buildAgyCliArgs({
            setup: "codegraph",
            model: "gemini-4-neon-high",
            effort: "high",
            prompt: "Fix bug",
        });
        assert.ok(args.includes("--no-server"));
        assert.ok(args.includes("--agent"));
        assert.equal(args[args.indexOf("--agent") + 1], "bench-codegraph");
        assert.equal(args[args.indexOf("--model") + 1], "gemini-4-neon-high");
        assert.equal(args[args.indexOf("--effort") + 1], "high");
        assert.ok(args.includes("--dangerously-skip-permissions"));
        assert.ok(args.includes("--disable-slash-commands"));
    });

    it("computes Gemini Neon vs Helium USD pricing accurately", () => {
        const neonRates = resolveAgyPricing("gemini-4-neon-high");
        assert.equal(neonRates.modelKey, "gemini-4-neon");
        assert.equal(neonRates.uncachedInput, 3.0);
        assert.equal(neonRates.cacheWrite, 3.0);
        assert.equal(neonRates.cacheRead, 0.15);
        assert.equal(neonRates.output, 15.0);

        const heliumRates = resolveAgyPricing("gemini-helium-high");
        assert.equal(heliumRates.modelKey, "gemini-helium");
        assert.equal(heliumRates.uncachedInput, 1.5);
        assert.equal(heliumRates.cacheWrite, 1.5);
        assert.equal(heliumRates.cacheRead, 0.075);
        assert.equal(heliumRates.output, 7.5);

        const tokens = {
            input: 100_000,
            cacheWrite5m: 200_000,
            cacheWrite1h: 0,
            cacheRead: 1_000_000,
            output: 50_000,
            thinking: 30_000,
        };
        const neonCost = computeAgyCostUsd({ tokens, model: "gemini-4-neon-high" });
        const heliumCost = computeAgyCostUsd({ tokens, model: "gemini-helium-high" });

        // Neon: 0.30 + 0.60 + 0.15 + 0.75 = 1.80
        assert.equal(neonCost.usd, 1.8);
        assert.equal(neonCost.pricingRates.version, "2026-12");
        // Helium: exact half of Neon = 0.90
        assert.equal(heliumCost.usd, 0.9);
        assert.equal(heliumCost.pricingRates.modelKey, "gemini-helium");

        // Multi-model orchestrator breakdown sums each model at its own published rate
        const orchCost = computeAgyCostUsd({
            tokens,
            model: "gemini-pro-orchestrator-neon",
            modelBreakdown: {
                "gemini-4-neon-high": {
                    input: 100_000,
                    cacheWrite5m: 0,
                    cacheWrite1h: 0,
                    cacheRead: 0,
                    output: 10_000,
                },
                "gemini-helium-high": {
                    input: 200_000,
                    cacheWrite5m: 0,
                    cacheWrite1h: 0,
                    cacheRead: 0,
                    output: 20_000,
                },
            },
        });
        // Neon: 0.30 + 0.15 = 0.45; Helium: 0.30 + 0.15 = 0.45 => 0.90
        assert.equal(orchCost.usd, 0.9);
        assert.equal(orchCost.pricingRates.modelKey, "orchestrator");

        // Single-model orchestrator run must be priced by the actual executed model in modelBreakdown
        const singleOrchCost = computeAgyCostUsd({
            tokens,
            model: "gemini-pro-orchestrator-neon",
            modelBreakdown: {
                "gemini-helium-high": tokens,
            },
        });
        assert.equal(singleOrchCost.usd, 0.9);
        assert.equal(singleOrchCost.pricingRates.modelKey, "gemini-helium");

        // Single-model orchestrator run with unknown breakdown model still falls back to wrapper pricing
        const fallbackOrchCost = computeAgyCostUsd({
            tokens,
            model: "gemini-pro-orchestrator-neon",
            modelBreakdown: {
                "opaque-internal-model": tokens,
            },
        });
        assert.equal(fallbackOrchCost.usd, 1.8);
        assert.equal(fallbackOrchCost.pricingRates.modelKey, "gemini-4-neon");
    });

    it("parses agy stream-json and transcript_full.jsonl including notes, driftWarnings, toolUses, and outside", () => {
        withTempDir((dir) => {
            const streamStdout = [
                JSON.stringify({ event: "init", conversation_id: "conv-abc-123" }),
                JSON.stringify({
                    event: "result",
                    conversation_id: "conv-abc-123",
                    result: {
                        duration_seconds: 42.6,
                        text: "Done",
                        usage: { output_tokens: 12_000, thinking_tokens: 7_500 },
                    },
                }),
            ].join("\n");

            const stream = parseAgyStreamJson(streamStdout, "", 0);
            assert.equal(stream.conversationId, "conv-abc-123");
            assert.equal(stream.durationMs, 42_600);
            assert.equal(stream.thinkingTokens, 7_500);
            assert.equal(stream.authOrQuotaError, null);

            const transcriptPath = join(dir, "transcript_full.jsonl");
            const steps = [
                {
                    type: "SYSTEM_MESSAGE",
                    source: "SYSTEM_SDK",
                    created_at: "2026-12-27T18:00:00.000Z",
                    content:
                        "<SYSTEM_MESSAGE>\n[plexer] `plexer explore` ran on this request.\nsrc/foo.ts:L1-L20\n</SYSTEM_MESSAGE>",
                },
                {
                    type: "PLANNER_RESPONSE",
                    created_at: "2026-12-27T18:00:05.000Z",
                    model: "gemini-4-neon-high",
                    input_tokens: 10_000,
                    cache_creation_tokens: 40_000,
                    cache_read_tokens: 0,
                    output_tokens: 5_000,
                    thinking_tokens: 2_000,
                    tool_calls: [
                        { name: "run_command", args: { CommandLine: '"plexer explore \\"foo\\""' } },
                        { name: "read_file", args: { Path: "/var/tmp/live-1/.agents/skills/plexer/SKILL.md" } },
                    ],
                },
                {
                    type: "SYSTEM_MESSAGE",
                    source: "SYSTEM_SDK",
                    created_at: "2026-12-27T18:00:12.000Z",
                    content:
                        "<SYSTEM_MESSAGE>\n⚠ contract break: parseFoo arity changed -> src/bar.ts:L42\n[plexer] post-edit impact for src/foo.ts:parseFoo:\n</SYSTEM_MESSAGE>",
                },
                {
                    type: "PLANNER_RESPONSE",
                    created_at: "2026-12-27T18:00:30.000Z",
                    model: "gemini-4-neon-high",
                    input_tokens: 2_000,
                    cache_creation_tokens: 0,
                    cache_read_tokens: 50_000,
                    output_tokens: 7_000,
                    thinking_tokens: 3_000,
                    tool_calls: [
                        { name: "run_command", args: { CommandLine: "curl -s https://example.com" } },
                        { name: "send_message", args: { Message: "Fixed." } },
                    ],
                },
            ];
            writeFileSync(transcriptPath, `${steps.map((s) => JSON.stringify(s)).join("\n")}\n`, "utf8");

            const parsed = parseAgyTranscript(transcriptPath, {
                setup: "plexer",
                stream,
                model: "gemini-4-neon-high",
            });
            assert.equal(parsed.turns, 2);
            assert.equal(parsed.calls, 3); // send_message excluded
            assert.equal(parsed.toolUses, 2); // plexer CLI + SKILL.md read
            assert.equal(parsed.notes, 2);
            assert.ok(parsed.noteBytes > 100);
            assert.equal(parsed.driftWarnings, 1); // only the post-edit warning, not Turn-0 explore note
            assert.equal(parsed.leakDetected, false);
            assert.deepEqual(parsed.outside, ["curl -s https://example.com"]);
            assert.deepEqual(parsed.tokens, {
                input: 12_000,
                output: 12_000,
                cacheRead: 50_000,
                cacheWrite5m: 40_000,
                cacheWrite1h: 0,
                thinking: 7_500, // stream-json authoritative single-model thinking tokens
            });
            // Neon cost: (12k*3 + 40k*3 + 50k*0.15 + 12k*15) / 1e6 = (36k + 120k + 7.5k + 180k) / 1e6 = 0.3435
            assert.equal(parsed.usd, 0.3435);

            // Codegraph MCP tool use counting (direct, prefixed, call_mcp_tool object + stringified args, and CLI)
            const cgTranscript = join(dir, "cg.jsonl");
            writeFileSync(
                cgTranscript,
                `${JSON.stringify({
                    type: "PLANNER_RESPONSE",
                    model: "gemini-helium-high",
                    input_tokens: 1000,
                    output_tokens: 500,
                    tool_calls: [
                        { name: "codegraph_explore", args: { query: "parse" } },
                        { name: "mcp__codegraph__codegraph_explore", args: { query: "schema" } },
                        {
                            name: "call_mcp_tool",
                            args: {
                                ServerName: "codegraph",
                                ToolName: "codegraph_explore",
                                Arguments: { query: "flattenError" },
                            },
                        },
                        {
                            name: "call_mcp_tool",
                            args: JSON.stringify({
                                ServerName: "codegraph",
                                ToolName: "codegraph_explore",
                                Arguments: { query: "treeifyError" },
                            }),
                        },
                        {
                            name: "call_mcp_tool",
                            args: { ServerName: "plexer", ToolName: "plexer_explore" },
                        },
                        { name: "run_command", args: { CommandLine: "codegraph explore foo" } },
                    ],
                })}\n`,
                "utf8",
            );
            const cgParsed = parseAgyTranscript(cgTranscript, {
                setup: "codegraph",
                model: "gemini-helium-high",
            });
            assert.equal(cgParsed.toolUses, 5);
            assert.equal(cgParsed.preToolRewrites, 0);
            assert.equal(cgParsed.leakDetected, false);

            // Plexer call_mcp_tool (object + JSON-stringified args) and preToolRewrites tracking
            const plexerMcpTranscript = join(dir, "plexer-mcp.jsonl");
            writeFileSync(
                plexerMcpTranscript,
                `${[
                    {
                        type: "PLANNER_RESPONSE",
                        model: "gemini-helium-high",
                        input_tokens: 500,
                        output_tokens: 200,
                        tool_calls: [
                            {
                                name: "call_mcp_tool",
                                args: { ServerName: "plexer", ToolName: "explore" },
                            },
                            {
                                name: "call_mcp_tool",
                                args: JSON.stringify({ ServerName: "other", ToolName: "plexer_batch" }),
                            },
                            {
                                name: "call_mcp_tool",
                                args: { ServerName: "codegraph", ToolName: "codegraph_explore" },
                            },
                            { name: "call_mcp_tool", args: "{malformed json" },
                        ],
                    },
                    {
                        type: "GENERIC",
                        content:
                            "Created At: 2026-12-27T18:22:58-06:00\nCompleted At: 2026-12-27T18:22:58-06:00\nA pre-tool hook changed the arguments of this tool call before it ran. Changed: EndLine.\n\nShowing lines 1-110 of 327",
                    },
                    {
                        type: "GENERIC",
                        content:
                            "A pre-tool hook changed the arguments of this tool call before it ran. Changed: CommandLine.\n\nCommand exited with code 0",
                    },
                    {
                        type: "GENERIC",
                        content:
                            "Created At: 2026-12-27T18:23:00-06:00\nCompleted At: 2026-12-27T18:23:00-06:00\nShowing lines 1-5 of 5\n1: // mentions A pre-tool hook changed the arguments in file text",
                    },
                    {
                        type: "SYSTEM_MESSAGE",
                        source: "SYSTEM",
                        content:
                            '<SYSTEM_MESSAGE>\n[Message] content=Task id "conv/task-48" finished with result:\nA pre-tool hook changed the arguments of this tool call before it ran. Changed: CommandLine.\n\nCommand exited with code 0\n</SYSTEM_MESSAGE>',
                    },
                ]
                    .map((s) => JSON.stringify(s))
                    .join("\n")}\n`,
                "utf8",
            );
            const plexerMcpParsed = parseAgyTranscript(plexerMcpTranscript, {
                setup: "plexer",
                model: "gemini-helium-high",
            });
            assert.equal(plexerMcpParsed.toolUses, 2);
            assert.equal(plexerMcpParsed.preToolRewrites, 3);
            assert.equal(plexerMcpParsed.leakDetected, false);

            // Quota / auth error detection
            const quotaErr = parseAgyStreamJson("", "Error: 429 RESOURCE_EXHAUSTED", 1);
            assert.match(quotaErr.authOrQuotaError, /429|RESOURCE_EXHAUSTED/);
        });
    });

    it("flags leakDetected when [plexer] appears in none or codegraph transcripts", () => {
        withTempDir((dir) => {
            const leakPath = join(dir, "leak.jsonl");
            writeFileSync(
                leakPath,
                `${JSON.stringify({
                    type: "SYSTEM_MESSAGE",
                    source: "SYSTEM_SDK",
                    content: "<SYSTEM_MESSAGE>\n[plexer] leaked context\n</SYSTEM_MESSAGE>",
                })}\n`,
                "utf8",
            );
            const noneRes = parseAgyTranscript(leakPath, { setup: "none", model: "gemini-4-neon-high" });
            assert.equal(noneRes.leakDetected, true);

            const cgRes = parseAgyTranscript(leakPath, { setup: "codegraph", model: "gemini-4-neon-high" });
            assert.equal(cgRes.leakDetected, true);

            const plexerRes = parseAgyTranscript(leakPath, { setup: "plexer", model: "gemini-4-neon-high" });
            assert.equal(plexerRes.leakDetected, false);

            const genericLeakPath = join(dir, "generic-leak.jsonl");
            writeFileSync(
                genericLeakPath,
                `${JSON.stringify({
                    type: "GENERIC",
                    content: "tool call denied by pre-tool hook: [plexer] already in context",
                })}\n`,
                "utf8",
            );
            assert.equal(parseAgyTranscript(genericLeakPath, { setup: "none" }).leakDetected, true);
            assert.equal(parseAgyTranscript(genericLeakPath, { setup: "codegraph" }).leakDetected, true);
        });
    });

    it("creates sterile HOME isolating personal plugins and generates 0600 codegraph mcp_config.json", () => {
        withTempDir((dir) => {
            const fakeRealHome = join(dir, "real-home");
            mkdirSync(join(fakeRealHome, ".gemini", "config", "plugins", "plexer"), { recursive: true });
            mkdirSync(join(fakeRealHome, ".gemini", "antigravity-cli"), { recursive: true });
            mkdirSync(join(fakeRealHome, ".cache", "plexer", "bin"), { recursive: true });
            writeFileSync(join(fakeRealHome, ".gemini", "config", "plugins", "plexer", "plugin.json"), "{}");
            writeFileSync(join(fakeRealHome, ".gitconfig"), "[user]\nname = test\n");

            const sterileNone = createSterileBenchHome("test-none", {
                tmpRoot: dir,
                realHome: fakeRealHome,
                includePlexerShim: false,
            });
            try {
                // Personal plugin MUST NOT leak into sterile HOME
                assert.deepEqual(readdirSync(join(sterileNone.homeDir, ".gemini", "config", "plugins")), []);
                assert.deepEqual(readdirSync(join(sterileNone.homeDir, ".gemini", "config", "rules")), []);
                assert.deepEqual(readdirSync(join(sterileNone.homeDir, ".gemini", "config", "skills")), []);
                assert.deepEqual(readdirSync(join(sterileNone.homeDir, ".gemini", "config", "agents")), []);
                assert.deepEqual(readdirSync(join(sterileNone.homeDir, ".gemini", "skills")), []);
                assert.deepEqual(readdirSync(join(sterileNone.homeDir, ".agents")), []);
                assert.equal(existsSync(join(sterileNone.homeDir, ".cache", "plexer", "bin")), false);
                // Auth/session dirs ARE symlinked
                assert.equal(existsSync(join(sterileNone.homeDir, ".gemini", "antigravity-cli")), true);
                assert.equal(existsSync(join(sterileNone.homeDir, ".gitconfig")), true);
                assert.equal(sterileNone.envOverlay.HOME, sterileNone.homeDir);

                // CodeGraph MCP config generation with 0600 mode
                const workDir = join(dir, "work-cg");
                mkdirSync(workDir, { recursive: true });
                const { mcpPath, config } = writeCodegraphMcpConfig(sterileNone.homeDir, workDir, {
                    codegraphBin: "/opt/codegraph/bin/codegraph",
                });
                assert.equal(statSync(mcpPath).mode & 0o777, 0o600);
                assert.deepEqual(
                    config,
                    buildCodegraphMcpConfig(workDir, { codegraphBin: "/opt/codegraph/bin/codegraph" }),
                );
                assert.deepEqual(config.mcpServers.codegraph.args, [
                    "serve",
                    "--mcp",
                    "--no-telemetry",
                    "--no-watch",
                    "--path",
                    workDir,
                ]);
                assert.equal(config.mcpServers.codegraph.disabled, false);
            } finally {
                sterileNone.cleanup();
            }

            // Plexer arm gets shim link when includePlexerShim: true
            const sterilePlexer = createSterileBenchHome("test-plexer", {
                tmpRoot: dir,
                realHome: fakeRealHome,
                includePlexerShim: true,
            });
            try {
                assert.equal(existsSync(join(sterilePlexer.homeDir, ".cache", "plexer", "bin")), true);
                assert.deepEqual(readdirSync(join(sterilePlexer.homeDir, ".gemini", "config", "plugins")), []);
            } finally {
                sterilePlexer.cleanup();
            }
        });
    });

    it("enforces pre-run isolation checks for none, plexer, and codegraph arms", () => {
        withTempDir((dir) => {
            const initWorkRepo = (name) => {
                const workDir = join(dir, name);
                mkdirSync(workDir, { recursive: true });
                execFileSync("git", ["init", "-q"], { cwd: workDir });
                writeFileSync(join(workDir, "a.txt"), "hello\n");
                execFileSync("git", ["add", "a.txt"], { cwd: workDir });
                execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "init"], {
                    cwd: workDir,
                });
                const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: workDir, encoding: "utf8" }).trim();
                writeFileSync(join(workDir, ".git", "start"), `${head}\n`);
                return workDir;
            };

            // 1. Valid none arm passes; adding mcp_config fails
            const sterileNone = createSterileBenchHome("iso-none", { tmpRoot: dir, realHome: join(dir, "empty-real") });
            const workNone = initWorkRepo("repo-none");
            mkdirSync(join(workNone, ".agents", "agents"), { recursive: true });
            writeFileSync(
                join(workNone, ".agents", "agents", "bench-none.md"),
                makeAgyAgentMd({ name: "bench-none", description: "none", body: "Work.", inheritMcp: false }),
            );
            const noneEnv = { PLEXER_DISABLED: "1", PLEXER_DISABLE_HOOKS: "1" };
            assert.deepEqual(
                verifyAgyIsolation({
                    setup: "none",
                    workDir: workNone,
                    sterileHomeDir: sterileNone.homeDir,
                    env: noneEnv,
                }),
                { ok: true },
            );
            writeCodegraphMcpConfig(sterileNone.homeDir, workNone);
            assert.throws(
                () =>
                    verifyAgyIsolation({
                        setup: "none",
                        workDir: workNone,
                        sterileHomeDir: sterileNone.homeDir,
                        env: noneEnv,
                    }),
                /must not have mcp_config\.json/,
            );
            sterileNone.cleanup();

            // 2. Valid plexer arm passes; missing hooks fails
            const sterilePlexer = createSterileBenchHome("iso-plexer", {
                tmpRoot: dir,
                realHome: join(dir, "empty-real"),
            });
            const workPlexer = initWorkRepo("repo-plexer");
            mkdirSync(join(workPlexer, ".agents", "agents"), { recursive: true });
            mkdirSync(join(workPlexer, "plexer"), { recursive: true });
            const hooksPath = join(workPlexer, ".agents", "hooks.json");
            const builtHooksRaw = buildPlexerAgyHooksJson(
                "/opt/plexer/plexer-hook-run.sh",
                "/opt/plexer/plexer-hook-client.cjs",
            );
            const builtHooks = JSON.parse(builtHooksRaw)["plexer-hooks"];
            const repoHooks = JSON.parse(readFileSync(join(ROOT, "hooks.json"), "utf8")).plexer;
            assert.equal(builtHooks.PreToolUse[0].matcher, repoHooks.PreToolUse[0].matcher);
            assert.equal(builtHooks.PostToolUse[0].matcher, repoHooks.PostToolUse[0].matcher);
            assert.doesNotMatch(builtHooks.PreToolUse[0].matcher, /\b(?:read_file|view_file)\b/);
            assert.doesNotMatch(builtHooks.PostToolUse[0].matcher, /\b(?:read_file|view_file)\b/);
            writeFileSync(hooksPath, builtHooksRaw);
            writeFileSync(
                join(workPlexer, ".agents", "agents", "bench-plexer.md"),
                makeAgyAgentMd({
                    name: "bench-plexer",
                    description: "plexer",
                    body: "Work.",
                    hooksPath,
                    inheritMcp: false,
                }),
            );
            const plexerEnv = { PLEXER_DISABLE_HOOKS: "0", PLEXER_DAEMON_SOCK: join(dir, "plexerd.sock") };
            assert.deepEqual(
                verifyAgyIsolation({
                    setup: "plexer",
                    workDir: workPlexer,
                    sterileHomeDir: sterilePlexer.homeDir,
                    env: plexerEnv,
                }),
                { ok: true },
            );
            rmSync(hooksPath);
            assert.throws(
                () =>
                    verifyAgyIsolation({
                        setup: "plexer",
                        workDir: workPlexer,
                        sterileHomeDir: sterilePlexer.homeDir,
                        env: plexerEnv,
                    }),
                /missing \.agents\/hooks\.json/,
            );
            sterilePlexer.cleanup();

            // 3. Valid codegraph arm passes; loose permissions on mcp_config fails
            const sterileCg = createSterileBenchHome("iso-cg", { tmpRoot: dir, realHome: join(dir, "empty-real") });
            const workCg = initWorkRepo("repo-cg");
            mkdirSync(join(workCg, ".agents", "agents"), { recursive: true });
            mkdirSync(join(workCg, ".codegraph"), { recursive: true });
            writeFileSync(
                join(workCg, ".agents", "agents", "bench-codegraph.md"),
                makeAgyAgentMd({ name: "bench-codegraph", description: "cg", body: "Work.", inheritMcp: true }),
            );
            const { mcpPath } = writeCodegraphMcpConfig(sterileCg.homeDir, workCg);
            const cgEnv = { PLEXER_DISABLED: "1", PLEXER_DISABLE_HOOKS: "1" };
            assert.deepEqual(
                verifyAgyIsolation({
                    setup: "codegraph",
                    workDir: workCg,
                    sterileHomeDir: sterileCg.homeDir,
                    env: cgEnv,
                }),
                { ok: true },
            );
            chmodSync(mcpPath, 0o644);
            assert.throws(
                () =>
                    verifyAgyIsolation({
                        setup: "codegraph",
                        workDir: workCg,
                        sterileHomeDir: sterileCg.homeDir,
                        env: cgEnv,
                    }),
                /expected 600/,
            );
            sterileCg.cleanup();
        });
    });

    it("formats wall time, thinking tokens, drift warnings, and --compare tables for Neon vs Helium", () => {
        const tasks = [
            { project: "zod", commit: "1".repeat(40) },
            { project: "click", commit: "2".repeat(40) },
        ];
        const mkRow = (task, setup, model, overrides) => ({
            project: task.project,
            commit: task.commit,
            setup,
            model,
            passed: true,
            technical: false,
            timedOut: false,
            leakDetected: false,
            usd: 1.0,
            seconds: 100,
            turns: 10,
            calls: 12,
            toolUses: setup === "none" ? 0 : 2,
            notes: setup === "plexer" ? 2 : 0,
            driftWarnings: setup === "plexer" ? 1 : 0,
            setupSeconds: setup === "none" ? 0 : 1.5,
            tokens: {
                input: 10_000,
                output: 8_000,
                thinking: 5_000,
                cacheRead: 100_000,
                cacheWrite5m: 20_000,
                cacheWrite1h: 0,
            },
            ...overrides,
        });

        const neonRuns = [
            mkRow(tasks[0], "none", "gemini-4-neon-high", { usd: 2.0, seconds: 200 }),
            mkRow(tasks[0], "plexer", "gemini-4-neon-high", { usd: 1.4, seconds: 150, driftWarnings: 2 }),
            mkRow(tasks[0], "codegraph", "gemini-4-neon-high", { usd: 2.2, seconds: 220 }),
            mkRow(tasks[1], "none", "gemini-4-neon-high", { usd: 2.0, seconds: 100 }),
            mkRow(tasks[1], "plexer", "gemini-4-neon-high", { usd: 1.6, seconds: 80, driftWarnings: 1 }),
            mkRow(tasks[1], "codegraph", "gemini-4-neon-high", { usd: 1.8, seconds: 120, passed: false }),
        ];

        const heliumRuns = [
            mkRow(tasks[0], "none", "gemini-helium-high", { usd: 1.0, seconds: 120 }),
            mkRow(tasks[0], "plexer", "gemini-helium-high", { usd: 0.8, seconds: 90, driftWarnings: 1 }),
            mkRow(tasks[0], "codegraph", "gemini-helium-high", { usd: 1.1, seconds: 130 }),
            mkRow(tasks[1], "none", "gemini-helium-high", { usd: 1.0, seconds: 80 }),
            mkRow(tasks[1], "plexer", "gemini-helium-high", { usd: 0.7, seconds: 60, driftWarnings: 0 }),
            mkRow(tasks[1], "codegraph", "gemini-helium-high", { usd: 0.9, seconds: 90 }),
        ];

        const report = reportLive(tasks, neonRuns);
        assert.match(report, /Wall med \| Wall mean \| Wall vs none/);
        assert.match(report, /Thinking \| Called the tool \| Got its notes \| Drift warns/);
        assert.match(report, /\| plexer \| 2\/2 \| 0 \(0 to 0\) \| \$3\.00 \| -25% .* \| 115s \| 115s \| -23%/);
        assert.match(report, /3 \(2\/2\)/); // 2 + 1 drift warnings across 2/2 tasks
        assert.match(report, /Leaks detected: 0\./);

        const cmp = compareLive(tasks, neonRuns, heliumRuns);
        assert.match(cmp, /gemini-4-neon-high Solved \| gemini-helium-high Solved/);
        assert.match(cmp, /gemini-4-neon-high Cost \| gemini-helium-high Cost/);
        assert.match(cmp, /gemini-4-neon-high Wall med\/mean \| gemini-helium-high Wall med\/mean/);
        assert.match(cmp, /gemini-4-neon-high Out\/Think \| gemini-helium-high Out\/Think/);
        assert.match(cmp, /gemini-4-neon-high: 2\/2 complete/);
        assert.match(cmp, /gemini-helium-high: 2\/2 complete/);
    });

    it("deterministically selects 12 tasks in bench/live/tasks-12.json matching spec", () => {
        const all = JSON.parse(readFileSync(join(ROOT, "bench/live/tasks.json"), "utf8"));
        const sub = JSON.parse(readFileSync(join(ROOT, "bench/live/tasks-12.json"), "utf8"));
        assert.equal(sub.length, 12);
        const byProject = (list, p) => list.filter((t) => t.project === p);
        assert.equal(byProject(sub, "zod").length, 4);
        assert.equal(byProject(sub, "zod").filter((t) => t.files.length > 1).length, 3);
        assert.equal(byProject(sub, "zod").filter((t) => t.files.length === 1).length, 1);
        assert.equal(byProject(sub, "click").length, 4);
        assert.equal(byProject(sub, "click").filter((t) => t.files.length > 1).length, 3);
        assert.equal(byProject(sub, "click").filter((t) => t.files.length === 1).length, 1);
        assert.equal(byProject(sub, "clap").length, 4);
        assert.equal(byProject(sub, "clap").filter((t) => t.files.length > 1).length, 2);
        assert.equal(byProject(sub, "clap").filter((t) => t.files.length === 1).length, 2);
        const allCommits = new Set(all.map((t) => t.commit));
        for (const t of sub) assert.ok(allCommits.has(t.commit));
    });

    it("applies live audit fixes: hardened OUTSIDE regex, deduplicated timed-out output_tokens, and non-null turns mean", () => {
        for (const cmd of [
            "git -C /other/repo log -1",
            "git --git-dir=/tmp/r fetch origin",
            "python -c 'import httpx; httpx.get(\"https://a\")'",
            "python -c 'import aiohttp'",
            "python -c 'import socket; socket.create_connection((\"a\", 80))'",
            'node -e \'require("http").get("http://example.com")\'',
            "bunx vitest --version",
            "nc example.com 80",
        ]) {
            assert.match(cmd, OUTSIDE, `expected OUTSIDE to match: ${cmd}`);
        }
        for (const cmd of ["pytest tests/test_socket.py", "cargo test", "git status", "git diff HEAD"]) {
            assert.doesNotMatch(cmd, OUTSIDE, `did not expect OUTSIDE to match: ${cmd}`);
        }

        // Timed-out assistant events sharing message.id must deduplicate blocks and exclude thinking signatures
        const sig = "X".repeat(2000);
        const dupMsg = {
            id: "msg_1",
            usage: {
                input_tokens: 100,
                cache_read_input_tokens: 500,
                cache_creation_input_tokens: 0,
                output_tokens: 1,
            },
            content: [
                { type: "thinking", thinking: "abcd".repeat(10), signature: sig },
                { type: "text", text: "hello world!" },
            ],
        };
        const tokens = tokensOf(
            [
                { type: "assistant", message: dupMsg },
                { type: "assistant", message: dupMsg },
                { type: "assistant", message: dupMsg },
            ],
            undefined,
        );
        // 40 thinking chars + 12 text chars = 52 chars => 13 tokens (never inflated by 3x dupes or 2000-char signature)
        assert.equal(tokens.output, 13);
        assert.equal(tokens.input, 100);
        assert.equal(tokens.cacheRead, 500);

        // Timed-out turns: null must NOT drag down mean turns by averaging as 0
        const tasks = [
            { project: "zod", commit: "a".repeat(40) },
            { project: "zod", commit: "b".repeat(40) },
        ];
        const mk = (task, setup, turns) => ({
            project: task.project,
            commit: task.commit,
            setup,
            passed: turns !== null,
            technical: false,
            timedOut: turns === null,
            usd: 1,
            seconds: 10,
            turns,
            calls: 1,
            toolUses: 0,
            notes: 0,
            setupSeconds: 0,
            tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0 },
        });
        const rep = reportLive(tasks, [
            mk(tasks[0], "none", 20),
            mk(tasks[0], "plexer", 10),
            mk(tasks[0], "codegraph", 12),
            mk(tasks[1], "none", null),
            mk(tasks[1], "plexer", 14),
            mk(tasks[1], "codegraph", 12),
        ]);
        // none has [20, null] => mean must be 20.0 (not 10.0!)
        assert.match(rep, /\| none \| 20\.0 \|/);
        assert.match(rep, /\| plexer \| 12\.0 \|/);
    });

    it("does not false-match sterile HOME path strings (plexer-agy-bench-home-*) as plexer toolUses", () => {
        withTempDir((dir) => {
            const transcriptPath = join(dir, "tool-uses-regex.jsonl");
            writeFileSync(
                transcriptPath,
                `${JSON.stringify({
                    type: "PLANNER_RESPONSE",
                    model: "gemini-4-neon-high",
                    input_tokens: 1000,
                    output_tokens: 200,
                    tool_calls: [
                        // False positives that must NOT be counted as plexer toolUses
                        {
                            name: "run_command",
                            args: { CommandLine: "HOME=/tmp/plexer-agy-bench-home-abc123 pytest tests/" },
                        },
                        {
                            name: "run_command",
                            args: { CommandLine: "pytest /tmp/plexer-agy-bench-home-xyz/work/tests/test_a.py" },
                        },
                        {
                            name: "run_command",
                            args: { CommandLine: "cat /var/tmp/plexer-agy-bench-home-999/.cache/log" },
                        },
                        { name: "run_command", args: { CommandLine: 'rg "plexer" src/' } },
                        { name: "run_command", args: { CommandLine: 'echo "plexer test"' } },
                        { name: "run_command", args: { CommandLine: "git log --grep=plexer -n 5" } },
                        // True positives that MUST be counted as plexer toolUses
                        { name: "run_command", args: { CommandLine: 'plexer explore "retry"' } },
                        { name: "run_command", args: { CommandLine: 'cd /repo && plexer batch "read a.js --fold"' } },
                        { name: "run_command", args: { CommandLine: "PLEXER_NO_DAEMON=1 plexer test -- -k retry" } },
                        { name: "run_command", args: { CommandLine: "/home/u/.local/bin/plexer callers foo" } },
                        { name: "run_command", args: { CommandLine: "node bin/plexer.js read a.js:L1-L20" } },
                        { name: "run_command", args: { CommandLine: "npx --no-install plexer exec -- pytest -q" } },
                    ],
                })}\n`,
                "utf8",
            );
            const parsed = parseAgyTranscript(transcriptPath, { setup: "plexer", model: "gemini-4-neon-high" });
            assert.equal(parsed.calls, 12);
            assert.equal(parsed.toolUses, 6, "only the 6 actual plexer CLI invocations should count as toolUses");
        });
    });

    it("validates --plexer-env overrides, derives hooks.json dynamically, asserts which plexer isolation, and tracks middleTruncations/report economics", () => {
        // 1. parsePlexerEnvOverrides allows safe PLEXER_* and rejects unsafe/forbidden keys
        assert.deepEqual(parsePlexerEnvOverrides(["PLEXER_TERSE=1", "PLEXER_COMPACT_HASHES=1"]), {
            PLEXER_COMPACT_HASHES: "1",
            PLEXER_TERSE: "1",
        });
        assert.throws(() => parsePlexerEnvOverrides(["PATH=/tmp"]), /only uppercase PLEXER_\*/);
        assert.throws(() => parsePlexerEnvOverrides(["PLEXER_DISABLED=1"]), /forbidden --plexer-env key/);
        assert.throws(() => parsePlexerEnvOverrides(["PLEXER_DAEMON_SOCK=/tmp/s"]), /forbidden --plexer-env key/);
        assert.throws(() => parsePlexerEnvOverrides(["PLEXER_PKG_ROOT=/tmp/p"]), /forbidden --plexer-env key/);
        assert.throws(() => parsePlexerEnvOverrides(["NO_EQUALS"]), /expected KEY=VAL/);

        withTempDir((dir) => {
            // 2. Dynamic hooks.json derivation reflects custom source hooks.json matchers/timeouts without hardcoding
            const fakePkg = join(dir, "packed", "lib", "node_modules", "@plexer", "cli");
            mkdirSync(join(fakePkg, "bin"), { recursive: true });
            const customHooksPath = join(fakePkg, "hooks.json");
            writeFileSync(
                customHooksPath,
                JSON.stringify({
                    plexer: {
                        SessionStart: [
                            {
                                type: "command",
                                command: "sh ./bin/plexer-hook-run.sh ./bin/plexer-hook-client.cjs agy-session-start",
                                timeout: 7,
                            },
                        ],
                        PreInvocation: [
                            {
                                type: "command",
                                command: "sh ./bin/plexer-hook-run.sh ./bin/plexer-hook-client.cjs agy-pre-invocation",
                                timeout: 19,
                            },
                        ],
                        PreToolUse: [
                            {
                                matcher: "run_command|custom_tool",
                                hooks: [
                                    {
                                        type: "command",
                                        command:
                                            "sh ./bin/plexer-hook-run.sh ./bin/plexer-hook-client.cjs agy-pre-tool",
                                        timeout: 11,
                                    },
                                ],
                            },
                        ],
                        PostToolUse: [
                            {
                                matcher: "edit_file|custom_edit",
                                hooks: [
                                    {
                                        type: "command",
                                        command:
                                            "sh ./bin/plexer-hook-run.sh ./bin/plexer-hook-client.cjs agy-post-tool",
                                        timeout: 13,
                                    },
                                ],
                            },
                        ],
                        Stop: [
                            {
                                type: "command",
                                command: "sh ./bin/plexer-hook-run.sh ./bin/plexer-hook-client.cjs agy-stop",
                                timeout: 12,
                            },
                        ],
                    },
                }),
            );
            const derived = JSON.parse(
                buildPlexerAgyHooksJson(
                    join(fakePkg, "bin", "plexer-hook-run.sh"),
                    join(fakePkg, "bin", "plexer-hook-client.cjs"),
                    {
                        sourceHooksPath: customHooksPath,
                    },
                ),
            )["plexer-hooks"];
            assert.equal(derived.PreToolUse[0].matcher, "run_command|custom_tool");
            assert.equal(derived.PostToolUse[0].matcher, "edit_file|custom_edit");
            assert.equal(derived.SessionStart[0].timeout, 7);
            assert.match(
                derived.PostToolUse[0].hooks[0].command,
                /packed\/lib\/node_modules\/@plexer\/cli\/bin\/plexer-hook-run\.sh/,
            );

            // 3. verifyAgyIsolation asserts `which plexer` inside packedPlexerPrefix
            const packedPrefix = join(dir, "packed");
            const packedBin = join(packedPrefix, "bin");
            const outsideBin = join(dir, "outside-bin");
            mkdirSync(packedBin, { recursive: true });
            mkdirSync(outsideBin, { recursive: true });
            writeFileSync(join(packedBin, "plexer"), "#!/bin/sh\nexit 0\n");
            writeFileSync(join(outsideBin, "plexer"), "#!/bin/sh\nexit 0\n");
            chmodSync(join(packedBin, "plexer"), 0o755);
            chmodSync(join(outsideBin, "plexer"), 0o755);

            const sterile = createSterileBenchHome("which-check", { tmpRoot: dir, realHome: join(dir, "empty-h") });
            const work = join(dir, "repo");
            mkdirSync(join(work, ".agents", "agents"), { recursive: true });
            mkdirSync(join(work, "plexer"), { recursive: true });
            const hPath = join(work, ".agents", "hooks.json");
            writeFileSync(
                hPath,
                buildPlexerAgyHooksJson(
                    join(fakePkg, "bin", "plexer-hook-run.sh"),
                    join(fakePkg, "bin", "plexer-hook-client.cjs"),
                ),
            );
            writeFileSync(
                join(work, ".agents", "agents", "bench-plexer.md"),
                makeAgyAgentMd({
                    name: "bench-plexer",
                    description: "p",
                    body: "Work.",
                    hooksPath: hPath,
                    inheritMcp: false,
                }),
            );
            assert.deepEqual(
                verifyAgyIsolation({
                    setup: "plexer",
                    workDir: work,
                    sterileHomeDir: sterile.homeDir,
                    packedPlexerPrefix: packedPrefix,
                    env: {
                        PLEXER_DISABLE_HOOKS: "0",
                        PLEXER_DAEMON_SOCK: join(dir, "d.sock"),
                        PATH: `${packedBin}:${outsideBin}`,
                    },
                }),
                { ok: true },
            );
            assert.throws(
                () =>
                    verifyAgyIsolation({
                        setup: "plexer",
                        workDir: work,
                        sterileHomeDir: sterile.homeDir,
                        packedPlexerPrefix: packedPrefix,
                        env: {
                            PLEXER_DISABLE_HOOKS: "0",
                            PLEXER_DAEMON_SOCK: join(dir, "d.sock"),
                            PATH: `${outsideBin}:${packedBin}`,
                        },
                    }),
                /which plexer/,
            );

            // 4. configureAgyArm injects plexerEnv ONLY into plexer arm (never into none arm)
            const noneWork = join(dir, "none-work");
            mkdirSync(noneWork, { recursive: true });
            execFileSync("git", ["init", "-q"], { cwd: noneWork });
            const noneCfg = configureAgyArm({
                setup: "none",
                workDir: noneWork,
                runDir: dir,
                sterileHome: sterile,
                plexerEnv: { PLEXER_COMPACT_HASHES: "1" },
            });
            assert.equal(noneCfg.env.PLEXER_COMPACT_HASHES, undefined);
            assert.deepEqual(noneCfg.plexerEnv, {});
            sterile.cleanup();

            // 5. parseAgyTranscript counts >10KB AGY middle truncations and preToolHookErrors
            const txPath = join(dir, "trunc.jsonl");
            writeFileSync(
                txPath,
                `${[
                    {
                        type: "GENERIC",
                        content: "Command output:\n<truncated 12000 of 22000 bytes from the middle of the output>\n",
                    },
                    {
                        type: "GENERIC",
                        content: "Small output:\n<truncated 100 of 8000 bytes from the middle of the output>\n",
                    },
                    {
                        type: "GENERIC",
                        content: "failed to unmarshal result from hook plexer-hooks",
                    },
                ]
                    .map((s) => JSON.stringify(s))
                    .join("\n")}\n`,
            );
            const parsedTx = parseAgyTranscript(txPath, { setup: "plexer", model: "gemini-4-neon-high" });
            assert.equal(parsedTx.middleTruncations, 1, "only >10240B truncations should count");
            assert.equal(parsedTx.preToolHookErrors, 1);
        });

        // 6. Enriched reportLive economics helpers and table
        const tasks = [
            { project: "p", commit: "1".repeat(40) },
            { project: "p", commit: "2".repeat(40) },
            { project: "p", commit: "3".repeat(40) },
        ];
        const mk = (task, setup, extra) => ({
            project: task.project,
            commit: task.commit,
            setup,
            model: "gemini-4-neon-high",
            passed: true,
            technical: false,
            timedOut: false,
            leakDetected: false,
            usd: 1.0,
            seconds: 100,
            turns: 10,
            calls: 10,
            toolUses: setup === "none" ? 0 : 3,
            notes: setup === "plexer" ? 2 : 0,
            driftWarnings: 0,
            middleTruncations: setup === "none" ? 2 : 0,
            setupSeconds: 1,
            tokens: {
                input: 50_000,
                cacheWrite5m: 50_000,
                cacheWrite1h: 0,
                cacheRead: 900_000,
                output: 40_000,
                thinking: 30_000,
            },
            ...extra,
        });
        const runs = [
            mk(tasks[0], "none", { passed: true, usd: 2.0, seconds: 200 }),
            mk(tasks[0], "plexer", { passed: true, usd: 1.0, seconds: 120 }),
            mk(tasks[1], "none", { passed: false, usd: 2.0, seconds: 200 }),
            mk(tasks[1], "plexer", { passed: true, usd: 1.5, seconds: 150 }),
            mk(tasks[2], "none", { passed: false, usd: 1.0, seconds: 100 }),
            mk(tasks[2], "plexer", { passed: false, usd: 1.2, seconds: 110 }),
        ];
        const items = tasks.map((task) => ({
            task,
            none: runs.find((r) => r.commit === task.commit && r.setup === "none"),
            plexer: runs.find((r) => r.commit === task.commit && r.setup === "plexer"),
        }));
        assert.equal(Number(computeKvCacheHitRate(items.map((i) => i.plexer)).toFixed(3)), 0.9);
        const buckets = computeUsdBuckets([items[0].plexer]);
        // thinking: 30k*15/1e6=0.45, cacheRead: 900k*0.15/1e6=0.135, in+w: 100k*3/1e6=0.30, non-think out: 10k*15/1e6=0.15
        assert.equal(Number(buckets.thinking.toFixed(3)), 0.45);
        assert.equal(Number(buckets.cacheRead.toFixed(3)), 0.135);
        assert.equal(Number(buckets.inputAndCacheWrite.toFixed(3)), 0.3);
        assert.equal(Number(buckets.output.toFixed(3)), 0.15);
        assert.deepEqual(computeWinCounts(items, "plexer"), { usdWins: 2, wallWins: 2, total: 3 });
        assert.deepEqual(computeMcNemarFlips(items, "plexer"), { ss: 1, us: 1, su: 0, uu: 1 });
        const rep = reportLive(tasks, runs, ["none", "plexer"]);
        assert.match(rep, /KV hit \| USD \(Think \/ CacheR \/ In\+W \/ Out\) \| USD wins \| Wall wins \| McNemar/);
        assert.match(rep, /\| plexer \| 90\.0% \| .* \| 2\/3 \| 2\/3 \| 1\/1\/0\/1 \| 0 \|/);
        assert.match(rep, /\| none \| 90\.0% \| .* \| – \| – \| – \| 6 \|/);
    });
});
