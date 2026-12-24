import { GENERIC_MEMBER_NAMES } from '../../util/id.js';

export const MIN_PROMPT_CHARS = 12;
export const LEADING_SLASH_COMMANDS_RE = /^(?:\/(?!tmp\b|var\b|opt\b|etc\b|usr\b|bin\b|home\b|root\b|srv\b|mnt\b|private\b|Users\b)[a-z][a-z0-9_-]*(?=\s|$)\s*)+/i;
export const PLAN_SLASH_RE = /^(?:\/[a-z][a-z0-9_-]*\s+)*\/(?:plan|grill-me)\b/i;
export const READ_ONLY_SLASH_RE = /^(?:\/[a-z][a-z0-9_-]*\s+)*\/(?:plan|grill-me|review)\b/i;
const STRICT_META_SLASH_RE = /^(?:\/[a-z][a-z0-9_-]*\s+)*\/(?:rewind|fork|btw|clear|help|status|model|cost|usage|memory|init|login|logout|settings)\b/i;
const BARE_META_SLASH_RE = /^(?:\/[a-z][a-z0-9_-]*\s+)*\/compact\b/i;
const NON_FILE_RUNTIME_NAME_RE = /(?<![/\\.\w-])(?:Node|Next|Nuxt|Vue|React|Three|Express|Chart|Nest|Bun|Deno|D3|P5|Alpine|Solid|Ember|Meteor|Electron|Web|Angular|Require|Socket)\.js\b/g;
const NO_REPO_READ_RE = /(?:(?:^|[.!?\n]\s*)(?:please\s+)?(?:do\s+not|don['’]t|never)\s+(?:read|inspect|open|search|scan|access)\s+(?:(?:any|the|this|my|our|local|project)\s+)*(?:repo(?:sitory)?(?:\s+files?)?|codebase|source\s+files?)\b|\bwithout\s+(?:reading|inspecting|opening|searching|accessing)\s+(?:(?:any|the|this|my|our|local|project)\s+)*(?:repo(?:sitory)?(?:\s+files?)?|codebase|source\s+files?)\b)/i;
export const forbidsRepoReads = (prompt) => {
    const cleaned = String(prompt ?? '').replace(/`[^`\n]+`/g, ' ');
    return NO_REPO_READ_RE.test(cleaned) && !/\b(?:at\s+runtime|in\s+prod(?:uction)?|on\s+startup|from\s+disk|during\s+tests?)\b/i.test(cleaned);
};
const NEGATIVE_REPO_ACCESS_RE = /\bwithout\s+(?:modifying|touching)\s+(?:the\s+|any\s+|this\s+)?(?:repo|repository|codebase|source(?:\s+files?)?|files?)\b/i;
export const CODE_SIGNAL_RE = /`[^`\n]+`|[A-Za-z0-9_/-]+\.(?:py|go|js|ts|tsx|jsx|mjs|cjs|luau|lua|rs|c|cc|cpp|h|hpp|java|rb|php|cs|swift|kt|scala|sh|json|toml|yaml|yml|md)\b|[a-z][A-Z]|[A-Za-z0-9]+_[A-Za-z0-9]+/;
export const CODE_FILE_EXT_RE = /(?:[A-Za-z0-9_.-]+\/)*[A-Za-z0-9_.-]+\.(?:py[iw]?|go|rs|java|kt[sm]?|swift|php|rb|lua[uc]?|[jt]sx?|mjs|cjs|mts|cts|c|h|cc|hh|cpp|hpp|cs|r|scala|vue|svelte|astro)\b/gi;

const GRILL_ME_SLASH_RE = /^(?:\/[a-z][a-z0-9_-]*\s+)*\/grill-me\b/i;
const CODE_ACTION_SLASH_RE = /^(?:\/[a-z][a-z0-9_-]*\s+)*\/(?:plan|review|boost|swarm|fix|simplify|goal|teamwork)\b/i;
const GREENFIELD_CREATE_RE = /\b(?:create|write|add|scaffold|build)\s+(?:a\s+)?(?:brand[- ]?new|new\s+standalone|standalone)\s+(?:[a-z0-9_-]+\s+){0,2}(?:file|module|script|utility|helper|component|class|package)\b/i;
const GREENFIELD_EXISTING_INTEGRATION_RE = /\b(?:update|wire|integrate|hook\s+into|callers?|callees?|blast\s+radius|existing\s+(?:caller|module|file|function|class|handler|router|service|code)|migrate|refactor|replace\s+existing)\b/i;
const META_ONLY_RE = /^(?:(?:(?:tested|done|ok|okay|yes|yep|sure|thanks|thank\s+you|great|nice|awesome|perfect|please|now|good|lgtm|can\s+you|could\s+you|would\s+you|let'?s)[,.\s]+)*(?:commit|push|deploy|stage|merge|ship|run\s+(?:(?:all\s+)?(?:the\s+)?)?(?:unit\s+|integration\s+)?tests?(?:\s+suite)?|go\s+ahead|proceed|looks\s+good|continue)\b|what(?:'s|\s+is|\s+are)\s+(?:the\s+)?(?:current\s+)?(?:status|progress|state)\s+(?:of|on)\s+(?:the|this|our)\s+(?:project|repo|repository|task|work|plan|sprint)\b|where\s+are\s+we\s+(?:on|with|at)\s+(?:this|the|our)\s+(?:task|project|work|plan|feature|pr|branch)\b|how\s+is\s+(?:the|this|our)\s+(?:project|task|work)\s+(?:going|progressing|coming\s+along)\b|(?:(?:can|could|would)\s+you\s+)?(?:please\s+)?(?:explain|describe|summarize|tell\s+me(?:\s+about)?|walk\s+me\s+through|what\s+is)\s+(?:the\s+)?(?:high[- ]level\s+|overall\s+|core\s+|general\s+)?(?:philosophy|vision|motivation|purpose|goals?|rationale|design\s+philosophy|guiding\s+principles?)\s+(?:behind|of|for)\s+(?:this|the|our)\s+(?:project|repo|repository|tool|library|system)\b)/i;
const SYNTHETIC_PREFIX_RE = /^(?:<task-notification>|<system-reminder>|<local-command-|<SYSTEM_MESSAGE>\b|The following is a <SYSTEM_MESSAGE>|\[plan review(?:\s+due)?\]|Another Claude session sent a message:|\[Request interrupted by user\]$)/i;
const EDIT_VERB_LIST = 'implement|add|extend|replace|update|rewrite|centralize|expose|forward|support|fix|resolve|patch|repair|modify|change|refactor|migrate|remove|delete|rename|convert|extract|handle|prevent|avoid|normalize|validate|align|enforce|preserve|propagate';
const EDIT_VERB_RE = new RegExp(`\\b(?:${EDIT_VERB_LIST})\\b`, 'i');
const NEGATED_EDIT_RE = new RegExp(`\\b(?:do\\s+not|don't|dont|never|without|not\\s+to)\\s+(?:[a-z]+\\s+){0,2}(?:${EDIT_VERB_LIST})\\b`, 'gi');
const NON_IMPERATIVE_EDIT_NOUN_RE = /\b(?:(?:an?|the|this|that|each|every|any|incoming|pending|queued|concurrent|state|mode|config|prior|partial|full|hmr|circular)\s+(?:update|change|fix|patch|handle|replace|remove|rename|validate|extract|extend|implement|support|migrate|align|normalize|expose|propagate|resolve)s?|(?:update|change|fix|patch|handle|resolve|support|replace|remove|rename|validate|extract|migrate)[-_ ](?:walk|loop|path|flow|pipeline|logic|propagation|handler|mechanism|phase|state|flag|mode|check|step|target|calls?|sites?))\b/gi;
const LEADING_QUESTION_SENTENCE_RE = /^(?:how|why|what|where|when|which|who|whether|if|is|are|does|do|can|could|would|should|might|that|inside|within)\b/i;
const LEADING_READ_ONLY_RE = /^(?:(?:can|could|would)\s+you\s+(?:please\s+)?|please\s+)?(?:explain|describe|trace|list|summarize|audit|review|diagnose|investigate|analyze|inspect|show|check|find|locate|identify|compare)\b/i;
const CONFIG_DOC_EXT_RE = /(?:[A-Za-z0-9_.-]+\/)*(?:[A-Za-z0-9_.-]+\.(?:jsonc?|ya?ml|toml|ini|cfg|conf|env|lock|md|mdx|txt|csv|tsv|xml|html?|css|scss|less|svg)|Dockerfile|Makefile)\b/gi;
const LOCAL_TRIVIAL_EDIT_RE = /\b(?:typo|typos|wording|spelling|whitespace|punctuation|formatting|docstring|comments?)\b/i;
const SUBSTANTIVE_CODE_CHANGE_RE = /\b(?:bug|fix|crash|error|exception|logic|behavior|behaviour|implement|refactor|option|flag|method|function|class|endpoint|schema|validate|validation|test|tests|regression)\b/i;
const CROSS_FILE_SCOPE_RE = /\b(?:across|all|every|callers?|callees?|who\s+calls|used\s+by|blast|rename|refactor|(?:propagat|migrat)(?:e|es|ed|ing|ion)|call\s+sites?|consumers?|dependents?|downstream|upstream)\b/i;
const DOCUMENT_INTEGRATION_RE = /\b(?:dependenc(?:y|ies)|references?|contracts?|schemas?|workflows?|entrypoints?|imports?|exports?|functions?|class(?:es)?|methods?|endpoints?|handlers?|modules?)\b/i;
const NEEDS_CODE_REVIEW_RE = /\b(?:api|cli|commands?|scripts?|implement|logic|behaviou?r|integration|code|source|build|deploy|requires?|trace|investigate)\b/i;
const BROAD_AUDIT_PHRASE_RE = /\b(?:read-only\s+audit\s+of\s+(?:all\s+files|the\s+(?:entire|whole|full)\s+(?:repo|repository|codebase))|whole[- ]repo\s+(?:review|audit)|full[- ]repo\s+(?:review|audit)|review\s+all\s+files|audit\s+all\s+files)\b/i;
const EXPLICIT_READ_ONLY_CONSTRAINT_RE = /\b(?:(?:do\s+not|don't|dont|never)\s+(?:edit|modify|change|write|alter|touch)\s+(?:any\s+)?(?:files?|anything)|read[- ]only\s+(?:audit|review|analysis|inspection)|without\s+(?:editing|modifying)\s+(?:any\s+)?(?:files?|code))\b/i;

export const stripLeadingSlashCommands = (text) => String(text ?? '').trim().replace(LEADING_SLASH_COMMANDS_RE, '').trim();
export const stripRuntimeTechNames = (text) => String(text ?? '').replace(NON_FILE_RUNTIME_NAME_RE, ' ');
export const hasNegativeRepoAccessConstraint = (prompt) => forbidsRepoReads(prompt) || NEGATIVE_REPO_ACCESS_RE.test(String(prompt ?? ''));
const extractCodeFileMentions = (body) => new Set((stripRuntimeTechNames(body).match(CODE_FILE_EXT_RE) ?? []).map((s) => s.toLowerCase()));
const stripNonImpEdit = (raw) => String(raw ?? '').replace(/`[^`\n]+`/g, ' ').replace(NON_IMPERATIVE_EDIT_NOUN_RE, ' ');

export function cleanPromptBoilerplate(raw) {
    return stripLeadingSlashCommands(
        stripLeadingSlashCommands(String(raw ?? ''))
            .replace(/^Working directory:.*$/gm, '')
            .replace(/`(?:file:)?Lx-Ly`/gi, ''),
    );
}

export function isConversationalOrMetaSlashPrompt(prompt) {
    const trimmed = String(prompt ?? '').trim();
    if (!trimmed) return false;
    if (STRICT_META_SLASH_RE.test(trimmed)) return !CODE_ACTION_SLASH_RE.test(trimmed);
    if (BARE_META_SLASH_RE.test(trimmed) && !CODE_ACTION_SLASH_RE.test(trimmed)) {
        const body = stripLeadingSlashCommands(trimmed);
        if (!body || body.length < MIN_PROMPT_CHARS) return true;
        if (!CODE_SIGNAL_RE.test(stripRuntimeTechNames(body)) && META_ONLY_RE.test(body)) return true;
    }
    if (GRILL_ME_SLASH_RE.test(trimmed) && !CODE_ACTION_SLASH_RE.test(trimmed)) {
        const body = stripLeadingSlashCommands(trimmed);
        return !body || (extractCodeFileMentions(body).size === 0 && !/`[^`\n]+`/.test(body));
    }
    return false;
}

export function isGreenfieldNewFilePrompt(prompt) {
    const body = cleanPromptBoilerplate(prompt).trim();
    if (!body || GREENFIELD_EXISTING_INTEGRATION_RE.test(body)) return false;
    return GREENFIELD_CREATE_RE.test(body)
        || (/\bfrom\s+scratch\b/i.test(body) && /\b(?:create|write|build|scaffold|add)\b/i.test(body) && /\b(?:new|standalone|brand[- ]?new)\b/i.test(body));
}

export function isSyntheticOrMetaPrompt(raw) {
    const t = String(raw ?? '').trim();
    if (!t || SYNTHETIC_PREFIX_RE.test(t) || /<agent-message\b/i.test(t)) return true;
    const unwrapped = t.replace(/^[\s\S]*?<SYSTEM_MESSAGE>\s*/i, '');
    if (unwrapped !== t && /^\[plan review(?:\s+due)?\]/i.test(unwrapped.trim())) return true;
    const stripped = stripLeadingSlashCommands(t);
    if (stripped.length < MIN_PROMPT_CHARS || hasNegativeRepoAccessConstraint(stripped)) return true;
    return !CODE_SIGNAL_RE.test(stripRuntimeTechNames(stripped)) && META_ONLY_RE.test(stripped);
}

const REPO_WIDE_HEALTH_HYGIENE_RE = /\b(?:(?:codebase|repo(?:sitory)?|project)\s+health|(?:audit|clean\s+up|resolve|fix|prune|remove)\b[\s\S]{0,60}\b(?:unused\s+imports?|dead[- ]?code|lint\s+(?:errors?|issues?|defects?)))\b[\s\S]{0,80}\bacross\s+(?:this|the)\s+(?:entire\s+)?(?:repo|repository|codebase|project)\b/i;

function hasReadOnlyFollowUpEdit(cleaned) {
    const hasCode = CODE_SIGNAL_RE.test(stripRuntimeTechNames(cleaned));
    const sentences = cleaned.split(/(?<=[?;\n])\s*|\n+/).map((s) => s.trim().replace(/^(?:\d+[.)]|[-*])\s*/, '')).filter(Boolean);
    for (let sIdx = 0; sIdx < sentences.length; sIdx++) {
        const sent = sentences[sIdx];
        if (sent.endsWith('?') || (sIdx > 0 && /^(?:how|why|what|where|which|who|whether|is|are|does|do|can|could|would|should|might)\b/i.test(sent))) continue;
        const clauses = sent.split(/:\s+|,\s*(?:(?:and|then)\s+)?|\b(?:and\s+(?:then\s+)?|then\s+)\b/i).map((c) => c.trim().replace(/^(?:\d+[.)]|[-*])\s*/, '')).filter(Boolean);
        if (clauses.slice(sIdx === 0 ? 1 : 0).some((c) => EDIT_VERB_RE.test(stripNonImpEdit(c)) && !LEADING_READ_ONLY_RE.test(c) && !LEADING_QUESTION_SENTENCE_RE.test(c) && (CODE_SIGNAL_RE.test(stripRuntimeTechNames(c)) || hasCode))) {
            return true;
        }
    }
    return false;
}

function hasActionableEditIntent(raw, opts = {}) {
    const forceRO = typeof opts === 'boolean' ? opts : Boolean(opts?.forceReadOnly);
    const planMode = typeof opts === 'object' && Boolean(opts?.planMode);
    if (forceRO || (!planMode && READ_ONLY_SLASH_RE.test(raw.trim())) || EXPLICIT_READ_ONLY_CONSTRAINT_RE.test(raw)) return false;
    const cleaned = stripLeadingSlashCommands(raw).replace(/^Working directory:[^\n]*\n*/i, '').replace(NEGATED_EDIT_RE, '').trim();
    if (!EDIT_VERB_RE.test(stripNonImpEdit(cleaned))) return false;
    if (LEADING_READ_ONLY_RE.test(cleaned)) return hasReadOnlyFollowUpEdit(cleaned);
    const isInterrogative = /^(?:how|why|what|where|when|which|who|is|are|does|do|can\s+you\s+(?:explain|tell|show|walk))\b/i.test(cleaned);
    if (!isInterrogative && !cleaned.endsWith('?')) return true;
    if (isInterrogative && cleaned.endsWith('?') && !CODE_SIGNAL_RE.test(stripRuntimeTechNames(cleaned))) return false;
    const clauses = cleaned.split(/[?;\n]+|,\s*(?=(?:and|or|but|so|if|before|after|then|without|instead)\b)|\b(?:and\s+(?:how|whether|should|could|would|can|might|what)|so\s+(?:we|i|you)\s+(?:can|could)|if\s+(?:we|i|you)\b)/i).map((c) => c.trim()).filter(Boolean);
    if (isInterrogative && clauses.length && !EDIT_VERB_RE.test(stripNonImpEdit(clauses[0]))) {
        return clauses.slice(1).filter((c) => EDIT_VERB_RE.test(stripNonImpEdit(c))).some((c) => CODE_SIGNAL_RE.test(stripRuntimeTechNames(c)) && !/^(?:and\s+|or\s+)?(?:how|whether|should|could|would|might|what\s+would)\b/i.test(c));
    }
    return !(/^(?:how\s+(?:does|do|is|are|did|can\s+we|could\s+we|should\s+we|would\s+we)|does\b|do\b|is\b|are\b|why\b|what\b|where\b|who\b|which\b)/i.test(cleaned) && cleaned.endsWith('?'));
}

const EDIT_CALLSITES_RE = /\b(callers?|call[\s-]?sites?|all\s+(?:callers?|references?|usages?|consumers?|handlers?|jobs?|endpoints?)|signature|parameters?|arguments?|return\s+(?:value|shape|object|type)|rename|migrate\s+(?:all|every|existing))\b/i;

export function detectPromptIntent(prompt, opts = {}) {
    const raw = String(prompt ?? '');
    const editEnvelope = hasActionableEditIntent(raw, { forceReadOnly: Boolean(opts.forceReadOnly), planMode: Boolean(opts.planMode) });
    const wantsCallSites = (!editEnvelope && /\b(callers?|call[\s-]?sites?|who\s+calls|direct\s+callers|blast\s+radius|interface\s+signature|implementations?|would\s+break|who\s+uses|used\s+by|where\s+is\b[\s\S]{0,40}\b(?:called|used|invoked)|which\s+(?:functions|modules|cli\s+commands|handlers)\b[\s\S]{0,60}\b(?:call|invoke))\b/i.test(raw))
        || (editEnvelope && EDIT_CALLSITES_RE.test(raw));
    return { wantsCallSites, editEnvelope };
}

const BACKTICK_SHELL_CMD_RE = /^(?:(?:cd\s+\S+\s*(?:&&|;)\s*)|(?:env\s+(?:[A-Za-z_]\w*=\S+\s+|-C\s+\S+\s+)*))*(?:npm|pnpm|yarn|bun|npx|node|python3?|pytest|go|cargo|make|git|plexer|bash|sh|rg|grep)\b/i;

const BEHAVIOR_QUESTION_RE = /\bhow\s+(?:does|do|is|are|did)\b|\bwhat\s+happens\b|\b(?:trace|follow|walk\s+(?:me\s+)?through)\b[^.?!\n]{0,160}\b(?:from|to|through|into|path|flow|call)\b|\bexplain\s+(?:how|what\s+happens|the\s+(?:flow|path))\b/i;
const ADVICE_QUESTION_RE = /\bhow\s+(?:do|should|can|could|would)\s+(?:i|we|you)\b/i;
const ANSWER_FORMAT_SENTENCE_RE = /^(?:please\s+)?(?:do\s+not|don['’]t|never|name|cite|include|list|give|return|answer|respond|reply|keep|be|use|format|write)\b/i;

/** "How does this work?" asks about the conversation, not about code the index could find. */
const CONVERSATION_QUESTION_RE = /^(?:how\s+(?:does|do|is|are|did)|does|is)\s+(?:(?:it|they|these|those)\b|(?:this|that)\s+(?:affect|allow|change|compare|differ|happen|help|impact|make|mean|relate|solve|work)\b)/i;

/** The question itself when a prompt asks how existing code behaves, or null for edits, advice, and everything else. */
export function behaviorQuestion(prompt) {
    const body = cleanPromptBoilerplate(String(prompt ?? '')).trim();
    if (!BEHAVIOR_QUESTION_RE.test(body) || ADVICE_QUESTION_RE.test(body)) return null;
    if (CONVERSATION_QUESTION_RE.test(body) && !namesCode(body)) return null;
    if (detectPromptIntent(body).editEnvelope || isLikelyEditSessionPrompt(body) || isBroadMultiFileAuditPrompt(body)) return null;
    const question = body.split(/(?<=[.?!])\s+|\n+/).filter((sentence) => !ANSWER_FORMAT_SENTENCE_RE.test(sentence.trim())).join(' ').trim();
    return question.length >= 12 && question.length <= 1200 ? question : null;
}

export function isBroadMultiFileAuditPrompt(prompt) {
    const raw = String(prompt ?? '').trim();
    if (!raw) return false;
    const cleaned = cleanPromptBoilerplate(raw).trim();
    const codeFileMentions = extractCodeFileMentions(cleaned).size;
    const backticks = [...cleaned.matchAll(/`([^`\n]+)`/g)].map((m) => m[1].trim()).filter(Boolean);
    const hasBacktickCode = backticks.some((bt) => !BACKTICK_SHELL_CMD_RE.test(bt));
    return BROAD_AUDIT_PHRASE_RE.test(cleaned)
        || (/\bread-only\s+audit\b/i.test(cleaned) && codeFileMentions >= 2)
        || (codeFileMentions === 0 && !hasBacktickCode && REPO_WIDE_HEALTH_HYGIENE_RE.test(cleaned))
        || (codeFileMentions >= 4 && /\b(?:audit|review|inspect|reviewer|check\s+all)\b/i.test(cleaned) && !hasActionableEditIntent(cleaned));
}

export function isLikelyEditSessionPrompt(prompt, opts = {}) {
    const raw = String(prompt ?? '').trim();
    if (!raw || opts?.forceReadOnly || (!opts?.planMode && READ_ONLY_SLASH_RE.test(raw)) || isBroadMultiFileAuditPrompt(raw)) return false;
    if (detectPromptIntent(raw, opts).editEnvelope) return true;
    const cleaned = stripLeadingSlashCommands(raw).replace(/^Working directory:[^\n]*\n*/i, '').trim();
    if (!cleaned || cleaned.endsWith('?') || /^(?:how|why|what|where|when|which|who|is|are|does|do|can\s+you\s+(?:explain|tell|show|walk))\b/i.test(cleaned)) return false;
    if (LEADING_READ_ONLY_RE.test(cleaned)) return hasReadOnlyFollowUpEdit(cleaned);
    if (/^Working directory:/i.test(raw) && cleaned.length >= 120 && /\n/.test(cleaned)) return true;
    return /\b(?:fix|resolve|patch|repair|prevent|handle)\b/i.test(stripNonImpEdit(cleaned)) && CODE_SIGNAL_RE.test(stripRuntimeTechNames(cleaned));
}

function targetsGenericMemberTokens(body) {
    const bt = [...body.matchAll(/`([^`\n]{2,60})`/g)].map((m) => m[1].trim());
    const simple = bt.filter((s) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(s) && !/[a-z][A-Z]|_/.test(s));
    if (!simple.length || bt.length !== simple.length) return null;
    const symSet = new Set(simple.map((s) => s.toLowerCase()));
    return [...symSet].every((s) => GENERIC_MEMBER_NAMES.has(s)) ? symSet : null;
}

export function definitionLookupName(prompt) {
    const body = prompt.trim();
    const fileQuery = /^(?:which|what)\s+file\s+(?:defines|declares|implements)\s+([`'"]?)([A-Za-z_$][\w$]*)\1(?:\(\))?[.?!]*$/i.exec(body);
    if (fileQuery) return fileQuery[2];
    const match = /^(?:please\s+)?(?:where\s+is\s+([`'"]?)([A-Za-z_$][\w$]*)\1(?:\(\))?\s+(?:defined|declared|implemented)|(?:find|locate|show)\s+(?:the\s+)?(?:definition|declaration)\s+of\s+([`'"]?)([A-Za-z_$][\w$]*)\3(?:\(\))?)[.?!]*$/i.exec(body);
    return match?.[2] ?? match?.[4] ?? null;
}

const APP_MESSAGE_RE = /^<(?:task-notification|system-reminder|wake|(?:[a-z]+-)+(?:command|event|message))\b/i;
const GIT_REQUEST_RE = /^(?:(?:ok|okay|yes|yep|sure|great|good|thanks|please|now|then|and|also|actually)[,.\s]+)*(?:commit|(?:force[- ])?push|merge|amend|rebase|squash|cherry-pick)\b/i;
const SHORT_PROMPT_WORDS = 8;

/** Whether a prompt contains a file, backticked text, camelCase, or snake_case. */
export const namesCode = (prompt) => CODE_SIGNAL_RE.test(stripRuntimeTechNames(prompt));

/** Messages Claude Code sends itself, such as a finished background task. */
export const isAppMessage = (prompt) => APP_MESSAGE_RE.test(String(prompt ?? '').trim());

/**
 * Whether a Claude prompt says enough about code to search the index for it.
 *
 * Replies ("yes, both"), git requests, and app messages do not, so a search on their words returns noise.
 */
export function describesCode(prompt) {
    const raw = String(prompt ?? '').trim();
    if (isAppMessage(raw) || isSyntheticOrMetaPrompt(raw)) return false;
    const body = cleanPromptBoilerplate(raw.replace(/<\/?pasted_content\b[^>]*>/gi, ' ')).trim();
    if (namesCode(body) || definitionLookupName(body) || behaviorQuestion(body) || detectPromptIntent(body).wantsCallSites) return true;
    return body.split(/\s+/).length > SHORT_PROMPT_WORDS && (!GIT_REQUEST_RE.test(body) || EDIT_VERB_RE.test(body));
}

export function isLocalDocumentTask(prompt) {
    const body = String(prompt ?? '').trim();
    const edit = /^(?:please\s+)?(?:set|update|change|edit|correct|replace|fix|adjust|bump)\b/i.test(body) && !body.includes('?');
    const lookup = /^(?:(?:please\s+)?(?:read|inspect|print|show)|(?:what|which)\s+(?:is|value|version|name)\b.*\bin)\b/i.test(body);
    if ((!edit && !lookup) || body.length > 400 || /[\r\n]/.test(body) || CROSS_FILE_SCOPE_RE.test(body)
        || extractCodeFileMentions(body).size || DOCUMENT_INTEGRATION_RE.test(body) || NEEDS_CODE_REVIEW_RE.test(body)) return false;
    const files = body.match(CONFIG_DOC_EXT_RE);
    return files?.length === 1 && /\.(?:mdx?|txt|jsonc?|ini|cfg|conf|toml|ya?ml|csv|tsv)$/i.test(files[0]);
}

export function isTrivialDocOrLocalEditPrompt(prompt, isEdit = false) {
    const body = cleanPromptBoilerplate(prompt).trim();
    if (!body) return false;
    const codeFiles = extractCodeFileMentions(body);
    const docs = body.match(CONFIG_DOC_EXT_RE);
    const hasCross = CROSS_FILE_SCOPE_RE.test(body) || Boolean(isEdit && docs && (docs.length > 1 || DOCUMENT_INTEGRATION_RE.test(body)));
    if (docs && codeFiles.size === 0 && !hasCross) return true;
    const stripped = body.replace(/`[^`\n]+`/g, ' ').replace(/\bfix(?:ing)?\s+(?:(?:a|an|the|this|minor|small)\s+){0,2}(?:typo|typos|wording|spelling|whitespace|punctuation|formatting|docstring|comments?)\b/gi, ' ');
    return Boolean(isEdit && codeFiles.size <= 1 && !hasCross && LOCAL_TRIVIAL_EDIT_RE.test(body) && !SUBSTANTIVE_CODE_CHANGE_RE.test(stripped));
}

export function shouldSuppressLowRoiTurn0(prompt, ask, { hasPinned = false, hasExplicitPathMatch = false, hasExplicitNamedHit = false, repoCodeFileCount = 0 } = {}) {
    if (!prompt) return false;
    if (isConversationalOrMetaSlashPrompt(prompt) || isGreenfieldNewFilePrompt(prompt) || hasNegativeRepoAccessConstraint(prompt) || isBroadMultiFileAuditPrompt(prompt)) return true;
    const body = cleanPromptBoilerplate(prompt).trim();
    if (!body) return false;
    const isEdit = Boolean(ask?.isEditPrompt || ask?.editEnvelope);
    if (isTrivialDocOrLocalEditPrompt(prompt, isEdit)) return true;
    const codeFiles = extractCodeFileMentions(body);
    const codeCount = Number(repoCodeFileCount || ask?.repoCodeFileCount || 0);
    if (codeCount > 0 && codeCount < 15 && !hasPinned && !hasExplicitPathMatch && !hasExplicitNamedHit && !codeFiles.size && !ask?.wantsCallSites && !ask?.coupledArtifacts?.length) return true;
    if (hasPinned) return false;
    if (!isEdit && !codeFiles.size && !hasExplicitPathMatch) {
        const symSet = targetsGenericMemberTokens(body);
        if (symSet) {
            const hits = ask?.hits ?? [];
            const topNamed = hits.slice(0, 3).some((h) => symSet.has((String(h?.title ?? '').split(' · ')[0].trim().split(/[.:#]/).pop() ?? '').toLowerCase()));
            const distinct = new Set(hits.slice(0, 4).map((h) => String(h?.pointer ?? '').split(':')[0]).filter(Boolean)).size;
            if (!topNamed || (ask?.confidenceTier === 'exploratory' && distinct >= 2)) return true;
        }
        if (ask?.confidenceTier === 'exploratory' && Number(ask?.coverageStrong ?? 0) < 0.16 && Number(ask?.hits?.[0]?.score ?? 0) < 0.25) return true;
    }
    return false;
}

export function classifyTurn0EmissionMode(prompt, ask, { hasPinned = false, hasExplicitPathMatch = false, hasExplicitNamedHit = false, repoFileCount = 0, repoCodeFileCount = 0, planMode = false } = {}) {
    if (shouldSuppressLowRoiTurn0(prompt, ask, { hasPinned, hasExplicitPathMatch, hasExplicitNamedHit, repoCodeFileCount })) return 'suppress';
    if (ask?.isEditPrompt || ask?.editEnvelope || hasPinned || hasExplicitPathMatch || !prompt) return 'full';
    const body = cleanPromptBoilerplate(prompt).trim();
    if (!body || extractCodeFileMentions(body).size > 0) return 'full';
    if (targetsGenericMemberTokens(body)) return 'pointer_only';
    const filePaths = (ask?.hits ?? []).slice(0, 4).map((h) => String(h?.pointer ?? '').split(':')[0].replace(/\\/g, '/')).filter(Boolean);
    const distinctFiles = new Set(filePaths).size;
    const strong = Number(ask?.coverageStrong ?? 0);
    if (planMode && Number(ask?.coverage ?? 0) >= 0.55 && strong >= 0.16 && distinctFiles <= 4) return 'full';
    if (ask?.confidenceTier === 'exploratory' && strong < 0.30 && distinctFiles >= 3) return 'pointer_only';
    const filesCount = Number(repoFileCount || ask?.repoFileCount || 0);
    if (filesCount >= 1000) {
        const subdirs = new Set(filePaths.map((p) => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '.'))).size;
        if ((subdirs >= 3 && strong < 0.50) || (filesCount >= 2000 && distinctFiles <= 2 && (ask?.hits?.length ?? 0) >= 3 && strong < 0.55)) return 'pointer_only';
    }
    return 'full';
}
