import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { describe, it } from "node:test";
import { createSpeculativeOracle } from "../src/blast/contract-oracle.js";
import {
    createWorkingCapsuleStore,
    formatConflictWarning,
    isTestOrScratchPath,
} from "../src/daemon/working-capsule.js";
import {
    clearFileHealthDetectorCache,
    detectTestTrapsInFile,
    detectUnsafeSinksInFile,
    getFileHealthDetectorCacheStats,
    runFileHealthDetectorsCached,
} from "../src/health/detectors.js";
import {
    clearPrewarmedHealthChecks,
    getHealthCheckCacheKey,
    getPrewarmedHealthCheck,
    runHealthCheck,
} from "../src/health/index.js";
import { closeSqliteStores, openSqliteStore } from "../src/storage/sqlite-store.js";
import {
    ensureVerifiedFixesTable,
    formatPriorFixHint,
    lookupVerifiedFix,
    MAX_VERIFIED_FIXES,
    normalizeErrorSignature,
    recordVerifiedFix,
} from "../src/storage/verified-fixes.js";

const REPO_ROOT = resolve(import.meta.dirname, "..");

function withTempDir(fn) {
    const dir = mkdtempSync(join(tmpdir(), "plexer-wave6-"));
    try {
        return fn(dir);
    } finally {
        closeSqliteStores(dir);
        rmSync(dir, { recursive: true, force: true });
    }
}

async function withTempDirAsync(fn) {
    const dir = mkdtempSync(join(tmpdir(), "plexer-wave6-"));
    try {
        return await fn(dir);
    } finally {
        closeSqliteStores(dir);
        rmSync(dir, { recursive: true, force: true });
    }
}

describe("Wave 6 — (a) unsafe_sink SQL placeholder & PRAGMA hygiene", () => {
    it("allows safe SQL ? and $N placeholder builders, local ph vars, static ternary cols, and local static pragma helpers", () => {
        const safeSqlFile = [
            "function forEachInChunk(items, chunkSize, fn) {",
            "    for (let off = 0; off < items.length; off += chunkSize) {",
            "        const slice = items.slice(off, off + chunkSize);",
            '        fn(slice, slice.map(() => "?").join(","));',
            "    }",
            "}",
            "export function safeQueries(db, ids, rawEdgesOnly) {",
            '    const cols = rawEdgesOnly ? "path, mtime_ms" : "path, mtime_ms, nodes_json";',
            '    const ph = ids.map(() => "?").join(", ");',
            '    const pgPh = ids.map((_, i) => `$${i + 1}`).join(", ");',
            '    const filled = new Array(ids.length).fill("?").join(",");',
            '    const repeated = "?,".repeat(ids.length).slice(0, -1);',
            '    const hasCol = (tbl, col) => Boolean(db.prepare(`SELECT 1 FROM pragma_table_info(\'${tbl}\') WHERE name = ?`).get(col));',
            '    const ok1 = hasCol("graph_edges", "sites_blob");',
            '    const ok2 = hasCol("ask_docs", "terms_blob");',
            '    db.prepare(`SELECT ${cols} FROM files WHERE path IN (${ids.map(() => "?").join(",")})`).all(...ids);',
            "    db.prepare(`SELECT * FROM nodes WHERE id IN (${ph})`).all(...ids);",
            "    db.query(`SELECT * FROM users WHERE id IN (${pgPh})`, ids);",
            "    db.prepare(`DELETE FROM items WHERE id IN (${filled})`).run(...ids);",
            "    db.prepare(`SELECT * FROM items WHERE id IN (${repeated})`).all(...ids);",
            "    forEachInChunk(ids, 100, (slice, chunkPh) => {",
            "        db.prepare(`SELECT * FROM nodes WHERE id IN (${chunkPh})`).all(...slice);",
            "    });",
            "    for (const tbl of ['users', 'sessions']) {",
            "        db.prepare(`SELECT 1 FROM pragma_table_info('${tbl}')`).all();",
            "    }",
            "    return [ok1, ok2];",
            "}",
        ].join("\n");

        const findings = detectUnsafeSinksInFile("src/db/queries.js", safeSqlFile);
        assert.deepEqual(findings, []);
    });

    it("still catches real SQLi including WHERE interpolation, raw ids.join, unvalidated IN, and exported pragma_table_info", () => {
        const unsafeSqlFile = [
            "export function vulnerable(db, userId, ids, userTable, rawIn) {",
            "    db.query(`SELECT * FROM users WHERE id = ${userId}`);",
            "    db.prepare(`DELETE FROM sessions WHERE id = ${userId}`).run();",
            '    db.query(`SELECT * FROM users WHERE id IN (${ids.join(",")})`);',
            "    db.query(`SELECT * FROM users WHERE id IN (${rawIn})`);",
            '    db.prepare(`SELECT * FROM ${userTable} WHERE id IN (${ids.map(() => "?").join(",")})`).all(...ids);',
            "}",
            "export function inspectArbitraryTable(tbl, db) {",
            "    return db.prepare(`SELECT 1 FROM pragma_table_info('${tbl}')`).all();",
            "}",
        ].join("\n");

        const findings = detectUnsafeSinksInFile("src/db/vuln.js", unsafeSqlFile);
        const lines = findings.filter((f) => f.rule === "unsafe_sink").map((f) => f.line);
        assert.deepEqual(lines, [2, 3, 4, 5, 6, 9]);
    });

    it("produces zero unsafe_sink false positives on plexer's own extract-cache.js and sqlite-store.js", () => {
        for (const rel of ["src/graph/extract-cache.js", "src/storage/sqlite-store.js"]) {
            const src = readFileSync(join(REPO_ROOT, rel), "utf8");
            const findings = detectUnsafeSinksInFile(rel, src).filter((f) => f.rule === "unsafe_sink");
            assert.deepEqual(findings, [], `expected 0 unsafe_sink findings in ${rel}`);
        }
    });
});

describe("Wave 6 — (b) Per-file detector cache & <5ms prewarmed health check", () => {
    it("caches detectTestTrapsInFile & detectUnsafeSinksInFile with exact equivalence, touchedLines filtering, and speedup", () => {
        const prevNoCas = process.env.PLEXER_NO_HEALTH_CAS;
        process.env.PLEXER_NO_HEALTH_CAS = "1";
        try {
            clearFileHealthDetectorCache();

            const bigProdLines = [
                'import { exec } from "node:child_process";',
                "export function entry(db, userId, dir) {",
                "    db.query(`SELECT * FROM users WHERE id = ${userId}`);",
                "    exec(`ls ${dir}`);",
            ];
            for (let i = 0; i < 600; i++) {
                bigProdLines.push(`    const v${i} = "safe string literal line ${i} with /regex/ and padding";`);
            }
            bigProdLines.push("    return userId;");
            bigProdLines.push("}");
            const bigProd = bigProdLines.join("\n");

            const direct = detectUnsafeSinksInFile("src/big.js", bigProd);
            const tCold0 = performance.now();
            const cold = runFileHealthDetectorsCached("src/big.js", bigProd, { zone: "production", diffMode: true });
            const coldMs = performance.now() - tCold0;
            assert.deepEqual(cold, direct);

            // Mutating returned finding must not poison cache
            cold[0].message = "MUTATED";

            const statsAfterCold = getFileHealthDetectorCacheStats();
            assert.equal(statsAfterCold.misses, 1);
            assert.equal(statsAfterCold.memHits, 0);

            const tWarm0 = performance.now();
            let warm;
            for (let k = 0; k < 20; k++) {
                warm = runFileHealthDetectorsCached("src/big.js", bigProd, { zone: "production", diffMode: true });
            }
            const warmAvgMs = (performance.now() - tWarm0) / 20;
            assert.deepEqual(warm, direct);
            assert.ok(warm[0].message !== "MUTATED", "cached entry must be isolated from caller mutations");
            assert.ok(warmAvgMs < coldMs || warmAvgMs < 0.5, `expected warm cache hit (${warmAvgMs.toFixed(3)}ms) faster than cold (${coldMs.toFixed(3)}ms)`);

            const statsAfterWarm = getFileHealthDetectorCacheStats();
            assert.equal(statsAfterWarm.misses, 1);
            assert.equal(statsAfterWarm.memHits, 20);

            // touchedLines filtering hits the same full-file cache entry without a miss
            const line3Only = runFileHealthDetectorsCached("src/big.js", bigProd, {
                zone: "production",
                diffMode: true,
                touchedLines: new Set([3]),
            });
            assert.deepEqual(line3Only, detectUnsafeSinksInFile("src/big.js", bigProd, { touchedLines: new Set([3]) }));
            assert.equal(getFileHealthDetectorCacheStats().misses, 1);

            // Test zone diffMode separation (diffMode=false vs diffMode=true)
            const testSrc = [
                'describe("suite", () => {',
                '    it.skip("skipped", () => {});',
                '    it.only("focused", () => { assert.ok(true); });',
                "});",
            ].join("\n");
            const testFull = runFileHealthDetectorsCached("test/a.test.js", testSrc, { zone: "test", diffMode: false });
            const testDiff = runFileHealthDetectorsCached("test/a.test.js", testSrc, { zone: "test", diffMode: true });
            assert.deepEqual(testFull, detectTestTrapsInFile("test/a.test.js", testSrc, { diffMode: false }));
            assert.deepEqual(testDiff, detectTestTrapsInFile("test/a.test.js", testSrc, { diffMode: true }));
            assert.equal(testFull.some((f) => f.rule === "test_skip"), false);
            assert.equal(testDiff.some((f) => f.rule === "test_skip"), true);

            // Changed content invalidates cache
            const modifiedProd = `${bigProd}\n// changed\n`;
            runFileHealthDetectorsCached("src/big.js", modifiedProd, { zone: "production", diffMode: true });
            assert.equal(getFileHealthDetectorCacheStats().misses, 4);
        } finally {
            if (prevNoCas === undefined) delete process.env.PLEXER_NO_HEALTH_CAS;
            else process.env.PLEXER_NO_HEALTH_CAS = prevNoCas;
        }
    });

    it("serves runHealthCheck in <5ms from speculativeOracle / getPrewarmedHealthCheck when (editGen, gitHead, opts) match", async () => {
        await withTempDirAsync(async (tmp) => {
            clearPrewarmedHealthChecks();
            const optsBase = { editGen: 7, gitHead: "abc123def456", noGit: true, stateless: true };
            const key1 = getHealthCheckCacheKey(tmp, optsBase);
            const keySame = getHealthCheckCacheKey(tmp, { ...optsBase });
            const keyDiffGen = getHealthCheckCacheKey(tmp, { ...optsBase, editGen: 8 });
            const keyDiffHead = getHealthCheckCacheKey(tmp, { ...optsBase, gitHead: "999999999999" });
            const keyDiffOnly = getHealthCheckCacheKey(tmp, { ...optsBase, only: "slop" });
            assert.equal(key1, keySame);
            assert.notEqual(key1, keyDiffGen);
            assert.notEqual(key1, keyDiffHead);
            assert.notEqual(key1, keyDiffOnly);

            const precomputed = {
                mode: "check",
                scope: "diff",
                basis: "working tree",
                changedFilesCount: 1,
                changedFiles: ["src/a.js"],
                durationMs: 12,
                score: { objective: 98, grade: "A", dimensions: {} },
                findings: [],
                introducedFindings: [],
                introducedCount: 0,
                preExistingCount: 0,
                ratchet: { passed: true },
                failCheck: { passed: true },
            };

            const oracle = createSpeculativeOracle({
                debounceMs: 0,
                computeFn: async () => ({
                    blastSummary: null,
                    coupledTests: [],
                    healthAlerts: [],
                    healthCheck: precomputed,
                    healthCheckKey: key1,
                }),
            });
            oracle.scheduleWarm(tmp, 7, 1, null);
            await new Promise((r) => setTimeout(r, 30));

            // Matching (editGen, gitHead, opts) hits oracle immediately in <5ms
            const hitDirect = getPrewarmedHealthCheck(tmp, { ...optsBase, speculativeOracle: oracle, graphRev: 1 });
            assert.equal(hitDirect, precomputed);

            const t0 = performance.now();
            const served = await runHealthCheck(tmp, { ...optsBase, speculativeOracle: oracle, graphRev: 1 });
            const elapsed = performance.now() - t0;
            assert.equal(served.cached, true);
            assert.equal(served.mode, "check");
            assert.equal(served.changedFilesCount, 1);
            assert.ok(elapsed < 5, `expected <5ms prewarmed serve, took ${elapsed.toFixed(2)}ms`);

            // Mismatched opts/editGen/gitHead must miss
            assert.equal(getPrewarmedHealthCheck(tmp, { ...optsBase, only: "slop", speculativeOracle: oracle, graphRev: 1 }), null);
            assert.equal(getPrewarmedHealthCheck(tmp, { ...optsBase, editGen: 8, speculativeOracle: oracle, graphRev: 1 }), null);
            assert.equal(getPrewarmedHealthCheck(tmp, { ...optsBase, gitHead: "deadbeef", speculativeOracle: oracle, graphRev: 1 }), null);

            // Custom hook fast-serve path
            const hooked = await runHealthCheck(tmp, {
                ...optsBase,
                getPrewarmedHealthCheck: (_root, { cacheKey }) => (cacheKey === key1 ? precomputed : null),
            });
            assert.equal(hooked.cached, true);
            assert.equal(hooked.score.objective, 98);
        });
    });
});

describe("Wave 6 — (c) Advisory Swarm Conflict Radar", () => {
    it("detects direct-file and 1-hop caller/callee conflicts across sessions, avoids self-conflicts, and expires on TTL", () => {
        withTempDir((tmp) => {
            const repo = join(tmp, "repo");
            mkdirSync(repo, { recursive: true });
            let clock = 1_000_000;
            const store = createWorkingCapsuleStore({ ttlMs: 30 * 60_000, nowFn: () => clock });

            const graph = {
                nodes: [
                    { id: "src/routes.js#handleLogin", path: "src/routes.js", kind: "function", name: "handleLogin" },
                    { id: "src/auth.js#verifyToken", path: "src/auth.js", kind: "function", name: "verifyToken" },
                    { id: "src/crypto.js#hmacDigest", path: "src/crypto.js", kind: "function", name: "hmacDigest" },
                    { id: "src/unrelated.js#renderFooter", path: "src/unrelated.js", kind: "function", name: "renderFooter" },
                ],
                edges: [
                    { source: "src/routes.js#handleLogin", target: "src/auth.js#verifyToken", relation: "calls" },
                    { source: "src/auth.js#verifyToken", target: "src/crypto.js#hmacDigest", relation: "calls" },
                ],
            };

            // Worker A edits src/auth.js (direct), Worker B edits caller src/routes.js,
            // Worker C edits callee src/crypto.js, Worker D edits unrelated file
            store.recordSessionTouch(repo, { sessionId: "worker-a", relFile: "src/auth.js", symbols: ["verifyToken"], now: clock });
            store.recordSessionTouch(repo, { sessionId: "worker-b", relFile: "src/routes.js", symbols: ["handleLogin"], now: clock });
            store.recordSessionTouch(repo, { sessionId: "worker-c", relFile: "src/crypto.js", symbols: ["hmacDigest"], now: clock });
            store.recordSessionTouch(repo, { sessionId: "worker-d", relFile: "src/unrelated.js", symbols: ["renderFooter"], now: clock });

            // Same sessionId (worker-a) must NEVER self-conflict on direct file
            const selfOnlyStore = createWorkingCapsuleStore({ ttlMs: 30 * 60_000, nowFn: () => clock });
            selfOnlyStore.recordSessionTouch(repo, { sessionId: "worker-a", relFile: "src/auth.js", symbols: ["verifyToken"], now: clock });
            const selfConflicts = selfOnlyStore.detectSessionConflicts(repo, {
                sessionId: "worker-a",
                relFile: "src/auth.js",
                symbols: ["verifyToken"],
                graph,
                now: clock,
            });
            assert.deepEqual(selfConflicts, { direct: [], cone: [] });
            assert.equal(formatConflictWarning(selfConflicts), "");

            // New session worker-z touching src/auth.js sees direct (worker-a) + 1-hop caller (worker-b) & callee (worker-c), NOT worker-d
            const conflicts = store.detectSessionConflicts(repo, {
                sessionId: "worker-z",
                relFile: "src/auth.js",
                symbols: ["verifyToken"],
                graph,
                windowMs: 15 * 60_000,
                now: clock + 5_000,
            });

            assert.equal(conflicts.direct.length, 1);
            assert.equal(conflicts.direct[0].sessionId, "worker-a");
            assert.equal(conflicts.direct[0].relFile, "src/auth.js");
            assert.deepEqual(conflicts.direct[0].overlapSymbols, ["verifyToken"]);

            assert.equal(conflicts.cone.length, 2);
            assert.deepEqual(conflicts.cone.map((c) => `${c.sessionId}:${c.relFile}:${c.direction}`), [
                "worker-b:src/routes.js:caller",
                "worker-c:src/crypto.js:callee",
            ]);

            const warning = store.formatConflictWarning(conflicts);
            assert.ok(warning.startsWith("[plexer swarm-radar] "));
            assert.ok(!warning.includes("\n"), "warning must be single-line");
            assert.match(warning, /worker-a on src\/auth\.js/);
            assert.match(warning, /worker-b on src\/routes\.js \(caller\)/);
            assert.match(warning, /worker-c on src\/crypto\.js \(callee\)/);
            assert.ok(!warning.includes("worker-d"));

            // Window expiry: after 16 minutes (> 15m windowMs), touches expire cleanly
            const expired = store.detectSessionConflicts(repo, {
                sessionId: "worker-z",
                relFile: "src/auth.js",
                symbols: ["verifyToken"],
                graph,
                windowMs: 15 * 60_000,
                now: clock + 16 * 60_000,
            });
            assert.deepEqual(expired, { direct: [], cone: [] });
            assert.equal(store.formatConflictWarning(expired), "");
        });
    });
});

describe("Wave 6 — (d) Deterministic capsule hygiene & test/temp scratch filtering", () => {
    it("filters test/temp scratch paths when production edits exist, keeps them when sole edits or explicitly requested, and is strictly deterministic", () => {
        withTempDir((tmp) => {
            const repo = join(tmp, "repo");
            mkdirSync(repo, { recursive: true });

            assert.equal(isTestOrScratchPath("test/auth.test.js"), true);
            assert.equal(isTestOrScratchPath("tests/test_auth.py"), true);
            assert.equal(isTestOrScratchPath("src/__tests__/auth.js"), true);
            assert.equal(isTestOrScratchPath("src/auth.spec.ts"), true);
            assert.equal(isTestOrScratchPath("/tmp/scratch.js"), true);
            assert.equal(isTestOrScratchPath("src/auth.js"), false);

            // 1. Mixed prod + test/temp edits -> edited: excludes test/temp noise
            const sMixed = createWorkingCapsuleStore({ nowFn: () => 5000 });
            sMixed.recordEdit(repo, { sessionId: "s1", relFile: "test/auth.test.js", symbols: ["t1"] });
            sMixed.recordEdit(repo, { sessionId: "s1", relFile: "tests/unit.py", symbols: ["t2"] });
            sMixed.recordEdit(repo, { sessionId: "s1", relFile: "src/__tests__/spec.ts", symbols: ["t3"] });
            sMixed.recordEdit(repo, { sessionId: "s1", relFile: "src/foo.spec.js", symbols: ["t4"] });
            sMixed.recordEdit(repo, { sessionId: "s1", relFile: "/tmp/scratch.js", symbols: ["tmpFn"] });
            sMixed.recordEdit(repo, { sessionId: "s1", relFile: "src/auth.js", symbols: ["verifyToken"] });

            const capProd = sMixed.formatCapsule(repo, { forSessionId: "s2" });
            assert.ok(capProd && capProd.includes("edited: src/auth.js (verifyToken)"));
            assert.ok(!capProd.includes("test/auth.test.js"));
            assert.ok(!capProd.includes("tests/unit.py"));
            assert.ok(!capProd.includes("src/__tests__/spec.ts"));
            assert.ok(!capProd.includes("src/foo.spec.js"));
            assert.ok(!capProd.includes("/tmp/scratch.js"));

            // Explicitly requesting includeTests shows them
            const capWithTests = sMixed.formatCapsule(repo, { forSessionId: "s2", includeTests: true });
            assert.ok(capWithTests && capWithTests.includes("test/auth.test.js"));

            // 2. Test-only edits -> still shown because they are the ONLY edits
            const sTestOnly = createWorkingCapsuleStore({ nowFn: () => 5000 });
            sTestOnly.recordEdit(repo, { sessionId: "s1", relFile: "test/only.test.js", symbols: ["caseA"] });
            const capTestOnly = sTestOnly.formatCapsule(repo, { forSessionId: "s2" });
            assert.ok(capTestOnly && capTestOnly.includes("edited: test/only.test.js (caseA)"));

            // 3. Strict determinism across different insertion orders and timestamps
            const storeA = createWorkingCapsuleStore({ nowFn: () => 10_000 });
            storeA.recordEdit(repo, { sessionId: "s1", relFile: "src/z.js", symbols: ["zeta", "alpha"], now: 10_001 });
            storeA.recordEdit(repo, { sessionId: "s1", relFile: "src/a.js", symbols: ["beta", "aardvark"], now: 10_050 });
            storeA.recordRead(repo, { sessionId: "s1", relFile: "src/m.js", span: "L50-L90", now: 10_010 });
            storeA.recordRead(repo, { sessionId: "s1", relFile: "src/m.js", span: "L1-L20", now: 10_090 });

            const storeB = createWorkingCapsuleStore({ nowFn: () => 999_000 });
            storeB.recordRead(repo, { sessionId: "s1", relFile: "src/m.js", span: "L1-L20", now: 999_001 });
            storeB.recordRead(repo, { sessionId: "s1", relFile: "src/m.js", span: "L50-L90", now: 999_002 });
            storeB.recordEdit(repo, { sessionId: "s1", relFile: "src/a.js", symbols: ["aardvark", "beta"], now: 999_003 });
            storeB.recordEdit(repo, { sessionId: "s1", relFile: "src/z.js", symbols: ["alpha", "zeta"], now: 999_004 });

            const outA = storeA.formatCapsule(repo, { forSessionId: "s2", now: 10_100 });
            const outB = storeB.formatCapsule(repo, { forSessionId: "s2", now: 999_100 });
            assert.equal(outA, outB, "capsule output must be byte-for-byte deterministic regardless of insertion order or timestamps");
        });
    });
});

describe("Wave 6 — (e) SQLite Verified Fix Memory (src/storage/verified-fixes.js)", () => {
    it("normalizes recurring error signatures stripping lines, hex addrs, temp paths, and timestamps", () => {
        const err1 = [
            "2026-12-07T01:11:58.123Z TypeError: Cannot read properties of undefined (reading 'token')",
            "    at verifyAuth (/tmp/plexer-run-a1b2/src/auth.js:42:17)",
            "    at handleReq (0x7fff5fbff8a0) (14.2ms)",
        ].join("\n");
        const err2 = [
            "2026-12-09 18:45:02 TypeError: Cannot read properties of undefined (reading 'token')",
            "    at verifyAuth (/tmp/plexer-run-z9y8/src/auth.js:109:4)",
            "    at handleReq (0x0000deadbeef) (1.8ms)",
        ].join("\n");

        const sig1 = normalizeErrorSignature(err1);
        const sig2 = normalizeErrorSignature(err2);
        assert.ok(sig1.length > 0);
        assert.equal(sig1, sig2);
        assert.ok(!sig1.includes("42"));
        assert.ok(!sig1.includes("0x7fff"));
        assert.ok(!sig1.includes("/tmp/"));
        assert.ok(!sig1.includes("2026-12-07"));
    });

    it("round-trips record/lookup/hint, lazily creates table, increments dedup hits, and enforces 200-row LRU cap", () => {
        withTempDir((tmp) => {
            // Lookup on a store where verified_fixes table does not yet exist returns null gracefully
            openSqliteStore(tmp, { create: true, readOnly: false });
            assert.equal(lookupVerifiedFix(tmp, "TypeError: boom"), null);

            const errV1 = "2026-12-07T01:00:00Z AssertionError: expected 200 got 401 at /tmp/run1/test.js:12:5";
            const errV2 = "2026-12-07T02:30:00Z AssertionError: expected 200 got 401 at /tmp/run2/test.js:88:9";

            const rec1 = recordVerifiedFix(tmp, {
                errorText: errV1,
                targetCmd: "node --test test/auth.test.js",
                failingFile: "src/auth.js",
                failingSymbol: "verifyToken",
                fixFiles: ["src/auth.js"],
                fixSymbols: ["verifyToken"],
                summary: "Handle expired JWT refresh header",
                now: 1_000,
            });
            assert.ok(rec1);
            assert.equal(rec1.hits, 1);

            // Second recording of normalized-equivalent error increments hits and merges fix files/symbols
            const rec2 = recordVerifiedFix(tmp, {
                errorText: errV2,
                targetCmd: "node --test test/auth.test.js",
                failingFile: "src/auth.js",
                failingSymbol: "verifyToken",
                fixFiles: ["src/session.js"],
                fixSymbols: ["refreshSession"],
                summary: "Handle expired JWT refresh header",
                now: 2_000,
            });
            assert.ok(rec2);
            assert.equal(rec2.id, rec1.id);
            assert.equal(rec2.hits, 2);
            assert.deepEqual(rec2.fixFiles, ["src/auth.js", "src/session.js"]);
            assert.deepEqual(rec2.fixSymbols, ["refreshSession", "verifyToken"]);

            const found = lookupVerifiedFix(tmp, errV2, {
                targetCmd: "node --test test/auth.test.js",
                failingFile: "src/auth.js",
            });
            assert.ok(found);
            assert.equal(found.hits, 2);
            assert.equal(found.summary, "Handle expired JWT refresh header");

            const hint = formatPriorFixHint(found);
            assert.ok(hint.startsWith("[plexer prior-fix] "));
            assert.ok(!hint.includes("\n"));
            assert.match(hint, /Handle expired JWT refresh header/);
            assert.match(hint, /src\/auth\.js/);
            assert.match(hint, /2x/);

            // Verify lazy ensureVerifiedFixesTable is idempotent
            const store = openSqliteStore(tmp, { create: false, readOnly: false });
            assert.equal(ensureVerifiedFixesTable(store), true);

            // Enforce bounded LRU max 200 rows
            for (let i = 0; i < 230; i++) {
                recordVerifiedFix(tmp, {
                    errorText: `SyntheticError_${i}: unique failure signature number_${i}`,
                    failingFile: `src/mod_${i}.js`,
                    fixFiles: [`src/mod_${i}.js`],
                    summary: `Fixed synthetic issue ${i}`,
                    now: 10_000 + i,
                });
            }

            const countRow = store.db.prepare("SELECT COUNT(*) AS cnt FROM verified_fixes").get();
            assert.equal(Number(countRow.cnt), MAX_VERIFIED_FIXES);
            assert.equal(MAX_VERIFIED_FIXES, 200);

            // Oldest entries (e.g., SyntheticError_0) were evicted; newest (SyntheticError_229) retained
            assert.equal(lookupVerifiedFix(tmp, "SyntheticError_0: unique failure signature number_0"), null);
            const newest = lookupVerifiedFix(tmp, "SyntheticError_229: unique failure signature number_229");
            assert.ok(newest);
            assert.equal(newest.summary, "Fixed synthetic issue 229");
        });
    });
});
