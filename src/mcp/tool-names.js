/**
 * The plexer MCP tool names, kept in a zero-import module so both the MCP server
 * (which also pulls in the whole engine) and the hooks (which must stay cheap
 * and engine-free) can share one list.
 */
/** The tools plexer advertises, as their canonical names. */
export const PLEXER_MCP_TOOL_CANONICAL = [
    'plexer_explore',
    'plexer_find_code',
    'plexer_read',
    'plexer_trace_calls',
    'plexer_find_all',
    'plexer_file_api',
    'plexer_repo_map',
    'plexer_blast',
    'plexer_health',
    'plexer_check_freshness',
];

export const PLEXER_CODE_MODE_TOOL_NAMES = [
    'plexer_batch',
    'plexer_edit',
];

const CANONICAL_TOOL_SET = new Set(PLEXER_MCP_TOOL_CANONICAL);
const CODE_MODE_TOOL_SET = new Set(PLEXER_CODE_MODE_TOOL_NAMES);

export function isPlexerMcpTool(name) {
    return CANONICAL_TOOL_SET.has(name) || CODE_MODE_TOOL_SET.has(name);
}

