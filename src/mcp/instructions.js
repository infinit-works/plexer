/**
 * The `instructions` string returned in plexer's MCP `initialize` response.
 *
 * This is the one piece of plexer prose that survives **tool deferral**. When a
 * host has more tools than its schema budget allows, it sends tool *names* only
 * and withholds the JSONSchemas until a `ToolSearch`-style lookup fetches them —
 * measured in a real session: 111 tools deferred, of which plexer's tools arrived as
 * bare strings with no descriptions at all. The MCP spec's `instructions`
 * field is delivered on a separate track (Claude Code records it as its own
 * `mcp_instructions_delta` context layer), so it lands whole even then. Other
 * servers already rely on this — `claude-in-chrome` uses it for exactly the
 * batch-your-ToolSearch instruction below; plexer used to send nothing.
 *
 * Two jobs, in this order:
 *   1. Defuse the deferral tax. One lookup loads all nine tools for the whole
 *      session, so the cost is a single round trip, not two calls per use. An
 *      agent that doesn't know this can only assume the worse reading.
 *   2. Say what each tool is FOR as a decision rule, not a feature summary —
 *      because in a host with no hooks and no skill listing (a plain chat client
 *      with an MCP config), this string plus the tool descriptions are the entire
 *      steering budget plexer gets.
 *
 * Budget: keep this under ~1,000 characters. Observed sibling servers sit at
 * 660–984, and nothing proves a longer one survives un-truncated.
 */
import { PLEXER_CODE_MODE_TOOL_NAMES, PLEXER_MCP_TOOL_CANONICAL } from './tool-names.js';

export { PLEXER_CODE_MODE_TOOL_NAMES };

/** The `select:` argument that loads every plexer tool in one lookup. */
export function toolSearchQuery(codeMode = false) {
    const names = codeMode ? PLEXER_CODE_MODE_TOOL_NAMES : PLEXER_MCP_TOOL_CANONICAL;
    return `select:${names.map((t) => `mcp__plexer__${t}`).join(',')}`;
}

export function codeModeMcpInstructions() {
    return [
        'Repo indexed by plexer (code-mode: 2 tools; auto-refreshes). Query first; skip [seen:].',
        `Load if deferred: ToolSearch "${toolSearchQuery(true)}"`,
        '- plexer_batch: multi-op read/query batch (`ops`: ask, read, view, callers, callees, grep, skeleton, map, blast, dossier, health, freshness).',
        '- plexer_edit: AST-guarded edits (`action`: patch | rename) with automatic syntax rollback.',
    ].join('\n');
}

export function mcpInstructions(opts = {}) {
    if (opts?.codeMode) return codeModeMcpInstructions();
    return [
        'Repo indexed by plexer (spans + edges; auto-refreshes). Query first; skip [seen:].',
        `Load all if deferred: ToolSearch "${toolSearchQuery()}"`,
        '- plexer_find_code: rank symbols (<n>: source, `in`).',
        '- plexer_read: exact <file:sym|Lx-Ly> (`include_callers`).',
        '- plexer_trace_calls: callers/callees (direction, depth).',
        '- plexer_find_all: regex/literal grep (fixed:true).',
        '- plexer_file_api: file signatures (~200 tok).',
        '- plexer_repo_map: dir hubs/hotspots.',
        '- plexer_blast: git diff impact (base, depth, format).',
        '- plexer_health: scan, queue, scores.',
        '- plexer_check_freshness: graph sync status.',
    ].join('\n');
}
