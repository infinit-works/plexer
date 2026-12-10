import { chmodSync, existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { claudeGlobalTargets, installClaudeGlobal } from '../claude/init.js';
import { packageRootDir } from '../util/claude-paths.js';
import { dirExists } from '../util/fs.js';
import { ensureNativeShim, resolveShimPath } from '../util/shim.js';
import { geminiHookTargets, hookTargets, installCodexHooks, installGeminiHooks } from './codex-hooks.js';
import { antigravitySkillTargets, ensureSymlink, hasGeminiCli, installAntigravitySkill } from './antigravity.js';
import { BIN_LAUNCH, mcpTargets, mergeJsonKey, registerMcpConfigs } from './mcp-config.js';

const hasGeminiTarget = (home, agentSet) => (agentSet ? agentSet.has('gemini') : hasGeminiCli(home));

function hasAntigravityTarget(home, agentSet) {
    if (agentSet && !agentSet.has('antigravity')) return false;
    return dirExists(join(home, '.gemini', 'config'))
        || dirExists(join(home, '.gemini', 'antigravity'))
        || dirExists(join(home, '.gemini', 'antigravity-cli'))
        || Boolean(agentSet?.has('antigravity'));
}

function resolveSetupContext(opts) {
    const home = opts.home ?? homedir();
    const binDir = opts.binDir ?? join(home, '.local', 'bin');
    const pkgRoot = opts.pkgRoot ?? packageRootDir();
    const agentSet = Array.isArray(opts.agents) ? new Set(opts.agents) : null;
    const want = (id) => !agentSet || agentSet.has(id);
    return {
        home, binDir, pkgRoot,
        wantAgents: want('agents'),
        wantClaude: want('claude'),
        hasClaude: want('claude') && dirExists(join(home, '.claude')),
        hasCodex: want('agents') && dirExists(join(home, '.codex')),
        hasGemini: hasGeminiTarget(home, agentSet),
        hasAgy: hasAntigravityTarget(home, agentSet),
    };
}

const wantsNativeShim = (opts, platform) =>
    platform !== 'win32' && (opts.shim === true || (opts.shim !== false && (opts.bin !== false || opts.hooks !== false)));

function ensureExecutable(filePath) {
    if (!existsSync(filePath)) return;
    try { chmodSync(filePath, 0o755); } catch (err) {
        if (!err || typeof err !== 'object' || !('code' in err)) throw err;
    }
}

function resolveGlobalBinEntry(pkgRoot, platform) {
    const jsEntry = join(pkgRoot, 'bin', 'plexer.js');
    const posixWrapper = join(pkgRoot, 'bin/plexer');
    ensureExecutable(jsEntry);
    ensureExecutable(posixWrapper);
    return platform !== 'win32' && existsSync(posixWrapper) ? posixWrapper : jsEntry;
}

export function globalSetupTargets(opts = {}) {
    const c = resolveSetupContext(opts);
    const out = [];
    if (opts.bin !== false) out.push({ hostId: 'global', id: 'plexer-bin', path: join(c.binDir, 'plexer'), scope: 'global', kind: 'bin', what: 'plexer CLI symlink' });
    if (opts.skills !== false) {
        if (c.wantAgents) out.push({ hostId: 'agents', id: 'agents-skill', path: join(c.home, '.agents', 'skills', 'plexer'), scope: 'global', kind: 'skill', what: 'plexer skill symlink' });
        if (c.wantClaude) out.push({ hostId: 'claude', id: 'claude-skill', path: join(c.home, '.claude', 'skills', 'plexer'), scope: 'global', kind: 'skill', what: 'plexer skill symlink' });
        if (c.hasGemini) out.push({ hostId: 'gemini', id: 'gemini-skill', path: join(c.home, '.gemini', 'skills', 'plexer'), scope: 'global', kind: 'skill', what: 'plexer skill symlink' });
    }
    if (opts.hooks !== false) {
        if (c.hasClaude) out.push(...claudeGlobalTargets(c.home).filter((t) => t.kind !== 'mcp'));
        if (c.hasCodex) out.push(...hookTargets(c.home));
        if (c.hasGemini) out.push(...geminiHookTargets({ home: c.home }));
        if (c.hasAgy) out.push(...antigravitySkillTargets(c.home).filter((t) => t.id === 'antigravity-plugin'));
    }
    if (opts.mcp === true) {
        if (c.hasClaude) out.push(...claudeGlobalTargets(c.home).filter((t) => t.kind === 'mcp'));
        if (c.hasCodex) out.push(...mcpTargets(c.pkgRoot, ['agents'], { home: c.home }));
        if (c.hasGemini) out.push({ hostId: 'gemini', id: 'gemini-global-mcp', path: join(c.home, '.gemini', 'settings.json'), scope: 'global', kind: 'mcp', what: 'mcpServers.plexer' });
        if (c.hasAgy) out.push(...mcpTargets(c.pkgRoot, ['antigravity'], { home: c.home }));
    }
    const platform = opts.platform ?? process.platform;
    if (wantsNativeShim(opts, platform)) {
        const shimPath = resolveShimPath(opts.home ? { home: c.home } : {});
        out.push(
            { hostId: 'global', id: 'plexer-shim', path: shimPath, scope: 'global', kind: 'bin', what: 'native plexer IPC shim binary' },
            { hostId: 'global', id: 'plexer-shim-sha256', path: `${shimPath}.sha256`, scope: 'global', kind: 'bin', what: 'native plexer IPC shim checksum' },
        );
    }
    return out;
}

export function runGlobalSetup(opts = {}) {
    const c = resolveSetupContext(opts);
    const platform = opts.platform ?? process.platform;
    const results = { bin: [], skills: [], hooks: [], mcp: [] };
    if (opts.bin !== false) {
        const cliEntry = resolveGlobalBinEntry(c.pkgRoot, platform);
        results.bin.push(ensureSymlink('plexer-bin', join(c.binDir, 'plexer'), cliEntry));
    }
    if (opts.skills !== false) {
        if (c.wantAgents) results.skills.push(ensureSymlink('agents-skill', join(c.home, '.agents', 'skills', 'plexer'), c.pkgRoot));
        if (c.wantClaude) results.skills.push(ensureSymlink('claude-skill', join(c.home, '.claude', 'skills', 'plexer'), c.pkgRoot));
        if (c.hasGemini) results.skills.push(ensureSymlink('gemini-skill', join(c.home, '.gemini', 'skills', 'plexer'), c.pkgRoot));
    }
    if (opts.hooks !== false) {
        if (c.hasClaude) results.hooks.push(...installClaudeGlobal(c.home, { hooks: true, mcp: false }));
        if (c.hasCodex) results.hooks.push(...installCodexHooks(c.home));
        if (c.hasGemini) results.hooks.push(...installGeminiHooks({ home: c.home }));
        if (c.hasAgy) {
            const cfgDir = join(c.home, '.gemini', 'config');
            if (!dirExists(cfgDir)) mkdirSync(cfgDir, { recursive: true });
            results.hooks.push(...installAntigravitySkill(c.home, { hooks: true, skills: false, pkgRoot: c.pkgRoot }));
        }
    }
    if (opts.mcp === true) {
        if (c.hasClaude) results.mcp.push(...installClaudeGlobal(c.home, { hooks: false, mcp: true }));
        if (c.hasCodex) results.mcp.push(...registerMcpConfigs(c.pkgRoot, ['agents'], { home: c.home, global: true }));
        if (c.hasGemini) results.mcp.push(mergeJsonKey('gemini-global-mcp', join(c.home, '.gemini', 'settings.json'), 'mcpServers', BIN_LAUNCH));
        if (c.hasAgy) results.mcp.push(...registerMcpConfigs(c.pkgRoot, ['antigravity'], { home: c.home, global: true }));
    }
    if (opts.shim === true || (opts.shim !== false && (opts.bin !== false || opts.hooks !== false))) {
        const shimRes = ensureNativeShim({ pkgRoot: c.pkgRoot, ...(opts.home ? { home: c.home } : {}) });
        if (shimRes.ok) results.shim = shimRes;
    }
    return results;
}
