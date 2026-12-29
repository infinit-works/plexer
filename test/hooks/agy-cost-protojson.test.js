import "../helpers/surface-helpers.js";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { buildGraph } from "../../src/graph/build.js";
import { agySessionPath, readAgySession, writeAgySession } from "../../src/util/session.js";
import { handleAgyPreTool } from "../../src/hooks/adapters/agy.js";
import { handleAgyPostTool } from "../../src/hooks/engine/post-tool.js";
import { handleAgyPreInvocation, handleAgySessionStart } from "../../src/hooks/engine/agy-prompt.js";
import { resolveBudgetTier } from "../../src/hooks/prompt/budget.js";
import { callTool } from "../../src/mcp/tools.js";

const AGY_PRETOOL_ALLOWED_KEYS = new Set(["decision", "reason", "permissionOverrides", "overwrite"]);

describe("Antigravity first-class cost & protojson contracts", () => {
    it("classifies high/xhigh effort as the high tier and only explicit low/flash/lite/mini inputs as compact", () => {
        assert.equal(resolveBudgetTier({ modelName: "frontier-b-high" }), "high");
        assert.equal(resolveBudgetTier({ modelName: "frontier-b-xhigh" }), "high");
        assert.equal(resolveBudgetTier({ modelName: "Frontier B (High)" }), "high");
        assert.equal(resolveBudgetTier({ modelName: "frontier-b", effort: "high" }), "high");
        assert.equal(resolveBudgetTier({ modelName: "frontier-b-orchestrator" }), "default");
        assert.equal(resolveBudgetTier({ modelName: "frontier-b-medium" }), "default");
        assert.equal(resolveBudgetTier({ modelName: "frontier-b-low" }), "compact");
        assert.equal(resolveBudgetTier({ modelName: "gemini-3.8-flash" }), "compact");
        assert.equal(resolveBudgetTier({ modelName: "gemini-3.5-flash-lite" }), "compact");
    });

    it("reports missing sandbox CLI once, even if stderr was suppressed", async () => {
        const repo = mkdtempSync(join(tmpdir(), "plexer-shell-notice-"));
        const sid = crypto.randomUUID();
        const post = (CommandLine, code) =>
            handleAgyPostTool(
                {
                    conversationId: sid,
                    workspacePaths: [repo],
                    toolCall: { name: "run_command", args: { CommandLine } },
                    result: "Command exited with code " + code + ".\nNo output from the command.",
                },
                { captureStdout: true },
            );
        try {
            await post("npm test", 127);
            await post("plexer version", 1);
            assert.doesNotMatch(readAgySession(sid).pendingAdvisory || "", /sandbox paths/);
            execFileSync(
                process.execPath,
                [join(import.meta.dirname, "../../bin/plexer-hook-client.cjs"), "agy-post-tool"],
                {
                    cwd: repo,
                    timeout: 12000,
                    env: { ...process.env, PLEXER_NO_DAEMON: "1" },
                    input: JSON.stringify({
                        cwd: repo,
                        conversationId: sid,
                        workspacePaths: [repo],
                        toolCall: { name: "run_command", args: { CommandLine: "plexer version" } },
                        result: "Command exited with code 127.\nNo output from the command.",
                        error: "",
                    }),
                },
            );
            const state = readAgySession(sid);
            assert.match(state.pendingAdvisory || "", /sandbox paths/);
            state.pendingAdvisory = null;
            writeAgySession(sid, state);
            await post("plexer grep x", 127);
            assert.doesNotMatch(readAgySession(sid).pendingAdvisory || "", /sandbox paths/);
        } finally {
            rmSync(agySessionPath(sid), { force: true });
            rmSync(repo, { recursive: true, force: true });
        }
    });

    it("strictly enforces Antigravity PreToolUse protojson allowlist (never emits additionalContext) and routes advisories to PreInvocation", async () => {
        const repo = mkdtempSync(join(tmpdir(), "plexer-v3-contract-"));
        const sid = `v3-proto-${process.pid}-${Date.now()}`;
        try {
            mkdirSync(join(repo, "src"), { recursive: true });
            const lines = ["export function computeInvoiceTotal(items) {"];
            for (let i = 0; i < 65; i++) lines.push(`  const row_${i} = items[${i}] ?? 0;`);
            lines.push("  return row_0;\n}\n");
            writeFileSync(join(repo, "src", "invoice.js"), lines.join("\n"));
            await buildGraph(repo, { force: true });

            // Broad search past turn 6 stays silent (no naggy exploration-budget tip)
            const st = readAgySession(sid);
            st.isEditPrompt = true;
            st.editedInPrompt = false;
            st.turn0Matched = true;
            st.turn0Delivered = true;
            st.turn0SeenKeys = ["src/invoice.js:L1-L68"];
            st.editTargetFiles = ["src/invoice.js"];
            st.seenSpans = { "src/invoice.js": [[1, 68]] };
            writeAgySession(sid, st);

            const grepRes = JSON.parse(
                handleAgyPreTool(
                    {
                        conversationId: sid,
                        workspacePaths: [repo],
                        modelName: "frontier-a-high",
                        toolCall: { name: "grep_search", args: { Query: "computeInvoiceTotal", SearchPath: repo } },
                    },
                    { captureStdout: true },
                ),
            );
            assert.equal(grepRes.decision, "allow");
            assert.equal(grepRes.additionalContext, undefined);
            assert.equal(readAgySession(sid).pendingAdvisory ?? null, null);

            // Duplicate covered read passes through cleanly without clamping, while pending LSP advisories strip additionalContext from PreToolUse protojson and route to pendingAdvisory
            const stLsp = readAgySession(sid);
            stLsp.pendingLspFiles = [
                {
                    absRoot: repo,
                    rel: "src/invoice.js",
                    touchedLines: [1],
                    afterTs: Date.now() - 10,
                    prevUpdatedAt: 0,
                    prevVersion: 1,
                    targetVersion: 2,
                    warm: true,
                },
            ];
            writeAgySession(sid, stLsp);
            const mockLspPool = {
                getCachedDiagnostics: () => ({
                    warm: true,
                    version: 2,
                    updatedAt: Date.now(),
                    diagnostics: [
                        {
                            file: "src/invoice.js",
                            line: 1,
                            col: 1,
                            severity: "error",
                            code: "TS2322",
                            message: "Type mismatch",
                        },
                    ],
                }),
            };
            const preRes = JSON.parse(
                handleAgyPreTool(
                    {
                        conversationId: sid,
                        workspacePaths: [repo],
                        modelName: "frontier-a-high",
                        toolCall: {
                            name: "read_file",
                            args: { Path: join(repo, "src", "invoice.js"), StartLine: 1, EndLine: 68 },
                        },
                    },
                    { captureStdout: true, lspPool: mockLspPool },
                ),
            );

            for (const k of Object.keys(preRes)) {
                assert.ok(AGY_PRETOOL_ALLOWED_KEYS.has(k), `Illegal PreToolUse protojson key emitted: ${k}`);
            }
            assert.equal(preRes.additionalContext, undefined);
            assert.equal(preRes.overwrite, undefined);
            assert.equal(preRes.decision, "allow");
            assert.match(readAgySession(sid).pendingAdvisory || "", /\[plexer lsp\] src\/invoice\.js:1/);
        } finally {
            rmSync(agySessionPath(sid), { force: true });
            rmSync(repo, { recursive: true, force: true });
        }
    });

    it("guarantees App Turn-0 delivery (no metadata drop), verifies delivery via transcript before dup-read deny, deduplicates plan-handoff, and invalidates spans on PostToolUse git/shell mutations", async () => {
        const repo = mkdtempSync(join(tmpdir(), "plexer-v3-lifecycle-"));
        const appData = mkdtempSync(join(tmpdir(), "plexer-v3-app-"));
        const sid = `v3-life-${process.pid}-${Date.now()}`;
        try {
            mkdirSync(join(repo, "src"), { recursive: true });
            const fnLines = ["export function reconcileLedgerBalance(entries) {"];
            for (let i = 0; i < 49; i++) fnLines.push(`  const entry_${i} = entries[${i}] || 0;`);
            fnLines.push("  return entry_0;\n}\n");
            writeFileSync(join(repo, "src", "ledger.js"), fnLines.join("\n"));
            await buildGraph(repo, { force: true });

            // 1. SessionStart skips redundant refresh on an already-clean index and schedules only on drift
            let scheduledWarm = null;
            const startOut = JSON.parse(
                await handleAgySessionStart(
                    {
                        conversationId: sid,
                        workspacePaths: [repo],
                    },
                    {
                        captureStdout: true,
                        scheduleRefresh: (d) => {
                            scheduledWarm = d;
                        },
                    },
                ),
            );
            assert.deepEqual(startOut, {});
            assert.equal(scheduledWarm, null, "clean index must not schedule a no-op refresh on SessionStart");

            const dirtyStartOut = JSON.parse(
                await handleAgySessionStart(
                    {
                        conversationId: sid,
                        workspacePaths: [repo],
                    },
                    {
                        captureStdout: true,
                        probeDrift: () => ({ changed: ["src/ledger.js"], added: [], removed: [] }),
                        scheduleRefresh: (d) => {
                            scheduledWarm = d;
                        },
                    },
                ),
            );
            assert.deepEqual(dirtyStartOut, {});
            assert.equal(scheduledWarm, repo, "drifted index must schedule async refresh on SessionStart");

            // 2. App Turn-0 omits metadata by default
            const tPath = join(appData, "antigravity", "brain", sid, ".system_generated", "logs", "transcript.jsonl");
            mkdirSync(join(tPath, ".."), { recursive: true });
            writeFileSync(
                tPath,
                JSON.stringify({
                    step_index: 0,
                    type: "USER_INPUT",
                    content: "Fix `reconcileLedgerBalance` in src/ledger.js",
                }) + "\n",
            );
            const t0Res = JSON.parse(
                await handleAgyPreInvocation(
                    {
                        conversationId: sid,
                        workspacePaths: [repo],
                        transcriptPath: tPath,
                        modelName: "frontier-a-high",
                        prompt: "Fix `reconcileLedgerBalance` in src/ledger.js",
                    },
                    { captureStdout: true },
                ),
            );
            assert.equal(t0Res.injectSteps?.[0]?.systemMessage?.metadata, undefined);
            assert.match(
                t0Res.injectSteps?.[0]?.systemMessage?.systemMessage || "",
                /src\/ledger\.js:L1-L52 {2}reconcileLedgerBalance/,
            );
            assert.equal(readAgySession(sid).turn0Delivered, "pending");

            // 3. Simulate host dropping Turn-0 (PLANNER_RESPONSE appears without SYSTEM_SDK [plexer]) -> PreToolUse MUST NOT falsely deny read_file!
            writeFileSync(
                tPath,
                JSON.stringify({
                    step_index: 0,
                    type: "USER_INPUT",
                    content: "Fix `reconcileLedgerBalance` in src/ledger.js",
                }) +
                    "\n" +
                    JSON.stringify({
                        step_index: 1,
                        source: "MODEL",
                        type: "PLANNER_RESPONSE",
                        model: "frontier-a-high",
                    }) +
                    "\n",
            );
            const safeRead = JSON.parse(
                handleAgyPreTool(
                    {
                        conversationId: sid,
                        workspacePaths: [repo],
                        transcriptPath: tPath,
                        modelName: "frontier-a-high",
                        toolCall: {
                            name: "read_file",
                            args: { Path: join(repo, "src", "ledger.js"), StartLine: 1, EndLine: 52 },
                        },
                    },
                    { captureStdout: true },
                ),
            );
            assert.equal(
                safeRead.decision,
                "allow",
                "Must NOT deny read_file when Turn-0 delivery was not confirmed in transcript",
            );
            assert.equal(readAgySession(sid).turn0Delivered, false);

            // 4. Plan handoff deduplication: identical implementation_plan.md write must not re-stage after emission
            const planFile = join(appData, "antigravity", "brain", sid, "implementation_plan.md");
            const planBody = "# Plan\n- Edit `src/ledger.js:L1-L52` (`reconcileLedgerBalance`)\n";
            writeFileSync(planFile, planBody);
            handleAgyPostTool(
                {
                    conversationId: sid,
                    workspacePaths: [repo],
                    artifactDirectoryPath: join(appData, "antigravity", "brain", sid),
                    modelName: "frontier-a-high",
                    toolCall: { name: "exit_plan_mode", args: { plan: planBody } },
                },
                { captureStdout: true },
            );
            const ph1 = JSON.parse(
                await handleAgyPreInvocation(
                    {
                        conversationId: sid,
                        workspacePaths: [repo],
                        modelName: "frontier-b-high",
                    },
                    { captureStdout: true },
                ),
            );
            assert.match(ph1.injectSteps?.[0]?.systemMessage?.systemMessage || "", /execution handoff/);
            // Routine artifact edit while in execute phase must NOT re-emit execution handoff
            handleAgyPostTool(
                {
                    conversationId: sid,
                    workspacePaths: [repo],
                    artifactDirectoryPath: join(appData, "antigravity", "brain", sid),
                    modelName: "frontier-b-high",
                    toolCall: {
                        name: "write_file",
                        args: { Path: planFile, Content: planBody, ArtifactMetadata: { RequestFeedback: true } },
                    },
                },
                { captureStdout: true },
            );
            const ph2 = JSON.parse(
                await handleAgyPreInvocation(
                    {
                        conversationId: sid,
                        workspacePaths: [repo],
                        modelName: "frontier-b-high",
                    },
                    { captureStdout: true },
                ),
            );
            assert.equal(ph2.injectSteps, undefined);

            // 5. PostToolUse shell git checkout invalidates seenSpans
            const beforeGit = readAgySession(sid);
            beforeGit.seenSpans = { "src/ledger.js": [[1, 52]] };
            writeAgySession(sid, beforeGit);
            handleAgyPostTool(
                {
                    conversationId: sid,
                    workspacePaths: [repo],
                    toolCall: { name: "run_command", args: { CommandLine: "git checkout -- src/ledger.js" } },
                },
                { captureStdout: true },
            );
            assert.equal(readAgySession(sid).seenSpans["src/ledger.js"], undefined);

            // 6. MCP plexer_read(full:true) & plexer_health respect byte caps
            const bigLines = Array.from({ length: 1200 }, (_, i) => `export const bigItem_${i} = "${"x".repeat(30)}";`);
            writeFileSync(join(repo, "src", "huge.js"), bigLines.join("\n") + "\n");
            await buildGraph(repo, { force: true });
            const mcpFull = await callTool(repo, "plexer_read", { spans: ["src/huge.js"], full: true }, undefined, {});
            assert.ok(Buffer.byteLength(mcpFull.text, "utf8") <= 24500, "MCP full read must be byte-capped");
            const mcpHealth = await callTool(repo, "plexer_health", { action: "scan", format: "text" }, undefined, {});
            assert.ok(Buffer.byteLength(mcpHealth.text, "utf8") <= 16500, "MCP health text must be byte-capped");
            const mcpHealthJson = await callTool(
                repo,
                "plexer_health",
                { action: "scan", format: "json" },
                undefined,
                {},
            );
            assert.doesNotThrow(() => JSON.parse(mcpHealthJson.text), "MCP health JSON must stay valid JSON");
        } finally {
            rmSync(agySessionPath(sid), { force: true });
            rmSync(appData, { recursive: true, force: true });
            rmSync(repo, { recursive: true, force: true });
        }
    });
});
