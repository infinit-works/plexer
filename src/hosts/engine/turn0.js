import { existsSync } from 'node:fs';
import { isAbsolute, relative, resolve } from 'node:path';
import { incomingEdges, relevantRetrieval } from '../../claude/format.js';
import { queryPromptContext, readOrientation, triggerBackgroundSync } from '../../claude/hooks.js';
import { loadGraphCached } from '../../context/graph-store.js';
import { wiringPath } from '../../context/node-file.js';
import { driftCount, isClean, probeDrift } from '../../graph/fingerprint.js';
import { ensureFreshGraph } from '../../graph/refresh.js';
import { hasPlexerIndex, isAutoBuildableRepo, nearestPlexerRoot } from '../../graph/root.js';
import { readWorkspaceMeta } from '../../graph/workspace-path.js';
import { sqliteHasGraph } from '../../storage/sqlite-store.js';
import { resetSessionForCompaction, writeAgyLastRepo } from '../../agy/session.js';
import { buildUniqueRepoLabels, pickRepoForTargetPath, queryMultiWorkspaceContext } from '../../agy/multi-workspace.js';
import { buildPlanExecutionHandoff } from '../../agy/plan-handoff.js';
import { applySeenSpansFilter, detectCompactionReset, invalidateSpanIfModified, mergeSpan, normalizeRelFile, recordEmittedRetrievalTextSpans, stampSeenMtime } from '../../agy/spans.js';
import { seedForkedSwarmSession } from '../../agy/swarm-sync.js';
import { isReadOnlySubagentInput, stripCliNudges, stripSubagentBoilerplate } from '../../agy/subagent.js';
import { loadMiddlewareConfig } from '../../config/middleware.js';
import { getOrBuildRepoDossier } from '../../context/dossier.js';
import { evaluateCompactionCliffGuard, formatWorkingSetAnchor } from '../../agy/working-set.js';
import { getTerseDirective, shouldEmitTerseDirective } from './prompt/terse.js';
import { isFileLikeNode } from '../../util/fs.js';
import { contextDirFor } from '../../util/paths.js';
import { escapeRegExp } from '../../util/span.js';
import { isExtraHighEffortInput, isFastGeminiModelProfile, isGeminiModelProfile, isHighOrExtraHighEffortInput, isNarrowPrompt, isOrchestratorInput } from './prompt/budget.js';
import { PLAN_SLASH_RE, READ_ONLY_SLASH_RE, isBroadMultiFileAuditPrompt, isLikelyEditSessionPrompt, isSyntheticOrMetaPrompt } from './prompt/intent.js';
import { capturePreCompactionTargets, extractMetadataContext, extractPathsFromText, stripUserRequestTags } from './agy-transcript.js';
import {
    HOST_KINDS, activeWorkspaceDirs, buildMidLoopHint, emitHookPayload, fitAgyEphemeral,
    formatAgyUserMarkdown, isEarlyIsolatedBenchCall, isInteractiveAgyAppInput, isIsolatedBenchDir, labelPrefixForRepo, loadAgyContext,
    normalizePromptKey, pruneStaleAgySessions, readAgyPlanExecuteFlag, readEngineSession, resolveHostProjectDir, resolveHostSessionId, saveAgyContext,
} from './agy-context.js';

const INLINE_REFRESH_BUDGET_MS = 200;
const NAMED_DRIFT_REFRESH_BUDGET_MS = 2500;
const INLINE_REFRESH_MAX_DRIFT_FILES = 3;
const NAMED_DRIFT_MAX_FILES = 50;

function promptMentionsDriftedFile(prompt, drift) {
    if (typeof prompt !== 'string' || !prompt.trim() || !drift) return false;
    const files = [...(drift.changed ?? []), ...(drift.added ?? [])];
    if (files.length === 0) return false;
    for (const raw of files) {
        const rel = String(raw ?? '').replace(/\\/g, '/').replace(/^\.\//, '');
        if (!rel) continue;
        if (prompt.includes(rel)) return true;
        const slash = rel.lastIndexOf('/');
        const base = slash >= 0 ? rel.slice(slash + 1) : rel;
        if (base && base.includes('.')) {
            const re = new RegExp(`(?:^|[\\s\`'"(\\[/])${escapeRegExp(base)}(?:$|[\\s\`'")\\]:,;.?!])`);
            if (re.test(prompt)) return true;
        }
    }
    return false;
}

async function runBoundedInlineRefresh(wsDir, executeLocked, waitMs, opts) {
    let timedOut = false;
    let timer = null;
    const timeoutPromise = new Promise((resolveTimeout) => {
        timer = setTimeout(() => { timedOut = true; resolveTimeout({ timedOut: true }); }, waitMs);
        if (typeof timer.unref === 'function') timer.unref();
    });
    const refreshPromise = Promise.resolve().then(executeLocked);
    refreshPromise.then((fresh) => {
        if (fresh?.refreshed && typeof opts.onGraphRefreshed === 'function') opts.onGraphRefreshed(wsDir);
    }).catch((err) => {
        if (process.env.PLEXER_DEBUG) console.error(`[plexer] inline refresh failed (${err?.message ?? err})`);
    });
    const winner = await Promise.race([refreshPromise, timeoutPromise]);
    if (timer) clearTimeout(timer);
    if ((winner?.timedOut || timedOut) && typeof opts.scheduleRefresh !== 'function') {
        triggerBackgroundSync(wsDir);
    }
}

async function refreshSingleWorkspaceDir(wsDir, budgetMs, opts, scheduleBg) {
    if (isIsolatedBenchDir(wsDir, opts.envFlags)) return;
    const outDir = contextDirFor(wsDir);
    if (!existsSync(outDir) && !hasPlexerIndex(wsDir) && !isAutoBuildableRepo(wsDir)) return;
    const run = () => ensureFreshGraph(wsDir);
    const executeLocked = () => (typeof opts.withRepoLock === 'function' ? opts.withRepoLock(wsDir, run) : run());
    try {
        if (!sqliteHasGraph(outDir) && !existsSync(wiringPath(outDir))) {
            const fresh = await executeLocked();
            if (fresh?.refreshed && typeof opts.onGraphRefreshed === 'function') opts.onGraphRefreshed(wsDir);
            return;
        }
        const drift = typeof opts.probeDrift === 'function' ? opts.probeDrift(wsDir, outDir) : probeDrift(wsDir, outDir);
        const namedDrifted = promptMentionsDriftedFile(opts.prompt, drift);
        if (!namedDrifted && typeof opts.hasInFlightRefresh === 'function' && opts.hasInFlightRefresh(wsDir)) return;
        const maxDriftFiles = namedDrifted ? NAMED_DRIFT_MAX_FILES : INLINE_REFRESH_MAX_DRIFT_FILES;
        if (drift === null || driftCount(drift) > maxDriftFiles) {
            scheduleBg(wsDir);
            return;
        }
        if (isClean(drift)) return;
        const waitMs = namedDrifted ? (opts.namedDriftBudgetMs ?? Math.max(budgetMs, NAMED_DRIFT_REFRESH_BUDGET_MS)) : budgetMs;
        await runBoundedInlineRefresh(wsDir, executeLocked, waitMs, opts);
    } catch (err) {
        if (process.env.PLEXER_DEBUG) console.error(`[plexer] drift refresh failed (${err?.message ?? err})`);
    }
}

export async function refreshWorkspaceDirs(workspaceDirs, opts = {}) {
    const budgetMs = opts.inlineRefreshBudgetMs ?? INLINE_REFRESH_BUDGET_MS;
    const scheduleBg = (wsDir) => {
        if (typeof opts.scheduleRefresh === 'function') opts.scheduleRefresh(wsDir);
        else triggerBackgroundSync(wsDir);
    };
    for (const wsDir of workspaceDirs) {
        await refreshSingleWorkspaceDir(wsDir, budgetMs, opts, scheduleBg);
    }
}

function materializePendingPlanHandoff(agyState, input, workspaceDirs, opts) {
    if (agyState.pendingPlanHandoff || !agyState.pendingPlanText) return;
    const dirs = agyState.pendingPlanWorkspaceDirs?.length ? agyState.pendingPlanWorkspaceDirs : workspaceDirs;
    const highProfile = isHighOrExtraHighEffortInput(input)
        || isHighOrExtraHighEffortInput({ modelName: agyState?.plannerModel })
        || (isOrchestratorInput(input, agyState) && !/(?:^|[-_\s(])(?:low|medium)(?:$|[)\s_-])/i.test(String(input?.modelName ?? agyState?.plannerModel ?? '')));
    const handoff = buildPlanExecutionHandoff(dirs, agyState.pendingPlanText, agyState, {
        getGraph: opts?.getGraph,
        geminiProfile: isGeminiModelProfile(input, 'agy'),
        xhighProfile: isExtraHighEffortInput(input),
        highProfile,
        includeExecuteDirective: true,
    });
    if (!handoff?.text) return;
    agyState.pendingPlanHandoff = handoff.text;
    agyState.pendingPlanSpans = handoff.spans ?? [];
    if (handoff.targetFiles?.length) {
        agyState.planTargetFiles = [...new Set([...(agyState.planTargetFiles ?? []), ...handoff.targetFiles])];
    }
}

function recordPendingPlanSpans(agyState, workspaceDirs) {
    if (!Array.isArray(agyState.pendingPlanSpans)) return;
    agyState.seenSpans = agyState.seenSpans && typeof agyState.seenSpans === 'object' ? agyState.seenSpans : {};
    const spanDirs = agyState.pendingPlanWorkspaceDirs?.length ? agyState.pendingPlanWorkspaceDirs : workspaceDirs;
    for (const sp of agyState.pendingPlanSpans) {
        if (sp?.key) {
            mergeSpan(agyState.seenSpans, sp.key, sp.start, sp.end);
            stampSeenMtime(agyState, sp.key, spanDirs);
        }
    }
}

export function collectPendingMessages(agyState, badgeInfo = null, { isNewPrompt = false, input = null, workspaceDirs = [], opts = {} } = {}) {
    const messages = [];
    if (agyState.pendingAdvisory) {
        messages.push(agyState.pendingAdvisory);
        agyState.pendingAdvisory = null;
    }
    if (agyState.pendingBlastRadius) {
        const firstLine = agyState.pendingBlastRadius.split('\n')[0] || '';
        const m = /blast radius for ([^,]+),/.exec(firstLine);
        if (badgeInfo) badgeInfo.blastFile = m ? m[1].trim() : (agyState.lastTouchedPath || null);
        messages.push(agyState.pendingBlastRadius);
        agyState.pendingBlastRadius = null;
        agyState.lastRetrievalText = null;
    }
    const canEmitPlanHandoff = Boolean(
        (agyState.pendingPlanHandoff || agyState.pendingPlanText)
        && (!agyState.pendingPlanAwaitApproval || isNewPrompt || agyState.orchestratorPhase === 'execute'),
    );
    if (canEmitPlanHandoff) {
        materializePendingPlanHandoff(agyState, input, workspaceDirs, opts);
        if (agyState.pendingPlanHandoff) {
            messages.push(agyState.pendingPlanHandoff);
            recordPendingPlanSpans(agyState, workspaceDirs);
            if (agyState.pendingPlanHash) agyState.lastEmittedPlanHash = agyState.pendingPlanHash;
        }
        agyState.pendingPlanHandoff = null;
        agyState.pendingPlanText = null;
        agyState.pendingPlanHash = null;
        agyState.pendingPlanWorkspaceDirs = [];
        agyState.pendingPlanSpans = [];
        agyState.pendingPlanAwaitApproval = false;
    }
    return messages;
}

export function resetCompactSessionState(_dir, _sid, agyState) {
    resetSessionForCompaction(agyState, { captureAnchors: capturePreCompactionTargets });
}

export function isReadOnlyTurnInput(input, rawPrompt = '') {
    return Boolean(rawPrompt && READ_ONLY_SLASH_RE.test(String(rawPrompt).trim())) || isReadOnlySubagentInput(input, rawPrompt);
}

export function collectMissingOrientations(indexedDirs, agyState, badgeInfo = null, { isReadOnly = false, skipEmit = false, markOrientedOnSkip = true } = {}) {
    const out = [];
    agyState.orientedDirs = Array.isArray(agyState.orientedDirs) ? agyState.orientedDirs : [];
    for (const wsDir of indexedDirs) {
        const key = resolve(wsDir);
        if (agyState.orientedDirs.includes(key) || agyState.orientedRepos?.[key] || readWorkspaceMeta(wsDir, contextDirFor(wsDir))) continue;
        if (skipEmit) {
            if (markOrientedOnSkip) agyState.orientedDirs.push(key);
            continue;
        }
        const orient = readOrientation(wsDir, 1200);
        if (!orient) continue;
        out.push(isReadOnly ? '[plexer] This repo is indexed by plexer.' : orient);
        agyState.orientedDirs.push(key);
        if (badgeInfo) badgeInfo.oriented = true;
    }
    return out;
}

function resetTurn0PromptCounters(agyState) {
    if (!agyState || typeof agyState !== 'object') return;
    agyState.turn0SeenKeys = [];
    agyState.isEditPrompt = false;
    agyState.editTargetFiles = [];
    agyState.preEditInvocations = 0;
    agyState.editedInPrompt = false;
    agyState.exploreGuardEmitted = false;
    agyState.exploreGuardStage = 0;
    agyState.preEditToolTurns = 0;
    agyState.lastPreEditToolAtMs = 0;
}

function resolveTurn0QueryContext(rawPrompt, input, agyState, hostKind) {
    const trimmedPrompt = rawPrompt.trim();
    const isPlanSlash = PLAN_SLASH_RE.test(trimmedPrompt);
    const isReadOnlySub = isReadOnlySubagentInput(input, rawPrompt);
    const isPlanMode = Boolean(
        !isReadOnlySub
        && (isPlanSlash || input?.mode === 'plan' || input?.planMode === true
            || (isOrchestratorInput(input, agyState) && agyState.orchestratorPhase !== 'execute')),
    );
    if (isPlanMode && !agyState.orchestratorPhase) agyState.orchestratorPhase = 'plan';
    const isPureReadOnly = Boolean((READ_ONLY_SLASH_RE.test(trimmedPrompt) && !isPlanSlash) || isReadOnlySub);
    const geminiProfile = isGeminiModelProfile(input, hostKind);
    const xhighProfile = isExtraHighEffortInput(input);
    const fastProfile = geminiProfile && isFastGeminiModelProfile(input);
    const likelyEditSession = !isPureReadOnly && !isPlanMode
        && isLikelyEditSessionPrompt(trimmedPrompt, { forceReadOnly: isPureReadOnly, planMode: isPlanMode });
    const distilled = stripSubagentBoilerplate(rawPrompt);
    const narrowPrompt = !isPlanMode && isNarrowPrompt(distilled);
    return {
        isPlanMode, isReadOnlySub, isPureReadOnly, geminiProfile, xhighProfile,
        fastProfile, likelyEditSession, distilled, narrowPrompt,
        queryOpts: { forceReadOnly: isPureReadOnly, geminiProfile, xhighProfile, fastProfile, narrowPrompt, planMode: isPlanMode },
    };
}

function recordTurn0MatchedRetrieval(txt, ask, agyState, indexedDirs, badgeInfo, deferSeenRecord) {
    const fitted = fitAgyEphemeral(txt, 12000);
    agyState.seenSpans = agyState.seenSpans && typeof agyState.seenSpans === 'object' ? agyState.seenSpans : {};
    if (!deferSeenRecord) {
        const touchedKeys = recordEmittedRetrievalTextSpans(agyState.seenSpans, fitted, '');
        for (const k of touchedKeys) stampSeenMtime(agyState, k, indexedDirs);
        agyState.turn0SeenKeys = [...touchedKeys];
    }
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

function setTransientTurn0WeakScore(agyState, score) {
    if (!agyState || typeof agyState !== 'object') return;
    Object.defineProperty(agyState, '_lastTurn0WeakScore', {
        value: Number(score) || 0,
        enumerable: false,
        configurable: true,
        writable: true,
    });
}

function invalidateModifiedTurn0SeenSpans(agyState, indexedDirs) {
    if (!agyState?.seenSpans || !agyState?.seenMtimes) return;
    const keys = Object.keys(agyState.seenSpans);
    if (keys.length === 0) return;
    for (const k of keys) invalidateSpanIfModified(agyState, k, indexedDirs);
}

function shouldSkipStarvedTurn2(cfg, promptTurnCount, ask) {
    return Boolean(
        cfg.turn2Starvation && promptTurnCount >= 2
        && Array.isArray(ask.hits) && ask.hits.length > 0
        && ask.hits.every((h) => h.alreadySeen),
    );
}

function finalizeTurn0RetrievalOutput(ask, mode, agyState, indexedDirs, badgeInfo, deferSeenRecord) {
    const isEditTurn = Boolean(ask.isEditPrompt || ask.editEnvelope);
    const targetPool = ask.hits?.length ? ask.hits : (ask.candidateMap ?? []);
    const targetFiles = [...new Set(targetPool.map((h) => String(h.pointer ?? '').split(':')[0]).filter(Boolean))].slice(0, 3);
    let txt = relevantRetrieval(ask, agyState, (mode.fastProfile || mode.narrowPrompt) ? 3 : 4, {
        suppressNudge: mode.isPureReadOnly || !mode.geminiProfile, planMode: mode.isPlanMode,
        geminiProfile: mode.geminiProfile, xhighProfile: mode.xhighProfile, fastProfile: mode.fastProfile,
        narrowPrompt: mode.narrowPrompt, prompt: mode.distilled,
    });
    if (mode.isReadOnlySub && txt) txt = stripCliNudges(txt);
    agyState.isEditPrompt = Boolean(!mode.isPureReadOnly && (isEditTurn || mode.likelyEditSession));
    agyState.editTargetFiles = targetFiles;
    if (!txt || txt.startsWith('[plexer] no strong match for this prompt')) {
        if (typeof ask.coverageStrong === 'number') {
            setTransientTurn0WeakScore(agyState, ask.coverageStrong);
            if (badgeInfo) badgeInfo.weakScore = ask.coverageStrong;
        }
        return txt || null;
    }
    return recordTurn0MatchedRetrieval(txt, ask, agyState, indexedDirs, badgeInfo, deferSeenRecord);
}

export function runSharedTurn0Query({ indexedDirs, rawPrompt, input, agyState, badgeInfo = null, hostKind = 'agy', deferSeenRecord = false, opts = {} }) {
    if (!indexedDirs.length || !rawPrompt || isSyntheticOrMetaPrompt(rawPrompt)) return null;
    resetTurn0PromptCounters(agyState);
    setTransientTurn0WeakScore(agyState, 0);
    const cfg = resolveHookMiddlewareCfg(indexedDirs[0], opts);
    const mode = resolveTurn0QueryContext(rawPrompt, input, agyState, hostKind);
    const queryOpts = { ...mode.queryOpts, antiDoublePay: cfg.antiDoublePayTurn0 };
    const askRaw = indexedDirs.length > 1
        ? queryMultiWorkspaceContext(indexedDirs, mode.distilled, queryOpts)
        : queryPromptContext(indexedDirs[0], mode.distilled, queryOpts);
    if (!askRaw) {
        agyState.isEditPrompt = mode.likelyEditSession;
        return null;
    }
    invalidateModifiedTurn0SeenSpans(agyState, indexedDirs);
    const ask = applySeenSpansFilter(askRaw, agyState.seenSpans)?.ask ?? askRaw;
    const isEditTurn = Boolean(ask.isEditPrompt || ask.editEnvelope);
    const promptTurnCount = (agyState.promptTurnCount ?? 0) + 1;
    agyState.promptTurnCount = promptTurnCount;
    // Turn-2+ trajectory starvation: skip redundant PreInvocation systemMessage when every hit is already in session context
    if (shouldSkipStarvedTurn2(cfg, promptTurnCount, ask)) {
        agyState.isEditPrompt = Boolean(!mode.isPureReadOnly && (isEditTurn || mode.likelyEditSession));
        return null;
    }
    return finalizeTurn0RetrievalOutput(ask, mode, agyState, indexedDirs, badgeInfo, deferSeenRecord);
}

function applyAgyMidLoop(agyState, indexedDirs, messages, badgeInfo, opts) {
    if (agyState.turn0Matched || agyState.midLoopHintEmitted || !agyState.pendingMidLoopFile) return;
    const midLoopRepo = pickRepoForTargetPath(agyState.lastTouchedPath, indexedDirs, indexedDirs[0]);
    const targetFile = agyState.pendingMidLoopFile;
    const spanKey = `${labelPrefixForRepo(indexedDirs, midLoopRepo)}${targetFile}`;
    const hint = buildMidLoopHint(midLoopRepo, contextDirFor(midLoopRepo), targetFile, { ...opts, seenSpans: agyState.seenSpans, spanKey });
    agyState.midLoopHintEmitted = true;
    agyState.pendingMidLoopFile = null;
    if (!hint) return;
    messages.push(hint);
    if (badgeInfo) badgeInfo.midLoopFile = targetFile;
}

function resolveAnchorCandidateRel(rawPath, wsDir, prefix, multiRoot) {
    let candRel = normalizeRelFile(rawPath);
    if (isAbsolute(rawPath)) {
        const rel = relative(resolve(wsDir), resolve(rawPath)).replace(/\\/g, '/');
        return !rel || rel.startsWith('..') ? '' : normalizeRelFile(rel);
    }
    if (multiRoot && candRel.startsWith(prefix)) candRel = candRel.slice(prefix.length);
    return candRel;
}

function loadAnchorGraphSafe(wsDir, opts) {
    try {
        return typeof opts?.getGraph === 'function' ? opts.getGraph(wsDir) : loadGraphCached(contextDirFor(wsDir));
    } catch (err) {
        if (process.env.PLEXER_DEBUG) console.error(`[plexer] anchor graph load failed (${err?.message ?? err})`);
        return null;
    }
}

function buildPostCompactAnchorLine(rawPath, indexedDirs, labels, multiRoot, seenTurn0, seenKeys, opts) {
    for (let i = 0; i < indexedDirs.length; i++) {
        const wsDir = indexedDirs[i];
        const prefix = multiRoot ? `${labels[i]}/` : '';
        const candRel = resolveAnchorCandidateRel(rawPath, wsDir, prefix, multiRoot);
        if (!candRel) continue;
        const graph = loadAnchorGraphSafe(wsDir, opts);
        const fileNode = graph?.nodes?.find((n) => isFileLikeNode(n) && (n.path === candRel || n.path?.endsWith(`/${candRel}`)));
        if (!fileNode?.path) continue;
        const relNorm = normalizeRelFile(fileNode.path);
        const prefixedKey = normalizeRelFile(`${prefix}${relNorm}`);
        if (seenTurn0.has(relNorm) || seenTurn0.has(prefixedKey) || seenKeys.has(prefixedKey)) return null;
        seenKeys.add(prefixedKey);
        const byId = graph._byId ?? new Map(graph.nodes.map((n) => [n.id, n]));
        const syms = (graph._nodesByPath?.get(fileNode.path) ?? graph.nodes.filter((n) => n.path === fileNode.path))
            .filter((n) => !isFileLikeNode(n) && n.name).slice(0, 4).map((n) => `${n.name}(${n.span || 'L1'})`);
        const callers = [...new Set(
            (incomingEdges(graph, resolve(wsDir, fileNode.path), wsDir) ?? []).map((e) => byId.get(e.source)?.name || byId.get(e.source)?.path || '').filter(Boolean),
        )].slice(0, 3);
        const lc = fileNode.lines ?? fileNode.lineCount;
        return ` • ${prefixedKey}${lc ? ` (${lc}L)` : ''}${syms.length ? `: ${syms.join(', ')}` : ''}${callers.length ? ` | callers: ${callers.join(', ')}` : ''}`;
    }
    return null;
}

function consumePostCompactAnchor(agyState, indexedDirs, badgeInfo, input, opts) {
    const rawAnchors = Array.isArray(agyState?.postCompactAnchorFiles) ? agyState.postCompactAnchorFiles.splice(0, 3) : [];
    if (agyState) agyState.postCompactAnchorFiles = [];
    const wsAnchor = agyState?.postCompactWorkingSetReady ? formatWorkingSetAnchor(agyState) : null;
    if (agyState) agyState.postCompactWorkingSetReady = false;
    if ((rawAnchors.length === 0 && !wsAnchor) || indexedDirs.length === 0 || isReadOnlySubagentInput(input)) return null;

    const seenTurn0 = new Set((badgeInfo?.files ?? []).map((f) => normalizeRelFile(f)));
    const multiRoot = indexedDirs.length >= 2;
    const labels = buildUniqueRepoLabels(indexedDirs);
    const lines = [];
    const seenKeys = new Set();
    for (const rawPath of rawAnchors) {
        if (lines.length >= 3) break;
        const line = buildPostCompactAnchorLine(rawPath, indexedDirs, labels, multiRoot, seenTurn0, seenKeys, opts);
        if (line) lines.push(line);
    }
    if (lines.length === 0 && !wsAnchor) return null;
    const kept = [];
    if (wsAnchor) kept.push(wsAnchor);
    if (lines.length > 0) {
        kept.push('[plexer] post-compaction working-set anchor (prior active files; read specific Lx-Ly spans if needed):');
        for (const ln of lines) {
            if (Buffer.byteLength(`${kept.join('\n')}\n${ln}`, 'utf8') > 1800) break;
            kept.push(ln);
        }
    }
    return kept.length > 0 ? kept.join('\n') : null;
}

function shouldEmitAgyUserMarkdown(opts, input = null) {
    const useEnvMd = !opts.envFlags || typeof opts.envFlags !== 'object';
    const disabledMd = opts.enableUserMarkdown === false || opts.envFlags?.enableUserMarkdown === false || (useEnvMd && process.env.PLEXER_AGY_USER_MARKDOWN === '0');
    // Antigravity's protojson parser silently drops injectSteps[i].systemMessage entries that include
    // `metadata.user_markdown`. Default OFF so Turn-0 delivery is guaranteed; allow explicit opt-in only.
    const explicitMd = opts.enableUserMarkdown === true || opts.envFlags?.enableUserMarkdown === true || (useEnvMd && process.env.PLEXER_AGY_USER_MARKDOWN === '1');
    return Boolean(!disabledMd && explicitMd && (isInteractiveAgyAppInput(input) || explicitMd));
}

function buildAgyPreInvocationResponse(messages, badgeInfo, opts, input = null, ephMsgOverride = null) {
    if (messages.length === 0) return '{}\n';
    const ephMsg = ephMsgOverride ?? fitAgyEphemeral(messages.join('\n\n'), 12000);
    const useMd = shouldEmitAgyUserMarkdown(opts, input);
    const userMarkdown = useMd && badgeInfo ? formatAgyUserMarkdown(badgeInfo, { includeSidecarLink: true }) : '';
    const systemMessage = useMd && userMarkdown ? { systemMessage: ephMsg, metadata: { user_markdown: userMarkdown } } : { systemMessage: ephMsg };
    return `${JSON.stringify({ injectSteps: [{ systemMessage }] })}\n`;
}

function applyDirectPromptInput(input, agyState) {
    const directPrompt = typeof input?.prompt === 'string' && input.prompt.trim()
        ? input.prompt : (typeof input?.lastUserInput === 'string' && input.lastUserInput.trim() ? input.lastUserInput : null);
    if (!directPrompt) return;
    if (typeof input?.prompt === 'string' && input.prompt.trim() && !/\[Message\]/i.test(directPrompt)) {
        agyState.hasDirectUserInput = true;
    }
    extractMetadataContext(directPrompt, agyState);
    if (/\[plan review(?:\s+due)?\]/i.test(directPrompt)) {
        agyState.orchestratorPhase = 'plan';
    }
    const cleaned = stripUserRequestTags(directPrompt);
    if (!cleaned) return;
    if (normalizePromptKey(cleaned) !== agyState.lastProcessedPrompt) agyState.turn0Matched = false;
    agyState.lastUserPrompt = cleaned;
    extractPathsFromText(cleaned, agyState);
}

function applyPlanExecuteFlagToState(agyState, input, curModel) {
    const planExecFlag = readAgyPlanExecuteFlag(input);
    if (planExecFlag === true) {
        agyState.isOrchestratorModel = true;
        agyState.orchestratorExplicitlyDisabled = false;
        agyState.planExecuteChecked = true;
        if (!agyState.orchestratorPhase) agyState.orchestratorPhase = 'plan';
        if (curModel && agyState.orchestratorPhase === 'plan') agyState.plannerModel = curModel;
    } else if (planExecFlag === false) {
        agyState.isOrchestratorModel = false;
        agyState.orchestratorExplicitlyDisabled = true;
        agyState.planExecuteChecked = true;
        agyState.orchestratorPhase = null;
        agyState.plannerModel = null;
        agyState.executorModel = null;
    }
}

function syncAgyOrchestratorInvocationState(agyState, input, rawPrompt, isNewPrompt, curModel) {
    if (isNewPrompt || Number(input?.invocationNum ?? 0) <= 1 || !agyState.planExecuteChecked) {
        applyPlanExecuteFlagToState(agyState, input, curModel);
    }
    if (agyState.isOrchestratorModel && agyState.orchestratorPhase === 'execute' && curModel && agyState.plannerModel) {
        if (curModel !== agyState.plannerModel && !agyState.executorModel) {
            agyState.executorModel = curModel;
        } else if (agyState.executorModel && curModel === agyState.plannerModel && curModel !== agyState.executorModel
            && !agyState.pendingPlanText && !agyState.pendingPlanHandoff) {
            agyState.orchestratorPhase = 'plan';
        }
    }
    const isPlanApproval = Boolean(
        agyState.pendingPlanAwaitApproval
        && /^(?:please\s+)?(?:proceed|go\s+ahead|approve[d]?|lgtm|yes|yep|sure|ok(?:ay)?|looks\s+good|ship\s+it|execute(?:\s+(?:it|the\s+plan))?|apply(?:\s+(?:it|the\s+plan))?|implement(?:\s+(?:it|the\s+plan))?)[.!?\s]*$/i.test(rawPrompt),
    );
    if (isNewPrompt && agyState.hasDirectUserInput && !/\[plan review(?:\s+due)?\]/i.test(rawPrompt)) {
        agyState.orchestratorPhase = isPlanApproval ? 'execute' : (agyState.isOrchestratorModel ? 'plan' : null);
        if (!isPlanApproval) {
            agyState.planTargetFiles = [];
            agyState.lastPlanText = null;
        }
    }
    if (/\[plan review(?:\s+due)?\]/i.test(rawPrompt) && agyState.editedInPrompt) {
        agyState.pendingPlanText = null;
        agyState.pendingPlanHandoff = null;
        agyState.pendingPlanSpans = [];
        agyState.pendingPlanAwaitApproval = false;
    }
}

function evaluateAgyExploreGuard(agyState, input, rawPrompt, workspaceDirs, isNewPrompt, hasPendingPlanHandoff, opts) {
    const isInteractiveInterview = /(?:^|\s)\/grill-me\b/i.test(rawPrompt);
    const isReadOnlySub = isReadOnlySubagentInput(input, rawPrompt);
    const isBroadAudit = isBroadMultiFileAuditPrompt(rawPrompt);
    const curGuardStage = agyState.exploreGuardStage ?? (agyState.exploreGuardEmitted ? 1 : 0);
    const inPlanPhase = agyState.orchestratorPhase === 'plan';
    const inExecutePhase = agyState.orchestratorPhase === 'execute';
    const isQaTurn = !agyState.isEditPrompt && agyState.turn0Matched && agyState.turn0Delivered !== false;
    const maxGuardStage = (inPlanPhase || isQaTurn) ? 1 : 2;
    const maybeExploreGuard = Boolean(
        !isReadOnlySub && !isInteractiveInterview && !isBroadAudit && !isNewPrompt && !hasPendingPlanHandoff
        && agyState.turn0Delivered !== false
        && (agyState.isEditPrompt || isQaTurn) && !agyState.editedInPrompt && curGuardStage < maxGuardStage,
    );
    const hasIndexedWorkspace = workspaceDirs.some((d) => !isIsolatedBenchDir(d, opts.envFlags) && existsSync(contextDirFor(d)));
    const trackExploreGuard = Boolean(hasIndexedWorkspace && maybeExploreGuard);
    const isHighEffortReasoning = isHighOrExtraHighEffortInput(input) || isHighOrExtraHighEffortInput({ modelName: agyState?.plannerModel });
    const stage1At = inExecutePhase ? 4 : (isQaTurn ? (isHighEffortReasoning ? 5 : 4) : (inPlanPhase && isHighEffortReasoning ? 6 : 4));
    const stage2At = inExecutePhase ? 7 : 8;
    return {
        maybeExploreGuard, trackExploreGuard, curGuardStage, inPlanPhase, inExecutePhase, isQaTurn, stage1At, stage2At,
        computeStageDue: () => {
            if (!trackExploreGuard) return 0;
            if (curGuardStage < 1 && agyState.preEditInvocations >= stage1At) return 1;
            if (!inPlanPhase && !isQaTurn && curGuardStage === 1 && agyState.preEditInvocations >= stage2At) return 2;
            return 0;
        },
    };
}

function formatExploreGuardMessage(agyState, guard, stageDue, input) {
    agyState.exploreGuardEmitted = true;
    agyState.exploreGuardStage = stageDue;
    const targetPool = agyState.planTargetFiles?.length ? agyState.planTargetFiles : agyState.editTargetFiles;
    const targetList = targetPool?.length ? targetPool.join(', ') : 'localized above';
    const xhighPlanHint = isHighOrExtraHighEffortInput(input) ? ' (or call `exit_plan_mode` if in plan mode)' : '';
    if (stageDue === 1) {
        if (guard.isQaTurn) return `[plexer] ${guard.stage1At} search turns elapsed — relevant spans and call sites are already in context; synthesize your final answer directly now instead of running more reads or greps.`;
        if (guard.inPlanPhase) return `[plexer] ${guard.stage1At} planning turns elapsed (${targetList} in context) — once remaining facts are verified, call \`exit_plan_mode\` with a concise \`file:Lx-Ly\` edit plan (no full code reprints).`;
        if (guard.inExecutePhase) return `[plexer] ${guard.stage1At} execution turns elapsed with 0 edits after \`exit_plan_mode\`. Planned targets (${targetList}) are already in context — apply your edits in 1 parallel turn now instead of re-reading.`;
        return `[plexer] 4 exploration turns elapsed with 0 edits. Target files (${targetList}) are localized — apply your edits${xhighPlanHint} now instead of reading unrelated files.`;
    }
    if (guard.inExecutePhase) return `[plexer] ${guard.stage2At} execution turns elapsed with 0 edits after \`exit_plan_mode\`. Stop running further search/read turns — apply the planned edits to (${targetList}) immediately.`;
    return `[plexer] 8 exploration turns elapsed with 0 edits. Stop running further search/read turns — synthesize the code already in context (${targetList}) and apply your edits${xhighPlanHint} now so long loops do not evict your prompt cache.`;
}

function preparePreInvocationState(input, agyState, sid, dir, opts) {
    const compacted = detectCompactionReset(agyState, input, {
        captureAnchors: capturePreCompactionTargets,
        resetProcessedPrompt: true,
    });
    const forkSeeded = seedForkedSwarmSession(sid, agyState, opts);
    applyDirectPromptInput(input, agyState);
    const curModel = String(input?.modelName ?? '').trim();
    if (curModel) agyState.lastObservedModel = curModel;
    if (/orchestrator/i.test(curModel)) { agyState.isOrchestratorModel = true; agyState.orchestratorExplicitlyDisabled = false; }
    const workspaceDirs = activeWorkspaceDirs(input, agyState, dir, opts);
    const isolated = isIsolatedBenchDir(dir, opts.envFlags) || workspaceDirs.some((d) => isIsolatedBenchDir(d, opts.envFlags));
    const rawPrompt = String(agyState.lastUserPrompt ?? '').trim();
    const prompt = normalizePromptKey(rawPrompt);
    const isNewStep = typeof agyState.lastUserStep === 'number' && agyState.lastUserStep !== agyState.lastProcessedStep;
    const isNewPrompt = Boolean(prompt && (prompt !== agyState.lastProcessedPrompt || isNewStep));
    return { compacted, forkSeeded, curModel, workspaceDirs, isolated, rawPrompt, prompt, isNewPrompt };
}

function finalizeAgyPreInvocationResponse(sid, agyState, indexedDirs, messages, badgeInfo, isReadOnly, rawPrompt, isNewPrompt, hasPendingPlanHandoff, input, opts) {
    const hasRepoTurnSignal = Boolean(
        agyState.pendingBlastRadius
        || hasPendingPlanHandoff,
    );
    const orients = collectMissingOrientations(indexedDirs, agyState, badgeInfo, {
        isReadOnly,
        skipEmit: Boolean(agyState.turn0Matched || !isNewPrompt || !hasRepoTurnSignal),
        markOrientedOnSkip: Boolean(agyState.turn0Matched),
    });
    if (orients.length > 0) messages.unshift(...orients);
    const ephMsg = messages.length > 0 ? fitAgyEphemeral(messages.join('\n\n'), 12000) : '';
    if (agyState.turn0Matched && ephMsg && isNewPrompt) {
        agyState.seenSpans = agyState.seenSpans && typeof agyState.seenSpans === 'object' ? agyState.seenSpans : {};
        const touchedKeys = recordEmittedRetrievalTextSpans(agyState.seenSpans, ephMsg, '');
        for (const k of touchedKeys) stampSeenMtime(agyState, k, indexedDirs);
        agyState.turn0SeenKeys = [...touchedKeys];
        agyState.turn0EmitStep = typeof agyState.lastUserStep === 'number' ? agyState.lastUserStep : -1;
        agyState.turn0Delivered = (input?.transcriptPath && !opts.sessionStore) ? 'pending' : true;
    }
    saveAgyContext(sid, agyState, opts);
    return emitHookPayload(buildAgyPreInvocationResponse(messages, badgeInfo, opts, input, ephMsg), opts);
}

function checkWorkspaceColdOrUnoriented(agyState, workspaceDirs, isNewPrompt, opts) {
    const needsColdBuild = workspaceDirs.some((d) => !isIsolatedBenchDir(d, opts.envFlags)
        && !sqliteHasGraph(contextDirFor(d))
        && !existsSync(wiringPath(contextDirFor(d)))
        && (existsSync(contextDirFor(d)) || hasPlexerIndex(d) || isAutoBuildableRepo(d)));
    const isOrientedDir = (d) => Boolean(agyState.orientedDirs?.includes(resolve(d)) || agyState.orientedRepos?.[resolve(d)] || readWorkspaceMeta(d, contextDirFor(d)));
    const hasUnorientedDir = Boolean(isNewPrompt && workspaceDirs.some((d) => !isIsolatedBenchDir(d, opts.envFlags) && existsSync(contextDirFor(d)) && !isOrientedDir(d)));
    return { needsColdBuild, hasUnorientedDir };
}

const ENV_DISABLE_FLAG_PAIRS = [
    ['noExecCompress', 'execCompress'],
    ['noSyntaxGuard', 'syntaxGuard'],
    ['noCompactGuard', 'compactGuard'],
    ['noDossier', 'dossier'],
    ['noTurn2Starvation', 'turn2Starvation'],
    ['noAntiDoublePay', 'antiDoublePayTurn0'],
    ['noExecCache', 'execCache'],
];

function parseClampedEnvInt(raw, min, max) {
    if (raw === undefined || raw === null || raw === '') return null;
    const n = Number(raw);
    return Number.isFinite(n) ? Math.max(min, Math.min(max, Math.floor(n))) : null;
}

function resolveHookMiddlewareCfg(repoRoot, opts) {
    const cfg = loadMiddlewareConfig(repoRoot || null);
    const ef = opts?.envFlags;
    if (!ef || typeof ef !== 'object') return cfg;
    for (const [envKey, cfgKey] of ENV_DISABLE_FLAG_PAIRS) {
        if (ef[envKey] === true) cfg[cfgKey] = false;
    }
    if (typeof ef.terse === 'boolean') cfg.terse = ef.terse;
    const execMax = parseClampedEnvInt(ef.execMaxBytes, 1500, 32000);
    if (execMax !== null) cfg.execMaxBytes = execMax;
    const warnTokens = parseClampedEnvInt(ef.compactWarnTokens, 40_000, 500_000);
    if (warnTokens !== null) {
        cfg.compactWarnTokens = warnTokens;
        if (cfg.compactUrgentTokens <= cfg.compactWarnTokens) cfg.compactUrgentTokens = cfg.compactWarnTokens + 20_000;
    }
    return cfg;
}

function maybeBuildTurn0DossierHint(repoRoot, agyState, cfg) {
    if (!cfg?.dossier || agyState?.dossierEmitted || !agyState?.isEditPrompt || !repoRoot) return null;
    try {
        const dossier = getOrBuildRepoDossier(repoRoot);
        const cmdEntries = Object.entries(dossier?.commands ?? {}).slice(0, 3);
        if (cmdEntries.length === 0) return null;
        const line = `[plexer dossier] ${cmdEntries.map(([k, v]) => `${k}=\`${v}\``).join(' · ')}`;
        if (line.length <= 160) {
            agyState.dossierEmitted = true;
            return line;
        }
    } catch { /* non-fatal */ }
    return null;
}

function populatePromptTurnMessages(agyState, indexedDirs, messages, badgeInfo, { isNewPrompt, rawPrompt, prompt, input, opts }) {
    if (!isNewPrompt) {
        applyAgyMidLoop(agyState, indexedDirs, messages, badgeInfo, opts);
        const midTurnAnchor = consumePostCompactAnchor(agyState, indexedDirs, badgeInfo, input, opts);
        if (midTurnAnchor) messages.push(midTurnAnchor);
        return;
    }
    agyState.lastProcessedPrompt = prompt;
    agyState.lastProcessedStep = agyState.lastUserStep;
    const cfg = resolveHookMiddlewareCfg(indexedDirs[0], opts);
    const txt = runSharedTurn0Query({ indexedDirs, rawPrompt, input, agyState, badgeInfo, hostKind: 'agy', deferSeenRecord: true, opts });
    if (txt) {
        messages.push(txt);
        const dossierLine = maybeBuildTurn0DossierHint(indexedDirs[0], agyState, cfg);
        if (dossierLine) messages.push(dossierLine);
    } else {
        applyAgyMidLoop(agyState, indexedDirs, messages, badgeInfo, opts);
    }
    if (shouldEmitTerseDirective(rawPrompt, txt, agyState, cfg)) {
        const terseMsg = getTerseDirective(cfg);
        if (terseMsg) {
            messages.push(terseMsg);
            agyState.terseEmitted = true;
        }
    }
    const anchorMsg = consumePostCompactAnchor(agyState, indexedDirs, badgeInfo, input, opts);
    if (anchorMsg) messages.push(anchorMsg);
}

function evaluatePreInvocationDispatchGate(agyState, input, rawPrompt, workspaceDirs, isNewPrompt, compacted, forkSeeded, sid, opts) {
    const hasPendingPlanHandoff = Boolean(
        (agyState.pendingPlanHandoff || agyState.pendingPlanText)
        && (!agyState.pendingPlanAwaitApproval || isNewPrompt || agyState.orchestratorPhase === 'execute'),
    );
    const hasPostCompactAnchor = Boolean(
        agyState.postCompactWorkingSetReady || agyState.postCompactAnchorFiles?.length > 0,
    );
    const hasPendingWork = Boolean(
        agyState.pendingAdvisory || agyState.pendingBlastRadius || hasPendingPlanHandoff
        || hasPostCompactAnchor
        || (!agyState.turn0Matched && !agyState.midLoopHintEmitted && agyState.pendingMidLoopFile),
    );
    const guard = evaluateAgyExploreGuard(agyState, input, rawPrompt, workspaceDirs, isNewPrompt, hasPendingPlanHandoff, opts);
    const sessionOrientedInMem = workspaceDirs.every((d) => (
        isIsolatedBenchDir(d, opts.envFlags) || Boolean(agyState.orientedDirs?.includes(resolve(d)) || agyState.orientedRepos?.[resolve(d)])
    ));
    if (!isNewPrompt && !hasPendingWork && !guard.maybeExploreGuard && sessionOrientedInMem) {
        if (compacted || forkSeeded || agyState._dirtyTranscriptOffset) saveAgyContext(sid, agyState, opts);
        return { earlyExit: true, hasPendingPlanHandoff, guard, exploreGuardStageDue: 0, needsColdBuild: false };
    }
    if (guard.trackExploreGuard) agyState.preEditInvocations = (agyState.preEditInvocations ?? 0) + 1;
    const exploreGuardStageDue = guard.computeStageDue();
    const { needsColdBuild, hasUnorientedDir } = checkWorkspaceColdOrUnoriented(agyState, workspaceDirs, isNewPrompt, opts);
    if (!isNewPrompt && !hasPendingWork && !exploreGuardStageDue && (sessionOrientedInMem || (!hasUnorientedDir && !needsColdBuild))) {
        if (compacted || forkSeeded || guard.trackExploreGuard || agyState._dirtyTranscriptOffset) saveAgyContext(sid, agyState, opts);
        return { earlyExit: true, hasPendingPlanHandoff, guard, exploreGuardStageDue, needsColdBuild };
    }
    return { earlyExit: false, hasPendingPlanHandoff, guard, exploreGuardStageDue, needsColdBuild };
}

export async function handleAgySessionStart(input, opts = {}) {
    if (isEarlyIsolatedBenchCall(input, opts)) return emitHookPayload('{}\n', opts);
    try {
        if (!opts.sessionStore) pruneStaleAgySessions();
    } catch { /* best-effort */ }
    const { agyState, dir } = loadAgyContext(input, { ...opts, skipTranscriptParse: true });
    const workspaceDirs = activeWorkspaceDirs(input, agyState, dir, opts);
    for (const wsDir of workspaceDirs) {
        if (isIsolatedBenchDir(wsDir, opts.envFlags)) continue;
        const outDir = contextDirFor(wsDir);
        if (!existsSync(outDir) && !hasPlexerIndex(wsDir) && !isAutoBuildableRepo(wsDir)) continue;
        try {
            if (existsSync(outDir) && loadMiddlewareConfig(wsDir).dossier) {
                getOrBuildRepoDossier(wsDir);
            }
        } catch { /* non-fatal */ }
        if (typeof opts.scheduleRefresh === 'function') {
            opts.scheduleRefresh(wsDir);
        } else {
            triggerBackgroundSync(wsDir);
        }
    }
    return emitHookPayload('{}\n', opts);
}

export async function handleAgyPreInvocation(input, opts = {}) {
    if (isEarlyIsolatedBenchCall(input, opts)) return emitHookPayload('{}\n', opts);
    const { sid, agyState, dir } = loadAgyContext(input, opts);
    const prep = preparePreInvocationState(input, agyState, sid, dir, opts);
    if (prep.isolated) return emitHookPayload('{}\n', opts);
    const { compacted, forkSeeded, curModel, workspaceDirs, rawPrompt, prompt, isNewPrompt } = prep;
    const cfg = resolveHookMiddlewareCfg(workspaceDirs[0] || dir, opts);
    const hasLiveTranscriptMetrics = (agyState.transcriptOffset ?? 0) > 0 && Number(agyState.lastContextTokens) > 0;
    if (cfg.compactGuard && (hasLiveTranscriptMetrics || (input?.transcriptPath && (Number(input?.invocationNum || 0) >= 6 || Number(input?.initialNumSteps || 0) >= 12 || isNewPrompt)))) {
        const cliffMsg = evaluateCompactionCliffGuard(agyState, input?.transcriptPath, cfg, {
            preferSessionMetrics: (agyState.transcriptOffset ?? 0) > 0,
        });
        if (cliffMsg) {
            agyState.pendingAdvisory = agyState.pendingAdvisory && !agyState.pendingAdvisory.includes(cliffMsg)
                ? `${agyState.pendingAdvisory}\n${cliffMsg}`
                : cliffMsg;
        }
    }
    syncAgyOrchestratorInvocationState(agyState, input, rawPrompt, isNewPrompt, curModel);
    const gate = evaluatePreInvocationDispatchGate(agyState, input, rawPrompt, workspaceDirs, isNewPrompt, compacted, forkSeeded, sid, opts);
    if (gate.earlyExit) return emitHookPayload('{}\n', opts);
    if (isNewPrompt || gate.needsColdBuild) await refreshWorkspaceDirs(workspaceDirs, { ...opts, prompt: rawPrompt });
    const indexedDirs = workspaceDirs.filter((d) => !isIsolatedBenchDir(d, opts.envFlags) && existsSync(contextDirFor(d)));
    const badgeInfo = shouldEmitAgyUserMarkdown(opts, input)
        ? { retrievalCount: 0, files: [], coEditCount: 0, blastFile: null, midLoopFile: null, oriented: false, weakScore: null }
        : null;
    if (dir && indexedDirs.length > 0) writeAgyLastRepo(dir);
    const messages = collectPendingMessages(agyState, badgeInfo, { isNewPrompt, input, workspaceDirs, opts });
    populatePromptTurnMessages(agyState, indexedDirs, messages, badgeInfo, { isNewPrompt, rawPrompt, prompt, input, opts });
    if (gate.exploreGuardStageDue) messages.push(formatExploreGuardMessage(agyState, gate.guard, gate.exploreGuardStageDue, input));
    return finalizeAgyPreInvocationResponse(sid, agyState, indexedDirs, messages, badgeInfo, isReadOnlyTurnInput(input, rawPrompt), rawPrompt, isNewPrompt, gate.hasPendingPlanHandoff, input, opts);
}

function formatHostTurn0Output(hostKind, additionalContext) {
    if (hostKind === 'cursor') {
        return `${JSON.stringify(additionalContext ? { continue: true, additional_context: additionalContext } : { continue: true })}\n`;
    }
    const spec = HOST_KINDS[hostKind] ?? HOST_KINDS.claude;
    if (!additionalContext) return spec.emptyTurn0;
    return `${JSON.stringify({ hookSpecificOutput: { hookEventName: spec.turn0Event, additionalContext } })}\n`;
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
    try {
        if (existsSync(contextDirFor(root)) && resolveHookMiddlewareCfg(root, opts).dossier) {
            getOrBuildRepoDossier(root);
        }
    } catch { /* non-fatal */ }
    await refreshWorkspaceDirs([root], opts);
    return emitHookPayload('', opts);
}

export async function handlePreCompactHook(input, opts = {}) {
    if (isEarlyIsolatedBenchCall(input, opts)) return emitHookPayload('{}\n', opts);
    const sid = resolveHostSessionId(input, opts.envFlags);
    const agyState = readEngineSession(sid, opts);
    capturePreCompactionTargets(agyState);
    if (agyState.workingSet || agyState.postCompactAnchorFiles?.length > 0) {
        agyState.postCompactWorkingSetReady = true;
    }
    agyState.preCompactSnapshotAt = Date.now();
    saveAgyContext(sid, agyState, opts);
    return emitHookPayload('{}\n', opts);
}

function buildHostTurn0Parts(hostKind, root, rawPrompt, input, agyState, cfg, opts) {
    const parts = collectPendingMessages(agyState, null);
    const transcriptPath = input?.transcript_path || input?.transcriptPath || null;
    if (cfg.compactGuard && transcriptPath) {
        const cliffMsg = evaluateCompactionCliffGuard(agyState, transcriptPath, cfg);
        if (cliffMsg) parts.push(cliffMsg);
    }
    const txt = runSharedTurn0Query({ indexedDirs: [root], rawPrompt, input, agyState, badgeInfo: null, hostKind, deferSeenRecord: true, opts });
    if (txt) {
        parts.push(txt);
        const dossierLine = maybeBuildTurn0DossierHint(root, agyState, cfg);
        if (dossierLine) parts.push(dossierLine);
    }
    if (shouldEmitTerseDirective(rawPrompt, txt, agyState, cfg)) {
        const terseMsg = getTerseDirective(cfg);
        if (terseMsg) {
            parts.push(terseMsg);
            agyState.terseEmitted = true;
        }
    }
    const anchorMsg = consumePostCompactAnchor(agyState, [root], null, input, opts);
    if (anchorMsg) parts.push(anchorMsg);
    return parts;
}

function finalizeHostTurn0State(root, agyState, joined) {
    agyState.orientedDirs = Array.isArray(agyState.orientedDirs) ? agyState.orientedDirs : [];
    const rootKey = resolve(root);
    if (!agyState.orientedDirs.includes(rootKey) && !agyState.orientedRepos?.[rootKey] && agyState.turn0Matched) {
        agyState.orientedDirs.push(rootKey);
    }
    if (agyState.turn0Matched && joined) {
        agyState.seenSpans = agyState.seenSpans && typeof agyState.seenSpans === 'object' ? agyState.seenSpans : {};
        const touchedKeys = recordEmittedRetrievalTextSpans(agyState.seenSpans, joined, '');
        for (const k of touchedKeys) stampSeenMtime(agyState, k, [root]);
        agyState.turn0SeenKeys = [...touchedKeys];
    }
}

export async function handleTurn0Hook(hostKind, input, opts = {}) {
    const rawDir = resolveHostProjectDir(input, opts.envFlags);
    const root = nearestPlexerRoot(rawDir)?.root ?? rawDir;
    if (isIsolatedBenchDir(root, opts.envFlags)) return emitHookPayload(formatHostTurn0Output(hostKind, ''), opts);
    const rawPrompt = String(input?.prompt ?? input?.userPrompt ?? input?.lastUserInput ?? input?.agentMessage ?? '').trim();
    await refreshWorkspaceDirs([root], { ...opts, prompt: rawPrompt });
    if (!existsSync(contextDirFor(root))) return emitHookPayload(formatHostTurn0Output(hostKind, ''), opts);
    const sid = resolveHostSessionId(input, opts.envFlags);
    const agyState = readEngineSession(sid, opts);
    const cfg = resolveHookMiddlewareCfg(root, opts);
    const parts = buildHostTurn0Parts(hostKind, root, rawPrompt, input, agyState, cfg, opts);
    const joined = parts.length > 0 ? fitAgyEphemeral(parts.join('\n\n'), 12000) : '';
    finalizeHostTurn0State(root, agyState, joined);
    saveAgyContext(sid, agyState, opts);
    return emitHookPayload(formatHostTurn0Output(hostKind, joined), opts);
}
