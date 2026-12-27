import "../helpers/surface-helpers.js";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { buildGraph } from "../../src/graph/build.js";
import { dispatchHostEvent } from "../../src/hooks/dispatch.js";
import { classifyExecFilterKind, compressCommandOutput, isCompoundShellCommand } from "../../src/exec/compress.js";
import { warmGrammars } from "../../src/graph/grammars.js";
import { allHostIds } from "../../src/hosts/registry.js";
import { planInit } from "../../src/hosts/plan.js";
import { changed, runRetract } from "../../src/hosts/retract.js";

const PLEXER_BIN = resolve(import.meta.dirname, "..", "..", "bin", "plexer.js");

function makeTempRepo(prefix = "plexer-harness-") {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    mkdirSync(join(dir, "src"), { recursive: true });
    writeFileSync(
        join(dir, "package.json"),
        JSON.stringify({ name: "harness-fixture", scripts: { test: "node --test", lint: "eslint ." } }, null, 2),
        "utf8",
    );
    writeFileSync(
        join(dir, "src", "billing.js"),
        [
            "export function computeInvoiceTotal(items, taxRate = 0.08) {",
            "    const subtotal = items.reduce((acc, item) => acc + item.price * item.qty, 0);",
            "    return Number((subtotal * (1 + taxRate)).toFixed(2));",
            "}",
            "",
            "export function formatReceipt(total) {",
            "    return `$${total.toFixed(2)}`;",
            "}",
            "",
        ].join("\n"),
        "utf8",
    );
    writeFileSync(
        join(dir, "src", "checkout.js"),
        [
            'import { computeInvoiceTotal, formatReceipt } from "./billing.js";',
            "export function runCheckout(items) {",
            "    const total = computeInvoiceTotal(items);",
            "    return formatReceipt(total);",
            "}",
            "",
        ].join("\n"),
        "utf8",
    );
    execFileSync("git", ["init", "-q"], { cwd: dir });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
    execFileSync("git", ["add", "."], { cwd: dir });
    execFileSync("git", ["-c", "commit.gpgsign=false", "commit", "-q", "-m", "init"], { cwd: dir });
    return dir;
}

describe("Cross-Harness Parity & Compound plexer exec Safety", () => {
    it("never runs single-tool git/test/lint parsers on compound shell commands or mangles JSON lines", () => {
        assert.equal(isCompoundShellCommand("git status --short && echo hi && cat plugin.json"), true);
        assert.equal(isCompoundShellCommand("node --test || true"), true);
        assert.equal(isCompoundShellCommand("git status --short; ls -la"), true);
        assert.equal(isCompoundShellCommand("git status --short | cat"), true);
        assert.equal(isCompoundShellCommand("git status --short"), false);
        assert.equal(isCompoundShellCommand('node --test "a && b"'), false);

        assert.equal(classifyExecFilterKind("git status --short && cat plugin.json"), "generic");
        assert.equal(classifyExecFilterKind("node --test && echo DONE"), "generic");
        assert.equal(classifyExecFilterKind("npx eslint . && echo DONE"), "generic");
        assert.equal(classifyExecFilterKind("git status --short"), "git");
        assert.equal(classifyExecFilterKind("node --test"), "tests");
        assert.equal(classifyExecFilterKind("npx eslint ."), "lint");

        // Compound command with 50 git status lines + JSON payload must preserve JSON verbatim
        const fakeStatus = Array.from({ length: 50 }, (_, i) => ` M src/file${i}.js`).join("\n");
        const jsonPayload = '{\n  "name": "plexer",\n  "version": "3.1.0",\n  "author": "Infinit Works"\n}';
        const combined = `${fakeStatus}\n=== PLUGIN ===\n${jsonPayload}\n`;
        const res = compressCommandOutput("git status --short && cat plugin.json", combined, {
            exitCode: 0,
            maxBytes: 8000,
        });
        assert.equal(res.kind, "generic");
        assert.ok(res.text.includes('"name": "plexer"'), "compound command must not mangle JSON body");
        assert.ok(res.text.includes('"version": "3.1.0"'));

        // Even inside pure git status, 2-space indented non-porcelain lines must not be misgrouped
        const statusOnly = `${fakeStatus}\n  not-a-porcelain-line\n`;
        const gitRes = compressCommandOutput("git status --short", statusOnly, { exitCode: 0, maxBytes: 6000 });
        assert.equal(gitRes.kind, "git");
        assert.ok(gitRes.text.includes("not-a-porcelain-line"));
    });

    it("delivers opt-in terse, context-only Claude PreToolUse, exec-wrap elsewhere, PostToolUse WASM syntaxGuard, and post-compact anchor across Claude, Codex, Gemini, and Cursor", async () => {
        const repo = makeTempRepo("plexer-cross-host-");
        await warmGrammars([join(repo, "src", "billing.js")]);
        try {
            await buildGraph(repo, { outDir: join(repo, "plexer") });
            const runTag = `${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;

            // 1. Claude Code lifecycle
            const claudeSid = `cross-claude-${runTag}`;
            const ssOut = await dispatchHostEvent(
                "session-start",
                { cwd: repo, session_id: claudeSid, source: "startup" },
                { captureStdout: true },
            );
            assert.equal(ssOut, "");

            const t0ClaudeRaw = await dispatchHostEvent(
                "prompt",
                {
                    cwd: repo,
                    session_id: claudeSid,
                    prompt: "Fix tax rounding in computeInvoiceTotal inside src/billing.js",
                },
                { captureStdout: true, envFlags: { middlewareEnv: { PLEXER_TERSE: "1" } } },
            );
            const t0Claude = JSON.parse(t0ClaudeRaw);
            const claudeCtx = t0Claude?.hookSpecificOutput?.additionalContext || "";
            assert.equal(t0Claude?.hookSpecificOutput?.hookEventName, "UserPromptSubmit");
            assert.ok(claudeCtx.includes("computeInvoiceTotal"), "Claude Turn-0 should inline computeInvoiceTotal");
            assert.ok(claudeCtx.includes("[plexer terse]"), "Claude Turn-0 should include opt-in terse directive");

            // PreToolUse: Claude keeps the command and the permission decision to itself
            const preClaudeRaw = dispatchHostEvent(
                "pre-tool-use",
                { cwd: repo, session_id: claudeSid, tool_name: "Bash", tool_input: { command: "node --test" } },
                { captureStdout: true },
            );
            assert.equal(preClaudeRaw, "{}\n");

            // PreToolUse: Codex shell argv array wraps in plexer exec while preserving array form (never coerced to a string)
            const preCodexArrRaw = dispatchHostEvent(
                "codex-pre-tool",
                {
                    cwd: repo,
                    session_id: `cross-codex-${runTag}`,
                    tool_name: "shell",
                    tool_input: { command: ["node", "--test"] },
                },
                { captureStdout: true },
            );
            const preCodexArr = JSON.parse(preCodexArrRaw);
            const codexUpdatedCmd = preCodexArr?.hookSpecificOutput?.updatedInput?.command;
            assert.ok(
                Array.isArray(codexUpdatedCmd),
                "argv array shell command must remain an array, never coerced to a string",
            );
            assert.equal(codexUpdatedCmd[0], "sh");
            assert.equal(codexUpdatedCmd[1], "-c");
            assert.match(codexUpdatedCmd[2], /exec --b64 /);
            const codexB64 = /exec --b64 ([A-Za-z0-9+/=]+)/.exec(codexUpdatedCmd[2]);
            assert.ok(codexB64, `expected --b64 payload in wrapped command: ${codexUpdatedCmd[2]}`);
            assert.equal(Buffer.from(codexB64[1], "base64").toString("utf8"), "node --test");

            // PreToolUse: Gemini BeforeTool uses tool_input
            const geminiSid = `cross-gemini-${runTag}`;
            const preGeminiRaw = dispatchHostEvent(
                "gemini-before-tool",
                {
                    cwd: repo,
                    session_id: geminiSid,
                    tool_name: "run_shell_command",
                    tool_input: { command: "node --test" },
                },
                { captureStdout: true },
            );
            const preGemini = JSON.parse(preGeminiRaw);
            assert.equal(preGemini?.hookSpecificOutput?.hookEventName, "BeforeTool");
            assert.match(preGemini?.hookSpecificOutput?.tool_input?.command || "", /exec --b64 /);

            // PostToolUse: Broken JS edit triggers immediate <25ms WASM syntax guard on Claude AND Gemini
            const brokenFile = join(repo, "src", "billing.js");
            const origContent = readFileSync(brokenFile, "utf8");
            writeFileSync(brokenFile, "export function computeInvoiceTotal(items {\n  return items;\n}\n", "utf8");
            const postClaudeRaw = dispatchHostEvent(
                "post-edit",
                { cwd: repo, session_id: claudeSid, tool_name: "Edit", tool_input: { file_path: brokenFile } },
                { captureStdout: true },
            );
            const postClaude = JSON.parse(postClaudeRaw);
            assert.match(postClaude?.hookSpecificOutput?.additionalContext || "", /\[plexer\] syntax guard:/);

            const postGeminiRaw = dispatchHostEvent(
                "gemini-after-tool",
                { cwd: repo, session_id: geminiSid, tool_name: "replace", tool_input: { file_path: brokenFile } },
                { captureStdout: true },
            );
            const postGemini = JSON.parse(postGeminiRaw);
            assert.equal(postGemini?.hookSpecificOutput?.hookEventName, "AfterTool");
            assert.match(postGemini?.hookSpecificOutput?.additionalContext || "", /\[plexer\] syntax guard:/);
            writeFileSync(brokenFile, origContent, "utf8");

            // Compact reset via SessionStart(compact) -> next Turn-0 emits post-compact Working-Set Anchor
            await dispatchHostEvent(
                "session-start",
                { cwd: repo, session_id: claudeSid, source: "compact" },
                { captureStdout: true },
            );
            const postCompactRaw = await dispatchHostEvent(
                "prompt",
                { cwd: repo, session_id: claudeSid, prompt: "Continue verifying checkout formatting" },
                { captureStdout: true },
            );
            const postCompact = JSON.parse(postCompactRaw);
            const anchorCtx = postCompact?.hookSpecificOutput?.additionalContext || "";
            assert.match(anchorCtx, /\[plexer working-set\].*billing\.js/);

            // Cursor BeforeSubmitPrompt returns { continue: true, additional_context }
            const cursorRaw = await dispatchHostEvent(
                "cursor-before-submit",
                { cwd: repo, trace_id: `cross-cursor-${runTag}`, prompt: "Where is computeInvoiceTotal called?" },
                { captureStdout: true },
            );
            const cursorOut = JSON.parse(cursorRaw);
            assert.equal(cursorOut.continue, true);
            assert.ok((cursorOut.additional_context || "").includes("computeInvoiceTotal"));
        } finally {
            rmSync(repo, { recursive: true, force: true });
        }
    });

    it("wires and retracts all 12 registered hosts cleanly via planInit/runInit/runRetract", async () => {
        const repo = makeTempRepo("plexer-12hosts-");
        const fakeHome = mkdtempSync(join(tmpdir(), "plexer-12home-"));
        try {
            // Seed host config dirs so global hooks/targets are planned too
            mkdirSync(join(fakeHome, ".claude"), { recursive: true });
            mkdirSync(join(fakeHome, ".codex"), { recursive: true });
            mkdirSync(join(fakeHome, ".gemini", "config"), { recursive: true });
            writeFileSync(join(fakeHome, ".gemini", "settings.json"), "{}\n", "utf8");

            const hostIds = allHostIds();
            assert.equal(hostIds.length, 12, `Expected 12 registered hosts, got ${hostIds.length}`);

            const plan = planInit(repo, { home: fakeHome, ids: hostIds });
            assert.equal(plan.length, 12);

            const rokitRoot =
                process.env.ROKIT_ROOT || (existsSync(join(homedir(), ".rokit")) ? join(homedir(), ".rokit") : "");
            execFileSync(
                process.execPath,
                [PLEXER_BIN, "init", repo, "--all-agents", "--no-build", "--no-bin", "--no-skills", "--mcp"],
                {
                    cwd: repo,
                    env: {
                        ...process.env,
                        HOME: fakeHome,
                        USERPROFILE: fakeHome,
                        CODEX_HOME: "",
                        PLEXER_NO_DAEMON: "1",
                        ...(rokitRoot ? { ROKIT_ROOT: rokitRoot } : {}),
                    },
                    stdio: "pipe",
                },
            );

            // Verify generated instruction files include the unified CLI commands
            const agentsMd = readFileSync(join(repo, "AGENTS.md"), "utf8");
            assert.ok(agentsMd.includes("plexer explore") && agentsMd.includes("plexer batch"));
            assert.ok(
                agentsMd.includes("patch") &&
                    agentsMd.includes("rename") &&
                    agentsMd.includes("move") &&
                    agentsMd.includes("refactor"),
            );

            // Verify Gemini settings.json includes run_shell_command in AfterTool
            const geminiSettings = JSON.parse(readFileSync(join(repo, ".gemini", "settings.json"), "utf8"));
            const afterToolMatchers = (geminiSettings?.hooks?.AfterTool || []).map((e) => e.matcher).join(",");
            assert.ok(afterToolMatchers.includes("run_shell_command"), "Gemini AfterTool must match run_shell_command");

            // Verify Claude settings.json includes SessionStart, PreToolUse, PostToolUse
            const claudeSettings = JSON.parse(readFileSync(join(repo, ".claude", "settings.json"), "utf8"));
            assert.ok(
                Array.isArray(claudeSettings?.hooks?.SessionStart) && claudeSettings.hooks.SessionStart.length > 0,
            );
            assert.ok(Array.isArray(claudeSettings?.hooks?.PreToolUse) && claudeSettings.hooks.PreToolUse.length > 0);
            assert.ok(Array.isArray(claudeSettings?.hooks?.PostToolUse) && claudeSettings.hooks.PostToolUse.length > 0);

            // Verify Codex hooks.json wired cleanly
            const codexHooks = JSON.parse(readFileSync(join(fakeHome, ".codex", "hooks.json"), "utf8"));
            assert.ok(Array.isArray(codexHooks?.hooks?.PreToolUse) && codexHooks.hooks.PreToolUse.length > 0);

            // Retract everything cleanly
            const retractRes = runRetract(repo, { home: fakeHome, keepCache: true });
            assert.ok(changed(retractRes).length > 0, "Retract should remove/strip host wiring");
            assert.equal(existsSync(join(repo, ".cursor", "rules", "plexer.mdc")), false);
            assert.equal(existsSync(join(repo, ".windsurf", "rules", "plexer.md")), false);
            assert.equal(existsSync(join(repo, ".kiro", "steering", "plexer.md")), false);
        } finally {
            rmSync(repo, { recursive: true, force: true });
            rmSync(fakeHome, { recursive: true, force: true });
        }
    });
});
