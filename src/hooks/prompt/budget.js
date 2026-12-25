import { cleanPromptBoilerplate, stripRuntimeTechNames } from './intent.js';

/** `qa` limits answer a question and `edit` limits prepare a change. A single hit, the whole context, and pinned source each have their own. */
const budget = (qaSingleHitBytes, qaMergedBytes, qaMultiSubsystemMergedBytes, editSingleHitBytes, editTotalBytes, singleQueryInline, pinBytes, pinMax) => ({
    qaSingleHitBytes, qaMergedBytes, qaMultiSubsystemMergedBytes, editSingleHitBytes, editTotalBytes, singleQueryInline, pinBytes, pinMax,
});

const PROFILE_BUDGETS = Object.freeze({
    compact: budget(2600, 4200, 3000, 2400, 3800, 2, 2800, 3),
    compactNarrow: budget(2200, 3200, 2400, 2000, 3000, 2, 2400, 2),
    default: budget(3600, 5200, 3600, 3600, 5000, 3, 4200, 3),
    defaultNarrow: budget(2600, 3800, 2800, 2600, 3600, 2, 3200, 2),
    high: budget(4800, 7600, 4800, 4800, 7200, 3, 5600, 3),
    highNarrow: budget(3800, 5600, 3800, 3800, 5400, 3, 4400, 3),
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

// Match generated source annotations only. A blank line and a comment can be part of the function.
const HELPER_BREAK = /\n\n(?=\/\/ (?:(?:same-file (?:helper|caller)|cross-file (?:callee|caller)): |module return \(|(?:delegator|caller|constructor) in )[^\n]+:L\d+(?:-L?\d+)?\)?:?\n)/;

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

export function countHitSubsystemDirs(hits, limit = 5) {
    const dirs = new Set();
    for (const h of (hits ?? []).slice(0, limit)) {
        const file = String(h?.pointer ?? '').split(':')[0].replace(/\\/g, '/');
        if (file) dirs.add(file.includes('/') ? file.slice(0, file.lastIndexOf('/')) : '.');
    }
    return dirs.size;
}
