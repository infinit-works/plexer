import { existsSync, mkdirSync, readdirSync, readlinkSync, rmdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { skillTemplate } from '../claude/shim-template.js';
import { packageRootDir } from '../util/claude-paths.js';
import { readJsonObject, writeOwned } from '../util/config-write.js';
import { tryLstatSync, tryRealpath } from '../util/fs.js';

const agyPaths = (home) => ({
    skillDir: join(home, '.gemini', 'skills', 'plexer'),
    skill: join(home, '.gemini', 'skills', 'plexer', 'SKILL.md'),
    legacySkill: join(home, '.gemini', 'config', 'skills', 'plexer'),
    plugin: join(home, '.gemini', 'config', 'plugins', 'plexer'),
    shim: join(home, '.gemini', 'config', 'helpers', 'plexer-hooks.cjs'),
    hooksJson: join(home, '.gemini', 'config', 'hooks.json'),
});

export function ensureSymlink(id, linkPath, targetPath) {
    const st = tryLstatSync(linkPath);
    if (st) {
        if (st.isSymbolicLink()) {
            const sameReal = existsSync(linkPath) && existsSync(targetPath) && tryRealpath(linkPath) === tryRealpath(targetPath);
            if (sameReal || resolve(dirname(linkPath), readlinkSync(linkPath)) === resolve(targetPath)) {
                return { id, path: linkPath, action: 'unchanged' };
            }
            rmSync(linkPath, { force: true });
        } else if (st.isDirectory()) {
            const entries = readdirSync(linkPath);
            if (entries.length === 0 || (entries.length === 1 && entries[0] === 'SKILL.md')) {
                rmSync(linkPath, { recursive: true, force: true });
            } else {
                return { id, path: linkPath, action: 'skipped-nonempty-dir' };
            }
        } else {
            rmSync(linkPath, { force: true });
        }
    }
    mkdirSync(dirname(linkPath), { recursive: true });
    symlinkSync(targetPath, linkPath);
    return { id, path: linkPath, action: 'linked' };
}

export function antigravitySkillTargets(home) {
    const p = agyPaths(home);
    const t = (id, path, kind, what) => ({ hostId: 'antigravity', id, path, scope: 'global', kind, what });
    return [
        t('antigravity-plugin', p.plugin, 'plugin', 'Antigravity plexer plugin'),
        t('antigravity-skill', p.skill, 'skill', 'plexer skill (shared)'),
        t('antigravity-hook-shim', p.shim, 'hook', 'legacy Antigravity hook shim'),
        t('antigravity-hooks', p.hooksJson, 'hook', 'legacy plexer-hooks entry in ~/.gemini/config/hooks.json'),
    ];
}

function isSkillSymlink(sDir) {
    return Boolean(tryLstatSync(dirname(sDir))?.isSymbolicLink() || tryLstatSync(sDir)?.isSymbolicLink())
        || existsSync(join(sDir, 'package.json')) || existsSync(join(sDir, '.git'));
}

function stripLegacyPlexerHooks(path) {
    const loaded = readJsonObject(path);
    if (loaded === 'unparseable' || !loaded.existed || !('plexer-hooks' in loaded.root)) {
        return { id: 'antigravity-hooks-cleanup', path, action: 'unchanged' };
    }
    delete loaded.root['plexer-hooks'];
    if (Object.keys(loaded.root).length === 0) {
        rmSync(path, { force: true });
        return { id: 'antigravity-hooks-cleanup', path, action: 'deleted' };
    }
    writeFileSync(path, `${JSON.stringify(loaded.root, null, 2)}\n`);
    return { id: 'antigravity-hooks-cleanup', path, action: 'updated' };
}

function removeIfExists(id, path) {
    if (!tryLstatSync(path)) return { id, path, action: 'unchanged' };
    rmSync(path, { force: true });
    try { rmdirSync(dirname(path)); } catch (err) {
        if (err?.code !== 'ENOTEMPTY' && err?.code !== 'ENOENT' && err?.code !== 'EEXIST') throw err;
    }
    return { id, path, action: 'deleted' };
}

export function hasGeminiCli(home) {
    return existsSync(join(home, '.gemini', 'settings.json')) || existsSync(join(home, '.gemini', 'oauth_creds.json'));
}

export function installAntigravitySkill(home, opts = {}) {
    const out = [];
    const p = agyPaths(home);
    const pkgRoot = opts.pkgRoot ?? packageRootDir();
    const wantSharedSkill = opts.skills === true || (opts.skills !== false && (hasGeminiCli(home) || opts.hooks === false));
    if (wantSharedSkill) {
        out.push(isSkillSymlink(p.skillDir)
            ? { id: 'antigravity-skill', path: p.skill, action: 'unchanged' }
            : writeOwned('antigravity-skill', p.skill, skillTemplate()));
    }
    if (opts.hooks === false) return out;

    const agyAppDir = join(home, '.gemini', 'antigravity');
    const cfgDir = join(home, '.gemini', 'config');
    if ((existsSync(agyAppDir) || existsSync(join(home, '.gemini', 'antigravity-cli'))) && !existsSync(cfgDir)) {
        mkdirSync(cfgDir, { recursive: true });
    }
    if (existsSync(join(pkgRoot, 'plugin.json'))) out.push(ensureSymlink('antigravity-plugin', p.plugin, pkgRoot));

    const cfgSkillsSt = tryLstatSync(join(cfgDir, 'skills'));
    if (cfgSkillsSt && !cfgSkillsSt.isSymbolicLink() && tryLstatSync(p.legacySkill)?.isSymbolicLink()) {
        out.push(removeIfExists('antigravity-dup-skill-cleanup', p.legacySkill));
    }
    const agySkillsParent = join(agyAppDir, 'skills');
    const staleAgySkill = join(agySkillsParent, 'plexer');
    const agySkillsSt = tryLstatSync(agySkillsParent);
    if (agySkillsSt && !agySkillsSt.isSymbolicLink()) {
        const st = tryLstatSync(staleAgySkill);
        if (st?.isSymbolicLink() || st?.isFile()) out.push(removeIfExists('antigravity-stale-skill-cleanup', staleAgySkill));
        else if (st?.isDirectory()) {
            rmSync(staleAgySkill, { recursive: true, force: true });
            out.push({ id: 'antigravity-stale-skill-cleanup', path: staleAgySkill, action: 'deleted' });
        }
    }
    const legacyShim = removeIfExists('antigravity-hook-shim-cleanup', p.shim);
    if (legacyShim.action !== 'unchanged') out.push(legacyShim);
    const legacyHooks = stripLegacyPlexerHooks(p.hooksJson);
    if (legacyHooks.action !== 'unchanged') out.push(legacyHooks);
    return out;
}
