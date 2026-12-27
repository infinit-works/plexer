import "../helpers/surface-helpers.js";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildGraph, explore, grepGraph } from "../../src/index.js";
import { loadGraphCached } from "../../src/context/graph-store.js";
import { contextDirFor, normalizePathPrefix } from "../../src/util/paths.js";
import { emptyAgySession, readAgySession, writeAgySession } from "../../src/hooks/session.js";
import { buildPlanExecutionHandoff } from "../../src/hooks/agy/plan-handoff.js";
import { evaluateAgyPreTool } from "../../src/hooks/engine/pre-tool.js";
import { rewriteShellExplorationCommand } from "../../src/hooks/agy/shell-rewrite.js";
import { handleAgyPreInvocation } from "../../src/hooks/engine/agy-prompt.js";
import { handleAgyPostTool } from "../../src/hooks/engine/post-tool.js";

function makeTempRepo(prefix) {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    mkdirSync(join(dir, "src"), { recursive: true });
    mkdirSync(join(dir, "test"), { recursive: true });
    return dir;
}

describe("Wave 2 Hooks & Plan-Handoff Overhaul", () => {
    it("deduplicates overlapping spans, demotes .d.ts, prioritizes symbol tests, and formats v4 edge.sites", async () => {
        const dir = makeTempRepo("plexer-v3-handoff-");
        try {
            writeFileSync(
                join(dir, "src/core.js"),
                [
                    "export function normalizeToken(raw) {",
                    "    const trimmed = String(raw).trim();",
                    "    return trimmed.toLowerCase();",
                    "}",
                    "",
                    "export function otherHelper() {",
                    "    return 42;",
                    "}",
                    "",
                ].join("\n"),
            );
            writeFileSync(join(dir, "src/core.d.ts"), "export declare function normalizeToken(raw: string): string;\n");
            writeFileSync(
                join(dir, "src/caller.js"),
                [
                    "import { normalizeToken } from './core.js';",
                    "",
                    "export function parseAuthHeader(v) {",
                    "    return normalizeToken(v);",
                    "}",
                    "",
                ].join("\n"),
            );
            writeFileSync(
                join(dir, "test/token.test.js"),
                "import { normalizeToken } from '../src/core.js';\nnormalizeToken('hi');\n",
            );
            writeFileSync(
                join(dir, "test/unrelated.test.js"),
                "import { otherHelper } from '../src/core.js';\notherHelper();\n",
            );

            await buildGraph(dir, { force: true });

            const agyState = emptyAgySession();
            // Planner already saw lines 1-4 of src/core.js, should skip duplicate span L1-L4
            agyState.seenSpans = {
                "src/core.js": [[1, 4]],
            };

            const planText = [
                "# Implementation Plan",
                "- Update `normalizeToken` in `src/core.js:L1-L4` and also `otherHelper` in `src/core.js:L6-L8`.",
                "- Check callers in `src/caller.js` and declaration in `src/core.d.ts`.",
            ].join("\n");

            const res = buildPlanExecutionHandoff([dir], planText, agyState, {
                maxBytes: 4000,
                includeExecuteDirective: true,
            });
            assert.ok(res && res.text, "handoff should be generated");
            assert.match(res.text, /^\[plexer\] execution handoff/, "compact handoff header expected");
            assert.match(res.text, /batch planned edits in 1 parallel turn/, "edit-first directive expected");
            assert.ok(!res.text.includes("src/core.js:L1-L4"), "seen L1-L4 span must not be redundantly re-inlined");
            assert.ok(res.text.includes("src/core.js:L6-L8"), "unseen L6-L8 span must be inlined");
            assert.ok(!res.text.includes("src/core.d.ts:L1"), ".d.ts should be demoted when .js exists");
            assert.match(res.text, /src\/caller\.js/, "caller file should appear in unseen callers");
            assert.ok(res.text.includes("test/token.test.js"), "linked test file should appear");
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it("falls back to artifact implementation_plan.md on empty exit_plan_mode and clears stale plan-review after edits", async () => {
        const dir = makeTempRepo("plexer-v3-artifact-");
        const artDir = mkdtempSync(join(tmpdir(), "plexer-art-"));
        const sessionId = `test-art-${Date.now()}`;
        try {
            writeFileSync(join(dir, "src/mod.js"), "export function computeDelta(a, b) {\n    return a - b;\n}\n");
            writeFileSync(
                join(dir, "src/clamp.js"),
                "export function clampResult(x) {\n    return x < 0 ? 0 : x;\n}\n",
            );
            await buildGraph(dir, { force: true });
            writeFileSync(
                join(artDir, "implementation_plan.md"),
                "# Plan\nEdit `clampResult` in `src/clamp.js:L1-L3` to normalize output.\n",
            );

            const init = emptyAgySession();
            init.isOrchestratorModel = true;
            init.orchestratorPhase = "plan";
            init.plannerModel = "frontier-a-xhigh";
            writeAgySession(sessionId, init);

            await handleAgyPreInvocation(
                {
                    conversationId: sessionId,
                    workspacePaths: [dir],
                    artifactDirectoryPath: artDir,
                    initialNumSteps: 1,
                    prompt: "Plan fixing `computeDelta` in `src/mod.js`",
                    modelName: "frontier-a-xhigh",
                },
                { captureStdout: true },
            );

            // exit_plan_mode called with empty payload — must still stage from artifactDirectoryPath
            await handleAgyPostTool(
                {
                    conversationId: sessionId,
                    workspacePaths: [dir],
                    artifactDirectoryPath: artDir,
                    toolCall: { name: "exit_plan_mode", args: {} },
                    modelName: "frontier-a-xhigh",
                },
                { captureStdout: true },
            );

            const afterPlan = readAgySession(sessionId);
            assert.ok(
                (afterPlan.pendingPlanText && afterPlan.pendingPlanText.includes("clampResult")) ||
                    (afterPlan.pendingPlanHandoff && afterPlan.pendingPlanHandoff.includes("clampResult")),
                "staged artifact plan on empty exit_plan_mode",
            );

            // Executor opening turn materializes the deferred handoff
            const execOutRaw = await handleAgyPreInvocation(
                {
                    conversationId: sessionId,
                    workspacePaths: [dir],
                    prompt: "Execute the approved plan.",
                    modelName: "frontier-b-xhigh",
                },
                { captureStdout: true },
            );
            const execMsg = JSON.parse(execOutRaw || "{}").injectSteps?.[0]?.systemMessage?.systemMessage || "";
            assert.ok(
                execMsg.includes("src/clamp.js") && execMsg.includes("batch planned edits"),
                "executor handoff includes target from artifact plan",
            );

            // Blast radius suppressed when editing planned file
            const postEditOut = await handleAgyPostTool(
                {
                    conversationId: sessionId,
                    workspacePaths: [dir],
                    toolCall: { name: "edit_file", args: { Path: join(dir, "src/clamp.js") } },
                    modelName: "frontier-b-xhigh",
                },
                { captureStdout: true },
            );
            assert.ok(
                !postEditOut || !String(postEditOut).includes("blast radius"),
                "planned edit target should suppress blast noise",
            );

            // [plan review] after edits should clear stale handoffs instead of bouncing back to planning
            const stateBeforeReview = readAgySession(sessionId);
            stateBeforeReview.editedInPrompt = true;
            stateBeforeReview.pendingPlanHandoff = "stale";
            writeAgySession(sessionId, stateBeforeReview);

            const reviewOut = await handleAgyPreInvocation(
                {
                    conversationId: sessionId,
                    workspacePaths: [dir],
                    prompt: "<SYSTEM_MESSAGE>[plan review] Please check implementation status.",
                    modelName: "frontier-a-xhigh",
                },
                { captureStdout: true },
            );
            const afterReview = readAgySession(sessionId);
            assert.equal(afterReview.pendingPlanHandoff, null, "stale handoff cleared on post-edit plan review");
            assert.equal(
                JSON.parse(reviewOut || "{}").injectSteps?.length ?? 0,
                0,
                "synthetic plan review injects nothing",
            );
        } finally {
            rmSync(dir, { recursive: true, force: true });
            rmSync(artDir, { recursive: true, force: true });
        }
    });

    it("prevents Claude single-file cat silent truncation >220L and skips false --session overlap block", async () => {
        const dir = makeTempRepo("plexer-v3-claude-pre-");
        try {
            const longLines = Array.from({ length: 320 }, (_, i) => `export const line_${i + 1} = ${i + 1};`);
            writeFileSync(join(dir, "src/big.js"), longLines.join("\n") + "\n");
            writeFileSync(join(dir, "src/other.js"), "export const other = 1;\n");
            await buildGraph(dir, { force: true });

            const catClaude = rewriteShellExplorationCommand("cat src/big.js", {
                repoRoot: dir,
                geminiProfile: false,
            });
            assert.equal(
                catClaude,
                null,
                "Claude single-file cat >220L must pass through without silent 220L truncation",
            );

            // HH-004: no tier silently truncates single-file cat >220L.
            const catDefault = rewriteShellExplorationCommand("cat src/big.js", {
                repoRoot: dir,
                budgetTier: "default",
            });
            assert.equal(catDefault, null, "default tier single-file cat >220L also avoids silent truncation");

            const st = emptyAgySession();
            st.turn0SeenKeys = ["src/big.js:L1-L40"];
            const claudeCtx = {
                repoRoot: dir,
                workspaceDirs: [dir],
                agyState: st,
                geminiProfile: false,
            };
            const claudeOverlapDecision = evaluateAgyPreTool(
                {
                    conversationId: "test-sid",
                    toolCall: { name: "run_command", args: { CommandLine: "npx plexer read src/big.js:L1-L40" } },
                },
                claudeCtx,
            );
            const overlapCmd = claudeOverlapDecision?.overwrite?.CommandLine ?? "";
            assert.ok(overlapCmd.includes("read"), "Claude explicit plexer read still rewrites npx->local bin");
            assert.equal(
                overlapCmd.includes("--session"),
                false,
                "Claude explicit plexer read overlapping turn0SeenKeys must omit --session",
            );

            const claudeFreshDecision = evaluateAgyPreTool(
                {
                    conversationId: "test-sid",
                    toolCall: { name: "run_command", args: { CommandLine: "npx plexer read src/other.js:L1-L1" } },
                },
                claudeCtx,
            );
            const freshCmd = claudeFreshDecision?.overwrite?.CommandLine ?? "";
            assert.ok(
                freshCmd.includes("--session test-sid"),
                "Claude explicit plexer read on non-overlapping file still appends --session",
            );
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it("normalizes root '.' and './.' prefixes so explore and grep --in . search the repo root", async () => {
        assert.equal(normalizePathPrefix("."), "");
        assert.equal(normalizePathPrefix("./."), "");
        assert.equal(normalizePathPrefix("./"), "");
        assert.equal(normalizePathPrefix([".", "./src/"]), "src");

        const dir = makeTempRepo("plexer-v3-dot-in-");
        try {
            writeFileSync(
                join(dir, "src/token.js"),
                "export function normalizeToken(v) { return String(v).trim(); }\n",
            );
            await buildGraph(dir, { force: true });

            assert.match(explore(dir, "normalizeToken", { in: "." }).text, /src\/token\.js/);

            const g = loadGraphCached(contextDirFor(dir));
            const grepRes = grepGraph(g, dir, "normalizeToken", { in: "." });
            assert.ok(grepRes.totalHits >= 1, "grep --in . must find hits at repo root");
            assert.ok(grepRes.groups.some((gr) => gr.path === "src/token.js"));
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });
});
