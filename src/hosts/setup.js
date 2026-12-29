import { chmodSync, existsSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { claudeGlobalTargets, installClaudeGlobal } from "../claude/init.js";
import { packageRootDir } from "../util/claude-paths.js";
import { dirExists } from "../util/fs.js";
import { codexHome } from "../util/paths.js";
import { ensureNativeShim, resolveShimPath } from "../util/shim.js";
import {
    codexInstructionsTarget,
    geminiHookTargets,
    hookTargets,
    installCodexHooks,
    installCodexInstructions,
    installGeminiHooks,
} from "./hooks.js";
import { antigravitySkillTargets, ensureSymlink, hasGeminiCli, installAntigravitySkill } from "./antigravity.js";
import { globalMcpLaunch, mergeJsonKey } from "../util/config-write.js";
import { mcpTargets, registerMcpConfigs } from "./mcp-config.js";

const hasGeminiTarget = (home, agentSet) => (agentSet ? agentSet.has("gemini") : hasGeminiCli(home));

function hasAntigravityTarget(home, agentSet) {
    if (agentSet && !agentSet.has("antigravity")) return false;
    return (
        dirExists(join(home, ".gemini", "config")) ||
        dirExists(join(home, ".gemini", "antigravity")) ||
        dirExists(join(home, ".gemini", "antigravity-cli")) ||
        Boolean(agentSet?.has("antigravity"))
    );
}

function resolveSetupContext(opts) {
    const home = opts.home ?? homedir();
    const binDir = opts.binDir ?? join(home, ".local", "bin");
    const pkgRoot = opts.pkgRoot ?? packageRootDir();
    const platform = opts.platform ?? process.platform;
    const agentSet = Array.isArray(opts.agents) ? new Set(opts.agents) : null;
    const want = (id) => !agentSet || agentSet.has(id);
    return {
        home,
        binDir,
        pkgRoot,
        // npm already provides plexer.cmd and plexer.ps1 on Windows.
        wantBin: platform !== "win32" && opts.bin !== false,
        shimOptions: wantsNativeShim(opts, platform) ? { pkgRoot, ...(opts.home ? { home } : {}) } : null,
        wantAgents: want("agents"),
        explicitAgents: Boolean(agentSet?.has("agents")),
        wantClaude: want("claude"),
        hasClaude: want("claude") && dirExists(join(home, ".claude")),
        hasCodex: want("agents") && dirExists(codexHome(home)),
        hasGemini: hasGeminiTarget(home, agentSet),
        hasAgy: hasAntigravityTarget(home, agentSet),
    };
}

const wantsNativeShim = (opts, platform) =>
    platform !== "win32" &&
    (opts.shim === true || (opts.shim !== false && (opts.bin !== false || opts.hooks !== false)));

function ensureExecutable(filePath) {
    if (!existsSync(filePath)) return;
    try {
        chmodSync(filePath, 0o755);
    } catch (err) {
        if (!err || typeof err !== "object" || !("code" in err)) throw err;
    }
}

function resolveGlobalBinEntry(pkgRoot) {
    const jsEntry = join(pkgRoot, "bin", "plexer.js");
    const posixWrapper = join(pkgRoot, "bin/plexer");
    ensureExecutable(jsEntry);
    ensureExecutable(posixWrapper);
    return existsSync(posixWrapper) ? posixWrapper : jsEntry;
}

// Antigravity reads ~/.agents/skills too, so the shared link would list its plugin skill twice.
// Codex also reads that directory, so keep the link until Codex has its own copy.
function sharedSkillRedundant(c) {
    const codex = codexHome(c.home);
    return (
        existsSync(join(c.home, ".gemini", "config", "plugins", "plexer", "skills", "plexer", "SKILL.md")) &&
        (!dirExists(codex) || existsSync(join(codex, "skills", "plexer", "SKILL.md")))
    );
}

function globalSkillTargets(c, opts) {
    if (opts.skills === false) return [];
    const wantShared = c.wantAgents && (c.explicitAgents || !sharedSkillRedundant(c));
    const hosts = [wantShared && "agents", c.wantClaude && "claude", c.hasGemini && "gemini"];
    const targets = hosts.filter(Boolean).map((hostId) => ({
        hostId,
        id: `${hostId}-skill`,
        path: join(c.home, `.${hostId}`, "skills", "plexer"),
        source: c.pkgRoot,
        scope: "global",
        kind: "skill",
        what: "plexer skill symlink",
    }));
    // Claude Code reads one skill per directory, so the package link alone hides the health skill.
    if (c.wantClaude)
        targets.push({
            hostId: "claude",
            id: "claude-health-skill",
            path: join(c.home, ".claude", "skills", "plexer-health"),
            source: join(c.pkgRoot, "skills", "plexer-health"),
            scope: "global",
            kind: "skill",
            what: "plexer-health skill symlink",
        });
    return targets;
}

function globalMcpTargets(c, opts) {
    if (opts.mcp !== true) return [];
    const out = [];
    if (c.hasClaude) out.push(...claudeGlobalTargets(c.home).filter((t) => t.kind === "mcp"));
    if (c.hasCodex) out.push(...mcpTargets(c.pkgRoot, ["agents"], { home: c.home, platform: opts.platform }));
    if (c.hasGemini)
        out.push({
            hostId: "gemini",
            id: "gemini-global-mcp",
            path: join(c.home, ".gemini", "settings.json"),
            scope: "global",
            kind: "mcp",
            what: "mcpServers.plexer",
            topKey: "mcpServers",
            entry: globalMcpLaunch({ platform: opts.platform }),
        });
    if (c.hasAgy) out.push(...mcpTargets(c.pkgRoot, ["antigravity"], { home: c.home, platform: opts.platform }));
    return out;
}

export function globalSetupTargets(opts = {}) {
    const c = resolveSetupContext(opts);
    const out = [];
    if (c.wantBin)
        out.push({
            hostId: "global",
            id: "plexer-bin",
            path: join(c.binDir, "plexer"),
            scope: "global",
            kind: "bin",
            what: "plexer CLI symlink",
        });
    out.push(...globalSkillTargets(c, opts));
    if (c.hasCodex) {
        const codexInstr = codexInstructionsTarget(c.home, { hooks: opts.hooks !== false });
        if (codexInstr) out.push(codexInstr);
    }
    if (opts.hooks !== false) {
        if (c.hasClaude) out.push(...claudeGlobalTargets(c.home).filter((t) => t.kind !== "mcp"));
        if (c.hasCodex) out.push(...hookTargets(c.home));
        if (c.hasGemini) out.push(...geminiHookTargets({ home: c.home }));
        if (c.hasAgy) out.push(...antigravitySkillTargets(c.home).filter((t) => t.id === "antigravity-plugin"));
    }
    out.push(...globalMcpTargets(c, opts));
    if (c.shimOptions) {
        const shimPath = resolveShimPath(c.shimOptions);
        out.push(
            {
                hostId: "global",
                id: "plexer-shim",
                path: shimPath,
                scope: "global",
                kind: "bin",
                what: "native plexer IPC shim binary",
            },
            {
                hostId: "global",
                id: "plexer-shim-sha256",
                path: `${shimPath}.sha256`,
                scope: "global",
                kind: "bin",
                what: "native plexer IPC shim checksum",
            },
        );
    }
    return out;
}

export function runGlobalSetup(opts = {}) {
    const c = resolveSetupContext(opts);
    const results = { bin: [], skills: [], hooks: [], mcp: [] };
    if (c.wantBin) {
        const cliEntry = resolveGlobalBinEntry(c.pkgRoot);
        results.bin.push(ensureSymlink("plexer-bin", join(c.binDir, "plexer"), cliEntry, "file"));
    }
    results.skills = globalSkillTargets(c, opts).map(({ id, path, source }) => ensureSymlink(id, path, source));
    if (c.hasCodex) results.hooks.push(...installCodexInstructions(c.home, { hooks: opts.hooks !== false }));
    if (opts.hooks !== false) {
        if (c.hasClaude)
            results.hooks.push(...installClaudeGlobal(c.home, { hooks: true, mcp: false, platform: opts.platform }));
        if (c.hasCodex) results.hooks.push(...installCodexHooks(c.home));
        if (c.hasGemini) results.hooks.push(...installGeminiHooks({ home: c.home }));
        if (c.hasAgy) {
            results.hooks.push(
                ...installAntigravitySkill(c.home, {
                    hooks: true,
                    skills: false,
                    pkgRoot: c.pkgRoot,
                    platform: opts.platform,
                }),
            );
        }
    }
    if (opts.mcp === true) {
        if (c.hasClaude)
            results.mcp.push(...installClaudeGlobal(c.home, { hooks: false, mcp: true, platform: opts.platform }));
        if (c.hasCodex)
            results.mcp.push(
                ...registerMcpConfigs(c.pkgRoot, ["agents"], { home: c.home, platform: opts.platform, global: true }),
            );
        if (c.hasGemini)
            results.mcp.push(
                mergeJsonKey(
                    "gemini-global-mcp",
                    join(c.home, ".gemini", "settings.json"),
                    "mcpServers",
                    globalMcpLaunch({ platform: opts.platform }),
                ),
            );
        if (c.hasAgy)
            results.mcp.push(
                ...registerMcpConfigs(c.pkgRoot, ["antigravity"], {
                    home: c.home,
                    platform: opts.platform,
                    global: true,
                }),
            );
    }
    if (c.shimOptions) {
        const shimRes = ensureNativeShim(c.shimOptions);
        results.shim = shimRes;
    }
    return results;
}
