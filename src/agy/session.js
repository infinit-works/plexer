import { join } from 'node:path';
import {
    agyLastRepoPath,
    agyTempDir,
    readAgyLastRepo,
    readJson,
    writeAgyLastRepo,
    writeJsonAtomic,
} from '../util/state.js';

export { agyTempDir, agyLastRepoPath, readAgyLastRepo, writeAgyLastRepo };

export function emptyAgySession() {
    return {
        transcriptOffset: 0,
        transcriptSize: 0,
        transcriptStepSeq: 0,
        lastUserPrompt: null,
        lastUserStep: -1,
        lastProcessedPrompt: null,
        lastProcessedStep: null,
        lastInjectedStep: -1,
        lastInitialNumSteps: null,
        lastTouchedPath: null,
        lastEditedFile: null,
        lastReadRelFile: null,
        orientedDirs: [],
        pendingBlastRadius: null,
        pendingAdvisory: null,
        pendingPlanHandoff: null,
        pendingPlanSpans: [],
        pendingPlanHash: null,
        lastPlanText: null,
        lastEmittedPlanHash: null,
        pendingMidLoopFile: null,
        midLoopHintEmitted: false,
        turn0Matched: false,
        turn0Delivered: null,
        turn0EmitStep: -1,
        turn0SeenKeys: [],
        promptTurnCount: 0,
        lastQuery: null,
        perAgentQuery: {},
        injectedPointers: [],
        seenSpans: {},
        seenMtimes: {},
        fileSliceCounts: {},
        lastFileReadEnd: {},
        emittedBlastFiles: [],
        emittedBlastFilesByRepo: {},
        emittedSwarmCollisions: [],
        swarmForkChecked: false,
        isSwarmMember: null,
        isOrchestratorModel: false,
        orchestratorExplicitlyDisabled: false,
        planExecuteChecked: false,
        orchestratorPhase: null,
        plannerModel: null,
        executorModel: null,
        lastObservedModel: null,
        pendingPlanText: null,
        pendingPlanWorkspaceDirs: [],
        planTargetFiles: [],
        postCompactAnchorFiles: [],
        pendingPlanAwaitApproval: false,
        lastCheckpointStep: null,
        hasDirectUserInput: false,
        subagentSenderId: null,
        lastBlockedReadKey: null,
        blockedReadKeys: [],
        lastWarnedReadKey: null,
        warnedReadKeys: [],
        lastBlockedSearchKey: null,
        blockedSearchKeys: [],
        editSeq: 0,
        lastGitDiffKey: null,
        lastGitDiffEditSeq: -1,
        seenSearchKeys: [],
        preEditToolTurns: 0,
        lastPreEditToolAtMs: 0,
        isEditPrompt: false,
        editTargetFiles: [],
        preEditInvocations: 0,
        editedInPrompt: false,
        exploreGuardEmitted: false,
        exploreGuardStage: 0,
        workingSet: null,
        postCompactWorkingSetReady: false,
        compactWarnStage: null,
        lastContextTokens: 0,
        lastCacheReadTokens: 0,
        terseEmitted: false,
        dossierEmitted: false,
        lastRetrievalText: null,
    };
}

/**
 * Canonical compaction reset shared across `detectCompactionReset`,
 * `CHECKPOINT` transcript parsing, and `SessionStart(compact)` hooks.
 * Preserves `workingSet` and marks `postCompactWorkingSetReady = true` when present.
 */
export function resetSessionForCompaction(agyState, opts = {}) {
    if (!agyState || typeof agyState !== 'object')
        return agyState;
    if (typeof opts.captureAnchors === 'function')
        opts.captureAnchors(agyState);
    agyState.seenSpans = {};
    agyState.turn0SeenKeys = [];
    agyState.seenMtimes = {};
    agyState.fileSliceCounts = {};
    agyState.lastFileReadEnd = {};
    agyState.lastReadRelFile = null;
    agyState.injectedPointers = [];
    agyState.orientedDirs = [];
    delete agyState.orientedRepos;
    agyState.turn0Matched = false;
    agyState.turn0Delivered = null;
    agyState.turn0EmitStep = -1;
    agyState.midLoopHintEmitted = false;
    agyState.pendingMidLoopFile = null;
    agyState.pendingAdvisory = null;
    agyState.emittedBlastFiles = [];
    agyState.emittedBlastFilesByRepo = {};
    agyState.lastBlockedReadKey = null;
    agyState.blockedReadKeys = [];
    agyState.lastWarnedReadKey = null;
    agyState.warnedReadKeys = [];
    agyState.lastBlockedSearchKey = null;
    agyState.blockedSearchKeys = [];
    agyState.seenSearchKeys = [];
    agyState.isEditPrompt = false;
    agyState.editTargetFiles = [];
    agyState.planTargetFiles = [];
    agyState.pendingPlanHandoff = null;
    agyState.pendingPlanSpans = [];
    agyState.pendingPlanText = null;
    agyState.pendingPlanHash = null;
    agyState.pendingPlanWorkspaceDirs = [];
    agyState.pendingPlanAwaitApproval = false;
    agyState.lastPlanText = null;
    agyState.lastEmittedPlanHash = null;
    agyState.preEditInvocations = 0;
    agyState.preEditToolTurns = 0;
    agyState.lastPreEditToolAtMs = 0;
    agyState.editedInPrompt = false;
    agyState.exploreGuardEmitted = false;
    agyState.exploreGuardStage = 0;
    agyState.compactWarnStage = null;
    agyState.lastContextTokens = 0;
    agyState.lastCacheReadTokens = 0;
    agyState.terseEmitted = false;
    agyState.dossierEmitted = false;
    agyState.orchestratorPhase = agyState.isOrchestratorModel ? 'plan' : null;
    if (opts.resetProcessedPrompt) {
        agyState.lastProcessedPrompt = null;
        agyState.lastProcessedStep = null;
    }
    if (agyState.workingSet) {
        agyState.postCompactWorkingSetReady = true;
    }
    if ('nudges' in agyState) {
        agyState.nudges = 0;
    }
    return agyState;
}

export function agySessionPath(sessionId) {
    const safeId = String(sessionId || 'default').replace(/[^a-zA-Z0-9._-]/g, '_');
    return join(agyTempDir(), `plexer-agy-${safeId}.json`);
}

export function readAgySession(sessionId) {
    return { ...emptyAgySession(), ...(readJson(agySessionPath(sessionId)) ?? {}) };
}

export function writeAgySession(sessionId, state) {
    try {
        writeJsonAtomic(agySessionPath(sessionId), state);
    }
    catch { /* best-effort */ }
}
