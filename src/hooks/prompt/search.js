import { join } from 'node:path';
import { ask as runAsk } from '../../ask/ask.js';
import { loadFileCached, loadGraphCached, registerGraphCacheClearer } from '../../context/graph-store.js';
import { scopeOf, scopesOfGraph } from '../../context/scopes.js';
import { nearestPlexerRoot } from '../../graph/root.js';
import { linkTestsForGraph } from '../../context/test-links.js';
import { federateAsk, readWorkspace } from '../../workspace/workspace.js';
import { isFileLikeNode } from '../../util/fs.js';
import { contextDirFor, isTestPath } from '../../util/paths.js';
import { readJson, readStats } from '../../util/state.js';
import { collectCoupledArtifacts } from '../engine/drift-links.js';
import { detectPromptIntent } from './intent.js';
import { distillPromptQueries } from './distill.js';
import { countHitSubsystemDirs, enforceMergedHitsBudget, mergeMultiQueryHits, resolveHookBudgets } from './budget.js';

const gitHistoryCache = new Map();
registerGraphCacheClearer(() => gitHistoryCache.clear());
const NON_CODE_FILE_EXT_RE = /\.(?:md|mdx|rst|adoc|txt|json|ya?ml|toml|ini|cfg|conf|lock|svg|png|jpe?g|gif|webp|ico|pdf|csv|html?|css|scss|less)$/i;

export function lastFileScopeHint(dir, lastFile) {
    if (!lastFile) return null;
    let w;
    try {
        w = loadGraphCached(contextDirFor(dir));
    } catch (err) {
        if (!err || typeof err !== 'object' || (!('code' in err) && !(err instanceof SyntaxError))) throw err;
        return null;
    }
    const scopes = w ? scopesOfGraph(w) : [];
    if (scopes.length <= 1) return null;
    const matches = (w.nodes ?? []).filter((n) => isFileLikeNode(n) && (n.path === lastFile || n.path.endsWith(`/${lastFile}`)));
    const prefixes = new Set(matches.map((n) => scopeOf(n.path, scopes).prefix));
    if (prefixes.size !== 1) return null;
    const [prefix] = prefixes;
    return prefix || null;
}

function collectNodesForTargetFiles(graph, targetFiles) {
    const byPath = new Map();
    if (!graph?.nodes || !targetFiles.size) return byPath;
    if (graph._nodesByPath) {
        for (const f of targetFiles) { const list = graph._nodesByPath.get(f); if (list) byPath.set(f, list); }
        return byPath;
    }
    for (const n of graph.nodes) if (n?.path && targetFiles.has(n.path)) (byPath.get(n.path) ?? byPath.set(n.path, []).get(n.path)).push(n);
    return byPath;
}

function collectTargetNodes(hits, graph) {
    const out = [], seen = new Set();
    const nodesByPath = graph._nodesByPath ?? new Map();
    for (const h of hits.slice(0, 4)) {
        const ptr = String(h.pointer ?? '').split(',')[0].trim();
        const colon = ptr.indexOf(':');
        if (colon <= 0) continue;
        const f = ptr.slice(0, colon), sp = ptr.slice(colon + 1);
        if (isTestPath(f)) continue;
        for (const n of nodesByPath.get(f) ?? (graph.nodes ?? []).filter((x) => x.path === f)) {
            if (!isFileLikeNode(n) && n.span === sp && !seen.has(n.id)) { seen.add(n.id); out.push(n); }
        }
    }
    return out;
}

export function computeCoupledArtifactsForHits(graph, hits, prompt = '') {
    if (!graph || !hits?.length) return [];
    const hitPaths = [...new Set(hits.map((h) => String(h.pointer ?? '').split(':')[0]).filter(Boolean))];
    if (!hitPaths.length) return [];
    return collectCoupledArtifacts(graph, hitPaths, collectTargetNodes(hits, graph).map((n) => n.id), { contextText: prompt, maxItems: 3 });
}

export function computeCoEditPointers(ctxDir, graph, hits) {
    if (!graph || !hits?.length) return [];
    const shownFiles = new Set(hits.map((h) => String(h.pointer ?? '').split(':')[0]).filter(Boolean));
    const primaryFiles = [...shownFiles].filter((f) => !isTestPath(f)).slice(0, 3);
    if (!primaryFiles.length) return [];
    const byId = graph._byId ?? new Map((graph.nodes ?? []).map((n) => [n.id, n]));
    const targetNodes = collectTargetNodes(hits, graph);
    const pointers = [];
    const seen = new Set(shownFiles);

    const addCallPeers = (dirKey, otherKey, arrow) => {
        for (const tn of targetNodes) {
            const edges = graph[dirKey] ? graph[dirKey].get(tn.id) : (graph.edges ?? []).filter((e) => e[dirKey === '_inEdges' ? 'target' : 'source'] === tn.id);
            for (const e of edges ?? []) {
                if (e.relation !== 'calls' || e.typeOnly) continue;
                const peer = byId.get(e[otherKey]);
                if (!peer?.path || isFileLikeNode(peer) || isTestPath(peer.path) || seen.has(peer.path)) continue;
                seen.add(peer.path);
                pointers.push(`${peer.span ? `${peer.path}:${peer.span}` : peer.path} (${arrow} ${tn.name})`);
                if (pointers.length >= 2) return;
            }
        }
    };
    addCallPeers('_inEdges', 'source', '←');
    if (pointers.length < 2) addCallPeers('_outEdges', 'target', '→');

    if (pointers.length < 3) {
        const seedIds = new Set([...primaryFiles, ...targetNodes.map((n) => n.id)]);
        const tryAdd = (peerId, tag) => {
            if (pointers.length >= 3) return true;
            const peerPath = byId.get(peerId)?.path ?? (typeof peerId === 'string' && !peerId.includes('::') ? peerId : '');
            if (!peerPath || isTestPath(peerPath) || seen.has(peerPath)) return false;
            seen.add(peerPath);
            pointers.push(`${peerPath} (${tag})`);
            return pointers.length >= 3;
        };
        const scan = (edges) => {
            for (const e of edges ?? []) {
                if (e.broken) continue;
                if (e.relation === 'reexports' && seedIds.has(e.target) && !seedIds.has(e.source) && tryAdd(e.source, 'barrel')) return true;
                if (e.relation === 'schema_link') {
                    if (seedIds.has(e.target) && !seedIds.has(e.source) && tryAdd(e.source, 'schema')) return true;
                    if (seedIds.has(e.source) && !seedIds.has(e.target) && tryAdd(e.target, 'schema')) return true;
                }
            }
            return false;
        };
        if (graph._inEdges || graph._outEdges) {
            for (const id of seedIds) if (scan(graph._inEdges?.get(id)) || scan(graph._outEdges?.get(id))) break;
        } else scan(graph.edges);
    }

    const hist = pointers.length < 3 && ctxDir ? loadFileCached(gitHistoryCache, join(ctxDir, '.cache', 'git-history.json'), () => readJson(join(ctxDir, '.cache', 'git-history.json'))) : null;
    if (hist?.coChanges && typeof hist.coChanges === 'object') {
        for (const pf of primaryFiles) {
            for (const c of hist.coChanges[pf] ?? []) {
                if (!c?.file || seen.has(c.file) || isTestPath(c.file) || (c.coCommits ?? 0) < 3 || (c.couplingRatio ?? 0) < 0.5 || !byId.has(c.file)) continue;
                seen.add(c.file);
                pointers.push(`${c.file} (co-changed ${Math.round(c.couplingRatio * 100)}%)`);
                if (pointers.length >= 3) break;
            }
            if (pointers.length >= 3) break;
        }
    }
    if (pointers.length < 4) {
        try {
            const tl = linkTestsForGraph(graph);
            let best = null;
            for (const tn of targetNodes) { best = tl.testsForSymbol(tn.id, tn.path, true).find((t) => !seen.has(t.testFile)); if (best) break; }
            if (!best && typeof tl.testsForFile === 'function') {
                for (const pf of primaryFiles) { best = tl.testsForFile(pf)?.find?.((t) => !seen.has(t.testFile)) ?? null; if (best) break; }
            }
            if (best?.testFile) pointers.push(`${best.testFile} [test]`);
        } catch { /* optional */ }
    }
    return pointers.slice(0, 4);
}

function runScopedPromptQueries(root, contextDir, queries, intent, scope, opts = {}) {
    if (readWorkspace(root, contextDir)) return federateAsk(root, contextDir, queries[0], { limit: 3, source: true, in: scope ?? undefined });
    const budgets = resolveHookBudgets(opts);
    const geminiProfile = Boolean(opts?.geminiProfile);
    const baseOpts = {
        source: true, wantsCallSites: intent.wantsCallSites, editEnvelope: intent.editEnvelope, geminiProfile,
        ...(opts?.neonHighProfile ? { neonHighProfile: true } : {}),
        ...(opts?.antiDoublePay !== undefined ? { antiDoublePay: opts.antiDoublePay } : {}),
        includeRankingMetadata: false, contextDir, in: scope ?? undefined,
    };
    if (queries.length === 1) {
        const single = runAsk(root, queries[0], {
            ...baseOpts, limit: 4, maxHitsToInline: budgets.singleQueryInline,
            maxSourceBytes: intent.editEnvelope ? budgets.editSingleHitBytes : budgets.qaSingleHitBytes,
            suppressExploratorySource: !intent.editEnvelope,
        });
        if (single) { single.isEditPrompt = intent.editEnvelope; single.wantsCallSites = Boolean(intent.wantsCallSites); }
        return single;
    }
    const seen = new Set();
    const results = queries.map((q, qIdx) => {
        const maxSourceBytes = intent.editEnvelope ? budgets.editMultiHitBytes
            : (intent.wantsCallSites ? (qIdx === 0 ? budgets.qaMultiHitBytes + 1100 : 2600)
                : (queries.length >= 3 ? Math.min(budgets.qaMultiHitBytes, Math.max(850, Math.floor((budgets.qaMergedBytes * 0.9) / queries.length))) : budgets.qaMultiHitBytes));
        const r = runAsk(root, q, {
            ...baseOpts, limit: 3, subQueryIndex: qIdx, seenPointers: seen, maxSourceBytes,
            maxHitsToInline: (qIdx === 0 && !intent.editEnvelope && intent.wantsCallSites) ? 2 : Math.max(1, budgets.multiQueryInline),
        });
        if (r?.hits?.[0]) r.hits[0].subQueryTopHit = true;
        return r;
    });
    const mergedHits = mergeMultiQueryHits(results, intent.editEnvelope);
    enforceMergedHitsBudget(mergedHits, intent, queries.length, budgets);
    const topHits = mergedHits.slice(0, geminiProfile ? 4 : (queries.length >= 4 ? 5 : 4));
    const fileQueryCount = new Map();
    for (const r of results) for (const f of new Set((r?.hits ?? []).map((h) => (h.pointer ?? '').split(':')[0]).filter(Boolean))) fileQueryCount.set(f, (fileQueryCount.get(f) ?? 0) + 1);
    const multiQueryFiles = [...fileQueryCount.entries()].filter(([, c]) => c >= 2).map(([f]) => f);
    const highSub = results.filter((r) => r?.confidenceTier === 'high').length;
    const maxStrong = Math.max(0, ...results.map((r) => r?.coverageStrong ?? 0));
    const confidenceTier = (countHitSubsystemDirs(topHits) >= 3 && !topHits.some((h) => h.pinned) ? (highSub >= 2 || (highSub >= 1 && maxStrong >= 0.30)) : highSub >= 1) ? 'high' : 'exploratory';
    return {
        query: queries.join(' ; '), mode: 'lexical', hits: topHits, isEditPrompt: intent.editEnvelope,
        wantsCallSites: Boolean(intent.wantsCallSites), multiQuery: true, queryCount: queries.length, confidenceTier,
        allFiles: [...new Set([...results.map((r) => (r?.hits?.[0]?.pointer ?? '').split(':')[0]).filter(Boolean), ...topHits.filter((h) => h.code || !h.title?.includes(' · type')).map((h) => (h.pointer ?? '').split(':')[0]).filter(Boolean), ...multiQueryFiles])],
        coverage: Math.max(...results.map((r) => r?.coverage ?? 0)),
        coverageStrong: maxStrong,
    };
}

export function qualifyBareMethodHits(graph, hits) {
    if (!graph?.nodes || !hits?.length) return;
    const targets = [], targetFiles = new Set();
    for (const h of hits) {
        if (!h?.pointer || !h?.title || !/·\s*method\b/i.test(String(h.title))) continue;
        const rawSym = String(h.title).split(' · ')[0].replace(/\s*\(named in prompt\)\s*$/, '').trim();
        if (!rawSym || /[.#]|::/.test(rawSym)) continue;
        const pm = /^([^:,]+):L?(\d+)/.exec(String(h.pointer).trim());
        if (!pm) continue;
        targets.push({ h, rawSym, file: pm[1], line: Number(pm[2]) });
        targetFiles.add(pm[1]);
    }
    if (!targets.length) return;
    const byPath = collectNodesForTargetFiles(graph, targetFiles);
    for (const { h, rawSym, file, line } of targets) {
        let bestOwner = null, bestSpan = Infinity;
        for (const n of byPath.get(file) ?? []) {
            if (!n?.name || !/^(?:class|struct|interface|trait|impl)$/i.test(String(n.kind ?? ''))) continue;
            const sm = /^L?(\d+)(?:-L?(\d+))?/.exec(String(n.span ?? ''));
            if (!sm) continue;
            const s = Number(sm[1]), e = sm[2] ? Number(sm[2]) : s;
            if (line >= s && line <= e && e - s < bestSpan) { bestSpan = e - s; bestOwner = String(n.name).trim(); }
        }
        if (bestOwner && bestOwner !== rawSym) h.title = String(h.title).replace(rawSym, `${bestOwner}.${rawSym}`);
    }
}

function attachSameFileSiblingsForLargeHits(root, contextDir, chosen, prompt) {
    if (!chosen?.hits?.length) return;
    try {
        const g = loadGraphCached(contextDir ?? contextDirFor(root));
        if (!g?.nodes) return;
        qualifyBareMethodHits(g, chosen.hits);
        const promptLow = String(prompt ?? '').toLowerCase();
        const promptWords = new Set(promptLow.match(/[a-z][a-z0-9_]{2,}/g) ?? []);
        const existingSyms = new Set(chosen.hits.map((h) => String(h?.title ?? '').split(' · ')[0].replace(/\s*\(named in prompt\)\s*$/, '').trim().toLowerCase()));
        const targets = [], targetFiles = new Set();
        for (const h of chosen.hits.slice(0, 2)) {
            if (!h?.pointer || h.fileSiblings?.length) continue;
            const m = /^([^:,]+):L?(\d+)(?:-L?(\d+))?/.exec(String(h.pointer).trim());
            if (!m) continue;
            const start = Number(m[2]), end = m[3] ? Number(m[3]) : start;
            if (end - start + 1 <= 60 && !/\b(?:class|struct|interface|trait|module)\b/i.test(String(h.title ?? ''))) continue;
            targets.push({ h, file: m[1], start, end });
            targetFiles.add(m[1]);
        }
        if (!targets.length) return;
        const byPath = collectNodesForTargetFiles(g, targetFiles);
        for (const { h, file, start, end } of targets) {
            const nodes = byPath.get(file);
            if (!nodes || nodes.length <= 2) continue;
            const cands = [];
            for (const n of nodes) {
                if (!n?.name || isFileLikeNode(n)) continue;
                const rawName = String(n.name), bare = (rawName.split(/[.:#]/).pop() ?? rawName).trim();
                if (bare.length < 3 || bare.startsWith('__') || existingSyms.has(bare.toLowerCase()) || existingSyms.has(rawName.toLowerCase())) continue;
                let rank = (promptLow.includes(bare.toLowerCase()) ? 10 : 0)
                    + (['class', 'interface', 'struct'].includes(n.kind) ? 2 : 0) + (n.exported ? 1 : 0);
                for (const tok of bare.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z0-9]+/)) if (tok.length >= 3 && promptWords.has(tok)) rank += 3;
                const line = Number(/^L?(\d+)/.exec(String(n.span ?? ''))?.[1] ?? 0);
                if (line >= start && line <= end) rank += 1.5;
                cands.push({ name: bare, line, rank });
            }
            cands.sort((a, b) => b.rank - a.rank || a.line - b.line);
            const picked = [...new Set(cands.map((c) => c.name))].slice(0, 5);
            if (picked.length) h.fileSiblings = picked;
        }
    } catch { /* non-fatal */ }
}

export function searchPromptContext(dir, prompt, opts = {}) {
    const root = nearestPlexerRoot(dir)?.root ?? dir;
    const scopeHint = lastFileScopeHint(root, readStats(root)?.lastFile);
    const contextDir = process.env.PLEXER_DIR ? contextDirFor(root) : undefined;
    let fileCount = 0, codeFileCount = 0;
    try {
        const g = loadGraphCached(contextDir ?? contextDirFor(root));
        if (g?.nodes) {
            if (typeof g._fileCount !== 'number') {
                let c = 0, cc = 0;
                for (const n of g.nodes) if (isFileLikeNode(n)) { c++; if (n.kind === 'file' && !NON_CODE_FILE_EXT_RE.test(String(n.path ?? ''))) cc++; }
                Object.defineProperty(g, '_fileCount', { value: c, enumerable: false, configurable: true, writable: true });
                Object.defineProperty(g, '_codeFileCount', { value: cc, enumerable: false, configurable: true, writable: true });
            }
            fileCount = g._fileCount; codeFileCount = g._codeFileCount;
        }
    } catch { /* ignore */ }
    try {
        const intent = detectPromptIntent(prompt, opts);
        const queries = distillPromptQueries(root, contextDir, prompt);
        let chosen = runScopedPromptQueries(root, contextDir, queries, intent, scopeHint, opts);
        const actionable = Boolean(chosen?.hits?.length && ((chosen.coverageStrong ?? 0) >= 0.15 || chosen.confidenceTier === 'high' || (chosen.hits[0]?.code && (chosen.hits[0].score ?? 0) >= 0.35)));
        if (scopeHint && !actionable) {
            const unscoped = runScopedPromptQueries(root, contextDir, queries, intent, null, opts);
            const uS = unscoped?.coverageStrong ?? 0, sS = chosen?.coverageStrong ?? 0;
            if (unscoped?.hits?.length && (!chosen?.hits?.length || uS > sS || (uS === sS && (unscoped.coverage ?? 0) > (chosen.coverage ?? 0)))) chosen = unscoped;
        }
        if (chosen && typeof chosen === 'object') {
            chosen.repoFileCount = fileCount;
            chosen.repoCodeFileCount = codeFileCount;
            attachSameFileSiblingsForLargeHits(root, contextDir, chosen, prompt);
        }
        return chosen;
    } catch (err) {
        if (process.env.PLEXER_DEBUG) console.error(`[plexer] prompt hook: searchPromptContext failed (${err?.message ?? err})`);
        return null;
    }
}
