import { randomUUID } from "node:crypto";
import {
    chmodSync,
    constants as fsConstants,
    existsSync,
    fstatSync,
    lstatSync,
    mkdirSync,
    openSync,
    readdirSync,
    readFileSync,
    rmSync,
    unlinkSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname, resolve } from "node:path";
import {
    appendGitignoreEntry,
    lruMapSet,
    readJson,
    resolveGitExcludePath,
    tryCloseSync,
    tryLstatSync,
    tryRmSync,
    tryStatSync,
    writeFileAtomic,
} from "./fs.js";
import { contextDirFor } from "./paths.js";

export { appendGitignoreEntry, readJson, resolveGitExcludePath };

const LOCK_STALE_MS = 300000;
const SESSION_STALE_MS = 7 * 24 * 60 * 60 * 1000;
const SESSION_PRUNE_INTERVAL_MS = 60_000;
const MAX_PRUNE_DIRS = 64;
const LOCK_FILE = ".sync.lock";
const lastSessionPruneByDir = new Map();

export const emptyStats = () => ({
    nodeCount: 0,
    edgeCount: 0,
    languages: [],
    totalCount: 0,
    staleCount: 0,
    dirty: false,
    syncing: false,
    syncedAt: null,
    lastFile: null,
});
export const cacheDir = (projectDir, override) => join(contextDirFor(projectDir, override), ".cache");
export const readStats = (d) => readJson(join(cacheDir(d), "stats.json"));
export const projectDir = (input) => process.env.CLAUDE_PROJECT_DIR || input?.cwd || process.cwd();
export const buildConfigPath = (d, override) => join(cacheDir(d, override), "config.json");
export const readBuildConfig = (d, override) => readJson(buildConfigPath(d, override));
const writeBuildConfig = (d, c, override) => writeJsonAtomic(buildConfigPath(d, override), c);
export const patchBuildConfig = (d, patch, override) =>
    writeBuildConfig(d, { ...(readBuildConfig(d, override) ?? {}), ...patch }, override);
export const readIncludeDirs = (d, cfg = readBuildConfig(d)) =>
    cfg?.includeDirs?.length ? new Set(cfg.includeDirs) : undefined;
export const readFollowNestedRepos = (d, cfg = readBuildConfig(d)) => cfg?.followNestedRepos === true;
export const acquireLock = (d, token = undefined) => acquireLockIn(cacheDir(d), token);
export const updateLockPid = (d, pid = process.pid, token = undefined) =>
    writeJsonAtomic(join(cacheDir(d), LOCK_FILE), { pid, token, at: new Date().toISOString() }, true);
export const releaseLock = (d, expectedPid = process.pid, token = undefined) =>
    releaseLockIn(cacheDir(d), expectedPid, token);

export function writeJsonAtomic(p, value, compact = false) {
    mkdirSync(dirname(p), { recursive: true });
    writeFileAtomic(p, compact ? JSON.stringify(value) : JSON.stringify(value, null, 2));
}

export function patchStats(d, patch) {
    const next = { ...(readStats(d) ?? emptyStats()), ...patch };
    writeJsonAtomic(join(cacheDir(d), "stats.json"), next);
    return next;
}

export function computeStats(w) {
    const nodes = w.nodes ?? [],
        edges = w.edges ?? [];
    return {
        nodeCount: w.meta?.nodeCount ?? nodes.length,
        edgeCount: w.meta?.edgeCount ?? edges.length,
        languages: w.meta?.languages ?? [],
        totalCount: nodes.length,
    };
}

export function sessionPath(d, id) {
    return join(
        cacheDir(d),
        "session",
        `${String(id || "default")
            .replace(/[^a-zA-Z0-9._-]/g, "_")
            .replace(/\.{2,}/g, "_")}.json`,
    );
}

export const readSession = (d, id) =>
    readJson(sessionPath(d, id)) ?? { lastQuery: null, perAgentQuery: {}, emittedBlastFiles: [] };

export function writeSession(d, id, s) {
    const dir = join(cacheDir(d), "session");
    const now = Date.now();
    if (now - (lastSessionPruneByDir.get(dir) ?? 0) >= SESSION_PRUNE_INTERVAL_MS) {
        lruMapSet(lastSessionPruneByDir, dir, now, MAX_PRUNE_DIRS);
        try {
            for (const name of readdirSync(dir)) {
                if (!name.endsWith(".json")) continue;
                const full = join(dir, name);
                const st = tryStatSync(full);
                if (st && now - st.mtimeMs > SESSION_STALE_MS) tryRmSync(full, { force: true });
            }
        } catch {
            /* session dir may not exist yet */
        }
    }
    writeJsonAtomic(sessionPath(d, id), s);
}

/**
 * Read hook JSON payload from stdin (or explicit `opts.rawInput`).
 * Falls back to `PLEXER_TEST_STDIN` only for legacy test harness callers until migrated.
 */
export function readStdin(opts = {}) {
    let raw = opts?.rawInput !== undefined ? opts.rawInput : process.env.PLEXER_TEST_STDIN;
    if (raw === undefined) {
        try {
            raw = readFileSync(0, "utf8");
        } catch {
            raw = "";
        }
    }
    try {
        return JSON.parse(raw);
    } catch {
        return {};
    }
}

export function readFollowSubmodules(d, cfg = readBuildConfig(d), manifestMounts = null) {
    if (typeof cfg?.followSubmodules === "boolean") return cfg.followSubmodules;
    if (manifestMounts?.hasRojoProject) {
        try {
            if (readFileSync(join(d, "default.project.json"), "utf8").includes("submodules/")) return true;
        } catch {
            /* absent */
        }
    }
    if (existsSync(join(d, ".gitmodules")) && manifestMounts) {
        for (const rel of [...(manifestMounts.includePrefixes ?? []), ...(manifestMounts.rojoMountPrefixes ?? [])]) {
            if (existsSync(join(resolve(d, rel), ".git"))) return true;
            const top = rel.split("/")[0];
            if (top && existsSync(join(d, top, ".git"))) return true;
        }
    }
    return false;
}

function pidAlive(pid) {
    if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) return false;
    try {
        process.kill(pid, 0);
        return true;
    } catch (err) {
        return err?.code === "EPERM";
    }
}

function tryClearStaleLockFile(p) {
    let fd = null;
    let st;
    let holder = null;
    try {
        fd = openSync(p, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
        st = fstatSync(fd);
        if (!st.isFile()) return false;
        try {
            holder = JSON.parse(readFileSync(fd, "utf8"));
        } catch {
            holder = null;
        }
    } catch (err) {
        if (err?.code === "ENOENT") return true;
        if (err?.code === "ELOOP") return false;
        throw err;
    } finally {
        if (fd !== null) tryCloseSync(fd);
    }
    const stale = typeof holder?.pid === "number" ? !pidAlive(holder.pid) : Date.now() - st.mtimeMs >= LOCK_STALE_MS;
    if (!stale) return false;
    try {
        const st2 = lstatSync(p);
        if (st2.isSymbolicLink() || st2.dev !== st.dev || st2.ino !== st.ino) return true;
        unlinkSync(p);
        return true;
    } catch (err) {
        return err?.code === "ENOENT";
    }
}

export function acquireLockIn(cache, token = randomUUID()) {
    const p = join(cache, LOCK_FILE);
    mkdirSync(cache, { recursive: true });
    const payload = JSON.stringify({ token, pid: process.pid, at: new Date().toISOString() });
    for (let attempt = 0; attempt < 8; attempt++) {
        try {
            writeFileSync(p, payload, { flag: "wx", mode: 0o600 });
            return token;
        } catch (e) {
            if (e?.code !== "EEXIST") throw e;
            if (!tryClearStaleLockFile(p)) return false;
        }
    }
    return false;
}

export function releaseLockIn(cache, expectedPid = process.pid, token) {
    try {
        const p = join(cache, LOCK_FILE);
        const holder = readJson(p);
        if (holder?.pid === expectedPid && (token === undefined || holder.token === token)) rmSync(p);
    } catch {
        /* already gone */
    }
}

export function agyTempDir({ create = true } = {}) {
    const rawUser =
        typeof process.getuid === "function"
            ? String(process.getuid())
            : String(process.env.USERNAME || process.env.USER || "user").replace(/[^a-zA-Z0-9._-]/g, "_");
    const dir = join(tmpdir(), `plexer-agy-${rawUser}`);
    if (!create) return dir;
    const validateDir = () => {
        if (process.platform === "win32") return;
        const st = tryLstatSync(dir);
        if (!st) return;
        const uid = typeof process.getuid === "function" ? process.getuid() : null;
        if (st.isSymbolicLink() || !st.isDirectory() || (uid !== null && st.uid !== uid)) {
            throw new Error(`Unsafe Antigravity temp directory: ${dir}`);
        }
        if ((st.mode & 0o777) !== 0o700) {
            chmodSync(dir, 0o700);
        }
    };
    validateDir();
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    validateDir();
    return dir;
}

export const agyLastRepoPath = (opts = {}) => join(agyTempDir(opts), "plexer-agy-last-repo.json");

export function readAgyLastRepo() {
    const data = readJson(agyLastRepoPath({ create: false }));
    return typeof data?.repoDir === "string" && existsSync(data.repoDir) ? data.repoDir : null;
}

export function writeAgyLastRepo(repoDir, opts = {}) {
    if (opts?.skipPersist || process.env.PLEXER_TEST_STDIN !== undefined) return;
    if (!opts?.allowTestPaths) {
        const norm = String(repoDir ?? "").replace(/\\/g, "/");
        if (/\/plexer-(?:agy|test|ws|repo)-/.test(norm)) return;
    }
    try {
        writeJsonAtomic(agyLastRepoPath(), { repoDir, updatedAt: Date.now() }, true);
    } catch {
        /* best-effort */
    }
}
