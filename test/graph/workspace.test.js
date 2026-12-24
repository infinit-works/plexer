/**
 * Tests for bounded 64 MB RAM file-content LRU cache (`src/util/read-cache.js`),
 * live `fs.watch` workspace watcher (`src/daemon/workspace-cache.js`),
 * monotonic `watchEpoch` race invariants, and end-to-end `plexerd` integration.
 */
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, it } from "node:test";
import { invalidateGraphCaches } from "../../src/context/graph-store.js";
import { startDaemon } from "../../src/daemon/plexerd.js";
import { collectWatchedDirsFromGraph, createWorkspaceWatcher, DEBOUNCE_MS, MAX_WATCHED_DIRS, MAX_WATCHED_REPOS } from "../../src/daemon/workspace-cache.js";
import { buildGraph } from "../../src/graph/build.js";
import { clearReadCache, configureReadCacheLimits, getReadCacheStats, invalidateFileCache, invalidateRepoFileCache, MAX_CACHE_BYTES, MAX_SINGLE_FILE_BYTES, readSourceFileCached, readUtf8Cached, registerCleanRepoChecker, resetReadCacheStats } from "../../src/util/read-cache.js";
import { sendDaemonRpc } from "../../src/util/socket-path.js";
import { makeShortSocketDir } from "../helpers/git-fixture.js";
import { readSourceFile } from "../../src/util/source.js";

function withTempDir(prefix, fn) {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    try {
        return fn(dir);
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
}

async function withTempDirAsync(prefix, fn) {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    try {
        return await fn(dir);
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
}

function makeFakeWatcherFactory({ failAfter = Infinity, errorCode = "ENOSPC" } = {}) {
    const watchers = [];
    let calls = 0;
    const watchFn = (dir, _opts, listener) => {
        calls += 1;
        if (calls > failAfter) {
            const err = new Error(`${errorCode}: no space left on device`);
            err.code = errorCode;
            throw err;
        }
        const ee = new EventEmitter();
        ee.dir = dir;
        ee.closed = false;
        ee.unreffed = false;
        ee.listener = listener;
        ee.unref = () => { ee.unreffed = true; return ee; };
        ee.close = () => { ee.closed = true; };
        ee.emitFs = (eventType, filename) => {
            if (!ee.closed && typeof listener === "function") listener(eventType, filename);
        };
        watchers.push(ee);
        return ee;
    };
    return { watchFn, watchers, getCalls: () => calls };
}

function seedFakeSqlite(repoRoot) {
    const cacheDir = join(repoRoot, "plexer", ".cache");
    mkdirSync(cacheDir, { recursive: true });
    const dbPath = join(cacheDir, "index.sqlite");
    writeFileSync(dbPath, "sqlite-placeholder-v1");
    return dbPath;
}

afterEach(() => {
    delete process.env.PLEXER_NO_CACHE;
    delete process.env.PLEXER_NO_WATCH;
    registerCleanRepoChecker(null);
    configureReadCacheLimits();
    clearReadCache();
    resetReadCacheStats();
});

describe("read-cache: bounded 64 MB RAM LRU cache & encoding parity", () => {
    it("enforces default limits, accurate byte accounting, and strict LRU eviction order", () => {
        assert.equal(MAX_CACHE_BYTES, 64 * 1024 * 1024);
        assert.equal(MAX_SINGLE_FILE_BYTES, 512 * 1024);

        withTempDir("plexer-readcache-lru-", (dir) => {
            configureReadCacheLimits({ maxBytes: 250, maxSingleFileBytes: 120 });
            clearReadCache();
            resetReadCacheStats();

            const fA = join(dir, "a.js");
            const fB = join(dir, "b.js");
            const fC = join(dir, "c.js");
            writeFileSync(fA, "a".repeat(100));
            writeFileSync(fB, "b".repeat(100));
            writeFileSync(fC, "c".repeat(100));

            assert.equal(readSourceFile(fA), "a".repeat(100));
            assert.equal(readSourceFile(fB), "b".repeat(100));
            assert.equal(getReadCacheStats().entries, 2);
            assert.equal(getReadCacheStats().bytes, 200);

            // Touch fA so fB becomes the least recently used entry
            assert.equal(readSourceFile(fA), "a".repeat(100));
            assert.equal(getReadCacheStats().hits, 1);

            // Reading fC (100 bytes) exceeds 250 bytes -> evicts fB, retains fA and fC
            assert.equal(readSourceFile(fC), "c".repeat(100));
            const st = getReadCacheStats();
            assert.equal(st.entries, 2);
            assert.equal(st.bytes, 200);
            assert.equal(st.evictions, 1);

            // Verify fA is still a hit and fB is a miss
            const hitsBefore = getReadCacheStats().hits;
            const missesBefore = getReadCacheStats().misses;
            readSourceFile(fA);
            assert.equal(getReadCacheStats().hits, hitsBefore + 1);
            assert.equal(getReadCacheStats().misses, missesBefore);
            readSourceFile(fB);
            assert.equal(getReadCacheStats().misses, missesBefore + 1);
        });
    });

    it("skips caching files larger than MAX_SINGLE_FILE_BYTES while still returning full content", () => {
        withTempDir("plexer-readcache-big-", (dir) => {
            const bigFile = join(dir, "big.js");
            const bigContent = "x".repeat(MAX_SINGLE_FILE_BYTES + 64);
            writeFileSync(bigFile, bigContent);

            clearReadCache();
            resetReadCacheStats();
            const out = readSourceFile(bigFile);
            assert.equal(out.length, bigContent.length);
            assert.equal(getReadCacheStats().entries, 0);
            assert.equal(getReadCacheStats().bytes, 0);
        });
    });

    it("preserves exact UTF-16LE, UTF-8 BOM, UTF-16BE (null), and ENOENT parity", () => {
        withTempDir("plexer-readcache-enc-", (dir) => {
            const utf8Bom = join(dir, "bom.js");
            const utf16Le = join(dir, "le.js");
            const utf16Be = join(dir, "be.js");
            const plain = join(dir, "plain.js");
            const missing = join(dir, "does-not-exist.js");

            writeFileSync(utf8Bom, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("export const bom = 1;\n", "utf8")]));
            writeFileSync(utf16Le, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("export const le = 2;\n", "utf16le")]));
            writeFileSync(utf16Be, Buffer.from([0xfe, 0xff, 0x00, 0x61]));
            writeFileSync(plain, "export const plain = 3;\n");

            assert.equal(readSourceFile(utf8Bom), "export const bom = 1;\n");
            assert.equal(readSourceFile(utf8Bom), "export const bom = 1;\n"); // cached hit
            assert.equal(readSourceFile(utf16Le), "export const le = 2;\n");
            assert.equal(readSourceFile(utf16Le), "export const le = 2;\n"); // cached hit
            assert.equal(readSourceFile(utf16Be), null);
            assert.equal(readSourceFile(utf16Be), null); // cached null hit
            assert.equal(readUtf8Cached(plain), "export const plain = 3;\n");
            assert.equal(readUtf8Cached(plain), "export const plain = 3;\n");

            // readUtf8Cached preserves BOM on UTF-8 BOM file just like readFileSync(..., "utf8")
            assert.equal(readUtf8Cached(utf8Bom).charCodeAt(0), 0xfeff);

            assert.throws(() => readSourceFile(missing), (err) => err?.code === "ENOENT");
            assert.throws(() => readUtf8Cached(missing), (err) => err?.code === "ENOENT");
        });
    });

    it("skips statSync on clean-watched hits, validates stat when unwatched, and respects PLEXER_NO_CACHE=1", () => {
        withTempDir("plexer-readcache-clean-", (dir) => {
            const file = join(dir, "mod.js");
            writeFileSync(file, "export const v = 1;\n");

            clearReadCache();
            resetReadCacheStats();
            assert.equal(readSourceFileCached(file), "export const v = 1;\n");

            // Register clean repo checker -> cache hit skips statSync (even if disk changed without invalidation)
            registerCleanRepoChecker((p) => resolve(p) === resolve(file));
            writeFileSync(file, "export const v = 222;\n");
            const future = new Date(Date.now() + 5000);
            utimesSync(file, future, future);

            assert.equal(readSourceFileCached(file), "export const v = 1;\n");
            assert.equal(getReadCacheStats().zeroStatHits, 1);

            // PLEXER_NO_CACHE=1 bypasses cache completely even when clean checker returns true
            process.env.PLEXER_NO_CACHE = "1";
            assert.equal(readSourceFileCached(file), "export const v = 222;\n");
            delete process.env.PLEXER_NO_CACHE;

            // Unwatched (checker returns false) -> validates (mtimeMs, size) and picks up new content
            registerCleanRepoChecker(() => false);
            assert.equal(readSourceFileCached(file), "export const v = 222;\n");

            // Subsequent hit when unchanged uses stat validation
            const statHitsBefore = getReadCacheStats().statHits;
            assert.equal(readSourceFileCached(file), "export const v = 222;\n");
            assert.equal(getReadCacheStats().statHits, statHitsBefore + 1);
        });
    });

    it("invalidates surgically by file, repo, or invalidateGraphCaches(outDir) without clobbering unrelated repos", () => {
        withTempDir("plexer-readcache-inv-", (dir) => {
            const repoA = join(dir, "repo-a");
            const repoB = join(dir, "repo-b");
            mkdirSync(join(repoA, "src"), { recursive: true });
            mkdirSync(join(repoB, "src"), { recursive: true });
            const a1 = join(repoA, "src", "one.js");
            const a2 = join(repoA, "src", "two.js");
            const b1 = join(repoB, "src", "one.js");
            writeFileSync(a1, "export const a1 = 1;\n");
            writeFileSync(a2, "export const a2 = 2;\n");
            writeFileSync(b1, "export const b1 = 3;\n");

            clearReadCache();
            readSourceFileCached(a1);
            readSourceFileCached(a2);
            readSourceFileCached(b1);
            assert.equal(getReadCacheStats().entries, 3);

            assert.equal(invalidateFileCache(a1), true);
            assert.equal(getReadCacheStats().entries, 2);

            // invalidateGraphCaches for repoA's plexer dir only evicts repoA, leaving repoB cached
            invalidateGraphCaches(join(repoA, "plexer"));
            assert.equal(getReadCacheStats().entries, 1);

            assert.equal(invalidateRepoFileCache(repoB), 1);
            assert.equal(getReadCacheStats().entries, 0);
        });
    });
});

describe("workspace-cache: dir filtering, caps, LRU eviction, fallback, and watchEpoch invariant", () => {
    it("filters excluded directories and skips .plexer, node_modules, and .git/objects", () => {
        withTempDir("plexer-watch-filter-", (root) => {
            for (const rel of [
                "src", "src/sub", "plexer", ".plexer", "node_modules/pkg",
                ".git/objects/aa", "dist", "build", "target", "__pycache__", ".venv", "vendor",
            ]) {
                mkdirSync(join(root, rel), { recursive: true });
            }
            const graph = {
                nodes: [
                    { kind: "file", path: "src/sub/app.js" },
                    { kind: "file", path: "plexer/ignored.js" },
                    { kind: "file", path: ".plexer/ignored.js" },
                    { kind: "file", path: "node_modules/pkg/index.js" },
                    { kind: "file", path: ".git/objects/aa/bb" },
                    { kind: "file", path: "dist/bundle.js" },
                    { kind: "file", path: "build/out.js" },
                    { kind: "file", path: "target/bin.rs" },
                    { kind: "file", path: "__pycache__/mod.py" },
                    { kind: "file", path: ".venv/lib.py" },
                    { kind: "file", path: "vendor/lib.go" },
                ],
            };
            const dirs = collectWatchedDirsFromGraph(root, graph);
            const expected = new Set([resolve(root), resolve(root, "src"), resolve(root, "src/sub")]);
            assert.deepEqual(dirs, expected);
        });
    });

    it("degrades to fallback when directory count exceeds MAX_WATCHED_DIRS (512)", () => {
        assert.equal(MAX_WATCHED_DIRS, 512);
        withTempDir("plexer-watch-dircap-", (root) => {
            const nodes = [];
            for (let i = 0; i < MAX_WATCHED_DIRS + 1; i++) {
                const relDir = `d${i}`;
                mkdirSync(join(root, relDir));
                nodes.push({ kind: "file", path: `${relDir}/f.js` });
            }
            const fake = makeFakeWatcherFactory();
            const watcher = createWorkspaceWatcher({ watchFn: fake.watchFn });
            const entry = watcher.syncRepoWatch(root, { nodes });
            assert.equal(entry.state, "fallback");
            assert.equal(entry.clean, false);
            assert.equal(fake.watchers.length, 0);
            assert.equal(watcher.isRepoWatcherClean(root), false);
            watcher.closeAllWatchers();
        });
    });

    it("evicts oldest watched repo via LRU when exceeding MAX_WATCHED_REPOS (8) and closes its watchers", () => {
        assert.equal(MAX_WATCHED_REPOS, 8);
        withTempDir("plexer-watch-repocap-", (base) => {
            const fake = makeFakeWatcherFactory();
            const watcher = createWorkspaceWatcher({ watchFn: fake.watchFn });
            const roots = [];
            for (let i = 0; i < MAX_WATCHED_REPOS + 1; i++) {
                const r = join(base, `repo-${i}`);
                mkdirSync(join(r, "src"), { recursive: true });
                roots.push(r);
                watcher.syncRepoWatch(r, { nodes: [{ kind: "file", path: "src/a.js" }] });
            }
            assert.equal(watcher.getStats().watchedRepos, MAX_WATCHED_REPOS);
            assert.equal(watcher.getRepoEntry(roots[0]), null);
            assert.notEqual(watcher.getRepoEntry(roots[MAX_WATCHED_REPOS]), null);

            // First repo's watchers (root + src) must have been closed on eviction
            assert.equal(fake.watchers[0].closed, true);
            assert.equal(fake.watchers[1].closed, true);
            // All created watchers must have been .unref()ed
            assert.ok(fake.watchers.every((w) => w.unreffed));

            watcher.closeAllWatchers();
            assert.ok(fake.watchers.every((w) => w.closed));
        });
    });

    it("becomes a no-op when PLEXER_NO_WATCH=1", () => {
        withTempDir("plexer-watch-off-", (root) => {
            mkdirSync(join(root, "src"), { recursive: true });
            seedFakeSqlite(root);
            process.env.PLEXER_NO_WATCH = "1";
            const fake = makeFakeWatcherFactory();
            const watcher = createWorkspaceWatcher({ watchFn: fake.watchFn });
            assert.equal(watcher.syncRepoWatch(root, { nodes: [{ kind: "file", path: "src/a.js" }] }), null);
            assert.equal(watcher.markRepoVerifiedClean(root, 0, { nodes: [{ kind: "file", path: "src/a.js" }] }), false);
            assert.equal(watcher.isRepoWatcherClean(root), false);
            assert.equal(watcher.isFileInCleanWatchedRepo(join(root, "src", "a.js")), false);
            assert.equal(fake.getCalls(), 0);
            watcher.closeAllWatchers();
        });
    });

    it("falls back gracefully on ENOSPC throw and async watcher error events without crashing", () => {
        withTempDir("plexer-watch-enospc-", (root) => {
            mkdirSync(join(root, "src"), { recursive: true });
            mkdirSync(join(root, "lib"), { recursive: true });
            const graph = { nodes: [{ kind: "file", path: "src/a.js" }, { kind: "file", path: "lib/b.js" }] };

            // 1. Synchronous ENOSPC throw on 2nd dir watcher closes 1st watcher and degrades to fallback
            const fakeThrow = makeFakeWatcherFactory({ failAfter: 1, errorCode: "ENOSPC" });
            const w1 = createWorkspaceWatcher({ watchFn: fakeThrow.watchFn });
            const e1 = w1.syncRepoWatch(root, graph);
            assert.equal(e1.state, "fallback");
            assert.equal(e1.clean, false);
            assert.equal(fakeThrow.watchers[0].closed, true);
            w1.closeAllWatchers();

            // 2. Async 'error' event on an active watcher closes all repo watchers and degrades to fallback
            const fakeErr = makeFakeWatcherFactory();
            const w2 = createWorkspaceWatcher({ watchFn: fakeErr.watchFn });
            seedFakeSqlite(root);
            const e2 = w2.syncRepoWatch(root, graph);
            assert.equal(e2.state, "active");
            assert.equal(w2.markRepoVerifiedClean(root, 0, graph), true);
            assert.equal(w2.isRepoWatcherClean(root), true);

            const err = new Error("ENOSPC: System limit for number of file watchers reached");
            err.code = "ENOSPC";
            fakeErr.watchers[0].emit("error", err);

            assert.equal(e2.state, "fallback");
            assert.equal(e2.clean, false);
            assert.equal(w2.isRepoWatcherClean(root), false);
            assert.ok(fakeErr.watchers.every((w) => w.closed));
            w2.closeAllWatchers();
        });
    });

    it("enforces monotonic watchEpoch race invariant: mid-rebuild edit prevents stale markRepoVerifiedClean", async () => {
        await withTempDirAsync("plexer-watch-epoch-", async (root) => {
            mkdirSync(join(root, "src"), { recursive: true });
            const dbPath = seedFakeSqlite(root);
            const graph = { nodes: [{ kind: "file", path: "src/a.js" }] };

            const fake = makeFakeWatcherFactory();
            const invalidated = [];
            const debounced = [];
            const watcher = createWorkspaceWatcher({
                watchFn: fake.watchFn,
                debounceMs: 25,
                onInvalidate: (r) => invalidated.push(r),
                onDebouncedDirty: (r) => debounced.push(r),
            });

            watcher.syncRepoWatch(root, graph);
            const epochBefore = watcher.getWatchEpoch(root);
            assert.equal(epochBefore, 0);

            // Simulate concurrent file edit arriving mid-probe / mid-rebuild
            const srcWatcher = fake.watchers.find((w) => resolve(w.dir) === resolve(root, "src"));
            assert.ok(srcWatcher);
            srcWatcher.emitFs("change", "a.js");

            assert.equal(watcher.getWatchEpoch(root), 1);
            assert.equal(invalidated.length, 1);

            // Stale verifier tries to mark clean using old epochBefore (0) -> MUST be rejected!
            const markedStale = watcher.markRepoVerifiedClean(root, epochBefore, graph);
            assert.equal(markedStale, false);
            assert.equal(watcher.isRepoWatcherClean(root), false);
            assert.equal(watcher.isFileInCleanWatchedRepo(join(root, "src", "a.js")), false);

            // Debounced refresh must still fire for the concurrent edit
            await new Promise((r) => setTimeout(r, 60));
            assert.ok(debounced.length >= 1);

            // Now verify clean with the current epoch (1) -> succeeds!
            const epochNow = watcher.getWatchEpoch(root);
            assert.equal(watcher.markRepoVerifiedClean(root, epochNow, graph), true);
            assert.equal(watcher.isRepoWatcherClean(root), true);
            assert.equal(watcher.isFileInCleanWatchedRepo(join(root, "src", "a.js")), true);

            // External CLI plexer build touching index.sqlite invalidates clean status immediately
            writeFileSync(dbPath, "sqlite-placeholder-v2-external-build");
            const later = new Date(Date.now() + 5000);
            utimesSync(dbPath, later, later);
            assert.equal(watcher.isRepoWatcherClean(root), false);

            watcher.closeAllWatchers();
        });
    });

    it("watches worktree .git dir via gitdir pointer, filters to git metadata files, and ignores lock files", () => {
        assert.equal(DEBOUNCE_MS, 150);
        withTempDir("plexer-watch-gitwt-", (base) => {
            const repo = join(base, "wt-repo");
            const realGitDir = join(base, "real-git-dir");
            mkdirSync(join(repo, "src"), { recursive: true });
            mkdirSync(join(realGitDir, "refs", "heads"), { recursive: true });
            writeFileSync(join(repo, ".git"), `gitdir: ${realGitDir}\n`);
            seedFakeSqlite(repo);

            const fake = makeFakeWatcherFactory();
            const watcher = createWorkspaceWatcher({ watchFn: fake.watchFn });
            const graph = { nodes: [{ kind: "file", path: "src/a.js" }] };
            watcher.syncRepoWatch(repo, graph);
            assert.equal(watcher.markRepoVerifiedClean(repo, 0, graph), true);

            const gitWatcher = fake.watchers.find((w) => resolve(w.dir) === resolve(realGitDir));
            assert.ok(gitWatcher, "expected gitdir watcher for worktree");

            // Noisy lock file & objects events must NOT dirty repo
            gitWatcher.emitFs("change", "index.lock");
            gitWatcher.emitFs("change", "objects");
            assert.equal(watcher.isRepoWatcherClean(repo), true);

            // Real HEAD / index event MUST immediately dirty repo
            gitWatcher.emitFs("change", "HEAD");
            assert.equal(watcher.isRepoWatcherClean(repo), false);
            assert.equal(watcher.getWatchEpoch(repo), 1);

            watcher.closeAllWatchers();
        });
    });
});

describe("plexerd live end-to-end watcher + RAM cache integration", () => {
    it("rechecks the graph on back-to-back requests when watching is disabled", async (t) => {
        const previous = process.env.PLEXER_NO_WATCH;
        t.after(() => {
            if (previous === undefined) delete process.env.PLEXER_NO_WATCH;
            else process.env.PLEXER_NO_WATCH = previous;
        });
        process.env.PLEXER_NO_WATCH = "1";
        await withTempDirAsync("plexer-unwatched-", async (repo) => {
            const file = join(repo, "calc.js");
            writeFileSync(file, "export function addNumbers(a, b) { return a + b; }\n");
            await buildGraph(repo, { force: true });
            const socketPath = process.platform === "win32"
                ? `\\\\.\\pipe\\plexer-unwatched-${process.pid}-${Date.now()}`
                : makeShortSocketDir(t, { prefix: "pxuw-", sockName: "d.sock" }).sockPath;
            const daemon = await startDaemon({ socketPath, idleTimeoutMs: 60_000, codeStamp: "unwatched" });
            const query = () => sendDaemonRpc(socketPath, {
                type: "cli", argv: ["skeleton", "calc.js"], cwd: repo, codeStamp: "unwatched", close: true,
            }, { timeoutMs: 8000 });
            try {
                assert.match((await query()).stdout, /addNumbers/);
                writeFileSync(file, "export function calculateNewTotal(a, b) { return a + b; }\n");
                assert.match((await query()).stdout, /calculateNewTotal/);
            } finally {
                await daemon.close();
            }
        });
    });

    it("defers daemon watchers for local prompts until code context is needed", async (t) => {
        await withTempDirAsync("plexer-lazy-hook-", async (repo) => {
            writeFileSync(join(repo, "billing.json"), '{"count":1}');
            writeFileSync(join(repo, "billing.js"), "export function invoiceTotal(x) { return x * 2; }\n");
            await buildGraph(repo, { force: true });
            const socketPath = process.platform === "win32"
                ? `\\\\.\\pipe\\plexer-local-${process.pid}-${Date.now()}`
                : makeShortSocketDir(t, { prefix: "pxlh-", sockName: "h.sock" }).sockPath;
            const daemon = await startDaemon({ socketPath, idleTimeoutMs: 15000 });
            try {
                const ask = (event, prompt) => sendDaemonRpc(socketPath, {
                    type: "hook", event, input: { cwd: repo, workspacePaths: [repo], prompt,
                        session_id: repo + event, conversationId: repo + event },
                }, { timeoutMs: 8000 });
                for (const event of ["prompt", "agy-pre-invocation"]) {
                    const result = await ask(event, "Change count to 2 in billing.json.");
                    assert.equal(result.ok, true);
                    assert.deepEqual(JSON.parse(result.stdout || "{}"), {});
                    assert.equal(daemon.getWatcherStats().activeRepos, 0);
                }
                const code = await ask("prompt", "Explain invoiceTotal in billing.js.");
                assert.match(code.stdout, /invoiceTotal/);
                assert.equal(daemon.getWatcherStats().activeRepos, 1);
            } finally {
                await daemon.close();
            }
        });
    });

    it("hits O(1) watcher-clean check & zero-stat read cache, evicts on disk edit, auto-rebuilds, and closes cleanly", async (t) => {
        await withTempDirAsync("plexer-daemon-watch-e2e-", async (base) => {
            const repo = join(base, "app");
            mkdirSync(join(repo, "src"), { recursive: true });
            const aFile = join(repo, "src", "math.js");
            const bFile = join(repo, "src", "main.js");
            writeFileSync(aFile, "export function addNumbers(a, b) {\n    return a + b;\n}\n");
            writeFileSync(bFile, "import { addNumbers } from './math.js';\nexport function runCalc() {\n    return addNumbers(2, 3);\n}\n");
            await buildGraph(repo, { force: true });

            const sockPath = process.platform === "win32"
                ? `\\\\.\\pipe\\plexer-watch-e2e-${process.pid}-${Date.now()}`
                : makeShortSocketDir(t, { prefix: "pxwe-", sockName: "p.sock" }).sockPath;

            clearReadCache();
            resetReadCacheStats();

            const daemon = await startDaemon({ socketPath: sockPath, idleTimeoutMs: 60_000, codeStamp: "watch-e2e-v1" });
            const rpc = (argv) => sendDaemonRpc(sockPath, {
                type: "cli", argv, cwd: repo, codeStamp: "watch-e2e-v1", close: true,
            }, { timeoutMs: 8000 });

            try {
                const cacheRequest = { repoRoot: repo, cmd: "npm test" };
                const cachedTest = () => sendDaemonRpc(sockPath, { ...cacheRequest, type: "exec_cache_get" });
                const firstRequest = await cachedTest();
                assert.ok(firstRequest.stamp, "an exec-only client must start watching before its first command");
                assert.equal(daemon.getWatcherStats().activeRepos, 1);

                // 1. Cold check warms watcher & verifies repo clean
                const check1 = await rpc(["check"]);
                assert.equal(check1.ok, true, `cold check failed: ${check1.stderr}`);
                assert.match(check1.stdout, /graph check: OK/);

                // 2. Warm check MUST hit watcher-clean O(1) path
                const hitsBefore = daemon.getWatcherStats().cleanHits;
                const check2 = await rpc(["check"]);
                assert.equal(check2.ok, true);
                assert.match(check2.stdout, /graph check: OK/);
                assert.ok(daemon.getWatcherStats().cleanHits > hitsBefore, "expected warm check to hit O(1) watcher-clean path");

                // 3. Cold read populates RAM cache; warm read hits zero-stat cache
                const read1 = await rpc(["read", "src/math.js:L1-L3", "--full"]);
                assert.equal(read1.ok, true);
                assert.match(read1.stdout, /addNumbers/);

                const zeroHitsBefore = getReadCacheStats().zeroStatHits;
                const read2 = await rpc(["read", "src/math.js:L1-L3", "--full"]);
                assert.equal(read2.ok, true);
                assert.match(read2.stdout, /addNumbers/);
                assert.ok(getReadCacheStats().zeroStatHits > zeroHitsBefore, "expected warm read to hit zero-stat RAM cache");

                const { stamp } = await cachedTest();
                const storeResult = () => sendDaemonRpc(sockPath, { ...cacheRequest, type: "exec_cache_set", expectedStamp: stamp, value: { text: "pass" } });
                await storeResult();
                assert.equal((await cachedTest()).hit?.text, "pass");

                // 4. Edit file on disk -> RAM cache evicts immediately & debounced background rebuild fires
                writeFileSync(
                    aFile,
                    "export function addNumbers(a, b) {\n    return a + b + 100;\n}\nexport function multiplyNumbers(a, b) {\n    return a * b;\n}\n",
                );

                // Brief yield for OS fs.watch event delivery (typically <20ms)
                await new Promise((r) => setTimeout(r, 60));
                assert.equal((await cachedTest()).hit, null, "an external edit must evict cached test output before rebuild");
                await storeResult();
                assert.equal((await cachedTest()).hit, null, "a result started before the edit must stay uncached");

                // Read MUST immediately return updated content (zero stale reads!)
                const readAfter = await rpc(["read", "src/math.js:L1-L6", "--full"]);
                assert.equal(readAfter.ok, true);
                assert.match(readAfter.stdout, /return a \+ b \+ 100/);
                assert.match(readAfter.stdout, /multiplyNumbers/);

                // Wait for debounced (150ms) background rebuild to finish indexing multiplyNumbers
                let synced = false;
                const deadline = Date.now() + 3000;
                while (Date.now() < deadline) {
                    const skel = await rpc(["skeleton", "src/math.js", "--no-refresh"]);
                    if (skel.ok && skel.stdout.includes("multiplyNumbers")) {
                        synced = true;
                        break;
                    }
                    await new Promise((r) => setTimeout(r, 50));
                }
                assert.equal(synced, true, "expected debounced background rebuild to index multiplyNumbers");

                // Post-rebuild check MUST be OK again
                const checkAfter = await rpc(["check"]);
                assert.equal(checkAfter.ok, true, `post-rebuild check failed: ${checkAfter.stdout} ${checkAfter.stderr}`);
                assert.match(checkAfter.stdout, /graph check: OK/);
            } finally {
                await daemon.close();
            }

            const statsAfterClose = daemon.getWatcherStats();
            assert.equal(statsAfterClose.closed, true);
            assert.equal(statsAfterClose.totalDirWatchers, 0);
            assert.equal(statsAfterClose.totalGitWatchers, 0);
        });
    });
});
