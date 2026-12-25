/**
 * MCP `initialize` instructions string (kept under 1,000 chars so it survives tool deferral).
 */
import { PLEXER_CODE_MODE_TOOL_NAMES, PLEXER_MCP_TOOL_CANONICAL } from "./tool-names.js";

export { PLEXER_CODE_MODE_TOOL_NAMES };

export function toolSearchQuery(codeMode = false) {
    const names = codeMode ? PLEXER_CODE_MODE_TOOL_NAMES : PLEXER_MCP_TOOL_CANONICAL;
    return `select:${names.map((t) => `mcp__plexer__${t}`).join(",")}`;
}

export function codeModeMcpInstructions() {
    return [
        'Start with plexer_batch {"ops":[{"op":"explore","query":"how X works"}]}. Group reads: [{"op":"read","spans":["src/a.js:run"]},{"op":"callers","symbol":"run"}].',
        'Use trace for paths, blast for impact. Reuse [seen:] source or pass full:true to recover it.',
        'Use plexer_edit (patch | rename | move) for authorized edits.',
    ].join("\n");
}

export function mcpInstructions(opts = {}) {
    if (opts?.codeMode) return codeModeMcpInstructions();
    return [
        "Repo indexed by plexer (spans + edges; auto-refreshes). Query first; skip [seen:].",
        `Load all if deferred: ToolSearch "${toolSearchQuery()}"`,
        "- plexer_explore: how X works or connects (<n>: source). Start here.",
        "- plexer_find_code: short ranked list (`in`).",
        "- plexer_read: exact <file:sym|Lx-Ly> (`include_callers`).",
        "- plexer_trace_calls: callers/callees (direction, depth).",
        "- plexer_find_all: regex/literal grep (fixed:true).",
        "- plexer_file_api: file signatures (~200 tok).",
        "- plexer_repo_map: dir hubs/hotspots.",
        "- plexer_blast: git diff impact (base, depth, format).",
        "- plexer_health: scan, check, tree, fix, review, trend, next.",
        "- plexer_check_freshness: graph sync status.",
    ].join("\n");
}
