import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { agyTempDir, readJson, writeJsonAtomic } from './state.js';

const compactionResetFields = () => ({
    seenSpans: {}, turn0SeenKeys: [], seenMtimes: {}, seenVersions: {}, fileSliceCounts: {}, lastFileReadEnd: {},
    lastReadRelFile: null, injectedPointers: [], orientedDirs: [],
    turn0Matched: false, turn0Delivered: null, turn0EmitStep: -1,
    midLoopHintEmitted: false, midLoopEmittedFiles: [], pendingMidLoopFile: null,
    exploratoryMapEmitted: false,
    pendingAdvisory: null, emittedBlastFiles: [], emittedBlastFilesByRepo: {},
    emittedImpactKeys: [], emittedSwarmCollisions: [],
    lastBlockedReadKey: null, blockedReadKeys: [], lastWarnedReadKey: null, warnedReadKeys: [],
    lastBlockedSearchKey: null, blockedSearchKeys: [], seenSearchKeys: [],
    isEditPrompt: false, localDocumentTask: false, editTargetFiles: [], planTargetFiles: [],
    pendingPlanHandoff: null, pendingPlanSpans: [], pendingPlanText: null, pendingPlanHash: null,
    pendingPlanWorkspaceDirs: [], pendingPlanAwaitApproval: false, lastPlanText: null, lastEmittedPlanHash: null,
    preEditInvocations: 0, editedInPrompt: false,
    editedFilesInPrompt: [], deliveredCoupledRevs: {},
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
    if (agyState.workingSet || agyState.pendingContractChecks?.length || agyState.pendingDriftChecks?.length) agyState.postCompactWorkingSetReady = true;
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

export const agySessionPath = (sessionId, opts = {}) => {
    const clean = String(sessionId || 'default')
        .replace(/[^A-Za-z0-9_.-]/g, '_')
        .replace(/\.{2,}/g, '_')
        .replace(/^\.+/, '_')
        .slice(0, 128) || 'default';
    return join(agyTempDir(opts), `plexer-agy-${clean}.json`);
};

export function promptDigest(key) {
    return !key || /^sha256:[a-f0-9]{64}$/.test(key) ? key : `sha256:${createHash('sha256').update(key).digest('hex')}`;
}

// Source snapshots, rendered handoffs and raw prompts stay in the process that used them.
const sessionFields = new Set([
    ...Object.keys(emptyAgySession()),
    'workspaceIndexedDirs', 'orientedRepos', 'pendingLspFiles', 'lastLspDiags', 'isSwarmWorker', 'nudges',
    'editedFilesInSession', 'largeReadNudgedFiles',
    'cliUnavailableReported', '_capsuleEmittedForTurn', '_justCompacted',
    'readTurn', 'pendingContractChecks', 'pendingDriftChecks', 'unfinishedEdits', 'closedContractTask', 'closedContractTasks', 'envLinesBefore',
]);
for (const field of [
    'lastUserPrompt', 'lastQuery', 'perAgentQuery', 'lastRetrievalText', 'lastPlanText',
    'pendingPlanHandoff', 'pendingPlanSpans', 'pendingPlanText',
]) sessionFields.delete(field);

function advisoryMetadata(text) {
    // Caller excerpts and diagnostics can quote arbitrary lines from the source.
    return text
        .replace(/^( *• .*? ← .*?) — .*$/gm, '$1')
        .replace(/^\[plexer lsp\] ([^\n]*?(?::\d+| \([\dEW/]+\):)) .*?(?:\n  [^\n]*)?$/gm, '[plexer lsp] $1 Check diagnostics.')
        .replace(/(syntax guard: .*? parse error\(s\)).*$/gm, '$1')
        .replace(/(ast guard \(.*?\): [\w-]+@L\d+).*$/gm, '$1');
}

function sessionMetadata(state) {
    const out = {};
    for (const field of sessionFields) if (Object.hasOwn(state, field)) out[field] = state[field];
    for (const key of ['lastProcessedPrompt', 'lastGitDiffKey', 'lastBlockedSearchKey']) {
        if (typeof out[key] === 'string') out[key] = promptDigest(out[key]);
    }
    for (const key of ['seenSearchKeys', 'blockedSearchKeys']) {
        if (Array.isArray(out[key])) out[key] = out[key].filter((v) => typeof v === 'string').map(promptDigest);
    }
    if (typeof out.pendingAdvisory === 'string') out.pendingAdvisory = advisoryMetadata(out.pendingAdvisory);
    return out;
}

export function readAgySession(sessionId) {
    const raw = readJson(agySessionPath(sessionId, { create: false }));
    const state = emptyAgySession();
    if (!raw || typeof raw !== 'object') return state;
    Object.assign(state, sessionMetadata(raw));
    if (Array.isArray(raw.pendingPlanRefs)) {
        state.pendingPlanRefs = raw.pendingPlanRefs.filter((ref) => typeof ref === 'string');
        state.pendingPlanText = state.pendingPlanRefs.map((ref) => '`' + ref + '`').join(' ');
    }
    return state;
}

export function writeAgySession(sessionId, state) {
    const out = sessionMetadata(state);
    if ((state.pendingPlanText || state.pendingPlanHandoff) && Array.isArray(state.pendingPlanRefs)) {
        out.pendingPlanRefs = state.pendingPlanRefs;
    }
    try { writeJsonAtomic(agySessionPath(sessionId), out); }
    catch (err) {
        if (!err || typeof err !== 'object' || !('code' in err)) throw err;
        if (err.code === 'ENOSPC' || err.code === 'EROFS' || process.env.PLEXER_DEBUG) {
            console.warn(`[plexer] failed to persist session state (${err.code}): ${err.message}`);
        }
    }
}
