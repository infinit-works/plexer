/**
 * Git worktree detection & delta overlay indexing (`src/storage/worktree.js`).
 */
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, realpathSync, renameSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { copyFileReflinkSafe, tryRmSync, tryStatSync } from "../util/fs.js";
import { readCheckoutHeadSha, readGitFilePointer } from "../util/git.js";
import { CACHE_DIR, contextDirFor, toPosixPath } from "../util/paths.js";
import { DatabaseSync, sqliteHasGraph, sqliteStorePath } from "./sqlite-store.js";

let tmpSeq = 0;

export function detectGitWorktree(repoRoot) {
    const absRoot = resolve(repoRoot);
    const none = { isWorktree: false, worktreeRoot: absRoot, parentRoot: null, gitDir: null, commonDir: null, worktreeName: null };
    try {
        const dotGit = join(absRoot, ".git");
        if (lstatSync(dotGit).isSymbolicLink() || statSync(dotGit).isDirectory()) return none;
        const ptr = readGitFilePointer(absRoot);
        if (!ptr || !ptr.commonDir || basename(dirname(ptr.gitDir)) !== "worktrees") return none;
        const worktreeName = basename(ptr.gitDir);
        if (basename(ptr.commonDir) !== ".git" || !statSync(ptr.commonDir).isDirectory()) return none;
        const expected = join(ptr.commonDir, "worktrees", worktreeName);
        if (!existsSync(expected) || realpathSync(expected) !== realpathSync(ptr.gitDir)) return none;
        const parentRoot = dirname(ptr.commonDir);
        if (resolve(parentRoot) === absRoot) return none;
        return { isWorktree: true, worktreeRoot: absRoot, parentRoot, gitDir: ptr.gitDir, commonDir: ptr.commonDir, worktreeName };
    } catch { return none; }
}

function runGitZ(cwd, args) {
    try {
        return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 2500, maxBuffer: 8 * 1024 * 1024 });
    } catch { return null; }
}

function parsePorcelainStatusZ(raw, modified, added, deleted) {
    if (!raw) return;
    const tokens = raw.split("\0");
    for (let i = 0; i < tokens.length; i++) {
        const entry = tokens[i];
        if (!entry || entry.length < 4) continue;
        const [x, y] = [entry[0], entry[1]];
        const rel = toPosixPath(entry.slice(3));
        if (!rel) continue;
        if (x === "R" || x === "C" || y === "R" || y === "C") {
            const orig = i + 1 < tokens.length ? toPosixPath(tokens[++i]) : "";
            if ((x === "R" || y === "R") && orig) deleted.add(orig);
            added.add(rel);
        } else if (x === "?" && y === "?") added.add(rel);
        else if (x === "D" || y === "D") deleted.add(rel);
        else if (x === "A" || y === "A") added.add(rel);
        else modified.add(rel);
    }
}

function parseDiffNameStatusZ(raw, modified, added, deleted) {
    if (!raw) return;
    const tokens = raw.split("\0").filter(Boolean);
    for (let i = 0; i < tokens.length; i++) {
        const kind = tokens[i][0];
        if (kind === "R" || kind === "C") {
            const oldRel = toPosixPath(tokens[++i] ?? "");
            const newRel = toPosixPath(tokens[++i] ?? "");
            if (kind === "R" && oldRel) deleted.add(oldRel);
            if (newRel) added.add(newRel);
            continue;
        }
        const rel = toPosixPath(tokens[++i] ?? "");
        if (!rel) continue;
        if (kind === "D") deleted.add(rel);
        else if (kind === "A") added.add(rel);
        else modified.add(rel);
    }
}

function readSeededGitHeadFromDb(dbPath) {
    if (!dbPath || !existsSync(dbPath)) return null;
    let db = null;
    try {
        db = new DatabaseSync(dbPath, { readOnly: true });
        const row = db.prepare("SELECT value FROM meta WHERE key = 'git_head'").get();
        if (row?.value) return String(row.value);
        const metaRow = db.prepare("SELECT value FROM meta WHERE key = 'graph_meta_json'").get();
        if (metaRow?.value) {
            const parsed = JSON.parse(metaRow.value);
            if (parsed?.gitHead) return String(parsed.gitHead);
        }
    } catch { /* ignore */ }
    finally { try { db?.close(); } catch { /* ignore */ } }
    return null;
}

export function collectWorktreeGitDelta(worktreeRoot, parentRoot = null, opts = {}) {
    const absWorktree = resolve(worktreeRoot);
    const modifiedSet = new Set(), addedSet = new Set(), deletedSet = new Set();
    const wtHead = readCheckoutHeadSha(absWorktree);
    const parentHead = parentRoot ? readCheckoutHeadSha(parentRoot) : null;
    const seededGitHead = opts.seededGitHead !== undefined ? opts.seededGitHead : (opts.parentDbPath ? readSeededGitHeadFromDb(opts.parentDbPath) : undefined);
    if (seededGitHead !== undefined && (!seededGitHead || !parentHead || seededGitHead !== parentHead)) return null;
    const headDiffers = Boolean(wtHead && parentHead && wtHead !== parentHead);

    if (headDiffers) {
        const diffRaw = runGitZ(absWorktree, ["diff", "--name-status", "-z", parentHead, wtHead]);
        if (diffRaw === null) return null;
        parseDiffNameStatusZ(diffRaw, modifiedSet, addedSet, deletedSet);
    }
    if (parentRoot) {
        const parentStatusRaw = runGitZ(resolve(parentRoot), ["status", "--porcelain=v1", "-z", "-uall"]);
        if (parentStatusRaw === null) return null;
        parsePorcelainStatusZ(parentStatusRaw, modifiedSet, addedSet, deletedSet);
    }
    const statusRaw = runGitZ(absWorktree, ["status", "--porcelain=v1", "-z", "-uall"]);
    if (statusRaw === null) return null;
    parsePorcelainStatusZ(statusRaw, modifiedSet, addedSet, deletedSet);

    for (const rel of [...deletedSet]) {
        if (existsSync(join(absWorktree, rel))) { deletedSet.delete(rel); modifiedSet.add(rel); }
    }
    for (const rel of [...addedSet, ...modifiedSet]) {
        if (!existsSync(join(absWorktree, rel))) { addedSet.delete(rel); modifiedSet.delete(rel); deletedSet.add(rel); }
    }
    const modified = [...modifiedSet].sort(), added = [...addedSet].sort(), deleted = [...deletedSet].sort();
    return { modified, added, deleted, dirtyFiles: [...new Set([...modified, ...added])].sort(), parentHead, worktreeHead: wtHead, headDiffers };
}

export function resolveWorktreeBase(repoRoot, opts = {}) {
    const info = detectGitWorktree(repoRoot);
    if (!info.isWorktree || !info.parentRoot) return { ...info, parentCtxDir: null, parentDbPath: null, hasParentGraph: false };
    const parentCtxDir = contextDirFor(info.parentRoot, opts.parentContextDir);
    return { ...info, parentCtxDir, parentDbPath: sqliteStorePath(parentCtxDir), hasParentGraph: sqliteHasGraph(parentCtxDir) };
}

function cleanupSqliteSidecars(path, includeMain = false) {
    if (includeMain) tryRmSync(path);
    tryRmSync(`${path}-wal`);
    tryRmSync(`${path}-shm`);
}

function copyParentSqliteSnapshotReadOnly(parentDbPath, destDbPath) {
    mkdirSync(dirname(destDbPath), { recursive: true });
    const tmpDest = `${destDbPath}.wt.${process.pid}.${++tmpSeq}.tmp`;
    try {
        const walPath = `${parentDbPath}-wal`;
        if (tryStatSync(walPath)?.size) {
            let ok = false;
            try {
                copyFileReflinkSafe(parentDbPath, tmpDest);
                copyFileReflinkSafe(walPath, `${tmpDest}-wal`);
                let tmpDb = null;
                try {
                    tmpDb = new DatabaseSync(tmpDest);
                    tmpDb.exec("PRAGMA journal_mode = WAL; PRAGMA wal_checkpoint(TRUNCATE);");
                    ok = Boolean(tmpDb.prepare("SELECT value FROM meta WHERE key = 'graph_version'").get());
                } finally {
                    try { tmpDb?.close(); } catch { /* ignore */ }
                    cleanupSqliteSidecars(tmpDest);
                }
            } catch {
                ok = false;
                cleanupSqliteSidecars(tmpDest, true);
            }
            if (!ok) {
                let srcDb = null;
                try {
                    srcDb = new DatabaseSync(parentDbPath, { readOnly: true });
                    srcDb.exec(`VACUUM INTO '${tmpDest.replace(/'/g, "''")}'`);
                    ok = existsSync(tmpDest) && statSync(tmpDest).size > 0;
                } catch { tryRmSync(tmpDest); return false; }
                finally { try { srcDb?.close(); } catch { /* ignore */ } }
                if (!ok) return false;
            }
        } else {
            copyFileReflinkSafe(parentDbPath, tmpDest);
        }
        cleanupSqliteSidecars(destDbPath);
        renameSync(tmpDest, destDbPath);
        return true;
    } catch {
        cleanupSqliteSidecars(tmpDest, true);
        return false;
    }
}

function copyParentFingerprints(parentCtxDir, localCtxDir) {
    const srcCache = join(resolve(parentCtxDir), CACHE_DIR);
    if (!existsSync(srcCache)) return;
    const dstCache = join(resolve(localCtxDir), CACHE_DIR);
    mkdirSync(dstCache, { recursive: true });
    let entries;
    try { entries = readdirSync(srcCache); } catch { return; }
    for (const f of entries) {
        if (f.startsWith("fingerprint.") && (f.endsWith(".json") || f.endsWith(".delta.jsonl"))) {
            try { copyFileSync(join(srcCache, f), join(dstCache, f)); } catch { /* best-effort */ }
        }
    }
}

export function prepareWorktreeDeltaIndex(worktreeRoot, opts = {}) {
    const base = resolveWorktreeBase(worktreeRoot, opts);
    if (!base.isWorktree || !base.hasParentGraph) return { bootstrapped: false, ...base, delta: null };
    const localCtxDir = contextDirFor(base.worktreeRoot, opts.contextDir);
    const localDbPath = sqliteStorePath(localCtxDir);
    if (sqliteHasGraph(localCtxDir)) return { bootstrapped: false, alreadyInitialized: true, ...base, localCtxDir, localDbPath, delta: null };
    if (!copyParentSqliteSnapshotReadOnly(base.parentDbPath, localDbPath)) return { bootstrapped: false, ...base, localCtxDir, localDbPath, delta: null };
    copyParentFingerprints(base.parentCtxDir, localCtxDir);
    const seededGitHead = readSeededGitHeadFromDb(localDbPath);
    const delta = opts.computeDelta ? collectWorktreeGitDelta(base.worktreeRoot, base.parentRoot, { seededGitHead }) : null;
    return { bootstrapped: true, alreadyInitialized: false, ...base, localCtxDir, localDbPath, seededGitHead, delta };
}
