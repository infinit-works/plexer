/**
 * Readers for the tsconfig and package.json settings that decide where a JS import leads (`src/graph/resolve/configs.js`).
 */
import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, join, posix, resolve } from "node:path";
import { parseJsonc } from "../../util/jsonc.js";
import { tryRealpath, tryStatSync } from "../../util/fs.js";
import { isLexicallyWithin, relPosix } from "../../util/paths.js";
import { compareUtf16 } from "../../storage/wiring-io.js";

const TS_CONFIG_PRIORITY = new Map([
    ["tsconfig.json", 0], ["tsconfig.app.json", 1], ["jsconfig.json", 2],
    [".jsconfig", 3], ["tsconfig.base.json", 4],
]);

export const isTsOrJsConfigName = (b) => b === ".jsconfig" || /^(?:ts|js)config(?:\.[^/]+)?\.json$/i.test(b);
const expandConfigDir = (raw) => (typeof raw === "string" && raw.includes("${configDir}") ? raw.replace(/\$\{configDir\}/g, ".") : raw);

function rebaseTsConfigPathsMap(pathsMap, absFromBase, absToBase) {
    if (!pathsMap || typeof pathsMap !== "object") return null;
    const rebased = {};
    for (const [pattern, targets] of Object.entries(pathsMap)) {
        if (!Array.isArray(targets)) continue;
        rebased[pattern] = targets.map((raw) => {
            if (typeof raw !== "string" || !raw) return raw;
            const t = expandConfigDir(raw);
            if (!t || t.startsWith("/") || t.includes("${") || absFromBase === absToBase) return t;
            let rel = relPosix(absToBase, resolve(absFromBase, t)) || ".";
            if (t.endsWith("/") && rel !== "." && !rel.endsWith("/")) rel += "/";
            return rel;
        });
    }
    return rebased;
}

export function resolveExtendedTsConfigTarget(configFile, extRaw, absRoot = null) {
    if (typeof extRaw !== "string") return null;
    const norm = extRaw.replace(/\$\{configDir\}/g, ".");
    if (!norm.startsWith(".") && !norm.startsWith("/")) return null;
    const cand = resolve(dirname(configFile), norm);
    let target = null;
    if (tryStatSync(cand)?.isFile()) target = cand;
    else if (existsSync(`${cand}.json`)) target = `${cand}.json`;
    else {
        const nested = join(cand, "tsconfig.json");
        if (existsSync(nested)) target = nested;
    }
    if (!target) return null;
    if (absRoot) {
        const rootAbs = resolve(absRoot);
        const targetAbs = resolve(target);
        if (!isLexicallyWithin(rootAbs, targetAbs)) return null;
        const nmAbs = join(rootAbs, "node_modules");
        if (!isLexicallyWithin(nmAbs, targetAbs)) {
            const realRoot = tryRealpath(rootAbs) ?? rootAbs;
            const realTarget = tryRealpath(targetAbs);
            if (realTarget && !isLexicallyWithin(realRoot, realTarget)) return null;
        }
    }
    return target;
}

function mergeTsConfigExtends(abs, exts, parsedCache, resolvedCache, absRoot, visited) {
    let baseAbs = null, paths = null, pathsBaseAbs = null;
    for (const extRaw of exts) {
        const extPath = resolveExtendedTsConfigTarget(abs, extRaw, absRoot);
        const parent = extPath && resolveTsConfigChain(extPath, parsedCache, resolvedCache, absRoot, visited);
        if (!parent) continue;
        if (parent.absBaseUrl) baseAbs = parent.absBaseUrl;
        if (!parent.paths || typeof parent.paths !== "object") continue;
        const targetBase = parent.absBaseUrl ?? dirname(resolve(extPath));
        if (!paths) { paths = { ...parent.paths }; pathsBaseAbs = targetBase; }
        else paths = { ...paths, ...rebaseTsConfigPathsMap(parent.paths, targetBase, pathsBaseAbs ?? targetBase) };
    }
    return { baseAbs, paths, pathsBaseAbs };
}

function resolveTsConfigChain(filePath, parsedCache, resolvedCache, absRoot = null, visited = new Set()) {
    const abs = resolve(filePath);
    if (resolvedCache.has(abs)) return resolvedCache.get(abs);
    if (visited.has(abs)) return null;
    visited.add(abs);
    let parsed = parsedCache.get(abs);
    if (parsed === undefined) {
        try { parsed = parseJsonc(readFileSync(abs, "utf8")); } catch { parsed = null; }
        parsedCache.set(abs, parsed);
    }
    if (!parsed || typeof parsed !== "object") { visited.delete(abs); return null; }

    const exts = typeof parsed.extends === "string"
        ? [parsed.extends]
        : (Array.isArray(parsed.extends) ? parsed.extends.filter((x) => typeof x === "string") : []);
    const inh = mergeTsConfigExtends(abs, exts, parsedCache, resolvedCache, absRoot, visited);
    visited.delete(abs);

    const cfgDir = dirname(abs);
    const ownBase = typeof parsed.compilerOptions?.baseUrl === "string" ? expandConfigDir(parsed.compilerOptions.baseUrl) : null;
    const absBaseUrl = ownBase !== null ? resolve(cfgDir, ownBase) : inh.baseAbs;
    const anchor = absBaseUrl ?? cfgDir;
    let mergedPaths = inh.paths ? rebaseTsConfigPathsMap(inh.paths, inh.pathsBaseAbs ?? cfgDir, anchor) : null;
    if (parsed.compilerOptions?.paths && typeof parsed.compilerOptions.paths === "object") {
        const own = rebaseTsConfigPathsMap(parsed.compilerOptions.paths, cfgDir, anchor);
        mergedPaths = mergedPaths ? { ...mergedPaths, ...own } : own;
    }
    const result = { absBaseUrl, baseUrl: absBaseUrl ? (relPosix(cfgDir, absBaseUrl) || ".") : null, paths: mergedPaths };
    resolvedCache.set(abs, result);
    return result;
}

export function readTsConfigs(root, repoFiles) {
    const absRoot = resolve(root);
    const configs = [], seen = new Set(), parsedCache = new Map(), resolvedCache = new Map();
    const dotJsCfg = join(root, ".jsconfig");
    const candidates = existsSync(dotJsCfg) ? [...repoFiles, dotJsCfg] : repoFiles;
    for (const f of candidates) {
        const b = basename(f);
        if (!isTsOrJsConfigName(b)) continue;
        const abs = resolve(f);
        if (seen.has(abs)) continue;
        seen.add(abs);
        const cfg = resolveTsConfigChain(abs, parsedCache, resolvedCache, absRoot);
        if (!cfg) continue;
        configs.push({
            dir: relPosix(root, dirname(abs)), baseUrl: cfg.baseUrl, paths: cfg.paths,
            _priority: TS_CONFIG_PRIORITY.get(b) ?? 5, _name: b,
        });
    }
    configs.sort((a, b) => b.dir.length - a.dir.length || compareUtf16(a.dir, b.dir) || a._priority - b._priority || compareUtf16(a._name, b._name));
    return configs.map(({ dir, baseUrl, paths }) => ({ dir, baseUrl, paths }));
}

export function readPackageConfigs(root, repoFiles) {
    const pkgs = [];
    for (const f of repoFiles) {
        if (basename(f) !== "package.json") continue;
        try {
            const p = JSON.parse(readFileSync(f, "utf8"));
            if (!p || typeof p !== "object") continue;
            const str = (v) => (typeof v === "string" ? v : null);
            pkgs.push({
                dir: relPosix(root, dirname(f)), name: str(p.name), main: str(p.main),
                module: str(p.module), types: str(p.types) ?? str(p.typings),
                exports: p.exports ?? null, imports: p.imports ?? null,
            });
        } catch { /* skip unreadable package.json */ }
    }
    return pkgs.sort((a, b) => b.dir.length - a.dir.length || compareUtf16(a.dir, b.dir));
}

/** The settings in the folders above the given files, without a walk of the repo. `cache` keeps them for files that share them. */
export function readConfigsAbove(root, files, cache = new Map()) {
    const dirs = new Set();
    for (const file of files) for (let dir = file; dir !== "." && dir !== "/";) dirs.add(dir = posix.dirname(dir));
    const paths = [...dirs].flatMap((dir) => ["package.json", ...TS_CONFIG_PRIORITY.keys()].map((name) => join(root, dir, name))).filter((path) => existsSync(path));
    const key = paths.join("\0");
    if (!cache.has(key)) cache.set(key, { tsConfigs: readTsConfigs(root, paths), packageConfigs: readPackageConfigs(root, paths) });
    return cache.get(key);
}
