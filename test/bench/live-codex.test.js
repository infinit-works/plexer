import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, test } from "node:test";
import {
    buildCodexCliArgs,
    buildCodexConfigToml,
    buildPlexerCodexHooksJson,
    computeCodexCostUsd,
    createSterileCodexHome,
    isCodexModel,
    parseCodexJsonl,
    resolveCodexPricing,
    verifyCodexIsolation,
} from "../../bench/live/codex-runner.js";

const tempDirs = [];

function mkTemp(prefix) {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
}

afterEach(() => {
    while (tempDirs.length) rmSync(tempDirs.pop(), { recursive: true, force: true });
});

describe("Wave 9 Track 9D: Codex CLI live benchmark runner", () => {
    test("isCodexModel and resolveCodexPricing / computeCodexCostUsd classify models and price cached vs uncached tokens", () => {
        assert.equal(isCodexModel("gpt-5.3-codex"), true);
        assert.equal(isCodexModel("gpt-5.4"), true);
        assert.equal(isCodexModel("o4-mini"), true);
        assert.equal(isCodexModel("codex-mini-latest"), true);
        assert.equal(isCodexModel("gemini-4-neon-high"), false);
        assert.equal(isCodexModel("claude-opus-5-6"), false);

        const p = resolveCodexPricing("gpt-5.3-codex");
        assert.equal(p.modelKey, "gpt-5.3-codex");
        assert.equal(p.unknownModel, false);

        const { usd } = computeCodexCostUsd({
            model: "gpt-5.3-codex",
            tokens: { input: 200_000, cacheRead: 1_000_000, output: 100_000 },
        });
        // 0.2 * 1.75 + 1.0 * 0.175 + 0.1 * 14.0 = 0.35 + 0.175 + 1.4 = 1.925
        assert.equal(usd, 1.925);
    });

    test("createSterileCodexHome links only auth files and never leaks personal config/hooks/AGENTS.md", () => {
        const fakeRealHome = mkTemp("plexer-codex-real-");
        const fakeCodex = join(fakeRealHome, ".codex");
        mkdirSync(fakeCodex, { recursive: true });
        writeFileSync(join(fakeCodex, "auth.json"), '{"token":"ok"}\n');
        writeFileSync(join(fakeCodex, "config.toml"), "personal = true\n");
        writeFileSync(join(fakeCodex, "hooks.json"), '{"hooks":{}}\n');
        writeFileSync(join(fakeCodex, "AGENTS.md"), "# personal rules\n");

        const sterile = createSterileCodexHome("unit-test", {
            realHome: fakeRealHome,
            realCodexHome: fakeCodex,
            tmpRoot: tmpdir(),
        });
        tempDirs.push(sterile.homeDir);

        assert.equal(existsSync(join(sterile.codexDir, "auth.json")), true);
        assert.equal(existsSync(join(sterile.codexDir, "config.toml")), false);
        assert.equal(existsSync(join(sterile.codexDir, "hooks.json")), false);
        assert.equal(existsSync(join(sterile.codexDir, "AGENTS.md")), false);
    });

    test("buildPlexerCodexHooksJson, buildCodexConfigToml, buildCodexCliArgs, and verifyCodexIsolation enforce arm isolation", () => {
        const hooks = buildPlexerCodexHooksJson("/tmp/shim/plexer");
        assert.ok(hooks.hooks.UserPromptSubmit?.length);
        assert.ok(hooks.hooks.PreToolUse?.length);
        assert.ok(hooks.hooks.PostToolUse?.length);
        assert.ok(hooks.hooks.Stop?.length);

        const tomlPlexer = buildCodexConfigToml({ setup: "plexer" });
        assert.match(tomlPlexer, /\[features\]\ncodex_hooks = true/);
        const tomlCg = buildCodexConfigToml({ setup: "codegraph", workDir: "/tmp/repo", codegraphBin: "/bin/cg" });
        assert.match(tomlCg, /\[mcp_servers\.codegraph\]/);

        const args = buildCodexCliArgs({
            model: "gpt-5.3-codex",
            effort: "high",
            workDir: "/tmp/repo",
            prompt: "Fix bug",
        });
        assert.deepEqual(args, [
            "exec",
            "--json",
            "--dangerously-bypass-approvals-and-sandbox",
            "--skip-git-repo-check",
            "--model",
            "gpt-5.3-codex",
            "-c",
            "model_reasoning_effort=high",
            "-C",
            "/tmp/repo",
            "Fix bug",
        ]);

        const homeDir = mkTemp("plexer-codex-iso-");
        const codexDir = join(homeDir, ".codex");
        const workDir = mkTemp("plexer-codex-work-");
        mkdirSync(codexDir, { recursive: true });
        writeFileSync(join(codexDir, "config.toml"), buildCodexConfigToml({ setup: "none" }));
        writeFileSync(join(codexDir, "AGENTS.md"), "# base\n");
        verifyCodexIsolation({
            setup: "none",
            workDir,
            sterileHomeDir: homeDir,
            codexDir,
            env: { HOME: homeDir, CODEX_HOME: codexDir },
        });
        writeFileSync(join(codexDir, "hooks.json"), "{}");
        assert.throws(
            () =>
                verifyCodexIsolation({
                    setup: "none",
                    workDir,
                    sterileHomeDir: homeDir,
                    codexDir,
                    env: { HOME: homeDir, CODEX_HOME: codexDir },
                }),
            /contaminated/,
        );
    });

    test("parseCodexJsonl extracts usage, USD cost, toolUses, driftWarnings, leaks, and auth errors", () => {
        const events = [
            { type: "thread.started", thread_id: "thr_123" },
            {
                type: "item.completed",
                item: {
                    type: "command_execution",
                    command: 'plexer explore "route matching"',
                    aggregated_output: "[plexer] Top places:\nsrc/router.ts\n",
                },
            },
            {
                type: "item.completed",
                item: {
                    type: "file_change",
                    output: "⚠ contract break: src/caller.ts:L12",
                },
            },
            {
                type: "turn.completed",
                usage: { input_tokens: 150_000, cached_input_tokens: 100_000, output_tokens: 20_000 },
            },
        ];
        const stdout = events.map((e) => JSON.stringify(e)).join("\n");
        const parsed = parseCodexJsonl(stdout, { setup: "plexer", model: "gpt-5.3-codex" });
        assert.equal(parsed.threadId, "thr_123");
        assert.equal(parsed.turns, 1);
        assert.equal(parsed.calls, 2);
        assert.equal(parsed.toolUses, 1);
        assert.equal(parsed.notes, 1);
        assert.equal(parsed.driftWarnings, 1);
        assert.equal(parsed.leakDetected, false);
        assert.deepEqual(parsed.tokens, {
            input: 50_000,
            cacheWrite5m: 0,
            cacheWrite1h: 0,
            cacheRead: 100_000,
            output: 20_000,
        });
        assert.ok(parsed.usd > 0);

        const leaked = parseCodexJsonl(stdout, { setup: "none", model: "gpt-5.3-codex" });
        assert.equal(leaked.leakDetected, true);

        const failed = parseCodexJsonl(JSON.stringify({ type: "error", message: "429 insufficient_quota exceeded" }), {
            setup: "none",
            exitCode: 1,
        });
        assert.equal(failed.isError, true);
        assert.match(failed.authOrQuotaError, /insufficient_quota/);
    });

    test("bench/live.js CLI accepts --agent codex without rejecting the agent name", () => {
        // Passing an unknown agent fails, while --agent codex with --report on empty files succeeds cleanly.
        const tmp = mkTemp("plexer-live-cli-");
        const tasksFile = join(tmp, "tasks.json");
        const runsFile = join(tmp, "runs.jsonl");
        writeFileSync(tasksFile, "[]\n");
        writeFileSync(runsFile, "");
        const out = execFileSync(
            process.execPath,
            ["bench/live.js", "--agent", "codex", "--report", "--tasks", tasksFile, "--runs", runsFile],
            { cwd: process.cwd(), encoding: "utf8" },
        );
        assert.equal(typeof out, "string");
    });
});
