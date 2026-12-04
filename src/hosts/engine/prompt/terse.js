/**
 * Smart-Scoped Terse / Telegraphic Response Directive (`src/hosts/engine/prompt/terse.js`).
 *
 * Enabled by default (`cfg.terse === true`), with opt-out via `PLEXER_NO_TERSE=1` or
 * `plexer config set terse false`. Emits a minimal <=160B output-compression directive
 * ONLY when Turn-0 matched repo context OR the prompt is a substantive multi-step
 * coding/diagnosis request — never on suppressed trivial edits or 0-tool conceptual prompts.
 */
import {
    cleanPromptBoilerplate,
    hasNegativeRepoAccessConstraint,
    isBroadMultiFileAuditPrompt,
    isSyntheticOrMetaPrompt,
    isTrivialDocOrLocalEditPrompt,
    stripRuntimeTechNames,
} from './intent.js';

export const TERSE_DIRECTIVE = '[plexer terse] Reply concisely; drop filler. Keep code, symbols, file:Lx-Ly, commands, errors exact.';

const CODE_SIGNAL_RE = /`[^`\n]+`|[A-Za-z0-9_/-]+\.(?:py|go|js|ts|tsx|jsx|mjs|cjs|luau|lua|rs|c|cc|cpp|h|hpp|java|rb|php|cs|swift|kt|scala|sh)\b|[a-z][A-Z]|[A-Za-z0-9]+_[A-Za-z0-9]+/;
const CODE_FILE_RE = /(?:[A-Za-z0-9_.-]+\/)*[A-Za-z0-9_.-]+\.(?:py[iw]?|go|rs|java|kt[sm]?|swift|php|rb|lua[uc]?|[jt]sx?|mjs|cjs|mts|cts|c|h|cc|hh|cpp|hpp|cs|r|scala|vue|svelte|astro)\b/gi;
const MULTI_STEP_CODING_RE = /\b(?:implement|refactor|migrate|debug|diagnose|investigate|trace|audit|fix|patch|rewrite|architect|benchmark|profile)\b/i;

export function isSubstantiveMultiStepCodingPrompt(rawPrompt) {
    const raw = String(rawPrompt ?? '').trim();
    if (!raw || isSyntheticOrMetaPrompt(raw) || hasNegativeRepoAccessConstraint(raw)) return false;
    if (isTrivialDocOrLocalEditPrompt(raw, true)) return false;
    if (isBroadMultiFileAuditPrompt(raw)) return false;
    const cleaned = cleanPromptBoilerplate(raw).trim();
    if (!cleaned || cleaned.length < 140) return false;
    const sanitized = stripRuntimeTechNames(cleaned);
    if (!CODE_SIGNAL_RE.test(sanitized)) return false;
    const codeFiles = new Set((sanitized.match(CODE_FILE_RE) ?? []).map((f) => f.toLowerCase()));
    const hasMultiList = /(?:^|\n)\s*(?:\d+[.)]|[-*])\s+[\s\S]*\n\s*(?:\d+[.)]|[-*])\s+/.test(cleaned);
    if (codeFiles.size >= 2 || hasMultiList) return true;
    return cleaned.length >= 220 && MULTI_STEP_CODING_RE.test(cleaned);
}

export function shouldEmitTerseDirective(rawPrompt, txt, agyState, cfg) {
    if (cfg?.terse !== true || agyState?.terseEmitted) return false;
    if (hasNegativeRepoAccessConstraint(rawPrompt) || isSyntheticOrMetaPrompt(rawPrompt)) return false;
    if (typeof txt === 'string' && txt.trim().length > 0 && !txt.startsWith('[plexer] no strong match')) {
        return true;
    }
    return isSubstantiveMultiStepCodingPrompt(rawPrompt);
}

export function getTerseDirective(cfg) {
    return cfg?.terse === true ? TERSE_DIRECTIVE : null;
}
