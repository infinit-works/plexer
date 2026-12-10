import { copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { CACHE_DIR, GRAPH_DIR, contextDirFor, envTruthy, wiringPath } from "../context/node-file.js";
import { DatabaseSync, SQLITE_FILE, closeSqliteStores, sqliteHasGraph } from "../storage/sqlite-store.js";
import { copyFileReflinkSafe, tryRmSync, tryStatSync } from "../util/fs.js";
import { FINGERPRINT_PREFIX } from "./fingerprint.js";

const GITDIR_KEY = "gitdir:";
const NOT_SEEDED = { seeded: false };
const hasGraph = (ctxDir) => sqliteHasGraph(ctxDir) || existsSync(wiringPath(ctxDir));

export function resolveGitDirs(root) {
    const dot = join(root, ".git");
    if (lstatSync(dot).isSymbolicLink()) return null;
    if (statSync(dot).isDirectory()) return { gitdir: dot, commonDir: dot, isFile: false };
    const line = readFileSync(dot, "utf8").split(/\r?\n/).find((l) => l.startsWith(GITDIR_KEY));
    const target = line?.slice(GITDIR_KEY.length).trim();
    if (!target) return null;
    const gitdir = isAbsolute(target) ? resolve(target) : resolve(root, target);
    let commonDir = gitdir;
    const cdFile = join(gitdir, "commondir");
    if (existsSync(cdFile)) {
        const rel = readFileSync(cdFile, "utf8").trim();
        if (rel) commonDir = isAbsolute(rel) ? resolve(rel) : resolve(gitdir, rel);
    }
    return { gitdir, commonDir, isFile: true };
}

function mainWorktreeRoot(root) {
    try {
        const dirs = resolveGitDirs(root);
        if (!dirs?.isFile || basename(dirname(dirs.gitdir)) !== "worktrees") return null;
        if (basename(dirs.commonDir) !== ".git" || !statSync(dirs.commonDir).isDirectory()) return null;
        if (realpathSync(join(dirs.commonDir, "worktrees", basename(dirs.gitdir))) !== realpathSync(dirs.gitdir)) return null;
        const main = dirname(dirs.commonDir);
        return resolve(main) === resolve(root) ? null : main;
    } catch (err) {
        if (err?.code) return null;
        return null;
    }
}

function resolveCandidateCheckout(rawPath, baseDir, cloneRoot) {
    const trimmed = typeof rawPath === "string" ? rawPath.trim() : "";
    if (!trimmed || /^(?:https?|ssh|git):\/\//i.test(trimmed) || /^[^/\\]+@[^:]+:/i.test(trimmed)) return null;
    let candidate = trimmed;
    if (/^file:\/\//i.test(candidate)) {
        try { candidate = fileURLToPath(candidate); } catch (err) { if (err instanceof TypeError || err?.code) return null; throw err; }
    }
    const resolved = isAbsolute(candidate) ? resolve(candidate) : resolve(baseDir, candidate);
    if (!existsSync(resolved)) return null;
    const absCheckout = resolve(basename(resolved) === ".git" ? dirname(resolved) : resolved);
    if (absCheckout === resolve(cloneRoot)) return null;
    try { if (realpathSync(absCheckout) === realpathSync(cloneRoot)) return null; } catch { return null; }
    return existsSync(join(absCheckout, ".git")) && hasGraph(contextDirFor(absCheckout)) ? absCheckout : null;
}

function stripGitConfigComment(rawLine) {
    let inQuotes = false, out = "";
    for (let i = 0; i < rawLine.length; i++) {
        const ch = rawLine[i];
        if (ch === "\\" && inQuotes && i + 1 < rawLine.length) { out += ch + rawLine[++i]; continue; }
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
        if (line.startsWith("[")) { inOrigin = /^\[remote\s+"origin"\]$/i.test(line); continue; }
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
        const dirs = resolveGitDirs(root);
        if (!dirs) return null;
        const altPaths = [...new Set([join(dirs.gitdir, "objects", "info", "alternates"), join(dirs.commonDir, "objects", "info", "alternates")])];
        for (const altPath of altPaths) {
            if (!existsSync(altPath)) continue;
            const objectsBase = dirname(dirname(altPath));
            for (const raw of readFileSync(altPath, "utf8").split(/\r?\n/)) {
                const line = raw.trim();
                if (!line || line.startsWith("#")) continue;
                const hit = checkoutFromObjectsDir(isAbsolute(line) ? resolve(line) : resolve(objectsBase, line), root);
                if (hit) return hit;
            }
        }
        for (const cfgPath of [join(dirs.commonDir, "config"), join(dirs.gitdir, "config")]) {
            if (!existsSync(cfgPath)) continue;
            const url = parseOriginUrlFromGitConfig(readFileSync(cfgPath, "utf8"));
            const hit = url && resolveCandidateCheckout(url, dirname(join(root, ".git")), root);
            if (hit) return hit;
        }
        return null;
    } catch (err) {
        if (err?.code) return null;
        return null;
    }
}

const seedSourceRoot = (root) => mainWorktreeRoot(root) ?? localCloneOriginRoot(root);

function seedable(rel) {
    if (rel === "" || rel === GRAPH_DIR || rel === CACHE_DIR) return true;
    if (!rel.startsWith(`${CACHE_DIR}/`)) return false;
    const name = rel.slice(CACHE_DIR.length + 1);
    return name === "config.json" || name === "git-history.json" || name === SQLITE_FILE ||
        name === `${FINGERPRINT_PREFIX}.json` || name.startsWith(`${FINGERPRINT_PREFIX}.`);
}

function tryCloseDb(db) {
    if (!db) return;
    try { db.close(); } catch (err) { if (!(err && typeof err === "object" && "code" in err)) throw err; }
}

const rmSqliteTmp = (tmp) => {
    for (const sfx of ["", "-wal", "-shm"]) rmSync(`${tmp}${sfx}`, { force: true });
};

function checkpointCopiedWal(srcSqlite, walPath, tmp) {
    let tmpDb = null;
    try {
        copyFileReflinkSafe(srcSqlite, tmp);
        copyFileReflinkSafe(walPath, `${tmp}-wal`);
        tmpDb = new DatabaseSync(tmp);
        tmpDb.exec("PRAGMA journal_mode = WAL; PRAGMA wal_checkpoint(TRUNCATE);");
        return Boolean(tmpDb.prepare("SELECT value FROM meta WHERE key = 'graph_version'").get());
    } catch {
        rmSqliteTmp(tmp);
        return false;
    } finally {
        tryCloseDb(tmpDb);
        rmSync(`${tmp}-wal`, { force: true });
        rmSync(`${tmp}-shm`, { force: true });
    }
}

function copySqliteFileSafe(srcSqlite, destSqlite) {
    const tmp = `${destSqlite}.seed.${process.pid}`;
    const walPath = `${srcSqlite}-wal`;
    const hasWal = (tryStatSync(walPath)?.size ?? 0) > 0;
    try {
        rmSqliteTmp(tmp);
        let verified = false;
        if (hasWal) {
            verified = checkpointCopiedWal(srcSqlite, walPath, tmp);
            if (!verified) {
                let srcDb = null;
                try {
                    srcDb = new DatabaseSync(srcSqlite, { readOnly: true });
                    srcDb.exec(`VACUUM INTO '${tmp.replace(/'/g, "''")}'`);
                } finally { tryCloseDb(srcDb); }
            }
        } else {
            copyFileReflinkSafe(srcSqlite, tmp);
        }
        if (!verified) {
            let checkDb = null;
            try {
                checkDb = new DatabaseSync(tmp, { readOnly: true });
                if (!checkDb.prepare("SELECT value FROM meta WHERE key = 'graph_version'").get()) {
                    const qc = checkDb.prepare("PRAGMA quick_check").get();
                    const status = qc ? Object.values(qc)[0] : null;
                    if (status !== "ok") throw new Error(`sqlite quick_check failed: ${String(status)}`);
                }
            } finally { tryCloseDb(checkDb); }
        }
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
                const srcFile = join(from, e.name), destFile = join(outDir, childRel);
                if (childRel === `${CACHE_DIR}/${SQLITE_FILE}`) copySqliteFileSafe(srcFile, destFile);
                else copyFileSync(srcFile, destFile);
            }
        }
    };
    walk("");
}

export function canSeedGraph(root, opts = {}) {
    if (opts.contextDir || envTruthy("PLEXER_NO_SEED")) return false;
    try {
        const dir = resolve(root);
        if (hasGraph(contextDirFor(dir))) return false;
        const main = seedSourceRoot(dir);
        return Boolean(main && hasGraph(contextDirFor(main)));
    } catch (err) {
        if (err?.code) return false;
        return false;
    }
}

export function seedGraph(root, opts = {}) {
    if (!canSeedGraph(root, opts)) return NOT_SEEDED;
    try {
        const dir = resolve(root), outDir = contextDirFor(dir), main = seedSourceRoot(dir);
        if (!main) return NOT_SEEDED;
        const srcDir = contextDirFor(main), srcGraph = wiringPath(srcDir);
        if (!hasGraph(srcDir)) return NOT_SEEDED;
        copyTree(srcDir, outDir);
        if (existsSync(srcGraph)) {
            const destGraph = wiringPath(outDir), tmp = `${destGraph}.seed.${process.pid}`;
            mkdirSync(dirname(destGraph), { recursive: true });
            try { copyFileSync(srcGraph, tmp); renameSync(tmp, destGraph); }
            catch (err) { tryRmSync(tmp, { force: true }); throw err; }
        }
        return { seeded: true, from: main };
    } catch { return NOT_SEEDED; }
}
