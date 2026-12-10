import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';
import { BIN_LAUNCH as BASE_BIN_LAUNCH, mergeJsonKey } from '../util/config-write.js';
import { dirExists } from '../util/fs.js';

export const BIN_LAUNCH = { command: BASE_BIN_LAUNCH.command, args: [...BASE_BIN_LAUNCH.args, '--code-mode'] };
const LEGACY_BIN_LAUNCH = { command: BASE_BIN_LAUNCH.command, args: [...BASE_BIN_LAUNCH.args, '--legacy-tools'] };
export { mergeJsonKey };

export const CLI_MCP_OPT_IN_HOSTS = new Set(['claude', 'agents', 'antigravity', 'gemini']);

const TOML_HEADER = '[mcp_servers.plexer]';
const isPlexerTomlHeader = (line) => {
    const t = line.trim();
    return t === TOML_HEADER || (t.startsWith('[mcp_servers.plexer.') && t.endsWith(']'));
};

export function stripTomlSection(text) {
    const lines = text.split('\n');
    const kept = [];
    let found = false;
    for (let i = 0; i < lines.length; ) {
        if (isPlexerTomlHeader(lines[i])) {
            found = true;
            i += 1;
            while (i < lines.length && !lines[i].trimStart().startsWith('[')) i += 1;
            continue;
        }
        kept.push(lines[i++]);
    }
    if (!found) return { rest: text, found: false };
    return { rest: kept.join('\n').replace(/\n{3,}/g, '\n\n').replace(/^\n+/, ''), found: true };
}

function appendSection(text, section) {
    if (text.trim() === '') return section;
    const sep = text.endsWith('\n\n') ? '' : text.endsWith('\n') ? '\n' : '\n\n';
    return `${text}${sep}${section}`;
}

function upsertCodexToml(id, path, launch = BIN_LAUNCH) {
    const existed = existsSync(path);
    const text = existed ? readFileSync(path, 'utf8') : '';
    const argList = launch.args.map((a) => JSON.stringify(a)).join(', ');
    const section = `${TOML_HEADER}\ncommand = ${JSON.stringify(launch.command)}\nargs = [${argList}]\n`;
    const { rest, found } = stripTomlSection(text);
    const next = appendSection(rest, section);
    if (found && text === next) return { id, path, action: 'unchanged' };
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, next);
    return { id, path, action: existed ? 'updated' : 'created' };
}

const jsonTarget = (hostId, id, path, topKey, entry, scope = 'repo') => ({
    hostId, id, path, scope, kind: 'mcp', what: `${topKey}.plexer`, format: 'json', topKey, entry,
});
const tomlTarget = (hostId, id, path, launch, scope = 'repo') => ({
    hostId, id, path, scope, kind: 'mcp', what: TOML_HEADER, format: 'toml', launch,
});

export function mcpTargets(repo, ids, opts = {}) {
    const home = opts.home ?? homedir();
    const launch = opts?.legacyTools ? LEGACY_BIN_LAUNCH : BIN_LAUNCH;
    const builders = {
        cursor: () => jsonTarget('cursor', 'cursor', join(repo, '.cursor', 'mcp.json'), 'mcpServers', launch),
        gemini: () => jsonTarget('gemini', 'gemini', join(repo, '.gemini', 'settings.json'), 'mcpServers', launch),
        antigravity: () => jsonTarget('antigravity', 'antigravity', join(home, '.gemini', 'config', 'mcp_config.json'), 'mcpServers', launch, 'global'),
        kiro: () => jsonTarget('kiro', 'kiro', join(repo, '.kiro', 'settings', 'mcp.json'), 'mcpServers', launch),
        grok: () => tomlTarget('grok', 'grok', join(repo, '.grok', 'config.toml'), launch),
        copilot: () => jsonTarget('copilot', 'copilot', join(repo, '.vscode', 'mcp.json'), 'servers', { type: 'stdio', ...launch }),
        windsurf: () => jsonTarget('windsurf', 'windsurf', join(home, '.codeium', 'windsurf', 'mcp_config.json'), 'mcpServers', launch, 'global'),
        opencode: () => jsonTarget('opencode', 'opencode', join(repo, 'opencode.json'), 'mcp', { type: 'local', command: [launch.command, ...launch.args], enabled: true }),
        agents: () => (dirExists(join(home, '.codex')) ? tomlTarget('agents', 'codex', join(home, '.codex', 'config.toml'), launch, 'global') : null),
    };
    return ids.map((id) => builders[id]?.()).filter(Boolean);
}

export function registerMcpConfigs(repo, ids, opts = {}) {
    return mcpTargets(repo, ids, opts)
        .filter((t) => opts.global !== false || t.scope !== 'global')
        .map((t) => (t.format === 'toml' ? upsertCodexToml(t.id, t.path, t.launch) : mergeJsonKey(t.id, t.path, t.topKey, t.entry)));
}
