import { GENERIC_MEMBER_NAMES } from '../../../util/id.js';

export const MIN_PROMPT_CHARS = 12;

export const LEADING_SLASH_COMMANDS_RE = /^(?:\/(?!tmp\b|app\b|var\b|opt\b|etc\b|usr\b|bin\b|home\b|root\b|srv\b|mnt\b|private\b|Users\b)[a-z][a-z0-9_-]*(?=\s|$)\s*)+/i;
export const PLAN_SLASH_RE = /^(?:\/[a-z][a-z0-9_-]*\s+)*\/(?:plan|grill-me)\b/i;
export const READ_ONLY_SLASH_RE = /^(?:\/[a-z][a-z0-9_-]*\s+)*\/(?:plan|grill-me|review)\b/i;

export function stripLeadingSlashCommands(text) {
    return String(text ?? '').trim().replace(LEADING_SLASH_COMMANDS_RE, '').trim();
}

export const NON_FILE_RUNTIME_NAME_RE = /(?<![/\\.\w-])(?:Node|Next|Nuxt|Vue|React|Three|Express|Chart|Nest|Bun|Deno|D3|P5|Alpine|Solid|Ember|Meteor|Electron|Web|Angular|Require|Socket)\.js\b/g;
const CODE_SIGNAL_RE = /`[^`\n]+`|[A-Za-z0-9_/-]+\.(?:py|go|js|ts|tsx|jsx|mjs|cjs|luau|lua|rs|c|cc|cpp|h|hpp|java|rb|php|cs|swift|kt|scala|sh|json|toml|yaml|yml|md)\b|[a-z][A-Z]|[A-Za-z0-9]+_[A-Za-z0-9]+/;
const META_OPERATIONAL_RE = /^(?:(?:tested|done|ok|okay|yes|yep|sure|thanks|thank\s+you|great|nice|awesome|perfect|please|now|good|lgtm|can\s+you|could\s+you|would\s+you|let'?s)[,.\s]+)*(?:commit|push|deploy|stage|merge|ship|run\s+(?:(?:all\s+)?(?:the\s+)?)?(?:unit\s+|integration\s+)?tests?(?:\s+suite)?|go\s+ahead|proceed|looks\s+good|continue)\b/i;
const META_PROJECT_STATUS_RE = /^(?:what(?:'s|\s+is|\s+are)\s+(?:the\s+)?(?:current\s+)?(?:status|progress|state)\s+(?:of|on)\s+(?:the|this|our)\s+(?:project|repo|repository|task|work|plan|sprint)\b|where\s+are\s+we\s+(?:on|with|at)\s+(?:this|the|our)\s+(?:task|project|work|plan|feature|pr|branch)\b|how\s+is\s+(?:the|this|our)\s+(?:project|task|work)\s+(?:going|progressing|coming\s+along)\b)/i;
const META_PHILOSOPHY_RE = /^(?:(?:can|could|would)\s+you\s+)?(?:please\s+)?(?:explain|describe|summarize|tell\s+me(?:\s+about)?|walk\s+me\s+through|what\s+is)\s+(?:the\s+)?(?:high[- ]level\s+|overall\s+|core\s+|general\s+)?(?:philosophy|vision|motivation|purpose|goals?|rationale|design\s+philosophy|guiding\s+principles?)\s+(?:behind|of|for)\s+(?:this|the|our)\s+(?:project|repo|repository|tool|library|system)\b/i;
export const NEGATIVE_REPO_ACCESS_RE = /\bwithout\s+(?:reading|inspecting|modifying|opening|touching)\b[\s\S]{0,40}\b(?:repo|repository|files?|codebase|source)\b/i;
const SYNTHETIC_PREFIX_RE = /^(?:<task-notification>|<system-reminder>|<local-command-|<SYSTEM_MESSAGE>\b|The following is a <SYSTEM_MESSAGE>|\[plan review(?:\s+due)?\]|Another Claude session sent a message:|\[Request interrupted by user\]$)/i;
const EDIT_VERB_LIST = 'implement|add|extend|replace|update|rewrite|centralize|expose|forward|support|fix|resolve|patch|repair|modify|change|refactor|migrate|remove|delete|rename|convert|extract|handle|prevent|avoid|normalize|validate|align|enforce|preserve|propagate';
const EDIT_VERB_RE = new RegExp(`\\b(?:${EDIT_VERB_LIST})\\b`, 'i');
const NEGATED_EDIT_RE = new RegExp(`\\b(?:do\\s+not|don't|dont|never|without|not\\s+to)\\s+(?:[a-z]+\\s+){0,2}(?:${EDIT_VERB_LIST})\\b`, 'gi');
const NON_IMPERATIVE_EDIT_NOUN_RE = /\b(?:(?:an?|the|this|that|each|every|any|incoming|pending|queued|concurrent|state|mode|config|prior|partial|full|hmr|circular)\s+(?:update|change|fix|patch|handle|replace|remove|rename|validate|extract|extend|implement|support|migrate|align|normalize|expose|propagate|resolve)s?|(?:update|change|fix|patch|handle|resolve|support|replace|remove|rename|validate|extract|migrate)[-_ ](?:walk|loop|path|flow|pipeline|logic|propagation|handler|mechanism|phase|state|flag|mode|check|step|target|calls?|sites?))\b/gi;
const LEADING_QUESTION_SENTENCE_RE = /^(?:how|why|what|where|when|which|who|whether|if|is|are|does|do|can|could|would|should|might|that|inside|within)\b/i;

/** Strip bare capitalized runtime names (e.g. `Node.js`) that are not repo files. */
export function stripRuntimeTechNames(text) {
    return String(text ?? '').replace(NON_FILE_RUNTIME_NAME_RE, ' ');
}

/** True when a prompt explicitly forbids reading, inspecting, opening, touching, or modifying repo files. */
export function hasNegativeRepoAccessConstraint(prompt) {
    return NEGATIVE_REPO_ACCESS_RE.test(String(prompt ?? ''));
}

/** True when a prompt is a synthetic harness notification, interrupt, negative-repo-access prompt, or meta-only prompt. */
export function isSyntheticOrMetaPrompt(raw) {
    const t = String(raw ?? '').trim();
    if (!t || SYNTHETIC_PREFIX_RE.test(t) || /<agent-message\b/i.test(t)) return true;
    const unwrapped = t.replace(/^[\s\S]*?<SYSTEM_MESSAGE>\s*/i, '');
    if (unwrapped !== t && /^\[plan review(?:\s+due)?\]/i.test(unwrapped.trim())) return true;
    const stripped = stripLeadingSlashCommands(t);
    if (stripped.length < MIN_PROMPT_CHARS) return true;
    if (hasNegativeRepoAccessConstraint(stripped)) return true;
    if (CODE_SIGNAL_RE.test(stripRuntimeTechNames(stripped))) return false;
    return META_OPERATIONAL_RE.test(stripped) || META_PROJECT_STATUS_RE.test(stripped)
        || META_PHILOSOPHY_RE.test(stripped);
}

export function cleanPromptBoilerplate(raw) {
    const body = stripLeadingSlashCommands(String(raw ?? ''))
        .replace(/^Working directory:.*$/gm, '')
        .replace(/\nConstraints:\s*\n[\s\S]*$/im, '')
        .replace(/`(?:file:)?Lx-Ly`/gi, '')
        .replace(/\/(?:tmp|var\/tmp)\/[A-Za-z0-9._-]+\/(?=[A-Za-z0-9_])/g, '')
        .replace(/`\/(?:tmp|app|workspace|home)\/[A-Za-z0-9._/-]*`/g, '')
        .replace(/\/app\/(?=[A-Za-z0-9_])/g, '');
    return stripLeadingSlashCommands(body);
}

const LEADING_READ_ONLY_IMPERATIVES = 'explain|describe|trace|list|summarize|audit|review|diagnose|investigate|analyze|inspect|show|check|find|locate|identify|compare';
const LEADING_READ_ONLY_RE = new RegExp(`^(?:(?:can|could|would)\\s+you\\s+(?:please\\s+)?|please\\s+)?(?:${LEADING_READ_ONLY_IMPERATIVES})\\b`, 'i');
const CODE_FILE_EXT_RE = /(?:[A-Za-z0-9_.-]+\/)*[A-Za-z0-9_.-]+\.(?:py[iw]?|go|rs|java|kt[sm]?|swift|php|rb|lua[uc]?|[jt]sx?|mjs|cjs|mts|cts|c|h|cc|hh|cpp|hpp|cs|r|scala|vue|svelte|astro)\b/gi;
const CONFIG_DOC_EXT_RE = /(?:[A-Za-z0-9_.-]+\/)*(?:[A-Za-z0-9_.-]+\.(?:jsonc?|ya?ml|toml|ini|cfg|conf|env|lock|md|mdx|txt|csv|tsv|xml|html?|css|scss|less|svg)|Dockerfile|Makefile)\b/gi;
const LOCAL_TRIVIAL_EDIT_RE = /\b(?:typo|typos|wording|spelling|whitespace|punctuation|formatting|docstring|comments?)\b/i;
const SUBSTANTIVE_CODE_CHANGE_RE = /\b(?:bug|fix|crash|error|exception|logic|behavior|behaviour|implement|refactor|option|flag|method|function|class|endpoint|schema|validate|validation|test|tests|regression)\b/i;
const CROSS_FILE_SCOPE_RE = /\b(?:across|all|every|callers?|callees?|who\s+calls|used\s+by|blast|rename|refactor|propagat|migrat|call\s+sites?)\b/i;
const BROAD_AUDIT_PHRASE_RE = /\b(?:read-only\s+audit|audit\s+of\s+assigned\s+paths?|whole[- ]repo\s+(?:review|audit)|full[- ]repo\s+(?:review|audit)|review\s+all\s+files|audit\s+all\s+files|assigned\s+paths\s*:)\b/i;

function stripBacktickedText(raw) {
    return String(raw ?? '').replace(/`[^`\n]+`/g, ' ');
}

function stripNonImperativeEditPhrases(raw) {
    return stripBacktickedText(raw).replace(NON_IMPERATIVE_EDIT_NOUN_RE, ' ');
}

function hasReadOnlyFollowUpEdit(cleaned) {
    const hasPromptCode = CODE_SIGNAL_RE.test(stripRuntimeTechNames(cleaned));
    const sentences = cleaned
        .split(/(?<=[?;\n])\s*|\n+/)
        .map((s) => s.trim().replace(/^(?:\d+[.)]|[-*])\s*/, ''))
        .filter(Boolean);
    for (let sIdx = 0; sIdx < sentences.length; sIdx++) {
        const sent = sentences[sIdx];
        if (sent.endsWith('?')) continue;
        if (sIdx > 0 && /^(?:how|why|what|where|which|who|whether|is|are|does|do|can|could|would|should|might)\b/i.test(sent)) continue;
        const clauses = sent
            .split(/,\s*(?:(?:and|then)\s+)?|\b(?:and\s+(?:then\s+)?|then\s+)\b/i)
            .map((c) => c.trim().replace(/^(?:\d+[.)]|[-*])\s*/, ''))
            .filter(Boolean);
        const startIdx = sIdx === 0 ? 1 : 0;
        if (clauses.slice(startIdx).some((c) => EDIT_VERB_RE.test(stripNonImperativeEditPhrases(c))
            && !LEADING_READ_ONLY_RE.test(c)
            && !LEADING_QUESTION_SENTENCE_RE.test(c)
            && (CODE_SIGNAL_RE.test(stripRuntimeTechNames(c)) || hasPromptCode))) {
            return true;
        }
    }
    return false;
}

const EXPLICIT_READ_ONLY_CONSTRAINT_RE = /\b(?:(?:do\s+not|don't|dont|never)\s+(?:edit|modify|change|write|alter|touch)\s+(?:any\s+)?(?:files?|anything)|read[- ]only\s+(?:audit|review|analysis|inspection)|without\s+(?:editing|modifying)\s+(?:any\s+)?(?:files?|code))\b/i;

function hasActionableEditIntent(raw, optsOrForce = false) {
    const forceReadOnly = typeof optsOrForce === 'boolean' ? optsOrForce : Boolean(optsOrForce?.forceReadOnly);
    const planMode = typeof optsOrForce === 'object' && Boolean(optsOrForce?.planMode);
    if (forceReadOnly || (!planMode && READ_ONLY_SLASH_RE.test(raw.trim()))) return false;
    if (EXPLICIT_READ_ONLY_CONSTRAINT_RE.test(raw)) return false;
    const cleaned = stripLeadingSlashCommands(raw)
        .replace(/^Working directory:[^\n]*\n*/i, '')
        .replace(NEGATED_EDIT_RE, '')
        .trim();
    if (!EDIT_VERB_RE.test(stripNonImperativeEditPhrases(cleaned))) return false;
    if (LEADING_READ_ONLY_RE.test(cleaned)) {
        return hasReadOnlyFollowUpEdit(cleaned);
    }
    const isInterrogative = /^(?:how|why|what|where|when|which|who|is|are|does|do|can\s+you\s+(?:explain|tell|show|walk))\b/i.test(cleaned);
    if (!isInterrogative && !cleaned.endsWith('?')) return true;
    if (isInterrogative && cleaned.endsWith('?') && !CODE_SIGNAL_RE.test(stripRuntimeTechNames(cleaned))) return false;
    const clauses = cleaned
        .split(/[?;\n]+|,\s*(?=(?:and|or|but|so|if|before|after|then|without|instead)\b)|\b(?:and\s+(?:how|whether|should|could|would|can|might|what)|so\s+(?:we|i|you)\s+(?:can|could)|if\s+(?:we|i|you)\b)/i)
        .map((c) => c.trim()).filter(Boolean);
    if (isInterrogative && clauses.length >= 1 && !EDIT_VERB_RE.test(stripNonImperativeEditPhrases(clauses[0]))) {
        return clauses.slice(1).filter((c) => EDIT_VERB_RE.test(stripNonImperativeEditPhrases(c)))
            .some((c) => CODE_SIGNAL_RE.test(stripRuntimeTechNames(c)) && !/^(?:and\s+|or\s+)?(?:how|whether|should|could|would|might|what\s+would)\b/i.test(c));
    }
    return !(/^(?:how\s+(?:does|do|is|are|did|can\s+we|could\s+we|should\s+we|would\s+we)|does\b|do\b|is\b|are\b|why\b|what\b|where\b|who\b|which\b)/i.test(cleaned) && cleaned.endsWith('?'));
}

export function detectPromptIntent(prompt, opts = {}) {
    const raw = String(prompt ?? '');
    const editEnvelope = hasActionableEditIntent(raw, {
        forceReadOnly: Boolean(opts.forceReadOnly),
        planMode: Boolean(opts.planMode),
    });
    const wantsCallSites = !editEnvelope && /\b(callers?|who\s+calls|direct\s+callers|second-hop\s+callers?|blast\s+radius|who\s+uses|used\s+by|where\s+is\b[\s\S]{0,40}\b(?:called|used|invoked)|which\s+(?:functions|modules|cli\s+commands|handlers)\b[\s\S]{0,60}\b(?:call|invoke))\b/i.test(raw);
    return { wantsCallSites, editEnvelope };
}

/** True when a prompt requests a broad multi-file or whole-repo read-only audit/review. */
export function isBroadMultiFileAuditPrompt(prompt) {
    const raw = String(prompt ?? '').trim();
    if (!raw) return false;
    if (BROAD_AUDIT_PHRASE_RE.test(raw)) return true;
    const files = extractCodeFileMentions(raw);
    if (files.size >= 4 && /\b(?:audit|review|inspect|reviewer|check\s+all)\b/i.test(raw) && !hasActionableEditIntent(raw)) {
        return true;
    }
    return false;
}

/** True when a session prompt represents an actionable fix/PR task (for exploration guarding). */
export function isLikelyEditSessionPrompt(prompt, opts = {}) {
    const raw = String(prompt ?? '').trim();
    if (!raw || opts?.forceReadOnly || (!opts?.planMode && READ_ONLY_SLASH_RE.test(raw)) || isBroadMultiFileAuditPrompt(raw)) {
        return false;
    }
    if (detectPromptIntent(raw, opts).editEnvelope) return true;
    const cleaned = stripLeadingSlashCommands(raw)
        .replace(/^Working directory:[^\n]*\n*/i, '')
        .trim();
    if (!cleaned || cleaned.endsWith('?')) return false;
    if (/^(?:how|why|what|where|when|which|who|is|are|does|do|can\s+you\s+(?:explain|tell|show|walk))\b/i.test(cleaned)) {
        return false;
    }
    if (LEADING_READ_ONLY_RE.test(cleaned)) {
        return hasReadOnlyFollowUpEdit(cleaned);
    }
    if (/^Working directory:/i.test(raw) && cleaned.length >= 120 && /\n/.test(cleaned)) return true;
    return /\b(?:fix|resolve|patch|repair|prevent|handle)\b/i.test(stripNonImperativeEditPhrases(cleaned)) && CODE_SIGNAL_RE.test(stripRuntimeTechNames(cleaned));
}

function targetsGenericMemberTokens(body) {
    const btTokens = [...body.matchAll(/`([^`\n]{2,60})`/g)].map((m) => m[1].trim());
    const simpleBt = btTokens.filter((s) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(s) && !/[a-z][A-Z]|_/.test(s));
    if (simpleBt.length < 1 || btTokens.length !== simpleBt.length) return null;
    const symSet = new Set(simpleBt.map((s) => s.toLowerCase()));
    return [...symSet].every((s) => GENERIC_MEMBER_NAMES.has(s)) ? symSet : null;
}

function isUnresolvedGenericMemberQuery(body, ask) {
    const symSet = targetsGenericMemberTokens(body);
    if (!symSet) return false;
    const hits = ask?.hits ?? [];
    const topMatchesNamed = hits.slice(0, 3).some((h) => {
        const rawSym = String(h?.title ?? '').split(' · ')[0].trim();
        const bare = (rawSym.split(/[.:#]/).pop() ?? rawSym).toLowerCase();
        return symSet.has(bare);
    });
    const distinctHitFiles = new Set(hits.slice(0, 4).map((h) => String(h?.pointer ?? '').split(':')[0]).filter(Boolean)).size;
    return !topMatchesNamed || (ask?.confidenceTier === 'exploratory' && distinctHitFiles >= 2);
}

function extractCodeFileMentions(body) {
    const sanitized = stripRuntimeTechNames(body);
    return new Set((sanitized.match(CODE_FILE_EXT_RE) ?? []).map((s) => s.toLowerCase()));
}

export function isTrivialDocOrLocalEditPrompt(prompt, isEdit = false) {
    const body = cleanPromptBoilerplate(prompt).trim();
    if (!body) return false;
    const codeFiles = extractCodeFileMentions(body);
    const configFiles = new Set((body.match(CONFIG_DOC_EXT_RE) ?? []).map((s) => s.toLowerCase()));
    const hasCrossFile = CROSS_FILE_SCOPE_RE.test(body);
    if (configFiles.size > 0 && codeFiles.size === 0 && !hasCrossFile) return true;
    const bodyForSubstantiveCheck = stripBacktickedText(body)
        .replace(/\bfix(?:ing)?\s+(?:(?:a|an|the|this|minor|small)\s+){0,2}(?:typo|typos|wording|spelling|whitespace|punctuation|formatting|docstring|comments?)\b/gi, ' ');
    return Boolean(
        isEdit && codeFiles.size <= 1 && !hasCrossFile && LOCAL_TRIVIAL_EDIT_RE.test(body)
        && !SUBSTANTIVE_CODE_CHANGE_RE.test(bodyForSubstantiveCheck),
    );
}

/**
 * Domain-general ROI gating for Turn-0 graph context (zero benchmark-specific rules):
 *  - Negative repo-access constraint prompts (e.g. "without reading/inspecting repo files")
 *  - Non-indexed config/manifest/doc-only queries without code symbol signals
 *  - Single-file local comment/typo/formatting edits
 *  - Broad multi-file read-only audits where a small speculative excerpt adds noise
 *  - Unresolved generic member collisions or weak exploratory queries lacking symbol/file signal
 */
export function shouldSuppressLowRoiTurn0(prompt, ask, { hasPinned = false, hasExplicitPathMatch = false } = {}) {
    if (!prompt) return false;
    if (hasNegativeRepoAccessConstraint(prompt)) return true;
    if (isBroadMultiFileAuditPrompt(prompt)) return true;
    const body = cleanPromptBoilerplate(prompt).trim();
    if (!body) return false;
    const isEdit = Boolean(ask?.isEditPrompt || ask?.editEnvelope);
    const codeFiles = extractCodeFileMentions(body);

    // Pure doc/config-only queries/edits (e.g. README.md typo or config.json update) need zero code-graph injection
    // even if the doc file itself is indexed and pinned by filename.
    if (isTrivialDocOrLocalEditPrompt(prompt, isEdit)) return true;
    if (hasPinned) return false;

    if (!isEdit && codeFiles.size === 0 && !hasExplicitPathMatch && isUnresolvedGenericMemberQuery(body, ask)) return true;
    if (!isEdit && ask?.confidenceTier === 'exploratory' && codeFiles.size === 0 && !hasExplicitPathMatch) {
        const strong = Number(ask?.coverageStrong ?? 0);
        const topScore = Number(ask?.hits?.[0]?.score ?? 0);
        if (strong < 0.16 && topScore < 0.25) return true;
    }
    return false;
}

/**
 * Classify Turn-0 output fidelity using retrieval confidence and ambiguity signals:
 * - `'suppress'`: emit 0 B (non-code config, trivial local edit, broad audit, or weak exploratory miss).
 * - `'pointer_only'`: emit compact <= 700 B pointer + signature map (zero code blocks) when hits are
 *   ambiguous/dispersed or low-confidence so the model fetches exact spans in 1 parallel turn instead
 *   of paying uncached input for speculative code excerpts that still get re-read.
 * - `'full'`: emit contiguous verbatim code spans within role/model budgets.
 */
export function classifyTurn0EmissionMode(prompt, ask, { hasPinned = false, hasExplicitPathMatch = false, repoFileCount = 0 } = {}) {
    if (shouldSuppressLowRoiTurn0(prompt, ask, { hasPinned, hasExplicitPathMatch })) return 'suppress';
    const isEdit = Boolean(ask?.isEditPrompt || ask?.editEnvelope);
    if (isEdit || hasPinned || hasExplicitPathMatch || !prompt) return 'full';
    const body = cleanPromptBoilerplate(prompt).trim();
    if (!body || extractCodeFileMentions(body).size > 0) return 'full';
    if (targetsGenericMemberTokens(body)) return 'pointer_only';

    const topHits = (ask?.hits ?? []).slice(0, 4);
    const strong = Number(ask?.coverageStrong ?? 0);
    const filePaths = topHits.map((h) => String(h?.pointer ?? '').split(':')[0].replace(/\\/g, '/')).filter(Boolean);
    const distinctFiles = new Set(filePaths).size;
    const subdirs = new Set(filePaths.map((p) => {
        const idx = p.lastIndexOf('/');
        return idx > 0 ? p.slice(0, idx) : '.';
    })).size;
    if (ask?.confidenceTier === 'exploratory' && strong < 0.30 && distinctFiles >= 3) {
        return 'pointer_only';
    }
    const filesCount = Number(repoFileCount || ask?.repoFileCount || 0);
    if (filesCount >= 1000) {
        if (subdirs >= 3 && strong < 0.50) return 'pointer_only';
        if (filesCount >= 2000 && distinctFiles <= 2 && (ask?.hits?.length ?? 0) >= 3 && strong < 0.55) return 'pointer_only';
    }
    return 'full';
}
