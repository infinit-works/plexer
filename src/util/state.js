import { existsSync, readFileSync, writeFileSync, mkdirSync, renameSync, rmSync, statSync, readdirSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname, resolve } from "node:path";
import { appendGitignoreEntry, readJson, resolveGitExcludePath, tryRmSync, tryStatSync } from "./fs.js";
import { contextDirFor } from "./paths.js";

export { appendGitignoreEntry, readJson, resolveGitExcludePath };

const LOCK_STALE_MS = 300000;
const SESSION_STALE_MS = 7 * 24 * 60 * 60 * 1000;
const SESSION_PRUNE_INTERVAL_MS = 60_000;
const LOCK_FILE = ".sync.lock";
let atomicSeq = 0;
const lastSessionPruneByDir = new Map();

export const emptyStats = () => ({ nodeCount: 0, edgeCount: 0, languages: [], totalCount: 0, staleCount: 0, dirty: false, syncing: false, syncedAt: null, lastFile: null });
export const cacheDir = (projectDir, override) => join(contextDirFor(projectDir, override), ".cache");
export const readStats = (d) => readJson(join(cacheDir(d), "stats.json"));
export const projectDir = (input) => process.env.CLAUDE_PROJECT_DIR || input?.cwd || process.cwd();
export const buildConfigPath = (d, override) => join(cacheDir(d, override), "config.json");
export const readBuildConfig = (d, override) => readJson(buildConfigPath(d, override));
export const writeBuildConfig = (d, c, override) => writeJsonAtomic(buildConfigPath(d, override), c);
export const patchBuildConfig = (d, patch, override) => writeBuildConfig(d, { ...(readBuildConfig(d, override) ?? {}), ...patch }, override);
export const readIncludeDirs = (d, cfg = readBuildConfig(d)) => (cfg?.includeDirs?.length ? new Set(cfg.includeDirs) : undefined);
export const readFollowNestedRepos = (d, cfg = readBuildConfig(d)) => cfg?.followNestedRepos === true;
export const acquireLock = (d) => acquireLockIn(cacheDir(d));
export const updateLockPid = (d, pid = process.pid) => writeJsonAtomic(join(cacheDir(d), LOCK_FILE), { pid, at: new Date().toISOString() }, true);
export const releaseLock = (d, expectedPid = process.pid) => releaseLockIn(cacheDir(d), expectedPid);

export function writeJsonAtomic(p, value, compact = false) {
    mkdirSync(dirname(p), { recursive: true });
    const tmp = `${p}.${process.pid}.${++atomicSeq}.tmp`;
    try {
        writeFileSync(tmp, compact ? JSON.stringify(value) : JSON.stringify(value, null, 2));
        renameSync(tmp, p);
    } catch (e) {
        tryRmSync(tmp, { force: true });
        throw e;
    }
}

export function patchStats(d, patch) {
    const next = { ...(readStats(d) ?? emptyStats()), ...patch };
    writeJsonAtomic(join(cacheDir(d), "stats.json"), next);
    return next;
}

export function computeStats(w) {
    const nodes = w.nodes ?? [], edges = w.edges ?? [];
    return { nodeCount: w.meta?.nodeCount ?? nodes.length, edgeCount: w.meta?.edgeCount ?? edges.length, languages: w.meta?.languages ?? [], totalCount: nodes.length };
}

export function sessionPath(d, id) {
    return join(cacheDir(d), "session", `${String(id || "default").replace(/[^a-zA-Z0-9._-]/g, "_").replace(/\.{2,}/g, "_")}.json`);
}

export const readSession = (d, id) => readJson(sessionPath(d, id)) ?? { lastQuery: null, perAgentQuery: {}, injectedPointers: [], emittedBlastFiles: [], nudges: 0 };

export function writeSession(d, id, s) {
    const dir = join(cacheDir(d), "session");
    const now = Date.now();
    if (now - (lastSessionPruneByDir.get(dir) ?? 0) >= SESSION_PRUNE_INTERVAL_MS) {
        lastSessionPruneByDir.set(dir, now);
        try {
            for (const name of readdirSync(dir)) {
                if (!name.endsWith(".json")) continue;
                const full = join(dir, name);
                const st = tryStatSync(full);
                if (st && now - st.mtimeMs > SESSION_STALE_MS) tryRmSync(full, { force: true });
            }
        } catch { /* session dir may not exist yet */ }
    }
    writeJsonAtomic(sessionPath(d, id), s);
}

export function readStdin() {
    let raw = process.env.PLEXER_TEST_STDIN;
    if (raw === undefined) {
        try { raw = readFileSync(0, "utf8"); } catch { raw = ""; }
    }
    try { return JSON.parse(raw); } catch { return {}; }
}

export function readFollowSubmodules(d, cfg = readBuildConfig(d), manifestMounts = null) {
    if (typeof cfg?.followSubmodules === "boolean") return cfg.followSubmodules;
    try { if (readFileSync(join(d, "default.project.json"), "utf8").includes("submodules/")) return true; } catch { /* absent */ }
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
    try { process.kill(pid, 0); return true; } catch (err) { return err?.code === "EPERM"; }
}

function tryClearStaleLockFile(p) {
    let st;
    try { st = statSync(p); } catch (err) { if (err?.code === "ENOENT") return true; throw err; }
    const holder = readJson(p);
    const stale = typeof holder?.pid === "number" ? !pidAlive(holder.pid) : Date.now() - st.mtimeMs >= LOCK_STALE_MS;
    if (!stale) return false;
    try {
        const st2 = statSync(p);
        if (st2.dev !== st.dev || st2.ino !== st.ino) return true;
        unlinkSync(p);
        return true;
    } catch (err) { return err?.code === "ENOENT"; }
}

export function acquireLockIn(cache) {
    const p = join(cache, LOCK_FILE);
    mkdirSync(cache, { recursive: true });
    const payload = JSON.stringify({ pid: process.pid, at: new Date().toISOString() });
    for (let attempt = 0; attempt < 8; attempt++) {
        try { writeFileSync(p, payload, { flag: "wx" }); return true; }
        catch (e) { if (e?.code !== "EEXIST") throw e; if (!tryClearStaleLockFile(p)) return false; }
    }
    return false;
}

export function releaseLockIn(cache, expectedPid = process.pid) {
    try {
        const p = join(cache, LOCK_FILE);
        const holder = readJson(p);
        if (!holder || typeof holder.pid !== "number" || holder.pid === expectedPid) rmSync(p);
    } catch { /* already gone */ }
}

export function agyTempDir() {
    const uid = typeof process.getuid === "function" ? process.getuid() : "user";
    const dir = join(tmpdir(), `plexer-agy-${uid}`);
    try { mkdirSync(dir, { recursive: true, mode: 0o700 }); } catch { /* best-effort */ }
    return dir;
}

export const agyLastRepoPath = () => join(agyTempDir(), "plexer-agy-last-repo.json");

export function readAgyLastRepo() {
    const data = readJson(agyLastRepoPath());
    return typeof data?.repoDir === "string" && existsSync(data.repoDir) ? data.repoDir : null;
}

export function writeAgyLastRepo(repoDir) {
    if (process.env.PLEXER_TEST_STDIN !== undefined) return;
    const norm = String(repoDir ?? "").replace(/\\/g, "/");
    if (/\/plexer-(?:agy|test|ws|repo)-/.test(norm)) return;
    try { writeJsonAtomic(agyLastRepoPath(), { repoDir, updatedAt: Date.now() }, true); } catch { /* best-effort */ }
}
