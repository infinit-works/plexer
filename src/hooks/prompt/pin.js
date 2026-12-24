import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { STRONG_FLOOR } from '../../ask/fuse.js';
import { completeShortBody, isExplicitlyNamedHit } from '../format.js';
import { loadGraphCached } from '../../context/graph-store.js';
import { nearestPlexerRoot } from '../../graph/root.js';
import { tryRealpath } from '../../util/fs.js';
import { contextDirFor } from '../../util/paths.js';
import { fmtLine, hasInlinedLine, resolveSafeRepoFile } from '../../util/spans.js';
import { countHitSubsystemDirs, resolveHookBudgets, splitSourceBlocks, trimHelperBlocksToFit } from './budget.js';
import { detectPromptIntent } from './intent.js';
import { computeCoEditPointers, computeCoupledArtifactsForHits, qualifyBareMethodHits, searchPromptContext } from './search.js';
import { mentionsRepoPath, pinnedHits, pointerCovers, pointersOverlap } from './claude-pin.js';
import { inlineCoupledEditContext, pruneDisconnectedUnpinnedHits } from './coupled-inline.js';

const byteLen = (s) => Buffer.byteLength(s ?? '', 'utf8');

function isPinCoveredByRankedHits(p, rankedHits, covers) {
    if (!p.a || !p.b || /\/\/ (?:delegator|caller|constructor) in /.test(p.code ?? '')) return false;
    const pFile = (p.pointer ?? '').split(':')[0], pBytes = byteLen(p.code);
    const covering = rankedHits.find((h) => h.code
        && ((h.pointer === p.pointer && byteLen(h.code) >= pBytes)
            || (!h.code.includes('omitted)') && !h.code.includes('excerpt of') && (h.pointer ?? '').split(':')[0] === pFile
                && ((hasInlinedLine(h.code, p.a) && hasInlinedLine(h.code, p.b)) || covers(h.pointer, p.pointer)))));
    if (!covering) return false;
    covering.pinned = true;
    if (covering.title && !covering.title.includes('(named in prompt)')) covering.title = `${covering.title} (named in prompt)`;
    return true;
}

function hasDuplicateInlinedSpan(h, p, overlaps) {
    if (!h.code || !p.code || !overlaps(p.pointer, h.pointer)) return false;
    const nums = (c) => new Set([...String(c).matchAll(/^L?(\d+):/gm)].map((m) => Number(m[1])));
    const hL = nums(h.code), pL = nums(p.code);
    if (!hL.size || !pL.size) return false;
    let shared = 0;
    for (const ln of pL) if (hL.has(ln)) shared++;
    return shared >= 4 || shared / Math.min(hL.size, pL.size) >= 0.5;
}

function inheritRankedHitEnrichments(p, rankedHits, overlaps) {
    for (const h of rankedHits) {
        if (!overlaps(p.pointer, h.pointer)) continue;
        if (h.related && !p.related) p.related = h.related;
        if (h.callSites && !p.callSites) { p.callSites = h.callSites; p.wantsCallSites = h.wantsCallSites; }
        if (h.otherSymbols && !p.otherSymbols) p.otherSymbols = h.otherSymbols;
    }
}

function trimOneOverflowHit(h, mp, totalCodeBytes, maxTotalBytes) {
    const blocks = splitSourceBlocks(h.code);
    const partial = !mp?.code && blocks.length > 1
        ? trimHelperBlocksToFit(h.code, totalCodeBytes, maxTotalBytes + 450) : null;
    const fallback = mp?.code ?? partial;
    const fb = fallback ? byteLen(fallback) : Infinity;
    const allowance = partial && partial !== blocks[0] ? 450 : 0;
    if (fallback && totalCodeBytes + fb <= maxTotalBytes + allowance) {
        h.code = fallback;
        return fb;
    }
    const primary = blocks[0];
    if (blocks.length > 1 && totalCodeBytes + byteLen(primary) <= maxTotalBytes) {
        h.code = primary;
        return byteLen(primary);
    }
    delete h.code;
    return 0;
}

function trimRestHitCodeToBudget(rest, pins, rawPins, { pointerCovers: covers, pointersOverlap: overlaps }, opts = {}) {
    const budgets = resolveHookBudgets(opts);
    for (const h of rest) {
        if (h.pinned || !h.code) continue;
        const covBytes = pins.filter((p) => covers(h.pointer, p.pointer)).reduce((a, p) => a + byteLen(p.code), 0);
        if (covBytes >= 1200 || pins.some((p) => hasDuplicateInlinedSpan(h, p, overlaps))) delete h.code;
    }
    const pinnedRest = rest.filter((h) => h.pinned);
    const pinnedInlined = pins.filter((p) => p?.code).length + pinnedRest.filter((h) => h.code).length;
    let totalBytes = pins.reduce((a, p) => a + byteLen(p.code), 0) + pinnedRest.reduce((a, h) => a + byteLen(h.code), 0);
    let restInlined = 0;
    const maxTotalBytes = opts?.maxTotalBytesOverride ?? budgets.editTotalBytes ?? 4600;
    const maxRestInlined = Math.max(0, Math.min(opts?.narrowPrompt ? 1 : 2, 3 - pinnedInlined));
    const inlinedFiles = new Set([...pins, ...pinnedRest].map((p) => (p.pointer ?? '').split(':')[0]).filter(Boolean));
    const matchPin = (h) => h.code ? rawPins.find((p) => p.a && p.b && (h.pointer ?? '').split(':')[0] === (p.pointer ?? '').split(':')[0] && hasInlinedLine(h.code, p.a) && hasInlinedLine(h.code, p.b)) : null;

    for (const distinctFirst of [true, false]) {
        for (const pass of [true, false]) {
            for (const h of rest) {
                const mp = matchPin(h);
                const hFile = (h.pointer ?? '').split(':')[0];
                if (h.pinned || !h.code || Boolean(mp) !== pass || distinctFirst !== Boolean(hFile && !inlinedFiles.has(hFile))) continue;
                if (restInlined >= maxRestInlined) { delete h.code; continue; }
                const hb = byteLen(h.code);
                if (totalBytes + hb <= maxTotalBytes) {
                    totalBytes += hb;
                    restInlined++;
                    if (hFile) inlinedFiles.add(hFile);
                    continue;
                }
                const added = trimOneOverflowHit(h, mp, totalBytes, maxTotalBytes);
                if (added > 0) {
                    totalBytes += added;
                    restInlined++;
                    if (hFile) inlinedFiles.add(hFile);
                }
            }
        }
    }
}

export function backfillCompactPointerHits(root, hits, maxTotalBytes, covers, opts = {}) {
    if (opts?.narrowPrompt || !root || !hits?.length) return;
    let totalBytes = hits.reduce((a, h) => a + byteLen(h?.code), 0);
    let inlinedCount = hits.filter((h) => h?.code).length;
    if (inlinedCount >= 3 || totalBytes >= Math.floor(maxTotalBytes * 0.90)) return;
    const cache = new Map();
    const absRoot = resolve(root);
    const realRoot = tryRealpath(absRoot);
    if (!realRoot) return;
    for (const h of hits.slice(0, 5)) {
        if (inlinedCount >= 3) break;
        if (!h || h.code || !h.pointer) continue;
        const m = /^([^:,]+):L(\d+)(?:-L(\d+))?/.exec(String(h.pointer).split(',')[0].trim());
        if (!m || /\.d\.[cm]?ts$/i.test(m[1])) continue;
        const file = m[1], a = Number(m[2]), b = m[3] ? Number(m[3]) : a;
        if (!Number.isFinite(a) || !Number.isFinite(b) || b < a || b - a + 1 > 24) continue;
        const normPtr = `${file}:L${a}-L${b}`;
        if (hits.some((o) => o?.code && (covers(o.pointer, normPtr) || ((o.pointer ?? '').split(':')[0] === file && hasInlinedLine(o.code, a) && hasInlinedLine(o.code, b))))) continue;
        let lines = cache.get(file);
        if (lines === undefined) {
            const safe = resolveSafeRepoFile(absRoot, realRoot, file);
            try { lines = safe?.stat?.isFile() && safe.stat.size <= 512_000 ? readFileSync(safe.realFile, 'utf8').split(/\r?\n/) : null; } catch { lines = null; }
            cache.set(file, lines);
        }
        const end = lines ? Math.min(lines.length, b) : 0;
        if (!lines || a < 1 || a > end) continue;
        const block = lines.slice(a - 1, end).map((l, i) => fmtLine(a + i, l)).join('\n');
        const bytes = byteLen(block);
        if (bytes > 1050 || totalBytes + bytes > maxTotalBytes) continue;
        h.code = block;
        totalBytes += bytes;
        inlinedCount++;
    }
}

function scopeDuplicateDefinitions(hits, prompt) {
    if (hits.length < 2 || !/[\\/]/.test(prompt) || /\b(?:compare|both|all|across|every|elsewhere|other|usages?|references?)\b/i.test(prompt)) return hits;
    const text = String(prompt).replaceAll('\\', '/');
    const key = (h, path) => `${path.split('/').pop()}:${h.title}`;
    const named = new Set(), targets = new Set();
    for (const h of hits) {
        const path = h.pointer?.split(':')[0];
        if (!h.title || !mentionsRepoPath(text, path)) continue;
        named.add(path);
        targets.add(key(h, path));
    }
    if (!targets.size) return hits;
    return hits.filter((h) => {
        const path = h.pointer?.split(':')[0];
        return !path || named.has(path) || !targets.has(key(h, path));
    });
}

// A weak keyword match should not seed more tests or co-edits when
// a complete, named target already resolves a focused request.
function linkedPromptFiles(graph, file) {
    const nodes = graph?._nodesByPath?.get(file);
    if (!nodes?.length || !graph._inEdges || !graph._outEdges || !graph._byId) return null;
    const linked = new Set([file]);
    let remaining = 512;
    for (const node of nodes) {
        for (const edges of [graph._inEdges.get(node.id), graph._outEdges.get(node.id)]) {
            if (!edges) continue;
            remaining -= edges.length;
            if (remaining < 0) return null;
            for (const edge of edges) {
                const peer = edge.source === node.id ? edge.target : edge.source;
                linked.add(graph._byId.get(peer)?.path ?? peer);
            }
        }
    }
    return linked;
}

function focusPromptHits(hits, graph, prompt, opts) {
    const top = hits[0];
    if (hits.length < 2 || !top?.pointer || !top.completeSpan || opts.planMode || opts.forceReadOnly
        || !hits.some((hit) => hit.score < STRONG_FLOOR) || !isExplicitlyNamedHit(top, prompt, true)
        || !completeShortBody(top)) return hits;
    const prose = prompt.replace(/`[^`\n]+`/g, ' ');
    if (/\b(?:across|all|every|both|compare|trace|audit|diagnose|investigate|references?|callers?|dependencies|downstream|upstream)\b/i.test(prose)) return hits;
    const file = top.pointer.split(':')[0];
    if (hits.some((hit) => hit.pointer?.split(':')[0] !== file
        && (hit.score >= STRONG_FLOOR || isExplicitlyNamedHit(hit, prompt)))) return hits;
    const linked = linkedPromptFiles(graph, file);
    if (!linked) return hits;
    return hits.filter((hit) => !(hit.score < STRONG_FLOOR) || hit.subQueryTopHit
        || linked.has(hit.pointer?.split(':')[0]) || isExplicitlyNamedHit(hit, prompt));
}

function finalizePinnedPromptContext(dir, prompt, opts = {}, pinApi) {
    opts = opts ?? {};
    const { pinnedHits: runPins, pointerCovers: covers, pointersOverlap: overlaps } = pinApi;
    const budgetTier = opts.budgetTier ?? opts.qualityProfile ?? 'default';
    const narrowPrompt = Boolean(opts.narrowPrompt);
    const res = searchPromptContext(dir, prompt, opts);
    const isEdit = !opts.forceReadOnly && (res?.isEditPrompt ?? detectPromptIntent(prompt, opts).editEnvelope);
    if (isEdit && res?.hits && !res.wantsCallSites) res.hits = scopeDuplicateDefinitions(res.hits, prompt);
    const rankedHits = res?.hits ?? [];
    const distinctFiles = new Set(rankedHits.map((h) => (h.pointer ?? '').split(':')[0]).filter(Boolean)).size;
    const budgets = resolveHookBudgets({ ...opts, budgetTier, multiFileEdit: Boolean(isEdit && !narrowPrompt && (res?.multiQuery || distinctFiles >= 3)) });

    const pins = [];
    let rawPins = [], graph = null, ctxDir = null, root = dir;
    try {
        root = nearestPlexerRoot(dir)?.root ?? dir;
        ctxDir = contextDirFor(root);
        graph = loadGraphCached(ctxDir);
        const hintFiles = res?.allFiles ?? [...new Set(rankedHits.map((h) => (h.pointer ?? '').split(':')[0]).filter(Boolean))];
        if (isEdit && budgets.pinMax > 0) {
            rawPins = runPins(root, graph, prompt, { budgetBytes: budgets.pinBytes, maxPins: budgets.pinMax, hintFiles, budgetTier, narrowPrompt, contiguous: true });
        } else if (!isEdit && budgets.pinMax > 0) {
            const pf = /([A-Za-z0-9_.-]+\.(?:py|go|js|ts|tsx|jsx|mjs|cjs|luau|lua|rs|c|cc|cpp|h|hpp|java|rb|php|cs|swift|kt|scala))/.exec(String(prompt ?? ''))?.[1];
            const topCovers = Boolean(rankedHits[0]?.code && (!pf || (rankedHits[0]?.pointer ?? '').split(':')[0].includes(pf)));
            if (!(narrowPrompt && topCovers)) {
                const cands = runPins(root, graph, prompt, { budgetBytes: Math.min(budgets.pinBytes ?? 4800, budgets.qaMergedBytes), maxPins: budgets.pinMax, hintFiles, budgetTier, narrowPrompt });
                if (cands.length >= 2) rawPins = cands;
            }
        }
        for (const p of rawPins) {
            if (isPinCoveredByRankedHits(p, rankedHits, covers)) continue;
            inheritRankedHitEnrichments(p, rankedHits, overlaps);
            pins.push(p);
        }
    } catch { /* fallback to unpinned hits */ }

    const maxTotalBytes = isEdit ? budgets.editTotalBytes : budgets.qaMergedBytes;
    const attachRaw = (obj) => {
        if (obj && typeof obj === 'object' && typeof prompt === 'string') {
            Object.defineProperty(obj, '_rawPrompt', { value: prompt, enumerable: false, configurable: true, writable: true });
        }
        return obj;
    };

    const focus = (hits) => !res?.multiQuery && !res?.wantsCallSites && !res?.multiRoot
        ? focusPromptHits(hits, graph, prompt, opts) : hits;
    const canPruneEdit = Boolean(isEdit && !res?.multiRoot);
    if (!pins.length) {
        if (res?.hits?.length) {
            res.hits = focus(res.hits);
            if (canPruneEdit) res.hits = pruneDisconnectedUnpinnedHits(res.hits, graph, prompt, opts, linkedPromptFiles);
            backfillCompactPointerHits(root, res.hits, maxTotalBytes, covers, { narrowPrompt });
        }
        if (res?.hits?.length && graph && isEdit) {
            const coEdits = computeCoEditPointers(ctxDir, graph, res.hits);
            if (coEdits.length) res.coEditPointers = coEdits;
            const coupled = computeCoupledArtifactsForHits(graph, res.hits, prompt);
            if (coupled.length) res.coupledArtifacts = coupled;
            inlineCoupledEditContext(root, res.hits, { coEditPointers: coEdits, coupledArtifacts: coupled, prompt, maxTotalBytes, opts });
        }
        return attachRaw(res);
    }

    const rest = rankedHits.filter((h) => !pins.some((p) => covers(p.pointer, h.pointer)));
    const qaCap = !isEdit && countHitSubsystemDirs(rankedHits) >= 3 ? Math.min(budgets.qaMergedBytes, budgets.qaMultiSubsystemMergedBytes ?? 4600) : budgets.qaMergedBytes;
    trimRestHitCodeToBudget(rest, pins, rawPins, { pointerCovers: covers, pointersOverlap: overlaps }, !isEdit ? { ...opts, maxTotalBytesOverride: qaCap } : opts);
    const pinnedRestCount = rest.filter((h) => h.pinned).length;
    const pinnedFiles = new Set([...pins, ...rest.filter((h) => h.pinned)].map((p) => (p.pointer ?? '').split(':')[0]).filter(Boolean));
    const remHits = ((pins.length + pinnedRestCount) >= 3 && !rest.some((h) => !h.pinned && h.code))
        ? rest.filter((h) => h.pinned || !pinnedFiles.has((h.pointer ?? '').split(':')[0])).slice(0, (budgetTier !== 'compact' && !narrowPrompt ? 2 : 1) + pinnedRestCount)
        : rest;
    const finalHitsRaw = focus([...pins, ...remHits]);
    const finalHits = canPruneEdit
        ? pruneDisconnectedUnpinnedHits(finalHitsRaw, graph, prompt, opts, linkedPromptFiles)
        : finalHitsRaw;
    if (graph) qualifyBareMethodHits(graph, finalHits);
    backfillCompactPointerHits(root, finalHits, maxTotalBytes, covers, { narrowPrompt });
    const coEditPointers = isEdit && graph ? computeCoEditPointers(ctxDir, graph, finalHits) : [];
    const coupledArtifacts = isEdit && graph ? computeCoupledArtifactsForHits(graph, finalHits, prompt) : [];
    if (isEdit && graph) {
        inlineCoupledEditContext(root, finalHits, { coEditPointers, coupledArtifacts, prompt, maxTotalBytes, opts });
    }
    return attachRaw({
        ...(res ?? { query: prompt, mode: 'lexical', isEditPrompt: isEdit }),
        hits: finalHits,
        ...(coEditPointers.length ? { coEditPointers } : {}),
        ...(coupledArtifacts.length ? { coupledArtifacts } : {}),
    });
}

export function queryPromptContext(dir, prompt, opts = {}) {
    return finalizePinnedPromptContext(dir, prompt, opts, { pinnedHits, pointerCovers, pointersOverlap });
}
