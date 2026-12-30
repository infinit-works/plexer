import "../helpers/surface-helpers.js";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { installClaudeGlobal, runInit } from "../../src/claude/init.js";
import { mergePlexerHooks } from "../../src/claude/settings-merge.js";
import { rewriteShellExplorationCommand } from "../../src/hooks/agy/shell-rewrite.js";
import { codexHookEntries, codexHooksFeatureSection, stripCodexHooksFeature } from "../../src/hosts/hooks.js";
import { runHostsInit } from "../../src/hosts/init.js";
import {
    MCP_CODE_MODE_LAUNCH as BIN_LAUNCH,
    globalMcpLaunch,
    formatPlexerHookCommand,
    isPlexerEntry,
} from "../../src/util/config-write.js";
import { planInit, shouldSkipAntigravityAgentsMd } from "../../src/hosts/plan.js";
import { runRetract } from "../../src/hosts/retract.js";
import { runGlobalSetup } from "../../src/hosts/setup.js";
import { verifySetup } from "../../src/hosts/verify.js";
import { contextDirFor } from "../../src/util/paths.js";

const makeTempDir = (prefix) => mkdtempSync(join(tmpdir(), prefix));

describe("Worker 3 regression tests (hooks, hosts, Claude integration)", () => {
    it("Finding #1: single-quotes literal global Claude hook paths, escapes win32 quotes, and preserves isPlexerEntry recognition", () => {
        const weirdHome = makeTempDir("plexer-f1-$(id)`x`\"o'brien-");
        try {
            mkdirSync(join(weirdHome, ".claude"), { recursive: true });
            installClaudeGlobal(weirdHome, { hooks: true, mcp: false });
            installClaudeGlobal(weirdHome, { hooks: true, mcp: false });

            const settings = JSON.parse(readFileSync(join(weirdHome, ".claude", "settings.json"), "utf8"));
            assert.equal(settings.hooks.PreToolUse.length, 1, "re-installing global hooks must remain idempotent");
            const cmd = settings.hooks.PreToolUse[0].hooks[0].command;

            if (process.platform !== "win32") {
                assert.equal(
                    cmd.includes(`"${weirdHome}`),
                    false,
                    "literal global home path must not be double-quoted",
                );
                assert.ok(cmd.includes("plexer-hooks.cjs'"), "literal global shim path must be single-quoted");
            }
            for (const blocks of Object.values(settings.hooks)) {
                for (const block of blocks) {
                    for (const hook of block.hooks) {
                        assert.equal(
                            isPlexerEntry(hook),
                            true,
                            `isPlexerEntry must recognize generated global hook: ${hook.command}`,
                        );
                    }
                }
            }

            // Repo-scoped hooks keep double-quoted ${CLAUDE_PROJECT_DIR:-.}
            const repoHooks = mergePlexerHooks({}).merged.hooks;
            const repoCmd = repoHooks.PreToolUse[0].hooks[0].command;
            if (process.platform !== "win32") {
                assert.ok(repoCmd.includes('"${CLAUDE_PROJECT_DIR:-.}/.claude/helpers/plexer-hooks.cjs"'));
            }
            assert.equal(isPlexerEntry(repoHooks.PreToolUse[0].hooks[0]), true);

            // Windows formatPlexerHookCommand escapes embedded quotes and is recognized by isPlexerEntry
            const winCmd = formatPlexerHookCommand('C:\\Users\\a"b\\.claude\\helpers\\plexer-hooks.cjs', "post-edit", {
                platform: "win32",
            });
            assert.equal(winCmd, 'node "C:\\Users\\a\\"b\\.claude\\helpers\\plexer-hooks.cjs" post-edit');
            assert.equal(isPlexerEntry({ type: "command", command: winCmd }), true);
        } finally {
            rmSync(weirdHome, { recursive: true, force: true });
        }
    });

    it("Finding #7: tryRewriteGitLogCommand inserts flags before pathspecs and guards -n<N> and -L", () => {
        const repo = makeTempDir("plexer-f7-gitlog-");
        try {
            mkdirSync(contextDirFor(repo), { recursive: true });
            writeFileSync(join(repo, "README.md"), "hello\n");
            execFileSync("git", ["init", "-q"], { cwd: repo });
            execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repo });
            execFileSync("git", ["config", "user.name", "Test"], { cwd: repo });
            execFileSync("git", ["add", "README.md"], { cwd: repo });
            execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repo });

            const rwPath = rewriteShellExplorationCommand("git log README.md", { repoRoot: repo });
            assert.equal(rwPath, "git log --oneline -n 15 README.md");
            const out = execFileSync("sh", ["-c", rwPath], { cwd: repo, encoding: "utf8" });
            assert.match(out, /init/);

            assert.equal(
                rewriteShellExplorationCommand("git log -p README.md", { repoRoot: repo }),
                "git log -n 3 -p README.md",
            );
            assert.equal(
                rewriteShellExplorationCommand("git log --stat README.md", { repoRoot: repo }),
                "git log -n 15 --stat README.md",
            );
            assert.equal(rewriteShellExplorationCommand("git log -n5", { repoRoot: repo }), null);
            assert.equal(rewriteShellExplorationCommand("git log -n5 README.md", { repoRoot: repo }), null);
            assert.equal(rewriteShellExplorationCommand("git log -L 1,1:README.md", { repoRoot: repo }), null);
            assert.equal(rewriteShellExplorationCommand("git log -L1,1:README.md", { repoRoot: repo }), null);
        } finally {
            rmSync(repo, { recursive: true, force: true });
        }
    });

    it("Finding #17: retract --exclude gemini or --exclude antigravity protects shared ~/.gemini/skills/plexer", () => {
        for (const excluded of ["gemini", "antigravity"]) {
            const repo = makeTempDir("plexer-f17-repo-");
            const home = makeTempDir("plexer-f17-home-");
            try {
                const skillDir = join(home, ".gemini", "skills", "plexer");
                const skillFile = join(skillDir, "SKILL.md");
                mkdirSync(skillDir, { recursive: true });
                writeFileSync(skillFile, "---\nname: plexer\n---\nplexer skill\n");

                runRetract(repo, { home, apply: true, exclude: [excluded], cache: false });
                assert.equal(existsSync(skillDir), true, `excluding ${excluded} must keep ~/.gemini/skills/plexer`);
                assert.equal(
                    existsSync(skillFile),
                    true,
                    `excluding ${excluded} must keep ~/.gemini/skills/plexer/SKILL.md`,
                );
            } finally {
                rmSync(repo, { recursive: true, force: true });
                rmSync(home, { recursive: true, force: true });
            }
        }
    });

    it("Finding #25: CODEX_HOOK_DEFS registers dedicated codex-* event subcommands", () => {
        const entries = codexHookEntries("/tmp/codex-shim.cjs");
        const byEvent = new Map();
        for (const { event, entry } of entries) {
            (byEvent.get(event) ?? byEvent.set(event, []).get(event)).push(entry.hooks[0].command);
        }
        assert.ok(byEvent.get("UserPromptSubmit")[0].includes("codex-prompt"));
        assert.ok(byEvent.get("PreToolUse")[0].includes("codex-pre-tool"));
        assert.ok(byEvent.get("PostToolUse").some((c) => c.includes("codex-post-edit")));
        assert.ok(byEvent.get("PostToolUse").some((c) => c.includes("codex-post-tool")));
        assert.ok(byEvent.get("Stop")[0].includes("codex-stop"));
        assert.equal(
            entries.some((e) => /\bpre-tool-use\b|\bpost-tool-use\b/.test(e.entry.hooks[0].command)),
            false,
        );
    });

    it("Finding #26: planInit filters Claude writes and src/claude/init.js honors canonical BIN_LAUNCH, globalMcpLaunch, and flags", () => {
        const repo = makeTempDir("plexer-f26-repo-");
        const home = makeTempDir("plexer-f26-home-");
        try {
            const filtered = planInit(repo, {
                home,
                ids: ["claude"],
                global: false,
                hooks: false,
                mcp: false,
                skills: false,
                statusline: false,
            });
            assert.equal(filtered.length, 1);
            assert.deepEqual(
                filtered[0].writes.map((w) => w.path),
                [join(repo, ".claude", "settings.json")],
            );

            runInit(repo, {
                home,
                global: false,
                hooks: false,
                mcp: true,
                skills: false,
                statusline: false,
                build: false,
            });
            assert.equal(existsSync(join(repo, ".claude", "helpers", "plexer-statusline.cjs")), false);
            assert.equal(existsSync(join(repo, ".claude", "helpers", "plexer-hooks.cjs")), false);
            assert.equal(existsSync(join(repo, ".claude", "skills", "plexer", "SKILL.md")), false);
            const repoMcp = JSON.parse(readFileSync(join(repo, ".mcp.json"), "utf8"));
            assert.deepEqual(repoMcp.mcpServers.plexer, BIN_LAUNCH);

            mkdirSync(join(home, ".claude"), { recursive: true });
            installClaudeGlobal(home, { hooks: false, mcp: true, platform: "win32" });
            const winGlobalMcp = JSON.parse(readFileSync(join(home, ".claude.json"), "utf8"));
            assert.deepEqual(winGlobalMcp.mcpServers.plexer, globalMcpLaunch({ platform: "win32" }));
            assert.equal(winGlobalMcp.mcpServers.plexer.command, "node");
            assert.ok(winGlobalMcp.mcpServers.plexer.args.includes("--code-mode"));
        } finally {
            rmSync(repo, { recursive: true, force: true });
            rmSync(home, { recursive: true, force: true });
        }
    });

    it("Finding #27: stripCodexHooksFeature and codexHooksFeatureSection ignore TOML triple-quoted multiline strings", () => {
        // Fake [features] in multiline string before real [features]
        const beforeReal = [
            'note = """',
            "[features]",
            "codex_hooks = true # plexer",
            '"""',
            "",
            "[features]",
            "codex_hooks = true # plexer",
            "",
        ].join("\n");
        const strippedReal = stripCodexHooksFeature(beforeReal);
        assert.equal(strippedReal.found, true);
        assert.ok(
            strippedReal.rest.includes('note = """\n[features]\ncodex_hooks = true # plexer\n"""'),
            "multiline string must stay intact",
        );
        assert.equal(strippedReal.rest.split("[features]").length - 1, 1, "real [features] must be stripped");

        // Only fake [features] inside multiline string -> never mutate
        const onlyFake = "doc = '''\n[features]\ncodex_hooks = true # plexer\n'''\n";
        const untouched = stripCodexHooksFeature(onlyFake);
        assert.equal(untouched.found, false);
        assert.equal(untouched.rest, onlyFake);

        // Multiline string inside [features] containing fake header and fake key
        const insideFeat = [
            "[features]",
            'desc = """',
            "[other]",
            "codex_hooks = true # plexer",
            '"""',
            "codex_hooks = true # plexer",
            "[after]",
            "x = 1",
            "",
        ].join("\n");
        assert.equal(codexHooksFeatureSection(insideFeat).status, "configured");
        const strippedInside = stripCodexHooksFeature(insideFeat);
        assert.equal(strippedInside.found, true);
        assert.ok(strippedInside.rest.includes('desc = """\n[other]\ncodex_hooks = true # plexer\n"""'));
        assert.equal(strippedInside.rest.match(/codex_hooks = true # plexer/g)?.length, 1);
        assert.ok(strippedInside.rest.includes("[after]\nx = 1"));

        // Same multiline protection for current [features].hooks = true # plexer key
        const currentInsideFeat = [
            "[features]",
            'desc = """',
            "[other]",
            "hooks = true # plexer",
            '"""',
            "hooks = true # plexer",
            "[after]",
            "x = 1",
            "",
        ].join("\n");
        assert.equal(codexHooksFeatureSection(currentInsideFeat).status, "configured");
        const strippedCurrent = stripCodexHooksFeature(currentInsideFeat);
        assert.equal(strippedCurrent.found, true);
        assert.ok(strippedCurrent.rest.includes('desc = """\n[other]\nhooks = true # plexer\n"""'));
        assert.equal(strippedCurrent.rest.match(/hooks = true # plexer/g)?.length, 1);
        assert.ok(strippedCurrent.rest.includes("[after]\nx = 1"));
    });

    it("Q6: shouldSkipAntigravityAgentsMd and runHostsInit honor globalPluginInstalled after runGlobalSetup", () => {
        const repo = makeTempDir("plexer-q6-repo-");
        const home = makeTempDir("plexer-q6-home-");
        try {
            assert.equal(shouldSkipAntigravityAgentsMd(["antigravity"], { global: false }), false);
            assert.equal(
                shouldSkipAntigravityAgentsMd(["antigravity"], { global: false, globalPluginInstalled: true }),
                true,
            );
            assert.equal(
                shouldSkipAntigravityAgentsMd(["antigravity"], {
                    global: false,
                    globalPluginInstalled: true,
                    hooks: false,
                }),
                false,
            );
            assert.equal(
                shouldSkipAntigravityAgentsMd(["antigravity", "agents"], {
                    global: false,
                    globalPluginInstalled: true,
                }),
                false,
            );

            runGlobalSetup({ home, agents: ["antigravity"], bin: false, shim: false });
            const res = runHostsInit(repo, {
                home,
                agents: ["antigravity"],
                global: false,
                globalPluginInstalled: true,
            });
            assert.equal(res.written.length, 0);
            assert.equal(existsSync(join(repo, "AGENTS.md")), false);

            const resNoGlobal = runHostsInit(repo, { home, agents: ["antigravity"], global: false });
            assert.equal(resNoGlobal.written.length, 1);
            assert.equal(existsSync(join(repo, "AGENTS.md")), true);
        } finally {
            rmSync(repo, { recursive: true, force: true });
            rmSync(home, { recursive: true, force: true });
        }
    });

    it("Q7: verifySetup verifies Claude and Gemini targets end-to-end", () => {
        const home = makeTempDir("plexer-q7-home-");
        try {
            // Claude before ~/.claude exists
            const claudeAbsent = verifySetup({ home, agents: ["claude"], mcp: true });
            assert.equal(claudeAbsent.ok, false);
            assert.ok(claudeAbsent.components.some((c) => c.id === "claude-home" && c.status === "missing"));

            // Claude after setup
            mkdirSync(join(home, ".claude"), { recursive: true });
            runGlobalSetup({ home, agents: ["claude"], mcp: true, bin: false, shim: false });
            const claudeOk = verifySetup({ home, agents: ["claude"], mcp: true });
            assert.equal(claudeOk.ok, true, `expected Claude verifySetup ok: ${JSON.stringify(claudeOk.components)}`);
            assert.deepEqual(
                claudeOk.components.map((c) => [c.id, c.status]),
                [
                    ["claude-skill", "configured"],
                    ["claude-health-skill", "configured"],
                    ["claude-global-shim", "configured"],
                    ["claude-global-hooks", "configured"],
                    ["claude-global-mcp", "configured"],
                ],
            );

            // Detect stale Claude hooks
            const claudeSettingsPath = join(home, ".claude", "settings.json");
            const claudeSettings = JSON.parse(readFileSync(claudeSettingsPath, "utf8"));
            delete claudeSettings.hooks.Stop;
            writeFileSync(claudeSettingsPath, JSON.stringify(claudeSettings, null, 2));
            const claudeStale = verifySetup({ home, agents: ["claude"], mcp: true });
            assert.equal(claudeStale.ok, false);
            assert.equal(claudeStale.components.find((c) => c.id === "claude-global-hooks")?.status, "stale");

            // Gemini before setup
            const geminiAbsent = verifySetup({ home, agents: ["gemini"], mcp: true });
            assert.equal(geminiAbsent.ok, false);
            assert.ok(geminiAbsent.components.length >= 4);
            assert.ok(geminiAbsent.components.every((c) => c.status === "missing"));

            // Gemini after setup
            runGlobalSetup({ home, agents: ["gemini"], mcp: true, bin: false, shim: false });
            const geminiOk = verifySetup({ home, agents: ["gemini"], mcp: true });
            assert.equal(geminiOk.ok, true, `expected Gemini verifySetup ok: ${JSON.stringify(geminiOk.components)}`);
            assert.deepEqual(
                geminiOk.components.map((c) => [c.id, c.status]),
                [
                    ["gemini-skill", "configured"],
                    ["gemini-hook-shim-global", "configured"],
                    ["gemini-hooks-global", "configured"],
                    ["gemini-global-mcp", "configured"],
                ],
            );

            // Detect stale Gemini hooks
            const geminiSettingsPath = join(home, ".gemini", "settings.json");
            const geminiSettings = JSON.parse(readFileSync(geminiSettingsPath, "utf8"));
            delete geminiSettings.hooks.AfterTool;
            writeFileSync(geminiSettingsPath, JSON.stringify(geminiSettings, null, 2));
            const geminiStale = verifySetup({ home, agents: ["gemini"], mcp: true });
            assert.equal(geminiStale.ok, false);
            assert.equal(geminiStale.components.find((c) => c.id === "gemini-hooks-global")?.status, "stale");
        } finally {
            rmSync(home, { recursive: true, force: true });
        }
    });
});
