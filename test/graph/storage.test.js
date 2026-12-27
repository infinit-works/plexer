import test, { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import {
    chmodSync,
    closeSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    openSync,
    readFileSync,
    rmSync,
    statSync,
    symlinkSync,
    unlinkSync,
    utimesSync,
    writeFileSync,
} from "node:fs";
import { join, relative, resolve } from "node:path";
import { tmpdir } from "node:os";
import { buildGraph, checkGraph, Plexer, resolveSymbol } from "../../src/index.js";
import { invalidateGraphCaches, loadGraphCached } from "../../src/context/graph-store.js";
import { statOf, isWithinRoot, SKIP_DIRS, walkDir } from "../../src/util/fs.js";
import {
    closeSqliteStores,
    computeNormalizedShingles,
    DatabaseSync,
    decodeSitesBlob,
    encodeSitesBlob,
    flushWiringJsonIfDirty,
    getHealthFindings,
    getLatestHealthRun,
    listFrictionEvents,
    openSqliteStore,
    prepareArrayStmt,
    prepareStmt,
    queryAstShingles,
    queryNodesByPathFromSqlite,
    readGraphFromSqlite,
    recordFrictionEvent,
    SQLITE_SCHEMA_VERSION,
    sqliteHasGraph,
    sqliteStorePath,
    writeGraphToSqlite,
} from "../../src/storage/sqlite-store.js";
import { acquireLockIn, releaseLockIn, sessionPath, writeSession } from "../../src/util/state.js";
import { analyzeGitHistoryUnified, queryCochangePartners, syncGitHistoryIndex } from "../../src/storage/git-history.js";
import { extractFile } from "../../src/graph/extract.js";
import { extractGeneric } from "../../src/graph/generic.js";
import { warmGrammars } from "../../src/graph/grammars.js";
import { normalizeLuauForParse } from "../../src/graph/luau/normalize.js";
import { enclosingDef, extractLeadingSummary } from "../../src/graph/extract/ast.js";
import { probeDrift, readFingerprint } from "../../src/graph/fingerprint.js";
import { readKnownFiles } from "../../src/graph/extract-cache.js";
import { extractorStamp } from "../../src/graph/extractor-stamp.js";
import { seedGraph } from "../../src/graph/seed.js";
import { federateCallers, federateExplore, federateGrep, writeWorkspace } from "../../src/workspace/workspace.js";
import { edgeOrder } from "../../src/storage/wiring-io.js";
import { createTempTracker, initGitCommit } from "../helpers/git-fixture.js";
import { warmAllGrammars } from "../helpers/grammars.js";
import { ensureFreshChildren, refreshNote } from "../../src/graph/refresh.js";
import { resolveEdges } from "../helpers/links.js";
import {
    CACHE_DIR,
    contextDirFor,
    isSensitivePath as isSensitivePathFromPaths,
    SENSITIVE_DIR_SEGMENTS,
    isSensitivePath as isSensitivePathFromSpans,
} from "../../src/util/paths.js";
import { pointersFor } from "../helpers/rank.js";
import { poolReadBlocksToBudget, readSpans } from "../../src/ask/read-spans.js";
import { buildSearchIndex } from "../../src/ask/build-index.js";
import * as contractFacts from "../../src/graph/contract-facts.js";
import { grepGraph } from "../../src/search/grep.js";
import { prepareWorktreeDeltaIndex } from "../../src/storage/worktree.js";
import * as worktreeMod from "../../src/storage/worktree.js";
import { analyzeGitHistory, untouchedCoChanges } from "../../src/util/git-history.js";
import { recordShownSource } from "../../src/util/spans.js";
import { dirLabel, moduleIndex, parentDir, shortLabel } from "../../src/blast/modules.js";
import { linkTestsForGraph } from "../../src/context/test-links.js";
import { writeCards, writeIndex } from "../../src/graph/cards.js";

describe("graph storage: locks, sessions, git history, schema and lock handoff", () => {
    const { makeTempDir, cleanup } = createTempTracker("plexer-storage-");

    after(() => {
        closeSqliteStores();
        invalidateGraphCaches();
        cleanup();
    });

    describe("storage, state, context caches, dirty cone, refresh, extractors and workspace dispatch", () => {
        it("auto-rebuilds older DBs cleanly, omits eager wiring.json, persists sites/confidence/embeddings, and enforces LRU caps", async () => {
            assert.ok(SQLITE_SCHEMA_VERSION >= 5);
            const dirs = [];
            const stores = [];
            for (let i = 0; i < 15; i++) {
                const outDir = makeTempDir(`sqlite-lru-${i}-`);
                dirs.push(outDir);
                const store = openSqliteStore(outDir, { create: true });
                assert.equal(store.closed, false);
                stores.push(store);
            }

            // Opening 15 stores should have evicted and closed the earliest 3 (openStores capped at 12)
            assert.equal(stores[0].closed, true);
            assert.equal(stores[1].closed, true);
            assert.equal(stores[2].closed, true);
            assert.equal(stores[14].closed, false);

            // Older schemas are dropped and recreated on open
            for (const legacyVer of ["1", "2", "3", "7"]) {
                const upgradeDir = makeTempDir(`sqlite-v${legacyVer}-upgrade-`);
                mkdirSync(join(upgradeDir, ".cache"), { recursive: true });
                const oldPath = sqliteStorePath(upgradeDir);
                const rawDb = new DatabaseSync(oldPath);
                rawDb.exec(
                    `CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);` +
                        `CREATE TABLE graph_edges (source TEXT NOT NULL, target TEXT NOT NULL, relation TEXT NOT NULL, confidence TEXT, weight REAL, data_json TEXT, PRIMARY KEY (source, target, relation));` +
                        `CREATE TABLE ask_embeddings (node_id TEXT PRIMARY KEY, vector BLOB NOT NULL);` +
                        `INSERT INTO meta VALUES ('schema_version', '${legacyVer}'), ('stale_key', 'old');` +
                        `INSERT INTO ask_embeddings VALUES ('a', zeroblob(1000000));`,
                );
                rawDb.close();

                const upgraded = openSqliteStore(upgradeDir, { create: true });
                const verRow = prepareStmt(upgraded, "SELECT value FROM meta WHERE key = 'schema_version'").get();
                const staleRow = prepareStmt(upgraded, "SELECT value FROM meta WHERE key = 'stale_key'").get();
                assert.equal(verRow?.value, String(SQLITE_SCHEMA_VERSION), `schema v${legacyVer} must auto-upgrade`);
                assert.equal(staleRow, undefined, `stale metadata from v${legacyVer} must be wiped on rebuild`);

                const edgeCols = upgraded.db
                    .prepare("PRAGMA table_info(graph_edges)")
                    .all()
                    .map((c) => c.name);
                assert.ok(edgeCols.includes("sites_blob"), "v4 graph_edges must include sites_blob");
                assert.equal(
                    prepareStmt(upgraded, "SELECT name FROM sqlite_master WHERE name = 'ask_embeddings'").get(),
                    undefined,
                    "vectors of the removed semantic search must be dropped",
                );
                assert.ok(
                    upgraded.db.prepare("PRAGMA page_count").get().page_count < 100,
                    "the file gives back the space of the old tables",
                );
            }

            // Verify full buildGraph auto-rebuilds a repo containing a legacy v3 index.sqlite without crashing
            const staleV3Repo = makeTempDir("repo-v3-auto-rebuild-");
            mkdirSync(join(staleV3Repo, "src"), { recursive: true });
            writeFileSync(
                join(staleV3Repo, "src", "entry.ts"),
                "export function helper() { return 1; }\nexport function main() { return helper(); }\n",
            );
            initGitCommit(staleV3Repo);
            mkdirSync(join(staleV3Repo, "plexer", ".cache"), { recursive: true });
            const staleDb = new DatabaseSync(sqliteStorePath(join(staleV3Repo, "plexer")));
            staleDb.exec(
                "CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);" +
                    "CREATE TABLE graph_nodes (id TEXT PRIMARY KEY, name TEXT, kind TEXT, path TEXT, span TEXT, sig TEXT, lang TEXT, exported INTEGER, origin TEXT, summary TEXT, data_json TEXT);" +
                    "CREATE TABLE graph_edges (source TEXT NOT NULL, target TEXT NOT NULL, relation TEXT NOT NULL, confidence TEXT, weight REAL, data_json TEXT, PRIMARY KEY (source, target, relation));" +
                    "INSERT INTO meta VALUES ('schema_version', '3'), ('config_hash', 'legacy');",
            );
            staleDb.close();

            const rebuilt = await buildGraph(staleV3Repo);
            assert.ok(rebuilt.nodes >= 3 && rebuilt.edges >= 1, "v3->v4 auto-rebuild must rebuild full graph cleanly");
            assert.equal(
                existsSync(join(staleV3Repo, "plexer", ".graph", "wiring.json")),
                false,
                "default build must not emit .graph/wiring.json",
            );
            assert.equal(
                flushWiringJsonIfDirty(join(staleV3Repo, "plexer")),
                true,
                "flushWiringJsonIfDirty must materialize dirty wiring.json",
            );
            assert.equal(existsSync(join(staleV3Repo, "plexer", ".graph", "wiring.json")), true);
            assert.equal(
                flushWiringJsonIfDirty(join(staleV3Repo, "plexer")),
                false,
                "flushWiringJsonIfDirty is a no-op once clean",
            );

            // Verify v4 richer edge fields (sites, confidence defaults, all 11 relations) and targeted queries
            const v4Dir = makeTempDir("sqlite-v4-features-");
            const v4Store = openSqliteStore(v4Dir, { create: true });
            const sampleGraph = {
                meta: { version: 1, languages: ["typescript"] },
                nodes: [
                    { id: "src/a.ts", name: "a.ts", kind: "file", path: "src/a.ts", span: "L1-L20", exported: true },
                    {
                        id: "src/a.ts#Caller",
                        name: "Caller",
                        kind: "function",
                        path: "src/a.ts",
                        span: "L5-L18",
                        exported: true,
                    },
                    { id: "src/b.ts", name: "b.ts", kind: "file", path: "src/b.ts", span: "L1-L10", exported: true },
                    {
                        id: "src/b.ts#Callee",
                        name: "Callee",
                        kind: "function",
                        path: "src/b.ts",
                        span: "L2-L8",
                        exported: true,
                    },
                ],
                edges: [
                    {
                        source: "src/a.ts#Caller",
                        target: "src/b.ts#Callee",
                        relation: "calls",
                        confidence: "extracted",
                        sites: [6, 12, 17],
                    },
                    { source: "src/a.ts", target: "src/b.ts", relation: "imports", sites: [1] },
                    {
                        source: "src/a.ts#Caller",
                        target: "src/b.ts#Callee",
                        relation: "schema_link",
                        confidence: "ambiguous",
                    },
                ],
            };
            assert.deepEqual(decodeSitesBlob(encodeSitesBlob([6, 12, 17])), [6, 12, 17]);
            writeGraphToSqlite(v4Store, sampleGraph, { configHash: "testcfg" });
            const loadedV4 = readGraphFromSqlite(v4Dir, { store: v4Store })?.graph;
            const callEdge = loadedV4.edges.find((e) => e.relation === "calls");
            assert.deepEqual(callEdge?.sites, [6, 12, 17], "sites must round-trip cleanly");
            assert.equal(callEdge?.confidence, "extracted");
            const impEdge = loadedV4.edges.find((e) => e.relation === "imports");
            assert.equal(impEdge?.confidence, "extracted", "missing confidence must default to extracted");
            assert.deepEqual(impEdge?.sites, [1]);

            assert.equal(queryNodesByPathFromSqlite(v4Store, "src/a.ts").length, 2);

            // Verify cross-process fingerprint.delta.jsonl invalidation & config/doc snapshot updates
            const fpRepo = makeTempDir("fp-cross-proc-");
            mkdirSync(join(fpRepo, "src"), { recursive: true });
            writeFileSync(join(fpRepo, "src", "a.ts"), "export function alpha() { return 1; }\n");
            writeFileSync(join(fpRepo, "README.md"), "# Doc v1\n");
            initGitCommit(fpRepo);
            await buildGraph(fpRepo, { graphOnly: true });
            const fpBefore = readFingerprint(join(fpRepo, "plexer"));
            assert.ok(fpBefore?.files["src/a.ts"]);
            const hashV1 = fpBefore.files["src/a.ts"][2];

            // Simulate Process A appending an incremental dirty-cone fingerprint delta in a separate OS process
            writeFileSync(
                join(fpRepo, "src", "a.ts"),
                "export function alpha() { return 2; }\nexport function beta() { return 3; }\n",
            );
            const childBuild = `
            import { ensureFreshGraph } from ${JSON.stringify(new URL("../../src/graph/refresh.js", import.meta.url).href)};
            await ensureFreshGraph(process.argv[1]);
        `;
            execFileSync(process.execPath, ["--input-type=module", "-e", childBuild, fpRepo]);

            // Process B (with warm fingerprintCache) must immediately observe the delta written by Process A
            const fpAfter = readFingerprint(join(fpRepo, "plexer"));
            assert.notEqual(
                fpAfter?.files["src/a.ts"]?.[2],
                hashV1,
                "cross-process delta must invalidate warm fingerprintCache",
            );
            const probeAfterChild = probeDrift(fpRepo, join(fpRepo, "plexer"));
            assert.equal(
                probeAfterChild.changed.length + probeAfterChild.added.length + probeAfterChild.removed.length,
                0,
                "probeDrift in Process B must see clean working tree after Process A delta",
            );

            // Doc snapshot change must fall back from delta append to full fingerprint write cleanly
            writeFileSync(join(fpRepo, "README.md"), "# Doc v2 updated\n");
            await buildGraph(fpRepo, { graphOnly: true });
            const probeAfterDoc = probeDrift(fpRepo, join(fpRepo, "plexer"));
            assert.equal(
                probeAfterDoc.changed.length,
                0,
                "doc update must persist updated docSnapshots in fingerprint",
            );

            // Verify store.stmts LRU cap at 64
            const upgraded = openSqliteStore(dirs[14], { create: true });
            for (let i = 0; i < 80; i++) {
                prepareStmt(upgraded, `SELECT ${i} AS n`);
                if (i < 10) prepareArrayStmt(upgraded, `SELECT ${i} AS a`);
            }
            assert.ok(upgraded.stmts.size <= 64, `expected stmts.size <= 64, got ${upgraded.stmts.size}`);
        });

        it("fixes acquireLockIn stale-lock race, throttles writeSession pruning, and writes git-history atomically", () => {
            const cache = makeTempDir("lock-state-");
            // Dead PID lock is safely removed only after (dev, ino) check and re-acquired via wx
            const deadLockPath = join(cache, ".sync.lock");
            writeFileSync(deadLockPath, JSON.stringify({ pid: 999999999, at: "2020-01-01T00:00:00Z" }));
            const deadIno = statSync(deadLockPath).ino;
            // Keep the stale file's inode pinned across unlink+wx so Linux/tmpfs cannot recycle deadIno
            const deadFd = process.platform !== "win32" ? openSync(deadLockPath, "r") : null;
            let token;
            try {
                token = acquireLockIn(cache);
                assert.equal(
                    typeof token,
                    "string",
                    "dead PID lock should be taken over and return an owner token (GS-072)",
                );
                if (deadFd !== null) {
                    const newStat = statSync(deadLockPath);
                    assert.notEqual(
                        newStat.ino,
                        deadIno,
                        "stale takeover must unlink and recreate with a new inode via wx",
                    );
                    assert.equal(
                        JSON.parse(readFileSync(deadFd, "utf8")).pid,
                        999999999,
                        "original fd must still point at unlinked stale lock",
                    );
                }
                assert.equal(JSON.parse(readFileSync(deadLockPath, "utf8")).pid, process.pid);
                assert.equal(JSON.parse(readFileSync(deadLockPath, "utf8")).token, token);
            } finally {
                if (deadFd !== null) closeSync(deadFd);
            }
            assert.equal(acquireLockIn(cache), false, "live PID lock must not be stolen");
            releaseLockIn(cache, process.pid, "not-the-owner-token");
            assert.equal(existsSync(deadLockPath), true, "release with a foreign token must keep the lock");
            releaseLockIn(cache, process.pid, token);
            assert.equal(existsSync(deadLockPath), false);

            // writeSession throttles stale-file pruning to once/60s per dir
            const sessRepo = makeTempDir("sess-throttle-");
            writeSession(sessRepo, "s1", { ok: 1 });
            const staleFile = sessionPath(sessRepo, "old-session");
            writeFileSync(staleFile, JSON.stringify({ ok: 0 }));
            const oldTime = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000);
            utimesSync(staleFile, oldTime, oldTime);
            // Second writeSession within 60s should skip readdir/prune
            writeSession(sessRepo, "s2", { ok: 2 });
            assert.equal(existsSync(staleFile), true, "writeSession pruning must be throttled within 60s");

            // Git history lives in the unified SQLite index, not a side JSON file
            const gitRepo = makeTempDir("git-hist-");
            writeFileSync(join(gitRepo, "a.js"), "export const a = 1;\n");
            initGitCommit(gitRepo);
            writeFileSync(join(gitRepo, "b.js"), "export const b = 2;\n");
            execFileSync("git", ["add", "."], { cwd: gitRepo });
            execFileSync("git", ["-c", "commit.gpgsign=false", "commit", "-qm", "second"], { cwd: gitRepo });
            const hist = analyzeGitHistoryUnified(gitRepo, join(gitRepo, "plexer"));
            assert.equal(hist.commitsScanned, 2);
            assert.match(hist.head, /^[0-9a-f]{40}$/);
            assert.equal(hist.files["a.js"]?.commits, 1);
            assert.equal(
                existsSync(join(gitRepo, "plexer", ".cache", "git-history.json")),
                false,
                "no legacy git-history.json",
            );
            const histDb = new DatabaseSync(join(gitRepo, "plexer", ".cache", "index.sqlite"), { readOnly: true });
            try {
                assert.equal(histDb.prepare("SELECT count(*) AS c FROM git_commit_docs").get().c, 2);
            } finally {
                histDb.close();
            }
        });

        it("lazy-initializes graph-store indices, normalizes outDir, caps graphCache, and merges Luau + non-Luau resolveSymbol matches", () => {
            const dir = makeTempDir("graph-store-");
            const outDir = join(dir, "plexer");
            mkdirSync(join(outDir, ".graph"), { recursive: true });
            const sampleGraph = {
                meta: { version: 1, languages: ["typescript", "luau"] },
                nodes: [
                    { id: "src/a.ts", name: "a.ts", kind: "file", path: "src/a.ts", span: "L1-L5", exported: true },
                    {
                        id: "src/a.ts#Widget.render",
                        name: "render",
                        kind: "method",
                        path: "src/a.ts",
                        span: "L2-L4",
                        exported: true,
                    },
                    {
                        id: "src/Widget.luau",
                        name: "Widget.luau",
                        kind: "file",
                        path: "src/Widget.luau",
                        span: "L1-L6",
                        exported: true,
                    },
                    {
                        id: "src/Impl.luau#renderImpl",
                        name: "renderImpl",
                        kind: "function",
                        path: "src/Impl.luau",
                        span: "L1-L5",
                        exported: true,
                    },
                    {
                        id: "src/Widget.luau#render",
                        name: "render",
                        kind: "function",
                        path: "src/Widget.luau",
                        span: "L3-L3",
                        exported: true,
                    },
                ],
                edges: [
                    {
                        source: "src/Widget.luau#render",
                        target: "src/Impl.luau#renderImpl",
                        relation: "calls",
                        confidence: "extracted",
                    },
                ],
            };
            const wPath = join(outDir, ".graph", "wiring.json");
            writeFileSync(wPath, JSON.stringify(sampleGraph));

            const st = statOf(wPath);
            assert.ok(typeof st?.dev === "number" && typeof st?.ino === "number");

            const g = loadGraphCached(join(outDir, "."));
            assert.ok(g);
            assert.equal(
                typeof Object.getOwnPropertyDescriptor(g, "byName")?.get,
                "function",
                "byName must be a lazy getter initially",
            );
            assert.equal(
                typeof Object.getOwnPropertyDescriptor(g, "_outEdges")?.get,
                "function",
                "_outEdges must be a lazy getter initially",
            );
            // Accessing _outEdges materializes it
            assert.equal(g._outEdges.get("src/Widget.luau#render")?.length, 1);
            assert.equal(
                Object.getOwnPropertyDescriptor(g, "_outEdges")?.get,
                undefined,
                "lazy getter should memoize to value property",
            );

            // resolveSymbol merges & deduplicates instead of overwriting non-Luau matches
            const resolved = resolveSymbol(g, "Widget.render");
            assert.ok(
                resolved.some((n) => n.id === "src/a.ts#Widget.render"),
                "must keep TS Widget.render",
            );
            assert.ok(
                resolved.some((n) => n.id === "src/Widget.luau#render"),
                "must merge Luau Widget.render",
            );
            assert.equal(new Set(resolved.map((n) => n.id)).size, resolved.length, "must deduplicate by id");

            // Invalidate with unnormalized path works via resolve()
            invalidateGraphCaches(join(outDir, "."));
        });

        it("updates leave no old links behind, whatever names the changed file: dotted imports, extensions, __init__, overrides over several levels, INDEX.md count, and build lock enforcement", async () => {
            const incRepo = makeTempDir("cone-zombie-inc-");
            const coldRepo = makeTempDir("cone-zombie-cold-");
            const initial = {
                "src/user.service.ts":
                    "export function loadUser() { return 1; }\nexport function obsoleteFn() { return 2; }\n",
                "src/consumer.ts":
                    'import { loadUser, obsoleteFn } from "./user.service";\nexport function runAll() { return loadUser() + obsoleteFn(); }\n',
                "src/iface.ts": "export interface Driver { drive(): void; }\n",
                "src/mid.ts":
                    'import { Driver } from "./iface";\nexport class MidDriver implements Driver { drive() {} }\n',
                "src/sub.ts":
                    'import { MidDriver } from "./mid";\nexport class SubDriver extends MidDriver { drive() {} }\n',
                "src/caller.ts":
                    'import { Driver } from "./iface";\nexport function useDriver(d: Driver) { d.drive(); }\n',
                "src/extra1.ts": "export const x1 = 1;\n",
                "src/extra2.ts": "export const x2 = 2;\n",
            };
            for (const repo of [incRepo, coldRepo]) {
                for (const [rel, txt] of Object.entries(initial)) {
                    mkdirSync(join(repo, rel, ".."), { recursive: true });
                    writeFileSync(join(repo, rel), txt, "utf8");
                }
                initGitCommit(repo);
            }

            const buildRes = await buildGraph(incRepo);
            assert.ok(buildRes.nodes > 0);
            // INDEX.md without --cards must report actual symbol file count, not 0
            const indexMd = readFileSync(join(incRepo, "plexer", "INDEX.md"), "utf8");
            assert.match(indexMd, /## Files \(\d+ cards, [1-9]\d* with symbols\)/);

            // Lock enforcement: explicit lock handoff (edit-hooks -> sync-run handoff) succeeds without releasing,
            // while a different live PID holding .sync.lock rejects buildGraph after timeout
            const lockCache = join(incRepo, "plexer", ".cache");
            const lockToken = acquireLockIn(lockCache);
            assert.equal(typeof lockToken, "string");
            await assert.rejects(buildGraph(incRepo, { lockTimeoutMs: 0 }), /timed out waiting for graph build lock/);
            const { token } = JSON.parse(readFileSync(join(lockCache, ".sync.lock"), "utf8"));
            assert.equal(token, lockToken);
            await assert.rejects(buildGraph(incRepo, { _lockToken: "wrong" }), /Invalid graph lock handoff/);
            await buildGraph(incRepo, { _lockToken: token });
            assert.equal(
                existsSync(join(lockCache, ".sync.lock")),
                true,
                "self-held lock must stay held for caller to release",
            );
            releaseLockIn(lockCache);

            const holder = spawn(process.execPath, ["-e", "setTimeout(() => {}, 5000)"], { stdio: "ignore" });
            try {
                writeFileSync(
                    join(lockCache, ".sync.lock"),
                    JSON.stringify({ pid: holder.pid, at: new Date().toISOString() }),
                );
                await assert.rejects(
                    () => buildGraph(incRepo, { lockTimeoutMs: 60 }),
                    /timed out waiting for graph build lock/,
                );
            } finally {
                rmSync(join(lockCache, ".sync.lock"), { force: true });
                holder.kill();
            }

            // Remove obsoleteFn from user.service.ts and stop calling it in consumer.ts + remove SubDriver in sub.ts
            const updated = {
                "src/user.service.ts": "export function loadUser() { return 10; }\n",
                "src/consumer.ts":
                    'import { loadUser } from "./user.service";\nexport function runAll() { return loadUser(); }\n',
                "src/sub.ts": "export const subDisabled = true;\n",
            };
            for (const repo of [incRepo, coldRepo]) {
                for (const [rel, txt] of Object.entries(updated)) {
                    writeFileSync(join(repo, rel), txt, "utf8");
                }
            }
            await buildGraph(incRepo, { exportWiring: true });
            await buildGraph(coldRepo, { force: true, reuse: false, exportWiring: true });

            const norm = (g) => ({
                nodes: g.nodes.map((n) => n.id).sort(),
                edges: g.edges.map((e) => `${e.source}|${e.relation}|${e.target}`).sort(),
            });
            const incG = JSON.parse(readFileSync(join(incRepo, "plexer", ".graph", "wiring.json"), "utf8"));
            const coldG = JSON.parse(readFileSync(join(coldRepo, "plexer", ".graph", "wiring.json"), "utf8"));
            assert.deepEqual(
                norm(incG),
                norm(coldG),
                "dirty-cone rebuild must match cold build with zero zombie edges",
            );
            assert.equal(
                incG.edges.some((e) => e.target.includes("obsoleteFn") || e.source.includes("SubDriver")),
                false,
            );

            // Crash-window atomicity: if writeGraph fails after SQLite tx commits, the next buildGraph must recover and not trust stale wiring.json
            const graphDir = join(incRepo, "plexer", ".graph");
            writeFileSync(join(incRepo, "src", "addedLater.ts"), "export function addedLaterFn() { return 42; }\n");
            // A directory in the way blocks the final rename for every user, root included.
            const wiring = join(graphDir, "wiring.json");
            rmSync(wiring);
            mkdirSync(join(wiring, "blocker"), { recursive: true });
            try {
                await assert.rejects(() => buildGraph(incRepo, { exportWiring: true }));
            } finally {
                rmSync(wiring, { recursive: true, force: true });
            }
            await buildGraph(incRepo, { exportWiring: true });
            const recoveredG = JSON.parse(readFileSync(join(graphDir, "wiring.json"), "utf8"));
            assert.equal(
                recoveredG.nodes.some((n) => n.path === "src/addedLater.ts"),
                true,
                "post-crash rebuild must recover addedLater.ts into wiring.json",
            );

            // Empty-dir fingerprint heal soundness + read-only cache resilience in probeDrift
            const fpRepo = makeTempDir("fp-emptydir-");
            writeFileSync(join(fpRepo, "src.ts"), "export const v = 1;\n");
            await buildGraph(fpRepo);
            mkdirSync(join(fpRepo, "emptyd"), { recursive: true });
            // Touch src.ts with same bytes to trigger slow-path probeDrift heal
            const srcFile = join(fpRepo, "src.ts");
            const future = new Date(Date.now() + 5000);
            utimesSync(srcFile, future, future);
            const healDrift = probeDrift(fpRepo, join(fpRepo, "plexer"));
            assert.equal(healDrift.added.length + healDrift.changed.length + healDrift.removed.length, 0);
            writeFileSync(join(fpRepo, "emptyd", "c.ts"), "export const c = 3;\n");
            const afterEmptyWrite = probeDrift(fpRepo, join(fpRepo, "plexer"));
            assert.deepEqual(
                afterEmptyWrite.added,
                ["emptyd/c.ts"],
                "empty dir must stay in healed fp.dirs so new files inside it are detected",
            );

            // Read-only .cache dir must not make probeDrift throw EACCES
            const fpCacheDir = join(fpRepo, "plexer", ".cache");
            chmodSync(fpCacheDir, 0o555);
            try {
                const roDrift = probeDrift(fpRepo, join(fpRepo, "plexer"));
                assert.deepEqual(roDrift.added, ["emptyd/c.ts"]);
            } finally {
                chmodSync(fpCacheDir, 0o755);
            }

            // UTF-16 code-unit order check
            const e1 = { source: "a", relation: "calls", target: "Z" };
            const e2 = { source: "a", relation: "calls", target: "a" };
            assert.ok(edgeOrder(e1, e2) < 0, "UTF-16 order sorts 'Z' before 'a'");
        });

        it("tracks extended config files, caches gitIndexPath, verifies checkGraph --strict vs fast path, and quick_checks seeded SQLite", async () => {
            const origin = makeTempDir("fp-seed-");
            mkdirSync(join(origin, "src", "game"), { recursive: true });
            writeFileSync(join(origin, "pnpm-workspace.yaml"), "packages:\n  - 'src/*'\n");
            writeFileSync(join(origin, "tsconfig.base.json"), JSON.stringify({ compilerOptions: { baseUrl: "." } }));
            writeFileSync(join(origin, "tsconfig.json"), JSON.stringify({ extends: "./tsconfig.base.json" }));
            writeFileSync(join(origin, "src", "game", ".luaurc"), JSON.stringify({ aliases: { g: "." } }));
            writeFileSync(
                join(origin, "src", "game", "mod.luau"),
                "local M = {}\nfunction M.ping() return 1 end\nreturn M\n",
            );
            const appFile = join(origin, "src", "app.ts");
            const fixedTime = new Date(Math.floor(Date.now() / 1000) * 1000 - 2000);
            writeFileSync(appFile, "export function app() { return 1; }\n");
            utimesSync(appFile, fixedTime, fixedTime);
            initGitCommit(origin);

            await buildGraph(origin);
            const fp = readFingerprint(join(origin, "plexer"));
            assert.ok(fp?.gitIndexPath, "fingerprint should cache gitIndexPath");
            assert.ok(fp?.configs?.["pnpm-workspace.yaml"], "fingerprint should track pnpm-workspace.yaml");
            assert.ok(fp?.configs?.["tsconfig.base.json"], "fingerprint should track tsconfig extends targets");
            assert.ok(fp?.configs?.["src/game/.luaurc"], "fingerprint should track nested .luaurc");
            assert.ok(fp?.configs?.[".git/info/exclude"], "fingerprint should track .git/info/exclude");

            assert.ok(readKnownFiles(openSqliteStore(join(origin, "plexer"))).has("src/app.ts"));
            assert.ok(extractorStamp()?.length === 16);

            // Same-size/same-mtime edit is skipped on fast checkGraph() and caught on checkGraph({ strict: true })
            writeFileSync(appFile, "export function app() { return 2; }\n");
            utimesSync(appFile, fixedTime, fixedTime);
            const fastChk = await checkGraph(origin);
            assert.equal(fastChk.ok, true);
            const strictChk = await checkGraph(origin, { strict: true });
            assert.equal(strictChk.ok, false);

            // PLEXER_NO_REFRESH=true disables probeDrift fingerprint healing
            const prevNoRefresh = process.env.PLEXER_NO_REFRESH;
            process.env.PLEXER_NO_REFRESH = "true";
            try {
                const drift = probeDrift(origin, join(origin, "plexer"));
                assert.ok(drift);
            } finally {
                if (prevNoRefresh === undefined) delete process.env.PLEXER_NO_REFRESH;
                else process.env.PLEXER_NO_REFRESH = prevNoRefresh;
            }

            // Corrupt parent SQLite causes copySqliteFileSafe quick_check to abort seeding cleanly
            const wtPath = makeTempDir("seed-corrupt-wt-");
            rmSync(wtPath, { recursive: true, force: true });
            execFileSync("git", ["worktree", "add", "-q", "-b", "seed-check-br", wtPath], { cwd: origin });
            try {
                closeSqliteStores();
                const parentSqlite = sqliteStorePath(join(origin, "plexer"));
                writeFileSync(parentSqlite, "not-a-valid-sqlite-database");
                const res = seedGraph(wtPath);
                assert.equal(res.seeded, false, "corrupt SQLite must fail PRAGMA quick_check and abort seeding");
            } finally {
                try {
                    execFileSync("git", ["worktree", "remove", "--force", wtPath], { cwd: origin });
                } catch {
                    rmSync(wtPath, { recursive: true, force: true });
                }
            }
        });

        it("fixes TS reexports/CJS/arrow-methods/signatures, C/C++ headers/preproc, Python/PHP isolation, Go generics, Luau rules, Elixir @ignore, and Nix dedup", async () => {
            await warmAllGrammars();

            // 1. TS export { x } from "./y" must NOT emit star: true; CJS module.exports = fn/ident; class arrow field
            const tsExt = extractFile(
                "src/mod.ts",
                [
                    'export { alpha } from "./dep";',
                    'export * from "./starMod";',
                    'export * as nsMod from "./nsTarget";',
                    "export type BigAlias = {",
                    "  a: string;",
                    "  b: number;",
                    "};",
                    "@Injectable()",
                    "export class Service {",
                    "  handleEvent = (id: string) => { return id; };",
                    "}",
                    `export function veryLongSignature(${Array.from({ length: 30 }, (_, i) => `param${i}: string`).join(", ")}) { return 1; }`,
                ].join("\n"),
                "typescript",
            );
            const reexports = tsExt.rawEdges.filter((e) => e.relation === "reexports");
            assert.equal(
                reexports.some((e) => e.specifier === "./dep" && e.star),
                false,
                "export { alpha } must not emit star: true",
            );
            assert.equal(
                reexports.some((e) => e.specifier === "./starMod" && e.star && !e.exportedName),
                true,
            );
            assert.equal(
                reexports.some((e) => e.specifier === "./nsTarget" && e.star && e.exportedName === "nsMod"),
                true,
            );

            const arrowMethod = tsExt.nodes.find((n) => n.name === "handleEvent");
            assert.equal(arrowMethod?.kind, "method", "TS class arrow field must extract as method");

            const aliasNode = tsExt.nodes.find((n) => n.name === "BigAlias");
            assert.ok(
                aliasNode?.signature && !aliasNode.signature.includes("b: number"),
                `type alias signature must stop at =: ${aliasNode?.signature}`,
            );

            const svcNode = tsExt.nodes.find((n) => n.name === "Service");
            assert.ok(
                svcNode?.signature && !svcNode.signature.includes("@Injectable"),
                `leading decorator must be stripped from signature: ${svcNode?.signature}`,
            );

            const longFn = tsExt.nodes.find((n) => n.name === "veryLongSignature");
            assert.ok(longFn?.signature && longFn.signature.length <= 240 && longFn.signature.endsWith("…"));

            const cjsExt = extractFile(
                "src/cjs.js",
                ["function helper() { return 1; }", "module.exports = helper;"].join("\n"),
                "typescript",
            );
            assert.equal(cjsExt.nodes.find((n) => n.name === "helper")?.defaultExport, true);

            const cjsAnon = extractFile("src/cjs2.js", "module.exports = class Widget {};\n", "typescript");
            assert.equal(cjsAnon.nodes.find((n) => n.name === "Widget")?.defaultExport, true);

            // 1b. One-line Java/Kotlin/Swift annotations keep the rest of the signature
            const javaAnnoExt = extractFile(
                "src/Marker.java",
                '@Retention(RetentionPolicy.RUNTIME) public @interface Marker {}\nclass Use { @Override public String toString() { return ""; } }\n',
                "java",
            );
            assert.ok(javaAnnoExt.nodes.find((n) => n.name === "Marker")?.signature?.includes("@interface Marker"));
            assert.ok(
                javaAnnoExt.nodes.find((n) => n.name === "toString")?.signature?.includes("public String toString()"),
            );

            const ktAnnoExt = extractFile(
                "src/Screen.kt",
                "@JvmStatic fun foo() {}\n@Composable fun Screen() {}\n",
                "kotlin",
            );
            assert.ok(ktAnnoExt.nodes.find((n) => n.name === "foo")?.signature?.includes("fun foo()"));
            assert.ok(ktAnnoExt.nodes.find((n) => n.name === "Screen")?.signature?.includes("fun Screen()"));

            const swiftAnnoExt = extractFile(
                "src/Store.swift",
                "@MainActor final class Store {\n  @objc func tap() {}\n}\n",
                "swift",
            );
            assert.ok(swiftAnnoExt.nodes.find((n) => n.name === "Store")?.signature?.includes("final class Store"));
            assert.ok(swiftAnnoExt.nodes.find((n) => n.name === "tap")?.signature?.includes("func tap()"));

            // 2. PHP grouped use
            const phpExt = extractFile(
                "src/app.php",
                [
                    "<?php",
                    "use App\\Models\\{User, Order as OrderModel};",
                    "function run() { return new User(); }",
                ].join("\n"),
                "php",
            );
            assert.ok(phpExt.rawEdges.some((e) => e.relation === "imports" && e.specifier === "App\\Models\\User"));
            assert.ok(phpExt.rawEdges.some((e) => e.relation === "imports" && e.specifier === "App\\Models\\Order"));

            // 3. C/C++: preprocessor directives gated to C-family (never breaking Python # comments),
            // header declarations don't shadow definitions, pointer/reference/qualified C/C++ defs preserved
            const cLines = ["#include <stdio.h>", "#define MAGIC 42", "int *make_ptr(int x) {", "  return 0;", "}"];
            assert.equal(
                extractLeadingSummary(cLines, 2, "", "c"),
                null,
                "#define/#include must not be extracted as summary in C",
            );
            const pyLines = ["# Retry helper.", "# warning: not thread safe", "def retry():", "    pass"];
            assert.ok(
                extractLeadingSummary(pyLines, 2, "", "python")?.includes("warning: not thread safe"),
                "Python # comments must NOT be treated as C preprocessor directives",
            );

            const hExt = extractGeneric("include/foo.h", "int compute_val(int x);\n");
            assert.equal(
                hExt.nodes.filter((n) => n.kind === "function" && !n.declaration).length,
                0,
                "pure .h declaration should not shadow .c definition",
            );
            assert.equal(
                hExt.nodes.find((n) => n.name === "compute_val")?.declaration,
                true,
                "pure .h declaration should be tagged declaration: true",
            );
            const cExt = extractGeneric(
                "src/foo.c",
                "int *compute_val(int x) {\n  return 0;\n}\nchar **split(char *s) {\n  return 0;\n}\nint (*getfn(void))(int) {\n  return 0;\n}\n",
            );
            assert.equal(cExt.nodes.find((n) => n.name === "compute_val")?.span, "L1-L3");
            assert.ok(
                cExt.nodes.find((n) => n.name === "split"),
                "C nested pointer char **split() must be extracted",
            );
            assert.ok(
                cExt.nodes.find((n) => n.name === "getfn"),
                "C function-pointer-returning int (*getfn(void))(int) must be extracted",
            );

            const cppExt = extractGeneric(
                "src/foo.cpp",
                [
                    "class Node {",
                    "  Node* child() { return 0; }",
                    "  Node& ref() { return *this; }",
                    "};",
                    "Node* Foo2::make() { return 0; }",
                    "std::string& Bar::name() { static std::string s; return s; }",
                    "const Node& get_ref(const Node& n) { return n; }",
                ].join("\n"),
            );
            for (const fnName of ["child", "ref", "make", "name", "get_ref"]) {
                assert.ok(
                    cppExt.nodes.some((n) => n.name === fnName),
                    `C++ function ${fnName} must be extracted`,
                );
            }

            // 4. Luau normalizer + --[=[ block comment + real Luau build with string/comment masking & nearest .luaurc
            const luauLines = ["--[=[", "Doc line", "]=]", "local function demo() end"];
            assert.equal(extractLeadingSummary(luauLines, 3, "", "luau"), "Doc line");
            const luauNorm = normalizeLuauForParse(
                [
                    'type Props = MyComp<"Frame", "TextLabel">',
                    "type Config = { type: string, thread: thread }",
                    'local s = string:format("%d", 1)',
                    '-- typeof(require("./commented"))',
                ].join("\n"),
            );
            assert.ok(luauNorm.includes("MyComp<string, string>"), `Rule 9 must loop to fixed point: ${luauNorm}`);
            assert.ok(luauNorm.includes("type_: string"), `Rule 14 must rename type: in type context: ${luauNorm}`);
            assert.ok(luauNorm.includes('string:format("%d", 1)'), `Rule 14 must NOT touch string:format: ${luauNorm}`);

            const luauRepo = makeTempDir("luau-mask-rc-");
            mkdirSync(join(luauRepo, "client", "ui"), { recursive: true });
            mkdirSync(join(luauRepo, "server", "db"), { recursive: true });
            writeFileSync(join(luauRepo, "client", ".luaurc"), JSON.stringify({ aliases: { shared: "ui" } }));
            writeFileSync(join(luauRepo, "server", ".luaurc"), JSON.stringify({ aliases: { shared: "db" } }));
            writeFileSync(
                join(luauRepo, "client", "ui", "Comp.luau"),
                "local M = {}\nfunction M.render() return 1 end\nreturn M\n",
            );
            writeFileSync(
                join(luauRepo, "server", "db", "Comp.luau"),
                "local M = {}\nfunction M.query() return 1 end\nreturn M\n",
            );
            writeFileSync(join(luauRepo, "client", "dead.luau"), "return {}\n");
            writeFileSync(join(luauRepo, "client", "live.luau"), "export type LiveT = { ok: boolean }\nreturn {}\n");
            writeFileSync(
                join(luauRepo, "client", "main.luau"),
                [
                    "local _ignored1 = \"typeof(require('./dead'))\"",
                    "-- local _ignored2: typeof(require('./dead'))",
                    "local _s = 'a--b'",
                    'local _kept: typeof(require("./live")) = nil',
                    'local Comp = require("@shared/Comp")',
                    "return Comp.render()",
                ].join("\n"),
            );
            await buildGraph(luauRepo);
            const luauG = readGraphFromSqlite(join(luauRepo, "plexer"))?.graph;
            assert.equal(
                luauG.edges.some((e) => e.source === "client/main.luau" && e.target === "client/dead.luau"),
                false,
                "string/comment typeof(require) must be ignored",
            );
            assert.equal(
                luauG.edges.some((e) => e.source === "client/main.luau" && e.target === "client/live.luau"),
                true,
                "typeof(require) after 'a--b' must be kept",
            );
            assert.equal(
                luauG.edges.some((e) => e.source === "client/main.luau" && e.target === "client/ui/Comp.luau"),
                true,
                "nearest client/.luaurc @shared must resolve to client/ui/Comp.luau",
            );

            // 5. Python/PHP cross-language isolation, Java annotations, Go generic receiver + _test.go pref, C .h-vs-.c resolution, closure-scoped generic member names
            const isoRepo = makeTempDir("resolve-iso-");
            mkdirSync(join(isoRepo, "include"), { recursive: true });
            mkdirSync(join(isoRepo, "src"), { recursive: true });
            mkdirSync(join(isoRepo, "pkg"), { recursive: true });
            writeFileSync(
                join(isoRepo, "src.py"),
                "from missing_pkg import uniqueHelper\ndef uniqueHelper():\n    return 0\ndef run():\n    return uniqueHelper()\n",
            );
            writeFileSync(
                join(isoRepo, "index.php"),
                "<?php\nuse Missing\\Ns\\uniqueHelper;\nfunction uniqueHelper() { return 0; }\nfunction phpRun() { return uniqueHelper(); }\n",
            );
            writeFileSync(
                join(isoRepo, "helper.ts"),
                "export function uniqueHelper() { return 1; }\nfunction privateHelper() { return 2; }\n",
            );
            writeFileSync(
                join(isoRepo, "doc.ts"),
                "export class Doc { text() { return 'ok'; } stringify() { return '{}'; } }\n",
            );
            writeFileSync(
                join(isoRepo, "caller.ts"),
                'import { Doc } from "./doc";\nexport function go(x: any, d: Doc) { x.startsWith("a"); x.privateHelper(); d.text(); d.stringify(); }\n',
            );
            writeFileSync(join(isoRepo, "unimp.ts"), "export function stray(u: any) { return u.text(); }\n");
            writeFileSync(
                join(isoRepo, "Marker.java"),
                "import java.lang.annotation.*;\n@Retention(RetentionPolicy.RUNTIME) public @interface Marker {}\n",
            );
            writeFileSync(
                join(isoRepo, "Anno.java"),
                '@Marker public class Anno { @Override public String toString() { return ""; } }\n',
            );
            writeFileSync(join(isoRepo, "go.mod"), "module example.com/app\n");
            writeFileSync(join(isoRepo, "pkg", "a_test.go"), "package pkg\nfunc TestOnly() {}\n");
            writeFileSync(join(isoRepo, "pkg", "impl.go"), "package pkg\nfunc ImplFn() {}\n");
            writeFileSync(
                join(isoRepo, "box.go"),
                'package main\nimport "example.com/app/pkg"\ntype Box[T any] struct{}\nfunc (b *Box[T]) Open() {}\nfunc useBox() { var x Box[int]; x.Open(); pkg.ImplFn() }\n',
            );
            writeFileSync(join(isoRepo, "include", "calc.h"), "int calc_sum(int a, int b);\n");
            writeFileSync(join(isoRepo, "src", "calc.c"), "int calc_sum(int a, int b) { return a + b; }\n");
            writeFileSync(join(isoRepo, "src", "main.c"), '#include "calc.h"\nint main() { return calc_sum(1, 2); }\n');
            await buildGraph(isoRepo);
            const isoG = readGraphFromSqlite(join(isoRepo, "plexer"))?.graph;
            const pyCalls = isoG.edges
                .filter((e) => e.source.startsWith("src.py") && e.relation === "calls")
                .map((e) => e.target);
            assert.deepEqual(
                pyCalls,
                ["src.py#uniqueHelper"],
                "a later def replaces the import, and no call crosses into TS",
            );
            assert.equal(
                isoG.edges.some(
                    (e) =>
                        e.source.startsWith("index.php") &&
                        e.relation === "calls" &&
                        e.target.endsWith("#uniqueHelper"),
                ),
                false,
                "PHP unresolved import must neither hit same-file nor cross into TS",
            );
            assert.equal(
                isoG.edges.some((e) => e.source.startsWith("caller.ts") && e.target.includes("privateHelper")),
                false,
                "unexported TS standalone fn must not resolve repo-wide via member call",
            );
            assert.equal(
                isoG.edges.some((e) => e.source === "caller.ts#go" && e.target === "doc.ts#Doc.text"),
                true,
                "closure-scoped d.text() must still resolve to imported Doc.text",
            );
            assert.equal(
                isoG.edges.some((e) => e.source === "unimp.ts#stray" && e.target === "doc.ts#Doc.text"),
                false,
                "unimported repo-wide u.text() must be blocked by extra generic member names",
            );
            assert.equal(
                isoG.edges.some((e) => e.source.startsWith("Anno.java") && e.target === "Override"),
                false,
                "JDK @Override annotation must be skipped",
            );
            assert.equal(
                isoG.edges.some((e) => e.source === "Anno.java#Anno" && e.target === "Marker.java#Marker"),
                true,
                "@Retention(...) public @interface Marker must keep @interface in signature so refs resolve",
            );
            assert.equal(
                isoG.edges.some((e) => e.source === "box.go#useBox" && e.target === "box.go#Box.Open"),
                true,
                "Go generic receiver + var type must resolve",
            );
            assert.equal(
                isoG.edges.some((e) => e.source === "box.go" && e.relation === "imports" && e.target === "pkg/impl.go"),
                true,
                "resolveGoImport must prefer non-_test.go file",
            );
            assert.equal(
                isoG.edges.some((e) => e.source === "src/main.c#main" && e.target === "src/calc.c#calc_sum"),
                true,
                ".h declaration must not shadow .c definition in main.c -> calc.c call resolution",
            );

            // 6. enclosingDef O(log D) matches linear scan
            const defs = Array.from({ length: 30 }, (_, i) => ({
                id: `fn${i}`,
                startIndex: i * 20,
                endIndex: i * 20 + 18,
            }));
            defs.push({ id: "outer", startIndex: 0, endIndex: 600 });
            assert.equal(enclosingDef(defs, 45)?.id, "fn2");
            assert.equal(enclosingDef(defs, 59)?.id, "outer");

            // 7. Elixir keywords and Nix apply_expression dedup
            const exExt = extractGeneric(
                "lib/app.ex",
                "defmodule App do\n  def run(x) do\n    if x do\n      work(x)\n    end\n  end\n  def work(x), do: x\nend\n",
            );
            assert.deepEqual(
                resolveEdges(exExt.nodes, exExt.rawEdges)
                    .filter((e) => e.relation === "calls")
                    .map((e) => e.target),
                ["lib/app.ex#App.work"],
                "Elixir keywords are no calls",
            );

            const nixExt = extractGeneric("default.nix", "{ pkgs }: let res = helper a b; in res\n");
            const nixCalls = nixExt.rawEdges.filter((e) => e.relation === "calls" && e.name === "helper");
            assert.equal(nixCalls.length, 1, "Nix nested apply_expression must emit 1 call edge per call");
        });

        it("dispatches Plexer.map/check via #resolveTarget, allows --in subdir across repos, ignores absolute contextDir in .code-workspace, and picks confidenceTier from hits[0]", async () => {
            const wsRoot = makeTempDir("cw-ws-");
            const repoA = join(wsRoot, "repo-a");
            const repoB = join(wsRoot, "repo-b");
            mkdirSync(join(repoA, "src", "auth"), { recursive: true });
            mkdirSync(join(repoB, "src", "billing"), { recursive: true });
            writeFileSync(
                join(repoA, "src", "auth", "login.ts"),
                "export function authenticateUserToken(t: string) { return t.length > 0; }\n",
            );
            writeFileSync(
                join(repoB, "src", "billing", "invoice.ts"),
                "export function generateInvoicePdf() { return 'pdf'; }\n",
            );
            initGitCommit(repoA);
            initGitCommit(repoB);

            await buildGraph(repoA);
            await buildGraph(repoB);

            const cwFile = join(wsRoot, "multi.code-workspace");
            writeFileSync(cwFile, JSON.stringify({ folders: [{ path: "repo-a" }, { path: "repo-b" }] }));

            // Absolute contextDir must NOT be forwarded into .code-workspace child repos
            const absCtx = makeTempDir("abs-ctx-override-");
            const plexer = new Plexer({ contextDir: absCtx });

            const checkRes = await plexer.check(cwFile);
            assert.equal(checkRes.ok, true);
            assert.ok(checkRes.repos["repo-a"]?.ok);

            const mapRes = plexer.map(cwFile, { json: true });
            assert.equal(mapRes.repos.length, 2);

            // --in src/auth must search across repos without throwing `no workspace repo "src"`
            const found = plexer.explore(cwFile, "authenticateUserToken", { in: "src/auth" });
            assert.ok(found.ok);
            assert.equal(found.repo, "repo-a");

            // Also test workspace.json federation for map/check/explore --in
            const dirWs = makeTempDir("dir-ws-");
            mkdirSync(join(dirWs, "svc-a", "src", "auth"), { recursive: true });
            writeFileSync(
                join(dirWs, "svc-a", "src", "auth", "check.ts"),
                "export function verifyAuthHeader() { return true; }\n",
            );
            initGitCommit(join(dirWs, "svc-a"));
            await buildGraph(join(dirWs, "svc-a"));
            writeWorkspace(dirWs, { version: 1, children: ["svc-a"] });

            const dirPlexer = new Plexer();
            const wsCheck = await dirPlexer.checkGraph(dirWs);
            assert.equal(wsCheck.ok, true);
            const wsMap = dirPlexer.map(dirWs, { json: true });
            assert.equal(wsMap.repos.length, 1);
            assert.equal(dirPlexer.explore(dirWs, "verifyAuthHeader", { in: "src/auth" }).repo, "svc-a");
        });
    });
});

describe("graph storage: incremental edits, isolation and workspaces", () => {
    function makeTempDir(prefix) {
        return mkdtempSync(join(tmpdir(), `plexer-graph-${prefix}-`));
    }

    function writeFiles(root, files) {
        for (const [rel, content] of Object.entries(files)) {
            const abs = join(root, rel);
            mkdirSync(join(abs, ".."), { recursive: true });
            writeFileSync(abs, content, "utf8");
        }
    }

    test("links between code and other files after edits", async () => {
        const root = makeTempDir("art-inc");
        const outDir = contextDirFor(root);
        try {
            writeFiles(root, {
                "data/config.json": JSON.stringify({ port: 8080 }),
                "public/index.html":
                    '<!doctype html><html><body><div id="app-root" data-widget="clock"></div></body></html>\n',
                "src/a.js": "export function alpha() { return 1; }\n",
                "src/b.js": [
                    'import { readFileSync } from "node:fs";',
                    'import { alpha } from "./a.js";',
                    "export function beta() {",
                    '  const cfg = readFileSync("data/config.json", "utf8");',
                    "  return alpha() + cfg.length;",
                    "}",
                    "",
                ].join("\n"),
                "src/ui.js": 'export function mount() { return document.getElementById("app-root"); }\n',
            });

            await buildGraph(root, { exportWiring: true });
            let loaded = readGraphFromSqlite(outDir).graph;
            assert.ok(
                loaded.edges.some(
                    (e) => e.source === "src/b.js" && e.relation === "asset_link" && e.target === "data/config.json",
                ),
                "initial build has src/b.js -> data/config.json asset_link",
            );
            assert.ok(
                loaded.edges.some(
                    (e) => e.source === "public/index.html" && e.relation === "mount_link" && e.target === "src/ui.js",
                ),
                "initial build has public/index.html -> src/ui.js mount_link",
            );

            // edit a file that src/b.js imports
            writeFileSync(
                join(root, "src/a.js"),
                "export function alpha() { return 1; }\nexport function gamma() { return 2; }\n",
                "utf8",
            );
            await buildGraph(root, { exportWiring: true });
            loaded = readGraphFromSqlite(outDir).graph;
            assert.ok(
                loaded.edges.some(
                    (e) => e.source === "src/b.js" && e.relation === "asset_link" && e.target === "data/config.json",
                ),
                "an update keeps src/b.js -> data/config.json in SQLite",
            );
            const wiring = JSON.parse(readFileSync(join(outDir, ".graph", "wiring.json"), "utf8"));
            assert.ok(
                wiring.edges.some(
                    (e) => e.source === "src/b.js" && e.relation === "asset_link" && e.target === "data/config.json",
                ),
                "an update keeps src/b.js -> data/config.json in wiring.json",
            );

            // body-only edit to src/a.js adding a new readFileSync("data/config.json")
            writeFileSync(
                join(root, "src/a.js"),
                'import { readFileSync } from "node:fs";\nexport function alpha() { return readFileSync("data/config.json", "utf8").length; }\nexport function gamma() { return 2; }\n',
                "utf8",
            );
            await buildGraph(root, { exportWiring: true });
            loaded = readGraphFromSqlite(outDir).graph;
            assert.ok(
                loaded.edges.some(
                    (e) => e.source === "src/a.js" && e.relation === "asset_link" && e.target === "data/config.json",
                ),
                "incremental body-only edit persists newly added code->artifact edge",
            );

            // removing DOM mount from src/ui.js removes the mount_link from SQLite + wiring.json
            writeFileSync(join(root, "src/ui.js"), "export function mount() { return 42; }\n", "utf8");
            await buildGraph(root, { exportWiring: true });
            loaded = readGraphFromSqlite(outDir).graph;
            assert.equal(
                loaded.edges.some((e) => e.relation === "mount_link" && e.target === "src/ui.js"),
                false,
                "removed mount_link is deleted from SQLite",
            );
            const wiringAfterMountRemoval = JSON.parse(readFileSync(join(outDir, ".graph", "wiring.json"), "utf8"));
            assert.equal(
                wiringAfterMountRemoval.edges.some((e) => e.relation === "mount_link" && e.target === "src/ui.js"),
                false,
                "removed mount_link is deleted from wiring.json",
            );

            // re-adding DOM mount in src/ui.js detects DOM-mount indicator and restores mount_link
            writeFileSync(
                join(root, "src/ui.js"),
                'export function mount() { return document.querySelector("[data-widget=\\"clock\\"]"); }\n',
                "utf8",
            );
            await buildGraph(root, { exportWiring: true });
            loaded = readGraphFromSqlite(outDir).graph;
            assert.ok(
                loaded.edges.some(
                    (e) => e.source === "public/index.html" && e.relation === "mount_link" && e.target === "src/ui.js",
                ),
                "re-adding DOM mount selector in JS incrementally restores mount_link",
            );
        } finally {
            closeSqliteStores(outDir);
            rmSync(root, { recursive: true, force: true });
        }
    });

    test("Kotlin extension return types and Go NewX() cross-file interface factory upgrade", async () => {
        await warmGrammars(["x.kt", "x.go"]);

        // Kotlin extension function receiver must NOT be treated as return type
        const ktSrc = [
            "class Foo { fun run() {} }",
            "class Baz { fun execute() {} }",
            "fun Foo.toBaz(): Baz { return Baz() }",
            "fun Foo.noop() {}",
            "fun demo(f: Foo) {",
            "    val x = f.toBaz()",
            "    x.execute()",
            "    f.noop().run()",
            "}",
            "",
        ].join("\n");
        const ktRes = extractFile("src/ext.kt", ktSrc, "kotlin");
        const ktResolved = resolveEdges(ktRes.nodes, ktRes.rawEdges, {});
        assert.ok(
            ktResolved.some(
                (e) =>
                    e.source === "src/ext.kt#demo" && e.relation === "calls" && e.target === "src/ext.kt#Baz.execute",
            ),
            "x = f.toBaz(); x.execute() resolves through the result of Foo.toBaz to Baz.execute",
        );
        assert.ok(
            !ktResolved.some((e) => e.relation === "calls" && e.target === "src/ext.kt#Foo.run"),
            "a function without a result does not give its receiver",
        );

        // Go cross-file NewStore() returning interface Storage upgrades s.Save()
        const goFactory = [
            "package data",
            "type Storage interface {",
            "    Save() error",
            "}",
            "type memStore struct{}",
            "func (m *memStore) Save() error { return nil }",
            "func NewStore() Storage { return &memStore{} }",
            "",
        ].join("\n");
        const goCaller = ["package data", "func Run() {", "    s := NewStore()", "    _ = s.Save()", "}", ""].join(
            "\n",
        );
        const f1 = extractFile("pkg/store.go", goFactory, "go");
        const f2 = extractFile("pkg/caller.go", goCaller, "go");
        const resolved = resolveEdges([...f1.nodes, ...f2.nodes], [...f1.rawEdges, ...f2.rawEdges], {});
        assert.ok(
            resolved.some(
                (e) =>
                    e.source === "pkg/caller.go#Run" &&
                    e.relation === "calls" &&
                    e.target === "pkg/store.go#Storage.Save",
            ),
            "Go cross-file NewStore() resolves s.Save() to Storage.Save",
        );
    });

    test("ensureFreshChildren returns per-child drift and refreshNote avoids double-prefixing", async () => {
        const wsRoot = makeTempDir("refresh-ws");
        const childA = join(wsRoot, "repoA");
        try {
            writeFiles(childA, {
                "src/index.js": "export function hello() { return 1; }\n",
            });
            await buildGraph(childA, { graphOnly: true });
            writeFileSync(join(childA, "src/index.js"), "export function hello() { return 2; }\n", "utf8");

            const res = await ensureFreshChildren(wsRoot, ["repoA"]);
            assert.equal(res.refreshed, true);
            assert.ok(
                Array.isArray(res.children) && res.children.length === 1,
                "ensureFreshChildren populates children array",
            );
            assert.equal(res.children[0].child, "repoA");
            assert.ok(res.children[0].drift?.changed?.includes("src/index.js"), "child drift records modified file");

            const note = refreshNote(res);
            assert.equal(note, `[plexer] ${res.note}`, "refreshNote does not double-prepend workspace refresh note");
            assert.equal(note.includes("? files"), false);

            const autoBuildNote = refreshNote({ refreshed: true, note: "indexed repo into /tmp/x/plexer" });
            assert.equal(autoBuildNote, "[plexer] indexed repo into /tmp/x/plexer");
        } finally {
            closeSqliteStores(contextDirFor(childA));
            rmSync(wsRoot, { recursive: true, force: true });
        }
    });

    test("CHA subtype reachability enforces fixture/bench isolation in monorepos and root+1-subpackage scopes", () => {
        const nodes = [
            {
                id: "packages/a/src/base.js",
                path: "packages/a/src/base.js",
                kind: "file",
                name: "base.js",
                span: "L1-L5",
                exported: true,
            },
            {
                id: "packages/a/src/base.js#Base",
                path: "packages/a/src/base.js",
                kind: "class",
                name: "Base",
                span: "L1-L5",
                exported: true,
            },
            {
                id: "packages/a/src/base.js#Base.run",
                path: "packages/a/src/base.js",
                kind: "method",
                name: "run",
                owner: "Base",
                span: "L2-L4",
                exported: true,
            },
            {
                id: "packages/a/src/app.js",
                path: "packages/a/src/app.js",
                kind: "file",
                name: "app.js",
                span: "L1-L5",
                exported: true,
            },
            {
                id: "packages/a/src/app.js#go",
                path: "packages/a/src/app.js",
                kind: "function",
                name: "go",
                span: "L1-L5",
                exported: true,
            },
            {
                id: "packages/a/bench/fake.js",
                path: "packages/a/bench/fake.js",
                kind: "file",
                name: "fake.js",
                span: "L1-L5",
                exported: true,
            },
            {
                id: "packages/a/bench/fake.js#Fake",
                path: "packages/a/bench/fake.js",
                kind: "class",
                name: "Fake",
                span: "L1-L5",
                exported: true,
            },
            {
                id: "packages/a/bench/fake.js#Fake.run",
                path: "packages/a/bench/fake.js",
                kind: "method",
                name: "run",
                owner: "Fake",
                span: "L2-L4",
                exported: true,
            },
            {
                id: "packages/a/__fixtures__/demo/stub.js",
                path: "packages/a/__fixtures__/demo/stub.js",
                kind: "file",
                name: "stub.js",
                span: "L1-L5",
                exported: true,
            },
            {
                id: "packages/a/__fixtures__/demo/stub.js#Stub",
                path: "packages/a/__fixtures__/demo/stub.js",
                kind: "class",
                name: "Stub",
                span: "L1-L5",
                exported: true,
            },
            {
                id: "packages/a/__fixtures__/demo/stub.js#Stub.run",
                path: "packages/a/__fixtures__/demo/stub.js",
                kind: "method",
                name: "run",
                owner: "Stub",
                span: "L2-L4",
                exported: true,
            },
            {
                id: "packages/b/src/other.js",
                path: "packages/b/src/other.js",
                kind: "file",
                name: "other.js",
                span: "L1-L2",
                exported: true,
            },
        ];
        const rawEdges = [
            {
                source: "packages/a/src/app.js",
                relation: "imports",
                specifier: "./base.js",
                file: "packages/a/src/app.js",
            },
            {
                source: "packages/a/bench/fake.js#Fake",
                relation: "extends",
                name: "Base",
                file: "packages/a/bench/fake.js",
            },
            {
                source: "packages/a/__fixtures__/demo/stub.js#Stub",
                relation: "extends",
                name: "Base",
                file: "packages/a/__fixtures__/demo/stub.js",
            },
            {
                source: "packages/a/src/app.js#go",
                relation: "calls",
                name: "run",
                viaMember: true,
                recvType: "Base",
                file: "packages/a/src/app.js",
            },
        ];
        const edges = resolveEdges(nodes, rawEdges, { scopes: [{ prefix: "packages/a" }, { prefix: "packages/b" }] });
        assert.equal(
            edges.some((e) => e.target === "packages/a/bench/fake.js#Fake.run"),
            false,
            "bench subtype blocked in multi-scope repo",
        );
        assert.equal(
            edges.some((e) => e.target === "packages/a/__fixtures__/demo/stub.js#Stub.run"),
            false,
            "fixture subtype blocked in multi-scope repo",
        );

        // Root ("") + 1 sub-package ("sidecars/viz") must enable hasMultiScopes isolation
        const twoScopeNodes = [
            { id: "src/app.js", path: "src/app.js", kind: "file", name: "app.js", span: "L1-L5", exported: true },
            {
                id: "src/app.js#main",
                path: "src/app.js",
                kind: "function",
                name: "main",
                span: "L1-L5",
                exported: true,
            },
            {
                id: "sidecars/viz/helper.js",
                path: "sidecars/viz/helper.js",
                kind: "file",
                name: "helper.js",
                span: "L1-L5",
                exported: true,
            },
            {
                id: "sidecars/viz/helper.js#uniqueVizFn",
                path: "sidecars/viz/helper.js",
                kind: "function",
                name: "uniqueVizFn",
                span: "L1-L5",
                exported: true,
            },
        ];
        const twoScopeRaw = [{ source: "src/app.js#main", relation: "calls", name: "uniqueVizFn", file: "src/app.js" }];
        const twoScopeEdges = resolveEdges(twoScopeNodes, twoScopeRaw, {
            scopes: [{ prefix: "" }, { prefix: "sidecars/viz" }],
        });
        assert.equal(
            twoScopeEdges.some((e) => e.target === "sidecars/viz/helper.js#uniqueVizFn"),
            false,
            "root + 1 sub-package repo enforces cross-scope isolation",
        );
    });

    test("fixture opt-in via config.json includeDirs and buildGraph(onlyDirs) preserves targeted fixture files", async () => {
        const root = makeTempDir("fixture-optin");
        const outDir = contextDirFor(root);
        try {
            writeFiles(root, {
                "src/main.js": "export function main() { return 1; }\n",
                "test/fixtures/sample/package.json": '{"name":"sample"}\n',
                "test/fixtures/sample/index.js": "export function sampleFn() { return 2; }\n",
            });

            // Default build excludes nested fixture subproject
            let res = await buildGraph(root, { graphOnly: true });
            let loaded = readGraphFromSqlite(outDir).graph;
            assert.equal(
                loaded.nodes.some((n) => n.path === "test/fixtures/sample/index.js"),
                false,
                "default excludes fixture",
            );

            // Explicit onlyDirs targeting fixture preserves it
            res = await buildGraph(root, { graphOnly: true, reuse: false, onlyDirs: ["test/fixtures/sample"] });
            loaded = readGraphFromSqlite(outDir).graph;
            assert.ok(
                loaded.nodes.some((n) => n.path === "test/fixtures/sample/index.js"),
                "buildGraph(onlyDirs) includes targeted fixture",
            );
            assert.ok(res.nodes > 0);

            // Explicit includeDirs in plexer/.cache/config.json preserves fixture
            mkdirSync(join(outDir, CACHE_DIR), { recursive: true });
            writeFileSync(
                join(outDir, CACHE_DIR, "config.json"),
                JSON.stringify({ includeDirs: ["test/fixtures/sample"] }),
                "utf8",
            );
            await buildGraph(root, { graphOnly: true, reuse: false });
            loaded = readGraphFromSqlite(outDir).graph;
            assert.ok(
                loaded.nodes.some((n) => n.path === "test/fixtures/sample/index.js"),
                "config.json includeDirs opts into fixture",
            );
        } finally {
            closeSqliteStores(outDir);
            rmSync(root, { recursive: true, force: true });
        }
    });

    test("RO->RW handle upgrade with create:false, read-only safety of older v4 databases, and custom gramSize shingles", async () => {
        const root = makeTempDir("sqlite-ro");
        const outDir = contextDirFor(root);
        try {
            writeFiles(root, { "src/a.js": "export function alpha(x) {\n  return x + 1;\n}\n" });
            await buildGraph(root, { graphOnly: true });
            closeSqliteStores(outDir);

            // sqliteHasGraph caches a readOnly handle; recordFrictionEvent & flushWiringJsonIfDirty must upgrade it
            assert.equal(sqliteHasGraph(outDir), true);
            const recOk = recordFrictionEvent(outDir, { kind: "test_upgrade", command: "status", durationMs: 12 });
            assert.equal(recOk, true, "recordFrictionEvent upgrades cached RO handle even with create:false");
            assert.equal(listFrictionEvents(outDir).length, 1);

            closeSqliteStores(outDir);
            assert.equal(sqliteHasGraph(outDir), true);
            const flushed = flushWiringJsonIfDirty(outDir);
            assert.equal(flushed, true, "flushWiringJsonIfDirty upgrades cached RO handle with create:false");

            // Drop the additive tables to simulate an older v4 DB, reopen readOnly, and query safely
            const rw = openSqliteStore(outDir, { create: false, readOnly: false });
            rw.db.exec(
                "DROP TABLE IF EXISTS ast_shingles; DROP TABLE IF EXISTS health_findings; DROP TABLE IF EXISTS health_runs; DROP TABLE IF EXISTS friction_events;",
            );
            closeSqliteStores(outDir);
            assert.ok(sqliteStorePath(outDir));
            const ro = openSqliteStore(outDir, { create: false, readOnly: true });
            assert.deepEqual(queryAstShingles(ro), []);
            assert.equal(getLatestHealthRun(ro), null);
            assert.deepEqual(getHealthFindings(ro, 1), []);
            assert.deepEqual(listFrictionEvents(ro), []);

            // computeNormalizedShingles honors custom gramSize (2, 3, 5)
            const s3 = computeNormalizedShingles("return a;", { gramSize: 3 });
            const s3Dup = computeNormalizedShingles("return b;", { gramSize: 3 });
            assert.equal(s3.tokenCount, 3);
            assert.equal(s3.hashes.length, 1, "3-token snippet produces 1 3-gram");
            assert.equal(s3.hashes[0], s3Dup.hashes[0], "alpha-normalized 3-gram matches across rename");
            const s5a = computeNormalizedShingles("if (a > 1) return a;", { gramSize: 5 });
            const s5b = computeNormalizedShingles("if (a > 1) throw a;", { gramSize: 5 });
            assert.notDeepEqual([...s5a.hashes], [...s5b.hashes], "5-gram distinguishes 5th token");
        } finally {
            closeSqliteStores(outDir);
            rmSync(root, { recursive: true, force: true });
        }
    });

    test("workspace multi-prefix opts.in stripping and renderFederatedCallersChild links/seenSpans", async () => {
        const ws = makeTempDir("workspace-multi");
        const repoA = join(ws, "repoA");
        const repoB = join(ws, "repoB");
        const repoC = join(ws, "repoC");
        try {
            const longFnBody = Array.from({ length: 18 }, (_, i) => `  const v${i} = ${i};`).join("\n");
            writeFiles(repoA, {
                "docs/guide.md": "See [target](../src/mod.js) for `targetFn`.\n",
                "src/mod.js": `export function targetFn() {\n${longFnBody}\n  return v0;\n}\n`,
                "src/caller.js":
                    'import { targetFn } from "./mod.js";\nexport function useA() { return targetFn(); }\n',
            });
            writeFiles(repoB, {
                "lib/mod.js": "export function targetFn() { return 99; }\n",
                "lib/caller.js":
                    'import { targetFn } from "./mod.js";\nexport function useB() { return targetFn(); }\n',
            });
            writeFiles(repoC, {
                "src/mod.js": "export function targetFn() { return 777; }\n",
            });

            await buildGraph(repoA, { graphOnly: true });
            await buildGraph(repoB, { graphOnly: true });
            await buildGraph(repoC, { graphOnly: true });
            writeWorkspace(ws, { children: ["repoA", "repoB", "repoC"] });

            // multi-prefix opts.in strips child prefixes and skips repoC
            const grepRes = federateGrep(ws, undefined, "targetFn", { in: ["repoA/src", "repoB/lib"] }).result;
            const grepPaths = new Set(grepRes.groups.map((g) => g.path));
            assert.ok(grepPaths.has("repoA/src/mod.js"), "federateGrep matches repoA/src");
            assert.ok(grepPaths.has("repoB/lib/mod.js"), "federateGrep matches repoB/lib");
            assert.equal(grepPaths.has("repoC/src/mod.js"), false, "federateGrep excludes unmentioned repoC");

            const explored = federateExplore(ws, undefined, "targetFn", { in: ["repoA/src", "repoB/lib"] }).text;
            assert.match(explored, /repoA\/[\s\S]*src\/mod\.js/);
            assert.match(explored, /Also matches in: repoB\./);
            assert.doesNotMatch(explored, /repoC/);

            // federateCallers forwards links: true and honors child-prefixed seenSpans
            const callers1 = federateCallers(ws, undefined, "targetFn", {
                in: ["repoA/src", "repoB/lib"],
                links: true,
                source: true,
            });
            assert.ok(
                callers1.text.includes("docs/guide.md"),
                "federateCallers forwards links: true and prints artifact links footer",
            );
            assert.equal(callers1.text.includes("repoC/"), false);
            const seenSpans = {};
            recordShownSource(seenSpans, callers1.blocks.find(({ repo }) => repo === "repoA").text, "repoA/");
            assert.ok(seenSpans["repoA/src/mod.js"], "printed source is remembered with the folder of its repository");

            const callers2 = federateCallers(ws, undefined, "targetFn", {
                in: ["repoA/src"],
                source: true,
                seenSpans,
            });
            assert.ok(
                callers2.text.includes("[seen: src/mod.js:"),
                "federateCallers deduplicates target source via child-prefixed seenSpans",
            );
        } finally {
            closeSqliteStores(contextDirFor(repoA));
            closeSqliteStores(contextDirFor(repoB));
            closeSqliteStores(contextDirFor(repoC));
            rmSync(ws, { recursive: true, force: true });
        }
    });

    test("incremental new symbol-less file and dynamic_load prefix invalidation", async () => {
        const root = makeTempDir("inc-dyn");
        const outDir = contextDirFor(root);
        try {
            writeFiles(root, {
                "src/app.js": 'import "./plugins/init.js";\nexport function boot() { return 1; }\n',
                "src/loader.js": "export async function loadPlugin(name) { return import(`./plugins/${name}.js`); }\n",
                "src/plugins/alpha.js": "export const alpha = 1;\n",
            });

            await buildGraph(root, { graphOnly: true });
            let loaded = readGraphFromSqlite(outDir).graph;
            assert.equal(
                loaded.edges.some((e) => e.source === "src/app.js" && e.target === "src/plugins/init.js"),
                false,
            );
            assert.ok(
                loaded.edges.some(
                    (e) =>
                        e.source === "src/loader.js" &&
                        e.relation === "dynamic_load" &&
                        e.target === "src/plugins/alpha.js",
                ),
            );

            // Add symbol-less side-effect file src/plugins/init.js
            writeFileSync(join(root, "src/plugins/init.js"), "console.log('bootstrapped');\n", "utf8");
            await buildGraph(root, { graphOnly: true });
            loaded = readGraphFromSqlite(outDir).graph;
            assert.ok(
                loaded.edges.some(
                    (e) => e.source === "src/app.js" && e.relation === "imports" && e.target === "src/plugins/init.js",
                ),
                "new symbol-less file resolves previously broken importer edge incrementally",
            );
            assert.ok(
                loaded.edges.some(
                    (e) =>
                        e.source === "src/loader.js" &&
                        e.relation === "dynamic_load" &&
                        e.target === "src/plugins/init.js",
                ),
                "dynamic_load prefix loader picks up newly added plugin incrementally",
            );
        } finally {
            closeSqliteStores(outDir);
            rmSync(root, { recursive: true, force: true });
        }
    });

    test("Python relative importlib, CJS non-export require, Java visibility, and isWithinRoot symlink escape", async () => {
        await warmGrammars(["x.py", "x.ts", "x.java"]);

        // Python relative importlib.import_module ascends package levels
        const pySrc = [
            "import importlib",
            'm = importlib.import_module("..sibling", package="pkg.a.b")',
            'p = importlib.import_module(f"..plugins.{name}", package="pkg.a.b")',
            "",
        ].join("\n");
        const pyRes = extractFile("pkg/a/b/loader.py", pySrc, "python");
        assert.ok(
            pyRes.rawEdges.some((e) => e.relation === "imports" && e.specifier === "pkg.a.sibling"),
            "Python ..sibling with package=pkg.a.b resolves to pkg.a.sibling",
        );
        assert.ok(
            pyRes.rawEdges.some((e) => e.relation === "dynamic_load" && e.prefixDir === "pkg.a.plugins."),
            "Python ..plugins.{name} with package=pkg.a.b resolves prefixDir to pkg.a.plugins.",
        );

        // Non-export obj.prop = require(...) must not emit reexports
        const jsSrc = [
            "const config = {};",
            'config.db = require("./db");',
            'exports.api = require("./api");',
            'module.exports = require("./core");',
            "",
        ].join("\n");
        const jsRes = extractFile("src/index.js", jsSrc, "typescript");
        assert.equal(
            jsRes.rawEdges.some((e) => e.relation === "reexports" && e.specifier === "./db"),
            false,
            "config.db = require() does not emit bogus reexports",
        );
        assert.ok(
            jsRes.rawEdges.some(
                (e) => e.relation === "reexports" && e.specifier === "./api" && e.exportedName === "api",
            ),
            "exports.api = require() emits named reexports",
        );
        assert.ok(
            jsRes.rawEdges.some((e) => e.relation === "reexports" && e.specifier === "./core" && !e.exportedName),
            "module.exports = require() emits star reexports",
        );

        // Java public/protected fields, enum constants, and interface methods are exported
        const javaSrc = [
            "public class Demo {",
            "  public int pubField = 1;",
            '  protected String protField = "a";',
            "  private int privField = 2;",
            "}",
            "public interface Runner {",
            "  void run();",
            "  private void secret() {}",
            "}",
            "public enum Color { RED, GREEN }",
            "",
        ].join("\n");
        const javaRes = extractFile("src/Demo.java", javaSrc, "java");
        const byName = new Map(javaRes.nodes.map((n) => [n.name, n]));
        assert.equal(byName.get("pubField")?.exported, true);
        assert.equal(byName.get("protField")?.exported, true);
        assert.equal(byName.get("privField")?.exported, false);
        assert.equal(byName.get("run")?.exported, true);
        assert.equal(byName.get("secret")?.exported, false);
        assert.equal(byName.get("RED")?.exported, true);
        assert.equal(byName.get("GREEN")?.exported, true);

        // isWithinRoot rejects non-existent paths under outbound symlinks and dangling symlinks
        const outer = makeTempDir("sym-outer");
        const repo = join(outer, "repo");
        const secretDir = join(outer, "secret");
        try {
            mkdirSync(repo, { recursive: true });
            mkdirSync(secretDir, { recursive: true });
            symlinkSync(secretDir, join(repo, "escape"));
            symlinkSync(join(secretDir, "nonexistent-target"), join(repo, "dangling"));

            assert.equal(
                isWithinRoot(join(repo, "escape", "new-file.txt"), repo),
                false,
                "non-existent child under outbound symlink is rejected",
            );
            assert.equal(isWithinRoot(join(repo, "dangling"), repo), false, "dangling outbound symlink is rejected");
            assert.equal(
                isWithinRoot(join(repo, "dangling", "nested.txt"), repo),
                false,
                "child under dangling outbound symlink is rejected",
            );
            assert.equal(
                isWithinRoot(join(repo, "src", "new-file.txt"), repo),
                true,
                "normal non-existent path inside root is allowed",
            );
        } finally {
            rmSync(outer, { recursive: true, force: true });
        }
    });
});

describe("graph storage: refresh, fingerprint and seed fixes", () => {
    const REPO_ROOT = resolve(import.meta.dirname, "..", "..");

    function runGit(cwd, args) {
        return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    }

    function withTmpDir(prefix, fn) {
        const dir = mkdtempSync(join(tmpdir(), prefix));
        try {
            return fn(dir);
        } finally {
            invalidateGraphCaches();
            closeSqliteStores();
            rmSync(dir, { recursive: true, force: true });
        }
    }

    async function withTmpDirAsync(prefix, fn) {
        const dir = mkdtempSync(join(tmpdir(), prefix));
        try {
            return await fn(dir);
        } finally {
            invalidateGraphCaches();
            closeSqliteStores();
            rmSync(dir, { recursive: true, force: true });
        }
    }

    describe("graph, storage, retrieval and secret paths", () => {
        it("unifies sensitive/secret path detection across paths.js, spans.js, and walkDir (git + filesystem)", () => {
            assert.strictEqual(isSensitivePathFromPaths, isSensitivePathFromSpans);
            for (const seg of [".ssh", ".aws", ".gnupg", ".kube", ".docker", ".azure", ".gcloud"]) {
                assert.equal(SENSITIVE_DIR_SEGMENTS.has(seg), true, `SENSITIVE_DIR_SEGMENTS missing ${seg}`);
                assert.equal(SKIP_DIRS.has(seg), true, `SKIP_DIRS missing ${seg}`);
            }

            const blocked = [
                ".env",
                ".env.local",
                ".envrc",
                ".pgpass",
                ".my.cnf",
                ".git-credentials",
                "secrets/vault.kdbx",
                "keys/prod.ppk",
                "vpn/corp.ovpn",
                "sec/ring.gpg",
                "sec/key.age",
                ".ssh/id_ed25519",
                ".aws/credentials",
                ".gnupg/pubring.kbx",
                ".kube/config",
                ".docker/config.json",
                ".azure/accessTokens.json",
                ".gcloud/credentials.db",
                "nested/.aws/config",
            ];
            for (const p of blocked) {
                assert.equal(isSensitivePathFromPaths(p), true, `isSensitivePath should block ${p}`);
            }

            const allowed = [
                ".env.example",
                ".env.sample",
                ".env.template",
                ".env.defaults",
                ".env.dist",
                ".env.schema",
                "src/index.js",
                "config/settings.json",
            ];
            for (const p of allowed) {
                assert.equal(isSensitivePathFromPaths(p), false, `isSensitivePath should allow ${p}`);
            }

            const seedRepo = (root) => {
                mkdirSync(join(root, "src"), { recursive: true });
                writeFileSync(join(root, "src", "app.js"), "export const ok = 1;\n");
                for (const f of [
                    ".env.example",
                    ".env.sample",
                    ".env.template",
                    ".env.defaults",
                    ".env.dist",
                    ".env.schema",
                ]) {
                    writeFileSync(join(root, f), "KEY=placeholder\n");
                }
                for (const f of [
                    ".envrc",
                    ".pgpass",
                    ".my.cnf",
                    ".git-credentials",
                    "vault.kdbx",
                    "key.ppk",
                    "vpn.ovpn",
                    "sec.gpg",
                    "sec.age",
                ]) {
                    writeFileSync(join(root, f), "SECRET=do-not-index\n");
                }
                for (const d of [".ssh", ".aws", ".gnupg", ".kube", ".docker", ".azure", ".gcloud"]) {
                    mkdirSync(join(root, d), { recursive: true });
                    writeFileSync(join(root, d, "config.json"), '{"secret":true}\n');
                }
            };

            // 1) Non-git filesystem walker
            withTmpDir("plexer-sec-fs-", (root) => {
                seedRepo(root);
                const rels = walkDir(root, [".aws", ".ssh"]).map((p) => p.slice(root.length + 1).replace(/\\/g, "/"));
                assert.ok(rels.includes("src/app.js"));
                for (const f of [
                    ".env.example",
                    ".env.sample",
                    ".env.template",
                    ".env.defaults",
                    ".env.dist",
                    ".env.schema",
                ]) {
                    assert.ok(rels.includes(f), `filesystem walkDir must allow ${f}`);
                }
                for (const r of rels) {
                    assert.equal(isSensitivePathFromPaths(r), false, `filesystem walkDir leaked sensitive path: ${r}`);
                }
            });

            // 2) Git-backed walker (git ls-files)
            withTmpDir("plexer-sec-git-", (root) => {
                runGit(root, ["init"]);
                seedRepo(root);
                const rels = walkDir(root, [".aws", ".ssh"]).map((p) => p.slice(root.length + 1).replace(/\\/g, "/"));
                assert.ok(rels.includes("src/app.js"));
                for (const f of [
                    ".env.example",
                    ".env.sample",
                    ".env.template",
                    ".env.defaults",
                    ".env.dist",
                    ".env.schema",
                ]) {
                    assert.ok(rels.includes(f), `git walkDir must allow ${f}`);
                }
                for (const r of rels) {
                    assert.equal(isSensitivePathFromPaths(r), false, `git walkDir leaked sensitive path: ${r}`);
                }
            });
        });

        it("poolReadBlocksToBudget preserves --hashes anchors and source lines without undefined", () => {
            withTmpDir("plexer-hashes-pool-", (root) => {
                mkdirSync(join(root, "src"), { recursive: true });
                const mkLines = (tag, count) =>
                    Array.from(
                        { length: count },
                        (_, i) => `export const ${tag}_${i + 1} = "${"x".repeat(45)}_${i + 1}";`,
                    ).join("\n") + "\n";
                writeFileSync(join(root, "src", "a.js"), mkLines("alpha", 120));
                writeFileSync(join(root, "src", "b.js"), mkLines("beta", 120));

                const rA = readSpans(root, ["src/a.js:L1-L120"], { hashes: true, full: true, noGraph: true });
                const rB = readSpans(root, ["src/b.js:L1-L120"], { hashes: true, full: true, noGraph: true });
                const pooled = poolReadBlocksToBudget([...rA.blocks, ...rB.blocks], { poolBytes: 2400 });

                assert.equal(pooled.length, 2);
                for (const blk of pooled) {
                    assert.equal(blk.truncated, true, "block should have been re-materialized to fit pool budget");
                    assert.doesNotMatch(
                        blk.code,
                        /: undefined\b/,
                        "pooled --hashes block must never emit undefined lines",
                    );
                    const codeLines = blk.code.split("\n").filter((l) => !l.startsWith("…"));
                    assert.ok(codeLines.length > 0);
                    for (const line of codeLines) {
                        assert.match(
                            line,
                            /^\d+#[0-9a-f]{2}: export const /,
                            `expected hashed source line, got: ${line}`,
                        );
                    }
                }
            });
        });

        it("the search index survives vanished source files", async () => {
            await withTmpDirAsync("plexer-vanished-", async (root) => {
                mkdirSync(join(root, "src"), { recursive: true });
                const keptPath = join(root, "src", "kept.js");
                const gonePath = join(root, "src", "gone.js");
                writeFileSync(keptPath, "export function keepAlive(x) { return x + 1; }\n");
                writeFileSync(gonePath, "export function vanishSoon(y) { return y * 2; }\n");

                await buildGraph(root);
                const ctxDir = contextDirFor(root);
                const graph = loadGraphCached(ctxDir);
                assert.ok(graph && graph.nodes.length > 0);

                // Delete src/gone.js after indexing to simulate mid-edit/vanished file
                unlinkSync(gonePath);

                // Indexing a graph that still names the vanished file must not throw ENOENT
                buildSearchIndex(ctxDir, graph, { root, docsDigest: "" });
                assert.equal(pointersFor(root, "keep alive")[0], "src/kept.js:L1-L1");
                assert.equal(pointersFor(root, "vanish soon")[0], "src/gone.js:L1-L1");
            });
        });

        it("buildGraph wires SQLite git history, a question may keep to several folders, and git history evicts syncedHeadCache on cache clear", async () => {
            await withTmpDirAsync("plexer-git-wired-", async (root) => {
                mkdirSync(join(root, "src", "net"), { recursive: true });
                mkdirSync(join(root, "src", "db"), { recursive: true });
                mkdirSync(join(root, "src", "other"), { recursive: true });

                runGit(root, ["init"]);
                runGit(root, ["config", "user.email", "test@plexer.local"]);
                runGit(root, ["config", "user.name", "Plexer Test"]);

                // 3 co-change commits for schema + migration
                for (let i = 1; i <= 3; i++) {
                    writeFileSync(join(root, "src", "db", "schema.js"), `export const SCHEMA_V = ${i};\n`);
                    writeFileSync(join(root, "src", "db", "migration.js"), `export const MIG_V = ${i};\n`);
                    runGit(root, ["add", "."]);
                    runGit(root, ["commit", "-m", `update database schema and migration step ${i}`]);
                }

                writeFileSync(join(root, "src", "net", "socket.js"), "export const MAX_WAIT = 42000;\n");
                writeFileSync(join(root, "src", "other", "extra.js"), "export const MAX_EXTRA_WAIT = 1;\n");
                runGit(root, ["add", "."]);
                runGit(root, ["commit", "-m", "resolve phantom keepalive hangup race"]);

                // Build graph ONLY — must automatically populate SQLite git history without manual syncGitHistoryIndex()
                await buildGraph(root);
                const ctxDir = contextDirFor(root);

                // The co-change table is populated by buildGraph
                const partners = queryCochangePartners(ctxDir, ["src/db/schema.js"]);
                assert.equal(partners.length, 1);
                assert.equal(partners[0].partner, "src/db/migration.js");

                // Several folders exclude out-of-scope src/other/extra.js
                assert.ok(pointersFor(root, "max wait schema").some((pointer) => pointer.startsWith("src/other/")));
                const files = new Set(
                    pointersFor(root, "max wait schema", ["src/net", "src/db"]).map((pointer) => pointer.split(":")[0]),
                );
                assert.ok(files.has("src/net/socket.js") && files.has("src/db/schema.js"), [...files].join(", "));
                assert.equal(
                    [...files].some((file) => file.startsWith("src/other/")),
                    false,
                );

                // Evicting caches via invalidateGraphCaches clears syncedHeadCache so recreated DB rebuilds tables at same HEAD
                invalidateGraphCaches(ctxDir);
                rmSync(ctxDir, { recursive: true, force: true });
                const rebuilt = syncGitHistoryIndex(root, ctxDir);
                assert.equal(rebuilt.available, true);
                assert.equal(
                    rebuilt.cached,
                    false,
                    "must rebuild after invalidateGraphCaches + DB recreation at same HEAD",
                );
                assert.equal(queryCochangePartners(ctxDir, ["src/db/schema.js"]).length, 1);

                // Legacy src/util/git-history.js exported API remains intact
                const legacy = analyzeGitHistory(root, ctxDir);
                assert.ok(legacy.commitsScanned >= 4);
                const untouched = untouchedCoChanges(["src/db/schema.js"], legacy);
                assert.ok(Array.isArray(untouched));
            });
        });

        it("grepGraph blocks parent-dir symlink swaps", async () => {
            // grepGraph safe-path cache blocks parent directory symlink swap on long-lived graph
            if (process.platform !== "win32") {
                await withTmpDirAsync("plexer-grep-symlink-", async (outer) => {
                    const repo = join(outer, "repo");
                    const outside = join(outer, "outside");
                    mkdirSync(join(repo, "src", "sub"), { recursive: true });
                    mkdirSync(outside, { recursive: true });
                    writeFileSync(join(repo, "src", "sub", "target.js"), "export const TOKEN = 'INSIDE_SAFE_TOKEN';\n");
                    writeFileSync(join(outside, "target.js"), "export const TOKEN = 'OUTSIDE_SECRET_LEAK';\n");

                    await buildGraph(repo);
                    const graph = loadGraphCached(contextDirFor(repo));

                    // First grep populates safePathCache with absFile === realFile
                    const first = grepGraph(graph, repo, "INSIDE_SAFE_TOKEN");
                    assert.equal(first.totalHits, 1);

                    // Swap parent directory src/sub with a symlink pointing outside repo
                    rmSync(join(repo, "src", "sub"), { recursive: true, force: true });
                    symlinkSync(outside, join(repo, "src", "sub"));

                    // Second grep reusing the SAME cached graph object MUST NOT read outside/target.js
                    const second = grepGraph(graph, repo, "OUTSIDE_SECRET_LEAK");
                    assert.equal(
                        second.totalHits,
                        0,
                        "grepGraph must reject swapped parent-dir symlink even when safePathCache is warm",
                    );
                });
            }
        });

        it("worktree SQLite bootstrap uses VACUUM INTO on non-empty WAL and validates via PRAGMA quick_check", async () => {
            await withTmpDirAsync("plexer-worktree-wal-", async (outer) => {
                const parent = join(outer, "parent");
                const wt = join(outer, "wt");
                mkdirSync(join(parent, "src"), { recursive: true });

                runGit(parent, ["init"]);
                runGit(parent, ["config", "user.email", "test@plexer.local"]);
                runGit(parent, ["config", "user.name", "Plexer Test"]);
                writeFileSync(join(parent, "src", "a.js"), "export function alpha() { return 1; }\n");
                runGit(parent, ["add", "."]);
                runGit(parent, ["commit", "-m", "initial"]);

                await buildGraph(parent);
                const parentCtx = contextDirFor(parent);
                const parentDbPath = sqliteStorePath(parentCtx);

                // Force uncommitted WAL frames in parent's live DB
                const liveWriter = new DatabaseSync(parentDbPath);
                try {
                    liveWriter.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;");
                    liveWriter
                        .prepare("INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)")
                        .run("wal_sentinel", "live-wal-ok");
                    assert.ok(
                        existsSync(`${parentDbPath}-wal`) && statSync(`${parentDbPath}-wal`).size > 0,
                        "expected non-empty parent WAL",
                    );

                    runGit(parent, ["worktree", "add", "-b", "wt-branch", wt]);
                    const prep = prepareWorktreeDeltaIndex(wt);
                    assert.equal(
                        prep.bootstrapped,
                        true,
                        "worktree bootstrap should succeed against live non-empty WAL",
                    );

                    const wtDbPath = sqliteStorePath(contextDirFor(wt));
                    const checkDb = new DatabaseSync(wtDbPath, { readOnly: true });
                    try {
                        const qc = checkDb.prepare("PRAGMA quick_check(1)").get();
                        assert.equal(Object.values(qc)[0], "ok");
                        const sentinel = checkDb.prepare("SELECT value FROM meta WHERE key = 'wal_sentinel'").get();
                        assert.equal(
                            sentinel?.value,
                            "live-wal-ok",
                            "WAL-resident commit must be preserved in worktree snapshot",
                        );
                    } finally {
                        checkDb.close();
                    }
                } finally {
                    liveWriter.close();
                }
            });
        });

        it("verified-fixes.js is deleted and makeContractKey dead export is removed from contract-facts.js", () => {
            assert.equal(existsSync(join(REPO_ROOT, "src", "storage", "verified-fixes.js")), false);
            assert.equal("makeContractKey" in contractFacts, false);
        });
    });
});

describe("graph storage: design decisions", () => {
    function makeTempDir(prefix) {
        return mkdtempSync(join(tmpdir(), `plexer-design-${prefix}-`));
    }

    function writeFiles(root, files) {
        for (const [rel, content] of Object.entries(files)) {
            const abs = join(root, rel);
            mkdirSync(join(abs, ".."), { recursive: true });
            writeFileSync(abs, content, "utf8");
        }
    }

    test("unwired worktree-delta overlay API is removed while prepareWorktreeDeltaIndex still bootstraps linked worktrees", async () => {
        assert.equal("worktreeDeltaDbPath" in worktreeMod, false, "worktreeDeltaDbPath must be removed");
        assert.equal("writeWorktreeDeltaOverlay" in worktreeMod, false, "writeWorktreeDeltaOverlay must be removed");
        assert.equal("readWorktreeOverlayGraph" in worktreeMod, false, "readWorktreeOverlayGraph must be removed");
        assert.equal(typeof worktreeMod.resolveWorktreeBase, "function");
        assert.equal(typeof worktreeMod.collectWorktreeGitDelta, "function");
        assert.equal(typeof worktreeMod.prepareWorktreeDeltaIndex, "function");

        const parent = makeTempDir("wt-parent");
        const wtRoot = makeTempDir("wt-linked");
        rmSync(wtRoot, { recursive: true, force: true });
        try {
            const git = (cwd, args) =>
                execFileSync("git", args, {
                    cwd,
                    stdio: ["ignore", "pipe", "pipe"],
                    env: {
                        ...process.env,
                        GIT_AUTHOR_NAME: "Plexer Test",
                        GIT_AUTHOR_EMAIL: "test@example.com",
                        GIT_COMMITTER_NAME: "Plexer Test",
                        GIT_COMMITTER_EMAIL: "test@example.com",
                    },
                });
            writeFiles(parent, {
                ".gitignore": "plexer/\n",
                "src/a.js": "export function alpha() { return 1; }\n",
                "src/b.js": "import { alpha } from './a.js';\nexport function beta() { return alpha() + 1; }\n",
            });
            git(parent, ["init", "-q"]);
            git(parent, ["add", "."]);
            git(parent, ["commit", "-q", "-m", "init"]);

            await buildGraph(parent, { graphOnly: true });
            const parentDb = sqliteStorePath(contextDirFor(parent));
            const parentMtime = statSync(parentDb).mtimeMs;

            git(parent, ["worktree", "add", "-q", "-b", "wt-linked", wtRoot]);
            writeFileSync(join(wtRoot, "src/c.js"), "export function gamma() { return 3; }\n", "utf8");

            const prep = worktreeMod.prepareWorktreeDeltaIndex(wtRoot, { computeDelta: true });
            assert.equal(prep.bootstrapped, true, "prepareWorktreeDeltaIndex bootstraps from parent snapshot");
            assert.equal(prep.isWorktree, true);
            assert.deepEqual(prep.delta.added, ["src/c.js"]);
            assert.equal(statSync(parentDb).mtimeMs, parentMtime, "parent SQLite store must not be mutated");

            const second = worktreeMod.prepareWorktreeDeltaIndex(wtRoot);
            assert.equal(second.bootstrapped, false);
            assert.equal(second.alreadyInitialized, true);
        } finally {
            closeSqliteStores(contextDirFor(parent));
            closeSqliteStores(contextDirFor(wtRoot));
            rmSync(wtRoot, { recursive: true, force: true });
            rmSync(parent, { recursive: true, force: true });
        }
    });

    test("modules.js drops dead hasConcepts/labelOf scaffolding and PHP require/include extraction works without unreachable handler", async () => {
        const idx = moduleIndex("/unused");
        assert.equal("hasConcepts" in idx, false, "dead hasConcepts property removed");
        assert.equal("labelOf" in idx, false, "dead labelOf property removed");
        assert.equal(idx.conceptOf("src/a.js"), null);
        assert.equal(dirLabel("src/blast/modules.js"), "src/blast/");
        assert.equal(parentDir("src/blast/"), "src/");
        assert.equal(shortLabel("  src/blast/  "), "src/blast/");

        await warmGrammars(["x.php"]);
        const phpSrc = [
            "<?php",
            "require_once './boot.php';",
            "include './helpers.php';",
            "function run() { return 1; }",
            "",
        ].join("\n");
        const extracted = extractFile("src/app.php", phpSrc, "php");
        const importSpecs = extracted.rawEdges.filter((e) => e.relation === "imports").map((e) => e.specifier);
        assert.ok(importSpecs.includes("./boot.php"), `expected ./boot.php import, got ${JSON.stringify(importSpecs)}`);
        assert.ok(
            importSpecs.includes("./helpers.php"),
            `expected ./helpers.php import, got ${JSON.stringify(importSpecs)}`,
        );
    });

    test("linkTestsForGraph excludes CHA interface_dispatch edges while retaining extracted call/import test links", () => {
        const graph = {
            nodes: [
                { id: "src/service.ts", path: "src/service.ts", kind: "file", name: "service.ts" },
                { id: "src/service.ts#EmailSender.send", path: "src/service.ts", kind: "method", name: "send" },
                { id: "src/other.ts", path: "src/other.ts", kind: "file", name: "other.ts" },
                { id: "src/other.ts#SmsSender.send", path: "src/other.ts", kind: "method", name: "send" },
                { id: "src/real.ts", path: "src/real.ts", kind: "file", name: "real.ts" },
                { id: "src/real.ts#directFn", path: "src/real.ts", kind: "function", name: "directFn" },
                { id: "test/notifier.test.ts", path: "test/notifier.test.ts", kind: "file", name: "notifier.test.ts" },
                {
                    id: "test/notifier.test.ts#runTest",
                    path: "test/notifier.test.ts",
                    kind: "function",
                    name: "runTest",
                },
            ],
            edges: [
                { source: "src/service.ts", relation: "contains", target: "src/service.ts#EmailSender.send" },
                { source: "src/other.ts", relation: "contains", target: "src/other.ts#SmsSender.send" },
                { source: "src/real.ts", relation: "contains", target: "src/real.ts#directFn" },
                { source: "test/notifier.test.ts", relation: "contains", target: "test/notifier.test.ts#runTest" },
                // Noisy CHA dispatch edges (both confidence-tagged and relation-tagged forms)
                {
                    source: "test/notifier.test.ts#runTest",
                    relation: "calls",
                    target: "src/service.ts#EmailSender.send",
                    confidence: "interface_dispatch",
                },
                {
                    source: "test/notifier.test.ts#runTest",
                    relation: "interface_dispatch",
                    target: "src/other.ts#SmsSender.send",
                },
                // Genuine extracted call edge
                {
                    source: "test/notifier.test.ts#runTest",
                    relation: "calls",
                    target: "src/real.ts#directFn",
                    confidence: "extracted",
                },
            ],
        };

        const links = linkTestsForGraph(graph);
        assert.deepEqual(
            links.testsForSymbol("src/service.ts#EmailSender.send"),
            [],
            "confidence=interface_dispatch must not link test to symbol",
        );
        assert.deepEqual(
            links.testsForFile("src/service.ts"),
            [],
            "confidence=interface_dispatch must not link test to file",
        );
        assert.deepEqual(
            links.testsForSymbol("src/other.ts#SmsSender.send"),
            [],
            "relation=interface_dispatch must not link test to symbol",
        );
        assert.deepEqual(
            links.testsForFile("src/other.ts"),
            [],
            "relation=interface_dispatch must not link test to file",
        );
        assert.deepEqual(
            links.testsForSymbol("src/real.ts#directFn"),
            [{ testFile: "test/notifier.test.ts", kind: "symbol_call" }],
            "extracted calls edge must still link test to symbol",
        );
    });

    test("multiline HTML elements extract mount_link anchors while script/style bodies are ignored", async () => {
        const root = makeTempDir("html-multiline");
        const outDir = contextDirFor(root);
        try {
            writeFiles(root, {
                "public/index.html": [
                    "<!doctype html>",
                    "<html>",
                    "  <head>",
                    "    <style>",
                    "      #style-fake, [data-style-fake] { color: red; }",
                    "    </style>",
                    "  </head>",
                    "  <body>",
                    "    <div",
                    '      title="a > b"',
                    '      id="app-root"',
                    '      data-mount="root"',
                    "      data-boot-flag",
                    "    ></div>",
                    "    <script>",
                    '      const snippet = `<div id="script-fake" data-script-fake="1"></div>`;',
                    "    </script>",
                    "  </body>",
                    "</html>",
                    "",
                ].join("\n"),
                "src/mount-id.js": 'export function bootId() { return document.getElementById("app-root"); }\n',
                "src/mount-data.js": 'export function bootData() { return document.querySelector("[data-mount]"); }\n',
                "src/mount-flag.js":
                    'export function bootFlag() { return document.querySelector("[data-boot-flag]"); }\n',
                "src/fake-ref.js": [
                    "export function fake() {",
                    '  document.getElementById("script-fake");',
                    '  document.querySelector("[data-script-fake]");',
                    '  document.querySelector("[data-style-fake]");',
                    "}",
                    "",
                ].join("\n"),
            });

            await buildGraph(root, { graphOnly: true });
            const { graph } = readGraphFromSqlite(outDir);
            const mounts = graph.edges.filter((e) => e.source === "public/index.html" && e.relation === "mount_link");
            const targets = new Set(mounts.map((e) => e.target));

            assert.equal(
                targets.has("src/mount-id.js"),
                true,
                `expected multiline id mount_link, got ${JSON.stringify(mounts)}`,
            );
            assert.equal(
                targets.has("src/mount-data.js"),
                true,
                `expected multiline data-mount mount_link, got ${JSON.stringify(mounts)}`,
            );
            assert.equal(
                targets.has("src/mount-flag.js"),
                true,
                `expected multiline boolean data-boot-flag mount_link, got ${JSON.stringify(mounts)}`,
            );
            assert.equal(
                targets.has("src/fake-ref.js"),
                false,
                `script/style bodies must not emit mount_link, got ${JSON.stringify(mounts)}`,
            );
        } finally {
            closeSqliteStores(outDir);
            rmSync(root, { recursive: true, force: true });
        }
    });

    test("writeCards and listExistingCards normalize relative outDir without self-pruning written cards", () => {
        const tmpBase = makeTempDir("cards-rel");
        const absOut = join(tmpBase, "cards-out");
        const relOut = relative(process.cwd(), absOut);
        assert.equal(relOut.startsWith("/"), false, `expected relative path, got ${relOut}`);

        try {
            const graphV1 = {
                nodes: [
                    { id: "src/a.js", path: "src/a.js", kind: "file", name: "a.js", span: "L1-L3" },
                    {
                        id: "src/a.js#alpha",
                        path: "src/a.js",
                        kind: "function",
                        name: "alpha",
                        span: "L1-L3",
                        signature: "function alpha()",
                    },
                    { id: "src/b.js", path: "src/b.js", kind: "file", name: "b.js", span: "L1-L2" },
                ],
                edges: [],
            };

            const first = writeCards(graphV1, relOut);
            assert.equal(first.written, 2, "two cards written");
            assert.equal(first.pruned, 0, "relative outDir must not prune newly written cards");
            assert.equal(existsSync(join(absOut, "src/a.md")), true, "src/a.md exists on disk");
            assert.equal(existsSync(join(absOut, "src/b.md")), true, "src/b.md exists on disk");

            writeIndex(relOut, first.files, graphV1);
            assert.equal(existsSync(join(absOut, "INDEX.md")), true, "INDEX.md written via relative outDir");

            // Second pass drops src/b.js: src/b.md must be pruned while src/a.md and INDEX.md remain
            const graphV2 = {
                nodes: graphV1.nodes.filter((n) => n.path === "src/a.js"),
                edges: [],
            };
            const second = writeCards(graphV2, relOut);
            assert.equal(second.written, 1);
            assert.equal(second.pruned, 1, "stale card pruned via relative outDir");
            assert.equal(existsSync(join(absOut, "src/a.md")), true, "active card preserved");
            assert.equal(existsSync(join(absOut, "src/b.md")), false, "stale card removed");
            assert.equal(existsSync(join(absOut, "INDEX.md")), true, "INDEX.md must never be pruned");
            assert.match(readFileSync(join(absOut, "src/a.md"), "utf8"), /alpha/);
        } finally {
            rmSync(tmpBase, { recursive: true, force: true });
        }
    });

    test("GS-187: seedGraph copies SQLite index from a local clone origin with shared commit ancestry", async (t) => {
        const base = makeTempDir("plexer-seed-ancestry-");
        t.after(() => {
            closeSqliteStores();
            rmSync(base, { recursive: true, force: true });
        });
        const origin = join(base, "origin");
        const clone = join(base, "clone");
        mkdirSync(join(origin, "src"), { recursive: true });
        writeFileSync(join(origin, "src/core.js"), "export const core = 42;\n", "utf8");
        initGitCommit(origin, "initial");
        await buildGraph(origin, { quiet: true });
        closeSqliteStores(join(origin, "plexer"));
        execFileSync("git", ["clone", "-q", origin, clone], { stdio: "pipe" });
        const res = seedGraph(clone);
        assert.equal(res.seeded, true);
        assert.equal(resolve(res.from), resolve(origin));
        assert.equal(
            existsSync(sqliteStorePath(join(clone, "plexer"))),
            true,
            "seeded clone must receive index.sqlite",
        );
        closeSqliteStores(join(clone, "plexer"));
    });
});
