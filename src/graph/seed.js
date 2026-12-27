import {
    copyFileSync,
    existsSync,
    mkdirSync,
    readFileSync,
    readdirSync,
    realpathSync,
    renameSync,
    rmSync,
    statSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { CACHE_DIR, GRAPH_DIR, envTruthy, wiringPath } from "../context/node-file.js";
import { contextDirFor } from "../util/paths.js";
import { DatabaseSync, SQLITE_FILE, closeSqliteStores, sqliteHasGraph } from "../storage/sqlite-store.js";
import { copyFileReflinkSafe, tryLstatSync, tryRmSync, tryStatSync } from "../util/fs.js";
import { git, readCheckoutHeadSha, resolveGitDirs } from "../util/git.js";
import { FINGERPRINT_PREFIX } from "./fingerprint.js";

const NOT_SEEDED = { seeded: false };
const HEX_SHA_RE = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i;
let seedTmpSeq = 0;
const hasGraph = (ctxDir) => sqliteHasGraph(ctxDir) || existsSync(wiringPath(ctxDir));
const isFsOrSqliteError = (err) => Boolean(err && typeof err === "object" && ("code" in err || "errcode" in err));

function mainWorktreeRoot(root) {
    try {
        const dirs = resolveGitDirs(root);
        if (!dirs?.isFile || basename(dirname(dirs.gitdir)) !== "worktrees") return null;
        if (basename(dirs.commonDir) !== ".git" || !statSync(dirs.commonDir).isDirectory()) return null;
        if (realpathSync(join(dirs.commonDir, "worktrees", basename(dirs.gitdir))) !== realpathSync(dirs.gitdir))
            return null;
        const main = dirname(dirs.commonDir);
        return resolve(main) === resolve(root) ? null : main;
    } catch (err) {
        if (!isFsOrSqliteError(err)) throw err;
        return null;
    }
}

function hasSharedGitAncestry(cloneRoot, candidateRoot) {
    const cloneHead = readCheckoutHeadSha(cloneRoot);
    const candHead = readCheckoutHeadSha(candidateRoot);
    if (!cloneHead || !candHead || !HEX_SHA_RE.test(cloneHead) || !HEX_SHA_RE.test(candHead)) return false;
    if (cloneHead === candHead) return true;
    const baseFromClone = git(cloneRoot, ["merge-base", cloneHead, candHead], 3000)?.trim() ?? "";
    if (HEX_SHA_RE.test(baseFromClone)) return true;
    const baseFromCand = git(candidateRoot, ["merge-base", cloneHead, candHead], 3000)?.trim() ?? "";
    return HEX_SHA_RE.test(baseFromCand);
}

function resolveCandidateCheckout(rawPath, baseDir, cloneRoot) {
    const trimmed = typeof rawPath === "string" ? rawPath.trim() : "";
    if (!trimmed || /^(?:https?|ssh|git):\/\//i.test(trimmed) || /^[^/\\]+@[^:]+:/i.test(trimmed)) return null;
    let candidate = trimmed;
    if (/^file:\/\//i.test(candidate)) {
        try {
            candidate = fileURLToPath(candidate);
        } catch (err) {
            if (err instanceof TypeError || err?.code) return null;
            throw err;
        }
    }
    const resolved = isAbsolute(candidate) ? resolve(candidate) : resolve(baseDir, candidate);
    if (!existsSync(resolved)) return null;
    const absCheckout = resolve(basename(resolved) === ".git" ? dirname(resolved) : resolved);
    if (absCheckout === resolve(cloneRoot)) return null;
    try {
        if (realpathSync(absCheckout) === realpathSync(cloneRoot)) return null;
    } catch {
        return null;
    }
    if (!resolveGitDirs(absCheckout) || !hasGraph(contextDirFor(absCheckout))) return null;
    return hasSharedGitAncestry(cloneRoot, absCheckout) ? absCheckout : null;
}

function stripGitConfigComment(rawLine) {
    let inQuotes = false,
        out = "";
    for (let i = 0; i < rawLine.length; i++) {
        const ch = rawLine[i];
        if (ch === "\\" && inQuotes && i + 1 < rawLine.length) {
            out += ch + rawLine[++i];
            continue;
        }
        if (ch === '"') inQuotes = !inQuotes;
        else if (!inQuotes && (ch === "#" || ch === ";")) break;
        out += ch;
    }
    return out.trim();
}

function parseOriginUrlFromGitConfig(configText) {
    let inOrigin = false;
    for (const rawLine of configText.split(/\r?\n/)) {
        const line = stripGitConfigComment(rawLine);
        if (!line) continue;
        if (line.startsWith("[")) {
            inOrigin = /^\[remote\s+"origin"\]$/i.test(line);
            continue;
        }
        if (!inOrigin) continue;
        const eq = line.indexOf("=");
        if (eq !== -1 && line.slice(0, eq).trim().toLowerCase() === "url") {
            const v = line.slice(eq + 1).trim();
            return v.length >= 2 && v.startsWith('"') && v.endsWith('"') ? v.slice(1, -1).replace(/\\(.)/g, "$1") : v;
        }
    }
    return null;
}

function checkoutFromObjectsDir(objDir, cloneRoot) {
    if (basename(objDir) !== "objects") return null;
    const gitParent = dirname(objDir);
    if (basename(gitParent) === ".git") return resolveCandidateCheckout(dirname(gitParent), cloneRoot, cloneRoot);
    const cdFile = join(gitParent, "commondir");
    if (existsSync(cdFile)) {
        const rel = readFileSync(cdFile, "utf8").trim();
        const common = rel ? (isAbsolute(rel) ? resolve(rel) : resolve(gitParent, rel)) : gitParent;
        if (basename(common) === ".git") return resolveCandidateCheckout(dirname(common), cloneRoot, cloneRoot);
    }
    return null;
}

export function localCloneOriginRoot(root) {
    try {
        const absRoot = resolve(root);
        const dirs = resolveGitDirs(absRoot);
        if (!dirs) return null;
        const altPaths = [
            ...new Set([
                join(dirs.gitdir, "objects", "info", "alternates"),
                join(dirs.commonDir, "objects", "info", "alternates"),
            ]),
        ];
        for (const altPath of altPaths) {
            if (!existsSync(altPath)) continue;
            const objectsBase = dirname(dirname(altPath));
            for (const raw of readFileSync(altPath, "utf8").split(/\r?\n/)) {
                const line = raw.trim();
                if (!line || line.startsWith("#")) continue;
                const hit = checkoutFromObjectsDir(
                    isAbsolute(line) ? resolve(line) : resolve(objectsBase, line),
                    absRoot,
                );
                if (hit) return hit;
            }
        }
        for (const cfgPath of [join(dirs.commonDir, "config"), join(dirs.gitdir, "config")]) {
            if (!existsSync(cfgPath)) continue;
            const url = parseOriginUrlFromGitConfig(readFileSync(cfgPath, "utf8"));
            const hit = url && resolveCandidateCheckout(url, absRoot, absRoot);
            if (hit) return hit;
        }
        return null;
    } catch (err) {
        if (!isFsOrSqliteError(err)) throw err;
        return null;
    }
}

const seedSourceRoot = (root) => mainWorktreeRoot(root) ?? localCloneOriginRoot(root);

function seedable(rel) {
    if (rel === "" || rel === GRAPH_DIR || rel === CACHE_DIR) return true;
    if (!rel.startsWith(`${CACHE_DIR}/`)) return false;
    const name = rel.slice(CACHE_DIR.length + 1);
    return (
        name === "config.json" ||
        name === "git-history.json" ||
        name === SQLITE_FILE ||
        name === `${FINGERPRINT_PREFIX}.json` ||
        name.startsWith(`${FINGERPRINT_PREFIX}.`)
    );
}

function tryCloseDb(db) {
    if (!db) return;
    try {
        db.close();
    } catch (err) {
        if (!(err && typeof err === "object" && "code" in err)) throw err;
    }
}

const rmSqliteTmp = (tmp) => {
    for (const sfx of ["", "-wal", "-shm"]) rmSync(`${tmp}${sfx}`, { force: true });
};

function verifySeededSqlite(dbPath) {
    let checkDb = null;
    try {
        checkDb = new DatabaseSync(dbPath, { readOnly: true });
        const qc = checkDb.prepare("PRAGMA quick_check(1)").get();
        const status = qc ? Object.values(qc)[0] : null;
        if (String(status ?? "").toLowerCase() !== "ok")
            throw new Error(`sqlite quick_check failed: ${String(status)}`);
        if (!checkDb.prepare("SELECT value FROM meta WHERE key = 'graph_version'").get()) {
            throw new Error("seeded sqlite missing meta.graph_version");
        }
    } finally {
        tryCloseDb(checkDb);
    }
}

function vacuumSqliteIntoTmp(srcSqlite, tmp) {
    rmSqliteTmp(tmp);
    let srcDb = null;
    try {
        srcDb = new DatabaseSync(srcSqlite, { readOnly: true });
        srcDb.exec(`VACUUM INTO '${tmp.replace(/'/g, "''")}'`);
    } finally {
        tryCloseDb(srcDb);
    }
}

function copySqliteFileSafe(srcSqlite, destSqlite) {
    const tmp = `${destSqlite}.seed.${process.pid}.${++seedTmpSeq}.tmp`;
    const walPath = `${srcSqlite}-wal`;
    const hasWal = (tryStatSync(walPath)?.size ?? 0) > 0;
    try {
        rmSqliteTmp(tmp);
        if (hasWal) {
            vacuumSqliteIntoTmp(srcSqlite, tmp);
        } else {
            copyFileReflinkSafe(srcSqlite, tmp);
        }
        try {
            verifySeededSqlite(tmp);
        } catch (err) {
            if (hasWal) throw err;
            rmSqliteTmp(tmp);
            vacuumSqliteIntoTmp(srcSqlite, tmp);
            verifySeededSqlite(tmp);
        }
        rmSync(`${destSqlite}-wal`, { force: true });
        rmSync(`${destSqlite}-shm`, { force: true });
        renameSync(tmp, destSqlite);
    } catch (err) {
        rmSqliteTmp(tmp);
        throw err;
    }
}

function copyTree(srcDir, outDir) {
    closeSqliteStores(outDir);
    const walk = (rel) => {
        const from = rel ? join(srcDir, rel) : srcDir;
        mkdirSync(rel ? join(outDir, rel) : outDir, { recursive: true });
        for (const e of readdirSync(from, { withFileTypes: true })) {
            const childRel = rel ? `${rel}/${e.name}` : e.name;
            if (!seedable(childRel)) continue;
            if (e.isDirectory()) walk(childRel);
            else if (e.isFile()) {
                const srcFile = join(from, e.name),
                    destFile = join(outDir, childRel);
                if (childRel === `${CACHE_DIR}/${SQLITE_FILE}`) copySqliteFileSafe(srcFile, destFile);
                else copyFileSync(srcFile, destFile);
            }
        }
    };
    walk("");
}

function findEligibleSeedSource(root, opts = {}) {
    if (opts.contextDir || envTruthy("PLEXER_NO_SEED")) return null;
    try {
        const dir = resolve(root);
        if (hasGraph(contextDirFor(dir))) return null;
        const main = seedSourceRoot(dir);
        return main && hasGraph(contextDirFor(main)) ? { dir, main } : null;
    } catch (err) {
        if (!isFsOrSqliteError(err)) throw err;
        return null;
    }
}

export function canSeedGraph(root, opts = {}) {
    return Boolean(findEligibleSeedSource(root, opts));
}

export function seedGraph(root, opts = {}) {
    const target = findEligibleSeedSource(root, opts);
    if (!target) return NOT_SEEDED;
    try {
        const { dir, main } = target;
        const outDir = contextDirFor(dir);
        const srcDir = contextDirFor(main),
            srcGraph = wiringPath(srcDir);
        copyTree(srcDir, outDir);
        const srcGraphSt = tryLstatSync(srcGraph);
        if (srcGraphSt && !srcGraphSt.isSymbolicLink() && srcGraphSt.isFile()) {
            const destGraph = wiringPath(outDir),
                tmp = `${destGraph}.seed.${process.pid}.${++seedTmpSeq}.tmp`;
            mkdirSync(dirname(destGraph), { recursive: true });
            try {
                copyFileSync(srcGraph, tmp);
                renameSync(tmp, destGraph);
            } catch (err) {
                tryRmSync(tmp, { force: true });
                throw err;
            }
        }
        return { seeded: true, from: main };
    } catch (err) {
        if (!isFsOrSqliteError(err)) throw err;
        if (process.env.PLEXER_DEBUG) console.warn(`[plexer] seedGraph failed: ${err.message ?? err}`);
        return NOT_SEEDED;
    }
}
