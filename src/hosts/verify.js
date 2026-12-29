import { existsSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { mergePlexerHooks } from "../claude/settings-merge.js";
import { hooksShim } from "../claude/shim-template.js";
import { claudeDistDir, packageRootDir } from "../util/claude-paths.js";
import { codexHome, toPosixPath } from "../util/paths.js";
import { isManagedMcpEntry, MCP_CODE_MODE_LAUNCH as BIN_LAUNCH, globalMcpLaunch } from "../util/config-write.js";
import { managedPluginDigest, windowsPluginLayout } from "./antigravity.js";
import {
    codexHookEntries,
    codexHooksFeatureSection,
    geminiHookEntries,
    isCodexInstructionsConfigured,
} from "./hooks.js";
import { codexMcpSection } from "./mcp-config.js";
import { globalSetupTargets } from "./setup.js";

const VERIFIED_HOSTS = new Set(["agents", "antigravity", "claude", "gemini"]);

const read = (path) => readFileSync(path, "utf8");
const same = (a, b) => realpathSync(a) === realpathSync(b);
const state = (ok) => (ok ? "configured" : "stale");

function inspect(target, pkg, platform, shims) {
    const { id, path } = target;
    if (!existsSync(path)) return "missing";
    if (target.kind === "skill" && target.source) {
        return state(same(path, target.source) && existsSync(join(path, "SKILL.md")));
    }
    if (id === "codex-hook-shim" || id === "claude-global-shim" || id === "gemini-hook-shim-global") {
        return state(read(path) === hooksShim(claudeDistDir()));
    }
    if (id === "codex-hooks") {
        const { hooks } = JSON.parse(read(path));
        return state(
            codexHookEntries(shims.codex, { platform }).every(({ event, entry }) =>
                hooks?.[event]?.some((item) => isDeepStrictEqual(item, entry)),
            ),
        );
    }
    if (id === "claude-global-hooks") {
        const { hooks } = JSON.parse(read(path));
        const expected = mergePlexerHooks({}, toPosixPath(dirname(shims.claude)), { platform }).merged.hooks;
        return state(
            Object.entries(expected).every(([event, blocks]) =>
                blocks.every((entry) => hooks?.[event]?.some((item) => isDeepStrictEqual(item, entry))),
            ),
        );
    }
    if (id === "gemini-hooks-global") {
        const { hooks } = JSON.parse(read(path));
        return state(
            geminiHookEntries(shims.gemini, { platform }).every(({ event, entry }) =>
                hooks?.[event]?.some((item) => isDeepStrictEqual(item, entry)),
            ),
        );
    }
    if (id === "codex-hooks-feature") return codexHooksFeatureSection(read(path)).status;
    if (id === "codex-instructions")
        return state(isCodexInstructionsConfigured(read(path), { hooks: target.hooks !== false }));
    if (id === "antigravity-plugin") {
        const current =
            platform === "win32" ? managedPluginDigest(path) === windowsPluginLayout(pkg).digest : same(path, pkg);
        return state(
            current &&
                [
                    "plugin.json",
                    "hooks.json",
                    "bin/plexer-hook-client.cjs",
                    "skills/plexer/SKILL.md",
                    "skills/plexer-health/SKILL.md",
                ].every((name) => existsSync(join(path, name))),
        );
    }
    if (target.format === "toml") return codexMcpSection(read(path), target.launch).status;
    const topKey = target.topKey ?? "mcpServers";
    const expectedEntry =
        target.entry ??
        (id === "claude-global-mcp" || platform === "win32" ? globalMcpLaunch({ platform }) : BIN_LAUNCH);
    const config = JSON.parse(read(path))?.[topKey]?.plexer;
    if (!config) return "missing";
    if (config.disabled === true || config.enabled === false) return "disabled";
    if (!isManagedMcpEntry(config)) return "custom";
    return state(config.command === expectedEntry.command && isDeepStrictEqual(config.args, expectedEntry.args));
}

// Read only the declared configuration. Never execute commands found in user files.
export function verifySetup(opts = {}) {
    const home = opts.home ?? homedir();
    const targets = globalSetupTargets({ ...opts, bin: false, shim: false }).filter(({ hostId }) =>
        VERIFIED_HOSTS.has(hostId),
    );
    const shims = {
        codex: targets.find((t) => t.id === "codex-hook-shim")?.path,
        claude: targets.find((t) => t.id === "claude-global-shim")?.path,
        gemini: targets.find((t) => t.id === "gemini-hook-shim-global")?.path,
    };
    const components = targets.map((t) => {
        let status;
        try {
            status = inspect(t, opts.pkgRoot ?? packageRootDir(), opts.platform ?? process.platform, shims);
        } catch (err) {
            status = err instanceof SyntaxError ? "invalid" : "unreadable";
        }
        return { id: t.id, path: t.path, status };
    });
    if (
        opts.agents?.includes("agents") &&
        !shims.codex &&
        (opts.hooks !== false || opts.mcp) &&
        !targets.some((t) => t.id === "codex")
    ) {
        components.push({ id: "codex-home", path: codexHome(home), status: "missing" });
    }
    if (
        opts.agents?.includes("claude") &&
        !shims.claude &&
        (opts.hooks !== false || opts.mcp) &&
        !targets.some((t) => t.id === "claude-global-mcp")
    ) {
        components.push({ id: "claude-home", path: join(home, ".claude"), status: "missing" });
    }
    const ok = components.length > 0 && components.every((c) => c.status === "configured");
    const notes = [];
    if (shims.codex) notes.push("Review new or changed hooks in Codex with /hooks. Trust remains under your control.");
    if (targets.some((t) => t.id === "antigravity-plugin")) {
        notes.push("Check agy plugin list --json and verify the plugin in the app.");
        notes.push(
            "Run plexer version inside the Antigravity terminal sandbox. If unavailable, use MCP or local tools and report unverified checks.",
        );
        if ((opts.platform ?? process.platform) !== "win32") {
            const root = opts.pkgRoot ?? packageRootDir();
            notes.push(
                `Check read-only sandbox access to the installed package (${root}) and Node (${process.execPath}). No permissions were changed.`,
            );
        }
    }
    if (!ok) notes.push("Use the Plexer CLI or configured MCP tools. Report any outstanding checks before finishing.");
    return { ok, activation: "unverified", components, notes };
}
