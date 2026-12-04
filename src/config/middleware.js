/**
 * Layered middleware configuration and kill-switches (`src/config/middleware.js`).
 *
 * Precedence (lowest to highest):
 *   1. Built-in defaults
 *   2. Global user config (`~/.config/plexer/config.json`)
 *   3. Repo cache config (`<repo>/plexer/.cache/middleware.json`, zero root dotfiles)
 *   4. Environment variables (`PLEXER_NO_EXEC_COMPRESS`, `PLEXER_TERSE`, etc.)
 */
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { cacheDir, writeJsonAtomic } from '../util/state.js';

export const DEFAULT_MIDDLEWARE_CONFIG = Object.freeze({
    execCompress: true,
    execMaxBytes: 6000,
    execCache: true,
    execCacheTtlMs: 60_000,
    syntaxGuard: true,
    compactGuard: true,
    compactWarnTokens: 140_000,
    compactUrgentTokens: 180_000,
    dossier: true,
    turn2Starvation: true,
    antiDoublePayTurn0: true,
    terse: true,
});

export const MIDDLEWARE_CONFIG_SCHEMA = Object.freeze({
    execCompress: { type: 'boolean', envDisable: 'PLEXER_NO_EXEC_COMPRESS', envEnable: 'PLEXER_EXEC_COMPRESS' },
    execMaxBytes: { type: 'integer', min: 1500, max: 32000, envValue: 'PLEXER_EXEC_MAX_BYTES' },
    execCache: { type: 'boolean', envDisable: 'PLEXER_NO_EXEC_CACHE', envEnable: 'PLEXER_EXEC_CACHE' },
    execCacheTtlMs: { type: 'integer', min: 5000, max: 300_000, envValue: 'PLEXER_EXEC_CACHE_TTL_MS' },
    syntaxGuard: { type: 'boolean', envDisable: 'PLEXER_NO_SYNTAX_GUARD', envEnable: 'PLEXER_SYNTAX_GUARD' },
    compactGuard: { type: 'boolean', envDisable: 'PLEXER_NO_COMPACT_GUARD', envEnable: 'PLEXER_COMPACT_GUARD' },
    compactWarnTokens: { type: 'integer', min: 40_000, max: 500_000, envValue: 'PLEXER_COMPACT_WARN_TOKENS' },
    compactUrgentTokens: { type: 'integer', min: 60_000, max: 800_000, envValue: 'PLEXER_COMPACT_URGENT_TOKENS' },
    dossier: { type: 'boolean', envDisable: 'PLEXER_NO_DOSSIER', envEnable: 'PLEXER_DOSSIER' },
    turn2Starvation: { type: 'boolean', envDisable: 'PLEXER_NO_TURN2_STARVATION', envEnable: 'PLEXER_TURN2_STARVATION' },
    antiDoublePayTurn0: { type: 'boolean', envDisable: 'PLEXER_NO_ANTI_DOUBLE_PAY', envEnable: 'PLEXER_ANTI_DOUBLE_PAY' },
    terse: { type: 'boolean', envEnable: 'PLEXER_TERSE', envDisable: 'PLEXER_NO_TERSE' },
});

function parseBoolEnv(raw) {
    if (raw === undefined || raw === null || raw === '') return null;
    const s = String(raw).trim().toLowerCase();
    if (s === '1' || s === 'true' || s === 'yes' || s === 'on') return true;
    if (s === '0' || s === 'false' || s === 'no' || s === 'off') return false;
    return null;
}

export function coerceConfigValue(key, rawValue) {
    const spec = MIDDLEWARE_CONFIG_SCHEMA[key];
    if (!spec) {
        throw new Error(`Unknown middleware config key "${key}". Valid keys: ${Object.keys(MIDDLEWARE_CONFIG_SCHEMA).join(', ')}`);
    }
    if (spec.type === 'boolean') {
        if (typeof rawValue === 'boolean') return rawValue;
        const parsed = parseBoolEnv(rawValue);
        if (parsed === null) {
            throw new Error(`Config key "${key}" expects a boolean (true/false/1/0), got "${rawValue}"`);
        }
        return parsed;
    }
    const n = Number(rawValue);
    if (!Number.isFinite(n)) {
        throw new Error(`Config key "${key}" expects an integer, got "${rawValue}"`);
    }
    return Math.max(spec.min, Math.min(spec.max, Math.floor(n)));
}

function readJsonSafe(filePath) {
    if (!filePath || !existsSync(filePath)) return {};
    try {
        const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch {
        return {};
    }
}

export function globalConfigPath(env = process.env) {
    const xdg = env.XDG_CONFIG_HOME && env.XDG_CONFIG_HOME.trim()
        ? env.XDG_CONFIG_HOME.trim()
        : join(env.HOME || homedir(), '.config');
    return join(xdg, 'plexer', 'config.json');
}

export function repoMiddlewareConfigPath(repoRoot, overrideDir) {
    if (!repoRoot) return null;
    return join(cacheDir(repoRoot, overrideDir), 'middleware.json');
}

function applyLayer(target, layer) {
    if (!layer || typeof layer !== 'object') return;
    for (const key of Object.keys(MIDDLEWARE_CONFIG_SCHEMA)) {
        if (layer[key] === undefined) continue;
        try {
            target[key] = coerceConfigValue(key, layer[key]);
        } catch {
            /* ignore corrupt config entry */
        }
    }
}

export function loadMiddlewareConfig(repoRoot = null, opts = {}) {
    const env = opts.env ?? process.env;
    const cfg = { ...DEFAULT_MIDDLEWARE_CONFIG };

    applyLayer(cfg, readJsonSafe(opts.globalPath ?? globalConfigPath(env)));
    if (repoRoot) {
        applyLayer(cfg, readJsonSafe(repoMiddlewareConfigPath(repoRoot, opts.overrideDir)));
    }

    for (const [key, spec] of Object.entries(MIDDLEWARE_CONFIG_SCHEMA)) {
        if (spec.type === 'boolean') {
            const dis = spec.envDisable ? parseBoolEnv(env[spec.envDisable]) : null;
            const ena = spec.envEnable ? parseBoolEnv(env[spec.envEnable]) : null;
            if (dis === true) cfg[key] = false;
            else if (ena !== null) cfg[key] = ena;
        } else if (spec.envValue && env[spec.envValue] !== undefined && env[spec.envValue] !== '') {
            const n = Number(env[spec.envValue]);
            if (Number.isFinite(n)) {
                cfg[key] = Math.max(spec.min, Math.min(spec.max, Math.floor(n)));
            }
        }
    }

    if (cfg.compactUrgentTokens <= cfg.compactWarnTokens) {
        cfg.compactUrgentTokens = cfg.compactWarnTokens + 20_000;
    }
    return cfg;
}

export function setMiddlewareConfigValue(key, rawValue, opts = {}) {
    const coerced = coerceConfigValue(key, rawValue);
    const targetPath = opts.global
        ? (opts.globalPath ?? globalConfigPath(opts.env ?? process.env))
        : repoMiddlewareConfigPath(opts.repoRoot || process.cwd(), opts.overrideDir);
    if (!targetPath) throw new Error('Unable to resolve middleware config target path.');
    mkdirSync(dirname(targetPath), { recursive: true });
    const current = readJsonSafe(targetPath);
    current[key] = coerced;
    writeJsonAtomic(targetPath, current);
    return { path: targetPath, key, value: coerced };
}

export function resetMiddlewareConfig(opts = {}) {
    const targetPath = opts.global
        ? (opts.globalPath ?? globalConfigPath(opts.env ?? process.env))
        : repoMiddlewareConfigPath(opts.repoRoot || process.cwd(), opts.overrideDir);
    if (targetPath && existsSync(targetPath)) {
        rmSync(targetPath, { force: true });
        return { path: targetPath, removed: true };
    }
    return { path: targetPath, removed: false };
}
