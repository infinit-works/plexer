import { join } from 'node:path';
import { agyLastRepoPath, agyTempDir, readAgyLastRepo, readJson, writeAgyLastRepo, writeJsonAtomic } from '../util/state.js';

export { agyTempDir, agyLastRepoPath, readAgyLastRepo, writeAgyLastRepo };
export const MAX_MID_LOOP_HINTS_PER_SESSION = 5;

export function isMidLoopExhausted(agyState) {
    const emitted = Array.isArray(agyState?.midLoopEmittedFiles) ? agyState.midLoopEmittedFiles : [];
    return emitted.length >= MAX_MID_LOOP_HINTS_PER_SESSION || Boolean(agyState?.midLoopHintEmitted && emitted.length === 0);
}

const compactionResetFields = () => ({
    seenSpans: {}, turn0SeenKeys: [], seenMtimes: {}, fileSliceCounts: {}, lastFileReadEnd: {},
    lastReadRelFile: null, injectedPointers: [], orientedDirs: [],
    turn0Matched: false, turn0Delivered: null, turn0EmitStep: -1,
    midLoopHintEmitted: false, midLoopEmittedFiles: [], pendingMidLoopFile: null,
    exploratoryMapEmitted: false, rawCodeGrepCount: 0, rawGrepNudgeEmitted: false,
    pendingAdvisory: null, emittedBlastFiles: [], emittedBlastFilesByRepo: {},
    emittedImpactKeys: [], emittedSwarmCollisions: [],
    lastBlockedReadKey: null, blockedReadKeys: [], lastWarnedReadKey: null, warnedReadKeys: [],
    lastBlockedSearchKey: null, blockedSearchKeys: [], seenSearchKeys: [],
    isEditPrompt: false, editTargetFiles: [], planTargetFiles: [],
    pendingPlanHandoff: null, pendingPlanSpans: [], pendingPlanText: null, pendingPlanHash: null,
    pendingPlanWorkspaceDirs: [], pendingPlanAwaitApproval: false, lastPlanText: null, lastEmittedPlanHash: null,
    preEditInvocations: 0, preEditToolTurns: 0, lastPreEditToolAtMs: 0, editedInPrompt: false,
    exploreGuardEmitted: false, exploreGuardStage: 0, terseEmitted: false, dossierEmitted: false, lastRetrievalText: null,
});

export function emptyAgySession() {
    return {
        transcriptOffset: 0, transcriptSize: 0, transcriptStepSeq: 0,
        lastUserPrompt: null, lastUserStep: -1, lastProcessedPrompt: null, lastProcessedStep: null,
        lastInjectedStep: -1, lastInitialNumSteps: null, lastTouchedPath: null, lastEditedFile: null,
        pendingBlastRadius: null, promptTurnCount: 0, lastQuery: null, perAgentQuery: {},
        swarmForkChecked: false, isSwarmMember: null, isOrchestratorModel: false,
        orchestratorExplicitlyDisabled: false, planExecuteChecked: false, orchestratorPhase: null,
        plannerModel: null, executorModel: null, lastObservedModel: null,
        postCompactAnchorFiles: [], lastCheckpointStep: null, hasDirectUserInput: false, subagentSenderId: null, isReadOnlySubagent: false,
        editSeq: 0, lastGitDiffKey: null, lastGitDiffEditSeq: -1, workingSet: null, postCompactWorkingSetReady: false,
        ...compactionResetFields(),
    };
}

export function resetSessionForCompaction(agyState, opts = {}) {
    if (!agyState || typeof agyState !== 'object') return agyState;
    if (typeof opts.captureAnchors === 'function') opts.captureAnchors(agyState);
    Object.assign(agyState, compactionResetFields());
    delete agyState.orientedRepos;
    agyState.orchestratorPhase = agyState.isOrchestratorModel ? 'plan' : null;
    if (opts.resetProcessedPrompt) { agyState.lastProcessedPrompt = null; agyState.lastProcessedStep = null; }
    if (agyState.workingSet) agyState.postCompactWorkingSetReady = true;
    if ('nudges' in agyState) agyState.nudges = 0;
    return agyState;
}

export function detectCompactionReset(agyState, input, opts = {}) {
    if (!agyState || typeof agyState !== 'object') return false;
    const cur = input?.initialNumSteps;
    if (typeof cur !== 'number' || !Number.isFinite(cur)) return false;
    const prev = agyState.lastInitialNumSteps;
    const compacted = typeof prev === 'number' && Number.isFinite(prev) && cur < prev;
    if (compacted) resetSessionForCompaction(agyState, opts);
    agyState.lastInitialNumSteps = cur;
    return compacted;
}

export const agySessionPath = (sessionId) => join(agyTempDir(), `plexer-agy-${String(sessionId || 'default').replace(/[^A-Za-z0-9_.-]/g, '_')}.json`);

export function readAgySession(sessionId) {
    const raw = readJson(agySessionPath(sessionId));
    return raw && typeof raw === 'object' ? { ...emptyAgySession(), ...raw } : emptyAgySession();
}

export function writeAgySession(sessionId, state) {
    try { writeJsonAtomic(agySessionPath(sessionId), state); }
    catch (err) { if (!err || typeof err !== 'object' || !('code' in err)) throw err; }
}
