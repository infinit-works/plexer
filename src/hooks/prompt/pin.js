import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadGraphCached } from '../../context/graph-store.js';
import { nearestPlexerRoot } from '../../graph/root.js';
import { contextDirFor } from '../../util/paths.js';
import { fmtLine, hasInlinedLine } from '../../util/spans.js';
import { countHitSubsystemDirs, resolveHookBudgets } from './budget.js';
import { detectPromptIntent } from './intent.js';
import { computeCoEditPointers, computeCoupledArtifactsForHits, qualifyBareMethodHits, searchPromptContext } from './search.js';
import { pinnedHits, pointerCovers, pointersOverlap } from './claude-pin.js';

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
    let partial = !mp?.code && h.code.includes('\n\n// ') ? h.code : null;
    while (partial?.includes('\n\n// ') && totalCodeBytes + byteLen(partial) > maxTotalBytes + 450) partial = partial.slice(0, partial.lastIndexOf('\n\n// '));
    const fallback = mp?.code ?? partial ?? (h.code.includes('\n\n// ') ? h.code.slice(0, h.code.indexOf('\n\n// ')) : null);
    const fb = fallback ? byteLen(fallback) : Infinity;
    if (fallback && totalCodeBytes + fb <= maxTotalBytes + (partial?.includes('\n\n// ') ? 450 : 0)) {
        h.code = fallback;
        return fb;
    }
    if (mp?.code && h.code.includes('\n\n// ')) {
        const primary = h.code.slice(0, h.code.indexOf('\n\n// '));
        if (totalCodeBytes + byteLen(primary) <= maxTotalBytes) { h.code = primary; return byteLen(primary); }
        delete h.code; return 0;
    }
    const room = maxTotalBytes + 450 - totalCodeBytes;
    if (room >= 450 && h.code) {
        const kept = [];
        let used = 0;
        for (const l of h.code.split('\n')) {
            const lb = byteLen(l) + 1;
            if (used + lb > room) break;
            kept.push(l);
            used += lb;
        }
        if (kept.length >= 6) { h.code = kept.join('\n'); return used; }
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
    const maxRestInlined = Math.max(0, Math.min(opts?.geminiProfile ? (opts?.narrowPrompt ? 1 : 2) : ((pins.length + pinnedRest.length) >= 2 ? 2 : 3), 3 - pinnedInlined));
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
            const abs = join(root, file);
            try { lines = existsSync(abs) ? readFileSync(abs, 'utf8').split(/\r?\n/) : null; } catch { lines = null; }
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

function finalizePinnedPromptContext(dir, prompt, opts = {}, pinApi) {
    opts = opts ?? {};
    const { pinnedHits: runPins, pointerCovers: covers, pointersOverlap: overlaps } = pinApi;
    const geminiProfile = Boolean(opts.geminiProfile), fastProfile = Boolean(opts.fastProfile), narrowPrompt = Boolean(opts.narrowPrompt);
    const res = searchPromptContext(dir, prompt, opts);
    const isEdit = !opts.forceReadOnly && (res?.isEditPrompt ?? detectPromptIntent(prompt, opts).editEnvelope);
    const rankedHits = res?.hits ?? [];
    const distinctFiles = new Set(rankedHits.map((h) => (h.pointer ?? '').split(':')[0]).filter(Boolean)).size;
    const budgets = resolveHookBudgets({ ...opts, multiFileEdit: Boolean(isEdit && !narrowPrompt && (res?.multiQuery || distinctFiles >= 3)) });

    const pins = [];
    let rawPins = [], graph = null, ctxDir = null, root = dir;
    try {
        root = nearestPlexerRoot(dir)?.root ?? dir;
        ctxDir = contextDirFor(root);
        graph = loadGraphCached(ctxDir);
        const hintFiles = res?.allFiles ?? [...new Set(rankedHits.map((h) => (h.pointer ?? '').split(':')[0]).filter(Boolean))];
        if (isEdit && budgets.pinMax > 0) {
            rawPins = runPins(root, graph, prompt, { budgetBytes: budgets.pinBytes, maxPins: budgets.pinMax, hintFiles, geminiProfile, fastProfile, narrowPrompt, contiguous: true });
        } else if (geminiProfile && !isEdit && !opts.forceReadOnly && budgets.pinMax > 0) {
            const pf = /([A-Za-z0-9_.-]+\.(?:py|go|js|ts|tsx|jsx|mjs|cjs|luau|lua|rs|c|cc|cpp|h|hpp|java|rb|php|cs|swift|kt|scala))/.exec(String(prompt ?? ''))?.[1];
            const topCovers = Boolean(rankedHits[0]?.code && (!pf || (rankedHits[0]?.pointer ?? '').split(':')[0].includes(pf)));
            if (!(narrowPrompt && topCovers)) {
                const cands = runPins(root, graph, prompt, { budgetBytes: Math.min(budgets.pinBytes ?? 4800, budgets.qaMergedBytes), maxPins: budgets.pinMax, hintFiles, geminiProfile: true, fastProfile, narrowPrompt });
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

    if (!pins.length) {
        if (res?.hits?.length) backfillCompactPointerHits(root, res.hits, maxTotalBytes, covers, { narrowPrompt });
        if (res?.hits?.length && graph && isEdit) {
            const coEdits = computeCoEditPointers(ctxDir, graph, res.hits);
            if (coEdits.length) res.coEditPointers = coEdits;
            const coupled = computeCoupledArtifactsForHits(graph, res.hits, prompt);
            if (coupled.length) res.coupledArtifacts = coupled;
        }
        return attachRaw(res);
    }

    const rest = rankedHits.filter((h) => !pins.some((p) => covers(p.pointer, h.pointer)));
    const qaCap = !geminiProfile && !isEdit && countHitSubsystemDirs(rankedHits) >= 3 ? Math.min(budgets.qaMergedBytes, budgets.qaMultiSubsystemMergedBytes ?? 4600) : budgets.qaMergedBytes;
    trimRestHitCodeToBudget(rest, pins, rawPins, { pointerCovers: covers, pointersOverlap: overlaps }, !isEdit ? { ...opts, maxTotalBytesOverride: qaCap } : opts);
    const pinnedRestCount = rest.filter((h) => h.pinned).length;
    const pinnedFiles = new Set([...pins, ...rest.filter((h) => h.pinned)].map((p) => (p.pointer ?? '').split(':')[0]).filter(Boolean));
    const remHits = ((pins.length + pinnedRestCount) >= (geminiProfile ? 4 : 3) && !rest.some((h) => !h.pinned && h.code))
        ? rest.filter((h) => h.pinned || !pinnedFiles.has((h.pointer ?? '').split(':')[0])).slice(0, (geminiProfile ? (!fastProfile && !narrowPrompt ? 2 : 1) : 2) + pinnedRestCount)
        : rest;
    const finalHits = [...pins, ...remHits];
    if (graph) qualifyBareMethodHits(graph, finalHits);
    backfillCompactPointerHits(root, finalHits, maxTotalBytes, covers, { narrowPrompt });
    const coEditPointers = isEdit && graph ? computeCoEditPointers(ctxDir, graph, finalHits) : [];
    const coupledArtifacts = isEdit && graph ? computeCoupledArtifactsForHits(graph, finalHits, prompt) : [];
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
