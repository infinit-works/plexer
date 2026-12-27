/**
 * Hands an approved plan, with the code it names, to the model that carries it out. Antigravity plans and executes with
 * different models.
 */
import { buildPlanExecutionHandoff } from "../agy/plan-handoff.js";
import { isReadOnlySubagentInput } from "../agy/subagent.js";
import { readAgyPlanExecuteFlag, resolveHookMiddlewareCfg } from "../agy-context.js";
import { mergeSpan, stampSeenMtime } from "../../util/spans.js";
import { resolveBudgetTier } from "./budget.js";

const PLAN_APPROVAL_RE =
    /^(?:please\s+)?(?:proceed|go\s+ahead|approve[d]?|lgtm|yes|yep|sure|ok(?:ay)?|looks\s+good|ship\s+it|execute(?:\s+(?:it|the\s+plan))?|apply(?:\s+(?:it|the\s+plan))?|implement(?:\s+(?:it|the\s+plan))?)[.!?\s]*$/i;
const PLAN_REVIEW_RE = /\[plan review(?:\s+due)?\]/i;
const PLAN_COMMAND_RE = /^(?:\/[a-z][a-z0-9_-]*\s+)*\/(?:plan|grill-me)\b/i;

export function hasPlanToHandOver(agyState, rawPrompt) {
    if (PLAN_COMMAND_RE.test(rawPrompt) || !(agyState.pendingPlanHandoff || agyState.pendingPlanText)) return false;
    return (
        !agyState.pendingPlanAwaitApproval ||
        agyState.orchestratorPhase === "execute" ||
        PLAN_APPROVAL_RE.test(rawPrompt)
    );
}

/** Takes the plan that waits for this prompt, with the code it names. Null when there is none. */
export function takePlan(agyState, { rawPrompt, input, workspaceDirs, opts }) {
    if (!hasPlanToHandOver(agyState, rawPrompt)) return null;
    const dirs = agyState.pendingPlanWorkspaceDirs?.length ? agyState.pendingPlanWorkspaceDirs : workspaceDirs;
    let text = agyState.pendingPlanHandoff,
        spans = agyState.pendingPlanSpans ?? [];
    if (!text) {
        const budgetTier = resolveBudgetTier(input, {
            qualityProfile: resolveHookMiddlewareCfg(dirs[0] || null, opts).qualityProfile,
        });
        const handoff = buildPlanExecutionHandoff(dirs, agyState.pendingPlanText, agyState, {
            getGraph: opts.getGraph,
            budgetTier,
            includeExecuteDirective: true,
        });
        if (handoff?.text) {
            ({ text, spans = [] } = handoff);
            agyState.planTargetFiles = [
                ...new Set([...(agyState.planTargetFiles ?? []), ...(handoff.targetFiles ?? [])]),
            ];
        }
    }
    if (text) {
        agyState.seenSpans ??= {};
        for (const { key, start, end } of spans) {
            mergeSpan(agyState.seenSpans, key, start, end);
            stampSeenMtime(agyState, key, dirs);
        }
        if (agyState.pendingPlanHash) agyState.lastEmittedPlanHash = agyState.pendingPlanHash;
    }
    Object.assign(agyState, {
        pendingPlanHandoff: null,
        pendingPlanText: null,
        pendingPlanHash: null,
        pendingPlanWorkspaceDirs: [],
        pendingPlanSpans: [],
        pendingPlanAwaitApproval: false,
    });
    return text ?? null;
}
export function syncAgyOrchestratorInvocationState(agyState, input, rawPrompt, isNewPrompt, curModel) {
    if (agyState.isSwarmWorker || isReadOnlySubagentInput(input, rawPrompt)) {
        Object.assign(agyState, { orchestratorPhase: null, isOrchestratorModel: false, planTargetFiles: [] });
        return;
    }
    if (isNewPrompt || Number(input?.invocationNum ?? 0) <= 1 || !agyState.planExecuteChecked) {
        const planExecFlag = readAgyPlanExecuteFlag(input);
        if (planExecFlag === true) {
            Object.assign(agyState, { isOrchestratorModel: true, planExecuteChecked: true });
            if (!agyState.orchestratorPhase) agyState.orchestratorPhase = "plan";
            if (curModel && agyState.orchestratorPhase === "plan") agyState.plannerModel = curModel;
        } else if (planExecFlag === false) {
            Object.assign(agyState, {
                isOrchestratorModel: false,
                planExecuteChecked: true,
                orchestratorPhase: null,
                plannerModel: null,
                executorModel: null,
            });
        }
    }
    if (agyState.isOrchestratorModel && agyState.orchestratorPhase === "execute" && curModel && agyState.plannerModel) {
        if (curModel !== agyState.plannerModel && !agyState.executorModel) agyState.executorModel = curModel;
        else if (
            agyState.executorModel &&
            curModel === agyState.plannerModel &&
            curModel !== agyState.executorModel &&
            !agyState.pendingPlanText &&
            !agyState.pendingPlanHandoff
        ) {
            agyState.orchestratorPhase = "plan";
        }
    }
    const isPlanApproval = Boolean(agyState.pendingPlanAwaitApproval && PLAN_APPROVAL_RE.test(rawPrompt));
    if (isNewPrompt && agyState.hasDirectUserInput && !PLAN_REVIEW_RE.test(rawPrompt)) {
        agyState.orchestratorPhase = isPlanApproval ? "execute" : agyState.isOrchestratorModel ? "plan" : null;
        if (!isPlanApproval) {
            agyState.planTargetFiles = [];
            agyState.lastPlanText = null;
        }
    }
    if (PLAN_REVIEW_RE.test(rawPrompt) && agyState.editedInPrompt) {
        Object.assign(agyState, {
            pendingPlanText: null,
            pendingPlanHandoff: null,
            pendingPlanSpans: [],
            pendingPlanAwaitApproval: false,
        });
    }
}
