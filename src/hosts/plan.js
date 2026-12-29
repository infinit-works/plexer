import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { homedir } from "node:os";
import { HOSTS, detectClaude, detectHosts } from "./registry.js";
import { CLI_MCP_OPT_IN_HOSTS, mcpTargets } from "./mcp-config.js";
import { codexInstructionsTarget, cursorHookTargets, geminiHookTargets, hookTargets } from "./hooks.js";
import { antigravitySkillTargets, hasGeminiCli } from "./antigravity.js";
import { claudeGlobalTargets, claudeTargets } from "../claude/init.js";

const ANTIGRAVITY_LEGACY_CLEANUP_IDS = new Set(["antigravity-hook-shim", "antigravity-hooks"]);

export function shouldSkipAntigravityAgentsMd(selectedIds, opts = {}) {
    if ((opts.global === false && opts.globalPluginInstalled !== true) || opts.hooks === false) return false;
    const idSet = selectedIds instanceof Set ? selectedIds : new Set(selectedIds);
    if (!idSet.has("antigravity")) return false;
    return !HOSTS.some((h) => h.id !== "antigravity" && h.relPath === "AGENTS.md" && idSet.has(h.id));
}

function wantsAntigravitySharedSkill(skillFilePath, opts = {}) {
    if (opts.skills === false) return false;
    if (opts.skills === true || opts.hooks === false) return true;
    return hasGeminiCli(opts.home ?? dirname(dirname(dirname(dirname(skillFilePath)))));
}

function keepPlannedWrite(w, opts, { skipAgyAgents, home } = {}) {
    if (opts.global === false && w.scope === "global") return false;
    if (w.kind === "instruction") return !(w.hostId === "antigravity" && skipAgyAgents);
    if (w.kind === "mcp") return opts.mcp !== false && (opts.mcp === true || !CLI_MCP_OPT_IN_HOSTS.has(w.hostId));
    if (w.kind === "hook" || w.kind === "plugin") return opts.hooks !== false;
    if (w.kind === "statusline") return opts.statusline !== false;
    if (w.kind === "skill") {
        if (opts.skills === false) return false;
        return w.id !== "antigravity-skill" || wantsAntigravitySharedSkill(w.path, home ? { ...opts, home } : opts);
    }
    return true;
}

export function planInit(repo, opts = {}) {
    const home = opts.home ?? homedir();
    const detected = new Set(detectHosts(home, repo).map((h) => h.id));
    const hasExplicit = Array.isArray(opts.ids);
    const skipAgyAgents = hasExplicit && shouldSkipAntigravityAgentsMd(opts.ids, opts);
    const extraTargets = {
        agents: () => {
            const instr = codexInstructionsTarget(home, { hooks: opts.hooks !== false });
            return [...(instr ? [instr] : []), ...hookTargets(home)];
        },
        gemini: () => geminiHookTargets({ home, repo }),
        cursor: () => cursorHookTargets(repo),
        antigravity: () =>
            antigravitySkillTargets(home).filter(
                (t) => !ANTIGRAVITY_LEGACY_CLEANUP_IDS.has(t.id) || existsSync(t.path),
            ),
    };
    const claudeRaw = [...claudeTargets(repo), ...claudeGlobalTargets(home)];
    const plans = [
        {
            id: "claude",
            name: "Claude Code",
            detected: detectClaude(home, repo),
            writes: hasExplicit
                ? claudeRaw.filter((w) => keepPlannedWrite(w, opts, { skipAgyAgents, home }))
                : claudeRaw,
        },
        ...HOSTS.map((host) => {
            const raw = [
                {
                    hostId: host.id,
                    id: host.id,
                    path: join(repo, host.relPath),
                    scope: "repo",
                    kind: "instruction",
                    what: host.kind === "owned" ? "plexer-owned file" : "fenced plexer section",
                },
                ...mcpTargets(repo, [host.id], { home }),
                ...(extraTargets[host.id]?.() ?? []),
            ];
            return {
                id: host.id,
                name: host.name,
                detected: detected.has(host.id),
                writes: hasExplicit ? raw.filter((w) => keepPlannedWrite(w, opts, { skipAgyAgents, home })) : raw,
            };
        }),
    ];
    return opts.ids ? plans.filter((p) => opts.ids.includes(p.id)) : plans;
}

export function selectedWrites(plan, ids, opts = {}) {
    const skipAgyAgents = shouldSkipAntigravityAgentsMd(ids, opts);
    const seenInstructionPaths = new Set();
    return plan
        .filter((p) => ids.includes(p.id))
        .flatMap((p) => p.writes)
        .filter((w) => {
            if (!keepPlannedWrite(w, opts, { skipAgyAgents })) return false;
            if (w.kind === "instruction") {
                if (seenInstructionPaths.has(w.path)) return false;
                seenInstructionPaths.add(w.path);
            }
            return true;
        });
}
