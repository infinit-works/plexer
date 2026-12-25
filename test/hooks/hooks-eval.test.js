import '../helpers/surface-helpers.js';
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ask, buildGraph, grepGraph } from "../../src/index.js";
import { loadGraphCached } from "../../src/context/graph-store.js";
import { contextDirFor, normalizePathPrefix } from "../../src/util/paths.js";
import { emptyAgySession, readAgySession, writeAgySession } from "../../src/hooks/session.js";
import { buildPlanExecutionHandoff } from "../../src/hooks/agy/plan-handoff.js";
import { evaluateAgyPreTool } from "../../src/hooks/engine/pre-tool.js";
import { rewriteShellExplorationCommand } from "../../src/hooks/agy/shell-rewrite.js";
import { handleAgyPreInvocation } from "../../src/hooks/engine/turn0.js";
import { handleAgyPostTool } from "../../src/hooks/engine/post-tool.js";
import { relevantRetrieval } from "../../src/hooks/format.js";
import { queryPromptContext } from "../../src/claude/hooks.js";
import { pinnedHits } from "../../src/hooks/prompt/claude-pin.js";
import { detectPromptIntent, shouldSuppressLowRoiTurn0 } from "../../src/hooks/prompt/intent.js";
import { backfillCompactPointerHits } from "../../src/hooks/prompt/pin.js";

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
            writeFileSync(
                join(dir, "src/core.d.ts"),
                "export declare function normalizeToken(raw: string): string;\n",
            );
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
            writeFileSync(
                join(dir, "src/mod.js"),
                "export function computeDelta(a, b) {\n    return a - b;\n}\n",
            );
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
            assert.ok(execMsg.includes("src/clamp.js") && execMsg.includes("batch planned edits"), "executor handoff includes target from artifact plan");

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
            assert.ok(!postEditOut || !String(postEditOut).includes("blast radius"), "planned edit target should suppress blast noise");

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
            assert.equal(JSON.parse(reviewOut || "{}").injectSteps?.length ?? 0, 0, "synthetic plan review injects nothing");
        } finally {
            rmSync(dir, { recursive: true, force: true });
            rmSync(artDir, { recursive: true, force: true });
        }
    });

    it("enforces strict 0 B Turn-0 suppression on N1-N4 negative-control patterns while keeping positive matches", () => {
        // N1: single-file comment/typo tweak
        assert.equal(
            shouldSuppressLowRoiTurn0(
                "In `bin/plexer.js`, line 2's top-of-file header comment reads `plexer` CLI bootstrapper. Update only that comment line without changing any executable code.",
                { isEditPrompt: true, confidenceTier: "high", hits: [{ pointer: "bin/plexer.js:L1-L5", title: "plexer.js" }] },
                { hasPinned: false, hasExplicitPathMatch: true },
            ),
            true,
        );
        // N2: ambiguous generic single-word method with exploratory hits
        assert.equal(
            shouldSuppressLowRoiTurn0(
                "Dozens of configuration types define a `Validate` method. Locate ONLY the `Validate` implementation for OAuth2 without listing unrelated collection or settings validators.",
                {
                    isEditPrompt: false,
                    confidenceTier: "exploratory",
                    hits: [
                        { pointer: "core/collection.go:L407", title: "OAuth2Config.Validate" },
                        { pointer: "core/settings.go:L692", title: "Settings.Validate" },
                    ],
                },
                { hasPinned: false, hasExplicitPathMatch: false },
            ),
            true,
        );
        // N3: exploratory dynamic string-keyed runtime reflection
        assert.equal(
            shouldSuppressLowRoiTurn0(
                'Explain how plugin event hooks are resolved dynamically at runtime from hook string names like `"filter:..."` and dotted method path strings.',
                { isEditPrompt: false, confidenceTier: "exploratory", hits: [{ pointer: "src/plugins/hooks.js:L1-L20", title: "hooks.js" }] },
                { hasPinned: false, hasExplicitPathMatch: false },
            ),
            true,
        );
        // N4: non-indexed config/manifest query
        assert.equal(
            shouldSuppressLowRoiTurn0(
                "Inspect `package.json` in the root directory and state the package name and dependencies.",
                { isEditPrompt: false, confidenceTier: "high", hits: [{ pointer: "src/index.js:L1-L10", title: "index.js" }] },
                { hasPinned: false, hasExplicitPathMatch: false },
            ),
            true,
        );
        // Positive edit prompt must NOT be suppressed
        const posAsk = {
            query: "skeleton --all-matches",
            confidenceTier: "high",
            coverage: 0.72,
            coverageStrong: 0.55,
            isEditPrompt: true,
            hits: [
                {
                    pointer: "src/ask/ask.js:L1072-L1118",
                    title: "skeleton · function",
                    pinned: true,
                    code: "L1072: export function skeleton() {}",
                },
            ],
        };
        assert.equal(
            shouldSuppressLowRoiTurn0(
                "Add `--all-matches` CLI option to `skeleton`.",
                posAsk,
                { hasPinned: true, hasExplicitPathMatch: false },
            ),
            false,
        );
        const formatted = relevantRetrieval(posAsk, {}, 4, { prompt: "Add `--all-matches` CLI option to `skeleton`." });
        assert.ok(formatted && formatted.includes("src/ask/ask.js:L1072-L1118"));
    });

    it("puts the named command before a CLI example argument and keeps 2-phase pin fairness", async () => {
        const cleaned = "Currently, running `plexer skeleton init.js` refuses with an ambiguity error. Add `--all-matches` to `skeleton`.";
        const cliRepo = makeTempRepo("plexer-v3-cli-arg-");
        try {
            writeFileSync(join(cliRepo, "src/init.js"), "export function init(root) { return root; }\n");
            writeFileSync(join(cliRepo, "src/skeleton.js"), "export function skeleton(target, opts) {\n    if (!target) throw new Error('ambiguous target');\n    return opts;\n}\n");
            await buildGraph(cliRepo, { force: true });
            const { hits } = queryPromptContext(cliRepo, cleaned, {});
            assert.equal(hits[0].pointer, "src/skeleton.js:L1-L4", "the named command comes first");
            assert.match(hits[0].title, /named in prompt/);
            assert.ok(hits.every((h) => !h.pointer.startsWith("src/init.js") || !h.pinned), "CLI example arg init.js must not count as a named target");
        } finally {
            rmSync(cliRepo, { recursive: true, force: true });
        }

        const dir = makeTempRepo("plexer-v3-pins-");
        try {
            const bigFn = [
                "export function alpha(x) {",
                "    const step1 = x + 1;",
                "    const step2 = step1 * 2;",
                "    const step3 = step2 - 3;",
                "    const step4 = step3 + 4;",
                "    const step5 = step4 + 5;",
                "    const step6 = step5 + 6;",
                "    return step6;",
                "}",
                "export function beta(y) {",
                "    return y * 10;",
                "}",
            ].join("\n");
            writeFileSync(join(dir, "src/two.js"), bigFn + "\n");
            writeFileSync(join(dir, "src/caller1.js"), "import { alpha } from './two.js';\nexport function c1() { return alpha(1); }\n");
            writeFileSync(join(dir, "src/caller2.js"), "import { alpha } from './two.js';\nexport function c2() { return alpha(2); }\n");
            writeFileSync(join(dir, "src/core.d.ts"), "export declare function ignored(): void;\n");

            const graph = {
                nodes: [
                    { id: "two#alpha", name: "alpha", kind: "function", path: "src/two.js", span: "L1-L9" },
                    { id: "two#beta", name: "beta", kind: "function", path: "src/two.js", span: "L10-L12" },
                    { id: "c1#c1", name: "c1", kind: "function", path: "src/caller1.js", span: "L2-L2" },
                    { id: "c2#c2", name: "c2", kind: "function", path: "src/caller2.js", span: "L2-L2" },
                ],
                edges: [
                    { source: "c1#c1", target: "two#alpha", kind: "CALLS" },
                    { source: "c2#c2", target: "two#alpha", kind: "CALLS" },
                ],
            };

            const res = pinnedHits(dir, graph, "Fix `alpha()` and `beta()` behavior", { budgetBytes: 1100, maxPins: 2 });
            assert.ok(res.some((h) => h.pointer.includes("src/two.js:L1-L9") && h.code), "Pin #0 alpha inlined");
            assert.ok(res.some((h) => h.pointer.includes("src/two.js:L10-L12") && h.code), "Pin #1 beta not starved by Pin #0 callers");

            const backHits = [
                { pointer: "src/core.d.ts:L1-L1", code: undefined },
                { pointer: "src/two.js:L10-L12", code: undefined },
            ];
            backfillCompactPointerHits(dir, backHits, 1500, () => false, { narrowPrompt: false });
            assert.equal(backHits[0].code, undefined, ".d.ts hit must be skipped by backfill");
            assert.ok(backHits[1].code && backHits[1].code.includes("beta"), "compact non-decl hit backfilled");
        } finally {
            rmSync(dir, { recursive: true, force: true });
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
            assert.equal(catClaude, null, "Claude single-file cat >220L must pass through without silent 220L truncation");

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

    it("preserves exploratory edit-envelope inlining and the files of every numbered step without clipping", async () => {
        const exploratoryEdit = {
            query: "ErrorReply emit errorOccurred",
            mode: "lexical",
            confidenceTier: "exploratory",
            coverage: 0.42,
            coverageStrong: 0.21,
            isEditPrompt: true,
            hits: [
                {
                    kind: "class",
                    title: "ErrorReply · class",
                    pointer: "src/net/reply.py:L10-L20",
                    snippet: "class ErrorReply(QNetworkReply):",
                    code: "10: class ErrorReply(QNetworkReply):\n11:     def emit_err(self):\n12:         self.error.emit(1)",
                },
            ],
        };
        const editOut = relevantRetrieval(exploratoryEdit, {}, 4, { prompt: "Update `ErrorReply` to emit `errorOccurred`" });
        assert.ok(editOut && editOut.includes("self.error.emit(1)"), "exploratory edit-envelope with strong >= 0.20 & cov >= 0.38 keeps inlined code");

        const exploratoryQa = {
            ...exploratoryEdit,
            isEditPrompt: false,
        };
        const qaOut = relevantRetrieval(exploratoryQa, {}, 4, { prompt: "Explain how ErrorReply works" });
        assert.ok(qaOut && qaOut.includes("[plexer] candidate map"), "exploratory Q&A below 0.60 coverage stays compact candidate map");

        const dir = makeTempRepo("plexer-v3-t12-hints-");
        try {
            mkdirSync(join(dir, "src/state"), { recursive: true });
            mkdirSync(join(dir, "src/systems"), { recursive: true });
            const pad = Array.from({ length: 45 }, (_, i) => `export const pad_${i} = ${i};`).join("\n");
            writeFileSync(
                join(dir, "src/state/History.ts"),
                [
                    "export type HistoryStore = {",
                    ...Array.from({ length: 18 }, (_, i) => `  field${i}: number;`),
                    "  undo: () => void;",
                    "  atTail: () => boolean;",
                    "};",
                    pad,
                    "export function atTail() { return true; }",
                    "export function recordEntry() { return 1; }",
                    "export function undo() { return 'history'; }",
                ].join("\n"),
            );
            writeFileSync(
                join(dir, "src/systems/Actions.ts"),
                [
                    "export type ActionsController = {",
                    ...Array.from({ length: 18 }, (_, i) => `  action${i}: () => void;`),
                    "  clearHistory: () => void;",
                    "};",
                    "export function undo() { return 'actions'; }",
                ].join("\n"),
            );
            await buildGraph(dir, { force: true });

            const prompt = [
                "In the undo state store (`atTail`, `recordEntry`, `undo`), add `clear` without mutating active signals:",
                "1. Add `clear: () -> ()` to `HistoryStore` while keeping `atTail`, `recordEntry`, and `undo` intact.",
                "2. Add `clearHistory: () -> ()` to `ActionsController` delegating to the history store.",
            ].join("\n");
            const res = queryPromptContext(dir, prompt, {});
            assert.ok(
                res?.hits.some((h) => h.pointer.split(":")[0] === "src/systems/Actions.ts"),
                "the file of the second numbered step must be listed even if its type body was trimmed",
            );
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it("normalizes root '.' and './.' prefixes so ask and grep --in . search the repo root", async () => {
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

            const askRes = ask(dir, "normalizeToken", { in: ".", noRefresh: true });
            assert.ok(askRes.hits?.some((h) => h.pointer?.startsWith("src/token.js:")), "ask --in . must return repo-root hits");

            const g = loadGraphCached(contextDirFor(dir));
            const grepRes = grepGraph(g, dir, "normalizeToken", { in: "." });
            assert.ok(grepRes.totalHits >= 1, "grep --in . must find hits at repo root");
            assert.ok(grepRes.groups.some((gr) => gr.path === "src/token.js"));
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it("suppresses Node.js false code-file mentions, keeps Trace prompts read-only, bounds generic collisions <=800B, and supports Go method #Owner.Method pins & live-caller edits", async () => {
        // 1. "Node.js" in package.json prompt must still suppress to 0 B
        assert.equal(
            shouldSuppressLowRoiTurn0(
                "Inspect `package.json` in the root directory and state minimum required Node.js engine version and dependencies.",
                { isEditPrompt: false, confidenceTier: "high", coverage: 0.7, coverageStrong: 0.4, hits: [{ pointer: "src/index.js:L1-L5", title: "main" }] },
                { hasPinned: false, hasExplicitPathMatch: false },
            ),
            true,
        );

        // 2. Read-only Trace prompts mentioning noun phrases ("an update", "handle", "resolve") must not be classified as editEnvelope
        const traceIntent = detectPromptIntent(
            "Trace the fiber scheduling path across this monorepo, citing exact `file:Lx-Ly` lines:\n1. How does an update dispatched during render handle lane selection, and what function terminates the normal path?\n2. Where do hooks route concurrent updates?",
        );
        assert.equal(traceIntent.editEnvelope, false, "read-only Trace prompt with noun 'an update' must remain non-edit");
        const followUpEdit = detectPromptIntent("Explain `normalizeToken` and then fix `normalizeToken()` in `src/core.js`.");
        assert.equal(followUpEdit.editEnvelope, true, "genuine follow-up edit clause must stay editEnvelope=true");

        // 3. Ambiguous generic symbol query at high confidence emits <= 800 B compact pointers-only with no code blocks
        const genericAsk = {
            query: "Validate OAuth2 config",
            confidenceTier: "high",
            coverage: 0.72,
            coverageStrong: 0.52,
            isEditPrompt: false,
            hits: [
                { pointer: "core/auth.go:L407-L407", title: "MappedFields · field", snippet: "MappedFields map[string]string", code: "407: MappedFields map[string]string\n408: ..." },
                { pointer: "core/auth.go:L425-L434", title: "Validate · method", snippet: "func (p OAuth2Config) Validate() error", code: "425: func (p OAuth2Config) Validate() error {\n..." },
            ],
        };
        const genericOut = relevantRetrieval(genericAsk, {}, 4, { prompt: "Locate ONLY the `Validate` implementation enforcing OAuth2 config constraints." });
        assert.ok(genericOut && Buffer.byteLength(genericOut, "utf8") <= 800, "generic collision emits <= 800 B");
        assert.ok(!/```/.test(genericOut), "compact pointer-only emission omits fenced code blocks");

        // 4. Low-confidence Large/Mega dispersed non-edit queries also compact to <= 800 B pointers-only
        const largeDispersedAsk = {
            query: "credentials encryption lifecycle",
            confidenceTier: "high",
            coverage: 0.57,
            coverageStrong: 0.45,
            repoFileCount: 1300,
            isEditPrompt: false,
            hits: [
                { pointer: "src/cred/Mode.ts:L1-L10", title: "Mode · enum", code: "1: enum Mode {}" },
                { pointer: "app-ios/Keychain.swift:L1-L20", title: "Keychain · class", code: "1: class Keychain {}" },
                { pointer: "src/facades/Device.ts:L1-L15", title: "Device · interface", code: "1: interface Device {}" },
            ],
        };
        const largeOut = relevantRetrieval(largeDispersedAsk, {}, 4, { prompt: "Trace the on-device credentials encryption lifecycle." });
        assert.ok(largeOut && Buffer.byteLength(largeOut, "utf8") <= 800 && !/```/.test(largeOut), "dispersed large non-edit falls back to <= 800 B pointers-only");

        // 5. Backticked generic edit symbol with live call sites must not be falsely dropped to 0 B
        const genericEditAsk = {
            query: "errorOccurred error wrapper signal",
            confidenceTier: "high",
            coverage: 0.14,
            coverageStrong: 0.03,
            isEditPrompt: true,
            hits: [
                {
                    pointer: "pkg/proc.py:L20-L20",
                    title: "error · field",
                    snippet: "error = Signal(int)",
                    callSites: ["run (pkg/userscripts.py:L10-L20) → L15: self.proc.error.connect(cb)"],
                    code: "20: error = Signal(int)",
                },
            ],
        };
        const genericEditOut = relevantRetrieval(genericEditAsk, {}, 4, { prompt: "Rename the wrapper signal from `error` to `error_occurred`." });
        assert.ok(genericEditOut && genericEditOut.includes("pkg/proc.py:L20-L20"), "backticked generic edit with live callers must be preserved");

        // 6. Go receiver method extraction sets owner and pin resolution matches legacy #Owner.Method IDs
        const dir = makeTempRepo("plexer-v3-go-owner-");
        try {
            writeFileSync(
                join(dir, "service.go"),
                [
                    "package cleanup",
                    "",
                    "type AuthService struct {",
                    "    enabled bool",
                    "}",
                    "",
                    "func (s *AuthService) RunCleanup() {",
                    "    if !s.enabled {",
                    "        return",
                    "    }",
                    "}",
                    "",
                ].join("\n"),
            );
            await buildGraph(dir, { force: true });
            const g = loadGraphCached(contextDirFor(dir));
            const runNode = g.nodes.find((n) => n.name === "RunCleanup");
            assert.equal(runNode?.owner, "AuthService", "Go receiver method must extract owner");

            // Simulate legacy DB node without owner field to verify #Owner.Method fallback
            const legacyGraph = {
                ...g,
                nodes: g.nodes.map((n) => (n.name === "RunCleanup" ? { ...n, owner: undefined } : n)),
            };
            const pins = pinnedHits(dir, legacyGraph, "Skip disabled entries inside `RunCleanup` in `AuthService`.", { maxPins: 2 });
            assert.ok(pins.some((p) => p.pointer.startsWith("service.go:L")), "legacy Go method without owner still resolves `Method` in `Receiver` pin");
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });
});
