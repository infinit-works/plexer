import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { cacheDir, writeJsonAtomic } from '../util/state.js';

export const DEFAULT_MIDDLEWARE_CONFIG = Object.freeze({
    execCompress: true, execMaxBytes: 6000, execCache: true, execCacheTtlMs: 60_000,
    syntaxGuard: true, dossier: true, turn2Starvation: true, antiDoublePayTurn0: true,
    terse: true, qualityProfile: 'auto', exploreEditStage1At: 4,
    midLoop: false, exploreGuard: false, postEditHubMinCallers: 3,
    extraPostShellWatch: Object.freeze([]), extraTestRunners: Object.freeze([]),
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
    qualityProfile: { type: 'enum', values: ['auto', 'compact', 'default', 'high'], envValue: 'PLEXER_QUALITY_PROFILE' },
    exploreEditStage1At: { type: 'integer', min: 2, max: 12, envValue: 'PLEXER_EXPLORE_EDIT_STAGE1_AT' },
    midLoop: { type: 'boolean', envEnable: 'PLEXER_MID_LOOP', envDisable: 'PLEXER_NO_MID_LOOP' },
    exploreGuard: { type: 'boolean', envEnable: 'PLEXER_EXPLORE_GUARD', envDisable: 'PLEXER_NO_EXPLORE_GUARD' },
    postEditHubMinCallers: { type: 'integer', min: 1, max: 20, envValue: 'PLEXER_POST_EDIT_HUB_MIN_CALLERS' },
    extraPostShellWatch: { type: 'stringList', maxItems: 64, maxLen: 160, envValue: 'PLEXER_EXTRA_POST_SHELL_WATCH' },
    extraTestRunners: { type: 'stringList', maxItems: 64, maxLen: 160, envValue: 'PLEXER_EXTRA_TEST_RUNNERS' },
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
    if (spec.type === 'stringList') {
        let rawList;
        if (Array.isArray(rawValue)) rawList = rawValue;
        else if (typeof rawValue === 'string') {
            const trimmed = rawValue.trim();
            if (!trimmed) return [];
            if (trimmed.startsWith('[')) {
                const parsed = JSON.parse(trimmed);
                if (!Array.isArray(parsed)) throw new Error(`Config key "${key}" expects a JSON array or comma-separated list`);
                rawList = parsed;
            } else {
                rawList = trimmed.split(',');
            }
        } else {
            throw new Error(`Config key "${key}" expects an array of strings or comma-separated list`);
        }
        const out = [];
        for (const item of rawList) {
            const s = typeof item === 'string' ? item.trim() : (item && typeof item === 'object' && typeof item.cmd === 'string' ? item.cmd.trim() : '');
            if (!s || s.length > (spec.maxLen ?? 160)) continue;
            if (!out.includes(s)) out.push(s);
            if (out.length >= (spec.maxItems ?? 64)) break;
        }
        return out;
    }
    const n = Number(rawValue);
    if (!Number.isFinite(n)) throw new Error(`Config key "${key}" expects an integer, got "${rawValue}"`);
    return Math.max(spec.min, Math.min(spec.max, Math.floor(n)));
}

function readJsonResult(filePath) {
    if (!filePath || !existsSync(filePath)) return { data: {}, exists: false, corrupt: false, error: null };
    try {
        const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            return { data: {}, exists: true, corrupt: true, error: new Error(`Middleware config must be a JSON object: ${filePath}`) };
        }
        return { data: parsed, exists: true, corrupt: false, error: null };
    } catch (error) {
        return { data: {}, exists: true, corrupt: true, error };
    }
}

export const globalConfigPath = (env = process.env) => {
    if (env.XDG_CONFIG_HOME?.trim()) return join(env.XDG_CONFIG_HOME.trim(), 'plexer', 'config.json');
    if (process.platform === 'win32' && env.APPDATA?.trim()) return join(env.APPDATA.trim(), 'plexer', 'config.json');
    return join(env.HOME || homedir(), '.config', 'plexer', 'config.json');
};
const repoMiddlewareConfigPath = (repoRoot, overrideDir) => (repoRoot ? join(cacheDir(repoRoot, overrideDir), 'middleware.json') : null);

export function loadMiddlewareConfig(repoRoot = null, opts = {}) {
    const env = opts.env ?? process.env;
    const debug = Boolean(env.PLEXER_DEBUG);
    const cfg = {
        ...DEFAULT_MIDDLEWARE_CONFIG,
        extraPostShellWatch: [...DEFAULT_MIDDLEWARE_CONFIG.extraPostShellWatch],
        extraTestRunners: [...DEFAULT_MIDDLEWARE_CONFIG.extraTestRunners],
    };
    const apply = (filePath) => {
        const res = readJsonResult(filePath);
        if (res.corrupt && debug) console.warn(`[plexer] ignoring corrupt config ${filePath}: ${res.error?.message ?? res.error}`);
        const layer = res.data;
        for (const key of Object.keys(MIDDLEWARE_CONFIG_SCHEMA)) {
            if (layer[key] === undefined) continue;
            try { cfg[key] = coerceConfigValue(key, layer[key]); }
            catch (err) { if (debug) console.warn(`[plexer] ignoring invalid config ${key} in ${filePath}: ${err.message}`); }
        }
    };
    apply(opts.globalPath ?? globalConfigPath(env));
    if (repoRoot) apply(repoMiddlewareConfigPath(repoRoot, opts.overrideDir));

    for (const [key, spec] of Object.entries(MIDDLEWARE_CONFIG_SCHEMA)) {
        if (spec.type === 'boolean') {
            const dis = spec.envDisable ? parseBoolEnv(env[spec.envDisable]) : null;
            const ena = spec.envEnable ? parseBoolEnv(env[spec.envEnable]) : null;
            if (dis === true) cfg[key] = false;
            else if (ena !== null) cfg[key] = ena;
        } else if (spec.envValue && env[spec.envValue] !== undefined && env[spec.envValue] !== '') {
            try { cfg[key] = coerceConfigValue(key, env[spec.envValue]); }
            catch (err) { if (debug) console.warn(`[plexer] ignoring invalid env ${spec.envValue}: ${err.message}`); }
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
    const res = readJsonResult(path);
    if (res.corrupt) {
        throw new Error(`Refusing to overwrite corrupt middleware config ${path}: ${res.error?.message ?? res.error}`);
    }
    const current = res.data;
    current[key] = value;
    writeJsonAtomic(path, current);
    return { path, key, value };
}

export function resetMiddlewareConfig(opts = {}) {
    const path = targetConfigPath(opts);
    if (path && existsSync(path)) { rmSync(path, { force: true }); return { path, removed: true }; }
    return { path, removed: false };
}
