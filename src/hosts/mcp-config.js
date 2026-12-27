import { readFileSync, mkdirSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { homedir } from "node:os";
import {
    MCP_CODE_MODE_LAUNCH as BIN_LAUNCH,
    MCP_LEGACY_LAUNCH as LEGACY_BIN_LAUNCH,
    globalMcpLaunch,
    mergeJsonKey,
} from "../util/config-write.js";
import { dirExists, writeFileAtomic } from "../util/fs.js";
import { codexHome } from "../util/paths.js";

export { BIN_LAUNCH, globalMcpLaunch, mergeJsonKey };

export const CLI_MCP_OPT_IN_HOSTS = new Set(["claude", "agents", "antigravity", "gemini"]);

const TOML_HEADER = "[mcp_servers.plexer]";
const PLEXER_TABLE = /^\[mcp_servers\.plexer(?:\.[\w-]+)*\]$/;
const TOML_ESCAPE = /\\(?:u[\da-f]{4}|U[\da-f]{8}|x[\da-f]{2})/i;

function customCodexSetting(table, line) {
    const key = line.split("=", 1)[0].replace(/[\s"']/g, "");
    if (table === "") return /^mcp_servers(?:$|\.plexer(?:\.|$))/.test(key) || TOML_ESCAPE.test(key);
    if (table === "[mcp_servers]") return /^plexer(?:\.|$)/.test(key) || TOML_ESCAPE.test(key);
    if (!PLEXER_TABLE.test(table)) return false;
    if (!/^[\w-]+\s*=/.test(line)) return true;
    return table === TOML_HEADER && /^url\s*=/.test(line);
}

function tomlNesting(line) {
    const syntax = line.replace(/"(?:\\.|[^"\\])*"|'[^']*'|#.*/g, "");
    return (syntax.match(/[[{]/g)?.length ?? 0) - (syntax.match(/[\]}]/g)?.length ?? 0);
}

// Setup and removal share a deliberately small editable subset of TOML. A
// header inside a multiline string is data, so decline the entire edit.
function inspectCodexToml(lines) {
    let table = "",
        start = -1,
        depth = 0;
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i].trim();
        if (!line || line.startsWith("#")) continue;
        if (line.includes('"""') || line.includes("'''")) return { status: "custom" };
        if (depth) {
            depth += tomlNesting(line);
            continue;
        }
        if (line.startsWith("[")) {
            table = line;
            const header = line.replace(/[\s"']/g, "");
            if (TOML_ESCAPE.test(line) || (/^\[\[?mcp_servers\.plexer[.\]]/.test(header) && !PLEXER_TABLE.test(line)))
                return { status: "custom" };
            if (/^\[mcp_servers\]/.test(header)) table = "[mcp_servers]";
            if (line === TOML_HEADER) {
                if (start >= 0) return { status: "custom" };
                start = i;
            }
            continue;
        }
        if (customCodexSetting(table, line)) return { status: "custom" };
        depth = tomlNesting(line);
        if (depth && PLEXER_TABLE.test(table)) return { status: "custom" };
        if (table === TOML_HEADER && /^enabled\s*=\s*false\b/.test(line)) return { status: "disabled" };
    }
    return depth ? { status: "custom" } : { start };
}

export function stripTomlSection(text) {
    const eol = text.includes("\r\n") ? "\r\n" : "\n";
    const lines = text.split(/\r\n|\n/);
    if (inspectCodexToml(lines).status) return { rest: text, found: false };
    const kept = [];
    let found = false;
    for (let i = 0; i < lines.length; ) {
        if (PLEXER_TABLE.test(lines[i].trim())) {
            found = true;
            i += 1;
            while (i < lines.length && !lines[i].trimStart().startsWith("[")) i += 1;
            continue;
        }
        kept.push(lines[i++]);
    }
    if (!found) return { rest: text, found: false };
    return { rest: kept.join(eol), found: true };
}

function appendSection(text, section, eol = "\n") {
    if (text.trim() === "") return section;
    const doubleEol = eol + eol;
    const sep = text.endsWith(doubleEol) ? "" : text.endsWith(eol) ? eol : doubleEol;
    return `${text}${sep}${section}`;
}

// Only replace the single-line launch fields written by Plexer. Leave trust,
// disabled flags, environment tables and unrelated host settings alone.
export function codexMcpSection(text, launch) {
    const eol = text.includes("\r\n") ? "\r\n" : "\n";
    const lines = text.split(/\r\n|\n/);
    const { start, status } = inspectCodexToml(lines);
    if (status) return { status };
    const args = launch.args.map((a) => JSON.stringify(a)).join(", ");
    const fields = { command: "command = " + JSON.stringify(launch.command), args: "args = [" + args + "]" };
    if (start < 0) {
        return {
            status: "missing",
            next: appendSection(text, [TOML_HEADER, ...Object.values(fields), ""].join(eol), eol),
        };
    }
    let end = start + 1;
    let changed = false;
    for (; end < lines.length && !lines[end].trimStart().startsWith("["); end++) {
        const line = lines[end].trim();
        const key = /^(command|args)\s*=/.exec(line)?.[1];
        if (!key) continue;
        if (!fields[key] || !/^(?:command\s*=\s*"(?:\\.|[^"\\])*"|args\s*=\s*\[.*\])$/.test(line))
            return { status: "custom" };
        if (line !== fields[key]) {
            lines[end] = fields[key];
            changed = true;
        }
        delete fields[key];
    }
    const missing = Object.values(fields);
    if (!changed && !missing.length) return { status: "configured", next: text };
    lines.splice(start + 1, 0, ...missing);
    return { status: "stale", next: lines.join(eol) };
}

function upsertCodexToml(id, path, launch = BIN_LAUNCH) {
    const existed = existsSync(path);
    const text = existed ? readFileSync(path, "utf8") : "";
    const { next, status } = codexMcpSection(text, launch);
    if (next === undefined) return { id, path, action: "skipped-" + status };
    if (text === next) return { id, path, action: "unchanged" };
    mkdirSync(dirname(path), { recursive: true });
    writeFileAtomic(path, next);
    return { id, path, action: existed ? "updated" : "created" };
}

const jsonTarget = (hostId, id, path, topKey, entry, scope = "repo") => ({
    hostId,
    id,
    path,
    scope,
    kind: "mcp",
    what: `${topKey}.plexer`,
    format: "json",
    topKey,
    entry,
});
const tomlTarget = (hostId, id, path, launch, scope = "repo") => ({
    hostId,
    id,
    path,
    scope,
    kind: "mcp",
    what: TOML_HEADER,
    format: "toml",
    launch,
});

export function mcpTargets(repo, ids, opts = {}) {
    const home = opts.home ?? homedir();
    const codex = codexHome(home);
    const globalLaunch = globalMcpLaunch(opts);
    const launch =
        (opts?.platform ?? process.platform) === "win32"
            ? globalLaunch
            : opts?.legacyTools
              ? LEGACY_BIN_LAUNCH
              : BIN_LAUNCH;
    const builders = {
        cursor: () => jsonTarget("cursor", "cursor", join(repo, ".cursor", "mcp.json"), "mcpServers", launch),
        gemini: () => jsonTarget("gemini", "gemini", join(repo, ".gemini", "settings.json"), "mcpServers", launch),
        antigravity: () =>
            jsonTarget(
                "antigravity",
                "antigravity",
                join(home, ".gemini", "config", "mcp_config.json"),
                "mcpServers",
                globalLaunch,
                "global",
            ),
        kiro: () => jsonTarget("kiro", "kiro", join(repo, ".kiro", "settings", "mcp.json"), "mcpServers", launch),
        grok: () => tomlTarget("grok", "grok", join(repo, ".grok", "config.toml"), launch),
        copilot: () =>
            jsonTarget("copilot", "copilot", join(repo, ".vscode", "mcp.json"), "servers", {
                type: "stdio",
                ...launch,
            }),
        windsurf: () =>
            jsonTarget(
                "windsurf",
                "windsurf",
                join(home, ".codeium", "windsurf", "mcp_config.json"),
                "mcpServers",
                globalLaunch,
                "global",
            ),
        opencode: () =>
            jsonTarget("opencode", "opencode", join(repo, "opencode.json"), "mcp", {
                type: "local",
                command: [launch.command, ...launch.args],
                enabled: true,
            }),
        agents: () =>
            dirExists(codex) ? tomlTarget("agents", "codex", join(codex, "config.toml"), globalLaunch, "global") : null,
    };
    return ids.map((id) => builders[id]?.()).filter(Boolean);
}

export function registerMcpConfigs(repo, ids, opts = {}) {
    return mcpTargets(repo, ids, opts)
        .filter((t) => opts.global !== false || t.scope !== "global")
        .map((t) =>
            t.format === "toml"
                ? upsertCodexToml(t.id, t.path, t.launch)
                : mergeJsonKey(t.id, t.path, t.topKey, t.entry),
        );
}
