import { join } from 'node:path';
import { ask as runAsk } from '../../../ask/ask.js';
import { loadFileCached, loadGraphCached, registerGraphCacheClearer } from '../../../context/graph-store.js';

const gitHistoryCache = new Map();
registerGraphCacheClearer(() => gitHistoryCache.clear());
import { scopeOf, scopesOfGraph } from '../../../context/scopes.js';
import { nearestPlexerRoot } from '../../../graph/root.js';
import { linkTestsForGraph } from '../../../graph/test-links.js';
import { federateAsk, readWorkspace } from '../../../graph/workspace.js';
import { isFileLikeNode } from '../../../util/fs.js';
import { contextDirFor, isTestPath } from '../../../util/paths.js';
import { readJson, readStats } from '../../../util/state.js';
import { collectCoupledArtifacts } from './drift-links.js';
import { detectPromptIntent } from './intent.js';
import { distillPromptQueries } from './distill.js';
import { countHitSubsystemDirs, enforceMergedHitsBudget, mergeMultiQueryHits, resolveHookBudgets } from './budget.js';

export function lastFileScopeHint(dir, lastFile) {
    if (!lastFile) return null;
    try {
        const w = loadGraphCached(contextDirFor(dir));
        if (!w) return null;
        const scopes = scopesOfGraph(w);
        if (scopes.length <= 1) return null;
        const matches = (w.nodes ?? []).filter((n) => isFileLikeNode(n) && (n.path === lastFile || n.path.endsWith(`/${lastFile}`)));
        if (matches.length === 0) {
            console.error(`[plexer] prompt hook: lastFile "${lastFile}" not found in the graph — skipping scope hint`);
            return null;
        }
        const prefixes = new Set(matches.map((n) => scopeOf(n.path, scopes).prefix));
        if (prefixes.size > 1) {
            console.error(`[plexer] prompt hook: lastFile "${lastFile}" matches more than one scope — skipping scope hint`);
            return null;
        }
        const [prefix] = prefixes;
        return prefix === '' ? null : prefix;
    } catch { return null; }
}

function collectTargetNodes(hits, graph, nodesByPath) {
    const out = [];
    const seen = new Set();
    for (const h of hits.slice(0, 4)) {
        const ptr = String(h.pointer ?? '').split(',')[0].trim();
        const colon = ptr.indexOf(':');
        if (colon <= 0) continue;
        const [f, sp] = [ptr.slice(0, colon), ptr.slice(colon + 1)];
        if (isTestPath(f)) continue;
        const list = nodesByPath.get(f) ?? (graph.nodes ?? []).filter((n) => n.path === f);
        for (const n of list) {
            if (!isFileLikeNode(n) && n.span === sp && !seen.has(n.id)) { seen.add(n.id); out.push(n); }
        }
    }
    return out;
}

function appendLinkedTestPointer(graph, targetNodes, primaryFiles, seenCandFiles, pointers) {
    try {
        const testLinks = linkTestsForGraph(graph);
        let best = null;
        for (const tn of targetNodes) {
            best = testLinks.testsForSymbol(tn.id, tn.path, true).find((t) => !seenCandFiles.has(t.testFile));
            if (best) break;
        }
        if (!best && typeof testLinks.testsForFile === 'function') {
            for (const pf of primaryFiles) {
                best = testLinks.testsForFile(pf)?.find?.((t) => !seenCandFiles.has(t.testFile)) ?? null;
                if (best) break;
            }
        }
        if (best?.testFile) { seenCandFiles.add(best.testFile); pointers.push(`${best.testFile} [test]`); }
    } catch { /* optional test link enrichment */ }
}

function addCallPeerFromEdges(edges, otherKey, arrow, targetName, byId, seenCandFiles, pointers) {
    for (const e of edges ?? []) {
        if (e.relation !== 'calls' || e.typeOnly) continue;
        const peer = byId.get(e[otherKey]);
        if (!peer?.path || isFileLikeNode(peer) || isTestPath(peer.path) || seenCandFiles.has(peer.path)) continue;
        seenCandFiles.add(peer.path);
        pointers.push(`${peer.span ? `${peer.path}:${peer.span}` : peer.path} (${arrow} ${targetName})`);
        if (pointers.length >= 2) return true;
    }
    return false;
}

function appendCallPeerPointers(graph, targetNodes, byId, seenCandFiles, pointers) {
    for (const tn of targetNodes) {
        const inEdges = graph._inEdges ? graph._inEdges.get(tn.id) : (graph.edges ?? []).filter((e) => e.target === tn.id);
        if (addCallPeerFromEdges(inEdges, 'source', '←', tn.name, byId, seenCandFiles, pointers)) break;
    }
    if (pointers.length < 2) {
        for (const tn of targetNodes) {
            const outEdges = graph._outEdges ? graph._outEdges.get(tn.id) : (graph.edges ?? []).filter((e) => e.source === tn.id);
            if (addCallPeerFromEdges(outEdges, 'target', '→', tn.name, byId, seenCandFiles, pointers)) break;
        }
    }
}

function appendReexportAndSchemaPointers(graph, targetNodes, primaryFiles, byId, seenCandFiles, pointers) {
    if (pointers.length >= 3) return;
    const seedIds = new Set([...primaryFiles, ...targetNodes.map((n) => n.id)]);
    const tryAdd = (peerId, tag) => {
        if (pointers.length >= 3) return true;
        const peer = byId.get(peerId);
        const peerPath = peer?.path ?? (typeof peerId === 'string' && !peerId.includes('::') ? peerId : '');
        if (!peerPath || isTestPath(peerPath) || seenCandFiles.has(peerPath)) return false;
        seenCandFiles.add(peerPath);
        pointers.push(`${peerPath} (${tag})`);
        return pointers.length >= 3;
    };
    const scanEdges = (edges) => {
        for (const e of edges ?? []) {
            if (e.broken) continue;
            if (e.relation === 'reexports' && seedIds.has(e.target) && !seedIds.has(e.source)) {
                if (tryAdd(e.source, 'barrel')) return true;
            } else if (e.relation === 'schema_link') {
                if (seedIds.has(e.target) && !seedIds.has(e.source) && tryAdd(e.source, 'schema')) return true;
                if (seedIds.has(e.source) && !seedIds.has(e.target) && tryAdd(e.target, 'schema')) return true;
            }
        }
        return false;
    };
    if (graph._inEdges || graph._outEdges) {
        for (const id of seedIds) {
            if (scanEdges(graph._inEdges?.get(id)) || scanEdges(graph._outEdges?.get(id))) return;
        }
    } else {
        scanEdges(graph.edges);
    }
}

export function computeCoupledArtifactsForHits(graph, hits, prompt = '') {
    if (!graph || !Array.isArray(hits) || hits.length === 0) return [];
    const hitFilePaths = [...new Set(hits.map((h) => String(h.pointer ?? '').split(':')[0]).filter(Boolean))];
    if (hitFilePaths.length === 0) return [];
    const targetNodes = collectTargetNodes(hits, graph, graph._nodesByPath ?? new Map());
    const hitIds = targetNodes.map((n) => n.id);
    return collectCoupledArtifacts(graph, hitFilePaths, hitIds, {
        contextText: prompt,
        maxItems: 3,
    });
}

export function computeCoEditPointers(ctxDir, graph, hits) {
    if (!graph || !Array.isArray(hits) || hits.length === 0) return [];
    const shownFiles = new Set(hits.map((h) => String(h.pointer ?? '').split(':')[0]).filter(Boolean));
    const primaryFiles = [...shownFiles].filter((f) => !isTestPath(f)).slice(0, 3);
    if (primaryFiles.length === 0) return [];
    const byId = graph._byId ?? new Map((graph.nodes ?? []).map((n) => [n.id, n]));
    const targetNodes = collectTargetNodes(hits, graph, graph._nodesByPath ?? new Map());
    const pointers = [];
    const seenCandFiles = new Set(shownFiles);
    appendCallPeerPointers(graph, targetNodes, byId, seenCandFiles, pointers);
    appendReexportAndSchemaPointers(graph, targetNodes, primaryFiles, byId, seenCandFiles, pointers);
    const hist = pointers.length < 3 && ctxDir
        ? loadFileCached(gitHistoryCache, join(ctxDir, '.cache', 'git-history.json'), () => readJson(join(ctxDir, '.cache', 'git-history.json')))
        : null;
    if (hist?.coChanges && typeof hist.coChanges === 'object') {
        for (const pf of primaryFiles) {
            for (const c of hist.coChanges[pf] ?? []) {
                if (!c?.file || seenCandFiles.has(c.file) || isTestPath(c.file) || (c.coCommits ?? 0) < 3 || (c.couplingRatio ?? 0) < 0.5 || !byId.has(c.file)) continue;
                seenCandFiles.add(c.file);
                pointers.push(`${c.file} (co-changed ${Math.round(c.couplingRatio * 100)}%)`);
                if (pointers.length >= 3) break;
            }
            if (pointers.length >= 3) break;
        }
    }
    if (pointers.length < 4) appendLinkedTestPointer(graph, targetNodes, primaryFiles, seenCandFiles, pointers);
    return pointers.slice(0, 4);
}

function buildMultiQueryPromptResponse(queries, results, topHits, intent) {
    const fileQueryCount = new Map();
    for (const r of results) {
        for (const f of new Set((r?.hits ?? []).map((h) => (h.pointer ?? '').split(':')[0]).filter(Boolean))) {
            fileQueryCount.set(f, (fileQueryCount.get(f) ?? 0) + 1);
        }
    }
    const multiQueryFiles = [...fileQueryCount.entries()].filter(([, c]) => c >= 2).map(([f]) => f);
    const highSubQueries = results.filter((r) => r?.confidenceTier === 'high').length;
    const hasPinnedHits = topHits.some((h) => h.pinned);
    const multiSubsystem = countHitSubsystemDirs(topHits) >= 3;
    const maxStrong = Math.max(0, ...results.map((r) => r?.coverageStrong ?? 0));
    const confidenceTier = (multiSubsystem && !hasPinnedHits ? (highSubQueries >= 2 || (highSubQueries >= 1 && maxStrong >= 0.30)) : highSubQueries >= 1)
        ? 'high'
        : 'exploratory';
    const subQueryTopFiles = results.map((r) => (r?.hits?.[0]?.pointer ?? '').split(':')[0]).filter(Boolean);
    return {
        query: queries.join(' ; '), mode: 'lexical', hits: topHits, isEditPrompt: intent.editEnvelope,
        multiQuery: true, queryCount: queries.length,
        confidenceTier,
        allFiles: [...new Set([...subQueryTopFiles, ...topHits.filter((h) => h.code || !h.title?.includes(' · type')).map((h) => (h.pointer ?? '').split(':')[0]).filter(Boolean), ...multiQueryFiles])],
        coverage: Math.max(...results.map((r) => r?.coverage ?? 0)),
        coverageStrong: Math.max(...results.map((r) => r?.coverageStrong ?? 0)),
    };
}

function computeSubQueryMaxSourceBytes(qIdx, queryCount, intent, budgets) {
    if (intent.editEnvelope) return budgets.editMultiHitBytes;
    if (qIdx === 0 && intent.wantsCallSites) return budgets.qaMultiHitBytes + 1100;
    if (qIdx > 0 && intent.wantsCallSites) return 2600;
    if (queryCount >= 3) {
        const fairShare = Math.max(850, Math.floor((budgets.qaMergedBytes * 0.9) / queryCount));
        return Math.min(budgets.qaMultiHitBytes, fairShare);
    }
    return budgets.qaMultiHitBytes;
}

function runSinglePromptQuery(root, contextDir, query, intent, scope, budgets, opts) {
    const geminiProfile = Boolean(opts?.geminiProfile);
    const single = runAsk(root, query, {
        limit: (geminiProfile && !opts?.narrowPrompt && intent.editEnvelope) ? 4 : 3,
        source: true,
        maxHitsToInline: budgets.singleQueryInline,
        maxSourceBytes: intent.editEnvelope ? budgets.editSingleHitBytes : budgets.qaSingleHitBytes,
        wantsCallSites: intent.wantsCallSites,
        editEnvelope: intent.editEnvelope,
        geminiProfile,
        ...(opts?.antiDoublePay !== undefined ? { antiDoublePay: opts.antiDoublePay } : {}),
        suppressExploratorySource: !intent.editEnvelope,
        includeRankingMetadata: false,
        contextDir,
        in: scope ?? undefined,
    });
    if (single) single.isEditPrompt = intent.editEnvelope;
    return single;
}

function runMultiPromptQueries(root, contextDir, queries, intent, scope, budgets, opts) {
    const geminiProfile = Boolean(opts?.geminiProfile);
    const seen = new Set();
    const results = queries.map((q, qIdx) => {
        const r = runAsk(root, q, {
            limit: 3,
            source: true,
            subQueryIndex: qIdx,
            maxHitsToInline: (qIdx === 0 && !intent.editEnvelope && intent.wantsCallSites) ? 2 : Math.max(1, budgets.multiQueryInline),
            maxSourceBytes: computeSubQueryMaxSourceBytes(qIdx, queries.length, intent, budgets),
            wantsCallSites: intent.wantsCallSites,
            editEnvelope: intent.editEnvelope,
            geminiProfile,
            ...(opts?.antiDoublePay !== undefined ? { antiDoublePay: opts.antiDoublePay } : {}),
            includeRankingMetadata: false,
            seenPointers: seen,
            contextDir,
            in: scope ?? undefined,
        });
        if (r?.hits?.[0]) r.hits[0].subQueryTopHit = true;
        return r;
    });
    const mergedHits = mergeMultiQueryHits(results, intent.editEnvelope, { geminiProfile });
    enforceMergedHitsBudget(mergedHits, intent, queries.length, budgets);
    const topHits = mergedHits.slice(0, geminiProfile ? 4 : (queries.length >= 4 ? 5 : 4));
    return buildMultiQueryPromptResponse(queries, results, topHits, intent);
}

function runScopedPromptQueries(root, contextDir, queries, intent, scope, opts = {}) {
    if (readWorkspace(root, contextDir)) {
        return federateAsk(root, contextDir, queries[0], { limit: 3, source: true, in: scope ?? undefined });
    }
    const budgets = resolveHookBudgets(opts);
    if (queries.length === 1) {
        return runSinglePromptQuery(root, contextDir, queries[0], intent, scope, budgets, opts);
    }
    return runMultiPromptQueries(root, contextDir, queries, intent, scope, budgets, opts);
}

function getRepoFileCount(root, contextDir) {
    try {
        const g = loadGraphCached(contextDir ?? contextDirFor(root));
        if (!g?.nodes) return 0;
        if (typeof g._fileCount !== 'number') {
            let cnt = 0;
            for (const n of g.nodes) if (isFileLikeNode(n)) cnt++;
            Object.defineProperty(g, '_fileCount', { value: cnt, enumerable: false, configurable: true, writable: true });
        }
        return g._fileCount;
    } catch {
        return 0;
    }
}

function hasActionableScopedHit(chosen) {
    if (!chosen?.hits?.length) return false;
    if ((chosen.coverageStrong ?? 0) >= 0.15) return true;
    const top = chosen.hits[0];
    return Boolean(
        chosen.confidenceTier === 'high'
        || (top?.code && (top.score ?? 0) >= 0.35),
    );
}

export function searchPromptContext(dir, prompt, opts = {}) {
    const root = nearestPlexerRoot(dir)?.root ?? dir;
    const scopeHint = lastFileScopeHint(root, readStats(root)?.lastFile);
    const contextDir = process.env.PLEXER_DIR ? contextDirFor(root) : undefined;
    const repoFileCount = getRepoFileCount(root, contextDir);
    try {
        const intent = detectPromptIntent(prompt, opts);
        const queries = distillPromptQueries(root, contextDir, prompt);
        let chosen = runScopedPromptQueries(root, contextDir, queries, intent, scopeHint, opts);
        if (scopeHint && !hasActionableScopedHit(chosen)) {
            const unscoped = runScopedPromptQueries(root, contextDir, queries, intent, null, opts);
            const uS = unscoped?.coverageStrong ?? 0, sS = chosen?.coverageStrong ?? 0;
            if (unscoped?.hits?.length && (!chosen?.hits?.length || uS > sS || (uS === sS && (unscoped.coverage ?? 0) > (chosen.coverage ?? 0)))) chosen = unscoped;
        }
        if (chosen && typeof chosen === 'object') chosen.repoFileCount = repoFileCount;
        return chosen;
    } catch (err) {
        if (process.env.PLEXER_DEBUG) console.error(`[plexer] prompt hook: searchPromptContext failed (${err?.message ?? err})`);
        return null;
    }
}
