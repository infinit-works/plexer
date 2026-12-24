/**
 * Lean Turn-0 Orient & PreInvocation Engine (`src/hooks/engine/turn0.js`).
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { invalidateGraphCaches, loadGraphCached, loadGraphFileNodes } from '../../context/graph-store.js';
import { getOrBuildRepoDossier } from '../../context/dossier.js';
import { envTruthy, wiringPath } from '../../context/node-file.js';
import { driftCount, hasIncompatibleExtractor, isClean, probeDrift } from '../../graph/fingerprint.js';
import { explore } from '../../graph/explore.js';
import { ensureFreshGraph } from '../../graph/refresh.js';
import { hasPlexerIndex, isAutoBuildableRepo, nearestPlexerRoot } from '../../graph/root.js';
import { readWorkspaceMeta } from '../../context/workspace-path.js';
import { openSqliteStore, prepareStmt, sqliteHasGraph } from '../../storage/sqlite-store.js';
import { buildUniqueRepoLabels, pickRepoForTargetPath, queryMultiWorkspaceContext } from '../agy/multi-workspace.js';
import { buildPlanExecutionHandoff } from '../agy/plan-handoff.js';
import { seedForkedSwarmSession } from '../agy/swarm-sync.js';
import { filterDirsForExternalSubagentPrompt, isReadOnlySubagentInput, stripCliNudges, stripSubagentBoilerplate } from '../agy/subagent.js';
import { formatWorkingSetAnchor, recordWorkingSetFocus } from '../agy/working-set.js';
import { expandWorkspaceMetaChildren } from '../agy/workspace-paths.js';
import { contentHash } from '../../util/id.js';
import { parseJsonc } from '../../util/jsonc.js';
import { isFileLikeNode, isWithinRoot, tryStatSync } from '../../util/fs.js';
import { contextDirFor, fileUriToPath } from '../../util/paths.js';
import {
    applySeenSpansFilter, escapeRegExp, extractInlinedSpansByFile, invalidateSpanIfModified, isOutsideRelativePath, mergeSpan,
    normalizeRelFile, recordEmittedRetrievalTextSpans, stampSeenMtime,
} from '../../util/spans.js';
import { truncateUtf8Bytes } from '../../util/truncate.js';
import { formatLearningHints, queryMatchingLearnings } from '../../storage/learnings.js';
import { queryPromptContext } from '../claude-hooks.js';
import { getTerseDirective, shouldEmitTerseDirective } from '../prompt/terse.js';
import { isHighOrExtraHighEffortInput, isNarrowPrompt, isOrchestratorInput, resolveBudgetTier } from '../prompt/budget.js';
import {
    behaviorQuestion, describesCode, isAppMessage, namesCode,
    PLAN_SLASH_RE, READ_ONLY_SLASH_RE, forbidsRepoReads, hasNegativeRepoAccessConstraint,
    isBroadMultiFileAuditPrompt, isConversationalOrMetaSlashPrompt, isGreenfieldNewFilePrompt,
    definitionLookupName, isLikelyEditSessionPrompt, isLocalDocumentTask, isSyntheticOrMetaPrompt, isTrivialDocOrLocalEditPrompt,
    stripLeadingSlashCommands,
} from '../prompt/intent.js';
import { uniqueDefinitionLocation } from '../prompt/claude-pin.js';
import { capturePreCompactionTargets, extractMetadataContext, extractPathsFromText, stripUserRequestTags } from '../agy-transcript.js';
import {
    HOST_KINDS, activeWorkspaceDirs, buildMidLoopHint, emitHookPayload, fitTurnContext,
    isEarlyIsolatedBenchCall, isIsolatedBenchDir,
    labelPrefixForRepo, loadAgyContext, normalizePromptKey, pruneStaleAgySessions,
    readAgyPlanExecuteFlag, readEngineSession, resolveHookMiddlewareCfg, resolveHostProjectDir, resolveHostSessionId, saveAgyContext,
} from '../agy-context.js';
import { MAX_MID_LOOP_HINTS_PER_SESSION, detectCompactionReset, isMidLoopExhausted, resetSessionForCompaction, writeAgyLastRepo } from '../session.js';
import { incomingEdges, relevantRetrieval } from '../format.js';
import { drainPendingLspDiagnostics, readOrientation, triggerBackgroundSync } from './post-tool.js';

const INLINE_REFRESH_BUDGET_MS = 250;
const DEFINITION_REFRESH_BUDGET_MS = 750;
const NAMED_DRIFT_REFRESH_BUDGET_MS = 2500;
const INLINE_REFRESH_MAX_DRIFT_FILES = 3;
const NAMED_DRIFT_MAX_FILES = 50;
const SLASH_CODE_WORKFLOW_RE = /^\/(?:plan|goal|boost|simplify)\b/i;
const GRILL_ME_WORKFLOW_RE = /^\/grill-me\b/i;
const EXPLORATORY_REPO_INTENT_RE = /\b(?:architecture|subsystem|pipeline|workflow|refactor|implement|redesign|design|feature|debug|diagnose|investigate|optimize|plugin|skill|hook|parser|graph|endpoints?|handlers?|components?)\b/i;
const REPO_REF_RE = /\b(?:this\s+(?:repo(?:sitory)?|codebase|project|service|package|app|workspace|crate|module)|the\s+(?:repo(?:sitory)?|codebase|project)|codebase|repo\s+(?:layout|structure|architecture|map)|in\s+(?:src|lib|pkg|app)\b)\b/i;
const NON_REPO_PROSE_RE = /^(?:draft|write\s+(?:a|an)\s+(?:blog|post|email|memo|essay|article|tweet)|compare\b|summarize\s+(?:this\s+)?(?:article|paper)|translate\b|brainstorm\s+(?:names|titles|ideas\s+for\s+a\s+blog))/i;
const PURE_INTERROGATIVE_RE = /^(?:why|how|what|where|when|which|who|is|are|does|do|can|could|would|should)\b/i;
const FOLLOW_UP_RE = /^(?:please\s+)?(?:continue|keep going|resume|proceed|go ahead|finish (?:it|this)|try again|(?:go (?:ahead )?with|follow|apply|implement|proceed with) (?:your|the|that) (?:recommendations?|suggestions?|plan|approach)|(?:fix|update|check|do) (?:the )?(?:other (?:one|ones)|rest|same|that|it)(?: too| as well)?)[.!\s]*$/i;
const PLAN_APPROVAL_RE = /^(?:please\s+)?(?:proceed|go\s+ahead|approve[d]?|lgtm|yes|yep|sure|ok(?:ay)?|looks\s+good|ship\s+it|execute(?:\s+(?:it|the\s+plan))?|apply(?:\s+(?:it|the\s+plan))?|implement(?:\s+(?:it|the\s+plan))?)[.!?\s]*$/i;
const ephemeralFitBudget = (cfg, isHigh = false) => (cfg?.qualityProfile === 'high' || isHigh ? 16000 : (cfg?.qualityProfile === 'compact' ? 10000 : 12000));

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

const FILE_HIT_HDR_RE = /^\s*\d+\.\s+[^:\r\n]+·\s*file(?:\s*\([^)]*\))?:\s+([^\s:,(]+)(?:\s|,|$)/;

function recordFileHitFencedSpans(seenSpans, text, touchedSet, displayed) {
    if (!seenSpans || typeof text !== 'string' || !text.includes('· file')) return;
    let currentFile = '', fenceChar = null, fenceLen = 0, codeBuf = [];
    const flush = () => {
        if (currentFile && codeBuf.length > 0) {
            for (const r of extractInlinedSpansByFile(codeBuf.join('\n'), currentFile)) {
                mergeSpan(seenSpans, r.file, r.start, r.end);
                touchedSet.add(r.file);
                displayed.add(r.file);
            }
        }
        codeBuf = [];
    };
    for (const line of text.split(/\r?\n/)) {
        const m = !fenceChar ? FILE_HIT_HDR_RE.exec(line) : null;
        if (m?.[1]) {
            currentFile = normalizeRelFile(m[1]);
            displayed.add(currentFile);
            continue;
        }
        const fm = /^(`{3,}|~{3,})(.*)$/.exec(line);
        if (fm) {
            if (fenceChar) {
                if (fm[1][0] === fenceChar && fm[1].length >= fenceLen && fm[2].trim() === '') {
                    flush(); fenceChar = null; fenceLen = 0;
                } else {
                    codeBuf.push(line);
                }
            } else if (currentFile) {
                fenceChar = fm[1][0]; fenceLen = fm[1].length; codeBuf = [];
            }
        } else if (fenceChar) codeBuf.push(line);
        else if (!/^\s/.test(line) && line.trim() !== '') currentFile = '';
    }
    if (fenceChar) flush();
}

function recordTurn0Spans(agyState, text, dirs) {
    agyState.seenSpans = agyState.seenSpans && typeof agyState.seenSpans === 'object' ? agyState.seenSpans : {};
    const displayed = new Set();
    const touchedSet = new Set(recordEmittedRetrievalTextSpans(agyState.seenSpans, text, '', displayed));
    recordFileHitFencedSpans(agyState.seenSpans, text, touchedSet, displayed);
    // Locations also expire on edits, but only delivered source counts as read.
    for (const key of touchedSet) displayed.add(key);
    for (const key of displayed) stampSeenMtime(agyState, key, dirs);
    agyState.turn0SeenKeys = [...touchedSet];
}

function verifiedAfterRefresh(result, wsDir, outDir, opts) {
    if (result?.refreshed) return true;
    if (result?.refreshed !== false || result.note || result.drift || result.timedOut || envTruthy('PLEXER_NO_REFRESH')) return false;
    // Another writer may have finished between the initial probe and the lock.
    // Drop cached graph data and verify against disk before using its result.
    if (typeof opts.onGraphRefreshed === 'function') opts.onGraphRefreshed(wsDir);
    else invalidateGraphCaches(outDir);
    if (!sqliteHasGraph(outDir) && !existsSync(wiringPath(outDir))) return false;
    const current = probeDrift(wsDir, outDir);
    return current != null && isClean(current);
}

export async function refreshWorkspaceDirs(workspaceDirs, opts = {}) {
    const verified = new Set();
    // A location-only answer requires a verified index. Give a single workspace
    // time to finish a small refresh without multiplying the wait across roots.
    const budgetMs = opts.inlineRefreshBudgetMs ?? (workspaceDirs.length === 1 && definitionLookupName(opts.prompt ?? '')
        ? DEFINITION_REFRESH_BUDGET_MS : INLINE_REFRESH_BUDGET_MS);
    const scheduleBg = (wsDir) => (typeof opts.scheduleRefresh === 'function' ? opts.scheduleRefresh(wsDir) : triggerBackgroundSync(wsDir));
    for (const wsDir of workspaceDirs) {
        if (isIsolatedBenchDir(wsDir, opts.envFlags)) continue;
        const outDir = contextDirFor(wsDir);
        if (!existsSync(outDir) && !hasPlexerIndex(wsDir) && !isAutoBuildableRepo(wsDir)) continue;
        const refresh = () => ensureFreshGraph(wsDir, { coldBuild: opts.coldBuild });
        const executeLocked = () => (typeof opts.withRepoLock === 'function' ? opts.withRepoLock(wsDir, refresh) : refresh());
        // Session start only has to begin a full build. The first prompt waits for it.
        const startColdBuild = () => {
            Promise.resolve().then(executeLocked)
                .then((fresh) => { if (fresh?.refreshed) opts.onGraphRefreshed?.(wsDir); })
                .catch((err) => { if (process.env.PLEXER_DEBUG) console.error(`[plexer] full build failed (${err?.message ?? err})`); });
        };
        try {
            if (!sqliteHasGraph(outDir) && !existsSync(wiringPath(outDir))) {
                if (opts.detachColdBuild) { startColdBuild(); continue; }
                const fresh = await executeLocked();
                if (verifiedAfterRefresh(fresh, wsDir, outDir, opts)) verified.add(wsDir);
                if (fresh?.refreshed && typeof opts.onGraphRefreshed === 'function') opts.onGraphRefreshed(wsDir);
                continue;
            }
            const drift = typeof opts.probeDrift === 'function' ? opts.probeDrift(wsDir, outDir) : probeDrift(wsDir, outDir);
            const namedDrifted = promptMentionsDriftedFile(opts.prompt, drift);
            // A single-root upgrade needs a cold build. Bound it like a named
            // change and avoid multiplying the wait across a workspace.
            const upgrade = drift === null && workspaceDirs.length === 1 && hasIncompatibleExtractor(outDir);
            // An upgrade build that is already running is worth the same bounded wait.
            if (!namedDrifted && !upgrade && typeof opts.hasInFlightRefresh === 'function' && opts.hasInFlightRefresh(wsDir)) continue;
            if (upgrade && opts.detachColdBuild) { startColdBuild(); continue; }
            if (drift === null ? !upgrade
                : driftCount(drift) > (namedDrifted ? NAMED_DRIFT_MAX_FILES : INLINE_REFRESH_MAX_DRIFT_FILES)) {
                scheduleBg(wsDir);
                continue;
            }
            if (drift && isClean(drift)) { verified.add(wsDir); continue; }
            const waitMs = namedDrifted || (upgrade && opts.inlineRefreshBudgetMs == null)
                ? (opts.namedDriftBudgetMs ?? Math.max(budgetMs, NAMED_DRIFT_REFRESH_BUDGET_MS)) : budgetMs;
            let timer = null;
            // Reuse this synchronous probe only when nothing can yield before
            // lock acquisition. The graph lock re-probes after any wait.
            const refreshPromise = opts.withRepoLock || opts.probeDrift || opts.hasInFlightRefresh
                ? Promise.resolve().then(executeLocked)
                : ensureFreshGraph(wsDir, { probeDrift: () => drift });
            refreshPromise.then((fresh) => { if (fresh?.refreshed && typeof opts.onGraphRefreshed === 'function') opts.onGraphRefreshed(wsDir); })
                .catch((err) => { if (process.env.PLEXER_DEBUG) console.error(`[plexer] inline refresh failed (${err?.message ?? err})`); });
            const winner = await Promise.race([
                refreshPromise,
                new Promise((res) => { timer = setTimeout(() => res({ timedOut: true }), waitMs); timer.unref?.(); }),
            ]);
            if (timer) clearTimeout(timer);
            if (verifiedAfterRefresh(winner, wsDir, outDir, opts)) verified.add(wsDir);
            if (winner?.timedOut && typeof opts.scheduleRefresh !== 'function') triggerBackgroundSync(wsDir);
        } catch (err) {
            if (process.env.PLEXER_DEBUG) console.error(`[plexer] drift refresh failed (${err?.message ?? err})`);
        }
    }
    return verified;
}

function canEmitPendingPlanHandoff(agyState, rawPrompt, _isNewPrompt) {
    const trimmed = String(rawPrompt ?? '').trim();
    const suppressed = Boolean(trimmed && (isConversationalOrMetaSlashPrompt(trimmed) || PLAN_SLASH_RE.test(trimmed)));
    return Boolean(!suppressed && (agyState.pendingPlanHandoff || agyState.pendingPlanText)
        && (!agyState.pendingPlanAwaitApproval || agyState.orchestratorPhase === 'execute' || PLAN_APPROVAL_RE.test(trimmed)));
}

function needsPendingContext(agyState, hasPendingPlanHandoff, opts) {
    return Boolean(
        hasPendingPlanHandoff
        || (opts?.lspPool && agyState.pendingLspFiles?.length > 0)
        || agyState.postCompactWorkingSetReady || agyState.postCompactAnchorFiles?.length > 0
        || (!isMidLoopExhausted(agyState) && agyState.pendingMidLoopFile),
    );
}

function takePendingNotices(agyState, messages = []) {
    if (agyState.pendingAdvisory) { messages.unshift(agyState.pendingAdvisory); agyState.pendingAdvisory = null; }
    if (agyState.pendingBlastRadius) {
        messages.push(agyState.pendingBlastRadius);
        agyState.pendingBlastRadius = null;
    }
    return messages;
}

function collectPendingMessages(agyState, { isNewPrompt = false, rawPrompt = '', input = null, workspaceDirs = [], opts = {} } = {}) {
    const messages = takePendingNotices(agyState, [...drainPendingLspDiagnostics(agyState, opts)]);
    if (canEmitPendingPlanHandoff(agyState, rawPrompt, isNewPrompt)) {
        if (!agyState.pendingPlanHandoff && agyState.pendingPlanText) {
            const dirs = agyState.pendingPlanWorkspaceDirs?.length ? agyState.pendingPlanWorkspaceDirs : workspaceDirs;
            const approved = agyState.orchestratorPhase === 'execute' || !agyState.pendingPlanAwaitApproval || PLAN_APPROVAL_RE.test(String(rawPrompt ?? '').trim());
            const budgetTier = resolveBudgetTier(input, { qualityProfile: resolveHookMiddlewareCfg(dirs[0] || null, opts).qualityProfile });
            const handoff = buildPlanExecutionHandoff(dirs, agyState.pendingPlanText, agyState, {
                getGraph: opts?.getGraph, budgetTier, includeExecuteDirective: approved,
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

function collectMissingOrientations(indexedDirs, agyState, { isReadOnly = false, skipEmit = false, markOrientedOnSkip = true } = {}) {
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
    }
    return out;
}

function setTransientWeakScore(agyState, score) {
    if (agyState && typeof agyState === 'object') {
        Object.defineProperty(agyState, '_lastTurn0WeakScore', { value: Number(score) || 0, enumerable: false, configurable: true, writable: true });
    }
}

function resetPromptState(agyState) {
    Object.assign(agyState, {
        turn0Matched: false, turn0Delivered: null, turn0EmitStep: -1, lastRetrievalText: null,
        turn0SeenKeys: [], isEditPrompt: false, localDocumentTask: false, editTargetFiles: [], preEditInvocations: 0,
        editedInPrompt: false, exploreGuardEmitted: false, exploreGuardStage: 0,
        editedFilesInPrompt: [],
    });
    setTransientWeakScore(agyState, 0);
}

function beginLocalDocumentTask(agyState, workspaceDirs, rawPrompt, input) {
    if (!isLocalDocumentTask(rawPrompt) || input?.mode === 'plan' || input?.planMode
        || agyState.orchestratorPhase || agyState.isReadOnlySubagent || isReadOnlySubagentInput(input, rawPrompt)) return false;
    resetPromptState(agyState);
    setIndexedWorkspaces(agyState, workspaceDirs.filter((dir) => existsSync(contextDirFor(dir))));
    agyState.localDocumentTask = true;
    agyState._capsuleEmittedForTurn = false;
    return true;
}

export function appendScopedLearningHints(txt, targetDirs, targetFiles, hits) {
    if (!hits?.length) return txt;
    const targetSymbols = [...new Set(hits.map((h) => String(h.name ?? h.symbol ?? '').trim()).filter(Boolean))];
    const learningRows = [];
    for (const dir of targetDirs) {
        if (learningRows.length >= 2) break;
        const found = queryMatchingLearnings(contextDirFor(dir), { files: targetFiles, symbols: targetSymbols, limit: 2 - learningRows.length });
        for (const row of found) learningRows.push(row);
    }
    const hints = formatLearningHints(learningRows);
    return hints ? `${txt}\n${hints}` : txt;
}

function resolveTurn0QueryContext(indexedDirs, rawPrompt, input, agyState, hostKind, opts, workspaceCfg) {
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
    const cfg = workspaceCfg && targetDirs[0] === indexedDirs[0] ? workspaceCfg : resolveHookMiddlewareCfg(targetDirs[0], opts);
    const isPlanMode = Boolean(isPlanSlash || (!isReadOnlySub && (input?.mode === 'plan' || input?.planMode === true || (isOrchestratorInput(input, agyState) && agyState.orchestratorPhase !== 'execute'))));
    if (isPlanMode && !agyState.orchestratorPhase) agyState.orchestratorPhase = 'plan';
    const isPureReadOnly = Boolean((READ_ONLY_SLASH_RE.test(trimmed) && !isPlanSlash) || (isReadOnlySub && !isPlanSlash));
    const budgetTier = resolveBudgetTier(input, { qualityProfile: cfg.qualityProfile });
    const likelyEditSession = !isPureReadOnly && !isPlanMode && isLikelyEditSessionPrompt(trimmed, { forceReadOnly: isPureReadOnly, planMode: isPlanMode });
    const distilled = stripSubagentBoilerplate(rawPrompt);
    const narrowPrompt = !isPlanMode && isNarrowPrompt(distilled);
    const queryOpts = {
        forceReadOnly: isPureReadOnly, budgetTier, narrowPrompt,
        planMode: isPlanMode, antiDoublePay: cfg.antiDoublePayTurn0, qualityProfile: cfg.qualityProfile,
    };
    return { targetDirs, cfg, isReadOnlySub, isPlanMode, isPureReadOnly, budgetTier, likelyEditSession, distilled, narrowPrompt, queryOpts };
}

export function runSharedTurn0Query({ indexedDirs, rawPrompt, input, agyState, hostKind = 'agy', deferSeenRecord = false, opts = {}, workspaceCfg }) {
    resetPromptState(agyState);
    if (!indexedDirs.length || !rawPrompt || isSyntheticOrMetaPrompt(rawPrompt) || isConversationalOrMetaSlashPrompt(rawPrompt) || isGreenfieldNewFilePrompt(rawPrompt)) return null;
    const qCtx = resolveTurn0QueryContext(indexedDirs, rawPrompt, input, agyState, hostKind, opts, workspaceCfg);
    if (!qCtx) return null;
    const { targetDirs, cfg, isReadOnlySub, isPlanMode, isPureReadOnly, budgetTier, likelyEditSession, distilled, narrowPrompt, queryOpts } = qCtx;
    const askRaw = targetDirs.length > 1
        ? queryMultiWorkspaceContext(targetDirs, distilled, queryOpts)
        : queryPromptContext(targetDirs[0], distilled, queryOpts);
    if (!askRaw) { agyState.isEditPrompt = likelyEditSession; return null; }
    // Without a named file or symbol the matches are guesses, so point Claude at them and leave the source out.
    if (hostKind === 'claude' && askRaw.hits && !namesCode(rawPrompt)) askRaw.hits = askRaw.hits.map((hit) => ({ ...hit, code: undefined }));
    const checked = new Set();
    const { ask } = applySeenSpansFilter(askRaw, agyState.seenSpans, '', (key) => {
        if (checked.has(key)) return;
        checked.add(key);
        invalidateSpanIfModified(agyState, key, indexedDirs);
    });
    const isEditTurn = Boolean(ask.isEditPrompt || ask.editEnvelope);
    const promptTurnCount = (agyState.promptTurnCount ?? 0) + 1;
    agyState.promptTurnCount = promptTurnCount;
    const targetPool = ask.hits?.length ? ask.hits : (ask.candidateMap ?? []);
    const targetFiles = [...new Set(targetPool.map((h) => String(h.pointer ?? '').split(':')[0]).filter(Boolean))].slice(0, 3);
    if (cfg.turn2Starvation && promptTurnCount >= 2 && ask.hits?.length > 0 && ask.hits.every((h) => h.alreadySeen)) {
        agyState.isEditPrompt = Boolean(!isPureReadOnly && (isEditTurn || likelyEditSession));
        return null;
    }
    const isFollowUpTurn = promptTurnCount >= 2;
    if (isFollowUpTurn && Array.isArray(ask.coEditPointers) && ask.coEditPointers.length && agyState?.seenSpans) {
        ask.coEditPointers = ask.coEditPointers.filter((ptr) => {
            const f = String(ptr || '').replace(/\s+(?:\[[^\]]+\]|\([^)]+\))$/, '').split(':')[0].trim();
            return !f || !agyState.seenSpans[f]?.length;
        });
    }
    const coupledRevCandidates = [];
    if (Array.isArray(ask.coupledArtifacts) && ask.coupledArtifacts.length && agyState && typeof agyState === 'object') {
        const revs = agyState.deliveredCoupledRevs && typeof agyState.deliveredCoupledRevs === 'object' ? agyState.deliveredCoupledRevs : (agyState.deliveredCoupledRevs = {});
        const labelToDir = targetDirs.length > 1
            ? new Map(targetDirs.map((d) => [labelPrefixForRepo(targetDirs, d), d]))
            : null;
        const resolveCoupledKeyAndRev = (rawPath) => {
            if (!rawPath) return null;
            let matchedDir = targetDirs[0] || '';
            let relPath = String(rawPath);
            if (labelToDir) {
                for (const [pfx, dir] of labelToDir.entries()) {
                    if (pfx && relPath.startsWith(pfx)) {
                        matchedDir = dir;
                        relPath = relPath.slice(pfx.length);
                        break;
                    }
                }
            }
            if (!matchedDir || !relPath) return null;
            const key = `${resolve(matchedDir)}::${relPath}`;
            let rev = '0';
            try { const st = statSync(join(matchedDir, relPath)); rev = `${Math.trunc(st.mtimeMs)}:${st.size}`; } catch { /* non-fatal */ }
            return { key, rev, path: rawPath };
        };
        if (isFollowUpTurn) {
            ask.coupledArtifacts = ask.coupledArtifacts.filter((c) => {
                const info = resolveCoupledKeyAndRev(c?.path);
                if (!info) return false;
                return revs[info.key] !== info.rev;
            });
        }
        for (const c of ask.coupledArtifacts) {
            const info = resolveCoupledKeyAndRev(c?.path);
            if (info) coupledRevCandidates.push(info);
        }
    }
    const isHigh = budgetTier === 'high';
    const maxInlineTotalBytes = isHigh ? 2800 : (budgetTier === 'compact' ? 2000 : 2400);
    const useLeanTurn0 = opts.leanTurn0 !== undefined ? opts.leanTurn0 !== false : !isHigh;
    let txt = relevantRetrieval(ask, agyState, (budgetTier === 'compact' || narrowPrompt) ? 3 : 4, {
        leanTurn0: useLeanTurn0, maxInlineTotalBytes, isFollowUpTurn,
        suppressNudge: isPureReadOnly || budgetTier === 'compact', planMode: isPlanMode,
        budgetTier, narrowPrompt, prompt: distilled,
    });
    if (isReadOnlySub && txt) txt = stripCliNudges(txt);
    agyState.isEditPrompt = Boolean(!isPureReadOnly && (isEditTurn || likelyEditSession));
    agyState.editTargetFiles = targetFiles;
    if (!txt || txt.startsWith('[plexer] no strong match for this prompt')) {
        if (typeof ask.coverageStrong === 'number') {
            setTransientWeakScore(agyState, ask.coverageStrong);
        }
        return txt || null;
    }
    txt = appendScopedLearningHints(txt, targetDirs, targetFiles, ask.hits);
    const fitted = fitTurnContext(agyState, txt, ephemeralFitBudget(cfg, isHigh));
    if (!deferSeenRecord) recordTurn0Spans(agyState, fitted, indexedDirs);
    if (coupledRevCandidates.length && fitted && agyState && typeof agyState === 'object') {
        const revs = agyState.deliveredCoupledRevs && typeof agyState.deliveredCoupledRevs === 'object' ? agyState.deliveredCoupledRevs : (agyState.deliveredCoupledRevs = {});
        for (const info of coupledRevCandidates) {
            if (fitted.includes(info.path)) revs[info.key] = info.rev;
        }
        const keys = Object.keys(revs);
        if (keys.length > 64) {
            for (const oldKey of keys.slice(0, keys.length - 64)) delete revs[oldKey];
        }
    }
    agyState.turn0Matched = true;
    if (!isReadOnlySub && ask.hits?.length) recordWorkingSetFocus(agyState, targetFiles, ask.hits);
    return fitted;
}

function applyAgyMidLoop(agyState, indexedDirs, messages, opts, cfg) {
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
    const isTechnicalPrompt = !isGrill && !NON_REPO_PROSE_RE.test(stripped) && !isLocalDocumentTask(stripped)
        && stripped.length >= 40 && REPO_REF_RE.test(stripped)
        && (isEdit || /\b(?:trace|flow|pipeline|bundle|plugin|route|handler|module|bug|crash|fix|fail|error|investigate|analyze|explain|how\s+does)\b/i.test(stripped));
    const eligible = isSlash
        || (isGrill && EXPLORATORY_REPO_INTENT_RE.test(stripped) && (REPO_REF_RE.test(stripped) || /\bhere\b/i.test(stripped)))
        || (!isGrill && !NON_REPO_PROSE_RE.test(stripped) && stripped.length >= 25 && EXPLORATORY_REPO_INTENT_RE.test(stripped) && (REPO_REF_RE.test(stripped) || isEdit))
        || isTechnicalPrompt;
    if (!eligible) return null;
    try {
        const dossier = getOrBuildRepoDossier(root);
        const minFiles = (isSlash || isGrill) ? 1 : (isTechnicalPrompt && !EXPLORATORY_REPO_INTENT_RE.test(stripped) ? 50 : 15);
        if (!(dossier?.files > 0) || dossier.files < minFiles) return null;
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

function setIndexedWorkspaces(agyState, indexedDirs) {
    const roots = indexedDirs.map((d) => resolve(d));
    const previous = agyState.workspaceIndexedDirs;
    if (previous?.length && previous.every((dir) => !roots.includes(dir))) {
        resetSessionForCompaction(agyState);
        agyState.lastTouchedPath = null;
        agyState.lastEditedFile = null;
        agyState.pendingBlastRadius = null;
        agyState.pendingLspFiles = [];
        agyState.editedFilesInSession = [];
        agyState.editedFilesInPrompt = [];
        agyState.promptTurnCount = 0;
    }
    if (previous?.some((dir) => !roots.includes(dir))) {
        agyState.workingSet = null;
        agyState.postCompactAnchorFiles = [];
        agyState.postCompactWorkingSetReady = false;
    }
    agyState.workspaceIndexedDirs = roots;
}

function currentWorkingSetAnchor(state, dirs, verified) {
    const ws = state.workingSet;
    const files = ws?.focus?.files ?? ws?.editedFiles;
    if (!files?.length || !dirs.length) return formatWorkingSetAnchor(state);
    const labels = dirs.length > 1 ? buildUniqueRepoLabels(dirs) : [];
    const symbols = ws.focus?.symbols ?? ws.symbols ?? [];
    const current = [];
    const names = new Set();
    for (const file of files) {
        const normalized = normalizeRelFile(file);
        const matches = [];
        for (const [index, root] of dirs.entries()) {
            const prefix = labels[index] && labels[index] + '/';
            const rel = prefix && normalized.startsWith(prefix) ? normalized.slice(prefix.length) : normalized;
            const path = resolve(root, rel);
            const stat = tryStatSync(path);
            if (stat?.isFile() && isWithinRoot(path, root)) matches.push({ root, rel, stat });
        }
        if (matches.length !== 1) continue;
        const { root, rel, stat } = matches[0];
        invalidateSpanIfModified(state, file, stat);
        current.push(file);
        if (!symbols.length || !verified?.has(root)) continue;
        for (const node of loadGraphFileNodes(root, rel)) {
            if (node.name && !isFileLikeNode(node)) names.add(node.name);
        }
    }
    const valid = symbols.filter((symbol) => names.has(symbol));
    const workingSet = ws.focus ? { ...ws, focus: { files: current, symbols: valid } } : { ...ws, editedFiles: current, symbols: valid };
    return formatWorkingSetAnchor({ ...state, workingSet });
}

function consumePostCompactAnchor(agyState, indexedDirs, input, opts, verified) {
    const rawAnchors = Array.isArray(agyState?.postCompactAnchorFiles) ? agyState.postCompactAnchorFiles.splice(0, 3) : [];
    if (agyState) agyState.postCompactAnchorFiles = [];
    const wsAnchor = agyState?.postCompactWorkingSetReady ? currentWorkingSetAnchor(agyState, indexedDirs, verified) : null;
    if (agyState) agyState.postCompactWorkingSetReady = false;
    if ((!rawAnchors.length && !wsAnchor) || !indexedDirs.length || agyState?.isReadOnlySubagent || isReadOnlySubagentInput(input, agyState?.lastUserPrompt || '')) return null;
    if (agyState?.lastUserStep >= 0 && agyState.lastCompactAnchorUserStep === agyState.lastUserStep) return null;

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
            if (!candRel || !verified?.has(wsDir)) continue;
            let graph = null;
            try { graph = typeof opts?.getGraph === 'function' ? opts.getGraph(wsDir) : loadGraphCached(contextDirFor(wsDir)); } catch { /* ignore */ }
            const fileNode = graph?._nodesByPath?.get(candRel)?.find(isFileLikeNode)
                ?? graph?.nodes?.find((n) => isFileLikeNode(n) && n.path === candRel);
            if (!fileNode?.path) continue;
            const relNorm = normalizeRelFile(fileNode.path);
            const prefixedKey = normalizeRelFile(`${prefix}${relNorm}`);
            if (seenKeys.has(prefixedKey)) break;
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
    const eligible = !isNewPrompt && !hasPendingPlanHandoff && !agyState.editedInPrompt
        && !agyState.isReadOnlySubagent && (agyState.isEditPrompt || agyState.turn0Matched);
    const cfg = eligible ? resolveHookMiddlewareCfg(workspaceDirs[0] || null, opts) : null;
    if (!cfg?.exploreGuard) {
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
        && agyState.turn0Delivered !== false
        && (agyState.isEditPrompt || isQaTurn) && !agyState.editedInPrompt && curGuardStage < ((inPlanPhase || isQaTurn) ? 1 : 2),
    );
    const trackExploreGuard = Boolean(maybeExploreGuard && workspaceDirs.some((d) => !isIsolatedBenchDir(d, opts.envFlags) && existsSync(contextDirFor(d))));
    const editStage1At = cfg.exploreEditStage1At ?? 4;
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

// Until the workspace is verified, only point at exact names in unchanged
// files. A fresh body alone cannot validate cached names, spans or callers.
function pendingIndexHint(root, prompt) {
    if (isConversationalOrMetaSlashPrompt(prompt)
        || isGreenfieldNewFilePrompt(prompt) || isSyntheticOrMetaPrompt(prompt)) return null;
    const names = new Set();
    for (const [name] of prompt.matchAll(/\b[A-Za-z_][A-Za-z0-9_]{2,100}\b/g)) {
        if (/[a-z][A-Z]|\w_\w/.test(name)) names.add(name);
        if (names.size >= 6) break;
    }
    if (!names.size) return null;
    try {
        const outDir = contextDirFor(root);
        if (hasIncompatibleExtractor(outDir)) return null;
        const store = openSqliteStore(outDir, { create: false, readOnly: true });
        if (!store) return null;
        const lookup = prepareStmt(store, `SELECT n.path, n.name, f.content_hash
            FROM graph_nodes n JOIN files f ON n.path = f.path
            WHERE lower(n.name) = lower(?) LIMIT 2`);
        for (const name of names) {
            const rows = lookup.all(name);
            if (rows.length !== 1 || rows[0].name !== name) continue;
            const row = rows[0];
            const path = resolve(root, row.path);
            const stat = tryStatSync(path);
            if (!stat?.isFile() || stat.size > 1024 * 1024 || !isWithinRoot(path, root)) continue;
            if (contentHash(readFileSync(path, 'utf8')) === row.content_hash) {
                return `[plexer] ${name} · ${row.path} (file verified, index pending). Check references on disk.`;
            }
        }
    } catch { /* The index may be rebuilding. */ }
    return null;
}

/** Explore answers a behavior question outright. When the match is doubtful, ranked pointers are the safer context. */
function answerBehaviorQuestion(agyState, dir, rawPrompt) {
    const question = behaviorQuestion(rawPrompt);
    if (!question) return null;
    const result = explore(dir, question);
    if (!result.ok || (result.mode === 'flow' && !result.confident)) return null;
    resetPromptState(agyState);
    agyState.promptTurnCount = (agyState.promptTurnCount ?? 0) + 1;
    agyState.turn0Matched = true;
    const files = [...new Set(result.symbols.map((s) => s.file))].slice(0, 3);
    recordWorkingSetFocus(agyState, files, result.symbols.slice(0, 3).map((s) => ({ kind: 'symbol', title: s.name })));
    return result.text.replace(/^# explore: .*\n/, '[plexer] `plexer explore` already ran on this question. The lines below are current source, so treat them as read. For more, run `plexer explore "<symbols>"`.\n').trimEnd();
}

/** Adds recent failures, alerts, and edits: this session's after a compaction, otherwise only another session's. */
function appendWorkingCapsule(agyState, dir, messages, opts, postCompact) {
    if (!opts?.workingCapsule?.formatCapsule || !dir || agyState._capsuleEmittedForTurn) return;
    try {
        const capsule = opts.workingCapsule.formatCapsule(dir, { forSessionId: opts.sessionId || null, postCompact, maxBytes: 1200 });
        if (!capsule) return;
        messages.push(capsule);
        agyState._capsuleEmittedForTurn = true;
    } catch { /* non-fatal */ }
}

function appendTurn0Messages(agyState, indexedDirs, messages, { rawPrompt, input, hostKind, cfg, opts, verified, onMiss = null }) {
    const isReadOnlySub = Boolean(agyState.isReadOnlySubagent || isReadOnlySubagentInput(input, rawPrompt));
    if (isReadOnlySub) {
        agyState.isReadOnlySubagent = true;
        const ext = filterDirsForExternalSubagentPrompt(rawPrompt, indexedDirs);
        if (ext.hasExternalPaths && !ext.matchingDirs.length) {
            resetPromptState(agyState);
            return;
        }
    }
    if (hostKind === 'claude' && !describesCode(rawPrompt)) {
        resetPromptState(agyState);
        // A compaction drops what Claude had read, so restate the work in progress on the next message from the user.
        const anchor = !isAppMessage(rawPrompt) && consumePostCompactAnchor(agyState, indexedDirs, input, opts, verified);
        if (!anchor) return;
        messages.push(anchor);
        appendWorkingCapsule(agyState, indexedDirs[0], messages, opts, true);
        return;
    }
    if (!isReadOnlySub && FOLLOW_UP_RE.test(rawPrompt.trim())) {
        resetPromptState(agyState);
        const focus = indexedDirs.length && resolveHostSessionId(input, opts.envFlags) !== 'default' && currentWorkingSetAnchor(agyState, indexedDirs, verified);
        if (focus) {
            agyState.postCompactWorkingSetReady = false;
            agyState.postCompactAnchorFiles = [];
            messages.push(focus);
        } else {
            const anchor = consumePostCompactAnchor(agyState, indexedDirs, input, opts, verified);
            if (anchor) messages.push(anchor);
        }
        return;
    }
    const name = !isReadOnlySub && indexedDirs.length === 1 && !agyState.orchestratorPhase
        && !input?.planMode && input?.mode !== 'plan' && definitionLookupName(rawPrompt);
    if (name) {
        const root = indexedDirs[0];
        resetPromptState(agyState);
        if (!verified?.has(root)) return;
        const graph = opts.getGraph ? opts.getGraph(root) : loadGraphCached(contextDirFor(root));
        const hit = uniqueDefinitionLocation(root, graph, name);
        if (hit) {
            recordWorkingSetFocus(agyState, [hit.file], [{ kind: 'symbol', title: hit.name }]);
            messages.push(`[plexer] ${hit.kind} ${hit.name} · ${hit.pointer}`);
            return;
        }
    }
    let queryDirs = indexedDirs;
    if (verified && indexedDirs.some((dir) => !verified.has(dir))) {
        const verifiedDirs = indexedDirs.filter((dir) => verified.has(dir));
        const unverifiedDirs = indexedDirs.filter((dir) => !verified.has(dir));
        const targetsUnverified = unverifiedDirs.some((dir) => rawPrompt.includes(basename(dir)));
        if (verifiedDirs.length === 0 || targetsUnverified) {
            resetPromptState(agyState);
            const hintDir = unverifiedDirs.length === 1 ? unverifiedDirs[0] : (indexedDirs.length === 1 ? indexedDirs[0] : null);
            const hint = hintDir && pendingIndexHint(hintDir, rawPrompt);
            if (hint) messages.push(hint);
            return;
        }
        queryDirs = verifiedDirs;
    }
    const flow = hostKind === 'claude' && queryDirs.length === 1 ? answerBehaviorQuestion(agyState, queryDirs[0], rawPrompt) : null;
    const txt = flow ?? runSharedTurn0Query({ indexedDirs: queryDirs, rawPrompt, input, agyState, hostKind, deferSeenRecord: true, opts, workspaceCfg: cfg });
    const terse = shouldEmitTerseDirective(rawPrompt, txt, agyState, cfg) && getTerseDirective(cfg);
    const isRichFit = resolveBudgetTier(input, { qualityProfile: cfg?.qualityProfile }) === 'high';
    if (txt) {
        const dossierLine = maybeBuildTurn0DossierHint(queryDirs[0], agyState, cfg);
        // Keep static guidance ahead of variable evidence without displacing
        // pending notices or truncating retrieved spans.
        if ((hostKind === 'claude' || hostKind === 'codex' || hostKind === 'agy') && !messages.length && terse
            && Buffer.byteLength(txt) + Buffer.byteLength(terse) + Buffer.byteLength(dossierLine || '') + 4 <= ephemeralFitBudget(cfg, isRichFit)) {
            messages.push(terse);
            agyState.terseEmitted = true;
        }
        messages.push(txt);
        if (dossierLine) messages.push(dossierLine);
    } else {
        const expMap = maybeBuildExploratoryRepoMap(rawPrompt, queryDirs, agyState, input, cfg);
        if (expMap) messages.push(expMap);
        onMiss?.();
    }
    if (terse && !agyState.terseEmitted) {
        messages.push(terse);
        agyState.terseEmitted = true;
    }
    const anchorMsg = consumePostCompactAnchor(agyState, indexedDirs, input, opts, verified);
    if (anchorMsg) messages.push(anchorMsg);
    const suppressCapsule = Boolean(
        !txt
        && (isTrivialDocOrLocalEditPrompt(rawPrompt, true) || isGreenfieldNewFilePrompt(rawPrompt)
            || hasNegativeRepoAccessConstraint(rawPrompt) || isConversationalOrMetaSlashPrompt(rawPrompt)
            || isBroadMultiFileAuditPrompt(rawPrompt)),
    );
    if (!suppressCapsule) appendWorkingCapsule(agyState, queryDirs[0], messages, opts, Boolean(opts._compacted || anchorMsg));
}

export async function handleAgySessionStart(input, opts = {}) {
    if (isEarlyIsolatedBenchCall(input, opts)) return emitHookPayload('{}\n', opts);
    try { if (!opts.sessionStore) pruneStaleAgySessions(); } catch { /* best-effort */ }
    const { agyState, dir } = loadAgyContext(input, { ...opts, skipTranscriptParse: true });
    for (const wsDir of activeWorkspaceDirs(input, agyState, dir, opts)) {
        if (isIsolatedBenchDir(wsDir, opts.envFlags)) continue;
        const outDir = contextDirFor(wsDir);
        if (!existsSync(outDir) && !hasPlexerIndex(wsDir) && !isAutoBuildableRepo(wsDir)) continue;
        try { if (existsSync(outDir) && resolveHookMiddlewareCfg(wsDir, opts).dossier) getOrBuildRepoDossier(wsDir); } catch { /* non-fatal */ }
        if (typeof opts.scheduleRefresh === 'function') opts.scheduleRefresh(wsDir);
        else triggerBackgroundSync(wsDir);
    }
    return emitHookPayload('{}\n', opts);
}

function consumeCompactionState(agyState, input) {
    const compacted = detectCompactionReset(agyState, input, { captureAnchors: capturePreCompactionTargets, resetProcessedPrompt: true }) || Boolean(agyState?._justCompacted);
    if (agyState && typeof agyState === 'object') {
        agyState._justCompacted = false;
        if (compacted) { agyState.readSnapshots = {}; agyState.readTurn = 0; agyState._capsuleEmittedForTurn = false; agyState.terseEmitted = false; }
    }
    return compacted;
}

function updateAgyPromptState(input, agyState) {
    const directPrompt = (typeof input?.prompt === 'string' && input.prompt.trim()) ? input.prompt
        : (typeof input?.lastUserInput === 'string' && input.lastUserInput.trim() ? input.lastUserInput : null);
    if (directPrompt) {
        if (typeof input?.prompt === 'string' && input.prompt.trim() && !/\[Message\]/i.test(directPrompt)) agyState.hasDirectUserInput = true;
        extractMetadataContext(directPrompt, agyState);
        if (/\[plan review(?:\s+due)?\]/i.test(directPrompt)) agyState.orchestratorPhase = 'plan';
        const cleaned = stripUserRequestTags(directPrompt);
        if (cleaned) {
            agyState.lastUserPrompt = cleaned;
            extractPathsFromText(cleaned, agyState);
        }
    }
    const curModel = String(input?.modelName ?? '').trim();
    if (curModel) agyState.lastObservedModel = curModel;
    if (/orchestrator/i.test(curModel)) { agyState.isOrchestratorModel = true; agyState.orchestratorExplicitlyDisabled = false; }
    return curModel;
}

function appendAgyOrientations(agyState, input, indexedDirs, messages, { rawPrompt, isNewPrompt, hadPendingBlast, hasPendingPlanHandoff }) {
    const oriented = Boolean(agyState.turn0Matched || PLAN_APPROVAL_RE.test(rawPrompt));
    const handoff = isNewPrompt && (hadPendingBlast || hasPendingPlanHandoff);
    const ext = handoff && !oriented && agyState.isReadOnlySubagent && filterDirsForExternalSubagentPrompt(rawPrompt, indexedDirs);
    const orients = collectMissingOrientations(indexedDirs, agyState, {
        isReadOnly: isReadOnlyTurnInput(input, rawPrompt),
        skipEmit: Boolean(oriented || !handoff || (ext && ext.hasExternalPaths && !ext.matchingDirs.length)),
        markOrientedOnSkip: oriented,
    });
    if (orients.length > 0) messages.unshift(...orients);
}

export async function handleAgyPreInvocation(input, opts = {}) {
    if (isEarlyIsolatedBenchCall(input, opts)) return emitHookPayload('{}\n', opts);
    const { sid, agyState, dir } = loadAgyContext(input, opts);
    const compacted = consumeCompactionState(agyState, input);
    const forkSeeded = seedForkedSwarmSession(sid, agyState, opts);
    const curModel = updateAgyPromptState(input, agyState);
    const workspaceDirs = activeWorkspaceDirs(input, agyState, dir, opts);
    if (isIsolatedBenchDir(dir, opts.envFlags) || workspaceDirs.some((d) => isIsolatedBenchDir(d, opts.envFlags))) return emitHookPayload('{}\n', opts);

    const rawPrompt = String(agyState.lastUserPrompt ?? '').trim();
    const prompt = normalizePromptKey(rawPrompt);
    const promptKey = prompt && `sha256:${contentHash(prompt)}`;
    const changed = promptKey !== agyState.lastProcessedPrompt && prompt !== agyState.lastProcessedPrompt;
    const isNewPrompt = Boolean(prompt && (changed || (typeof agyState.lastUserStep === 'number' && agyState.lastUserStep !== agyState.lastProcessedStep)));
    if (forbidsRepoReads(rawPrompt)) {
        if (isNewPrompt) {
            resetPromptState(agyState);
            agyState.lastProcessedPrompt = promptKey;
            agyState.lastProcessedStep = agyState.lastUserStep;
            saveAgyContext(sid, agyState, opts);
        }
        return emitHookPayload('{}\n', opts);
    }
    const isReadOnlySubNow = isReadOnlySubagentInput(input, rawPrompt);
    if (isReadOnlySubNow) { agyState.isReadOnlySubagent = true; agyState.isEditPrompt = false; }
    else if (isNewPrompt) agyState.isReadOnlySubagent = false;
    syncAgyOrchestratorInvocationState(agyState, input, rawPrompt, isNewPrompt, curModel);

    const hasPendingPlanHandoff = canEmitPendingPlanHandoff(agyState, rawPrompt, isNewPrompt);
    const needsContext = needsPendingContext(agyState, hasPendingPlanHandoff, opts);
    const hasPendingWork = needsContext || agyState.pendingAdvisory || agyState.pendingBlastRadius;
    if (!needsContext && (isNewPrompt ? beginLocalDocumentTask(agyState, workspaceDirs, rawPrompt, input) : agyState.localDocumentTask)) {
        if (isNewPrompt) {
            agyState.lastProcessedPrompt = promptKey;
            agyState.lastProcessedStep = agyState.lastUserStep;
        }
        const notice = takePendingNotices(agyState).join('\n\n');
        if (notice || isNewPrompt || compacted || forkSeeded || agyState._dirtyTranscriptOffset) saveAgyContext(sid, agyState, opts);
        const payload = notice ? { injectSteps: [{ systemMessage: { systemMessage: fitTurnContext(agyState, notice, ephemeralFitBudget()) } }] } : {};
        return emitHookPayload(JSON.stringify(payload) + '\n', opts);
    }
    const guard = evaluateAgyExploreGuard(agyState, input, rawPrompt, workspaceDirs, isNewPrompt, hasPendingPlanHandoff, opts);
    const sessionOrientedInMem = !isNewPrompt && workspaceDirs.every((d) => isIsolatedBenchDir(d, opts.envFlags) || Boolean(agyState.orientedDirs?.includes(resolve(d)) || agyState.orientedRepos?.[resolve(d)]));
    if (!isNewPrompt && !hasPendingWork && !guard.maybeExploreGuard && sessionOrientedInMem) {
        if (compacted || forkSeeded || agyState._dirtyTranscriptOffset) saveAgyContext(sid, agyState, opts);
        return emitHookPayload('{}\n', opts);
    }
    if (guard.trackExploreGuard) agyState.preEditInvocations = (agyState.preEditInvocations ?? 0) + 1;
    const exploreGuardStageDue = guard.computeStageDue();
    const needsColdBuild = !isNewPrompt && workspaceDirs.some((d) => !isIsolatedBenchDir(d, opts.envFlags) && !sqliteHasGraph(contextDirFor(d)) && !existsSync(wiringPath(contextDirFor(d))) && (existsSync(contextDirFor(d)) || hasPlexerIndex(d) || isAutoBuildableRepo(d)));
    if (!isNewPrompt && !hasPendingWork && !exploreGuardStageDue && (sessionOrientedInMem || !needsColdBuild)) {
        if (compacted || forkSeeded || guard.trackExploreGuard || agyState._dirtyTranscriptOffset) saveAgyContext(sid, agyState, opts);
        return emitHookPayload('{}\n', opts);
    }

    const needsRefresh = isNewPrompt || needsColdBuild || agyState.postCompactWorkingSetReady || agyState.postCompactAnchorFiles?.length;
    const verified = needsRefresh ? await refreshWorkspaceDirs(workspaceDirs, { ...opts, prompt: rawPrompt }) : null;
    const indexedDirs = workspaceDirs.filter((d) => !isIsolatedBenchDir(d, opts.envFlags) && existsSync(contextDirFor(d)));
    if (indexedDirs.length) setIndexedWorkspaces(agyState, indexedDirs);
    const cfg = resolveHookMiddlewareCfg(indexedDirs[0] || null, opts);
    if (dir && indexedDirs.length > 0) writeAgyLastRepo(dir);
    const hadPendingBlast = Boolean(agyState.pendingBlastRadius);
    const messages = collectPendingMessages(agyState, { isNewPrompt, rawPrompt, input, workspaceDirs, opts });
    if (isNewPrompt) {
        agyState.lastProcessedPrompt = promptKey;
        agyState.lastProcessedStep = agyState.lastUserStep;
        agyState._capsuleEmittedForTurn = false;
        appendTurn0Messages(agyState, indexedDirs, messages, {
            rawPrompt, input, hostKind: 'agy', cfg, verified, opts: compacted ? { ...opts, _compacted: true } : opts,
            onMiss: () => applyAgyMidLoop(agyState, indexedDirs, messages, opts, cfg),
        });
    } else {
        applyAgyMidLoop(agyState, indexedDirs, messages, opts, cfg);
        const midTurnAnchor = consumePostCompactAnchor(agyState, indexedDirs, input, opts, verified);
        if (midTurnAnchor) messages.push(midTurnAnchor);
    }
    if (exploreGuardStageDue && !agyState.isReadOnlySubagent) messages.push(formatExploreGuardMessage(agyState, guard, exploreGuardStageDue, input));

    appendAgyOrientations(agyState, input, indexedDirs, messages, {
        rawPrompt, isNewPrompt, hadPendingBlast, hasPendingPlanHandoff,
    });
    const maxChars = ephemeralFitBudget(cfg, resolveBudgetTier(input, { qualityProfile: cfg?.qualityProfile }) === 'high');
    const ephMsg = messages.length > 0 ? fitTurnContext(agyState, messages.join('\n\n'), maxChars) : '';
    if (agyState.turn0Matched && ephMsg && isNewPrompt) {
        recordTurn0Spans(agyState, ephMsg, indexedDirs);
        agyState.turn0EmitStep = typeof agyState.lastUserStep === 'number' ? agyState.lastUserStep : -1;
        agyState.turn0Delivered = (input?.transcriptPath && !opts.sessionStore) ? 'pending' : true;
    }
    saveAgyContext(sid, agyState, opts);
    if (!messages.length) return emitHookPayload('{}\n', opts);
    return emitHookPayload(`${JSON.stringify({ injectSteps: [{ systemMessage: { systemMessage: ephMsg } }] })}\n`, opts);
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
    await refreshWorkspaceDirs([root], { ...opts, detachColdBuild: typeof opts.coldBuild === 'function' });
    return emitHookPayload('', opts);
}

export async function handlePreCompactHook(input, opts = {}) {
    if (isEarlyIsolatedBenchCall(input, opts)) return emitHookPayload('{}\n', opts);
    const sid = resolveHostSessionId(input, opts.envFlags);
    const agyState = readEngineSession(sid, opts);
    capturePreCompactionTargets(agyState);
    if (agyState.workingSet || agyState.pendingContractChecks?.length || agyState.pendingDriftChecks?.length || agyState.postCompactAnchorFiles?.length > 0) agyState.postCompactWorkingSetReady = true;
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
        const parsed = parseJsonc(readFileSync(wsFile, 'utf8'));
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
        const children = expandWorkspaceMetaChildren(baseDir);
        for (const childAbs of children) addDir(childAbs);
        return children.length > 0;
    };

    const hasChildren = addWorkspaceJsonChildren(root) || (rawDir && resolve(rawDir) !== resolve(root) && addWorkspaceJsonChildren(rawDir));
    if (!hasChildren || sqliteHasGraph(contextDirFor(root)) || existsSync(wiringPath(contextDirFor(root)))) {
        addDir(root);
    }

    for (const d of activeWorkspaceDirs(input, agyState, null, opts)) addDir(d);

    const envRaw = opts?.envFlags ? opts.envFlags.antigravityWorkspacePaths : process.env.ANTIGRAVITY_WORKSPACE_PATHS;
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
    if (forbidsRepoReads(rawPrompt)) {
        resetPromptState(agyState);
        saveAgyContext(sid, agyState, opts);
        return emitHookPayload(formatHostTurn0Output(hostKind, ''), opts);
    }
    const workspaceDirs = resolveHostTurn0WorkspaceDirs(rawDir, root, input, agyState, opts)
        .filter((d) => !isIsolatedBenchDir(d, opts.envFlags));
    if (!needsPendingContext(agyState, canEmitPendingPlanHandoff(agyState, rawPrompt, true), opts)
        && beginLocalDocumentTask(agyState, workspaceDirs, rawPrompt, input)) {
        const notice = takePendingNotices(agyState).join('\n\n');
        saveAgyContext(sid, agyState, opts);
        return emitHookPayload(formatHostTurn0Output(hostKind, fitTurnContext(agyState, notice, ephemeralFitBudget())), opts);
    }
    const verified = await refreshWorkspaceDirs(workspaceDirs, { ...opts, prompt: rawPrompt });
    const indexedDirs = workspaceDirs.filter((d) => existsSync(contextDirFor(d)) && (sqliteHasGraph(contextDirFor(d)) || existsSync(wiringPath(contextDirFor(d))) || !readWorkspaceMeta(d, contextDirFor(d))));
    if (!indexedDirs.length) {
        if (agyState.turn0Matched || agyState.isEditPrompt || agyState.editedInPrompt || agyState.editTargetFiles?.length || agyState.lastRetrievalText) {
            resetPromptState(agyState);
            saveAgyContext(sid, agyState, opts);
        }
        return emitHookPayload(formatHostTurn0Output(hostKind, ''), opts);
    }
    setIndexedWorkspaces(agyState, indexedDirs);
    agyState._capsuleEmittedForTurn = false;
    const cfg = resolveHookMiddlewareCfg(indexedDirs[0], opts);
    const parts = collectPendingMessages(agyState, { isNewPrompt: true, rawPrompt, input, workspaceDirs: indexedDirs, opts });
    appendTurn0Messages(agyState, indexedDirs, parts, { rawPrompt, input, hostKind, cfg, opts, verified });
    const isHighProfile = resolveBudgetTier(input, { qualityProfile: cfg?.qualityProfile }) === 'high';
    const joined = parts.length > 0 ? fitTurnContext(agyState, parts.join('\n\n'), ephemeralFitBudget(cfg, isHighProfile)) : '';
    agyState.orientedDirs = Array.isArray(agyState.orientedDirs) ? agyState.orientedDirs : [];
    for (const d of indexedDirs) {
        const rootKey = resolve(d);
        if (!agyState.orientedDirs.includes(rootKey) && !agyState.orientedRepos?.[rootKey] && agyState.turn0Matched) agyState.orientedDirs.push(rootKey);
    }
    if (agyState.turn0Matched && joined) recordTurn0Spans(agyState, joined, indexedDirs);
    saveAgyContext(sid, agyState, opts);
    return emitHookPayload(formatHostTurn0Output(hostKind, joined), opts);
}
