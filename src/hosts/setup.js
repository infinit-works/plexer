import { chmodSync, existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { claudeGlobalTargets, installClaudeGlobal } from '../claude/init.js';
import { packageRootDir } from '../claude/paths.js';
import { BIN_LAUNCH, mergeJsonKey } from '../util/config-write.js';
import { dirExists } from '../util/fs.js';
import { geminiHookTargets, hookTargets, installCodexHooks, installGeminiHooks } from './codex-hooks.js';
import { antigravitySkillTargets, ensureSymlink, installAntigravitySkill } from './antigravity.js';
import { mcpTargets, registerMcpConfigs } from './mcp-config.js';

function geminiCliDetected(home) {
    return existsSync(join(home, '.gemini', 'settings.json')) || existsSync(join(home, '.gemini', 'oauth_creds.json'));
}

function hasGeminiTarget(home, agentSet) {
    return agentSet ? agentSet.has('gemini') : geminiCliDetected(home);
}

function hasAntigravityTarget(home, agentSet) {
    if (agentSet && !agentSet.has('antigravity')) return false;
    return dirExists(join(home, '.gemini', 'config'))
        || dirExists(join(home, '.gemini', 'antigravity'))
        || dirExists(join(home, '.gemini', 'antigravity-cli'))
        || Boolean(agentSet?.has('antigravity'));
}

function collectGlobalSkillTargets(home, wantAgent, agentSet) {
    const out = [];
    if (wantAgent('agents')) out.push({ hostId: 'agents', id: 'agents-skill', path: join(home, '.agents', 'skills', 'plexer'), scope: 'global', kind: 'skill', what: 'plexer skill symlink' });
    if (wantAgent('claude')) out.push({ hostId: 'claude', id: 'claude-skill', path: join(home, '.claude', 'skills', 'plexer'), scope: 'global', kind: 'skill', what: 'plexer skill symlink' });
    if (hasGeminiTarget(home, agentSet)) out.push({ hostId: 'gemini', id: 'gemini-skill', path: join(home, '.gemini', 'skills', 'plexer'), scope: 'global', kind: 'skill', what: 'plexer skill symlink' });
    return out;
}

function collectGlobalHookTargets(home, wantAgent, agentSet) {
    const out = [];
    if (wantAgent('claude') && dirExists(join(home, '.claude'))) out.push(...claudeGlobalTargets(home).filter((t) => t.kind !== 'mcp'));
    if (wantAgent('agents') && dirExists(join(home, '.codex'))) out.push(...hookTargets(home));
    if (hasGeminiTarget(home, agentSet)) out.push(...geminiHookTargets({ home }));
    if (hasAntigravityTarget(home, agentSet)) out.push(...antigravitySkillTargets(home).filter((t) => t.id === 'antigravity-plugin'));
    return out;
}

function collectGlobalMcpTargets(home, pkgRoot, wantAgent, agentSet) {
    const out = [];
    if (wantAgent('claude') && dirExists(join(home, '.claude'))) out.push(...claudeGlobalTargets(home).filter((t) => t.kind === 'mcp'));
    if (wantAgent('agents') && dirExists(join(home, '.codex'))) out.push(...mcpTargets(pkgRoot, ['agents'], { home }));
    if (hasGeminiTarget(home, agentSet)) {
        out.push({ hostId: 'gemini', id: 'gemini-global-mcp', path: join(home, '.gemini', 'settings.json'), scope: 'global', kind: 'mcp', what: 'mcpServers.plexer' });
    }
    if (hasAntigravityTarget(home, agentSet)) out.push(...mcpTargets(pkgRoot, ['antigravity'], { home }));
    return out;
}

export function globalSetupTargets(opts = {}) {
    const home = opts.home ?? homedir();
    const binDir = opts.binDir ?? join(home, '.local', 'bin');
    const pkgRoot = opts.pkgRoot ?? packageRootDir();
    const agentSet = Array.isArray(opts.agents) ? new Set(opts.agents) : null;
    const wantAgent = (id) => !agentSet || agentSet.has(id);
    const out = [];
    if (opts.bin !== false) {
        out.push({ hostId: 'global', id: 'plexer-bin', path: join(binDir, 'plexer'), scope: 'global', kind: 'bin', what: 'plexer CLI symlink' });
    }
    if (opts.skills !== false) out.push(...collectGlobalSkillTargets(home, wantAgent, agentSet));
    if (opts.hooks !== false) out.push(...collectGlobalHookTargets(home, wantAgent, agentSet));
    if (opts.mcp === true) out.push(...collectGlobalMcpTargets(home, pkgRoot, wantAgent, agentSet));
    return out;
}

function installGlobalAgentHooks(home, pkgRoot, wantAgent, agentSet, results) {
    if (wantAgent('claude') && dirExists(join(home, '.claude'))) {
        results.hooks.push(...installClaudeGlobal(home, { hooks: true, mcp: false }));
    }
    if (wantAgent('agents') && dirExists(join(home, '.codex'))) results.hooks.push(...installCodexHooks(home));
    if (hasGeminiTarget(home, agentSet)) results.hooks.push(...installGeminiHooks({ home }));
    if (hasAntigravityTarget(home, agentSet)) {
        const cfgDir = join(home, '.gemini', 'config');
        if (!dirExists(cfgDir)) mkdirSync(cfgDir, { recursive: true });
        results.hooks.push(...installAntigravitySkill(home, { hooks: true, skills: false, pkgRoot }));
    }
}

function installGlobalAgentMcp(home, pkgRoot, wantAgent, agentSet, results) {
    if (wantAgent('claude') && dirExists(join(home, '.claude'))) {
        results.mcp.push(...installClaudeGlobal(home, { hooks: false, mcp: true }));
    }
    if (wantAgent('agents') && dirExists(join(home, '.codex'))) results.mcp.push(...registerMcpConfigs(pkgRoot, ['agents'], { home, global: true }));
    if (hasGeminiTarget(home, agentSet)) results.mcp.push(mergeJsonKey('gemini-global-mcp', join(home, '.gemini', 'settings.json'), 'mcpServers', BIN_LAUNCH));
    if (hasAntigravityTarget(home, agentSet)) results.mcp.push(...registerMcpConfigs(pkgRoot, ['antigravity'], { home, global: true }));
}

function installGlobalHooksAndMcp(home, pkgRoot, wantHooks, wantMcp, wantAgent, agentSet, results) {
    if (wantHooks) installGlobalAgentHooks(home, pkgRoot, wantAgent, agentSet, results);
    if (wantMcp) installGlobalAgentMcp(home, pkgRoot, wantAgent, agentSet, results);
}

export function runGlobalSetup(opts = {}) {
    const home = opts.home ?? homedir();
    const binDir = opts.binDir ?? join(home, '.local', 'bin');
    const pkgRoot = opts.pkgRoot ?? packageRootDir();
    const cliEntry = join(pkgRoot, 'bin', 'plexer.js');
    const agentSet = Array.isArray(opts.agents) ? new Set(opts.agents) : null;
    const wantAgent = (id) => !agentSet || agentSet.has(id);
    const results = { bin: [], skills: [], hooks: [], mcp: [] };

    if (opts.bin !== false) {
        try {
            chmodSync(cliEntry, 0o755);
        } catch (err) {
            if (!err || typeof err !== 'object' || !('code' in err)) throw err;
        }
        results.bin.push(ensureSymlink('plexer-bin', join(binDir, 'plexer'), cliEntry));
    }
    if (opts.skills !== false) {
        if (wantAgent('agents')) results.skills.push(ensureSymlink('agents-skill', join(home, '.agents', 'skills', 'plexer'), pkgRoot));
        if (wantAgent('claude')) results.skills.push(ensureSymlink('claude-skill', join(home, '.claude', 'skills', 'plexer'), pkgRoot));
        if (hasGeminiTarget(home, agentSet)) results.skills.push(ensureSymlink('gemini-skill', join(home, '.gemini', 'skills', 'plexer'), pkgRoot));
    }
    installGlobalHooksAndMcp(home, pkgRoot, opts.hooks !== false, opts.mcp === true, wantAgent, agentSet, results);
    return results;
}
