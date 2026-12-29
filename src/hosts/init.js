import { join } from "node:path";
import { homedir } from "node:os";
import { HOSTS, detectHosts } from "./registry.js";
import { upsertSection } from "./sections.js";
import { CLI_MCP_OPT_IN_HOSTS, registerMcpConfigs } from "./mcp-config.js";
import { installCodexHooks, installCodexInstructions, installCursorHooks, installGeminiHooks } from "./hooks.js";
import { installAntigravitySkill } from "./antigravity.js";
import { shouldSkipAntigravityAgentsMd } from "./plan.js";
import { writeOwned } from "../util/config-write.js";

export function runHostsInit(repo, opts = {}) {
    const home = opts.home ?? homedir();
    let selected;
    let unknown = [];
    if (opts.agents !== undefined) {
        const byId = new Map(HOSTS.map((h) => [h.id, h]));
        selected = opts.agents.flatMap((id) => byId.get(id) ?? []);
        unknown = opts.agents.filter((id) => !byId.has(id));
    } else {
        selected = opts.all ? HOSTS : detectHosts(home, repo);
    }
    const selectedIds = new Set(selected.map((h) => h.id));
    const skipAgyAgents = shouldSkipAntigravityAgentsMd(selectedIds, opts);
    const written = [];
    const writtenRelPaths = new Set();
    for (const host of selected) {
        if (
            (host.id === "antigravity" && host.relPath === "AGENTS.md" && skipAgyAgents) ||
            writtenRelPaths.has(host.relPath)
        )
            continue;
        writtenRelPaths.add(host.relPath);
        const path = join(repo, host.relPath);
        const action =
            host.kind === "owned"
                ? (() => {
                      const r = writeOwned(host.id, path, host.content());
                      return r.action === "updated" ? "replaced" : r.action;
                  })()
                : upsertSection(path, host.content()).action;
        written.push({ id: host.id, path, action });
    }
    const skipped = HOSTS.filter((h) => !selectedIds.has(h.id)).map((h) => h.id);
    const mcpHostIds =
        opts.mcp === false
            ? []
            : selected.map((h) => h.id).filter((id) => opts.mcp === true || !CLI_MCP_OPT_IN_HOSTS.has(id));
    const mcp = mcpHostIds.length === 0 ? [] : registerMcpConfigs(repo, mcpHostIds, { home, global: opts.global });
    const wantHooks = opts.hooks !== false;
    const hooks = [
        ...(opts.global !== false && selectedIds.has("agents")
            ? installCodexInstructions(home, { hooks: wantHooks })
            : []),
        ...(wantHooks && opts.global !== false && selectedIds.has("agents") ? installCodexHooks(home) : []),
        ...(wantHooks && selectedIds.has("gemini")
            ? installGeminiHooks({ home: opts.global === false ? undefined : home, repo })
            : []),
        ...(wantHooks && selectedIds.has("cursor") ? installCursorHooks(repo) : []),
        ...(opts.global !== false && selectedIds.has("antigravity")
            ? installAntigravitySkill(home, { hooks: opts.hooks, skills: opts.skills })
            : []),
    ];
    return { written, skipped, unknown, mcp, hooks };
}
