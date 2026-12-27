import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { homedir } from "node:os";
import { hasPlexerIndex } from "../graph/root.js";
import { writeFileAtomic } from "../util/fs.js";
import { toPosixPath } from "../util/paths.js";
import {
    MCP_CODE_MODE_LAUNCH as BIN_LAUNCH,
    globalMcpLaunch,
    mergeJsonKey,
    readJsonObject,
    updateJsonConfig,
    writeOwned,
} from "../util/config-write.js";
import { mergePlexerHooks, mergePlexerSettings, statuslineWanted } from "./settings-merge.js";
import { statuslineShim, hooksShim, skillTemplate } from "./shim-template.js";
import { claudeDistDir } from "../util/claude-paths.js";

const globalHelpersDir = (home) => join(home, ".claude", "helpers");

export function claudeGlobalTargets(home) {
    const g = (id, path, kind, what) => ({ hostId: "claude", id, path, scope: "global", kind, what });
    return [
        g("claude-global-shim", join(globalHelpersDir(home), "plexer-hooks.cjs"), "hook", "hooks shim (user level)"),
        g(
            "claude-global-hooks",
            join(home, ".claude", "settings.json"),
            "hook",
            "SessionStart / UserPromptSubmit / PostToolUse / Stop",
        ),
        g("claude-global-mcp", join(home, ".claude.json"), "mcp", "mcpServers.plexer"),
    ];
}

function tryGlobalStep(target, fn) {
    try {
        return fn();
    } catch {
        return { id: target.id, path: target.path, action: "skipped-unparseable" };
    }
}

export function installClaudeGlobal(home, opts = {}) {
    const [shim, settings, mcp] = claudeGlobalTargets(home);
    const out = [];
    if (opts.hooks !== false) {
        const shimRes = tryGlobalStep(shim, () => writeOwned(shim.id, shim.path, hooksShim(claudeDistDir()), 0o755));
        out.push(shimRes);
        if (shimRes.action !== "skipped-unparseable") {
            const helpers = toPosixPath(globalHelpersDir(home));
            out.push(
                tryGlobalStep(settings, () =>
                    updateJsonConfig(
                        settings.id,
                        settings.path,
                        (e) => mergePlexerHooks(e, helpers, { platform: opts.platform }).merged,
                    ),
                ),
            );
        }
    }
    if (opts.mcp === true)
        out.push(tryGlobalStep(mcp, () => mergeJsonKey(mcp.id, mcp.path, "mcpServers", globalMcpLaunch(opts))));
    return out;
}

export function buildGraphIfMissing(dir, opts) {
    if (opts.build === false || !opts.cliPath || hasPlexerIndex(dir)) return false;
    try {
        execFileSync(process.execPath, [...process.execArgv, opts.cliPath, "build", "."], {
            cwd: dir,
            stdio: "inherit",
            timeout: 300000,
        });
        return true;
    } catch {
        return false;
    }
}

export function claudeTargets(dir) {
    const t = (path, what, kind = "claude") => ({ hostId: "claude", id: "claude", path, scope: "repo", kind, what });
    return [
        t(join(dir, ".claude", "settings.json"), "plexer statusline + hook blocks"),
        t(join(dir, ".claude", "helpers", "plexer-statusline.cjs"), "statusline shim", "statusline"),
        t(join(dir, ".claude", "helpers", "plexer-hooks.cjs"), "hooks shim", "hook"),
        t(join(dir, ".claude", "skills", "plexer", "SKILL.md"), "plexer skill", "skill"),
        t(join(dir, ".mcp.json"), "mcpServers.plexer", "mcp"),
    ];
}

export function runInit(dir, opts = {}) {
    const [settings, statusline, hooks, skill, mcpTarget] = claudeTargets(dir).map((t) => t.path);
    const loaded = readJsonObject(settings);
    let warnings = [];
    if (loaded === "unparseable") {
        warnings.push("Existing .claude/settings.json could not be parsed and was left untouched.");
    } else {
        const res = mergePlexerSettings(loaded.root, { statusline: opts.statusline, hooks: opts.hooks });
        warnings = res.warnings;
        if (!loaded.existed || JSON.stringify(res.merged) !== JSON.stringify(loaded.root)) {
            mkdirSync(dirname(settings), { recursive: true });
            writeFileAtomic(settings, `${JSON.stringify(res.merged, null, 2)}\n`);
        }
    }
    const bakedDir = claudeDistDir();
    const shims = [];
    if (statuslineWanted(opts)) {
        writeOwned("claude-statusline", statusline, statuslineShim(bakedDir), 0o755);
        shims.push(statusline);
    }
    if (opts.hooks !== false) {
        writeOwned("claude-hooks", hooks, hooksShim(bakedDir), 0o755);
        shims.push(hooks);
    }
    if (opts.skills !== false) writeOwned("claude-skill", skill, skillTemplate());
    const mcp =
        opts.mcp === true
            ? mergeJsonKey(
                  "claude",
                  mcpTarget,
                  "mcpServers",
                  (opts.platform ?? process.platform) === "win32"
                      ? globalMcpLaunch({ platform: opts.platform })
                      : BIN_LAUNCH,
              )
            : { id: "claude", path: mcpTarget, action: "unchanged" };
    const global =
        opts.global === false
            ? []
            : installClaudeGlobal(opts.home ?? homedir(), {
                  hooks: opts.hooks,
                  mcp: opts.mcp,
                  platform: opts.platform,
              });
    return { settingsPath: settings, shims, skill, mcp, global, warnings, built: buildGraphIfMissing(dir, opts) };
}
