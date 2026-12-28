/**
 * Watches the source folders of a repository and `.git`, so that the daemon knows without a look at the disk whether
 * the index is still right. `watchEpoch` only grows: an edit during a rebuild can't be taken for part of it.
 */
import { readdirSync, watch as fsWatch } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import {
    isFileLikeNode,
    resolveGitDirPath,
    resolveGitExcludePath,
    shouldSkipDir,
    tryLstatSync,
    tryStatSync,
    VCS_DIRS,
} from "../util/fs.js";
import { readWalkConfig } from "../graph/walk-config.js";
import { contextDirFor, toPosixPath } from "../util/paths.js";
import { invalidateFileCache, invalidateRepoFileCache } from "../util/read-cache.js";

export const MAX_WATCHED_DIRS = 512;
export const MAX_WATCHED_REPOS = 8;
const MAX_GIT_REF_DIRS = 64;
export const DEBOUNCE_MS = 150;

const IS_WIN32 = process.platform === "win32";
const GIT_WATCH_FILES = new Set(["HEAD", "index", "packed-refs", "FETCH_HEAD", "MERGE_HEAD"]);

const caseKey = (p) => (IS_WIN32 ? p.toLowerCase() : p);
const dirPrefix = (absDir) => caseKey(absDir.endsWith(sep) ? absDir : `${absDir}${sep}`);

/** Returns a test for "is this path `dir` or inside it". */
function containment(dir) {
    const key = caseKey(dir);
    const prefix = dirPrefix(dir);
    return (absPath) => {
        const pathKey = caseKey(absPath);
        return pathKey === key || pathKey.startsWith(prefix);
    };
}

function childDirs(dir) {
    try {
        return readdirSync(dir, { withFileTypes: true })
            .filter((child) => child.isDirectory())
            .map((child) => join(dir, child.name));
    } catch {
        return [];
    }
}

function closeWatchers(watchers) {
    for (const watcher of watchers.values()) watcher.close();
    watchers.clear();
}

/** Changes whenever somebody writes the index. Null if there is no index. */
function readIndexStamp(outDir) {
    const stampOf = (path) => {
        const st = tryStatSync(path);
        return st && `${st.mtimeMs}:${st.size}`;
    };
    const dbPath = join(outDir, ".cache", "index.sqlite");
    const db = stampOf(dbPath);
    if (db) return `${db}|${stampOf(`${dbPath}-wal`) ?? "0"}`;
    const wiring = stampOf(join(outDir, ".graph", "wiring.json"));
    return wiring && `json:${wiring}`;
}

/** The folders of all files in the graph with their parents. Stops early once there are more than `maxDirs`. */
export function collectWatchedDirsFromGraph(
    absRoot,
    graph,
    outDir = null,
    maxDirs = Infinity,
    includeDirs = undefined,
) {
    const root = resolve(absRoot);
    const isInRoot = containment(root);
    const isInOutDir = containment(resolve(outDir || contextDirFor(root)));
    const dirs = new Set([root]);

    for (const node of graph?.nodes ?? []) {
        if (typeof node?.path !== "string" || !isFileLikeNode(node)) continue;
        const relPosix = toPosixPath(node.path).replace(/^\.\//, "");
        if (relPosix.startsWith("../")) continue;
        const segments = relPosix.split("/");
        for (segments.pop(); segments.length > 0; segments.pop()) {
            const relDir = segments.join("/");
            const absDir = resolve(root, relDir);
            if (dirs.has(absDir)) break;
            if (isInOutDir(absDir) || !isInRoot(absDir) || shouldSkipDir(root, relDir, includeDirs)) continue;
            if (tryStatSync(absDir)?.isDirectory()) dirs.add(absDir);
            if (dirs.size > maxDirs) return dirs;
        }
    }
    return dirs;
}

/**
 * The watchers of one repo. `state` is "active", or "fallback" once the system or our own limit
 * refused a watcher: the repo then counts as dirty until it is evicted.
 */
class RepoWatch {
    state = "inactive";
    clean = false;
    watchEpoch = 0;
    sourceWatchers = new Map(); // absDir -> watcher
    gitWatchers = new Map(); // absDir -> watcher
    #sourceDirKeys = new Set(); // caseKey of each dir in sourceWatchers
    #newDirs = new Set(); // watched dirs that the graph may not know yet
    #indexStamp = null;
    #includeDirs;
    #lastSyncedGraph = null;
    #lastSyncedNodeCount = 0;
    #debounceTimer = null;
    #hooks;
    #isInOutDir;
    #gitDirPrefix;

    constructor(root, hooks) {
        this.root = root;
        this.rootPrefix = dirPrefix(root);
        this.outDir = resolve(contextDirFor(root));
        this.#hooks = hooks;
        this.#isInOutDir = containment(this.outDir);
        this.#gitDirPrefix = `${this.rootPrefix}.git${sep}`;
    }

    close() {
        clearTimeout(this.#debounceTimer);
        closeWatchers(this.sourceWatchers);
        closeWatchers(this.gitWatchers);
        this.#sourceDirKeys.clear();
        this.#newDirs.clear();
        this.#lastSyncedGraph = null;
        this.#lastSyncedNodeCount = 0;
        this.state = "closed";
        this.clean = false;
    }

    #fallBack() {
        this.close();
        this.state = "fallback";
    }

    sync(graph) {
        if (this.state === "fallback") return;
        const nodeCount = graph?.nodes?.length ?? 0;
        if (
            this.state === "active" &&
            this.#lastSyncedGraph === graph &&
            this.#lastSyncedNodeCount === nodeCount &&
            this.#newDirs.size === 0
        )
            return;
        try {
            this.#includeDirs = readWalkConfig(this.root, this.outDir).includeDirs;
        } catch {
            this.#includeDirs = undefined;
        }
        const wanted = collectWatchedDirsFromGraph(this.root, graph, this.outDir, MAX_WATCHED_DIRS, this.#includeDirs);
        for (const dir of this.#newDirs) {
            if (this.#mayWatchNewDir(dir)) wanted.add(dir);
            else this.#newDirs.delete(dir);
        }
        if (wanted.size > MAX_WATCHED_DIRS) {
            this.#fallBack();
            return;
        }
        for (const dir of this.sourceWatchers.keys()) {
            if (!wanted.has(dir)) this.#unwatchSourceDir(dir);
        }
        try {
            for (const dir of wanted) this.#watchSourceDir(dir);
            this.#watchGitMetadata();
            this.state = "active";
            this.#lastSyncedGraph = graph;
            this.#lastSyncedNodeCount = nodeCount;
        } catch {
            this.#fallBack();
        }
    }

    #watch(watchers, dir, onEvent) {
        const watcher = this.#hooks.watchFn(dir, { persistent: false }, (eventType, filename) => {
            if (this.state === "active") onEvent(filename == null ? null : String(filename), eventType);
        });
        watcher.unref();
        watcher.on("error", () => this.#fallBack());
        watchers.set(dir, watcher);
    }

    #watchSourceDir(dir) {
        if (this.sourceWatchers.has(dir)) return;
        if (this.sourceWatchers.size >= MAX_WATCHED_DIRS) throw new Error("too many watched directories");
        this.#watch(this.sourceWatchers, dir, (name, eventType) => this.#onSourceEvent(dir, name, eventType));
        this.#sourceDirKeys.add(caseKey(dir));
    }

    #unwatchSourceDir(dir) {
        this.sourceWatchers.get(dir).close();
        this.sourceWatchers.delete(dir);
        this.#sourceDirKeys.delete(caseKey(dir));
    }

    #mayWatchNewDir(dir) {
        return (
            caseKey(dir).startsWith(this.rootPrefix) &&
            !this.#isInOutDir(dir) &&
            !shouldSkipDir(this.root, toPosixPath(relative(this.root, dir)), this.#includeDirs) &&
            Boolean(tryLstatSync(dir)?.isDirectory())
        );
    }

    #watchNewDirTree(rootDir) {
        const queue = [rootDir];
        for (const dir of queue) {
            if (!this.#mayWatchNewDir(dir)) continue;
            if (!this.sourceWatchers.has(dir)) {
                this.#watchSourceDir(dir);
                this.#newDirs.add(dir);
            }
            queue.push(...childDirs(dir));
        }
    }

    #isIgnoredSourceEvent(absTarget, name) {
        if (name === ".plexer" || name.includes(".plexer-tmp-") || VCS_DIRS.has(name)) return true;
        if (this.#isInOutDir(absTarget)) return true;
        if (!shouldSkipDir(this.root, toPosixPath(relative(this.root, absTarget)), this.#includeDirs)) return false;
        return tryStatSync(absTarget)?.isDirectory() ?? true;
    }

    #onSourceEvent(watchedDir, name, eventType) {
        const absTarget = name && join(watchedDir, name);
        if (name && this.#isIgnoredSourceEvent(absTarget, name)) return;

        this.markDirty();
        if (!name) {
            invalidateRepoFileCache(this.root);
        } else {
            invalidateFileCache(absTarget);
            if (tryLstatSync(absTarget)?.isDirectory()) {
                invalidateRepoFileCache(this.root);
                try {
                    if (!this.sourceWatchers.has(absTarget)) this.#watchNewDirTree(absTarget);
                } catch {
                    this.#fallBack();
                }
            } else if (eventType === "rename" && this.sourceWatchers.has(absTarget)) {
                invalidateRepoFileCache(this.root);
                this.#unwatchSourceDir(absTarget);
                this.#newDirs.delete(absTarget);
            }
        }
        this.#announceChange();
    }

    #watchGitMetadata() {
        const gitDir = this.gitWatchers.size === 0 && resolveGitDirPath(this.root);
        if (!gitDir) return;
        this.#watch(this.gitWatchers, gitDir, (name) => {
            if (name === null || name === "refs" || GIT_WATCH_FILES.has(name)) this.#onGitEvent();
        });
        this.#watchGitDirTree(join(gitDir, "refs", "heads"));
        const exclude = resolveGitExcludePath(this.root);
        if (exclude) this.#watchGitDirTree(dirname(exclude));
        const logsDir = join(gitDir, "logs");
        if (this.gitWatchers.size >= MAX_GIT_REF_DIRS || !tryStatSync(logsDir)?.isDirectory()) return;
        try {
            this.#watch(this.gitWatchers, logsDir, (name) => {
                if (name === null || name === "HEAD") this.#onGitEvent();
            });
        } catch {
            /* optional logs watcher */
        }
    }

    #watchGitDirTree(rootDir) {
        const queue = [rootDir];
        for (const dir of queue) {
            if (this.gitWatchers.size >= MAX_GIT_REF_DIRS) return;
            if (this.gitWatchers.has(dir) || !tryStatSync(dir)?.isDirectory()) continue;
            this.#watch(this.gitWatchers, dir, (name) => this.#onGitTreeEvent(dir, name));
            queue.push(...childDirs(dir));
        }
    }

    #onGitTreeEvent(dir, name) {
        if (name !== null) {
            if (name.endsWith(".lock") || name.includes(".plexer-tmp-")) return;
            const target = join(dir, name);
            try {
                if (tryLstatSync(target)?.isDirectory()) this.#watchGitDirTree(target);
            } catch {
                this.#fallBack();
            }
        }
        this.#onGitEvent();
    }

    #onGitEvent() {
        this.markDirty();
        invalidateRepoFileCache(this.root);
        this.#announceChange();
    }

    markDirty() {
        this.watchEpoch += 1;
        this.clean = false;
    }

    #announceChange() {
        this.#hooks.onInvalidate?.(this.root);
        this.#scheduleDebouncedDirty();
    }

    #scheduleDebouncedDirty() {
        const { onDebouncedDirty, debounceMs } = this.#hooks;
        if (!onDebouncedDirty) return;
        clearTimeout(this.#debounceTimer);
        this.#debounceTimer = setTimeout(onDebouncedDirty, debounceMs, this.root).unref();
    }

    /** Does nothing if the repo changed after `expectedEpoch`. */
    markVerifiedClean(expectedEpoch) {
        if (this.state !== "active") return false;
        if (this.watchEpoch !== expectedEpoch) {
            this.clean = false;
            this.#scheduleDebouncedDirty();
            return false;
        }
        this.#indexStamp = readIndexStamp(this.outDir);
        this.clean = this.#indexStamp !== null;
        return this.clean;
    }

    /** Also notices when another process wrote the index since the last check. */
    isStillClean() {
        this.clean &&= readIndexStamp(this.outDir) === this.#indexStamp;
        return this.clean;
    }

    coversFile(absPath) {
        return (
            this.clean &&
            !this.#isInOutDir(absPath) &&
            !caseKey(absPath).startsWith(this.#gitDirPrefix) &&
            this.#sourceDirKeys.has(caseKey(dirname(absPath)))
        );
    }
}

class WorkspaceWatcher {
    #repos = new Map(); // root -> RepoWatch, least recently used first
    #hooks;
    #closed = false;
    #cleanHits = 0;

    constructor(hooks) {
        this.#hooks = hooks;
    }

    #isOff() {
        return this.#closed || process.env.PLEXER_NO_WATCH === "1";
    }

    syncRepoWatch(absRoot, graph) {
        if (this.#isOff()) return null;
        const root = resolve(absRoot);
        let entry = this.#repos.get(root);
        if (!entry) {
            entry = new RepoWatch(root, this.#hooks);
            if (this.#repos.size >= MAX_WATCHED_REPOS) {
                const [oldestRoot, oldest] = this.#repos.entries().next().value;
                oldest.close();
                this.#repos.delete(oldestRoot);
            }
        }
        this.#repos.delete(root);
        this.#repos.set(root, entry);
        entry.sync(graph);
        return entry;
    }

    getRepoEntry(absRoot) {
        return this.#repos.get(resolve(absRoot)) ?? null;
    }

    getWatchEpoch(absRoot) {
        return this.getRepoEntry(absRoot)?.watchEpoch ?? 0;
    }

    isRepoWatcherClean(absRoot, outDir = null) {
        const entry = this.#isOff() ? null : this.getRepoEntry(absRoot);
        if (!entry || (outDir && resolve(outDir) !== entry.outDir) || !entry.isStillClean()) return false;
        this.#cleanHits += 1;
        return true;
    }

    markRepoVerifiedClean(absRoot, expectedEpoch, graph = null) {
        if (this.#isOff()) return false;
        const entry = graph ? this.syncRepoWatch(absRoot, graph) : this.getRepoEntry(absRoot);
        return entry?.markVerifiedClean(expectedEpoch) ?? false;
    }

    markDirty(absRoot) {
        invalidateRepoFileCache(resolve(absRoot));
        this.getRepoEntry(absRoot)?.markDirty();
    }

    markAllDirty() {
        for (const entry of this.#repos.values()) {
            entry.markDirty();
            invalidateRepoFileCache(entry.root);
        }
    }

    isFileInCleanWatchedRepo(absPath) {
        if (this.#isOff()) return false;
        const resolved = resolve(absPath);
        const pathKey = caseKey(resolved);
        let innermost = null;
        for (const entry of this.#repos.values()) {
            if (!pathKey.startsWith(entry.rootPrefix)) continue;
            if (!innermost || entry.rootPrefix.length > innermost.rootPrefix.length) innermost = entry;
        }
        return innermost?.coversFile(resolved) ?? false;
    }

    closeAllWatchers() {
        this.#closed = true;
        for (const entry of this.#repos.values()) entry.close();
        this.#repos.clear();
    }

    getStats() {
        const entries = [...this.#repos.values()];
        const count = (test) => entries.filter(test).length;
        const sum = (sizeOf) => entries.reduce((total, e) => total + sizeOf(e), 0);
        return {
            watchedRepos: entries.length,
            activeRepos: count((e) => e.state === "active"),
            fallbackRepos: count((e) => e.state === "fallback"),
            cleanRepos: count((e) => e.clean),
            totalDirWatchers: sum((e) => e.sourceWatchers.size),
            totalGitWatchers: sum((e) => e.gitWatchers.size),
            cleanHits: this.#cleanHits,
            closed: this.#closed,
        };
    }
}

/** `watchFn` and `debounceMs` are for tests. */
export function createWorkspaceWatcher({
    watchFn = fsWatch,
    debounceMs = DEBOUNCE_MS,
    onInvalidate,
    onDebouncedDirty,
} = {}) {
    return new WorkspaceWatcher({ watchFn, debounceMs, onInvalidate, onDebouncedDirty });
}
