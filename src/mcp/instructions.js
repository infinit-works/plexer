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
        "Repo indexed by plexer (code-mode: 2 tools; auto-refreshes). Query first; skip [seen:].",
        `Load if deferred: ToolSearch "${toolSearchQuery(true)}"`,
        "- plexer_batch: multi-op read/query batch (`ops`: ask, read, view, callers, callees, trace, grep, skeleton, map, blast, dossier, health, freshness).",
        "- plexer_edit: AST-guarded edits (`action`: patch | rename | move) with automatic syntax rollback.",
    ].join("\n");
}

export function mcpInstructions(opts = {}) {
    if (opts?.codeMode) return codeModeMcpInstructions();
    return [
        "Repo indexed by plexer (spans + edges; auto-refreshes). Query first; skip [seen:].",
        `Load all if deferred: ToolSearch "${toolSearchQuery()}"`,
        "- plexer_find_code: rank symbols (<n>: source, `in`).",
        "- plexer_read: exact <file:sym|Lx-Ly> (`include_callers`).",
        "- plexer_trace_calls: callers/callees (direction, depth).",
        "- plexer_find_all: regex/literal grep (fixed:true).",
        "- plexer_file_api: file signatures (~200 tok).",
        "- plexer_repo_map: dir hubs/hotspots.",
        "- plexer_blast: git diff impact (base, depth, format).",
        "- plexer_health: scan, check, tree, fix, review, trend.",
        "- plexer_check_freshness: graph sync status.",
    ].join("\n");
}
