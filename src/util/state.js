/**
 * The `plexer/.cache/` sidecar state: statusline stats snapshot, per-session state,
 * persisted repository walk settings (`config.json`), and the build lock that serializes rebuilds.
 */
import { existsSync, readFileSync, writeFileSync, mkdirSync, renameSync, rmSync, statSync, readdirSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname, resolve } from "node:path";
import { discoverManifestMounts } from "../graph/manifest-mounts.js";
import { readGraphFromSqlite, sqliteHasGraph } from "../storage/sqlite-store.js";
import { appendGitignoreEntry, normalizeWalkIncludes, readJson, resolveGitExcludePath } from "./fs.js";
import { contextDirFor } from "./paths.js";

export { appendGitignoreEntry, readJson, resolveGitExcludePath };

const LOCK_STALE_MS = 300000;
const SESSION_STALE_MS = 7 * 24 * 60 * 60 * 1000;
const SESSION_PRUNE_INTERVAL_MS = 60_000;
const LOCK_FILE = ".sync.lock";
let atomicSeq = 0;
const lastSessionPruneByDir = new Map();

export function emptyStats() {
    return {
        nodeCount: 0,
        edgeCount: 0,
        languages: [],
        totalCount: 0,
        staleCount: 0,
        dirty: false,
        syncing: false,
        syncedAt: null,
        lastFile: null,
    };
}

export function cacheDir(projectDir, override) {
    return join(contextDirFor(projectDir, override), ".cache");
}

function statsPath(d) {
    return join(cacheDir(d), "stats.json");
}

/**
 * Write JSON to `p` via a scratch file and atomic rename so concurrent readers
 * never see a truncated prefix. Cleans up its scratch file on failure.
 */
export function writeJsonAtomic(p, value, compact = false) {
    mkdirSync(dirname(p), { recursive: true });
    const tmp = `${p}.${process.pid}.${++atomicSeq}.tmp`;
    try {
        writeFileSync(tmp, compact ? JSON.stringify(value) : JSON.stringify(value, null, 2));
        renameSync(tmp, p);
    }
    catch (e) {
        try {
            rmSync(tmp, { force: true });
        }
        catch { /* nothing more we can do */ }
        throw e;
    }
}

export function readStats(d) {
    return readJson(statsPath(d));
}

function writeStats(d, s) {
    writeJsonAtomic(statsPath(d), s);
}

export function patchStats(d, patch) {
    const next = { ...(readStats(d) ?? emptyStats()), ...patch };
    writeStats(d, next);
    return next;
}

export function readWiring(projectDir) {
    const ctxDir = contextDirFor(projectDir);
    if (sqliteHasGraph(ctxDir)) {
        const loaded = readGraphFromSqlite(ctxDir);
        if (loaded?.graph)
            return loaded.graph;
    }
    return readJson(join(ctxDir, ".graph", "wiring.json"));
}

export function computeStats(w) {
    const nodes = w.nodes ?? [];
    const edges = w.edges ?? [];
    return {
        nodeCount: w.meta?.nodeCount ?? nodes.length,
        edgeCount: w.meta?.edgeCount ?? edges.length,
        languages: w.meta?.languages ?? [],
        totalCount: nodes.length,
    };
}

function emptySession() {
    return { lastQuery: null, perAgentQuery: {}, injectedPointers: [], emittedBlastFiles: [], nudges: 0 };
}

/** The per-repo session directory holding one `<id>.json` per agent session. */
function sessionDir(d) {
    return join(cacheDir(d), "session");
}

export function sessionPath(d, id) {
    const safeId = String(id || "default").replace(/[^a-zA-Z0-9._-]/g, "_").replace(/\.{2,}/g, "_");
    return join(sessionDir(d), `${safeId}.json`);
}

export function readSession(d, id) {
    return readJson(sessionPath(d, id)) ?? emptySession();
}

export function writeSession(d, id, s) {
    const dir = sessionDir(d);
    const now = Date.now();
    const lastPruned = lastSessionPruneByDir.get(dir) ?? 0;
    if (now - lastPruned >= SESSION_PRUNE_INTERVAL_MS) {
        lastSessionPruneByDir.set(dir, now);
        try {
            for (const name of readdirSync(dir)) {
                if (!name.endsWith(".json"))
                    continue;
                const full = join(dir, name);
                try {
                    if (now - statSync(full).mtimeMs > SESSION_STALE_MS)
                        rmSync(full, { force: true });
                }
                catch { /* ignore */ }
            }
        }
        catch { /* session dir may not exist yet */ }
    }
    writeJsonAtomic(sessionPath(d, id), s);
}

export function readStdin() {
    const seam = process.env.PLEXER_TEST_STDIN;
    let raw = seam;
    if (raw === undefined) {
        try {
            raw = readFileSync(0, "utf8");
        }
        catch {
            raw = "";
        }
    }
    let parsed = {};
    try {
        parsed = JSON.parse(raw);
    }
    catch {
        /* empty or non-JSON stdin */
    }
    return parsed;
}

export function projectDir(input) {
    return process.env.CLAUDE_PROJECT_DIR || input?.cwd || process.cwd();
}

export function buildConfigPath(d, override) {
    return join(cacheDir(d, override), "config.json");
}

export function readBuildConfig(d, override) {
    return readJson(buildConfigPath(d, override));
}

export function writeBuildConfig(d, c, override) {
    writeJsonAtomic(buildConfigPath(d, override), c);
}

export function patchBuildConfig(d, patch, override) {
    writeBuildConfig(d, { ...(readBuildConfig(d, override) ?? {}), ...patch }, override);
}

export function readIncludeDirs(d, cfg = readBuildConfig(d)) {
    const dirs = cfg?.includeDirs;
    return dirs && dirs.length ? new Set(dirs) : undefined;
}

function readFollowSubmodules(d, cfg = readBuildConfig(d), manifestMounts = null) {
    if (typeof cfg?.followSubmodules === "boolean")
        return cfg.followSubmodules;
    try {
        if (readFileSync(join(d, "default.project.json"), "utf8").includes("submodules/"))
            return true;
    }
    catch {
        /* no default.project.json */
    }
    if (existsSync(join(d, ".gitmodules")) && manifestMounts) {
        const mountedTargets = [...(manifestMounts.includePrefixes ?? []), ...(manifestMounts.rojoMountPrefixes ?? [])];
        for (const rel of mountedTargets) {
            const abs = resolve(d, rel);
            if (existsSync(join(abs, ".git")))
                return true;
            const topRel = rel.split("/")[0];
            if (topRel && existsSync(join(d, topRel, ".git")))
                return true;
        }
    }
    return false;
}

function readFollowNestedRepos(d, cfg = readBuildConfig(d)) {
    return cfg?.followNestedRepos === true;
}

/** Read `plexer/.cache/config.json` once and derive all walk options (merged with manifest mounts) for `walkDir`. */
export function readWalkConfig(d, override) {
    const absRoot = resolve(d);
    const cfg = readBuildConfig(absRoot, override);
    const manualIncludes = readIncludeDirs(absRoot, cfg);
    const manifestMounts = discoverManifestMounts(absRoot);
    const mergedRaw = [
        ...(manualIncludes ? [...manualIncludes] : []),
        ...(manifestMounts.includePrefixes ?? []),
    ];
    const hasExact = (manifestMounts.exactFiles?.length ?? 0) > 0;
    const includeDirs = mergedRaw.length > 0 || hasExact
        ? normalizeWalkIncludes(mergedRaw, manifestMounts.exactFiles)
        : undefined;
    return {
        includeDirs,
        manualIncludeDirs: manualIncludes,
        manifestMounts,
        followSubmodules: readFollowSubmodules(absRoot, cfg, manifestMounts),
        followNestedRepos: readFollowNestedRepos(absRoot, cfg),
    };
}

export function acquireLock(d) {
    return acquireLockIn(cacheDir(d));
}

export function updateLockPid(d, pid = process.pid) {
    updateLockPidIn(cacheDir(d), pid);
}

export function releaseLock(d, expectedPid = process.pid) {
    releaseLockIn(cacheDir(d), expectedPid);
}

function pidAlive(pid) {
    if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0)
        return false;
    try {
        process.kill(pid, 0);
        return true;
    }
    catch (err) {
        return err?.code === "EPERM";
    }
}

function tryClearStaleLockFile(p) {
    let st;
    try {
        st = statSync(p);
    } catch (statErr) {
        if (statErr?.code === "ENOENT") return true;
        throw statErr;
    }
    const holder = readJson(p);
    const stale = holder && typeof holder.pid === "number" ? !pidAlive(holder.pid) : Date.now() - st.mtimeMs >= LOCK_STALE_MS;
    if (!stale) return false;
    try {
        const st2 = statSync(p);
        if (st2.dev !== st.dev || st2.ino !== st.ino) return true;
        unlinkSync(p);
        return true;
    } catch (unlinkErr) {
        return unlinkErr?.code === "ENOENT";
    }
}

export function acquireLockIn(cache) {
    const p = join(cache, LOCK_FILE);
    mkdirSync(cache, { recursive: true });
    const payload = JSON.stringify({ pid: process.pid, at: new Date().toISOString() });
    for (let attempt = 0; attempt < 8; attempt++) {
        try {
            writeFileSync(p, payload, { flag: "wx" });
            return true;
        } catch (e) {
            if (e?.code !== "EEXIST") throw e;
            if (!tryClearStaleLockFile(p)) return false;
        }
    }
    return false;
}

function updateLockPidIn(cache, pid = process.pid) {
    writeJsonAtomic(join(cache, LOCK_FILE), { pid, at: new Date().toISOString() }, true);
}

export function releaseLockIn(cache, expectedPid = process.pid) {
    try {
        const p = join(cache, LOCK_FILE);
        const holder = readJson(p);
        if (!holder || typeof holder.pid !== "number" || holder.pid === expectedPid) {
            rmSync(p);
        }
    }
    catch { /* already gone */ }
}

export function agyTempDir() {
    const uid = typeof process.getuid === "function" ? process.getuid() : "user";
    const dir = join(tmpdir(), `plexer-agy-${uid}`);
    try {
        mkdirSync(dir, { recursive: true, mode: 0o700 });
    }
    catch { /* best-effort */ }
    return dir;
}

export function agyLastRepoPath() {
    return join(agyTempDir(), "plexer-agy-last-repo.json");
}

export function readAgyLastRepo() {
    const data = readJson(agyLastRepoPath());
    return typeof data?.repoDir === "string" && existsSync(data.repoDir) ? data.repoDir : null;
}

export function writeAgyLastRepo(repoDir) {
    if (process.env.PLEXER_TEST_STDIN !== undefined)
        return;
    const norm = String(repoDir ?? "").replace(/\\/g, "/");
    if (norm.includes("/plexer-agy-") || norm.includes("/plexer-test-") || norm.includes("/plexer-ws-") || norm.includes("/plexer-repo-"))
        return;
    try {
        writeJsonAtomic(agyLastRepoPath(), { repoDir, updatedAt: Date.now() }, true);
    }
    catch { /* best-effort */ }
}
