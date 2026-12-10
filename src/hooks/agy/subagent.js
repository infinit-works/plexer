/**
 * Subagent prompt normalization, sandbox posture detection, and external-path scoping for Antigravity.
 */
import { existsSync, openSync, readSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { tryCloseSync, tryRealpath } from '../../util/fs.js';

const BOILERPLATE_LINE_RE = /^(?:\s*[-*]?\s*(?:Output contract|Assigned paths?|Deliverables?|Coordination|Messaging|Communication|Swarm protocol|Reporting|Workflow step|Stage)\s*:|\s*(?:Do not edit outside|Never modify files outside|Call `?(?:send_message|invoke_subagent|run_workflow)`?|Use `?(?:send_message)`? to|You must call `?send_message`?|Return a concise summary|Report back to|End your turn by))/i;
const INLINE_BOILERPLATE_RE = /\b(?:use|call)\s+`?(?:send_message|run_workflow)`?\b[^.\n]*(?:\.|$)/gi;
const READ_ONLY_SANDBOX_RE = /(?:\(\s*read-only\b|\[\s*read-only\s*\]|\b(?:(?:stay|remain|strictly|purely|operate|run)\s+read-only|read-only\s+(?:tools?|task|brief|pass|check|inspection|analysis|sandbox|access|mode|agent|analyst|worker|role|scope|audit|review|research|subagent|verifier|on\s+(?:the\s+)?(?:repo|repository|workspace|codebase))|without `?(?:run_command|shell)`?|no (?:shell|command|terminal) tool|cannot run commands|you do not have `?(?:run_command|edit_file|write_file|replace_file_content)`?|(?:without|no)\s+(?:edit(?:ing)?|writ(?:ing|e)|modify(?:ing)?)\s+(?:tools?|access|permissions?|(?:any\s+)?(?:workspace\s+|repo\s+|repository\s+|project\s+|codebase\s+)*files|code|the\s+(?:repo|repository|workspace|codebase))|(?:you\s+are|act(?:ing)?\s+as|running\s+as|as)\s+(?:a|an)\s+research\s+subagent|(?:do not|don't|never)\s+(?:edit|modify|change|touch|write(?:\s+to)?)\s+(?:anything|(?:any\s+)?(?:workspace\s+|repo\s+|repository\s+|project\s+|codebase\s+)*files(?!\s+outside\b)))\b|(?:^|\n)\s*research\s+subagent\b)/i;
const READ_ONLY_LEAD_RE = /(?:^|\n)\s*(?:(?:You are (?:an?\s+)?(?:research|audit|review|analysis|inspection|read-only)\b[^.\n]*[.\n]\s*)?(?:(?:task|goal|brief|objective)\s*:\s*)?(?:please\s+)?)(?:audit|research|investigate|inspect|analyze|analyse|review|survey|catalog|catalogue|inventory|map\s+out|examine)\b/i;
const READ_ONLY_REPORT_CUE_RE = /(?:\b(?:return|provide|produce|deliver|output|write|give|send)\s+(?:a|an)\s+(?:[a-z0-9,-]+\s+){0,4}(?:report|summary|audit|analysis|brief|findings|breakdown|assessment)\b|(?:^|\n)\s*(?:report|findings)\s*:|\breport\s*:\s*(?:\n|$|\S)|\breport\s+back\s+(?:with|on)\b)/i;
const NEGATED_EDIT_CLAUSE_RE = /\b(?:do\s+not|don't|never|without|not\s+to)\s+(?:[a-z]+\s+){0,2}(?:apply|implement|fix|patch|repair|edit|modify|update|refactor|rewrite|migrate|create|add|remove|delete|rename|wire|write)\b/gi;
const ACTIONABLE_EDIT_RE = /(?:^|[.!?\n]\s*)(?:please\s+)?(?:apply|implement|fix|patch|repair|edit|modify|update|refactor|rewrite|migrate|create|add|remove|delete|rename|wire)\b|\b(?:and|then)\s+(?:then\s+)?(?:apply|implement|fix|patch|repair|edit|modify|update|refactor|rewrite|migrate|create|add|remove|delete|rename|wire)\b/i;
const TRANSCRIPT_READ_ONLY_RE = /(?:<(?:Research|Reviewer|Code-Reviewer|Auditor|Verifier|Explorer|Analyst)\s*\([^)\n]+\)>|\b(?:read-only\s+(?:tools?|subagent|mode|agent|role|sandbox|access|audit|review|research|scope|verifier)|research\s+subagent|without\s+(?:edit|write)(?:ing)?\s+(?:tools?|access|permissions?|files?)|no\s+(?:edit|write)\s+tools?|(?:you\s+do\s+not\s+have|lack)\s+`?(?:edit_file|write_file|replace_file_content)`?)\b)/i;
const SHELL_TOOL_NAME_RE = /^(?:run_command|bash|shell|run_shell_command|execute_command)$/i;
const EDIT_TOOL_NAME_RE = /^(?:edit_file|write_file|replace_file_content|multi_replace_file_content|write_to_file|Edit|Write|NotebookEdit|apply_patch|str_replace_editor|plexer_edit)$/i;
const READ_TOOL_NAME_RE = /^(?:read_file|view_file|Read|read|grep_search|Grep|find_by_name|Glob|list_dir|send_message)$/i;
const READ_ONLY_AGENTS = new Set([
    'research', 'researcher', 'ask', 'plan', 'code-reviewer', 'reviewer',
    'luau-reviewer', 'studio-verifier', 'verifier', 'auditor', 'explorer', 'analyst',
]);
const READ_ONLY_AGENT_RE = /(?:^|[-_\s])(?:review(?:er)?|verif(?:ier|y)|audit(?:or)?|research(?:er)?|explor(?:er|ation)|analy(?:st|zer)|read[-_\s]?only)(?:$|[-_\s])/i;
const TRANSCRIPT_HEAD_BYTES = 8192;
const IGNORED_OS_ABS_PREFIX_RE = /^\/(?:dev|proc|sys|bin|sbin|usr\/bin|usr\/sbin|usr\/local\/bin)(?:\/|$)/i;
const POSIX_ABS_PATH_RE = /(?:^|[\s`"'(\[])(\/(?:[A-Za-z0-9._-]+\/)+[A-Za-z0-9._-]*)(?=$|[\s`"'),;:!?\]])/g;

function hasReadOnlyRoleFields(obj) {
    if (!obj || typeof obj !== 'object') return false;
    if (obj.readOnly === true || obj.readonly === true || obj.sandboxMode === 'read-only') return true;
    const roleFields = [
        obj.agentName, obj.agent_name, obj.subagentType, obj.subagent_type,
        obj.role, obj.agentRole, obj.agent_role, obj.mode, obj.profile, obj.persona,
    ];
    for (const raw of roleFields) {
        const agent = String(raw ?? '').trim().toLowerCase();
        if (agent && (READ_ONLY_AGENTS.has(agent) || READ_ONLY_AGENT_RE.test(agent))) return true;
    }
    return false;
}

function hasReadOnlyToolSet(tools) {
    if (!Array.isArray(tools)) return false;
    const names = tools.map((t) => String(typeof t === 'string' ? t : (t?.name ?? '')).trim()).filter(Boolean);
    if (!names.some((t) => SHELL_TOOL_NAME_RE.test(t))) return true;
    return names.length > 0 && names.some((t) => READ_TOOL_NAME_RE.test(t)) && !names.some((t) => EDIT_TOOL_NAME_RE.test(t));
}

function isReadOnlyPromptText(rawPrompt) {
    const text = String(rawPrompt || '').trim();
    if (!text) return false;
    if (READ_ONLY_SANDBOX_RE.test(text)) return true;
    if (!READ_ONLY_LEAD_RE.test(text) || !READ_ONLY_REPORT_CUE_RE.test(text)) return false;
    const stripped = text.replace(NEGATED_EDIT_CLAUSE_RE, ' ');
    return !ACTIONABLE_EDIT_RE.test(stripped);
}

function hasReadOnlyTranscriptHead(transcriptPath) {
    if (typeof transcriptPath !== 'string' || !transcriptPath.trim() || !existsSync(transcriptPath)) return false;
    let fd = null;
    try {
        fd = openSync(transcriptPath, 'r');
        const buf = Buffer.allocUnsafe(TRANSCRIPT_HEAD_BYTES);
        const bytesRead = readSync(fd, buf, 0, TRANSCRIPT_HEAD_BYTES, 0);
        if (bytesRead <= 0) return false;
        const head = buf.subarray(0, bytesRead).toString('utf8');
        const lines = head.split('\n');
        let inspected = 0;
        for (const rawLine of lines) {
            const line = rawLine.trim();
            if (!line) continue;
            let parsed;
            try { parsed = JSON.parse(line); } catch { continue; }
            inspected++;
            if (hasReadOnlyRoleFields(parsed) || hasReadOnlyRoleFields(parsed?.metadata)) return true;
            const entryTools = parsed?.tools ?? parsed?.availableTools ?? parsed?.available_tools ?? parsed?.toolNames ?? parsed?.tool_names
                ?? parsed?.metadata?.tools ?? parsed?.metadata?.availableTools;
            if (Array.isArray(entryTools) && entryTools.length > 0 && hasReadOnlyToolSet(entryTools)) return true;
            const role = String(parsed?.role ?? parsed?.type ?? parsed?.author ?? parsed?.message?.role ?? '').toLowerCase();
            const isDirectUser = role === 'user' || role === 'human' || role === 'user_input' || Boolean(parsed?.user_input || parsed?.userPrompt);
            if (isDirectUser) break;
            const stepType = String(parsed?.type ?? '').toUpperCase();
            const stepSrc = String(parsed?.source ?? '').toUpperCase();
            const isStep0OrSystem = parsed?.step_index === 0 || role === 'system' || stepSrc === 'SYSTEM' || stepType === 'SYSTEM_MESSAGE' || stepType === 'INIT' || stepType === 'SESSION_START';
            if (isStep0OrSystem) {
                const rawContent = parsed?.content ?? parsed?.text ?? parsed?.systemPrompt ?? parsed?.system_prompt ?? parsed?.message?.content ?? '';
                const text = Array.isArray(rawContent) ? rawContent.map((c) => (typeof c === 'string' ? c : c?.text ?? '')).join('\n') : (typeof rawContent === 'string' ? rawContent : '');
                if (text) {
                    if (TRANSCRIPT_READ_ONLY_RE.test(text)) return true;
                    const msgMatch = text.includes('[Message]') && /\[Message\][^\n]*?\bcontent=([\s\S]*)$/i.exec(text);
                    if (msgMatch?.[1] && isReadOnlyPromptText(msgMatch[1].replace(/\s*<\/SYSTEM_MESSAGE>\s*$/i, '').trim())) return true;
                }
            }
            if (inspected >= 6) break;
        }
        return false;
    } catch (err) {
        if (err?.code === 'ENOENT' || err?.code === 'EACCES' || err?.code === 'EISDIR' || err?.code === 'EPERM') return false;
        return false;
    }
    finally { if (fd !== null) tryCloseSync(fd); }
}

function extractPromptAbsolutePaths(rawPrompt) {
    const text = String(rawPrompt || '');
    if (!text) return [];
    const seen = new Set();
    const out = [];
    for (const m of text.matchAll(POSIX_ABS_PATH_RE)) {
        const raw = (m[1] || '').replace(/[.,;:!?)'"`]+$/, '').replace(/\/+$/, '');
        if (!raw || raw.length < 3 || IGNORED_OS_ABS_PREFIX_RE.test(raw)) continue;
        const idx = m.index ?? 0;
        const before = text.slice(Math.max(0, idx - 8), idx + 1);
        if (/https?:\/?$/i.test(before) || /:\/\/?$/.test(before)) continue;
        if (!seen.has(raw)) { seen.add(raw); out.push(raw); }
    }
    return out;
}

export function filterDirsForExternalSubagentPrompt(rawPrompt, dirs = []) {
    const absPaths = extractPromptAbsolutePaths(rawPrompt);
    if (!absPaths.length || !Array.isArray(dirs) || !dirs.length) {
        return { hasExternalPaths: false, matchingDirs: Array.isArray(dirs) ? dirs : [] };
    }
    const normSetFor = (p) => {
        const out = new Set();
        const res = resolve(p).replace(/\\/g, '/').replace(/\/+$/, '');
        if (res) out.add(res);
        const real = tryRealpath(p).replace(/\\/g, '/').replace(/\/+$/, '');
        if (real) out.add(real);
        return [...out];
    };
    const dirEntries = dirs.filter(Boolean).map((d) => ({ dir: d, bases: normSetFor(d) }));
    const matching = new Set();
    let hasExternalPaths = false;
    for (const p of absPaths) {
        if (!isAbsolute(p)) continue;
        const pathNorms = normSetFor(p);
        let matchedAny = false;
        for (const { dir, bases } of dirEntries) {
            if (bases.some((b) => pathNorms.some((pn) => pn === b || pn.startsWith(`${b}/`)))) {
                matching.add(dir);
                matchedAny = true;
            }
        }
        if (!matchedAny) hasExternalPaths = true;
    }
    return { hasExternalPaths, matchingDirs: dirs.filter((d) => matching.has(d)) };
}

export function stripSubagentBoilerplate(prompt) {
    if (!prompt || typeof prompt !== 'string') return '';
    const text = prompt.replace(/<\/?(?:SUBAGENT_BRIEF|SWARM_BRIEF|ASSIGNMENT|TASK_CONTEXT|WORKFLOW_STEP)>/gi, '\n').replace(INLINE_BOILERPLATE_RE, ' ');
    const kept = [];
    for (const rawLine of text.split('\n')) {
        const line = rawLine.trim();
        if (!line) continue;
        if (BOILERPLATE_LINE_RE.test(line)) {
            const refs = [...line.matchAll(/`([^`]+)`|([A-Za-z0-9._/-]+\.[A-Za-z0-9]{1,8}(?::[A-Za-z0-9_.-]+)?)/g)]
                .map((m) => m[1] || m[2]).filter((tok) => tok && !/^(?:send_message|run_command|read_file|edit_file|invoke_subagent)$/i.test(tok));
            if (refs.length) kept.push(refs.join(' '));
            continue;
        }
        kept.push(rawLine);
    }
    return kept.join('\n').replace(/\n{3,}/g, '\n\n').trim() || prompt.trim();
}

export function isReadOnlySubagentInput(input, rawPrompt = '') {
    if (hasReadOnlyRoleFields(input)) return true;
    const tools = input?.tools ?? input?.availableTools ?? input?.available_tools;
    if (Array.isArray(tools) && hasReadOnlyToolSet(tools)) return true;
    if (isReadOnlyPromptText(rawPrompt)) return true;
    return hasReadOnlyTranscriptHead(input?.transcriptPath ?? input?.transcript_path);
}

export function stripCliNudges(text) {
    if (!text || typeof text !== 'string') return text;
    return text.replace(/\n\s*… \+\d+ more — run `plexer callers [^`\n]+`/g, '').replace(/ — run `plexer [^`\n]+`/g, '')
        .replace(/\s*\([^)\n]*`plexer [^)\n]*\)/g, '').replace(/\s*Run `plexer [^`\n]+`\./g, '');
}
