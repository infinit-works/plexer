import "../helpers/surface-helpers.js";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { loadGraphCached, pruneStaleWiringJson } from "../../src/context/graph-store.js";
import { startDaemon } from "../../src/daemon/plexerd.js";
import { AST_CAS_LIMITS, AST_CAS_TTL_MS } from "../../src/graph/ast-cas.js";
import { buildGraph } from "../../src/graph/build.js";
import {
    computeHealthCasKey,
    HEALTH_CAS_LIMITS,
    HEALTH_CAS_TTL_MS,
    pruneHealthCas,
    readHealthCasEntry,
    writeHealthCasEntry,
} from "../../src/health/health-cas.js";
import {
    addGraphLearning,
    hasGraphLearnings,
    invalidateLearningsCache,
    listGraphLearnings,
    queryMatchingLearnings,
    removeGraphLearning,
} from "../../src/storage/learnings.js";
import {
    checkpointSqlitePath,
    closeSqliteStores,
    openSqliteStore,
    pruneOrphanedWorktrees,
    sqliteStorePath,
} from "../../src/storage/sqlite-store.js";
import { pruneCasDirectory, readShardedCasJson, writeShardedCasJson } from "../../src/util/cas.js";
import { captureRunCli } from "../helpers/cli.js";
import { makeShortSocketDir, makeTempDir, withEnv } from "../helpers/surface-helpers.js";

const wiringPath = (outDir) => join(outDir, ".graph", "wiring.json");

function git(cwd, args) {
    return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

function initGitRepo(dir) {
    git(dir, ["init", "-q"]);
    git(dir, ["config", "user.email", "test@example.com"]);
    git(dir, ["config", "user.name", "Test User"]);
    git(dir, ["add", "."]);
    git(dir, ["commit", "-q", "-m", "init"]);
}

function walSize(outDir) {
    const wal = `${sqliteStorePath(outDir)}-wal`;
    return existsSync(wal) ? statSync(wal).size : 0;
}

describe("Wave 6A Track 1B: Storage hygiene (WAL truncate, wiring.json, CAS caps, worktree GC, learnings cache)", () => {
    it("truncates SQLite WAL to 0 B after buildGraph, closeSqliteStores, and checkpointSqlitePath", async (t) => {
        const repo = makeTempDir(t, "w6a-wal-");
        mkdirSync(join(repo, "src"), { recursive: true });
        for (let i = 0; i < 15; i++) {
            writeFileSync(
                join(repo, "src", `mod${i}.js`),
                `export function compute${i}(x) { return x + ${i}; }\n`,
                "utf8",
            );
        }
        await buildGraph(repo, { force: true });
        const outDir = join(repo, "plexer");
        assert.equal(walSize(outDir), 0, "WAL must be truncated after buildGraph");

        // Force a non-zero WAL via raw uncommitted-checkpoint write, then checkpointSqlitePath truncates it
        const store = openSqliteStore(outDir);
        const bigBlob = "x".repeat(64 * 1024);
        store.db.prepare("INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)").run("w6a_wal_probe", bigBlob);
        assert.ok(walSize(outDir) > 0, "expected WAL to grow after raw write");
        const ck = checkpointSqlitePath(outDir, "TRUNCATE");
        assert.equal(ck.checkpointed, true);
        assert.equal(walSize(outDir), 0, "WAL must be 0 B after checkpointSqlitePath");
        closeSqliteStores();
        assert.equal(walSize(outDir), 0, "WAL must stay 0 B after closeSqliteStores");
    });

    it("stops writing redundant wiring.json on SQLite builds, removes stale copies, and preserves read-only fallback", async (t) => {
        const repo = makeTempDir(t, "w6a-wiring-");
        mkdirSync(join(repo, "src"), { recursive: true });
        writeFileSync(join(repo, "src", "engine.js"), "export function startEngine() { return 1; }\n", "utf8");
        await buildGraph(repo, { force: true });
        t.after(() => closeSqliteStores());

        const outDir = join(repo, "plexer");
        const wiring = wiringPath(outDir);
        assert.equal(existsSync(wiring), false, "default SQLite build must not write wiring.json");

        // Explicit --export-wiring writes wiring.json
        await buildGraph(repo, { force: true, exportWiring: true });
        assert.equal(existsSync(wiring), true, "explicit exportWiring must write wiring.json");

        // Subsequent default build removes stale wiring.json
        writeFileSync(join(repo, "src", "engine.js"), "export function startEngine() { return 2; }\n", "utf8");
        await buildGraph(repo);
        assert.equal(existsSync(wiring), false, "fresh SQLite write must remove stale wiring.json");

        // pruneStaleWiringJson helper removes stale wiring.json when SQLite graph exists
        mkdirSync(join(outDir, ".graph"), { recursive: true });
        writeFileSync(wiring, '{"meta":{},"nodes":[],"edges":[]}', "utf8");
        const pruned = pruneStaleWiringJson(outDir);
        assert.equal(pruned.removed, true);
        assert.equal(existsSync(wiring), false);

        // Read-only legacy fallback: repo with ONLY wiring.json and no index.sqlite still loads
        const legacyRepo = makeTempDir(t, "w6a-legacy-wiring-");
        const legacyOut = join(legacyRepo, "plexer");
        mkdirSync(join(legacyOut, ".graph"), { recursive: true });
        writeFileSync(
            wiringPath(legacyOut),
            JSON.stringify({
                meta: { version: 1, nodeCount: 1, edgeCount: 0, languages: ["javascript"] },
                nodes: [
                    { id: "src/old.js#legacyFn", path: "src/old.js", kind: "function", name: "legacyFn", span: "1-1" },
                ],
                edges: [],
            }),
            "utf8",
        );
        const loaded = loadGraphCached(legacyOut);
        assert.ok(
            loaded?.nodes?.some((n) => n.name === "legacyFn"),
            "legacy wiring.json fallback must load",
        );
    });

    it("enforces hard ast-cas byte/entry caps regardless of key[2] and even when shards have <= 2 entries", (t) => {
        const casDir = makeTempDir(t, "w6a-ast-cas-");
        const limits = { maxBytes: 4096, maxEntries: 40, maxEntryBytes: 2048, maxAgeMs: AST_CAS_TTL_MS };
        // Every key has key[2] === "f" (NEVER "0") and 1 entry per shard across 16 shards -> ~16 KB raw
        const payload = { blob: "a".repeat(900) };
        const now = Date.now();
        for (let i = 0; i < 16; i++) {
            const prefix = i.toString(16).padStart(2, "0");
            const key = `${prefix}f${String(i).padStart(4, "0")}`;
            assert.equal(
                writeShardedCasJson(casDir, key, () => payload, limits),
                true,
            );
            const fp = join(casDir, prefix, `${key}.json`);
            if (existsSync(fp)) {
                const ts = new Date(now - (20 - i) * 1000);
                utimesSync(fp, ts, ts);
            }
        }
        const afterWrites = pruneCasDirectory(casDir, limits);
        assert.ok(
            afterWrites.remainingBytes <= limits.maxBytes,
            `expected <= ${limits.maxBytes}, got ${afterWrites.remainingBytes}`,
        );

        // Drop raw oversized single-entry shards on disk and verify pruneCasDirectory evicts them down to cap
        for (let i = 0; i < 8; i++) {
            const prefix = (0x80 + i).toString(16).padStart(2, "0");
            const shardDir = join(casDir, prefix);
            mkdirSync(shardDir, { recursive: true });
            const fp = join(shardDir, `${prefix}f900${i}.json`);
            writeFileSync(fp, JSON.stringify({ blob: "b".repeat(1200) }), "utf8");
            const ts = new Date(now - (100 - i) * 1000);
            utimesSync(fp, ts, ts);
        }
        const swept = pruneCasDirectory(casDir, limits);
        assert.ok(swept.pruned > 0, "expected oversized single-entry shards to be evicted");
        assert.ok(
            swept.remainingBytes <= limits.maxBytes,
            `expected <= ${limits.maxBytes}, got ${swept.remainingBytes}`,
        );

        // Also verify oversized single entry (> maxEntryBytes) is rejected cleanly
        assert.equal(
            writeShardedCasJson(casDir, "eef9999", () => ({ blob: "z".repeat(4096) }), limits),
            false,
        );
        assert.equal(AST_CAS_LIMITS.maxBytes, 128 * 1024 * 1024);
    });

    it("enforces 14-day TTL and count/byte pruning in health-cas", (t) => {
        const casDir = makeTempDir(t, "w6a-health-cas-");
        assert.equal(HEALTH_CAS_TTL_MS, 14 * 24 * 60 * 60 * 1000);
        assert.ok(HEALTH_CAS_LIMITS.maxBytes <= 64 * 1024 * 1024);
        const oldEntry = {
            version: "v1",
            relPath: "src/old.js",
            zone: "src",
            robloxActive: false,
            contentHash: "a".repeat(32),
            casDir,
        };
        const sweepEntry = {
            version: "v1",
            relPath: "src/sweep.js",
            zone: "src",
            robloxActive: false,
            contentHash: "c".repeat(32),
            casDir,
        };
        const freshEntry = {
            version: "v1",
            relPath: "src/fresh.js",
            zone: "src",
            robloxActive: false,
            contentHash: "b".repeat(32),
            casDir,
        };
        assert.equal(writeHealthCasEntry({ ...oldEntry, findings: [{ file: "src/old.js", kind: "dead" }] }), true);
        assert.equal(writeHealthCasEntry({ ...sweepEntry, findings: [{ file: "src/sweep.js", kind: "dead" }] }), true);
        assert.equal(writeHealthCasEntry({ ...freshEntry, findings: [{ file: "src/fresh.js", kind: "ok" }] }), true);

        const oldKey = computeHealthCasKey(oldEntry);
        const sweepKey = computeHealthCasKey(sweepEntry);
        const oldFile = join(casDir, oldKey.slice(0, 2), `${oldKey}.json`);
        const sweepFile = join(casDir, sweepKey.slice(0, 2), `${sweepKey}.json`);
        const expiredTime = new Date(Date.now() - HEALTH_CAS_TTL_MS - 60_000);
        utimesSync(oldFile, expiredTime, expiredTime);
        utimesSync(sweepFile, expiredTime, expiredTime);

        // Expired entry returns null on read; fresh entry reads cleanly
        assert.equal(readHealthCasEntry(oldEntry), null);
        assert.equal(readHealthCasEntry(freshEntry)?.findings?.[0]?.kind, "ok");

        // pruneHealthCas deletes unread expired files on disk while retaining fresh ones
        assert.equal(existsSync(sweepFile), true);
        const res = pruneHealthCas(casDir);
        assert.ok(res.pruned >= 1, `expected >=1 expired health-cas file pruned: ${JSON.stringify(res)}`);
        assert.equal(existsSync(sweepFile), false);
        assert.equal(readHealthCasEntry(freshEntry)?.findings?.[0]?.kind, "ok");
    });

    it("prunes orphaned worktree plexer/ dirs safely via pruneOrphanedWorktrees and plexer gc without touching live DBs", async (t) => {
        const root = makeTempDir(t, "w6a-wt-gc-");
        mkdirSync(join(root, "src"), { recursive: true });
        writeFileSync(join(root, "src", "main.js"), "export function mainEntry() { return 1; }\n", "utf8");
        initGitRepo(root);
        await buildGraph(root, { force: true });

        // Create a real live linked git worktree + index it
        const liveWt = join(root, ".claude", "worktrees", "live-wt");
        mkdirSync(join(root, ".claude", "worktrees"), { recursive: true });
        git(root, ["worktree", "add", "-q", "-b", "wt-live", liveWt]);
        writeFileSync(join(liveWt, "src", "main.js"), "export function mainEntry() { return 2; }\n", "utf8");
        await buildGraph(liveWt, { force: true, exportWiring: true });

        // Create an orphaned worktree folder (no valid .git file, just leftover plexer/ cache)
        const orphanWt = join(root, ".claude", "worktrees", "dead-wt");
        mkdirSync(join(orphanWt, "plexer", ".cache"), { recursive: true });
        writeFileSync(join(orphanWt, "plexer", ".cache", "index.sqlite"), "orphan-bytes".repeat(500), "utf8");
        writeFileSync(join(orphanWt, ".git"), "gitdir: /nonexistent/path/worktrees/dead-wt\n", "utf8");

        t.after(() => {
            closeSqliteStores();
            try {
                git(root, ["worktree", "remove", "--force", liveWt]);
            } catch {
                /* best-effort */
            }
        });

        // Dry run reports orphan without deleting it
        const dry = await captureRunCli(["gc", "--dry-run", "--json", "--no-cas"], root);
        assert.equal(dry.exitCode, 0, dry.stderr);
        const dryJson = JSON.parse(dry.stdout);
        assert.equal(dryJson.worktrees.prunedWorktrees.length, 1);
        assert.equal(existsSync(join(orphanWt, "plexer")), true, "dry-run must not delete orphan plexer/");

        // Live plexer gc removes orphan plexer/ and stale live wiring.json while keeping main + live DBs intact
        const live = await captureRunCli(["gc", "--json", "--no-cas"], root);
        assert.equal(live.exitCode, 0, live.stderr);
        const liveJson = JSON.parse(live.stdout);
        assert.equal(liveJson.worktrees.prunedWorktrees.length, 1);
        assert.equal(existsSync(join(orphanWt, "plexer")), false, "orphan plexer/ must be removed");
        assert.equal(
            existsSync(sqliteStorePath(join(root, "plexer"))),
            true,
            "main repo index.sqlite must stay intact",
        );
        assert.equal(
            existsSync(sqliteStorePath(join(liveWt, "plexer"))),
            true,
            "live worktree index.sqlite must stay intact",
        );
        assert.equal(existsSync(wiringPath(join(liveWt, "plexer"))), false, "stale live worktree wiring.json pruned");

        // Direct API check on clean state is a safe no-op
        const second = pruneOrphanedWorktrees(root);
        assert.equal(second.prunedWorktrees.length, 0);
        assert.ok(readdirSync(join(liveWt, "plexer", ".cache")).includes("index.sqlite"));
    });

    it("caches empty graph_learnings state for zero-cost short-circuit and invalidates immediately on writes", async (t) => {
        const repo = makeTempDir(t, "w6a-learn-");
        mkdirSync(join(repo, "src"), { recursive: true });
        writeFileSync(
            join(repo, "src", "auth.js"),
            "export function verifySession(tok) { return Boolean(tok); }\n",
            "utf8",
        );
        await buildGraph(repo, { force: true });
        t.after(() => closeSqliteStores());

        const outDir = join(repo, "plexer");
        invalidateLearningsCache(outDir);

        // First call observes empty table and populates empty cache
        assert.equal(hasGraphLearnings(outDir), false);
        assert.deepEqual(listGraphLearnings(outDir), []);
        assert.deepEqual(queryMatchingLearnings(outDir, { files: ["src/auth.js"] }), []);

        // Verify cached empty path returns immediately without touching SQLite when DB signature is unchanged
        const store = openSqliteStore(outDir);
        const origPrepare = store.db.prepare.bind(store.db);
        let queriesRun = 0;
        store.db.prepare = (...args) => {
            queriesRun += 1;
            return origPrepare(...args);
        };
        try {
            assert.equal(hasGraphLearnings(outDir), false);
            assert.deepEqual(listGraphLearnings(outDir), []);
            assert.deepEqual(queryMatchingLearnings(outDir, { files: ["src/auth.js"] }), []);
            assert.equal(queriesRun, 0, `expected 0 SQLite queries on cached empty learnings, ran ${queriesRun}`);
        } finally {
            store.db.prepare = origPrepare;
        }

        // Adding a learning invalidates cache immediately and returns it
        const added = addGraphLearning(outDir, {
            scopePath: "src/auth.js",
            symbol: "verifySession",
            kind: "invariant",
            note: "Always validate signature before checking expiry",
        });
        assert.equal(added.ok, true);
        assert.equal(hasGraphLearnings(outDir), true);
        assert.equal(listGraphLearnings(outDir).length, 1);
        assert.equal(queryMatchingLearnings(outDir, { files: ["src/auth.js"] }).length, 1);

        // Removing the last learning restores zero-cost short-circuit on subsequent checks
        assert.equal(removeGraphLearning(outDir, added.learning.id).removed, 1);
        assert.equal(hasGraphLearnings(outDir), false);

        // External write bypassing addGraphLearning still invalidates via DB file signature
        const rawStore = openSqliteStore(outDir);
        rawStore.db
            .prepare(
                "INSERT INTO graph_learnings (scope_path, symbol, kind, note, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
            )
            .run("src/auth.js", "verifySession", "gotcha", "External note", 1, 1);
        assert.equal(hasGraphLearnings(outDir), true, "external write must invalidate empty learnings cache");
        assert.equal(listGraphLearnings(outDir).length, 1);
    });

    it("checkpoints WAL on daemon close cleanly", async (t) => {
        const repo = makeTempDir(t, "w6a-daemon-wal-");
        mkdirSync(join(repo, "src"), { recursive: true });
        writeFileSync(join(repo, "src", "item.js"), "export const item = 1;\n", "utf8");
        await buildGraph(repo, { graphOnly: true });

        const sockDir = makeShortSocketDir(t, "w6a-dw-");
        const socketPath = join(sockDir, "d.sock");
        const daemon = await startDaemon({ socketPath, inProcessRefresh: true });
        const store = openSqliteStore(join(repo, "plexer"));
        store.db
            .prepare("INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)")
            .run("w6a_daemon_probe", "y".repeat(32768));
        assert.ok(walSize(join(repo, "plexer")) > 0);
        await daemon.close();
        closeSqliteStores();
        assert.equal(walSize(join(repo, "plexer")), 0, "daemon close must checkpoint WAL to 0 B");
    });

    it("readShardedCasJson expires entries older than maxAgeMs", (t) => {
        const dir = makeTempDir(t, "w6a-cas-ttl-");
        const key = "ab1234";
        writeShardedCasJson(dir, key, () => ({ ok: true }), { maxBytes: 1024 * 1024, maxEntries: 100 });
        const fp = join(dir, "ab", `${key}.json`);
        const stale = new Date(Date.now() - 20 * 24 * 60 * 60 * 1000);
        utimesSync(fp, stale, stale);
        assert.equal(readShardedCasJson(dir, key, { maxAgeMs: 14 * 24 * 60 * 60 * 1000 }), null);
    });

    it("never deletes shared absolute PLEXER_DIR DB, honors relative gitdir, and never creates DB for stray -wal", async (t) => {
        // 1. Stray -wal without index.sqlite must not create an empty DB
        const strayDir = makeTempDir(t, "w6a-stray-wal-");
        mkdirSync(join(strayDir, ".cache"), { recursive: true });
        writeFileSync(`${sqliteStorePath(strayDir)}-wal`, "stray-wal-bytes", "utf8");
        const ckStray = checkpointSqlitePath(strayDir, "TRUNCATE");
        assert.deepEqual(ckStray, { checkpointed: false, reclaimedBytes: 0 });
        assert.equal(existsSync(sqliteStorePath(strayDir)), false, "must not create spurious empty index.sqlite");

        // 2. Absolute PLEXER_DIR + orphaned worktree must NOT delete active main DB
        const root = makeTempDir(t, "w6a-abs-plexer-");
        const sharedCtx = makeTempDir(t, "w6a-shared-ctx-");
        mkdirSync(join(root, "src"), { recursive: true });
        writeFileSync(join(root, "src", "app.js"), "export const appVal = 42;\n", "utf8");
        initGitRepo(root);

        // Create a live worktree using git 2.48+ style relative gitdir
        const relLiveWt = join(root, ".claude", "worktrees", "rel-live");
        mkdirSync(join(root, ".claude", "worktrees"), { recursive: true });
        git(root, ["worktree", "add", "-q", "-b", "wt-rel-live", relLiveWt]);
        writeFileSync(join(relLiveWt, "src", "app.js"), "export const appVal = 43;\n", "utf8");
        await buildGraph(relLiveWt, { force: true });
        const metaGitdir = join(root, ".git", "worktrees", "rel-live", "gitdir");
        writeFileSync(metaGitdir, "../../../.claude/worktrees/rel-live/.git\n", "utf8");

        // Create an orphaned worktree with its own stale local plexer/ dir
        const orphanWt = join(root, ".claude", "worktrees", "orphan-abs");
        mkdirSync(join(orphanWt, "plexer", ".cache"), { recursive: true });
        writeFileSync(join(orphanWt, "plexer", ".cache", "index.sqlite"), "orphan".repeat(200), "utf8");

        t.after(() => {
            closeSqliteStores();
            try {
                git(root, ["worktree", "remove", "--force", relLiveWt]);
            } catch {
                /* best-effort */
            }
        });

        await withEnv({ PLEXER_DIR: sharedCtx }, async () => {
            await buildGraph(root, { force: true });
            assert.equal(existsSync(sqliteStorePath(sharedCtx)), true, "shared PLEXER_DIR DB must exist before GC");

            const gcRes = pruneOrphanedWorktrees(root);
            assert.equal(
                existsSync(sqliteStorePath(sharedCtx)),
                true,
                "absolute PLEXER_DIR active DB must NEVER be deleted by orphan GC",
            );
            assert.equal(
                existsSync(sqliteStorePath(join(relLiveWt, "plexer"))),
                true,
                "live worktree with relative gitdir must NEVER be deleted",
            );
            assert.equal(existsSync(join(orphanWt, "plexer")), false, "true local orphan plexer/ must be pruned");
            assert.equal(gcRes.prunedWorktrees.length, 1);
        });
    });
});
