import "../helpers/surface-helpers.js";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildGraph } from "../../src/index.js";
import {
    agySessionPath,
    detectCompactionReset,
    emptyAgySession,
    readAgySession,
    writeAgySession,
} from "../../src/util/session.js";
import { buildPlanExecutionHandoff } from "../../src/hooks/agy/plan-handoff.js";
import { mergeSpan } from "../../src/util/spans.js";
import { handleAgyPreInvocation } from "../../src/hooks/engine/agy-prompt.js";
import { handleAgyPostTool } from "../../src/hooks/engine/post-tool.js";
import { handleAgyPreTool } from "../../src/hooks/adapters/agy.js";
import { parseAgyTranscript } from "../../src/hooks/agy-transcript.js";

function makeTempRepo(prefix) {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    mkdirSync(join(dir, "src"), { recursive: true });
    return dir;
}

function extractSysMsg(rawJson) {
    const obj = JSON.parse(rawJson || "{}");
    return obj.injectSteps?.[0]?.systemMessage?.systemMessage || "";
}

describe("Antigravity orchestrator support", () => {
    it("handles <USER_SETTINGS_CHANGE>, [plan review] SYSTEM_MESSAGE, PLANNER_RESPONSE switches, and CHECKPOINT compaction", () => {
        const appData = mkdtempSync(join(tmpdir(), "plexer-orch-tx-"));
        try {
            const logsDir = join(appData, "brain", "tx-test", ".system_generated", "logs");
            mkdirSync(logsDir, { recursive: true });
            const txPath = join(logsDir, "transcript.jsonl");
            const entries = [
                {
                    step_index: 0,
                    type: "USER_INPUT",
                    content:
                        "<USER_REQUEST>\nFix billing rate\n</USER_REQUEST>\n<USER_SETTINGS_CHANGE>\nThe user changed setting `Model Selection` from None to Frontier A (XHigh).\n</USER_SETTINGS_CHANGE>",
                },
                {
                    step_index: 1,
                    type: "PLANNER_RESPONSE",
                    model: "frontier-a-xhigh",
                    tool_calls: [{ name: "exit_plan_mode", args: { plan: "Edit src/rate.js" } }],
                },
                {
                    step_index: 2,
                    type: "PLANNER_RESPONSE",
                    model: "frontier-b-xhigh",
                    tool_calls: [{ name: "edit_file", args: { Path: "/tmp/src/rate.js" } }],
                },
                {
                    step_index: 3,
                    source: "SYSTEM",
                    type: "SYSTEM_MESSAGE",
                    content: "The following is a <SYSTEM_MESSAGE>\n<SYSTEM_MESSAGE> [plan review due] 30 steps",
                },
                {
                    step_index: 4,
                    type: "CHECKPOINT",
                },
            ];
            writeFileSync(txPath, `${entries.map((e) => JSON.stringify(e)).join("\n")}\n`, "utf8");

            const st = emptyAgySession();
            parseAgyTranscript(txPath, st);
            assert.equal(st.isOrchestratorModel, true);
            assert.equal(st.plannerModel, "frontier-a-xhigh");
            assert.equal(st.executorModel, "frontier-b-xhigh");
            assert.equal(st.orchestratorPhase, "plan");

            // Explicit switch away from Orchestrator clears orchestrator flags
            const st2 = emptyAgySession();
            st2.isOrchestratorModel = true;
            st2.orchestratorPhase = "plan";
            st2.plannerModel = "frontier-a-xhigh";
            const tx2 = join(logsDir, "transcript2.jsonl");
            writeFileSync(
                tx2,
                `${JSON.stringify({
                    step_index: 0,
                    type: "USER_INPUT",
                    content:
                        "<USER_REQUEST>\nHello\n</USER_REQUEST>\n<USER_SETTINGS_CHANGE>\nThe user changed setting `Model Selection` from Orchestrator (Frontier A) to Frontier B (Medium).\n</USER_SETTINGS_CHANGE>",
                })}\n`,
                "utf8",
            );
            parseAgyTranscript(tx2, st2);
            assert.equal(st2.isOrchestratorModel, false);
            assert.equal(st2.orchestratorPhase, null);
            assert.equal(st2.plannerModel, null);

            // detectCompactionReset retains orchestrator model identity
            const st3 = emptyAgySession();
            st3.isOrchestratorModel = true;
            st3.plannerModel = "claude-opus-5-5-high";
            st3.executorModel = "frontier-b-xhigh";
            st3.lastInitialNumSteps = 20;
            assert.equal(detectCompactionReset(st3, { initialNumSteps: 4 }), true);
            assert.equal(st3.isOrchestratorModel, true);
            assert.equal(st3.plannerModel, "claude-opus-5-5-high");
        } finally {
            rmSync(appData, { recursive: true, force: true });
        }
    });

    it("supports Q&A vs Edit Turn-0 headers, deferred mixed-model handoffs, post-plan duplicate-read/explore tightening, and enter_plan_mode", async () => {
        const repo = makeTempRepo("plexer-orch-flow-");
        const qaSid = `orch-qa-${process.pid}-${Date.now()}`;
        const editSid = `orch-edit-${process.pid}-${Date.now()}`;
        const mixedSid = `orch-mix-${process.pid}-${Date.now()}`;
        try {
            const targetFile = join(repo, "src", "calc.js");
            const helperFile = join(repo, "src", "helper.js");
            const mediumLines = Array.from({ length: 42 }, (_, i) => `export const line_${i + 1} = ${i + 1};`).join(
                "\n",
            );
            writeFileSync(
                targetFile,
                `export function computeTaxRate(amount) {\n    return amount * 0.08;\n}\n${mediumLines}\n`,
                "utf8",
            );
            writeFileSync(
                helperFile,
                "import { computeTaxRate } from './calc.js';\nexport function formatBill(a) { return computeTaxRate(a).toFixed(2); }\n",
                "utf8",
            );
            await buildGraph(repo, { force: true });

            // 1. Q&A prompt in Orchestrator plan mode emits 0-call Q&A header (not "draft plan")
            const qaInit = emptyAgySession();
            qaInit.isOrchestratorModel = true;
            qaInit.orchestratorPhase = "plan";
            writeAgySession(qaSid, qaInit);
            const qaOut = extractSysMsg(
                await handleAgyPreInvocation(
                    {
                        conversationId: qaSid,
                        workspacePaths: [repo],
                        initialNumSteps: 1,
                        modelName: "frontier-a-xhigh",
                        prompt: "How does `computeTaxRate` compute tax and who calls it?",
                    },
                    { captureStdout: true },
                ),
            );
            assert.match(qaOut, /computeTaxRate/);
            assert.doesNotMatch(qaOut, /draft plan/);

            // 2. Edit prompt in plan mode -> exit_plan_mode -> deferred executor handoff + tight dup-read + enter_plan_mode
            const editInit = emptyAgySession();
            editInit.isOrchestratorModel = true;
            editInit.orchestratorPhase = "plan";
            editInit.plannerModel = "frontier-a-xhigh";
            writeAgySession(editSid, editInit);
            const editPlanOut = extractSysMsg(
                await handleAgyPreInvocation(
                    {
                        conversationId: editSid,
                        workspacePaths: [repo],
                        initialNumSteps: 1,
                        modelName: "frontier-a-xhigh",
                        prompt: "Update `computeTaxRate` in `src/calc.js` to accept an optional override rate.",
                    },
                    { captureStdout: true },
                ),
            );
            assert.match(editPlanOut, /src\/calc\.js:L1-L3 {2}computeTaxRate/);

            // Simulate reading all lines of src/calc.js during planning, then calling exit_plan_mode
            const stBeforeExit = readAgySession(editSid);
            mergeSpan(stBeforeExit.seenSpans, "src/calc.js", 1, 46);
            mergeSpan(stBeforeExit.seenSpans, "src/helper.js", 1, 3);
            writeAgySession(editSid, stBeforeExit);

            handleAgyPostTool(
                {
                    conversationId: editSid,
                    workspacePaths: [repo],
                    modelName: "frontier-a-xhigh",
                    toolCall: { name: "exit_plan_mode", args: { plan: "Modify `src/calc.js:computeTaxRate`." } },
                },
                { captureStdout: true },
            );
            const afterExit = readAgySession(editSid);
            assert.equal(afterExit.orchestratorPhase, "execute");
            assert.ok(afterExit.pendingPlanText);

            // Executor PreInvocation materializes compact no-reread execution directive
            const execMsg = extractSysMsg(
                await handleAgyPreInvocation(
                    {
                        conversationId: editSid,
                        workspacePaths: [repo],
                        initialNumSteps: 8,
                        modelName: "frontier-b-xhigh",
                    },
                    { captureStdout: true },
                ),
            );
            assert.match(execMsg, /\[plexer\] execution handoff: planned targets .* already in context/);
            assert.equal(readAgySession(editSid).executorModel, "frontier-b-xhigh");

            // Post-handoff duplicate read >=35L (normally allowed under 90L) soft-clamps first, denies on 2nd repeat, unlocks on 3rd retry
            const dupSoft = JSON.parse(
                handleAgyPreTool(
                    {
                        conversationId: editSid,
                        workspacePaths: [repo],
                        modelName: "frontier-b-xhigh",
                        toolCall: { name: "read_file", args: { Path: targetFile, StartLine: 1, EndLine: 40 } },
                    },
                    { captureStdout: true },
                ),
            );
            assert.equal(dupSoft.decision, "allow");
            assert.deepEqual(dupSoft.overwrite, { StartLine: 1, EndLine: 20 });
            const dupDeny = JSON.parse(
                handleAgyPreTool(
                    {
                        conversationId: editSid,
                        workspacePaths: [repo],
                        modelName: "frontier-b-xhigh",
                        toolCall: { name: "read_file", args: { Path: targetFile, StartLine: 1, EndLine: 40 } },
                    },
                    { captureStdout: true },
                ),
            );
            assert.equal(dupDeny.decision, "deny");
            assert.match(String(dupDeny.reason || ""), /already in your context window/);
            const dupRetry = JSON.parse(
                handleAgyPreTool(
                    {
                        conversationId: editSid,
                        workspacePaths: [repo],
                        modelName: "frontier-b-xhigh",
                        toolCall: { name: "read_file", args: { Path: targetFile, StartLine: 1, EndLine: 40 } },
                    },
                    { captureStdout: true },
                ),
            );
            assert.equal(dupRetry.decision, "allow");
            assert.equal(dupRetry.overwrite, undefined);

            // enter_plan_mode flips phase back to 'plan' while preserving pendingBlastRadius
            const stWithBlast = readAgySession(editSid);
            stWithBlast.pendingBlastRadius = "[plexer] blast radius for calc.js, callers: formatBill (src/helper.js)";
            writeAgySession(editSid, stWithBlast);
            handleAgyPostTool(
                {
                    conversationId: editSid,
                    workspacePaths: [repo],
                    modelName: "frontier-b-xhigh",
                    toolCall: { name: "enter_plan_mode", args: { reason: "re-check rate edge case" } },
                },
                { captureStdout: true },
            );
            assert.equal(readAgySession(editSid).orchestratorPhase, "plan");
            const returnPlanMsg = extractSysMsg(
                await handleAgyPreInvocation(
                    {
                        conversationId: editSid,
                        workspacePaths: [repo],
                        initialNumSteps: 13,
                        modelName: "frontier-a-xhigh",
                    },
                    { captureStdout: true },
                ),
            );
            assert.match(returnPlanMsg, /blast radius for calc\.js/);

            // 3. Mixed planner->executor (high-tier planner -> compact-tier executor) uses the compact <=1600B cap on executor Turn 1
            writeAgySession(mixedSid, { ...emptyAgySession(), isOrchestratorModel: true, orchestratorPhase: "plan" });
            const bigPlan = "Update `src/calc.js` and `src/helper.js`.".repeat(1);
            handleAgyPostTool(
                {
                    conversationId: mixedSid,
                    workspacePaths: [repo],
                    modelName: "frontier-a-xhigh",
                    toolCall: { name: "exit_plan_mode", args: { plan: bigPlan } },
                },
                { captureStdout: true },
            );
            const compactExecMsg = extractSysMsg(
                await handleAgyPreInvocation(
                    {
                        conversationId: mixedSid,
                        workspacePaths: [repo],
                        initialNumSteps: 3,
                        modelName: "claude-sonnet-5-5-low",
                    },
                    { captureStdout: true, envFlags: { middlewareEnv: { PLEXER_QUALITY_PROFILE: "compact" } } },
                ),
            );
            assert.match(compactExecMsg, /\[plexer\] execution handoff/);
            assert.ok(Buffer.byteLength(compactExecMsg, "utf8") <= 1600);

            // Default buildPlanExecutionHandoff contract without includeExecuteDirective returns null when all seen
            const seenAll = emptyAgySession();
            seenAll.seenSpans = { "src/calc.js": [[1, 50]], "src/helper.js": [[1, 5]] };
            assert.equal(buildPlanExecutionHandoff([repo], "Update `src/calc.js`.", seenAll), null);

            // Deduplicates repeated symbol refs and skips analogy prose symbols in handoffs
            const dedupHandoff = buildPlanExecutionHandoff(
                [repo],
                "Update `src/calc.js:computeTaxRate` and `computeTaxRate` in `src/calc.js` (matching `applyDiscount` and `formatBill`).",
                emptyAgySession(),
            );
            assert.ok(dedupHandoff?.text);
            assert.equal((dedupHandoff.text.match(/computeTaxRate \(src\/calc\.js:/g) || []).length, 1);
            assert.match(dedupHandoff.text, /• computeTaxRate|computeTaxRate \(/);
            assert.doesNotMatch(dedupHandoff.text, /• (?:applyDiscount|formatBill)\b/);
        } finally {
            for (const sid of [qaSid, editSid, mixedSid]) rmSync(agySessionPath(sid), { force: true });
            rmSync(repo, { recursive: true, force: true });
        }
    });

    it("emits no plan handoff when the plan names no indexed code", async () => {
        const repo = makeTempRepo("plexer-handoff-empty-");
        try {
            writeFileSync(join(repo, "src", "app.js"), "export function bootApp() { return 1; }\n");
            writeFileSync(join(repo, "README.md"), "# Repo\nFix typo comit -> commit\n");
            await buildGraph(repo, { force: true });
            const plan = "# Plan\n- Update `README.md` to fix typo `comit` -> `commit`.\n";
            const handoff = buildPlanExecutionHandoff(
                [repo],
                plan,
                { seenSpans: {} },
                { includeExecuteDirective: true, modelName: "frontier-b-high" },
            );
            assert.equal(handoff, null);
        } finally {
            rmSync(repo, { recursive: true, force: true });
        }
    });

    it("detects Turn-0 Orchestrator via annotations/*.pbtxt, avoids parallel dup-read ping-pong, invalidates failed edits, and expands XHigh handoff", async () => {
        const repo = makeTempRepo("plexer-orch-tune-");
        const appData = mkdtempSync(join(tmpdir(), "plexer-ann-"));
        const annSid = `orch-ann-${process.pid}-${Date.now()}`;
        const dupSid = `orch-dup-${process.pid}-${Date.now()}`;
        try {
            const fileA = join(repo, "src", "a.js");
            const fileB = join(repo, "src", "b.js");
            const bigLines = Array.from({ length: 120 }, (_, i) => `export const val_${i + 1} = ${i + 1};`).join("\n");
            writeFileSync(fileA, `export function alpha() {\n    return 1;\n}\n${bigLines}\n`, "utf8");
            writeFileSync(fileB, `export function beta() {\n    return 2;\n}\n${bigLines}\n`, "utf8");
            for (let i = 1; i <= 4; i++) {
                writeFileSync(join(repo, "src", `extra${i}.js`), `export const extra${i} = ${i};\n`, "utf8");
            }
            await buildGraph(repo, { force: true });

            // 1. Turn-0 detection from <appDataDir>/annotations/<cid>.pbtxt (`plan_execute:true`)
            mkdirSync(join(appData, "annotations"), { recursive: true });
            const artDir = join(appData, "brain", annSid);
            mkdirSync(artDir, { recursive: true });
            writeFileSync(join(appData, "annotations", `${annSid}.pbtxt`), 'title:"Test" plan_execute:true\n', "utf8");

            const turn0Msg = extractSysMsg(
                await handleAgyPreInvocation(
                    {
                        conversationId: annSid,
                        workspacePaths: [repo],
                        artifactDirectoryPath: artDir,
                        invocationNum: 0,
                        initialNumSteps: 1,
                        modelName: "frontier-a-xhigh",
                        prompt: "Update `alpha` in `src/a.js` to return 2.",
                    },
                    { captureStdout: true },
                ),
            );
            assert.match(turn0Msg, /src\/a\.js:L1-L3 {2}alpha/);
            const annState = readAgySession(annSid);
            assert.equal(annState.isOrchestratorModel, true);
            assert.equal(annState.orchestratorPhase, "plan");
            assert.equal(annState.plannerModel, "frontier-a-xhigh");

            // Mid-session planner switch (Frontier A XHigh -> Frontier D High) while .pbtxt still has plan_execute:true keeps Orchestrator active
            const txOff = join(artDir, ".system_generated", "logs", "transcript.jsonl");
            mkdirSync(join(artDir, ".system_generated", "logs"), { recursive: true });
            writeFileSync(
                txOff,
                `${JSON.stringify({
                    step_index: 2,
                    type: "USER_INPUT",
                    content:
                        "<USER_REQUEST>\nSwitch planner\n</USER_REQUEST>\n<USER_SETTINGS_CHANGE>\nThe user changed setting `Model Selection` from Frontier A (XHigh) to Frontier D (High).\n</USER_SETTINGS_CHANGE>",
                })}\n`,
                "utf8",
            );
            await handleAgyPreInvocation(
                {
                    conversationId: annSid,
                    workspacePaths: [repo],
                    artifactDirectoryPath: artDir,
                    transcriptPath: txOff,
                    invocationNum: 1,
                    initialNumSteps: 3,
                    modelName: "frontier-d-high",
                    prompt: "Switch planner",
                },
                { captureStdout: true },
            );
            const afterPlannerSwitch = readAgySession(annSid);
            assert.equal(afterPlannerSwitch.isOrchestratorModel, true);
            assert.equal(afterPlannerSwitch.plannerModel, "frontier-d-high");

            // Rewriting .pbtxt without plan_execute:true disables Orchestrator cleanly even across subsequent prompts
            writeFileSync(join(appData, "annotations", `${annSid}.pbtxt`), 'title:"Test"\n', "utf8");
            await handleAgyPreInvocation(
                {
                    conversationId: annSid,
                    workspacePaths: [repo],
                    artifactDirectoryPath: artDir,
                    transcriptPath: txOff,
                    invocationNum: 2,
                    initialNumSteps: 5,
                    modelName: "frontier-b-high",
                    prompt: "Continue without orchestrator",
                },
                { captureStdout: true },
            );
            const afterOff = readAgySession(annSid);
            assert.equal(afterOff.isOrchestratorModel, false);

            // 2. Parallel duplicate reads on a.js + b.js succeed on first retry without ping-pong,
            //    and failed edit_file invalidates seenSpans without setting editedInPrompt
            const dupInit = emptyAgySession();
            dupInit.isOrchestratorModel = true;
            dupInit.orchestratorPhase = "execute";
            mergeSpan(dupInit.seenSpans, "src/a.js", 1, 120);
            mergeSpan(dupInit.seenSpans, "src/b.js", 1, 120);
            writeAgySession(dupSid, dupInit);

            const softA = JSON.parse(
                handleAgyPreTool(
                    {
                        conversationId: dupSid,
                        workspacePaths: [repo],
                        toolCall: { name: "read_file", args: { Path: fileA, StartLine: 1, EndLine: 95 } },
                    },
                    { captureStdout: true },
                ),
            );
            const softB = JSON.parse(
                handleAgyPreTool(
                    {
                        conversationId: dupSid,
                        workspacePaths: [repo],
                        toolCall: { name: "read_file", args: { Path: fileB, StartLine: 1, EndLine: 95 } },
                    },
                    { captureStdout: true },
                ),
            );
            assert.equal(softA.decision, "allow");
            assert.equal(softB.decision, "allow");
            assert.deepEqual(softA.overwrite, { StartLine: 1, EndLine: 20 });
            assert.deepEqual(softB.overwrite, { StartLine: 1, EndLine: 20 });

            const denyA = JSON.parse(
                handleAgyPreTool(
                    {
                        conversationId: dupSid,
                        workspacePaths: [repo],
                        toolCall: { name: "read_file", args: { Path: fileA, StartLine: 1, EndLine: 95 } },
                    },
                    { captureStdout: true },
                ),
            );
            const denyB = JSON.parse(
                handleAgyPreTool(
                    {
                        conversationId: dupSid,
                        workspacePaths: [repo],
                        toolCall: { name: "read_file", args: { Path: fileB, StartLine: 1, EndLine: 95 } },
                    },
                    { captureStdout: true },
                ),
            );
            assert.equal(denyA.decision, "deny");
            assert.equal(denyB.decision, "deny");

            const retryA = JSON.parse(
                handleAgyPreTool(
                    {
                        conversationId: dupSid,
                        workspacePaths: [repo],
                        toolCall: { name: "read_file", args: { Path: fileA, StartLine: 1, EndLine: 95 } },
                    },
                    { captureStdout: true },
                ),
            );
            const retryB = JSON.parse(
                handleAgyPreTool(
                    {
                        conversationId: dupSid,
                        workspacePaths: [repo],
                        toolCall: { name: "read_file", args: { Path: fileB, StartLine: 1, EndLine: 95 } },
                    },
                    { captureStdout: true },
                ),
            );
            assert.equal(retryA.decision, "allow");
            assert.equal(retryB.decision, "allow");

            handleAgyPostTool(
                {
                    conversationId: dupSid,
                    workspacePaths: [repo],
                    error: "target content not found",
                    toolCall: { name: "edit_file", args: { Path: fileA } },
                },
                { captureStdout: true },
            );
            const afterFailedEdit = readAgySession(dupSid);
            assert.equal(afterFailedEdit.editedInPrompt, false);
            assert.equal((afterFailedEdit.seenSpans["src/a.js"] || []).length, 0);
            const postFailReadA = JSON.parse(
                handleAgyPreTool(
                    {
                        conversationId: dupSid,
                        workspacePaths: [repo],
                        toolCall: { name: "read_file", args: { Path: fileA, StartLine: 1, EndLine: 95 } },
                    },
                    { captureStdout: true },
                ),
            );
            assert.equal(postFailReadA.decision, "allow");

            // 3. High-tier handoff tightens to <=2200B / 4 targets, default <=1800B, compact <=1600B,
            //    filters stop/tool/dunder symbols, and skips seen-file skeleton dumps
            const bigPlan = [
                "Use `edit_file` and check `__init__` and `get` before modifying `src/a.js:L10-L20`",
                "`src/b.js`",
                "`src/extra1.js`",
                "`src/extra2.js`",
                "`src/extra3.js`",
                "`src/extra4.js`",
            ].join(" and ");
            const xhighHandoff = buildPlanExecutionHandoff([repo], bigPlan, emptyAgySession(), {
                budgetTier: "high",
                includeExecuteDirective: true,
            });
            assert.ok(xhighHandoff?.text);
            assert.ok(Buffer.byteLength(xhighHandoff.text, "utf8") <= 2200);
            assert.match(xhighHandoff.text, /src\/a\.js:L10-L20/);
            assert.match(xhighHandoff.text, /10: export const val_7 = 7;/);
            assert.equal((xhighHandoff.text.match(/\n • /g) || []).length <= 4, true);

            const highHandoff = buildPlanExecutionHandoff([repo], bigPlan, emptyAgySession(), {
                budgetTier: "high",
                inlineMaxLines: 50,
                includeExecuteDirective: true,
            });
            assert.ok(highHandoff?.text);
            assert.ok(Buffer.byteLength(highHandoff.text, "utf8") <= 2200);
            assert.match(highHandoff.text, /src\/a\.js:L10-L20/);
            assert.match(highHandoff.text, /10: export const val_7 = 7;/);

            const mediumHandoff = buildPlanExecutionHandoff([repo], bigPlan, emptyAgySession(), {
                budgetTier: "default",
                includeExecuteDirective: true,
            });
            assert.ok(mediumHandoff?.text);
            assert.ok(Buffer.byteLength(mediumHandoff.text, "utf8") <= 1800);
            assert.equal((mediumHandoff.text.match(/\n • /g) || []).length <= 4, true);

            const compactHandoff = buildPlanExecutionHandoff([repo], bigPlan, emptyAgySession(), {
                budgetTier: "compact",
                includeExecuteDirective: true,
            });
            assert.ok(compactHandoff?.text);
            assert.ok(Buffer.byteLength(compactHandoff.text, "utf8") <= 1600);

            writeFileSync(
                join(repo, "src", "noise.py"),
                "class Widget:\n    def __init__(self):\n        pass\ndef edit_file():\n    return 1\n",
            );
            await buildGraph(repo, { force: true });
            const stopSymHandoff = buildPlanExecutionHandoff(
                [repo],
                "1. Call `edit_file` or inspect `__init__` in `src/a.js:L1-L3`.",
                emptyAgySession(),
                { budgetTier: "default", includeExecuteDirective: true },
            );
            assert.doesNotMatch(
                String(stopSymHandoff?.text || ""),
                /src\/noise\.py/,
                "stop/tool/dunder symbols must not pull unrelated files",
            );

            const partialSeenState = emptyAgySession();
            mergeSpan(partialSeenState.seenSpans, "src/a.js", 1, 3);
            const noSkeletonHandoff = buildPlanExecutionHandoff(
                [repo],
                "Update `alpha` in `src/a.js`.",
                partialSeenState,
                { budgetTier: "default", includeExecuteDirective: true },
            );
            assert.ok(noSkeletonHandoff?.text);
            assert.doesNotMatch(
                noSkeletonHandoff.text,
                /val_1|unseen callers|unseen tests/,
                "partially-seen target file must skip skeleton/caller noise and emit 1-line directive",
            );

            // 4. Post-compaction working-set anchor preserves prior active files into next prompt <= 1800B and clears once consumed
            const cmpSid = `orch-cmp-${process.pid}-${Date.now()}`;
            try {
                const cmpInit = emptyAgySession();
                cmpInit.lastEditedFile = fileA;
                cmpInit.lastInitialNumSteps = 12;
                writeAgySession(cmpSid, cmpInit);
                const anchorMsg = extractSysMsg(
                    await handleAgyPreInvocation(
                        {
                            conversationId: cmpSid,
                            workspacePaths: [repo],
                            invocationNum: 2,
                            initialNumSteps: 2,
                            modelName: "frontier-a-xhigh",
                            prompt: "Continue finishing the remaining edge case.",
                        },
                        { captureStdout: true },
                    ),
                );
                assert.match(anchorMsg, /\[plexer\] post-compaction working-set anchor/);
                assert.match(anchorMsg, /src\/a\.js/);
                const anchorStart = anchorMsg.indexOf("[plexer] post-compaction working-set anchor");
                assert.ok(Buffer.byteLength(anchorMsg.slice(anchorStart), "utf8") <= 1800);
                assert.deepEqual(readAgySession(cmpSid).postCompactAnchorFiles, []);
            } finally {
                rmSync(agySessionPath(cmpSid), { force: true });
            }
        } finally {
            for (const sid of [annSid, dupSid]) rmSync(agySessionPath(sid), { force: true });
            rmSync(appData, { recursive: true, force: true });
            rmSync(repo, { recursive: true, force: true });
        }
    });
});
