/**
 * Graph-tracked live `fs.watch` workspace watcher for `plexerd` (`src/daemon/workspace-cache.js`).
 *
 * Watches only graph-tracked source directories (capped at `MAX_WATCHED_DIRS`)
 * plus `.git` metadata refs (worktree-aware), keeping an O(1) clean/dirty signal
 * backed by a strictly monotonic `watchEpoch` so concurrent edits during a
 * probe or rebuild can never mark a dirty repo clean.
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

const normCmp = (p) => (IS_WIN32 ? p.toLowerCase() : p);
const dirPrefix = (absDir) => normCmp(absDir.endsWith(sep) ? absDir : `${absDir}${sep}`);
const isWatchDisabled = () => process.env.PLEXER_NO_WATCH === "1";

function safeCloseWatcher(watcher) {
    try {
        watcher?.close?.();
    } catch {
        /* ignore already-closed watcher */
    }
}

function unrefHandle(handle) {
    if (typeof handle?.unref === "function") handle.unref();
    return handle;
}

function readSqliteStamp(outDir) {
    const dbPath = join(outDir, ".cache", "index.sqlite");
    const dbSt = tryStatSync(dbPath);
    if (dbSt) {
        const walSt = tryStatSync(`${dbPath}-wal`);
        const mtimeMs = walSt ? Math.max(dbSt.mtimeMs, walSt.mtimeMs) : dbSt.mtimeMs;
        const walSig = `${dbSt.mtimeMs}:${dbSt.size}|${walSt ? `${walSt.mtimeMs}:${walSt.size}` : "0"}`;
        return { mtimeMs, walSig };
    }
    const wiringSt = tryStatSync(join(outDir, ".graph", "wiring.json"));
    if (wiringSt) {
        return { mtimeMs: wiringSt.mtimeMs, walSig: `json:${wiringSt.mtimeMs}:${wiringSt.size}` };
    }
    return null;
}

export function collectWatchedDirsFromGraph(absRoot, graph, outDir = null, maxDirs = 0, includeDirs = undefined) {
    const root = resolve(absRoot);
    const defaultOut = resolve(outDir || contextDirFor(root));
    const defaultOutPrefix = dirPrefix(defaultOut);
    const rootPrefix = dirPrefix(root);
    const dirs = new Set([root]);

    const addDirIfAllowed = (absDir, relPosix) => {
        const cmpDir = normCmp(absDir);
        if (cmpDir === normCmp(defaultOut) || cmpDir.startsWith(defaultOutPrefix)) return;
        if (cmpDir !== normCmp(root) && !cmpDir.startsWith(rootPrefix)) return;
        if (shouldSkipDir(root, relPosix, includeDirs)) return;
        if (tryStatSync(absDir)?.isDirectory()) dirs.add(absDir);
    };

    const nodes = Array.isArray(graph?.nodes) ? graph.nodes : [];
    for (const node of nodes) {
        if (maxDirs > 0 && dirs.size > maxDirs) return dirs;
        if (!node?.path || typeof node.path !== "string") continue;
        if (!isFileLikeNode(node) && node.kind !== "file") continue;
        const relPosix = toPosixPath(node.path).replace(/^\.\//, "");
        if (!relPosix || relPosix === ".." || relPosix.startsWith("../") || relPosix.startsWith("..\\")) continue;
        let relDir = dirname(relPosix);
        while (relDir && relDir !== "." && relDir !== "/") {
            const absDir = resolve(root, relDir);
            if (dirs.has(absDir)) break;
            addDirIfAllowed(absDir, relDir);
            if (maxDirs > 0 && dirs.size > maxDirs) return dirs;
            const parent = dirname(relDir);
            if (parent === relDir) break;
            relDir = parent;
        }
    }
    return dirs;
}

export function createWorkspaceWatcher(opts = {}) {
    const watchFn = typeof opts.watchFn === "function" ? opts.watchFn : fsWatch;
    const debounceMs = Number.isFinite(opts.debounceMs) && opts.debounceMs >= 0 ? opts.debounceMs : DEBOUNCE_MS;
    const maxWatchedDirs =
        Number.isInteger(opts.maxWatchedDirs) && opts.maxWatchedDirs > 0 ? opts.maxWatchedDirs : MAX_WATCHED_DIRS;
    const maxWatchedRepos =
        Number.isInteger(opts.maxWatchedRepos) && opts.maxWatchedRepos > 0 ? opts.maxWatchedRepos : MAX_WATCHED_REPOS;
    const onInvalidate = typeof opts.onInvalidate === "function" ? opts.onInvalidate : null;
    const onDebouncedDirty = typeof opts.onDebouncedDirty === "function" ? opts.onDebouncedDirty : null;

    const repos = new Map();
    let closed = false;
    let cleanHits = 0;

    function clearEntryTimersAndWatchers(entry) {
        if (entry.debounceTimer) {
            clearTimeout(entry.debounceTimer);
            entry.debounceTimer = null;
        }
        for (const w of entry.dirWatchers.values()) safeCloseWatcher(w);
        entry.dirWatchers.clear();
        entry.watchedDirsCmp.clear();
        entry.dynamicDirs.clear();
        for (const w of entry.gitWatchers) safeCloseWatcher(w);
        entry.gitWatchers.length = 0;
        entry.gitWatchedDirs?.clear();
    }

    function degradeToFallback(entry) {
        clearEntryTimersAndWatchers(entry);
        entry.state = "fallback";
        entry.clean = false;
        entry.sqliteMtimeMs = null;
        entry.sqliteWalSig = null;
    }

    function scheduleDebouncedDirty(entry) {
        if (closed || !onDebouncedDirty) return;
        if (entry.debounceTimer) clearTimeout(entry.debounceTimer);
        entry.debounceTimer = unrefHandle(
            setTimeout(() => {
                entry.debounceTimer = null;
                if (!closed) onDebouncedDirty(entry.absRoot);
            }, debounceMs),
        );
    }

    function shouldIgnoreSourceEvent(entry, watchedDir, name) {
        if (!name) return false;
        if (name === ".plexer" || name.includes(".plexer-tmp-")) return true;
        if (VCS_DIRS.has(name)) return true;
        const absTarget = join(watchedDir, name);
        const cmpTarget = normCmp(absTarget);
        if (cmpTarget === entry.defaultOutDirCmp || cmpTarget.startsWith(entry.outDirPrefix)) return true;
        if (shouldSkipDir(entry.absRoot, toPosixPath(relative(entry.absRoot, absTarget)), entry.includeDirs)) {
            const st = tryStatSync(absTarget);
            if (!st || st.isDirectory()) return true;
        }
        return false;
    }

    function isAllowedDynamicSubdir(entry, absDir) {
        const cmpDir = normCmp(absDir);
        if (!cmpDir.startsWith(entry.rootPrefix)) return false;
        if (cmpDir === entry.defaultOutDirCmp || cmpDir.startsWith(entry.outDirPrefix)) return false;
        if (cmpDir.startsWith(entry.gitDirPrefix)) return false;
        const relPosix = toPosixPath(relative(entry.absRoot, absDir));
        if (!relPosix || relPosix === ".." || relPosix.startsWith("../") || relPosix.startsWith("..\\")) return false;
        return (
            !shouldSkipDir(entry.absRoot, relPosix, entry.includeDirs) && Boolean(tryLstatSync(absDir)?.isDirectory())
        );
    }

    function attachSourceDirWatcher(entry, dir) {
        if (entry.dirWatchers.has(dir)) return true;
        if (entry.dirWatchers.size >= maxWatchedDirs) {
            degradeToFallback(entry);
            return false;
        }
        try {
            const watcher = unrefHandle(
                watchFn(dir, { persistent: false }, (ev, fn) => handleSourceDirEvent(entry, dir, ev, fn)),
            );
            watcher?.on?.("error", () => degradeToFallback(entry));
            entry.dirWatchers.set(dir, watcher);
            entry.watchedDirsCmp.add(normCmp(dir));
            return true;
        } catch {
            degradeToFallback(entry);
            return false;
        }
    }

    function attachDynamicSubdirTree(entry, absDir) {
        const queue = [resolve(absDir)];
        while (queue.length > 0 && entry.state === "active") {
            const dir = queue.shift();
            if (!isAllowedDynamicSubdir(entry, dir)) continue;
            if (!entry.dirWatchers.has(dir)) {
                if (!attachSourceDirWatcher(entry, dir)) return;
                entry.dynamicDirs.add(dir);
            }
            let children;
            try {
                children = readdirSync(dir, { withFileTypes: true });
            } catch {
                continue;
            }
            for (const child of children) {
                if (child.isDirectory()) queue.push(join(dir, child.name));
            }
        }
    }

    function handleSourceDirEvent(entry, watchedDir, eventType, filename) {
        if (closed || entry.state !== "active") return;
        const name = filename == null ? null : String(filename);
        if (name !== null && shouldIgnoreSourceEvent(entry, watchedDir, name)) return;

        entry.watchEpoch += 1;
        entry.clean = false;
        entry.lastEventAt = Date.now();

        if (!name) {
            invalidateRepoFileCache(entry.absRoot);
        } else {
            const absTarget = join(watchedDir, name);
            invalidateFileCache(absTarget);
            const targetLstat = tryLstatSync(absTarget);
            if (targetLstat?.isDirectory()) {
                invalidateRepoFileCache(entry.absRoot);
                if (!entry.dirWatchers.has(absTarget)) {
                    attachDynamicSubdirTree(entry, absTarget);
                }
            } else if (eventType === "rename" && entry.dirWatchers.has(absTarget)) {
                invalidateRepoFileCache(entry.absRoot);
                safeCloseWatcher(entry.dirWatchers.get(absTarget));
                entry.dirWatchers.delete(absTarget);
                entry.watchedDirsCmp.delete(normCmp(absTarget));
                entry.dynamicDirs.delete(absTarget);
            }
        }

        onInvalidate?.(entry.absRoot);
        scheduleDebouncedDirty(entry);
    }

    function attachGitRefDirTree(entry, rootRefDir) {
        const queue = [rootRefDir];
        while (queue.length > 0 && entry.gitWatchedDirs.size < MAX_GIT_REF_DIRS) {
            const dir = queue.shift();
            if (entry.gitWatchedDirs.has(dir)) continue;
            if (!tryStatSync(dir)?.isDirectory()) continue;
            try {
                const watcher = unrefHandle(
                    watchFn(dir, { persistent: false }, (ev, fn) => handleGitEvent(entry, true, dir, ev, fn)),
                );
                watcher?.on?.("error", () => degradeToFallback(entry));
                entry.gitWatchers.push(watcher);
                entry.gitWatchedDirs.add(dir);
            } catch {
                degradeToFallback(entry);
                return false;
            }
            let children;
            try {
                children = readdirSync(dir, { withFileTypes: true });
            } catch {
                continue;
            }
            for (const child of children) {
                if (child.isDirectory()) queue.push(join(dir, child.name));
            }
        }
        return true;
    }

    function handleGitEvent(entry, isRefsDir, watchedDir, _eventType, filename) {
        if (closed || entry.state !== "active") return;
        const name = filename == null ? null : String(filename);
        if (name !== null) {
            if (name.endsWith(".lock") || name.includes(".plexer-tmp-")) return;
            if (!isRefsDir && !GIT_WATCH_FILES.has(name) && name !== "refs") return;
            if (isRefsDir && entry.gitWatchedDirs.size < MAX_GIT_REF_DIRS) {
                const absSub = join(watchedDir, name);
                if (tryLstatSync(absSub)?.isDirectory() && !entry.gitWatchedDirs.has(absSub)) {
                    attachGitRefDirTree(entry, absSub);
                }
            }
        }

        entry.watchEpoch += 1;
        entry.clean = false;
        entry.lastEventAt = Date.now();
        invalidateRepoFileCache(entry.absRoot);
        onInvalidate?.(entry.absRoot);
        scheduleDebouncedDirty(entry);
    }

    function attachGitWatchers(entry) {
        if (entry.gitWatchers.length > 0) return true;
        const gitDir = resolveGitDirPath(entry.absRoot);
        if (!gitDir) return true;
        try {
            const watcher = unrefHandle(
                watchFn(gitDir, { persistent: false }, (ev, fn) => handleGitEvent(entry, false, gitDir, ev, fn)),
            );
            watcher?.on?.("error", () => degradeToFallback(entry));
            entry.gitWatchers.push(watcher);
            entry.gitWatchedDirs.add(gitDir);
        } catch {
            degradeToFallback(entry);
            return false;
        }
        const refsHeads = join(gitDir, "refs", "heads");
        if (tryStatSync(refsHeads)?.isDirectory() && !attachGitRefDirTree(entry, refsHeads)) return false;
        const exclude = resolveGitExcludePath(entry.absRoot);
        if (exclude && !attachGitRefDirTree(entry, dirname(exclude))) return false;
        const logsDir = join(gitDir, "logs");
        if (tryStatSync(logsDir)?.isDirectory() && entry.gitWatchedDirs.size < MAX_GIT_REF_DIRS) {
            try {
                const lw = unrefHandle(
                    watchFn(logsDir, { persistent: false }, (ev, fn) => {
                        if (fn == null || String(fn) === "HEAD") handleGitEvent(entry, true, logsDir, ev, fn);
                    }),
                );
                lw?.on?.("error", () => degradeToFallback(entry));
                entry.gitWatchers.push(lw);
                entry.gitWatchedDirs.add(logsDir);
            } catch {
                /* optional logs watcher */
            }
        }
        return true;
    }

    function touchOrCreateEntry(absRoot) {
        const root = resolve(absRoot);
        let entry = repos.get(root);
        if (entry) {
            repos.delete(root);
            repos.set(root, entry);
            return entry;
        }
        while (repos.size >= maxWatchedRepos) {
            const oldestRoot = repos.keys().next().value;
            if (oldestRoot === undefined) break;
            const oldest = repos.get(oldestRoot);
            if (oldest) clearEntryTimersAndWatchers(oldest);
            repos.delete(oldestRoot);
        }
        const defaultOutDir = resolve(contextDirFor(root));
        entry = {
            absRoot: root,
            rootPrefix: dirPrefix(root),
            defaultOutDir,
            defaultOutDirCmp: normCmp(defaultOutDir),
            outDirPrefix: dirPrefix(defaultOutDir),
            gitDirPrefix: `${dirPrefix(root)}.git${sep}`,
            state: "inactive",
            clean: false,
            watchEpoch: 0,
            sqliteMtimeMs: null,
            sqliteWalSig: null,
            dirWatchers: new Map(),
            watchedDirsCmp: new Set(),
            dynamicDirs: new Set(),
            gitWatchers: [],
            gitWatchedDirs: new Set(),
            includeDirs: undefined,
            debounceTimer: null,
            lastEventAt: 0,
        };
        repos.set(root, entry);
        return entry;
    }

    function syncRepoWatch(absRoot, graph, outDir = null) {
        if (closed || isWatchDisabled() || !absRoot) return null;
        const root = resolve(absRoot);
        const entry = touchOrCreateEntry(root);
        if (entry.state === "fallback") return entry;
        try {
            entry.includeDirs = readWalkConfig(root, outDir || entry.defaultOutDir)?.includeDirs;
        } catch {
            entry.includeDirs = undefined;
        }

        const desiredDirs = collectWatchedDirsFromGraph(
            root,
            graph,
            outDir || entry.defaultOutDir,
            maxWatchedDirs,
            entry.includeDirs,
        );
        for (const dynDir of [...entry.dynamicDirs]) {
            if (isAllowedDynamicSubdir(entry, dynDir)) desiredDirs.add(dynDir);
            else entry.dynamicDirs.delete(dynDir);
        }
        if (desiredDirs.size > maxWatchedDirs) {
            degradeToFallback(entry);
            return entry;
        }

        for (const [watchedDir, watcher] of entry.dirWatchers) {
            if (!desiredDirs.has(watchedDir)) {
                safeCloseWatcher(watcher);
                entry.dirWatchers.delete(watchedDir);
                entry.watchedDirsCmp.delete(normCmp(watchedDir));
            }
        }

        for (const dir of desiredDirs) {
            if (!attachSourceDirWatcher(entry, dir)) return entry;
        }

        if (!attachGitWatchers(entry)) return entry;
        entry.state = "active";
        return entry;
    }

    function getWatchEpoch(absRoot) {
        if (!absRoot) return 0;
        return repos.get(resolve(absRoot))?.watchEpoch ?? 0;
    }

    function isRepoWatcherClean(absRoot, outDir = null) {
        if (closed || isWatchDisabled() || !absRoot) return false;
        const entry = repos.get(resolve(absRoot));
        if (!entry || entry.state !== "active" || entry.clean !== true) return false;
        if (outDir && resolve(outDir) !== entry.defaultOutDir) return false;
        const sig = readSqliteStamp(entry.defaultOutDir);
        if (!sig || sig.mtimeMs !== entry.sqliteMtimeMs || sig.walSig !== entry.sqliteWalSig) {
            entry.clean = false;
            return false;
        }
        cleanHits += 1;
        return true;
    }

    function markRepoVerifiedClean(absRoot, expectedEpoch, graph = null, outDir = null) {
        if (closed || isWatchDisabled() || !absRoot) return false;
        const root = resolve(absRoot);
        const defaultOut = resolve(contextDirFor(root));
        if (outDir && resolve(outDir) !== defaultOut) return false;

        const entry = graph ? syncRepoWatch(root, graph, outDir) : repos.get(root);
        if (!entry || entry.state !== "active") return false;

        if (entry.watchEpoch !== expectedEpoch) {
            entry.clean = false;
            scheduleDebouncedDirty(entry);
            return false;
        }

        const sig = readSqliteStamp(entry.defaultOutDir);
        if (!sig) {
            entry.clean = false;
            return false;
        }
        entry.sqliteMtimeMs = sig.mtimeMs;
        entry.sqliteWalSig = sig.walSig;
        entry.clean = true;
        return true;
    }

    function markDirty(absRoot) {
        if (!absRoot) return;
        const root = resolve(absRoot);
        invalidateRepoFileCache(root);
        const entry = repos.get(root);
        if (!entry) return;
        entry.watchEpoch += 1;
        entry.clean = false;
        entry.lastEventAt = Date.now();
    }

    function markAllDirty() {
        for (const entry of repos.values()) {
            entry.watchEpoch += 1;
            entry.clean = false;
            entry.lastEventAt = Date.now();
            invalidateRepoFileCache(entry.absRoot);
        }
    }

    function isFileInCleanWatchedRepo(absPath) {
        if (closed || isWatchDisabled() || !absPath || repos.size === 0) return false;
        const resolved = resolve(absPath);
        const cmpPath = normCmp(resolved);
        const parentCmp = normCmp(dirname(resolved));
        let best = null;
        for (const entry of repos.values()) {
            if (!cmpPath.startsWith(entry.rootPrefix)) continue;
            if (!best || entry.rootPrefix.length > best.rootPrefix.length) best = entry;
        }
        if (!best || best.state !== "active" || best.clean !== true) return false;
        if (cmpPath === best.defaultOutDirCmp || cmpPath.startsWith(best.outDirPrefix)) return false;
        if (cmpPath.startsWith(best.gitDirPrefix)) return false;
        return best.watchedDirsCmp.has(parentCmp);
    }

    function closeRepoWatch(absRoot) {
        if (!absRoot) return false;
        const root = resolve(absRoot);
        const entry = repos.get(root);
        if (!entry) return false;
        clearEntryTimersAndWatchers(entry);
        repos.delete(root);
        return true;
    }

    function closeAllWatchers() {
        closed = true;
        for (const entry of repos.values()) clearEntryTimersAndWatchers(entry);
        repos.clear();
    }

    function getRepoEntry(absRoot) {
        if (!absRoot) return null;
        return repos.get(resolve(absRoot)) ?? null;
    }

    function getStats() {
        let totalDirWatchers = 0;
        let totalGitWatchers = 0;
        let activeRepos = 0;
        let fallbackRepos = 0;
        let cleanRepos = 0;
        for (const e of repos.values()) {
            totalDirWatchers += e.dirWatchers.size;
            totalGitWatchers += e.gitWatchers.length;
            if (e.state === "active") activeRepos += 1;
            if (e.state === "fallback") fallbackRepos += 1;
            if (e.state === "active" && e.clean) cleanRepos += 1;
        }
        return {
            watchedRepos: repos.size,
            activeRepos,
            fallbackRepos,
            cleanRepos,
            totalDirWatchers,
            totalGitWatchers,
            cleanHits,
            closed,
        };
    }

    return {
        syncRepoWatch,
        getWatchEpoch,
        isRepoWatcherClean,
        markRepoVerifiedClean,
        markDirty,
        markAllDirty,
        isFileInCleanWatchedRepo,
        closeRepoWatch,
        closeAllWatchers,
        getRepoEntry,
        getStats,
    };
}
