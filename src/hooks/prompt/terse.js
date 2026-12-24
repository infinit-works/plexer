import {
    CODE_FILE_EXT_RE, CODE_SIGNAL_RE, cleanPromptBoilerplate,
    hasNegativeRepoAccessConstraint, isBroadMultiFileAuditPrompt,
    isSyntheticOrMetaPrompt, isTrivialDocOrLocalEditPrompt, stripRuntimeTechNames,
} from './intent.js';

export const TERSE_DIRECTIVE = '[plexer terse] Skip narration between tool calls; batch reads/edits; do not reread inlined spans or reprint unchanged code. Keep final answers clear, exact, and concise.';
const MULTI_STEP_CODING_RE = /\b(?:implement|refactor|migrate|debug|diagnose|investigate|trace|audit|fix|patch|rewrite|architect|benchmark|profile)\b/i;

function isSubstantiveMultiStepCodingPrompt(rawPrompt) {
    const raw = String(rawPrompt ?? '').trim();
    if (!raw || isSyntheticOrMetaPrompt(raw) || hasNegativeRepoAccessConstraint(raw) || isTrivialDocOrLocalEditPrompt(raw, true) || isBroadMultiFileAuditPrompt(raw)) return false;
    const cleaned = cleanPromptBoilerplate(raw).trim();
    if (cleaned.length < 140) return false;
    const sanitized = stripRuntimeTechNames(cleaned);
    if (!CODE_SIGNAL_RE.test(sanitized)) return false;
    const codeFiles = new Set((sanitized.match(CODE_FILE_EXT_RE) ?? []).map((f) => f.toLowerCase()));
    const hasMultiList = /(?:^|\n)\s*(?:\d+[.)]|[-*])\s+[\s\S]*\n\s*(?:\d+[.)]|[-*])\s+/.test(cleaned);
    return codeFiles.size >= 2 || hasMultiList || (cleaned.length >= 220 && MULTI_STEP_CODING_RE.test(cleaned));
}

export function shouldEmitTerseDirective(rawPrompt, txt, agyState, cfg) {
    if (cfg?.terse !== true || agyState?.terseEmitted || hasNegativeRepoAccessConstraint(rawPrompt) || isSyntheticOrMetaPrompt(rawPrompt)) return false;
    return (typeof txt === 'string' && txt.trim().length > 0 && !txt.startsWith('[plexer] no strong match')) || isSubstantiveMultiStepCodingPrompt(rawPrompt);
}

export const getTerseDirective = (cfg) => (cfg?.terse === true ? TERSE_DIRECTIVE : null);
