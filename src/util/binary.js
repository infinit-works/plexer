/**
 * Shared executable discovery and root-containment helpers (`src/util/binary.js`).
 */
import { accessSync, constants as fsConstants } from "node:fs";
import { delimiter, extname, isAbsolute, join, resolve } from "node:path";
import { isWithinRoot, lruMapSet, tryStatSync } from "./fs.js";

const BINARY_CACHE_MAX = 128;
const binaryCache = new Map();

export function isContainedWithinRoot(candidatePath, rootDir) {
    return isWithinRoot(candidatePath, rootDir, { allowEqual: true });
}

function isExecutableFile(candidate) {
    if (!candidate || typeof candidate !== "string") return false;
    try {
        const st = tryStatSync(candidate);
        if (!st?.isFile()) return false;
        if (process.platform === "win32") return true;
        accessSync(candidate, fsConstants.X_OK);
        return true;
    } catch {
        return false;
    }
}

function winPathExts(env = process.env) {
    const raw = env?.PATHEXT || ".COM;.EXE;.BAT;.CMD";
    return raw
        .split(";")
        .map((s) => s.trim())
        .filter(Boolean);
}

function checkCandidateWithExts(basePath, env = process.env) {
    if (isExecutableFile(basePath)) return basePath;
    if (process.platform === "win32" && !extname(basePath)) {
        for (const ext of winPathExts(env)) {
            const withExt = `${basePath}${ext.toLowerCase()}`;
            if (isExecutableFile(withExt)) return withExt;
            const withUpper = `${basePath}${ext}`;
            if (withUpper !== withExt && isExecutableFile(withUpper)) return withUpper;
        }
    }
    return null;
}

export function clearBinaryCache() {
    binaryCache.clear();
}

/**
 * Resolve an executable across safe repo-local `.venv`/`node_modules/.bin` and `PATH`.
 * Repo-local candidates are verified via realpath containment within `absRoot`.
 */
export function resolveBinary(
    bin,
    { absRoot = null, checkNodeModulesBin = false, checkVenvBin = false, env = process.env, cache = binaryCache } = {},
) {
    if (!bin || typeof bin !== "string") return null;

    if (bin.includes("/") || bin.includes("\\")) {
        const direct = isAbsolute(bin) ? bin : absRoot ? resolve(absRoot, bin) : resolve(bin);
        return checkCandidateWithExts(direct, env);
    }

    if (absRoot) {
        const localDirs = [];
        if (checkNodeModulesBin) localDirs.push(join(absRoot, "node_modules", ".bin"));
        if (checkVenvBin) {
            const binSub = process.platform === "win32" ? "Scripts" : "bin";
            localDirs.push(join(absRoot, ".venv", binSub), join(absRoot, "venv", binSub));
        }
        for (const localDir of localDirs) {
            const foundLocal = checkCandidateWithExts(join(localDir, bin), env);
            if (foundLocal && isContainedWithinRoot(foundLocal, absRoot)) return foundLocal;
        }
    }

    const pathEnv = env?.PATH || "";
    const pathext = process.platform === "win32" ? env?.PATHEXT || "" : "";
    const cacheKey = `${pathEnv}\0${pathext}\0${bin}`;
    if (cache && cache.has(cacheKey)) return cache.get(cacheKey);

    let resolved = null;
    for (const dir of pathEnv.split(delimiter)) {
        if (!dir) continue;
        const hit = checkCandidateWithExts(join(dir, bin), env);
        if (hit) {
            resolved = hit;
            break;
        }
    }

    if (cache) lruMapSet(cache, cacheKey, resolved, BINARY_CACHE_MAX);
    return resolved;
}
