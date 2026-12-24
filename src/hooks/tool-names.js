/**
 * Shared hook tool-name matchers, validation helpers, and fallback emitters (`src/hooks/tool-names.js`).
 */
export const READ_TOOL_RE = /^(?:read_file|view_file|Read|read)$/i;
export const EDIT_TOOL_RE = /^(?:edit_file|write_file|replace_file_content|multi_replace_file_content|write_to_file|sed_file|delete_file|Edit|Write|MultiEdit|NotebookEdit|apply_patch|replace|str_replace_editor|plexer_edit)$/i;
export const SHELL_TOOL_RE = /^(?:run_command|Bash|run_shell_command|shell|exec_command|shell_command|execute_command|local_shell)$/i;
export const SEARCH_TOOL_RE = /^(?:grep_search|Grep|find_by_name|Glob)$/i;
export const PLAN_EXIT_TOOL_RE = /^(?:exit_plan_mode|ExitPlanMode)$/i;
export const PLAN_ENTER_TOOL_RE = /^(?:enter_plan_mode|EnterPlanMode)$/i;
export const READ_ONLY_TOOL_RE = /^(?:read_file|view_file|Read|read|grep_search|Grep|find_by_name|Glob|list_dir|send_message)$/i;

export const NON_CODE_DOC_CONFIG_EXTS = new Set([
    '.md', '.mdx', '.json', '.jsonc', '.toml', '.yml', '.yaml',
    '.txt', '.ini', '.cfg', '.conf', '.env', '.csv', '.lock',
]);

export const FALLBACK_ALLOW_EVENTS = new Set(['agy-pre-tool', 'agy-stop', 'agy-post-cascade-response']);

export const fallbackPayloadForEvent = (event) => (
    FALLBACK_ALLOW_EVENTS.has(event) ? '{"decision":"allow"}\n' : '{}\n'
);

export const CONVERSATION_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

export function isValidConversationId(id) {
    return typeof id === 'string' && CONVERSATION_ID_RE.test(id);
}

export function normalizeHookShellArgs(args) {
    const raw = args?.CommandLine ?? args?.command ?? args?.cmd ?? '';
    if (typeof raw === 'string') return raw;
    if (Array.isArray(raw)) {
        if (raw.length === 3 && typeof raw[1] === 'string' && /^-[a-z]*c$/i.test(raw[1])) return String(raw[2] ?? '');
        return raw.map(String).join(' ');
    }
    return '';
}
