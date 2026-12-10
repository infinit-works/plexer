import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { cacheDir, writeJsonAtomic } from '../util/state.js';

export const DEFAULT_MIDDLEWARE_CONFIG = Object.freeze({
    execCompress: true, execMaxBytes: 6000, execCache: true, execCacheTtlMs: 60_000,
    syntaxGuard: true, dossier: true, turn2Starvation: true, antiDoublePayTurn0: true,
    terse: true, qualityProfile: 'default', exploreEditStage1At: 4,
    midLoop: false, exploreGuard: false, postEditHubMinCallers: 3,
});

const MIDDLEWARE_CONFIG_SCHEMA = Object.freeze({
    execCompress: { type: 'boolean', envDisable: 'PLEXER_NO_EXEC_COMPRESS', envEnable: 'PLEXER_EXEC_COMPRESS' },
    execMaxBytes: { type: 'integer', min: 1500, max: 32000, envValue: 'PLEXER_EXEC_MAX_BYTES' },
    execCache: { type: 'boolean', envDisable: 'PLEXER_NO_EXEC_CACHE', envEnable: 'PLEXER_EXEC_CACHE' },
    execCacheTtlMs: { type: 'integer', min: 5000, max: 300_000, envValue: 'PLEXER_EXEC_CACHE_TTL_MS' },
    syntaxGuard: { type: 'boolean', envDisable: 'PLEXER_NO_SYNTAX_GUARD', envEnable: 'PLEXER_SYNTAX_GUARD' },
    dossier: { type: 'boolean', envDisable: 'PLEXER_NO_DOSSIER', envEnable: 'PLEXER_DOSSIER' },
    turn2Starvation: { type: 'boolean', envDisable: 'PLEXER_NO_TURN2_STARVATION', envEnable: 'PLEXER_TURN2_STARVATION' },
    antiDoublePayTurn0: { type: 'boolean', envDisable: 'PLEXER_NO_ANTI_DOUBLE_PAY', envEnable: 'PLEXER_ANTI_DOUBLE_PAY' },
    terse: { type: 'boolean', envEnable: 'PLEXER_TERSE', envDisable: 'PLEXER_NO_TERSE' },
    qualityProfile: { type: 'enum', values: ['default', 'high'], envValue: 'PLEXER_QUALITY_PROFILE' },
    exploreEditStage1At: { type: 'integer', min: 2, max: 12, envValue: 'PLEXER_EXPLORE_EDIT_STAGE1_AT' },
    midLoop: { type: 'boolean', envEnable: 'PLEXER_MID_LOOP', envDisable: 'PLEXER_NO_MID_LOOP' },
    exploreGuard: { type: 'boolean', envEnable: 'PLEXER_EXPLORE_GUARD', envDisable: 'PLEXER_NO_EXPLORE_GUARD' },
    postEditHubMinCallers: { type: 'integer', min: 1, max: 20, envValue: 'PLEXER_POST_EDIT_HUB_MIN_CALLERS' },
});

function parseBoolEnv(raw) {
    if (raw === undefined || raw === null || raw === '') return null;
    const s = String(raw).trim().toLowerCase();
    return ['1', 'true', 'yes', 'on'].includes(s) ? true : (['0', 'false', 'no', 'off'].includes(s) ? false : null);
}

function coerceConfigValue(key, rawValue) {
    const spec = MIDDLEWARE_CONFIG_SCHEMA[key];
    if (!spec) throw new Error(`Unknown middleware config key "${key}". Valid keys: ${Object.keys(MIDDLEWARE_CONFIG_SCHEMA).join(', ')}`);
    if (spec.type === 'boolean') {
        if (typeof rawValue === 'boolean') return rawValue;
        const parsed = parseBoolEnv(rawValue);
        if (parsed === null) throw new Error(`Config key "${key}" expects a boolean (true/false/1/0), got "${rawValue}"`);
        return parsed;
    }
    if (spec.type === 'enum') {
        const norm = String(rawValue ?? '').trim().toLowerCase();
        if (!spec.values.includes(norm)) throw new Error(`Config key "${key}" expects one of (${spec.values.join(', ')}), got "${rawValue}"`);
        return norm;
    }
    const n = Number(rawValue);
    if (!Number.isFinite(n)) throw new Error(`Config key "${key}" expects an integer, got "${rawValue}"`);
    return Math.max(spec.min, Math.min(spec.max, Math.floor(n)));
}

function readJsonSafe(filePath) {
    if (!filePath || !existsSync(filePath)) return {};
    try {
        const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch { return {}; }
}

export const globalConfigPath = (env = process.env) => join(env.XDG_CONFIG_HOME?.trim() || join(env.HOME || homedir(), '.config'), 'plexer', 'config.json');
const repoMiddlewareConfigPath = (repoRoot, overrideDir) => (repoRoot ? join(cacheDir(repoRoot, overrideDir), 'middleware.json') : null);

export function loadMiddlewareConfig(repoRoot = null, opts = {}) {
    const env = opts.env ?? process.env;
    const cfg = { ...DEFAULT_MIDDLEWARE_CONFIG };
    const apply = (layer) => {
        for (const key of Object.keys(MIDDLEWARE_CONFIG_SCHEMA)) {
            if (layer[key] === undefined) continue;
            try { cfg[key] = coerceConfigValue(key, layer[key]); } catch { /* ignore corrupt */ }
        }
    };
    apply(readJsonSafe(opts.globalPath ?? globalConfigPath(env)));
    if (repoRoot) apply(readJsonSafe(repoMiddlewareConfigPath(repoRoot, opts.overrideDir)));

    for (const [key, spec] of Object.entries(MIDDLEWARE_CONFIG_SCHEMA)) {
        if (spec.type === 'boolean') {
            const dis = spec.envDisable ? parseBoolEnv(env[spec.envDisable]) : null;
            const ena = spec.envEnable ? parseBoolEnv(env[spec.envEnable]) : null;
            if (dis === true) cfg[key] = false;
            else if (ena !== null) cfg[key] = ena;
        } else if (spec.envValue && env[spec.envValue] !== undefined && env[spec.envValue] !== '') {
            try { cfg[key] = coerceConfigValue(key, env[spec.envValue]); } catch { /* ignore invalid env */ }
        }
    }
    return cfg;
}

const targetConfigPath = (opts) => (opts.global
    ? (opts.globalPath ?? globalConfigPath(opts.env ?? process.env))
    : repoMiddlewareConfigPath(opts.repoRoot || process.cwd(), opts.overrideDir));

export function setMiddlewareConfigValue(key, rawValue, opts = {}) {
    const value = coerceConfigValue(key, rawValue);
    const path = targetConfigPath(opts);
    if (!path) throw new Error('Unable to resolve middleware config target path.');
    mkdirSync(dirname(path), { recursive: true });
    const current = readJsonSafe(path);
    current[key] = value;
    writeJsonAtomic(path, current);
    return { path, key, value };
}

export function resetMiddlewareConfig(opts = {}) {
    const path = targetConfigPath(opts);
    if (path && existsSync(path)) { rmSync(path, { force: true }); return { path, removed: true }; }
    return { path, removed: false };
}
