/** In a file of its own, so that the hooks can use it without loading the server. */
/** The tools plexer advertises, as their canonical names. */
export const PLEXER_MCP_TOOL_CANONICAL = [
    "plexer_explore",
    "plexer_read",
    "plexer_trace_calls",
    "plexer_find_all",
    "plexer_repo_map",
    "plexer_blast",
    "plexer_health",
    "plexer_check_freshness",
];

export const PLEXER_CODE_MODE_TOOL_NAMES = ["plexer_batch", "plexer_edit"];

const CANONICAL_TOOL_SET = new Set(PLEXER_MCP_TOOL_CANONICAL);
const CODE_MODE_TOOL_SET = new Set(PLEXER_CODE_MODE_TOOL_NAMES);

export function isPlexerMcpTool(name) {
    return CANONICAL_TOOL_SET.has(name) || CODE_MODE_TOOL_SET.has(name);
}
