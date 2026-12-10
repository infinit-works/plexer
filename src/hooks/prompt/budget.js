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

export const HOOK_BUDGETS = mkBudget(2000, 2000, 2600, 3, 1800, 1400, 2000, 3, 2, 1, 1500, 3, 2100, 1800);
export const CLAUDE_NARROW_HOOK_BUDGETS = mkBudget(1600, 1600, 2200, 2, 1400, 1200, 1600, 2, 2, 1, 1300, 2, 1700, 1500);
export const GEMINI_NARROW_HOOK_BUDGETS = mkBudget(2400, 2000, 3600, 3, 2400, 1800, 3200, 2, 2, 1, 3200, 2, 3400, 2600);
export const FAST_GEMINI_HOOK_BUDGETS = mkBudget(2600, 2200, 4200, 3, 2400, 1800, 3400, 3, 2, 2, 2800, 3, 3800, 3000);
export const GEMINI_HOOK_BUDGETS = mkBudget(3600, 3000, 5400, 3, 3600, 2600, 5000, 3, 3, 2, 4400, 3, 5200, 3800);
export const XHIGH_GEMINI_HOOK_BUDGETS = mkBudget(3600, 3000, 5800, 3, 3600, 2600, 5200, 3, 3, 2, 4400, 3, 5200, 3800);
export const HIGH_QUALITY_GEMINI_NARROW_HOOK_BUDGETS = mkBudget(4800, 3600, 7600, 3, 4800, 3400, 7200, 3, 3, 2, 5600, 3, 7600, 5200);
export const HIGH_QUALITY_GEMINI_HOOK_BUDGETS = mkBudget(5600, 4400, 9600, 3, 5600, 4200, 8800, 3, 3, 2, 6800, 3, 9200, 6400);
export const NEON_HIGH_NARROW_HOOK_BUDGETS = mkBudget(3400, 2600, 4600, 3, 3400, 2400, 4400, 3, 3, 2, 4000, 3, 4600, 3400);
export const NEON_HIGH_HOOK_BUDGETS = mkBudget(4000, 3200, 5400, 3, 3800, 3000, 5000, 3, 3, 2, 4600, 3, 5400, 4000);

const modelStr = (input) => String(input?.modelName ?? input?.model ?? input?.agentModel ?? '').trim().toLowerCase();
const effortStr = (input) => String(input?.effort ?? '').trim().toLowerCase();
const byteLen = (s) => Buffer.byteLength(s, 'utf8');
const NARROW_PROMPT_FILE_RE = /(?:[A-Za-z0-9_.-]+\/)*[A-Za-z0-9_.-]+\.(?:py|go|js|ts|tsx|jsx|mjs|cjs|luau|lua|rs|c|cc|cpp|h|hpp|java|rb|php|cs|swift|kt|scala|sh|json|toml|yaml|yml|md)\b/g;

export function isFastGeminiModelProfile(input) {
    const m = modelStr(input);
    if (!m || /orchestrator|neon|\bpro\b|carbon|claude|sonnet|opus|haiku|gpt-/.test(m)) return false;
    if (/hydrogen/.test(m)) {
        const eff = effortStr(input);
        return eff !== 'high' && eff !== 'xhigh' && eff !== 'extra' && !/(?:^|[-_\s(])(?:high|xhigh|extra|orchestrator)(?:$|[)\s_-])/.test(m);
    }
    return /(?:flash|-lite\b)/.test(m);
}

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

export function isNeonHighModelProfile(input, agyState = null) {
    if (isOrchestratorInput(input, agyState)) return false;
    const raw = modelStr(input) || String(agyState?.lastObservedModel ?? '').trim().toLowerCase();
    if (!raw || /claude|sonnet|opus|haiku|gpt-|o1-|o3-|o4-|codex|orchestrator|hydrogen|flash|-lite\b/.test(raw)) return false;
    if (!/(?:^|[-_\s])neon(?:$|[-_\s(])|gemini-4-neon/.test(raw)) return false;
    return isHighOrExtraHighEffortInput({ ...input, modelName: raw });
}

export function resolveHookBudgets(opts = {}) {
    if (opts?.geminiProfile) {
        if (opts?.qualityProfile === 'high' && !opts?.fastProfile) return opts?.narrowPrompt ? HIGH_QUALITY_GEMINI_NARROW_HOOK_BUDGETS : HIGH_QUALITY_GEMINI_HOOK_BUDGETS;
        if (opts?.neonHighProfile && !opts?.fastProfile) return opts?.narrowPrompt ? NEON_HIGH_NARROW_HOOK_BUDGETS : NEON_HIGH_HOOK_BUDGETS;
        if (opts?.narrowPrompt) return GEMINI_NARROW_HOOK_BUDGETS;
        if (opts?.xhighProfile) return XHIGH_GEMINI_HOOK_BUDGETS;
        return opts?.fastProfile ? FAST_GEMINI_HOOK_BUDGETS : GEMINI_HOOK_BUDGETS;
    }
    return opts?.narrowPrompt ? CLAUDE_NARROW_HOOK_BUDGETS : HOOK_BUDGETS;
}

export function isGeminiModelProfile(input, hostKind = 'claude') {
    if (hostKind === 'gemini') return true;
    const m = modelStr(input);
    if (/claude|sonnet|opus|haiku|gpt-|o1-|o3-|o4-|codex/.test(m)) return false;
    if (/gemini|orchestrator|neon|hydrogen|carbon|flash|gemma|^pro\b|-pro\b|^auto$/.test(m)) return true;
    return hostKind === 'agy' && !m;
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

function dedupPreviousHitHelpers(mergedHits, idx, h) {
    const prevBlocks = new Set();
    for (let i = 0; i < idx; i++) {
        for (const seg of (mergedHits[i]?.code ?? '').split('\n\n// ').slice(1)) {
            const hdr = seg.split('\n')[0];
            if (hdr) prevBlocks.add(hdr);
        }
    }
    if (prevBlocks.size && h.code.includes('\n\n// ')) {
        const parts = h.code.split('\n\n// ');
        h.code = [parts[0], ...parts.slice(1).filter((seg) => !prevBlocks.has(seg.split('\n')[0])).map((seg) => `// ${seg}`)].join('\n\n');
    }
    if (mergedHits.slice(0, idx).some((oh) => oh.code && oh.pointer?.split(':')[0] === h.pointer?.split(':')[0])) {
        const dupIdx = h.code.indexOf('\n// other symbols in ');
        if (dupIdx > 0) h.code = h.code.slice(0, dupIdx);
    }
}

function trimHelperBlocksToFit(code, baseBytes, maxBytes) {
    let cur = code;
    while (cur.includes('\n\n// ') && baseBytes + byteLen(cur) > maxBytes) cur = cur.slice(0, cur.lastIndexOf('\n\n// '));
    return cur;
}

function trimFirstHitHelpersForNext(h, mergedHits, maxMergedBytes) {
    const next = mergedHits.find((oh, i) => i > 0 && oh.code);
    if (!next || !h.code.includes('\n\n// ')) return;
    const nhIdx = next.code.indexOf('\n\n// ');
    const nextPrimaryLen = byteLen(nhIdx > 0 ? next.code.slice(0, nhIdx) : next.code);
    const sameFile = h.pointer?.split(':')[0] === next.pointer?.split(':')[0];
    if (byteLen(h.code) + nextPrimaryLen <= maxMergedBytes
        && !((h.code.split('\n\n// ').length - 1 >= 2 || (sameFile && next.code.split('\n\n// ').length - 1 >= 2))
            && byteLen(h.code) + byteLen(next.code) > maxMergedBytes)) return;
    const otherIdx = h.code.indexOf('\n// other symbols in ');
    const footer = otherIdx > 0 ? h.code.slice(otherIdx) : '';
    if (otherIdx > 0) h.code = h.code.slice(0, otherIdx);
    const firstSplit = h.code.indexOf('\n\n// ');
    if (firstSplit > 0) {
        const hadThree = h.code.split('\n\n// ').slice(1).filter((s) => !s.startsWith('module return ')).length >= 3;
        const nextLen = byteLen(next.code);
        while (h.code.includes('\n\n// ') && h.code.lastIndexOf('\n\n// ') > firstSplit && byteLen(h.code) + nextLen > maxMergedBytes) {
            h.code = h.code.slice(0, h.code.lastIndexOf('\n\n// '));
        }
        if ((byteLen(h.code) + nextPrimaryLen > maxMergedBytes || (!hadThree && byteLen(h.code) + nextLen > maxMergedBytes)) && byteLen(h.code) < 3200) {
            h.code = h.code.slice(0, firstSplit);
        }
    }
    if (footer && !h.code.includes('\n// other symbols in ')) h.code += footer;
}

function tryInlineTrimmedOrReclaimedHit(mergedHits, idx, h, inlinedBytes, maxMergedBytes) {
    if (h.code.includes('\n\n// ')) {
        if (idx === 1 && mergedHits[0]?.code?.includes('\n\n// ')) {
            let prevCode = mergedHits[0].code;
            const firstPrev = prevCode.indexOf('\n\n// ');
            const secondPrev = firstPrev > 0 ? prevCode.indexOf('\n\n// ', firstPrev + 6) : -1;
            const h1 = h.code.indexOf('\n\n// '), h2 = h1 > 0 ? h.code.indexOf('\n\n// ', h1 + 6) : -1, h3 = h2 > 0 ? h.code.indexOf('\n\n// ', h2 + 6) : -1;
            let cand = h3 > 0 ? h.code.slice(0, h3) : h.code;
            const prevOrig = byteLen(mergedHits[0].code);
            while (prevCode.includes('\n\n// ') && prevCode.lastIndexOf('\n\n// ') > firstPrev && inlinedBytes - prevOrig + byteLen(prevCode) + byteLen(cand) > maxMergedBytes) {
                prevCode = prevCode.slice(0, prevCode.lastIndexOf('\n\n// '));
            }
            cand = trimHelperBlocksToFit(cand, inlinedBytes - prevOrig + byteLen(prevCode), maxMergedBytes);
            const origH = h.code.split('\n\n// ').length - 1, candH = cand.split('\n\n// ').length - 1;
            if ((candH < origH || (origH >= 3 && candH === 2)) && secondPrev === -1 && firstPrev > 0
                && mergedHits[0].pointer?.split(':')[0] === h.pointer?.split(':')[0] && byteLen(prevCode.slice(0, firstPrev)) >= 1550) {
                const prevNoH = prevCode.slice(0, firstPrev);
                const fullCand = trimHelperBlocksToFit(h.code, inlinedBytes - prevOrig + byteLen(prevNoH), maxMergedBytes);
                if (fullCand.split('\n\n// ').length - 1 >= candH && byteLen(fullCand) > byteLen(cand)) {
                    prevCode = prevNoH;
                    cand = fullCand;
                }
            }
            const newTotal = inlinedBytes - prevOrig + byteLen(prevCode) + byteLen(cand);
            if (newTotal <= maxMergedBytes && cand.includes('\n\n// ')) {
                mergedHits[0].code = prevCode;
                h.code = cand;
                return newTotal;
            }
        }
        const trimmed = trimHelperBlocksToFit(h.code, inlinedBytes, maxMergedBytes);
        if (inlinedBytes + byteLen(trimmed) <= maxMergedBytes) { h.code = trimmed; return inlinedBytes + byteLen(trimmed); }
    }
    if (idx > 0 && h.kind !== 'file' && !h.title?.endsWith(' · file') && !mergedHits.slice(0, idx).some((oh) => oh.code && oh.pointer?.split(':')[0] === h.pointer?.split(':')[0])) {
        let cand = h.code.includes('\n\n// ') && inlinedBytes + byteLen(h.code) > maxMergedBytes ? h.code.slice(0, h.code.indexOf('\n\n// ')) : h.code;
        for (let i = idx - 1; i >= 0; i--) {
            const prev = mergedHits[i];
            if (!prev?.code?.includes('\n\n// ')) continue;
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
    const isHighGem = b === HIGH_QUALITY_GEMINI_HOOK_BUDGETS || b === HIGH_QUALITY_GEMINI_NARROW_HOOK_BUDGETS
        || b === NEON_HIGH_HOOK_BUDGETS || b === NEON_HIGH_NARROW_HOOK_BUDGETS;
    const isGemini = b === GEMINI_HOOK_BUDGETS || b === XHIGH_GEMINI_HOOK_BUDGETS || b === FAST_GEMINI_HOOK_BUDGETS || b === GEMINI_NARROW_HOOK_BUDGETS || isHighGem;
    let maxMergedBytes;
    if (intent.editEnvelope) {
        maxMergedBytes = isGemini ? b.editMergedBytes : (queryCount >= 3 ? Math.min(b.editMergedBytes, 2400) : b.editMergedBytes);
    } else {
        const gemCsCap = b === FAST_GEMINI_HOOK_BUDGETS ? 4200 : (b === GEMINI_NARROW_HOOK_BUDGETS ? 3400 : (isHighGem ? Math.max(5200, b.qaMergedBytes - 400) : 5200));
        maxMergedBytes = countHitSubsystemDirs(mergedHits) >= 3
            ? Math.min(b.qaMergedBytes, b.qaMultiSubsystemMergedBytes ?? 2200)
            : (intent.wantsCallSites ? Math.min(b.qaMergedBytes, isGemini ? gemCsCap : 3600) : b.qaMergedBytes);
        const reserve = (!isGemini && intent.wantsCallSites && (mergedHits?.[0]?.callSites?.length ?? 0) > 4) ? Math.min(900, mergedHits[0].callSites.length * 45) : 0;
        if (reserve > 0) maxMergedBytes = Math.max(1200, maxMergedBytes - reserve);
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
        const hasLaterNewFile = !isGemini && intent.editEnvelope && fileKey && inlinedFiles.has(fileKey)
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
