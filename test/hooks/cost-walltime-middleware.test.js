import "../helpers/surface-helpers.js";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { buildGraph } from "../../src/graph/build.js";
import { loadMiddlewareConfig, setMiddlewareConfigValue } from "../../src/config/middleware.js";
import { recordWorkingSetCheck, recordWorkingSetEdit } from "../../src/hooks/agy/working-set.js";
import { computeReadPreToolWidening, evaluateAgyPreTool } from "../../src/hooks/engine/pre-tool.js";
import { evaluateSearchAndGatePreTool } from "../../src/hooks/agy/shell-rewrite.js";
import { mergePlexerHooks } from "../../src/claude/settings-merge.js";
import { installCodexHooks, installGeminiHooks } from "../../src/hosts/hooks.js";
import { MCP_CODE_MODE_LAUNCH as BIN_LAUNCH } from "../../src/util/config-write.js";
import { mcpTargets } from "../../src/hosts/mcp-config.js";
import { dispatchHostEvent } from "../../src/hooks/dispatch.js";
import { handleHostPreTool } from "../../src/hooks/adapters/claude.js";
import { classifyExecFilterKind, shouldAutoCompressCommand } from "../../src/exec/compress.js";
import { filterTestOutput } from "../../src/exec/filters/tests.js";
import { startDaemon } from "../../src/daemon/plexerd.js";
import { sendDaemonRpc } from "../../src/util/socket-path.js";
import { agySessionPath, emptyAgySession } from "../../src/util/session.js";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const BIN_PLEXER = join(REPO_ROOT, "bin", "plexer.js");
const HOOK_RUNNER = join(REPO_ROOT, "bin", "plexer-hook-run.sh");
const HOOK_CLIENT = join(REPO_ROOT, "bin", "plexer-hook-client.cjs");

describe("Workstream 3: Empirical API Cost & Wall-Time Reduction + Heuristic Cleanup", () => {
    it("has no benchmark-shaped heuristics in bin/plexer.js", async () => {
        // bin/plexer.js honors explicit PLEXER_DISABLED=1 and does NOT sniff /tmp/plexer-ab-*-cold
        const coldDir = mkdtempSync(join(tmpdir(), "plexer-ab-test-"));
        const coldSub = join(coldDir, "run-cold");
        mkdirSync(coldSub, { recursive: true });
        try {
            const normalRun = spawnSync(process.execPath, [BIN_PLEXER, "--version"], {
                cwd: coldSub,
                encoding: "utf8",
                env: { ...process.env, PLEXER_NO_DAEMON: "1", PLEXER_DISABLED: "" },
            });
            assert.equal(normalRun.status, 0, `bin/plexer.js should not sniff -cold path: ${normalRun.stderr}`);

            const disabledRun = spawnSync(process.execPath, [BIN_PLEXER, "--version"], {
                cwd: REPO_ROOT,
                encoding: "utf8",
                env: { ...process.env, PLEXER_NO_DAEMON: "1", PLEXER_DISABLED: "1" },
            });
            assert.equal(disabledRun.status, 127, "PLEXER_DISABLED=1 must exit 127");
        } finally {
            rmSync(coldDir, { recursive: true, force: true });
        }
    });

    it("wires PreCompress/PreCompact hooks to snapshot working-set anchor cleanly", async () => {
        const agyState = emptyAgySession();
        recordWorkingSetEdit(agyState, "src/router.js", "dispatchRoute");
        recordWorkingSetCheck(agyState, "npm test", 0);

        // hooks.json omits unsupported AGY PreCompress (PreInvocation detectCompactionReset handles compaction)
        // while Claude settings-merge includes PreCompact
        const hooksJson = JSON.parse(readFileSync(join(REPO_ROOT, "hooks.json"), "utf8"));
        assert.equal(hooksJson.plexer.PreCompress, undefined, "hooks.json must not register unsupported PreCompress");
        const claudeHooks = mergePlexerHooks({}).merged.hooks;
        assert.ok(Array.isArray(claudeHooks.PreCompact), "Claude settings-merge must register PreCompact");
        assert.match(claudeHooks.PreCompact[0].hooks[0].command, /pre-compact/);

        // Dispatcher agy-pre-compress & pre-compact cleanly snapshot working-set anchor
        const store = new Map();
        const preState = emptyAgySession();
        preState.lastEditedFile = "src/router.js";
        recordWorkingSetEdit(preState, "src/router.js", "dispatchRoute");
        store.set("pre-compact-sid", preState);
        const resAgy = await dispatchHostEvent(
            "agy-pre-compress",
            { conversationId: "pre-compact-sid" },
            { captureStdout: true, sessionStore: store },
        );
        assert.equal(resAgy.trim(), "{}");
        assert.equal(preState.postCompactWorkingSetReady, true);
        assert.deepEqual(preState.postCompactAnchorFiles, ["src/router.js"]);

        const store2 = new Map();
        const claudeState = emptyAgySession();
        claudeState.lastEditedFile = "src/auth.js";
        store2.set("claude-pre-sid", claudeState);
        const resClaude = await dispatchHostEvent(
            "pre-compact",
            { session_id: "claude-pre-sid" },
            { captureStdout: true, sessionStore: store2 },
        );
        assert.equal(resClaude.trim(), "{}");
        assert.equal(claudeState.postCompactWorkingSetReady, true);
        assert.deepEqual(claudeState.postCompactAnchorFiles, ["src/auth.js"]);
    });

    it("uses soft first-time duplicate-read handling, soft broad-exploration nudges, and skips doc/config PreToolUse widening", () => {
        const repo = mkdtempSync(join(tmpdir(), "plexer-pretool-w3-"));
        try {
            mkdirSync(join(repo, "src"), { recursive: true });
            const codeLines = Array.from({ length: 160 }, (_, i) => `export const line_${i + 1} = ${i + 1};`).join(
                "\n",
            );
            const codeFile = join(repo, "src", "mod.js");
            writeFileSync(codeFile, codeLines);
            const mdFile = join(repo, "README.md");
            writeFileSync(mdFile, Array.from({ length: 80 }, (_, i) => `Doc line ${i + 1}`).join("\n"));
            const jsonFile = join(repo, "config.json");
            writeFileSync(jsonFile, JSON.stringify({ a: 1, b: 2 }, null, 2));

            // Skip AST/window widening on unindexed docs/configs (.md, .json, .toml, .yml, .txt)
            const docState = emptyAgySession();
            assert.equal(computeReadPreToolWidening({ Path: mdFile, StartLine: 1, EndLine: 20 }, repo, docState), null);
            assert.equal(
                computeReadPreToolWidening({ Path: jsonFile, StartLine: 1, EndLine: 5 }, repo, docState),
                null,
            );

            // <=120L duplicate covered read soft-clamps without ever spending a turn on deny
            const dupState = emptyAgySession();
            dupState.seenSpans = { "src/mod.js": [[1, 150]] };
            dupState.turn0Matched = true;
            dupState.turn0SeenKeys = ["src/mod.js"];
            const firstDup = evaluateAgyPreTool(
                { toolCall: { name: "read_file", args: { Path: codeFile, StartLine: 1, EndLine: 100 } } },
                { repoRoot: repo, agyState: dupState, budgetTier: "default" },
            );
            assert.equal(firstDup.decision, "allow", "First-time duplicate read must be soft allow, not hard deny");
            assert.ok(
                firstDup.overwrite && firstDup.overwrite.EndLine <= 20,
                "First-time duplicate read should clamp to minimal preview",
            );
            assert.match(firstDup.additionalContext || "", /already in context/);
            const secondSmallDup = evaluateAgyPreTool(
                { toolCall: { name: "read_file", args: { Path: codeFile, StartLine: 1, EndLine: 100 } } },
                { repoRoot: repo, agyState: dupState, budgetTier: "default" },
            );
            assert.equal(secondSmallDup.decision, "allow", "<=120L repeated read must never spend a turn denying");

            // >120L duplicate read soft-clamps calls 1 & 2, denies on 3rd consecutive identical read, unlocks on 4th retry
            const big1 = evaluateAgyPreTool(
                { toolCall: { name: "read_file", args: { Path: codeFile, StartLine: 1, EndLine: 140 } } },
                { repoRoot: repo, agyState: dupState, budgetTier: "default" },
            );
            assert.equal(big1.decision, "allow");
            const big2 = evaluateAgyPreTool(
                { toolCall: { name: "read_file", args: { Path: codeFile, StartLine: 1, EndLine: 140 } } },
                { repoRoot: repo, agyState: dupState, budgetTier: "default" },
            );
            assert.equal(big2.decision, "allow");
            const big3 = evaluateAgyPreTool(
                { toolCall: { name: "read_file", args: { Path: codeFile, StartLine: 1, EndLine: 140 } } },
                { repoRoot: repo, agyState: dupState, budgetTier: "default" },
            );
            assert.equal(big3.decision, "deny", "3rd consecutive identical >120L duplicate read must deny");

            const big4 = evaluateAgyPreTool(
                { toolCall: { name: "read_file", args: { Path: codeFile, StartLine: 1, EndLine: 140 } } },
                { repoRoot: repo, agyState: dupState, budgetTier: "default" },
            );
            assert.equal(big4.decision, "allow", "Explicit retry after deny must unlock");

            // Broad exploration past turn 6 stays silent (no naggy exploration-budget tip or deny)
            const exploreState = emptyAgySession();
            exploreState.isEditPrompt = true;
            exploreState.preEditToolTurns = 7;
            exploreState.editTargetFiles = ["src/mod.js"];
            exploreState.seenSpans = { "src/mod.js": [[1, 100]] };
            const gateRes = evaluateSearchAndGatePreTool({
                toolName: "grep_search",
                toolArgs: { Query: "something", SearchPath: repo },
                repoRoot: repo,
                agyState: exploreState,
                budgetTier: "default",
            });
            assert.equal(gateRes, null, "Broad exploration must not emit a naggy exploration-budget tip or deny");
        } finally {
            rmSync(repo, { recursive: true, force: true });
        }
    });

    it("uses thin Node launcher delegation, parent-dir dedup, and multi-host wiring in plexer-hook-run.sh", {
        skip: process.platform === "win32" && "POSIX shell launcher",
    }, async () => {
        const tmp = mkdtempSync(join(tmpdir(), "plexer-hook-sh-w3-"));
        try {
            // 1. plexer-hook-run.sh delegates cleanly to plexer-hook-client.cjs over live socket and forwards PLEXER_NO_TERSE=1
            const sockPath = join(tmp, "fake.sock");
            const fakeServer = createServer((conn) => {
                let buf = "";
                conn.on("data", (d) => {
                    buf += d.toString("utf8");
                    if (buf.includes("\n")) {
                        const req = JSON.parse(buf.split("\n")[0]);
                        const out = JSON.stringify({
                            ok: true,
                            stdout: JSON.stringify({
                                decision: "allow",
                                terse: req.envFlags?.middlewareEnv?.PLEXER_TERSE === "1",
                            }),
                        });
                        conn.end(`${out}\n`);
                    }
                });
            });
            await new Promise((r) => fakeServer.listen(sockPath, r));
            try {
                const envWithSock = {
                    ...process.env,
                    PLEXER_DAEMON_SOCK: sockPath,
                    PLEXER_NO_TERSE: "1",
                };
                delete envWithSock.PLEXER_NO_DAEMON;

                const runHookAsync = (payloadObj) =>
                    new Promise((resolveDone, rejectDone) => {
                        const child = spawn("sh", [HOOK_RUNNER, HOOK_CLIENT, "agy-post-tool"], {
                            env: envWithSock,
                            stdio: ["pipe", "pipe", "pipe"],
                        });
                        let stdout = "";
                        let stderr = "";
                        child.stdout.on("data", (d) => {
                            stdout += d.toString("utf8");
                        });
                        child.stderr.on("data", (d) => {
                            stderr += d.toString("utf8");
                        });
                        child.on("error", rejectDone);
                        child.on("close", (status) => resolveDone({ status, stdout, stderr }));
                        child.stdin.end(JSON.stringify(payloadObj));
                    });

                // 1a. PostToolUse on read_file cleanly delegates to daemon & forwards PLEXER_NO_TERSE=1
                const postReadNormal = await runHookAsync({
                    toolCall: {
                        name: "read_file",
                        args: { Path: "/tmp/a.js", StartLine: 1, EndLine: 50 },
                        output: "Showing lines 1-50 of 50",
                    },
                });
                assert.equal(postReadNormal.status, 0, postReadNormal.stderr);
                const parsedNormal = JSON.parse(postReadNormal.stdout);
                assert.equal(
                    parsedNormal.terse,
                    false,
                    "PostToolUse on read_file must delegate to daemon and forward PLEXER_NO_TERSE=1",
                );

                // 1b. PostToolUse on read_file WITH ByteOffset also delegates cleanly
                const postReadTrunc = await runHookAsync({
                    toolCall: {
                        name: "read_file",
                        args: { Path: "/tmp/a.js", ByteOffset: 46080 },
                        output: "Partial read (lines 1-800)",
                    },
                });
                assert.equal(postReadTrunc.status, 0, postReadTrunc.stderr);
                const parsed = JSON.parse(postReadTrunc.stdout);
                assert.equal(
                    parsed.terse,
                    false,
                    "Delegated PostToolUse with ByteOffset must hit daemon & forward PLEXER_NO_TERSE=1",
                );
            } finally {
                await new Promise((r) => fakeServer.close(r));
            }

            // 2. Parent-dir `.agents/hooks.json` dedup walks up from nested subdir
            const pluginFakeDir = join(tmp, ".gemini", "config", "plugins", "plexer", "bin");
            const repoRoot = join(tmp, "my-repo");
            const nestedDir = join(repoRoot, "packages", "sub", "deep");
            mkdirSync(pluginFakeDir, { recursive: true });
            mkdirSync(join(repoRoot, ".agents"), { recursive: true });
            mkdirSync(nestedDir, { recursive: true });
            writeFileSync(join(repoRoot, ".agents", "hooks.json"), '{"plexer":{}}');
            const fakeClient = join(pluginFakeDir, "plexer-hook-client.cjs");
            writeFileSync(fakeClient, readFileSync(HOOK_CLIENT, "utf8"));
            const rules = join(pluginFakeDir, "..", "src", "hooks", "client-rules.cjs");
            mkdirSync(dirname(rules), { recursive: true });
            cpSync(join(REPO_ROOT, "src", "hooks", "client-rules.cjs"), rules);
            const dedupRes = spawnSync("sh", [HOOK_RUNNER, fakeClient, "agy-pre-tool"], {
                input: JSON.stringify({
                    workspacePaths: [nestedDir],
                    toolCall: { name: "read_file", args: { Path: join(nestedDir, "a.js") } },
                }),
                encoding: "utf8",
                env: { ...process.env, PLEXER_NO_DAEMON: "1" },
            });
            assert.equal(dedupRes.status, 0, "Parent-dir .agents/hooks.json must deduplicate and exit 0");
            assert.deepEqual(JSON.parse(dedupRes.stdout), { decision: "allow" });

            // 3. Claude settings-merge & Codex/Gemini hooks wire plexer-hook-run.sh with plexer-hooks.cjs fallback
            const claudeCmd = mergePlexerHooks({}).merged.hooks.PreToolUse[0].hooks[0].command;
            assert.ok(claudeCmd.includes("plexer-hook-run.sh") && claudeCmd.includes("plexer-hooks.cjs"));
            const fakeHome = join(tmp, "home");
            mkdirSync(join(fakeHome, ".codex"), { recursive: true });
            installCodexHooks(fakeHome);
            const codexHooks = JSON.parse(readFileSync(join(fakeHome, ".codex", "hooks.json"), "utf8")).hooks;
            assert.ok(codexHooks.PreToolUse[0].hooks[0].command.includes("plexer-hook-run.sh"));
            assert.ok(codexHooks.PreToolUse[0].hooks[0].command.includes("plexer-hooks.cjs"));
            installGeminiHooks({ repo: repoRoot });
            const gemHooks = JSON.parse(readFileSync(join(repoRoot, ".gemini", "settings.json"), "utf8")).hooks;
            assert.ok(gemHooks.BeforeTool[0].hooks[0].command.includes("plexer-hook-run.sh"));
        } finally {
            rmSync(tmp, { recursive: true, force: true });
        }
    });

    it("refines exec AUTO_ELIGIBLE_RE, preserves test filter across simple pipes, keeps >180-setup failure lines, handles Codex array command, and uses plexerd edit-gen caching", async () => {
        // AUTO_ELIGIBLE_RE drops fast/tiny/bounded commands and keeps noisy test/build/unbounded runners
        for (const skip of [
            "ls",
            "ls -la",
            "git status",
            "git branch -a",
            "git diff",
            "git log",
            "python3 script.py",
            "gh pr list",
            "stylua src/",
            'find src -name "*.js"',
            "rg foo src",
            "git log -n 20",
            "git log -n 50",
        ]) {
            assert.equal(shouldAutoCompressCommand(skip), false, `Fast/routine command "${skip}" should NOT auto-wrap`);
        }
        for (const wrap of [
            "npm test",
            "pytest",
            "cargo test",
            "tsc --noEmit",
            "npx webpack",
            "make all",
            "cmake --build build",
            "mvn test",
            "gradle build",
            "dotnet test",
            "uv sync",
            "poetry install",
            "docker build .",
            "kubectl get pods",
            "terraform plan",
        ]) {
            assert.equal(shouldAutoCompressCommand(wrap), true, `Noisy runner "${wrap}" should auto-wrap`);
        }

        // Preserve test-filter selection across transparent pipes (| tee, | cat), keep transforming pipes generic
        assert.equal(classifyExecFilterKind("pytest -v | tee test.log"), "tests");
        assert.equal(classifyExecFilterKind("node --test | tee /tmp/out.log"), "tests");
        assert.equal(classifyExecFilterKind("pytest -v | grep failed"), "generic");

        // filters/tests.js preserves failure assertions & summary even after >180 setup lines
        const setupLines = Array.from(
            { length: 240 },
            (_, i) => `[setup] warming fixture #${i + 1} with verbose initialization details`,
        );
        const failureLines = [
            "FAIL src/calc.test.js",
            "✖ computes discount accurately",
            "AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:",
            "Expected: 42",
            "Actual: 99",
            "    at Context.<anonymous> (src/calc.test.js:18:10)",
            "ℹ tests 50",
            "ℹ pass 49",
            "ℹ fail 1",
        ];
        const filtered = filterTestOutput([...setupLines, ...failureLines].join("\n"), { exitCode: 1, maxBytes: 4000 });
        assert.ok(
            filtered.text.includes("AssertionError [ERR_ASSERTION]"),
            "Failure assertion must never be dropped after >180 setup lines",
        );
        assert.ok(
            filtered.text.includes("Expected: 42") && filtered.text.includes("Actual: 99"),
            "Expected/Actual diff must be preserved",
        );
        assert.ok(filtered.text.includes("ℹ fail 1"), "Summary line must be preserved");

        // Codex array-form toolInput.command in handleHostPreTool
        const repo = mkdtempSync(join(tmpdir(), "plexer-codex-arr-"));
        const sockDir = mkdtempSync(join(tmpdir(), "plexer-daemon-gen-"));
        let daemon = null;
        try {
            mkdirSync(join(repo, "src"), { recursive: true });
            writeFileSync(join(repo, "src", "a.js"), "export const val = 1;\n");
            await buildGraph(repo, { force: true });

            const arrStore = new Map();
            const arrOut = JSON.parse(
                handleHostPreTool(
                    "codex",
                    {
                        session_id: "codex-arr-sid",
                        cwd: repo,
                        tool_name: "shell",
                        tool_input: { command: ["bash", "-lc", "pytest -v"] },
                    },
                    { captureStdout: true, sessionStore: arrStore },
                ),
            );
            const updatedCmd = arrOut.hookSpecificOutput?.updatedInput?.command;
            assert.ok(
                Array.isArray(updatedCmd),
                `Array-form command must preserve array shape, got: ${JSON.stringify(updatedCmd)}`,
            );
            assert.equal(updatedCmd[0], "bash");
            assert.equal(updatedCmd[1], "-lc");
            assert.match(updatedCmd[2], /plexer(?:\.js)?['"]?\s+exec\b/);

            // plexerd exec_cache_get skips synchronous probeDrift when editGen unchanged, invalidates on edit hook
            const sockPath = join(sockDir, "d.sock");
            daemon = await startDaemon({ socketPath: sockPath, idleTimeoutMs: 15_000 });
            await sendDaemonRpc(sockPath, {
                id: 1,
                type: "exec_cache_set",
                repoRoot: repo,
                cmd: "npm test",
                value: { exitCode: 0, text: "ALL PASS", rawBytes: 8 },
            });
            // An unchanged repository should hit even when exec is the first daemon request.
            const fastHit = await sendDaemonRpc(sockPath, {
                id: 2,
                type: "exec_cache_get",
                repoRoot: repo,
                cmd: "npm test",
                ttlMs: 60_000,
            });
            assert.deepEqual(
                fastHit.hit,
                { exitCode: 0, text: "ALL PASS", rawBytes: 8 },
                "exec_cache_get should skip probeDrift walk when editGen unchanged within short TTL",
            );

            // Firing post-edit hook bumps repoEditGen and invalidates exec_cache immediately
            const postEditRes = await sendDaemonRpc(sockPath, {
                id: 3,
                type: "hook",
                event: "post-edit",
                input: {
                    session_id: "edit-gen-sid",
                    cwd: repo,
                    tool_name: "Edit",
                    tool_input: { file_path: join(repo, "src", "a.js"), old_string: "val = 1", new_string: "val = 2" },
                },
                envFlags: { callerCwd: repo },
            });
            assert.equal(postEditRes.ok, true);
            const afterEdit = await sendDaemonRpc(sockPath, {
                id: 4,
                type: "exec_cache_get",
                repoRoot: repo,
                cmd: "npm test",
                ttlMs: 60_000,
            });
            assert.equal(afterEdit.hit, null, "exec_cache_get must miss immediately after edit hook bumps repoEditGen");
        } finally {
            if (daemon) await daemon.close();
            rmSync(agySessionPath("edit-gen-sid"), { force: true });
            rmSync(repo, { recursive: true, force: true });
            rmSync(sockDir, { recursive: true, force: true });
        }
    });

    it("defaults MCP server & host configs to --code-mode (2 tools) with --legacy-tools (8 tools) escape hatch", async () => {
        // Host MCP configs default to --code-mode and support legacyTools escape hatch
        assert.deepEqual(BIN_LAUNCH.args, ["mcp", "--code-mode"]);
        const repo = mkdtempSync(join(tmpdir(), "plexer-mcp-w3-"));
        try {
            const defaultTarget = mcpTargets(repo, ["cursor"])[0];
            assert.deepEqual(defaultTarget.entry.args, ["mcp", "--code-mode"]);
            const legacyTarget = mcpTargets(repo, ["cursor"], { legacyTools: true })[0];
            assert.deepEqual(legacyTarget.entry.args, ["mcp", "--legacy-tools"]);

            // Direct startMcpServer defaults to 2 tools (code-mode) and exposes 10 tools under legacyTools: true
            const queryServerTools = (optsExpr) =>
                new Promise((resolveDone, rejectDone) => {
                    const child = spawn(
                        process.execPath,
                        [
                            "--input-type=module",
                            "-e",
                            `import { startMcpServer } from ${JSON.stringify(join(REPO_ROOT, "src", "mcp", "server.js"))}; startMcpServer(${JSON.stringify(repo)}, undefined, "test", ${optsExpr});`,
                        ],
                        { stdio: ["pipe", "pipe", "pipe"] },
                    );
                    let out = "";
                    child.stdout.on("data", (d) => {
                        out += d.toString("utf8");
                    });
                    child.on("error", rejectDone);
                    child.on("close", () => {
                        const msgs = out
                            .trim()
                            .split("\n")
                            .filter(Boolean)
                            .map((l) => JSON.parse(l));
                        resolveDone(msgs.find((m) => m.id === 2)?.result?.tools ?? []);
                    });
                    child.stdin.write(
                        `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} })}\n`,
                    );
                    child.stdin.write(
                        `${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} })}\n`,
                    );
                    child.stdin.end();
                });

            const defaultTools = await queryServerTools("{}");
            assert.deepEqual(
                defaultTools.map((t) => t.name),
                ["plexer_batch", "plexer_edit"],
            );

            const legacyTools = await queryServerTools("{ legacyTools: true }");
            assert.equal(legacyTools.length, 8);
            assert.ok(legacyTools.some((t) => t.name === "plexer_explore"));
        } finally {
            rmSync(repo, { recursive: true, force: true });
        }
    });

    it('supports opt-in qualityProfile: "high" without altering the default', async () => {
        const tmp = mkdtempSync(join(tmpdir(), "plexer-quality-optin-"));
        const repo = join(tmp, "repo");
        const cfgFile = join(tmp, "global-config.json");
        mkdirSync(join(repo, "src"), { recursive: true });
        try {
            // Defaults remain 100% unchanged
            const defCfg = loadMiddlewareConfig(repo, { globalPath: cfgFile, env: {} });
            assert.equal(defCfg.qualityProfile, "auto", "unset qualityProfile auto-detects the tier from effort/model");

            // Opt-in via global config and env overrides
            setMiddlewareConfigValue("qualityProfile", "high", { global: true, globalPath: cfgFile });
            const highCfg = loadMiddlewareConfig(repo, { globalPath: cfgFile, env: {} });
            assert.equal(highCfg.qualityProfile, "high");

            const envOverride = loadMiddlewareConfig(repo, {
                globalPath: cfgFile,
                env: { PLEXER_QUALITY_PROFILE: "default" },
            });
            assert.equal(envOverride.qualityProfile, "default");
        } finally {
            rmSync(tmp, { recursive: true, force: true });
        }
    });
});
