/**
 * Lean Turn-0 Orient & PreInvocation Engine (`src/hooks/engine/turn0.js`).
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { delimiter, dirname, isAbsolute, relative, resolve } from 'node:path';
import { loadGraphCached } from '../../context/graph-store.js';
import { getOrBuildRepoDossier } from '../../context/dossier.js';
import { wiringPath } from '../../context/node-file.js';
import { driftCount, isClean, probeDrift } from '../../graph/fingerprint.js';
import { ensureFreshGraph } from '../../graph/refresh.js';
import { hasPlexerIndex, isAutoBuildableRepo, nearestPlexerRoot } from '../../graph/root.js';
import { readWorkspaceMeta } from '../../context/workspace-path.js';
import { sqliteHasGraph } from '../../storage/sqlite-store.js';
import { buildUniqueRepoLabels, pickRepoForTargetPath, queryMultiWorkspaceContext } from '../agy/multi-workspace.js';
import { buildPlanExecutionHandoff } from '../agy/plan-handoff.js';
import { seedForkedSwarmSession } from '../agy/swarm-sync.js';
import { filterDirsForExternalSubagentPrompt, isReadOnlySubagentInput, stripCliNudges, stripSubagentBoilerplate } from '../agy/subagent.js';
import { formatWorkingSetAnchor } from '../agy/working-set.js';
import { loadMiddlewareConfig } from '../../config/middleware.js';
import { isFileLikeNode } from '../../util/fs.js';
import { contextDirFor, fileUriToPath } from '../../util/paths.js';
import {
    applySeenSpansFilter, escapeRegExp, invalidateSpanIfModified, isOutsideRelativePath, mergeSpan,
    normalizeRelFile, recordEmittedRetrievalTextSpans, stampSeenMtime,
} from '../../util/spans.js';
import { truncateUtf8Bytes } from '../../util/truncate.js';
import { queryPromptContext } from '../claude-hooks.js';
import { getTerseDirective, shouldEmitTerseDirective } from '../prompt/terse.js';
import {
    isExtraHighEffortInput, isFastGeminiModelProfile, isGeminiModelProfile,
    isHighOrExtraHighEffortInput, isNarrowPrompt, isNeonHighModelProfile, isOrchestratorInput,
} from '../prompt/budget.js';
import {
    PLAN_SLASH_RE, READ_ONLY_SLASH_RE, hasNegativeRepoAccessConstraint,
    isBroadMultiFileAuditPrompt, isConversationalOrMetaSlashPrompt, isGreenfieldNewFilePrompt,
    isLikelyEditSessionPrompt, isSyntheticOrMetaPrompt, isTrivialDocOrLocalEditPrompt,
    stripLeadingSlashCommands,
} from '../prompt/intent.js';
import { capturePreCompactionTargets, extractMetadataContext, extractPathsFromText, stripUserRequestTags } from '../agy-transcript.js';
import {
    HOST_KINDS, activeWorkspaceDirs, buildMidLoopHint, emitHookPayload, fitAgyEphemeral,
    formatAgyUserMarkdown, isEarlyIsolatedBenchCall, isInteractiveAgyAppInput, isIsolatedBenchDir,
    labelPrefixForRepo, loadAgyContext, normalizePromptKey, pruneStaleAgySessions,
    readAgyPlanExecuteFlag, readEngineSession, resolveHostProjectDir, resolveHostSessionId, saveAgyContext,
} from '../agy-context.js';
import { MAX_MID_LOOP_HINTS_PER_SESSION, detectCompactionReset, isMidLoopExhausted, resetSessionForCompaction, writeAgyLastRepo } from '../session.js';
import { incomingEdges, relevantRetrieval } from '../format.js';
import { drainPendingLspDiagnostics, readOrientation, triggerBackgroundSync } from './post-tool.js';

const INLINE_REFRESH_BUDGET_MS = 250;
const NAMED_DRIFT_REFRESH_BUDGET_MS = 2500;
const INLINE_REFRESH_MAX_DRIFT_FILES = 3;
const NAMED_DRIFT_MAX_FILES = 50;
const SLASH_CODE_WORKFLOW_RE = /^\/(?:plan|goal|boost|simplify)\b/i;
const GRILL_ME_WORKFLOW_RE = /^\/grill-me\b/i;
const EXPLORATORY_REPO_INTENT_RE = /\b(?:architecture|subsystem|pipeline|workflow|refactor|implement|redesign|design|feature|debug|diagnose|investigate|optimize|plugin|skill|hook|parser|graph|endpoints?|handlers?|components?)\b/i;
const REPO_REF_RE = /\b(?:this\s+(?:repo(?:sitory)?|codebase|project|service|package|app|workspace|crate|module)|the\s+(?:repo(?:sitory)?|codebase|project)|codebase|repo\s+(?:layout|structure|architecture|map)|in\s+(?:src|lib|pkg|app)\b)\b/i;
const NON_REPO_PROSE_RE = /^(?:draft|write\s+(?:a|an)\s+(?:blog|post|email|memo|essay|article|tweet)|compare\b|summarize\s+(?:this\s+)?(?:article|paper)|translate\b|brainstorm\s+(?:names|titles|ideas\s+for\s+a\s+blog))/i;
const PURE_INTERROGATIVE_RE = /^(?:why|how|what|where|when|which|who|is|are|does|do|can|could|would|should)\b/i;
const PLAN_APPROVAL_RE = /^(?:please\s+)?(?:proceed|go\s+ahead|approve[d]?|lgtm|yes|yep|sure|ok(?:ay)?|looks\s+good|ship\s+it|execute(?:\s+(?:it|the\s+plan))?|apply(?:\s+(?:it|the\s+plan))?|implement(?:\s+(?:it|the\s+plan))?)[.!?\s]*$/i;
const ENV_DISABLE_FLAG_PAIRS = [
    ['noExecCompress', 'execCompress'], ['noSyntaxGuard', 'syntaxGuard'], ['noDossier', 'dossier'],
    ['noTurn2Starvation', 'turn2Starvation'], ['noAntiDoublePay', 'antiDoublePayTurn0'], ['noExecCache', 'execCache'],
];

const ephemeralFitBudget = (cfg, neonHighProfile = false) => (cfg?.qualityProfile === 'high' || neonHighProfile ? 16000 : 12000);

function promptMentionsDriftedFile(prompt, drift) {
    if (typeof prompt !== 'string' || !prompt.trim() || !drift) return false;
    for (const raw of [...(drift.changed ?? []), ...(drift.added ?? [])]) {
        const rel = String(raw ?? '').replace(/\\/g, '/').replace(/^\.\//, '');
        if (!rel) continue;
        if (prompt.includes(rel)) return true;
        const base = rel.slice(rel.lastIndexOf('/') + 1);
        if (base.includes('.') && new RegExp(`(?:^|[\\s\`'"(\\[/])${escapeRegExp(base)}(?:$|[\\s\`'")\\]:,;.?!])`).test(prompt)) return true;
    }
    return false;
}

function recordTurn0Spans(agyState, text, dirs) {
    agyState.seenSpans = agyState.seenSpans && typeof agyState.seenSpans === 'object' ? agyState.seenSpans : {};
    const touchedKeys = recordEmittedRetrievalTextSpans(agyState.seenSpans, text, '');
    for (const k of touchedKeys) stampSeenMtime(agyState, k, dirs);
    agyState.turn0SeenKeys = [...touchedKeys];
}

function resolveHookMiddlewareCfg(repoRoot, opts) {
    const ef = opts?.envFlags;
    const loadOpts = {
        ...(opts?.globalConfigPath ? { globalPath: opts.globalConfigPath } : {}),
        ...(ef?.middlewareEnv ? { env: { ...process.env, ...ef.middlewareEnv } } : {}),
    };
    const cfg = loadMiddlewareConfig(repoRoot || null, Object.keys(loadOpts).length ? loadOpts : undefined);
    if (!ef || typeof ef !== 'object') return cfg;
    for (const [envKey, cfgKey] of ENV_DISABLE_FLAG_PAIRS) if (ef[envKey] === true) cfg[cfgKey] = false;
    if (typeof ef.terse === 'boolean') cfg.terse = ef.terse;
    if (typeof ef.midLoop === 'boolean') cfg.midLoop = ef.midLoop;
    if (typeof ef.exploreGuard === 'boolean') cfg.exploreGuard = ef.exploreGuard;
    const clampInt = (raw, lo, hi) => (raw !== undefined && raw !== null && raw !== '' && Number.isFinite(Number(raw)) ? Math.max(lo, Math.min(hi, Math.floor(Number(raw)))) : null);
    const execMax = clampInt(ef.execMaxBytes, 1500, 32000);
    if (execMax !== null) cfg.execMaxBytes = execMax;
    if (typeof ef.qualityProfile === 'string') {
        const qp = ef.qualityProfile.trim().toLowerCase();
        if (qp === 'default' || qp === 'high') cfg.qualityProfile = qp;
    }
    const editStage1 = clampInt(ef.exploreEditStage1At, 2, 12);
    if (editStage1 !== null) cfg.exploreEditStage1At = editStage1;
    const hubMinCallers = clampInt(ef.postEditHubMinCallers, 1, 20);
    if (hubMinCallers !== null) cfg.postEditHubMinCallers = hubMinCallers;
    return cfg;
}

export async function refreshWorkspaceDirs(workspaceDirs, opts = {}) {
    const budgetMs = opts.inlineRefreshBudgetMs ?? INLINE_REFRESH_BUDGET_MS;
    const scheduleBg = (wsDir) => (typeof opts.scheduleRefresh === 'function' ? opts.scheduleRefresh(wsDir) : triggerBackgroundSync(wsDir));
    for (const wsDir of workspaceDirs) {
        if (isIsolatedBenchDir(wsDir, opts.envFlags)) continue;
        const outDir = contextDirFor(wsDir);
        if (!existsSync(outDir) && !hasPlexerIndex(wsDir) && !isAutoBuildableRepo(wsDir)) continue;
        const executeLocked = () => (typeof opts.withRepoLock === 'function' ? opts.withRepoLock(wsDir, () => ensureFreshGraph(wsDir)) : ensureFreshGraph(wsDir));
        try {
            if (!sqliteHasGraph(outDir) && !existsSync(wiringPath(outDir))) {
                const fresh = await executeLocked();
                if (fresh?.refreshed && typeof opts.onGraphRefreshed === 'function') opts.onGraphRefreshed(wsDir);
                continue;
            }
            const drift = typeof opts.probeDrift === 'function' ? opts.probeDrift(wsDir, outDir) : probeDrift(wsDir, outDir);
            const namedDrifted = promptMentionsDriftedFile(opts.prompt, drift);
            if (!namedDrifted && typeof opts.hasInFlightRefresh === 'function' && opts.hasInFlightRefresh(wsDir)) continue;
            if (drift === null || driftCount(drift) > (namedDrifted ? NAMED_DRIFT_MAX_FILES : INLINE_REFRESH_MAX_DRIFT_FILES)) {
                scheduleBg(wsDir);
                continue;
            }
            if (isClean(drift)) continue;
            const waitMs = namedDrifted ? (opts.namedDriftBudgetMs ?? Math.max(budgetMs, NAMED_DRIFT_REFRESH_BUDGET_MS)) : budgetMs;
            let timer = null;
            const refreshPromise = Promise.resolve().then(executeLocked);
            refreshPromise.then((fresh) => { if (fresh?.refreshed && typeof opts.onGraphRefreshed === 'function') opts.onGraphRefreshed(wsDir); })
                .catch((err) => { if (process.env.PLEXER_DEBUG) console.error(`[plexer] inline refresh failed (${err?.message ?? err})`); });
            const winner = await Promise.race([
                refreshPromise,
                new Promise((res) => { timer = setTimeout(() => res({ timedOut: true }), waitMs); timer.unref?.(); }),
            ]);
            if (timer) clearTimeout(timer);
            if (winner?.timedOut && typeof opts.scheduleRefresh !== 'function') triggerBackgroundSync(wsDir);
        } catch (err) {
            if (process.env.PLEXER_DEBUG) console.error(`[plexer] drift refresh failed (${err?.message ?? err})`);
        }
    }
}

function canEmitPendingPlanHandoff(agyState, rawPrompt, isNewPrompt) {
    const trimmed = String(rawPrompt ?? '').trim();
    const suppressed = Boolean(trimmed && (isConversationalOrMetaSlashPrompt(trimmed) || PLAN_SLASH_RE.test(trimmed)));
    return Boolean(!suppressed && (agyState.pendingPlanHandoff || agyState.pendingPlanText)
        && (!agyState.pendingPlanAwaitApproval || isNewPrompt || agyState.orchestratorPhase === 'execute'));
}

function hasPendingWorkForTurn(agyState, hasPendingPlanHandoff, opts) {
    return Boolean(
        agyState.pendingAdvisory || agyState.pendingBlastRadius || hasPendingPlanHandoff
        || (opts?.lspPool && agyState.pendingLspFiles?.length > 0)
        || agyState.postCompactWorkingSetReady || agyState.postCompactAnchorFiles?.length > 0
        || (!isMidLoopExhausted(agyState) && agyState.pendingMidLoopFile),
    );
}

function collectPendingMessages(agyState, badgeInfo = null, { isNewPrompt = false, rawPrompt = '', input = null, workspaceDirs = [], opts = {} } = {}) {
    const messages = [...drainPendingLspDiagnostics(agyState, opts)];
    if (agyState.pendingAdvisory) { messages.unshift(agyState.pendingAdvisory); agyState.pendingAdvisory = null; }
    if (agyState.pendingBlastRadius) {
        const m = /blast radius for ([^,]+),/.exec(agyState.pendingBlastRadius.split('\n')[0] || '');
        if (badgeInfo) badgeInfo.blastFile = m ? m[1].trim() : (agyState.lastTouchedPath || null);
        messages.push(agyState.pendingBlastRadius);
        agyState.pendingBlastRadius = null;
        agyState.lastRetrievalText = null;
    }
    if (canEmitPendingPlanHandoff(agyState, rawPrompt, isNewPrompt)) {
        if (!agyState.pendingPlanHandoff && agyState.pendingPlanText) {
            const dirs = agyState.pendingPlanWorkspaceDirs?.length ? agyState.pendingPlanWorkspaceDirs : workspaceDirs;
            const highProfile = isHighOrExtraHighEffortInput(input) || isHighOrExtraHighEffortInput({ modelName: agyState?.plannerModel })
                || (isOrchestratorInput(input, agyState) && !/(?:^|[-_\s(])(?:low|medium)(?:$|[)\s_-])/i.test(String(input?.modelName ?? agyState?.plannerModel ?? '')));
            const handoff = buildPlanExecutionHandoff(dirs, agyState.pendingPlanText, agyState, {
                getGraph: opts?.getGraph, geminiProfile: isGeminiModelProfile(input, 'agy'),
                xhighProfile: isExtraHighEffortInput(input), highProfile, includeExecuteDirective: true,
            });
            if (handoff?.text) {
                agyState.pendingPlanHandoff = handoff.text;
                agyState.pendingPlanSpans = handoff.spans ?? [];
                if (handoff.targetFiles?.length) agyState.planTargetFiles = [...new Set([...(agyState.planTargetFiles ?? []), ...handoff.targetFiles])];
            }
        }
        if (agyState.pendingPlanHandoff) {
            messages.push(agyState.pendingPlanHandoff);
            if (Array.isArray(agyState.pendingPlanSpans)) {
                agyState.seenSpans = agyState.seenSpans && typeof agyState.seenSpans === 'object' ? agyState.seenSpans : {};
                const spanDirs = agyState.pendingPlanWorkspaceDirs?.length ? agyState.pendingPlanWorkspaceDirs : workspaceDirs;
                for (const sp of agyState.pendingPlanSpans) {
                    if (sp?.key) { mergeSpan(agyState.seenSpans, sp.key, sp.start, sp.end); stampSeenMtime(agyState, sp.key, spanDirs); }
                }
            }
            if (agyState.pendingPlanHash) agyState.lastEmittedPlanHash = agyState.pendingPlanHash;
        }
        Object.assign(agyState, {
            pendingPlanHandoff: null, pendingPlanText: null, pendingPlanHash: null,
            pendingPlanWorkspaceDirs: [], pendingPlanSpans: [], pendingPlanAwaitApproval: false,
        });
    }
    return messages;
}

export function resetCompactSessionState(_dir, _sid, agyState) {
    resetSessionForCompaction(agyState, { captureAnchors: capturePreCompactionTargets });
    if (agyState && typeof agyState === 'object') {
        agyState.readSnapshots = {};
        agyState.readTurn = 0;
    }
}

function isReadOnlyTurnInput(input, rawPrompt = '') {
    return Boolean(rawPrompt && READ_ONLY_SLASH_RE.test(String(rawPrompt).trim())) || isReadOnlySubagentInput(input, rawPrompt);
}

function collectMissingOrientations(indexedDirs, agyState, badgeInfo = null, { isReadOnly = false, skipEmit = false, markOrientedOnSkip = true } = {}) {
    const out = [];
    agyState.orientedDirs = Array.isArray(agyState.orientedDirs) ? agyState.orientedDirs : [];
    for (const wsDir of indexedDirs) {
        const key = resolve(wsDir);
        if (agyState.orientedDirs.includes(key) || agyState.orientedRepos?.[key] || readWorkspaceMeta(wsDir, contextDirFor(wsDir))) continue;
        if (skipEmit) { if (markOrientedOnSkip) agyState.orientedDirs.push(key); continue; }
        const orient = readOrientation(wsDir, 0);
        if (!orient) continue;
        if (out.length === 0) out.push(isReadOnly ? '[plexer] This repo is indexed by plexer.' : orient);
        agyState.orientedDirs.push(key);
        if (badgeInfo) badgeInfo.oriented = true;
    }
    return out;
}

function setTransientWeakScore(agyState, score) {
    if (agyState && typeof agyState === 'object') {
        Object.defineProperty(agyState, '_lastTurn0WeakScore', { value: Number(score) || 0, enumerable: false, configurable: true, writable: true });
    }
}

export function runSharedTurn0Query({ indexedDirs, rawPrompt, input, agyState, badgeInfo = null, hostKind = 'agy', deferSeenRecord = false, opts = {} }) {
    if (!indexedDirs.length || !rawPrompt || isSyntheticOrMetaPrompt(rawPrompt) || isConversationalOrMetaSlashPrompt(rawPrompt) || isGreenfieldNewFilePrompt(rawPrompt)) return null;
    Object.assign(agyState, {
        turn0SeenKeys: [], isEditPrompt: false, editTargetFiles: [], preEditInvocations: 0,
        editedInPrompt: false, exploreGuardEmitted: false, exploreGuardStage: 0, preEditToolTurns: 0, lastPreEditToolAtMs: 0,
    });
    setTransientWeakScore(agyState, 0);
    const trimmed = rawPrompt.trim();
    const isPlanSlash = PLAN_SLASH_RE.test(trimmed);
    const isReadOnlySub = Boolean(agyState.isReadOnlySubagent || isReadOnlySubagentInput(input, rawPrompt));
    if (isReadOnlySub) agyState.isReadOnlySubagent = true;
    let targetDirs = indexedDirs;
    if (isReadOnlySub) {
        const ext = filterDirsForExternalSubagentPrompt(rawPrompt, indexedDirs);
        if (ext.hasExternalPaths) {
            if (!ext.matchingDirs.length) return null;
            targetDirs = ext.matchingDirs;
        }
    }
    const cfg = resolveHookMiddlewareCfg(targetDirs[0], opts);
    const isPlanMode = Boolean(!isReadOnlySub && (isPlanSlash || input?.mode === 'plan' || input?.planMode === true || (isOrchestratorInput(input, agyState) && agyState.orchestratorPhase !== 'execute')));
    if (isPlanMode && !agyState.orchestratorPhase) agyState.orchestratorPhase = 'plan';
    const isPureReadOnly = Boolean((READ_ONLY_SLASH_RE.test(trimmed) && !isPlanSlash) || isReadOnlySub);
    const geminiProfile = isGeminiModelProfile(input, hostKind);
    const xhighProfile = isExtraHighEffortInput(input);
    const fastProfile = geminiProfile && isFastGeminiModelProfile(input);
    const neonHighProfile = geminiProfile && !fastProfile && isNeonHighModelProfile(input, agyState);
    const likelyEditSession = !isPureReadOnly && !isPlanMode && isLikelyEditSessionPrompt(trimmed, { forceReadOnly: isPureReadOnly, planMode: isPlanMode });
    const distilled = stripSubagentBoilerplate(rawPrompt);
    const narrowPrompt = !isPlanMode && isNarrowPrompt(distilled);
    const queryOpts = {
        forceReadOnly: isPureReadOnly, geminiProfile, xhighProfile, fastProfile, neonHighProfile, narrowPrompt,
        planMode: isPlanMode, antiDoublePay: cfg.antiDoublePayTurn0, qualityProfile: cfg.qualityProfile,
    };
    const askRaw = targetDirs.length > 1
        ? queryMultiWorkspaceContext(targetDirs, distilled, queryOpts)
        : queryPromptContext(targetDirs[0], distilled, queryOpts);
    if (!askRaw) { agyState.isEditPrompt = likelyEditSession; return null; }
    if (agyState.seenSpans && agyState.seenMtimes) {
        for (const k of Object.keys(agyState.seenSpans)) invalidateSpanIfModified(agyState, k, indexedDirs);
    }
    const ask = applySeenSpansFilter(askRaw, agyState.seenSpans)?.ask ?? askRaw;
    const isEditTurn = Boolean(ask.isEditPrompt || ask.editEnvelope);
    const promptTurnCount = (agyState.promptTurnCount ?? 0) + 1;
    agyState.promptTurnCount = promptTurnCount;
    if (cfg.turn2Starvation && promptTurnCount >= 2 && ask.hits?.length > 0 && ask.hits.every((h) => h.alreadySeen)) {
        agyState.isEditPrompt = Boolean(!isPureReadOnly && (isEditTurn || likelyEditSession));
        return null;
    }

    const targetPool = ask.hits?.length ? ask.hits : (ask.candidateMap ?? []);
    const targetFiles = [...new Set(targetPool.map((h) => String(h.pointer ?? '').split(':')[0]).filter(Boolean))].slice(0, 3);
    const maxInlineTotalBytes = cfg?.qualityProfile === 'high' ? 2800 : 2400;
    const useLeanTurn0 = opts.leanTurn0 !== undefined ? opts.leanTurn0 !== false : !neonHighProfile;
    let txt = relevantRetrieval(ask, agyState, (fastProfile || narrowPrompt) ? 3 : 4, {
        leanTurn0: useLeanTurn0, maxInlineTotalBytes,
        suppressNudge: isPureReadOnly || !geminiProfile, planMode: isPlanMode,
        geminiProfile, xhighProfile, fastProfile, neonHighProfile, narrowPrompt, prompt: distilled,
    });
    if (isReadOnlySub && txt) txt = stripCliNudges(txt);
    agyState.isEditPrompt = Boolean(!isPureReadOnly && (isEditTurn || likelyEditSession));
    agyState.editTargetFiles = targetFiles;
    if (!txt || txt.startsWith('[plexer] no strong match for this prompt')) {
        if (typeof ask.coverageStrong === 'number') {
            setTransientWeakScore(agyState, ask.coverageStrong);
            if (badgeInfo) badgeInfo.weakScore = ask.coverageStrong;
        }
        return txt || null;
    }
    const fitted = fitAgyEphemeral(txt, ephemeralFitBudget(cfg, neonHighProfile));
    if (!deferSeenRecord) recordTurn0Spans(agyState, fitted, indexedDirs);
    agyState.turn0Matched = true;
    agyState.lastRetrievalText = fitted;
    if (badgeInfo) {
        const hits = ask.hits ?? [];
        badgeInfo.retrievalCount = hits.length;
        badgeInfo.files = [...new Set(hits.map((h) => String(h.pointer ?? '').split(':')[0]).filter(Boolean))];
        badgeInfo.coEditCount = ask.coEditPointers?.length ?? 0;
    }
    return fitted;
}

function applyAgyMidLoop(agyState, indexedDirs, messages, badgeInfo, opts) {
    const cfg = resolveHookMiddlewareCfg(indexedDirs?.[0] || null, opts);
    if (!cfg.midLoop || isMidLoopExhausted(agyState) || !agyState.pendingMidLoopFile) {
        if (!cfg.midLoop && agyState) agyState.pendingMidLoopFile = null;
        return;
    }
    const emitted = Array.isArray(agyState.midLoopEmittedFiles) ? agyState.midLoopEmittedFiles : [];
    const midLoopRepo = pickRepoForTargetPath(agyState.lastTouchedPath, indexedDirs, indexedDirs[0]);
    const targetFile = agyState.pendingMidLoopFile;
    agyState.pendingMidLoopFile = null;
    if (emitted.includes(targetFile)) return;
    const hint = buildMidLoopHint(midLoopRepo, contextDirFor(midLoopRepo), targetFile, { ...opts, seenSpans: agyState.seenSpans, spanKey: `${labelPrefixForRepo(indexedDirs, midLoopRepo)}${targetFile}` });
    if (!hint) return;
    agyState.midLoopEmittedFiles = [...emitted, targetFile];
    if (agyState.midLoopEmittedFiles.length >= MAX_MID_LOOP_HINTS_PER_SESSION) agyState.midLoopHintEmitted = true;
    messages.push(truncateUtf8Bytes(hint, 350, '...'));
    if (badgeInfo) badgeInfo.midLoopFile = targetFile;
}

function maybeBuildExploratoryRepoMap(rawPrompt, indexedDirs, agyState, input, cfg) {
    if (!rawPrompt || !indexedDirs?.length || agyState?.exploratoryMapEmitted || agyState?.turn0Matched || cfg?.dossier === false) return null;
    if ((agyState?.promptTurnCount ?? 0) >= 2 && Object.keys(agyState?.seenSpans ?? {}).length > 0) return null;
    const trimmed = String(rawPrompt).trim();
    const root = indexedDirs[0];
    if (!trimmed || agyState.orientedDirs?.includes(resolve(root)) || isSyntheticOrMetaPrompt(trimmed) || isGreenfieldNewFilePrompt(trimmed) || hasNegativeRepoAccessConstraint(trimmed) || isBroadMultiFileAuditPrompt(trimmed)) return null;
    if (agyState?.isReadOnlySubagent || isReadOnlySubagentInput(input, trimmed)) {
        const ext = filterDirsForExternalSubagentPrompt(trimmed, indexedDirs);
        if (ext.hasExternalPaths && !ext.matchingDirs.length) return null;
    }
    const isSlash = SLASH_CODE_WORKFLOW_RE.test(trimmed);
    const isGrill = GRILL_ME_WORKFLOW_RE.test(trimmed);
    if (!isGrill && isConversationalOrMetaSlashPrompt(trimmed)) return null;
    const isEdit = isLikelyEditSessionPrompt(trimmed, { planMode: PLAN_SLASH_RE.test(trimmed) });
    if (isTrivialDocOrLocalEditPrompt(trimmed, isEdit)) return null;
    const stripped = stripLeadingSlashCommands(trimmed);
    if (stripped.endsWith('?') && PURE_INTERROGATIVE_RE.test(stripped)) return null;
    const eligible = isSlash
        || (isGrill && EXPLORATORY_REPO_INTENT_RE.test(stripped) && (REPO_REF_RE.test(stripped) || /\bhere\b/i.test(stripped)))
        || (!isGrill && !NON_REPO_PROSE_RE.test(stripped) && stripped.length >= 25 && EXPLORATORY_REPO_INTENT_RE.test(stripped) && (REPO_REF_RE.test(stripped) || isEdit));
    if (!eligible) return null;
    try {
        const dossier = getOrBuildRepoDossier(root);
        if (!(dossier?.files > 0) || (!(isSlash || isGrill) && dossier.files < 15)) return null;
        const dirs = (dossier.topDirs ?? []).slice(0, 3).join(', ');
        const hubs = (dossier.entrypoints ?? []).slice(0, 3).join(', ');
        const cmds = Object.entries(dossier.commands ?? {}).slice(0, 2).map(([k, v]) => `${k}=\`${v}\``).join(' · ');
        const parts = [dirs && `dirs ${dirs}`, hubs && `hubs ${hubs}`, cmds && `cmds ${cmds}`].filter(Boolean);
        if (!parts.length) return null;
        const suffix = isReadOnlySubagentInput(input, trimmed) ? '' : ' — start with `plexer batch "map ;; grep ..."` or `plexer ask`.';
        agyState.exploratoryMapEmitted = true;
        return truncateUtf8Bytes(`[plexer] repo map (${dossier.files} files): ${parts.join(' · ')}${suffix}`, 350);
    } catch (err) {
        if (!(err instanceof Error)) throw err;
        if (process.env.PLEXER_DEBUG) console.error(`[plexer] dossier map failed (${err.message})`);
        return null;
    }
}

function consumePostCompactAnchor(agyState, indexedDirs, badgeInfo, input, opts) {
    const rawAnchors = Array.isArray(agyState?.postCompactAnchorFiles) ? agyState.postCompactAnchorFiles.splice(0, 3) : [];
    if (agyState) agyState.postCompactAnchorFiles = [];
    const wsAnchor = agyState?.postCompactWorkingSetReady ? formatWorkingSetAnchor(agyState) : null;
    if (agyState) agyState.postCompactWorkingSetReady = false;
    if ((!rawAnchors.length && !wsAnchor) || !indexedDirs.length || agyState?.isReadOnlySubagent || isReadOnlySubagentInput(input, agyState?.lastUserPrompt || '')) return null;
    if (typeof agyState?.lastUserStep === 'number' && agyState.lastCompactAnchorUserStep === agyState.lastUserStep) return null;

    const seenTurn0 = new Set((badgeInfo?.files ?? []).map((f) => normalizeRelFile(f)));
    const multiRoot = indexedDirs.length >= 2;
    const labels = buildUniqueRepoLabels(indexedDirs);
    const lines = [];
    const seenKeys = new Set();
    for (const rawPath of rawAnchors) {
        if (lines.length >= 3) break;
        for (let i = 0; i < indexedDirs.length; i++) {
            const wsDir = indexedDirs[i];
            const prefix = multiRoot ? `${labels[i]}/` : '';
            let candRel = normalizeRelFile(rawPath);
            if (isAbsolute(rawPath)) {
                const rel = relative(resolve(wsDir), resolve(rawPath)).replace(/\\/g, '/');
                candRel = isOutsideRelativePath(rel) ? '' : normalizeRelFile(rel);
            } else if (multiRoot && candRel.startsWith(prefix)) candRel = candRel.slice(prefix.length);
            if (!candRel) continue;
            let graph = null;
            try { graph = typeof opts?.getGraph === 'function' ? opts.getGraph(wsDir) : loadGraphCached(contextDirFor(wsDir)); } catch { /* ignore */ }
            const fileNode = graph?.nodes?.find((n) => isFileLikeNode(n) && (n.path === candRel || n.path?.endsWith(`/${candRel}`)));
            if (!fileNode?.path) continue;
            const relNorm = normalizeRelFile(fileNode.path);
            const prefixedKey = normalizeRelFile(`${prefix}${relNorm}`);
            if (seenTurn0.has(relNorm) || seenTurn0.has(prefixedKey) || seenKeys.has(prefixedKey)) break;
            seenKeys.add(prefixedKey);
            const byId = graph._byId ?? new Map(graph.nodes.map((n) => [n.id, n]));
            const syms = (graph._nodesByPath?.get(fileNode.path) ?? graph.nodes.filter((n) => n.path === fileNode.path))
                .filter((n) => !isFileLikeNode(n) && n.name).slice(0, 4).map((n) => `${n.name}(${n.span || 'L1'})`);
            const callers = [...new Set((incomingEdges(graph, resolve(wsDir, fileNode.path), wsDir) ?? []).map((e) => byId.get(e.source)?.name || byId.get(e.source)?.path || '').filter(Boolean))].slice(0, 3);
            const lc = fileNode.lines ?? fileNode.lineCount;
            lines.push(` • ${prefixedKey}${lc ? ` (${lc}L)` : ''}${syms.length ? `: ${syms.join(', ')}` : ''}${callers.length ? ` | callers: ${callers.join(', ')}` : ''}`);
            break;
        }
    }
    if (!lines.length && !wsAnchor) return null;
    const kept = wsAnchor ? [wsAnchor] : [];
    if (lines.length) {
        kept.push('[plexer] post-compaction working-set anchor (prior active files; read specific Lx-Ly spans if needed):');
        for (const ln of lines) {
            if (Buffer.byteLength(`${kept.join('\n')}\n${ln}`, 'utf8') > 1800) break;
            kept.push(ln);
        }
    }
    if (!kept.length) return null;
    if (agyState && typeof agyState.lastUserStep === 'number') agyState.lastCompactAnchorUserStep = agyState.lastUserStep;
    return kept.join('\n');
}

function shouldEmitAgyUserMarkdown(opts, input = null) {
    const useEnvMd = !opts.envFlags || typeof opts.envFlags !== 'object';
    const disabledMd = opts.enableUserMarkdown === false || opts.envFlags?.enableUserMarkdown === false || (useEnvMd && process.env.PLEXER_AGY_USER_MARKDOWN === '0');
    const explicitMd = opts.enableUserMarkdown === true || opts.envFlags?.enableUserMarkdown === true || (useEnvMd && process.env.PLEXER_AGY_USER_MARKDOWN === '1');
    return Boolean(!disabledMd && explicitMd && (isInteractiveAgyAppInput(input) || explicitMd));
}

function syncAgyOrchestratorInvocationState(agyState, input, rawPrompt, isNewPrompt, curModel) {
    if (agyState.isSwarmWorker || isReadOnlySubagentInput(input, rawPrompt)) {
        Object.assign(agyState, { orchestratorPhase: null, isOrchestratorModel: false, planTargetFiles: [] });
        return;
    }
    if (isNewPrompt || Number(input?.invocationNum ?? 0) <= 1 || !agyState.planExecuteChecked) {
        const planExecFlag = readAgyPlanExecuteFlag(input);
        if (planExecFlag === true) {
            Object.assign(agyState, { isOrchestratorModel: true, orchestratorExplicitlyDisabled: false, planExecuteChecked: true });
            if (!agyState.orchestratorPhase) agyState.orchestratorPhase = 'plan';
            if (curModel && agyState.orchestratorPhase === 'plan') agyState.plannerModel = curModel;
        } else if (planExecFlag === false) {
            Object.assign(agyState, {
                isOrchestratorModel: false, orchestratorExplicitlyDisabled: true, planExecuteChecked: true,
                orchestratorPhase: null, plannerModel: null, executorModel: null,
            });
        }
    }
    if (agyState.isOrchestratorModel && agyState.orchestratorPhase === 'execute' && curModel && agyState.plannerModel) {
        if (curModel !== agyState.plannerModel && !agyState.executorModel) agyState.executorModel = curModel;
        else if (agyState.executorModel && curModel === agyState.plannerModel && curModel !== agyState.executorModel && !agyState.pendingPlanText && !agyState.pendingPlanHandoff) {
            agyState.orchestratorPhase = 'plan';
        }
    }
    const isPlanApproval = Boolean(agyState.pendingPlanAwaitApproval && PLAN_APPROVAL_RE.test(rawPrompt));
    if (isNewPrompt && agyState.hasDirectUserInput && !/\[plan review(?:\s+due)?\]/i.test(rawPrompt)) {
        agyState.orchestratorPhase = isPlanApproval ? 'execute' : (agyState.isOrchestratorModel ? 'plan' : null);
        if (!isPlanApproval) { agyState.planTargetFiles = []; agyState.lastPlanText = null; }
    }
    if (/\[plan review(?:\s+due)?\]/i.test(rawPrompt) && agyState.editedInPrompt) {
        Object.assign(agyState, { pendingPlanText: null, pendingPlanHandoff: null, pendingPlanSpans: [], pendingPlanAwaitApproval: false });
    }
}

function evaluateAgyExploreGuard(agyState, input, rawPrompt, workspaceDirs, isNewPrompt, hasPendingPlanHandoff, opts) {
    const cfg = resolveHookMiddlewareCfg(workspaceDirs[0] || null, opts);
    if (!cfg.exploreGuard) {
        return { maybeExploreGuard: false, trackExploreGuard: false, inPlanPhase: false, inExecutePhase: false, isQaTurn: false, stage1At: 999, stage2At: 999, computeStageDue: () => 0 };
    }
    const isReadOnlySub = Boolean(agyState.isReadOnlySubagent || isReadOnlySubagentInput(input, rawPrompt));
    if (isReadOnlySub) agyState.isReadOnlySubagent = true;
    const curGuardStage = agyState.exploreGuardStage ?? (agyState.exploreGuardEmitted ? 1 : 0);
    const isSwarmWorker = Boolean(agyState.isSwarmWorker);
    const inPlanPhase = !isSwarmWorker && !isReadOnlySub && agyState.orchestratorPhase === 'plan';
    const inExecutePhase = !isSwarmWorker && !isReadOnlySub && agyState.orchestratorPhase === 'execute';
    const isQaTurn = !agyState.isEditPrompt && agyState.turn0Matched && agyState.turn0Delivered !== false;
    const maybeExploreGuard = Boolean(
        !isReadOnlySub && !/(?:^|\s)\/grill-me\b/i.test(rawPrompt) && !isBroadMultiFileAuditPrompt(rawPrompt)
        && !isNewPrompt && !hasPendingPlanHandoff && agyState.turn0Delivered !== false
        && (agyState.isEditPrompt || isQaTurn) && !agyState.editedInPrompt && curGuardStage < ((inPlanPhase || isQaTurn) ? 1 : 2),
    );
    const trackExploreGuard = Boolean(maybeExploreGuard && workspaceDirs.some((d) => !isIsolatedBenchDir(d, opts.envFlags) && existsSync(contextDirFor(d))));
    const editStage1At = resolveHookMiddlewareCfg(workspaceDirs[0] || null, opts).exploreEditStage1At ?? 4;
    const isHigh = isHighOrExtraHighEffortInput(input) || isHighOrExtraHighEffortInput({ modelName: agyState?.plannerModel });
    const stage1At = inExecutePhase ? 4 : (isQaTurn ? (isHigh ? 5 : 4) : (inPlanPhase && isHigh ? 6 : editStage1At));
    const stage2At = inExecutePhase ? 7 : Math.max(8, editStage1At + 4);
    return {
        maybeExploreGuard, trackExploreGuard, inPlanPhase, inExecutePhase, isQaTurn, stage1At, stage2At,
        computeStageDue: () => (!trackExploreGuard ? 0 : (curGuardStage < 1 && agyState.preEditInvocations >= stage1At ? 1 : (!inPlanPhase && !isQaTurn && curGuardStage === 1 && agyState.preEditInvocations >= stage2At ? 2 : 0))),
    };
}

function formatExploreGuardMessage(agyState, guard, stageDue, input) {
    agyState.exploreGuardEmitted = true;
    agyState.exploreGuardStage = stageDue;
    const targetPool = agyState.planTargetFiles?.length ? agyState.planTargetFiles : agyState.editTargetFiles;
    const targetList = targetPool?.length ? targetPool.join(', ') : 'localized above';
    const xhighHint = (!agyState.isSwarmWorker && !agyState.isReadOnlySubagent && !isReadOnlySubagentInput(input, agyState?.lastUserPrompt || '') && isHighOrExtraHighEffortInput(input)) ? ' (or call `exit_plan_mode` if in plan mode)' : '';
    if (stageDue === 1) {
        if (guard.isQaTurn) return `[plexer] ${guard.stage1At} search turns elapsed — relevant spans and call sites are already in context; synthesize your final answer directly now instead of running more reads or greps.`;
        if (guard.inPlanPhase) return `[plexer] ${guard.stage1At} planning turns elapsed (${targetList} in context) — once remaining facts are verified, call \`exit_plan_mode\` with a concise \`file:Lx-Ly\` edit plan (no full code reprints).`;
        if (guard.inExecutePhase) return `[plexer] ${guard.stage1At} execution turns elapsed with 0 edits after \`exit_plan_mode\`. Planned targets (${targetList}) are already in context — apply your edits in 1 parallel turn now instead of re-reading.`;
        return `[plexer] ${guard.stage1At} exploration turns elapsed with 0 edits. Target files (${targetList}) are localized — apply your edits${xhighHint} now instead of reading unrelated files.`;
    }
    if (guard.inExecutePhase) return `[plexer] ${guard.stage2At} execution turns elapsed with 0 edits after \`exit_plan_mode\`. Stop running further search/read turns — apply the planned edits to (${targetList}) immediately.`;
    return `[plexer] ${guard.stage2At} exploration turns elapsed with 0 edits. Stop running further search/read turns — synthesize the code already in context (${targetList}) and apply your edits${xhighHint} now so long loops do not evict your prompt cache.`;
}

function maybeBuildTurn0DossierHint(repoRoot, agyState, cfg) {
    if (!cfg?.dossier || agyState?.dossierEmitted || !agyState?.isEditPrompt || !repoRoot) return null;
    try {
        const rawCmds = getOrBuildRepoDossier(repoRoot)?.commands ?? {};
        const cmds = Object.entries(rawCmds).slice(0, 3);
        if (!cmds.length) return null;
        const parts = cmds.map(([k, v]) => `${k}=\`${v}\``);
        if (rawCmds.test) parts.unshift('impact-test=`plexer test`');
        else parts.push('impact-test=`plexer test`');
        const line = `[plexer dossier] ${parts.join(' · ')}`;
        if (line.length <= 200) { agyState.dossierEmitted = true; return line; }
        const compact = `[plexer dossier] impact-test=\`plexer test\` · ${cmds[0][0]}=\`${cmds[0][1]}\``;
        if (compact.length <= 200) { agyState.dossierEmitted = true; return compact; }
    } catch { /* non-fatal */ }
    return null;
}

function appendTurn0Messages(agyState, indexedDirs, messages, badgeInfo, { rawPrompt, input, hostKind, cfg, opts, onMiss = null }) {
    const isReadOnlySub = Boolean(agyState.isReadOnlySubagent || isReadOnlySubagentInput(input, rawPrompt));
    if (isReadOnlySub) {
        agyState.isReadOnlySubagent = true;
        const ext = filterDirsForExternalSubagentPrompt(rawPrompt, indexedDirs);
        if (ext.hasExternalPaths && !ext.matchingDirs.length) {
            agyState.isEditPrompt = false;
            agyState.editTargetFiles = [];
            return;
        }
    }
    const txt = runSharedTurn0Query({ indexedDirs, rawPrompt, input, agyState, badgeInfo, hostKind, deferSeenRecord: true, opts });
    if (txt) {
        messages.push(txt);
        const dossierLine = maybeBuildTurn0DossierHint(indexedDirs[0], agyState, cfg);
        if (dossierLine) messages.push(dossierLine);
    } else {
        const expMap = maybeBuildExploratoryRepoMap(rawPrompt, indexedDirs, agyState, input, cfg);
        if (expMap) messages.push(expMap);
        onMiss?.();
    }
    if (shouldEmitTerseDirective(rawPrompt, txt, agyState, cfg)) {
        const terseMsg = getTerseDirective(cfg);
        if (terseMsg) { messages.push(terseMsg); agyState.terseEmitted = true; }
    }
    const anchorMsg = consumePostCompactAnchor(agyState, indexedDirs, badgeInfo, input, opts);
    if (anchorMsg) messages.push(anchorMsg);
    const suppressCapsule = Boolean(
        !txt
        && (isTrivialDocOrLocalEditPrompt(rawPrompt, true) || isGreenfieldNewFilePrompt(rawPrompt)
            || hasNegativeRepoAccessConstraint(rawPrompt) || isConversationalOrMetaSlashPrompt(rawPrompt)
            || isBroadMultiFileAuditPrompt(rawPrompt)),
    );
    if (!suppressCapsule && opts?.workingCapsule?.formatCapsule && indexedDirs[0] && !agyState._capsuleEmittedForTurn) {
        try {
            const capsule = opts.workingCapsule.formatCapsule(indexedDirs[0], {
                forSessionId: opts.sessionId || null,
                postCompact: Boolean(opts._compacted || anchorMsg),
                maxBytes: 1200,
            });
            if (capsule) {
                messages.push(capsule);
                agyState._capsuleEmittedForTurn = true;
            }
        } catch { /* non-fatal */ }
    }
}

export async function handleAgySessionStart(input, opts = {}) {
    if (isEarlyIsolatedBenchCall(input, opts)) return emitHookPayload('{}\n', opts);
    try { if (!opts.sessionStore) pruneStaleAgySessions(); } catch { /* best-effort */ }
    const { agyState, dir } = loadAgyContext(input, { ...opts, skipTranscriptParse: true });
    for (const wsDir of activeWorkspaceDirs(input, agyState, dir, opts)) {
        if (isIsolatedBenchDir(wsDir, opts.envFlags)) continue;
        const outDir = contextDirFor(wsDir);
        if (!existsSync(outDir) && !hasPlexerIndex(wsDir) && !isAutoBuildableRepo(wsDir)) continue;
        try { if (existsSync(outDir) && loadMiddlewareConfig(wsDir).dossier) getOrBuildRepoDossier(wsDir); } catch { /* non-fatal */ }
        if (typeof opts.scheduleRefresh === 'function') opts.scheduleRefresh(wsDir);
        else triggerBackgroundSync(wsDir);
    }
    return emitHookPayload('{}\n', opts);
}

function consumeCompactionState(agyState, input) {
    const compacted = detectCompactionReset(agyState, input, { captureAnchors: capturePreCompactionTargets, resetProcessedPrompt: true }) || Boolean(agyState?._justCompacted);
    if (agyState && typeof agyState === 'object') {
        agyState._justCompacted = false;
        if (compacted) { agyState.readSnapshots = {}; agyState.readTurn = 0; agyState._capsuleEmittedForTurn = false; }
    }
    return compacted;
}

export async function handleAgyPreInvocation(input, opts = {}) {
    if (isEarlyIsolatedBenchCall(input, opts)) return emitHookPayload('{}\n', opts);
    const { sid, agyState, dir } = loadAgyContext(input, opts);
    const compacted = consumeCompactionState(agyState, input);
    const forkSeeded = seedForkedSwarmSession(sid, agyState, opts);
    const directPrompt = (typeof input?.prompt === 'string' && input.prompt.trim()) ? input.prompt
        : (typeof input?.lastUserInput === 'string' && input.lastUserInput.trim() ? input.lastUserInput : null);
    if (directPrompt) {
        if (typeof input?.prompt === 'string' && input.prompt.trim() && !/\[Message\]/i.test(directPrompt)) agyState.hasDirectUserInput = true;
        extractMetadataContext(directPrompt, agyState);
        if (/\[plan review(?:\s+due)?\]/i.test(directPrompt)) agyState.orchestratorPhase = 'plan';
        const cleaned = stripUserRequestTags(directPrompt);
        if (cleaned) {
            if (normalizePromptKey(cleaned) !== agyState.lastProcessedPrompt) agyState.turn0Matched = false;
            agyState.lastUserPrompt = cleaned;
            extractPathsFromText(cleaned, agyState);
        }
    }
    const curModel = String(input?.modelName ?? '').trim();
    if (curModel) agyState.lastObservedModel = curModel;
    if (/orchestrator/i.test(curModel)) { agyState.isOrchestratorModel = true; agyState.orchestratorExplicitlyDisabled = false; }
    const workspaceDirs = activeWorkspaceDirs(input, agyState, dir, opts);
    if (isIsolatedBenchDir(dir, opts.envFlags) || workspaceDirs.some((d) => isIsolatedBenchDir(d, opts.envFlags))) return emitHookPayload('{}\n', opts);

    const rawPrompt = String(agyState.lastUserPrompt ?? '').trim();
    const prompt = normalizePromptKey(rawPrompt);
    const isNewPrompt = Boolean(prompt && (prompt !== agyState.lastProcessedPrompt || (typeof agyState.lastUserStep === 'number' && agyState.lastUserStep !== agyState.lastProcessedStep)));
    const isReadOnlySubNow = isReadOnlySubagentInput(input, rawPrompt);
    if (isReadOnlySubNow) { agyState.isReadOnlySubagent = true; agyState.isEditPrompt = false; }
    else if (isNewPrompt) agyState.isReadOnlySubagent = false;
    syncAgyOrchestratorInvocationState(agyState, input, rawPrompt, isNewPrompt, curModel);

    const hasPendingPlanHandoff = canEmitPendingPlanHandoff(agyState, rawPrompt, isNewPrompt);
    const hasPendingWork = hasPendingWorkForTurn(agyState, hasPendingPlanHandoff, opts);
    const guard = evaluateAgyExploreGuard(agyState, input, rawPrompt, workspaceDirs, isNewPrompt, hasPendingPlanHandoff, opts);
    const sessionOrientedInMem = workspaceDirs.every((d) => isIsolatedBenchDir(d, opts.envFlags) || Boolean(agyState.orientedDirs?.includes(resolve(d)) || agyState.orientedRepos?.[resolve(d)]));
    if (!isNewPrompt && !hasPendingWork && !guard.maybeExploreGuard && sessionOrientedInMem) {
        if (compacted || forkSeeded || agyState._dirtyTranscriptOffset) saveAgyContext(sid, agyState, opts);
        return emitHookPayload('{}\n', opts);
    }
    if (guard.trackExploreGuard) agyState.preEditInvocations = (agyState.preEditInvocations ?? 0) + 1;
    const exploreGuardStageDue = guard.computeStageDue();
    const needsColdBuild = workspaceDirs.some((d) => !isIsolatedBenchDir(d, opts.envFlags) && !sqliteHasGraph(contextDirFor(d)) && !existsSync(wiringPath(contextDirFor(d))) && (existsSync(contextDirFor(d)) || hasPlexerIndex(d) || isAutoBuildableRepo(d)));
    const hasUnorientedDir = Boolean(isNewPrompt && workspaceDirs.some((d) => !isIsolatedBenchDir(d, opts.envFlags) && existsSync(contextDirFor(d)) && !agyState.orientedDirs?.includes(resolve(d)) && !agyState.orientedRepos?.[resolve(d)] && !readWorkspaceMeta(d, contextDirFor(d))));
    if (!isNewPrompt && !hasPendingWork && !exploreGuardStageDue && (sessionOrientedInMem || (!hasUnorientedDir && !needsColdBuild))) {
        if (compacted || forkSeeded || guard.trackExploreGuard || agyState._dirtyTranscriptOffset) saveAgyContext(sid, agyState, opts);
        return emitHookPayload('{}\n', opts);
    }

    if (isNewPrompt || needsColdBuild) await refreshWorkspaceDirs(workspaceDirs, { ...opts, prompt: rawPrompt });
    const indexedDirs = workspaceDirs.filter((d) => !isIsolatedBenchDir(d, opts.envFlags) && existsSync(contextDirFor(d)));
    if (indexedDirs.length > 0) agyState.workspaceIndexedDirs = indexedDirs.map((d) => resolve(d));
    const useMd = shouldEmitAgyUserMarkdown(opts, input);
    const badgeInfo = useMd ? { retrievalCount: 0, files: [], coEditCount: 0, blastFile: null, midLoopFile: null, oriented: false, weakScore: null } : null;
    if (dir && indexedDirs.length > 0) writeAgyLastRepo(dir);
    const hadPendingBlast = Boolean(agyState.pendingBlastRadius);
    const messages = collectPendingMessages(agyState, badgeInfo, { isNewPrompt, rawPrompt, input, workspaceDirs, opts });
    if (isNewPrompt) {
        agyState.lastProcessedPrompt = prompt;
        agyState.lastProcessedStep = agyState.lastUserStep;
        agyState._capsuleEmittedForTurn = false;
        appendTurn0Messages(agyState, indexedDirs, messages, badgeInfo, {
            rawPrompt, input, hostKind: 'agy', cfg: resolveHookMiddlewareCfg(indexedDirs[0], opts), opts: compacted ? { ...opts, _compacted: true } : opts,
            onMiss: () => applyAgyMidLoop(agyState, indexedDirs, messages, badgeInfo, opts),
        });
    } else {
        applyAgyMidLoop(agyState, indexedDirs, messages, badgeInfo, opts);
        const midTurnAnchor = consumePostCompactAnchor(agyState, indexedDirs, badgeInfo, input, opts);
        if (midTurnAnchor) messages.push(midTurnAnchor);
    }
    if (exploreGuardStageDue && !agyState.isReadOnlySubagent) messages.push(formatExploreGuardMessage(agyState, guard, exploreGuardStageDue, input));

    const externalReadOnly = Boolean(agyState.isReadOnlySubagent && (() => {
        const ext = filterDirsForExternalSubagentPrompt(rawPrompt, indexedDirs);
        return ext.hasExternalPaths && !ext.matchingDirs.length;
    })());
    const orients = collectMissingOrientations(indexedDirs, agyState, badgeInfo, {
        isReadOnly: isReadOnlyTurnInput(input, rawPrompt),
        skipEmit: Boolean(externalReadOnly || agyState.turn0Matched || !isNewPrompt || !(hadPendingBlast || hasPendingPlanHandoff) || PLAN_APPROVAL_RE.test(rawPrompt)),
        markOrientedOnSkip: Boolean(agyState.turn0Matched || PLAN_APPROVAL_RE.test(rawPrompt)),
    });
    if (orients.length > 0) messages.unshift(...orients);
    const maxChars = ephemeralFitBudget(resolveHookMiddlewareCfg(indexedDirs[0] || null, opts));
    const ephMsg = messages.length > 0 ? fitAgyEphemeral(messages.join('\n\n'), maxChars) : '';
    if (agyState.turn0Matched && ephMsg && isNewPrompt) {
        recordTurn0Spans(agyState, ephMsg, indexedDirs);
        agyState.turn0EmitStep = typeof agyState.lastUserStep === 'number' ? agyState.lastUserStep : -1;
        agyState.turn0Delivered = (input?.transcriptPath && !opts.sessionStore) ? 'pending' : true;
    }
    saveAgyContext(sid, agyState, opts);
    if (!messages.length) return emitHookPayload('{}\n', opts);
    const userMarkdown = useMd && badgeInfo ? formatAgyUserMarkdown(badgeInfo, { includeSidecarLink: true }) : '';
    const systemMessage = useMd && userMarkdown ? { systemMessage: ephMsg, metadata: { user_markdown: userMarkdown } } : { systemMessage: ephMsg };
    return emitHookPayload(`${JSON.stringify({ injectSteps: [{ systemMessage }] })}\n`, opts);
}

function formatHostTurn0Output(hostKind, additionalContext) {
    if (hostKind === 'cursor') return `${JSON.stringify(additionalContext ? { continue: true, additional_context: additionalContext } : { continue: true })}\n`;
    const spec = HOST_KINDS[hostKind] ?? HOST_KINDS.claude;
    return additionalContext ? `${JSON.stringify({ hookSpecificOutput: { hookEventName: spec.turn0Event, additionalContext } })}\n` : spec.emptyTurn0;
}

export async function handleSessionStartHook(input, opts = {}) {
    const rawDir = resolveHostProjectDir(input, opts.envFlags);
    const root = nearestPlexerRoot(rawDir)?.root ?? rawDir;
    if (isIsolatedBenchDir(root, opts.envFlags)) return emitHookPayload('', opts);
    const sid = resolveHostSessionId(input, opts.envFlags);
    if (input?.source === 'compact' || input?.reason === 'compact' || input?.trigger === 'compact') {
        const agyState = readEngineSession(sid, opts);
        resetCompactSessionState(root, sid, agyState);
        saveAgyContext(sid, agyState, opts);
    }
    try { if (existsSync(contextDirFor(root)) && resolveHookMiddlewareCfg(root, opts).dossier) getOrBuildRepoDossier(root); } catch { /* non-fatal */ }
    await refreshWorkspaceDirs([root], opts);
    return emitHookPayload('', opts);
}

export async function handlePreCompactHook(input, opts = {}) {
    if (isEarlyIsolatedBenchCall(input, opts)) return emitHookPayload('{}\n', opts);
    const sid = resolveHostSessionId(input, opts.envFlags);
    const agyState = readEngineSession(sid, opts);
    capturePreCompactionTargets(agyState);
    if (agyState.workingSet || agyState.postCompactAnchorFiles?.length > 0) agyState.postCompactWorkingSetReady = true;
    agyState.preCompactSnapshotAt = Date.now();
    saveAgyContext(sid, agyState, opts);
    return emitHookPayload('{}\n', opts);
}

function parseWorkspacePathsEnv(rawVal) {
    if (typeof rawVal !== 'string') return [];
    const trimmed = rawVal.trim();
    if (!trimmed) return [];
    if (trimmed.startsWith('[')) {
        try {
            const arr = JSON.parse(trimmed);
            if (Array.isArray(arr)) return arr.filter((x) => typeof x === 'string' && x.trim());
        } catch { /* fall through to delimited split */ }
    }
    const splitRe = delimiter === ':' ? /[,\n]|(?<!\bfile):(?!\/\/)/ : /[,\n;]/;
    return trimmed.split(splitRe).map((s) => s.trim()).filter(Boolean);
}

function readCodeWorkspaceFolders(wsFile) {
    try {
        const raw = readFileSync(wsFile, 'utf8')
            .replace(/^\s*\/\/.*$/gm, '')
            .replace(/,\s*([}\]])/g, '$1');
        const parsed = JSON.parse(raw);
        const folders = Array.isArray(parsed?.folders) ? parsed.folders : [];
        const baseDir = dirname(wsFile);
        return folders
            .map((f) => (typeof f?.path === 'string' ? resolve(baseDir, f.path) : ''))
            .filter((p) => p && existsSync(p));
    } catch {
        return [];
    }
}

function resolveHostTurn0WorkspaceDirs(rawDir, root, input, agyState, opts) {
    const out = [];
    const seen = new Set();
    const addDir = (candidate) => {
        if (typeof candidate !== 'string' || !candidate.trim()) return;
        const cleaned = fileUriToPath(candidate.trim()) || candidate.trim();
        const abs = resolve(cleaned);
        if (!existsSync(abs)) return;
        const resolvedRoot = nearestPlexerRoot(abs)?.root ?? abs;
        const key = resolve(resolvedRoot);
        if (!seen.has(key)) { seen.add(key); out.push(key); }
    };

    const addWorkspaceJsonChildren = (baseDir) => {
        if (!baseDir || !existsSync(baseDir)) return false;
        const ws = readWorkspaceMeta(baseDir);
        if (!ws?.children?.length) return false;
        let added = false;
        for (const ch of ws.children) {
            const rel = typeof ch === 'string' ? ch : ch?.path;
            if (!rel) continue;
            const childAbs = resolve(baseDir, rel);
            if (existsSync(childAbs)) { addDir(childAbs); added = true; }
        }
        return added;
    };

    const hasChildren = addWorkspaceJsonChildren(root) || (rawDir && resolve(rawDir) !== resolve(root) && addWorkspaceJsonChildren(rawDir));
    if (!hasChildren || sqliteHasGraph(contextDirFor(root)) || existsSync(wiringPath(contextDirFor(root)))) {
        addDir(root);
    }

    for (const d of activeWorkspaceDirs(input, agyState, null, opts)) addDir(d);

    const envRaw = opts?.envFlags?.antigravityWorkspacePaths ?? process.env.ANTIGRAVITY_WORKSPACE_PATHS;
    for (const p of parseWorkspacePathsEnv(envRaw)) addDir(p);

    const explicitWsFile = input?.workspaceFile ?? opts?.workspaceFile;
    if (typeof explicitWsFile === 'string' && explicitWsFile.trim() && existsSync(explicitWsFile.trim())) {
        for (const f of readCodeWorkspaceFolders(explicitWsFile.trim())) addDir(f);
    } else {
        for (const scanDir of [...new Set([rawDir, root].filter((d) => d && existsSync(d)))]) {
            try {
                for (const name of readdirSync(scanDir)) {
                    if (name.endsWith('.code-workspace')) {
                        for (const f of readCodeWorkspaceFolders(resolve(scanDir, name))) addDir(f);
                    }
                }
            } catch { /* ignore unreadable dir */ }
        }
    }
    return out.length ? out : [resolve(root)];
}

export async function handleTurn0Hook(hostKind, input, opts = {}) {
    const rawDir = resolveHostProjectDir(input, opts.envFlags);
    const root = nearestPlexerRoot(rawDir)?.root ?? rawDir;
    if (isIsolatedBenchDir(root, opts.envFlags)) return emitHookPayload(formatHostTurn0Output(hostKind, ''), opts);
    const rawPrompt = String(input?.prompt ?? input?.userPrompt ?? input?.lastUserInput ?? input?.agentMessage ?? '').trim();
    const sid = resolveHostSessionId(input, opts.envFlags);
    const agyState = readEngineSession(sid, opts);
    const workspaceDirs = resolveHostTurn0WorkspaceDirs(rawDir, root, input, agyState, opts)
        .filter((d) => !isIsolatedBenchDir(d, opts.envFlags));
    if (!workspaceDirs.length) return emitHookPayload(formatHostTurn0Output(hostKind, ''), opts);
    await refreshWorkspaceDirs(workspaceDirs, { ...opts, prompt: rawPrompt });
    const indexedDirs = workspaceDirs.filter((d) => existsSync(contextDirFor(d)) && (sqliteHasGraph(contextDirFor(d)) || existsSync(wiringPath(contextDirFor(d))) || !readWorkspaceMeta(d, contextDirFor(d))));
    if (!indexedDirs.length) return emitHookPayload(formatHostTurn0Output(hostKind, ''), opts);
    agyState.workspaceIndexedDirs = indexedDirs.map((d) => resolve(d));
    agyState._capsuleEmittedForTurn = false;
    const cfg = resolveHookMiddlewareCfg(indexedDirs[0], opts);
    const parts = collectPendingMessages(agyState, null, { isNewPrompt: true, rawPrompt, input, workspaceDirs: indexedDirs, opts });
    appendTurn0Messages(agyState, indexedDirs, parts, null, { rawPrompt, input, hostKind, cfg, opts });
    const joined = parts.length > 0 ? fitAgyEphemeral(parts.join('\n\n'), ephemeralFitBudget(cfg)) : '';
    agyState.orientedDirs = Array.isArray(agyState.orientedDirs) ? agyState.orientedDirs : [];
    for (const d of indexedDirs) {
        const rootKey = resolve(d);
        if (!agyState.orientedDirs.includes(rootKey) && !agyState.orientedRepos?.[rootKey] && agyState.turn0Matched) agyState.orientedDirs.push(rootKey);
    }
    if (agyState.turn0Matched && joined) recordTurn0Spans(agyState, joined, indexedDirs);
    saveAgyContext(sid, agyState, opts);
    return emitHookPayload(formatHostTurn0Output(hostKind, joined), opts);
}
