/** Prompt and session start for Antigravity. It calls the hook before every model call, not only once per prompt. */
import { contentHash } from "../../util/id.js";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { contextDirFor } from "../../util/paths.js";
import {
    activeWorkspaceDirs,
    emitHookPayload,
    fitAgyEphemeral,
    hooksAreOff,
    loadAgyContext,
    pruneStaleAgySessions,
    resolveHookMiddlewareCfg,
    saveAgyContext,
} from "../agy-context.js";
import {
    normalizePromptKey,
    capturePreCompactionTargets,
    extractMetadataContext,
    extractPathsFromText,
    stripUserRequestTags,
} from "../agy-transcript.js";
import { isReadOnlySubagentInput } from "../agy/subagent.js";
import { seedForkedSwarmSession } from "../agy/swarm-sync.js";
import { takeCompactionAnchor } from "../prompt/anchor.js";
import { MAX_CONTEXT, contextForPrompt, setIndexedWorkspaces, startPrompt, takeNotices } from "../prompt/context.js";
import { forbidsRepoReads } from "../prompt/limits.js";
import { hasPlanToHandOver, syncAgyOrchestratorInvocationState, takePlan } from "../prompt/plan.js";
import { isClean, probeDrift } from "../../graph/fingerprint.js";
import { hasIndex, isIndexable, refreshWorkspaceDirs } from "../prompt/refresh.js";
import { detectCompactionReset } from "../../util/session.js";
import { writeAgyLastRepo } from "../../util/state.js";
import { triggerBackgroundSync } from "./post-tool/edit-blast.js";
import { orderIndexedDirsDeterministic } from "./prompt.js";

const NOTHING = "{}\n";

export async function handleAgySessionStart(input, opts = {}) {
    if (hooksAreOff(opts.envFlags)) return emitHookPayload(NOTHING, opts);
    try {
        if (!opts.sessionStore) pruneStaleAgySessions();
    } catch {
        /* best-effort */
    }
    const { agyState, dir } = loadAgyContext(input, { ...opts, skipTranscriptParse: true });
    for (const root of activeWorkspaceDirs(input, agyState, dir, opts)) {
        if (!isIndexable(root)) continue;
        const outDir = contextDirFor(root);
        let clean = false;
        if (hasIndex(outDir)) {
            try {
                const drift =
                    typeof opts.probeDrift === "function" ? opts.probeDrift(root, outDir) : probeDrift(root, outDir);
                clean = Boolean(drift && isClean(drift));
            } catch {
                clean = false;
            }
        }
        if (!clean) (opts.scheduleRefresh ?? triggerBackgroundSync)(root);
    }
    return emitHookPayload(NOTHING, opts);
}

function consumeCompactionState(agyState, input) {
    const compacted =
        detectCompactionReset(agyState, input, {
            captureAnchors: capturePreCompactionTargets,
            resetProcessedPrompt: true,
        }) || Boolean(agyState?._justCompacted);
    if (agyState && typeof agyState === "object") {
        agyState._justCompacted = false;
        if (compacted) {
            agyState.readSnapshots = {};
            agyState.readTurn = 0;
            agyState.terseEmitted = false;
        }
    }
    return compacted;
}

function updateAgyPromptState(input, agyState) {
    const directPrompt =
        typeof input?.prompt === "string" && input.prompt.trim()
            ? input.prompt
            : typeof input?.lastUserInput === "string" && input.lastUserInput.trim()
              ? input.lastUserInput
              : null;
    if (directPrompt) {
        if (typeof input?.prompt === "string" && input.prompt.trim() && !/\[Message\]/i.test(directPrompt))
            agyState.hasDirectUserInput = true;
        extractMetadataContext(directPrompt, agyState);
        if (/\[plan review(?:\s+due)?\]/i.test(directPrompt)) agyState.orchestratorPhase = "plan";
        const cleaned = stripUserRequestTags(directPrompt);
        if (cleaned) {
            agyState.lastUserPrompt = cleaned;
            extractPathsFromText(cleaned, agyState);
        }
    }
    const curModel = String(input?.modelName ?? "").trim();
    if (/orchestrator/i.test(curModel)) agyState.isOrchestratorModel = true;
    return curModel;
}

export async function handleAgyPreInvocation(input, opts = {}) {
    if (hooksAreOff(opts.envFlags)) return emitHookPayload(NOTHING, opts);
    const { sid, agyState, dir } = loadAgyContext(input, opts);
    const wasCompacted = consumeCompactionState(agyState, input),
        forkSeeded = seedForkedSwarmSession(sid, agyState, opts);
    const curModel = updateAgyPromptState(input, agyState),
        workspaceDirs = activeWorkspaceDirs(input, agyState, dir, opts);

    const rawPrompt = String(agyState.lastUserPrompt ?? "").trim(),
        prompt = normalizePromptKey(rawPrompt),
        promptKey = prompt && `sha256:${contentHash(prompt)}`;
    const isNewPrompt = Boolean(
        prompt &&
            ((promptKey !== agyState.lastProcessedPrompt && prompt !== agyState.lastProcessedPrompt) ||
                (typeof agyState.lastUserStep === "number" && agyState.lastUserStep !== agyState.lastProcessedStep)),
    );
    if (isNewPrompt)
        Object.assign(agyState, {
            hasActivePrompt: true,
            lastProcessedPrompt: promptKey,
            lastProcessedStep: agyState.lastUserStep,
            testedInPrompt: [],
            editedFileSeqInPrompt: {},
            coupledTestStopContinued: false,
            rawTruncNudgeSent: false,
        });
    const finish = (text = "") => {
        if (text || isNewPrompt || wasCompacted || forkSeeded || agyState._dirtyTranscriptOffset)
            saveAgyContext(sid, agyState, opts);
        return emitHookPayload(
            text ? `${JSON.stringify({ injectSteps: [{ systemMessage: { systemMessage: text } }] })}\n` : NOTHING,
            opts,
        );
    };
    if (forbidsRepoReads(rawPrompt)) {
        if (isNewPrompt) startPrompt(agyState);
        return finish();
    }
    if (isReadOnlySubagentInput(input, rawPrompt)) agyState.isReadOnlySubagent = true;
    else if (isNewPrompt) agyState.isReadOnlySubagent = false;
    syncAgyOrchestratorInvocationState(agyState, input, rawPrompt, isNewPrompt, curModel);

    const wantsAnchor = agyState.postCompactWorkingSetReady || agyState.postCompactAnchorFiles?.length > 0;
    const knownIndexed =
        !isNewPrompt && Array.isArray(agyState.workspaceIndexedDirs) && agyState.workspaceIndexedDirs.length > 0
            ? new Set(agyState.workspaceIndexedDirs.filter(Boolean).map((root) => resolve(root)))
            : null;
    const needsBuild =
        !isNewPrompt &&
        workspaceDirs.some(
            (root) =>
                Boolean(root) &&
                !knownIndexed?.has(resolve(root)) &&
                !hasIndex(contextDirFor(root)) &&
                isIndexable(root),
        );
    const hasNotice =
        agyState.pendingAdvisory ||
        agyState.pendingBlastRadius ||
        (opts.lspPool && agyState.pendingLspFiles?.length > 0);
    if (!isNewPrompt && !wantsAnchor && !needsBuild && !hasNotice && !hasPlanToHandOver(agyState, rawPrompt))
        return finish();

    const verified =
        isNewPrompt || needsBuild || wantsAnchor
            ? await refreshWorkspaceDirs(workspaceDirs, { ...opts, prompt: rawPrompt })
            : new Set();
    const indexedDirs = orderIndexedDirsDeterministic(workspaceDirs.filter((root) => existsSync(contextDirFor(root))));
    if (indexedDirs.length) setIndexedWorkspaces(agyState, indexedDirs);
    if (dir && indexedDirs.length) writeAgyLastRepo(dir);
    const parts = isNewPrompt
        ? contextForPrompt(agyState, indexedDirs, {
              rawPrompt,
              input,
              cfg: resolveHookMiddlewareCfg(indexedDirs[0] || null, opts),
              verified,
              wasCompacted,
              opts,
          })
        : [
              ...takeNotices(agyState, opts),
              takePlan(agyState, { rawPrompt, input, workspaceDirs, opts }),
              takeCompactionAnchor(agyState, indexedDirs, { verified, getGraph: opts.getGraph }),
          ].filter(Boolean);
    const text = fitAgyEphemeral(parts.join("\n\n"), MAX_CONTEXT);
    if (isNewPrompt && agyState.turn0Matched) {
        agyState.turn0EmitStep = agyState.lastUserStep ?? -1;
        agyState.turn0Delivered = input?.transcriptPath && !opts.sessionStore ? "pending" : true;
    }
    return finish(text);
}
