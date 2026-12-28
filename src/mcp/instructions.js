/**
 * MCP What an agent is told when it connects over MCP. At most 1,000 characters, so hosts that load tools later still
 * show it.
 */
import { PLEXER_CODE_MODE_TOOL_NAMES, PLEXER_MCP_TOOL_CANONICAL } from "./tool-names.js";

export function toolSearchQuery(codeMode = false) {
    const names = codeMode ? PLEXER_CODE_MODE_TOOL_NAMES : PLEXER_MCP_TOOL_CANONICAL;
    return `select:${names.map((t) => `mcp__plexer__${t}`).join(",")}`;
}

export function codeModeMcpInstructions() {
    return [
        'Start with plexer_batch {"ops":[{"op":"explore","query":"how X works"}]}. Combine reads/checks: read(spans,fold,focus,skeleton), callers, grep, diff, diag, test, exec.',
        "After an edit, blast shows what broke. `[seen: …]` stands for lines already sent. full:true sends them again.",
        "plexer_edit changes files (patch | rename | move | refactor; supports edits[] and test:true).",
    ].join("\n");
}

export function mcpInstructions(opts = {}) {
    if (opts?.codeMode) return codeModeMcpInstructions();
    return [
        "Plexer is a map of this code. It follows edits by itself. `[seen: …]` stands for lines already sent.",
        `Load all if deferred: ToolSearch "${toolSearchQuery()}"`,
        "- plexer_explore: start here. How X works or reaches Y.",
        "- plexer_read: symbols or lines (`skeleton`: signatures only).",
        "- plexer_trace_calls: who uses a symbol, or what it uses.",
        "- plexer_find_all: search text.",
        "- plexer_repo_map: folders, most used symbols, test and build commands.",
        "- plexer_blast: what a change broke and who uses it.",
        "- plexer_health: dead code, copies, likely bugs.",
        "- plexer_check_freshness: is the index current.",
    ].join("\n");
}
