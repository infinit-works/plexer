import { cleanPromptBoilerplate, stripRuntimeTechNames } from './intent.js';

const mkBudget = (
    qaSingleHitBytes, qaMultiHitBytes, qaMergedBytes, qaMaxInlined,
    editSingleHitBytes, editMultiHitBytes, editMergedBytes, editMaxInlined,
    singleQueryInline, multiQueryInline, pinBytes, pinMax, editTotalBytes, qaMultiSubsystemMergedBytes,
) => ({
    qaSingleHitBytes, qaMultiHitBytes, qaMergedBytes, qaMaxInlined,
    editSingleHitBytes, editMultiHitBytes, editMergedBytes, editMaxInlined,
    singleQueryInline, multiQueryInline, pinBytes, pinMax, editTotalBytes, qaMultiSubsystemMergedBytes,
});

const PROFILE_BUDGETS = Object.freeze({
    compact: mkBudget(2600, 2200, 4200, 3, 2400, 1800, 3400, 3, 2, 2, 2800, 3, 3800, 3000),
    compactNarrow: mkBudget(2200, 1800, 3200, 2, 2000, 1600, 2800, 2, 2, 1, 2400, 2, 3000, 2400),
    default: mkBudget(3600, 3000, 5200, 3, 3600, 2600, 4800, 3, 3, 2, 4200, 3, 5000, 3600),
    defaultNarrow: mkBudget(2600, 2200, 3800, 3, 2600, 2000, 3400, 2, 2, 1, 3200, 2, 3600, 2800),
    high: mkBudget(4800, 3800, 7600, 3, 4800, 3600, 7000, 3, 3, 2, 5600, 3, 7200, 4800),
    highNarrow: mkBudget(3800, 3000, 5600, 3, 3800, 2800, 5200, 3, 3, 2, 4400, 3, 5400, 3800),
});

export const HOOK_BUDGETS = PROFILE_BUDGETS.default;
export const DEFAULT_NARROW_HOOK_BUDGETS = PROFILE_BUDGETS.defaultNarrow;
export const COMPACT_HOOK_BUDGETS = PROFILE_BUDGETS.compact;
export const COMPACT_NARROW_HOOK_BUDGETS = PROFILE_BUDGETS.compactNarrow;
export const HIGH_HOOK_BUDGETS = PROFILE_BUDGETS.high;
export const HIGH_NARROW_HOOK_BUDGETS = PROFILE_BUDGETS.highNarrow;

const modelStr = (input) => String(input?.modelName ?? input?.model ?? input?.agentModel ?? '').trim().toLowerCase();
const effortStr = (input) => String(input?.effort ?? '').trim().toLowerCase();
const byteLen = (s) => Buffer.byteLength(s, 'utf8');
const NARROW_PROMPT_FILE_RE = /(?:[A-Za-z0-9_.-]+\/)*[A-Za-z0-9_.-]+\.(?:py|go|js|ts|tsx|jsx|mjs|cjs|luau|lua|rs|c|cc|cpp|h|hpp|java|rb|php|cs|swift|kt|scala|sh|json|toml|yaml|yml|md)\b/g;

export function isNarrowPrompt(prompt) {
    const text = cleanPromptBoilerplate(prompt).trim();
    if (!text || /\b(?:all|every|across|callers?|who\s+calls|blast|rename|refactor|replace|migrate|propagat)\b/i.test(text)) return false;
    if (text.length <= 280) return true;
    if (text.length > 520 || /(?:^|\n)\s*(?:\d+\.|[-*])\s+[\s\S]*\n\s*(?:\d+\.|[-*])\s+/.test(text)) return false;
    return new Set(stripRuntimeTechNames(text).match(NARROW_PROMPT_FILE_RE) ?? []).size <= 1;
}

export function isExtraHighEffortInput(input) {
    const eff = effortStr(input);
    return eff === 'xhigh' || eff === 'extra' || /(?:^|[-_\s(])(?:xhigh|extra)(?:$|[)\s_-])/.test(modelStr(input));
}

export function isHighOrExtraHighEffortInput(input) {
    return isExtraHighEffortInput(input) || effortStr(input) === 'high' || /(?:^|[-_\s(])high(?:$|[)\s_-])/.test(modelStr(input));
}

export function resolveBudgetTier(input = {}, opts = {}) {
    const explicit = String(opts?.budgetTier ?? opts?.qualityProfile ?? '').trim().toLowerCase();
    if (explicit === 'compact' || explicit === 'default' || explicit === 'high') return explicit;
    if (isHighOrExtraHighEffortInput(input)) return 'high';
    const eff = effortStr(input);
    const m = modelStr(input);
    if (eff === 'low' || /(?:^|[-_\s(])(?:flash|lite|mini|low)(?:$|[)\s_-])/.test(m)) return 'compact';
    return 'default';
}

export function resolveHookBudgets(opts = {}) {
    const tier = resolveBudgetTier(opts?.input, opts);
    if (tier === 'high') return PROFILE_BUDGETS[opts?.narrowPrompt ? 'highNarrow' : 'high'];
    if (tier === 'compact') return PROFILE_BUDGETS[opts?.narrowPrompt ? 'compactNarrow' : 'compact'];
    return PROFILE_BUDGETS[opts?.narrowPrompt ? 'defaultNarrow' : 'default'];
}

export function isOrchestratorInput(input, agyState = null) {
    return /orchestrator/.test(modelStr(input)) || Boolean(agyState?.isOrchestratorModel);
}

export function mergeMultiQueryHits(results, editEnvelope) {
    const seen = new Set(), titles = new Set(), fileCounts = new Map(), hits = [];
    const push = (h, rank, maxPerFile, edit) => {
        if (!h || seen.has(h.pointer)) return false;
        const fileKey = (h.pointer || '').split(':')[0];
        const titleKey = `${fileKey}:${h.title ?? ''}`;
        if (rank > 0 && h.title && titles.has(titleKey)) return false;
        if (edit && fileKey && (fileCounts.get(fileKey) ?? 0) >= maxPerFile && hits.length < 4) return false;
        seen.add(h.pointer);
        if (h.title) titles.add(titleKey);
        if (fileKey) fileCounts.set(fileKey, (fileCounts.get(fileKey) ?? 0) + 1);
        hits.push(h);
        return true;
    };
    for (const r of results) if (!push(r?.hits?.[0], 0, 1, editEnvelope) && editEnvelope) push(r?.hits?.[1], 1, 1, editEnvelope);
    if (editEnvelope) {
        for (let rank = 1; rank < 3; rank++) for (const r of results) push(r?.hits?.[rank], rank, 1, true);
        for (const r of results) if (r?.hits?.[0]?.code) push(r.hits[0], 0, 2, true);
    } else {
        for (const r of results) if (r?.hits?.[0]?.code) push(r.hits[0], 0, 2, false);
        for (let rank = 1; rank < 3; rank++) for (const r of results) push(r?.hits?.[rank], rank, 1, false);
    }
    if (hits.length < 4) for (let rank = 0; rank < 3; rank++) for (const r of results) push(r?.hits?.[rank], rank, 2, editEnvelope);
    if (hits.length < 4) for (let rank = 0; rank < 3; rank++) for (const r of results) { const h = r?.hits?.[rank]; if (h && !seen.has(h.pointer)) { seen.add(h.pointer); hits.push(h); } }
    return hits;
}

// Match generated source annotations only. A blank line and a comment can be part of the function.
const HELPER_BREAK = /\n\n(?=\/\/ (?:(?:same-file (?:helper|caller)|cross-file (?:callee|caller)): |module return \(|(?:delegator|caller|constructor) in )[^\n]+:L\d+(?:-L?\d+)?\)?:?\n)/;
const SYMBOL_FOOTER = /\n\/\/ other symbols in [^\n]+: [^\n]+$/;

export function splitSourceBlocks(code) {
    return code.split(HELPER_BREAK);
}

export function trimHelperBlocksToFit(code, baseBytes, maxBytes, keepHelpers = 0) {
    if (baseBytes + byteLen(code) <= maxBytes) return code;
    const blocks = splitSourceBlocks(code);
    let bytes = baseBytes + byteLen(code);
    while (bytes > maxBytes && blocks.length > 1 + keepHelpers) bytes -= byteLen(blocks.pop()) + 2;
    return blocks.join('\n\n');
}

function dedupPreviousHitHelpers(mergedHits, idx, h) {
    const prevBlocks = new Set();
    for (let i = 0; i < idx; i++) {
        for (const seg of splitSourceBlocks(mergedHits[i]?.code ?? '').slice(1)) {
            prevBlocks.add(seg.split('\n', 1)[0]);
        }
    }
    if (prevBlocks.size) {
        h.code = splitSourceBlocks(h.code).filter((seg, i) => !i || !prevBlocks.has(seg.split('\n', 1)[0])).join('\n\n');
    }
    if (mergedHits.slice(0, idx).some((oh) => oh.code && oh.pointer?.split(':')[0] === h.pointer?.split(':')[0])) {
        h.code = h.code.replace(SYMBOL_FOOTER, '');
    }
}

function trimFirstHitHelpersForNext(h, mergedHits, maxMergedBytes) {
    const next = mergedHits.find((oh, i) => i > 0 && oh.code);
    if (!next) return;
    const blocks = splitSourceBlocks(h.code);
    if (blocks.length === 1) return;
    const nextBlocks = splitSourceBlocks(next.code);
    const nextPrimaryLen = byteLen(nextBlocks[0]), nextLen = byteLen(next.code);
    const sameFile = h.pointer?.split(':')[0] === next.pointer?.split(':')[0];
    if (byteLen(h.code) + nextPrimaryLen <= maxMergedBytes
        && !((blocks.length >= 3 || (sameFile && nextBlocks.length >= 3))
            && byteLen(h.code) + nextLen > maxMergedBytes)) return;
    const footer = h.code.match(SYMBOL_FOOTER)?.[0] ?? '';
    const baseCode = footer ? h.code.slice(0, -footer.length) : h.code;
    const hadThree = blocks.slice(1).filter((s) => !s.startsWith('// module return ')).length >= 3;
    const trimmed = trimHelperBlocksToFit(baseCode, nextLen, maxMergedBytes, 1);
    const overBudget = byteLen(trimmed) + (hadThree ? nextPrimaryLen : nextLen) > maxMergedBytes;
    h.code = (overBudget && byteLen(trimmed) < 3200 ? blocks[0] : trimmed) + footer;
}

function rebalanceFirstTwoHits(prev, h, blocks, inlinedBytes, maxMergedBytes) {
    const previous = splitSourceBlocks(prev.code);
    if (previous.length < 2) return null;
    const otherBytes = inlinedBytes - byteLen(prev.code);
    const candidate = blocks.slice(0, 3).join('\n\n');
    let prevCode = trimHelperBlocksToFit(prev.code, otherBytes + byteLen(candidate), maxMergedBytes, 1);
    let cand = trimHelperBlocksToFit(candidate, otherBytes + byteLen(prevCode), maxMergedBytes);
    const kept = splitSourceBlocks(cand).length;
    if (kept < blocks.length && previous.length === 2
        && prev.pointer?.split(':')[0] === h.pointer?.split(':')[0] && byteLen(previous[0]) >= 1550) {
        const fullCand = trimHelperBlocksToFit(h.code, otherBytes + byteLen(previous[0]), maxMergedBytes);
        if (splitSourceBlocks(fullCand).length >= kept && byteLen(fullCand) > byteLen(cand)) {
            prevCode = previous[0];
            cand = fullCand;
        }
    }
    const newTotal = otherBytes + byteLen(prevCode) + byteLen(cand);
    if (newTotal > maxMergedBytes || !HELPER_BREAK.test(cand)) return null;
    prev.code = prevCode;
    h.code = cand;
    return newTotal;
}

function tryInlineTrimmedOrReclaimedHit(mergedHits, idx, h, inlinedBytes, maxMergedBytes) {
    const blocks = splitSourceBlocks(h.code);
    if (blocks.length > 1) {
        if (idx === 1 && mergedHits[0]?.code) {
            const total = rebalanceFirstTwoHits(mergedHits[0], h, blocks, inlinedBytes, maxMergedBytes);
            if (total !== null) return total;
        }
        const trimmed = trimHelperBlocksToFit(h.code, inlinedBytes, maxMergedBytes);
        if (inlinedBytes + byteLen(trimmed) <= maxMergedBytes) { h.code = trimmed; return inlinedBytes + byteLen(trimmed); }
    }
    if (idx > 0 && h.kind !== 'file' && !h.title?.endsWith(' · file') && !mergedHits.slice(0, idx).some((oh) => oh.code && oh.pointer?.split(':')[0] === h.pointer?.split(':')[0])) {
        const cand = inlinedBytes + byteLen(h.code) > maxMergedBytes ? blocks[0] : h.code;
        for (let i = idx - 1; i >= 0; i--) {
            const prev = mergedHits[i];
            if (!prev?.code || !HELPER_BREAK.test(prev.code)) continue;
            const orig = byteLen(prev.code);
            const nextPrev = trimHelperBlocksToFit(prev.code, inlinedBytes - orig + byteLen(cand), maxMergedBytes);
            if (orig > byteLen(nextPrev)) { prev.code = nextPrev; inlinedBytes -= (orig - byteLen(nextPrev)); }
            if (inlinedBytes + byteLen(cand) <= maxMergedBytes) break;
        }
        if (inlinedBytes + byteLen(cand) <= maxMergedBytes) { h.code = cand; return inlinedBytes + byteLen(cand); }
    }
    return null;
}

export function countHitSubsystemDirs(hits, limit = 5) {
    const dirs = new Set();
    for (const h of (hits ?? []).slice(0, limit)) {
        const file = String(h?.pointer ?? '').split(':')[0].replace(/\\/g, '/');
        if (file) dirs.add(file.includes('/') ? file.slice(0, file.lastIndexOf('/')) : '.');
    }
    return dirs.size;
}

export function enforceMergedHitsBudget(mergedHits, intent, queryCount, budgets = HOOK_BUDGETS) {
    const b = budgets ?? HOOK_BUDGETS;
    const isHigh = b === HIGH_HOOK_BUDGETS || b === HIGH_NARROW_HOOK_BUDGETS;
    const isCompact = b === COMPACT_HOOK_BUDGETS || b === COMPACT_NARROW_HOOK_BUDGETS;
    let maxMergedBytes;
    if (intent.editEnvelope) {
        maxMergedBytes = !isCompact ? b.editMergedBytes : (queryCount >= 3 ? Math.min(b.editMergedBytes, 2800) : b.editMergedBytes);
    } else {
        const csCap = isCompact ? 3800 : (isHigh ? Math.max(5200, b.qaMergedBytes - 400) : Math.max(4000, b.qaMergedBytes - 400));
        maxMergedBytes = countHitSubsystemDirs(mergedHits) >= 3
            ? Math.min(b.qaMergedBytes, b.qaMultiSubsystemMergedBytes ?? 2800)
            : (intent.wantsCallSites ? Math.min(b.qaMergedBytes, csCap) : b.qaMergedBytes);
    }
    const maxInlined = Math.min(3, intent.editEnvelope ? b.editMaxInlined : b.qaMaxInlined);
    let inlinedBytes = 0, inlinedCount = 0;
    const inlinedFiles = new Set();
    for (let idx = 0; idx < mergedHits.length; idx++) {
        const h = mergedHits[idx];
        if (idx > 0 && h.wantsCallSites && (h.callSites?.length ?? 0) > 10) h.wantsCallSites = false;
        if (!h.code) continue;
        if (idx > 0) dedupPreviousHitHelpers(mergedHits, idx, h);
        if (idx === 0 && byteLen(h.code) < 3800 && mergedHits.some((oh, i) => i > 0 && oh.code)) trimFirstHitHelpersForNext(h, mergedHits, maxMergedBytes);
        const fileKey = String(h.pointer ?? '').split(':')[0];
        const hasLaterNewFile = isCompact && intent.editEnvelope && fileKey && inlinedFiles.has(fileKey)
            && mergedHits.slice(idx + 1).some((oh) => { const f = String(oh?.pointer ?? '').split(':')[0]; return oh?.code && f && !inlinedFiles.has(f); });
        const cap = hasLaterNewFile ? Math.max(0, maxMergedBytes - Math.min(900, Math.floor(maxMergedBytes * 0.45))) : maxMergedBytes;
        const hb = byteLen(h.code);
        if (inlinedCount < maxInlined && (inlinedCount === 0 || inlinedBytes + hb <= cap)) {
            inlinedBytes += hb;
            inlinedCount++;
            if (fileKey) inlinedFiles.add(fileKey);
            continue;
        }
        const reclaimed = inlinedCount < maxInlined ? tryInlineTrimmedOrReclaimedHit(mergedHits, idx, h, inlinedBytes, cap) : null;
        if (reclaimed !== null) {
            inlinedBytes = reclaimed;
            inlinedCount++;
            if (fileKey) inlinedFiles.add(fileKey);
            continue;
        }
        const oldFooter = h.code.match(/\n\/\/ other symbols in [^\n]+:\s*(.+)$/);
        if (oldFooter && !h.otherSymbols) h.otherSymbols = oldFooter[1];
        delete h.code;
    }
}
