import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
    computeHealthCasKey, HEALTH_CAS_PATH_SENTINEL, isHealthCasEnabled, pruneHealthCas,
    readHealthCasEntry, resolveHealthCasDir, writeHealthCasEntry,
} from "../src/health/health-cas.js";
import {
    HEALTH_AST_CACHE_VERSION, loadHealthAstCache, loadHealthTrend, rankFindingsByRisk,
    RULE_CATEGORY_MAP, saveHealthAstCache, saveHealthAstCacheDelta, saveHealthRun,
} from "../src/health/store.js";
import { closeSqliteStores, openSqliteStore, setSqliteMeta, withSqliteTransaction } from "../src/storage/sqlite-store.js";

function withTempDir(fn) {
    const dir = mkdtempSync(join(tmpdir(), "plexer-hcas-"));
    try {
        return fn(dir);
    } finally {
        closeSqliteStores();
        rmSync(dir, { recursive: true, force: true });
    }
}

function withEnv(overrides, fn) {
    const prev = {};
    for (const [k, v] of Object.entries(overrides)) {
        prev[k] = process.env[k];
        if (v === undefined) delete process.env[k];
        else process.env[k] = String(v);
    }
    try {
        return fn();
    } finally {
        for (const [k, v] of Object.entries(prev)) {
            if (v === undefined) delete process.env[k];
            else process.env[k] = v;
        }
    }
}

function collectCasFiles(casDir) {
    const out = [];
    for (const shard of readdirSync(casDir)) {
        const sp = join(casDir, shard);
        if (!statSync(sp).isDirectory()) continue;
        for (const f of readdirSync(sp)) {
            if (f.endsWith(".json")) out.push({ shardDir: sp, filePath: join(sp, f) });
        }
    }
    return out;
}

describe("Workstream H1 — Health AST CAS", () => {
    it("hydrates across different relPaths with exact file/id/symbolId rebasing parity and enforces 0o700/0o600 permissions", () => {
        withTempDir((tmp) => {
            const casDir = join(tmp, "health-cas");
            const srcPath = "src/v1/billing/charge.ts";
            const dstPath = "packages/payments/checkout.ts";
            const findings = [
                {
                    id: `${srcPath}:14:empty_catch`,
                    rule: "empty_catch",
                    category: "slop_correctness",
                    severity: "high",
                    file: srcPath,
                    line: 14,
                    endLine: 16,
                    symbol: "chargeCard",
                    symbolId: `${srcPath}::chargeCard`,
                    message: "Empty catch block swallows errors.",
                },
                {
                    id: `floating_promise:${srcPath}:29`,
                    rule: "floating_promise",
                    category: "slop_correctness",
                    severity: "medium",
                    file: srcPath,
                    line: 29,
                    endLine: 29,
                    symbol: "chargeCard",
                    message: "Unhandled promise.",
                },
            ];
            const imports = ["./ledger.js", "node:crypto"];
            const subblocks = [
                {
                    id: `${srcPath}#sub@L10-L24`,
                    file: srcPath,
                    symbolId: `${srcPath}#block@L10-L24`,
                    kind: "subblock",
                    startLine: 10,
                    endLine: 24,
                    tokenCount: 64,
                    hashes: new Uint32Array([11, 22, 33, 44, 55, 66]),
                },
            ];

            const ok = writeHealthCasEntry({
                version: HEALTH_AST_CACHE_VERSION,
                relPath: srcPath,
                zone: "production",
                robloxActive: false,
                contentHash: "deadbeef01234567",
                findings,
                imports,
                subblocks,
                casDir,
            });
            assert.equal(ok, true);

            // Inspect raw on-disk JSON to confirm sentinel normalization and POSIX permissions
            const files = collectCasFiles(casDir);
            assert.equal(files.length, 1);
            const rawOnDisk = JSON.parse(readFileSync(files[0].filePath, "utf8"));
            assert.equal(rawOnDisk.f[0].file, HEALTH_CAS_PATH_SENTINEL);
            assert.equal(rawOnDisk.f[0].id, `${HEALTH_CAS_PATH_SENTINEL}:14:empty_catch`);
            assert.equal(rawOnDisk.f[1].id, `floating_promise:${HEALTH_CAS_PATH_SENTINEL}:29`);
            assert.equal(rawOnDisk.sb[0].file, HEALTH_CAS_PATH_SENTINEL);
            assert.equal(rawOnDisk.sb[0].id, `${HEALTH_CAS_PATH_SENTINEL}#sub@L10-L24`);
            assert.equal(rawOnDisk.sb[0].symbolId, `${HEALTH_CAS_PATH_SENTINEL}#block@L10-L24`);
            assert.deepEqual(rawOnDisk.sb[0].hashes, [11, 22, 33, 44, 55, 66]);

            if (process.platform !== "win32") {
                assert.equal(statSync(casDir).mode & 0o777, 0o700, "CAS root dir must have 0o700 permissions");
                assert.equal(statSync(files[0].shardDir).mode & 0o777, 0o700, "CAS shard dir must have 0o700 permissions");
                assert.equal(statSync(files[0].filePath).mode & 0o777, 0o600, "CAS entry file must have 0o600 permissions");
            }

            // Read back under a completely different relPath with same extension, zone, robloxActive, contentHash
            const hit = readHealthCasEntry({
                version: HEALTH_AST_CACHE_VERSION,
                relPath: dstPath,
                zone: "production",
                robloxActive: false,
                contentHash: "deadbeef01234567",
                casDir,
            });
            assert.ok(hit, "moved path with identical bytes must hit Health CAS");
            assert.deepEqual(hit, {
                findings: [
                    {
                        id: `${dstPath}:14:empty_catch`,
                        rule: "empty_catch",
                        category: "slop_correctness",
                        severity: "high",
                        file: dstPath,
                        line: 14,
                        endLine: 16,
                        symbol: "chargeCard",
                        symbolId: `${dstPath}::chargeCard`,
                        message: "Empty catch block swallows errors.",
                    },
                    {
                        id: `floating_promise:${dstPath}:29`,
                        rule: "floating_promise",
                        category: "slop_correctness",
                        severity: "medium",
                        file: dstPath,
                        line: 29,
                        endLine: 29,
                        symbol: "chargeCard",
                        message: "Unhandled promise.",
                    },
                ],
                imports,
                subblocks: [
                    {
                        id: `${dstPath}#sub@L10-L24`,
                        file: dstPath,
                        symbolId: `${dstPath}#block@L10-L24`,
                        kind: "subblock",
                        startLine: 10,
                        endLine: 24,
                        tokenCount: 64,
                        hashes: [11, 22, 33, 44, 55, 66],
                    },
                ],
            });
        });
    });

    it("honors PLEXER_NO_HEALTH_CAS=1, PLEXER_HEALTH_CAS_DIR, and XDG_CACHE_HOME", () => {
        withTempDir((tmp) => {
            const disabledDir = join(tmp, "should-not-exist");
            const envOverrideDir = join(tmp, "env-override");
            const xdgDir = join(tmp, "xdg-cache");

            withEnv({ PLEXER_NO_HEALTH_CAS: "1", PLEXER_HEALTH_CAS_DIR: disabledDir }, () => {
                assert.equal(isHealthCasEnabled(), false);
                assert.equal(resolveHealthCasDir(), null);
                assert.equal(writeHealthCasEntry({
                    version: "v1",
                    relPath: "src/a.js",
                    zone: "production",
                    robloxActive: false,
                    contentHash: "h1",
                    findings: [],
                    casDir: disabledDir,
                }), false);
                assert.equal(readHealthCasEntry({
                    version: "v1",
                    relPath: "src/a.js",
                    zone: "production",
                    robloxActive: false,
                    contentHash: "h1",
                    casDir: disabledDir,
                }), null);
                assert.equal(existsSync(disabledDir), false, "disabled CAS must not create cache directory");
            });

            withEnv({ PLEXER_NO_HEALTH_CAS: undefined, PLEXER_HEALTH_CAS_DIR: envOverrideDir, XDG_CACHE_HOME: xdgDir }, () => {
                assert.equal(isHealthCasEnabled(), true);
                assert.equal(resolveHealthCasDir(), envOverrideDir);
            });

            withEnv({ PLEXER_NO_HEALTH_CAS: undefined, PLEXER_HEALTH_CAS_DIR: undefined, XDG_CACHE_HOME: xdgDir }, () => {
                assert.equal(resolveHealthCasDir(), join(xdgDir, "plexer", "health-cas"));
            });
        });
    });

    it("separates keys by version, zone, robloxActive, relExt, and contentHash", () => {
        withTempDir((tmp) => {
            const casDir = join(tmp, "cas-keys");
            const base = {
                version: "v4.6",
                relPath: "src/mod.luau",
                zone: "production",
                robloxActive: false,
                contentHash: "samehash123",
            };
            const kBase = computeHealthCasKey(base);
            const kVer = computeHealthCasKey({ ...base, version: "v4.7" });
            const kZone = computeHealthCasKey({ ...base, zone: "test" });
            const kRoblox = computeHealthCasKey({ ...base, robloxActive: true });
            const kExt = computeHealthCasKey({ ...base, relPath: "src/mod.ts" });
            const kHash = computeHealthCasKey({ ...base, contentHash: "otherhash456" });

            const all = new Set([kBase, kVer, kZone, kRoblox, kExt, kHash]);
            assert.equal(all.size, 6, "every key dimension must produce a distinct SHA-256 key");

            assert.equal(writeHealthCasEntry({ ...base, findings: [{ rule: "empty_catch", file: base.relPath, line: 2 }], casDir }), true);
            assert.notEqual(readHealthCasEntry({ ...base, casDir }), null);
            assert.equal(readHealthCasEntry({ ...base, version: "v4.7", casDir }), null);
            assert.equal(readHealthCasEntry({ ...base, zone: "test", casDir }), null);
            assert.equal(readHealthCasEntry({ ...base, robloxActive: true, casDir }), null);
            assert.equal(readHealthCasEntry({ ...base, relPath: "src/mod.ts", casDir }), null);
        });
    });

    it("evicts oldest entries under LRU maxEntries and maxBytes caps and fails open on disk errors", () => {
        withTempDir((tmp) => {
            const casDir = join(tmp, "cas-lru");
            const makeEntry = (i) => ({
                version: "v1",
                relPath: `src/f${i}.js`,
                zone: "production",
                robloxActive: false,
                contentHash: `hash-${i}`,
                findings: [{ id: `src/f${i}.js:1:debug_log`, rule: "debug_log", file: `src/f${i}.js`, line: 1, message: "x".repeat(180) }],
                imports: [],
                subblocks: [],
                casDir,
            });

            const written = [];
            for (let i = 0; i < 5; i++) {
                const e = makeEntry(i);
                assert.equal(writeHealthCasEntry({ ...e, pruneInterval: 100 }), true);
                const key = computeHealthCasKey(e);
                const fp = join(casDir, key.slice(0, 2), `${key}.json`);
                const t = new Date(Date.now() - (10 - i) * 10_000);
                utimesSync(fp, t, t);
                written.push(e);
            }

            const stats = pruneHealthCas(casDir, { maxEntries: 3 });
            assert.equal(stats.scanned, 5);
            assert.equal(stats.evicted, 2);
            assert.equal(stats.remainingEntries, 3);
            assert.equal(readHealthCasEntry(written[0]), null);
            assert.equal(readHealthCasEntry(written[1]), null);
            assert.notEqual(readHealthCasEntry(written[2]), null);
            assert.notEqual(readHealthCasEntry(written[3]), null);
            assert.notEqual(readHealthCasEntry(written[4]), null);

            // Immediate prune when custom maxBytes cap is passed on write
            assert.equal(writeHealthCasEntry({ ...makeEntry(5), maxBytes: 500, maxEntries: 10 }), true);
            assert.ok(collectCasFiles(casDir).length <= 2, "custom maxBytes cap must trigger immediate eviction");

            // Fail-open when CAS dir is a regular file (ENOTDIR) or read-only
            const blocker = join(tmp, "blocker-file");
            writeFileSync(blocker, "nope", "utf8");
            assert.equal(writeHealthCasEntry({ ...makeEntry(99), casDir: blocker }), false);
            assert.equal(readHealthCasEntry({ ...makeEntry(99), casDir: blocker }), null);

            if (process.platform !== "win32" && typeof process.getuid === "function" && process.getuid() !== 0) {
                const roDir = join(tmp, "ro-cas");
                mkdirSync(roDir, { mode: 0o500 });
                try {
                    assert.equal(writeHealthCasEntry({ ...makeEntry(98), casDir: roDir }), false);
                } finally {
                    chmodSync(roDir, 0o700);
                }
            }
        });
    });
});

describe("Workstream H1 — Per-Row SQLite health_file_cache & RULE_CATEGORY_MAP", () => {
    it("maps all new Wave 5 rules to expected health dimensions", () => {
        assert.equal(RULE_CATEGORY_MAP.floating_promise, "slop_correctness");
        assert.equal(RULE_CATEGORY_MAP.unsafe_sink, "slop_correctness");
        assert.equal(RULE_CATEGORY_MAP.hardcoded_secret, "slop_correctness");
        assert.equal(RULE_CATEGORY_MAP.test_only, "integrity_tests");
        assert.equal(RULE_CATEGORY_MAP.test_skip, "integrity_tests");
        assert.equal(RULE_CATEGORY_MAP.test_sleep, "integrity_tests");
        assert.equal(RULE_CATEGORY_MAP.tautological_assert, "integrity_tests");
        assert.equal(RULE_CATEGORY_MAP.env_var_drift, "integrity_tests");
    });

    it("performs per-row delta upserts and deletions while preserving untouched rows and invalidating stale versions", () => {
        withTempDir((tmp) => {
            const ctxDir = join(tmp, "ctx");
            const initial = {
                "src/a.js": { h: "h-a1", f: [{ rule: "empty_catch", file: "src/a.js", line: 3 }], im: ["./b.js"], sb: [] },
                "src/b.js": { h: "h-b1", f: [], im: [], sb: [] },
                "src/c.js": { h: "h-c1", f: [{ rule: "debug_log", file: "src/c.js", line: 9 }], im: null, sb: [] },
            };
            assert.equal(saveHealthAstCache(ctxDir, initial), true);
            assert.deepEqual(loadHealthAstCache(ctxDir), initial);

            // Delta update: upsert 1 file (src/b.js), add 1 file (src/d.js), delete 1 file (src/c.js)
            const deltaOk = saveHealthAstCacheDelta(
                ctxDir,
                {
                    "src/b.js": { h: "h-b2", f: [{ rule: "unsafe_sink", file: "src/b.js", line: 12 }], im: [], sb: [] },
                    "src/d.js": { h: "h-d1", f: [], im: ["./a.js"], sb: [] },
                },
                ["src/c.js"],
            );
            assert.equal(deltaOk, true);

            const afterDelta = loadHealthAstCache(ctxDir);
            assert.deepEqual(afterDelta, {
                "src/a.js": initial["src/a.js"],
                "src/b.js": { h: "h-b2", f: [{ rule: "unsafe_sink", file: "src/b.js", line: 12 }], im: [], sb: [] },
                "src/d.js": { h: "h-d1", f: [], im: ["./a.js"], sb: [] },
            });

            // Verify rows exist individually in SQLite health_file_cache table
            const store = openSqliteStore(ctxDir, { create: false, readOnly: true });
            const dbRows = store.db.prepare("SELECT path, hash, version FROM health_file_cache ORDER BY path").all();
            assert.deepEqual(dbRows.map((r) => [r.path, r.hash]), [
                ["src/a.js", "h-a1"],
                ["src/b.js", "h-b2"],
                ["src/d.js", "h-d1"],
            ]);

            // Version bump invalidates stale rows completely
            assert.equal(loadHealthAstCache(ctxDir, { version: 2 }), null);

            // Upserting a row at version 2 returns only the version-2 row while ignoring version-1 rows
            assert.equal(saveHealthAstCacheDelta(
                ctxDir,
                new Map([["src/d.js", { h: "h-d2", f: [], im: [], sb: [] }]]),
                [],
                { version: 2 },
            ), true);
            assert.deepEqual(loadHealthAstCache(ctxDir, { version: 2 }), {
                "src/d.js": { h: "h-d2", f: [], im: [], sb: [] },
            });
        });
    });

    it("falls back to legacy meta JSON cache when health_file_cache table is absent or empty", () => {
        withTempDir((tmp) => {
            const ctxDir = join(tmp, "ctx-legacy");
            const store = openSqliteStore(ctxDir, { create: true });
            const legacyFiles = { "src/legacy.js": { h: "old1", f: [], im: null, sb: [] } };
            withSqliteTransaction(store, () => {
                setSqliteMeta(store, "health_ast_cache_v1_json", JSON.stringify({
                    version: HEALTH_AST_CACHE_VERSION,
                    files: legacyFiles,
                }));
            });
            assert.deepEqual(loadHealthAstCache(ctxDir), legacyFiles);
        });
    });
});

describe("Workstream H1 — loadHealthTrend", () => {
    it("computes initial, improving, regressing, and stable trends across saved runs", () => {
        withTempDir((tmp) => {
            const ctxDir = join(tmp, "ctx-trend");

            // Empty store -> initial
            const empty = loadHealthTrend(ctxDir);
            assert.equal(empty.direction, "initial");
            assert.deepEqual(empty.runs, []);
            assert.equal(empty.latest, null);
            assert.equal(empty.previous, null);
            assert.equal(empty.scoreDelta, 0);
            assert.equal(empty.findingsDelta, 0);

            // Run 1 -> initial
            saveHealthRun(ctxDir, {
                gitSha: "aaa111111111",
                scope: "repo",
                objectiveScore: 72.5,
                dimScores: { slop_correctness: 70 },
                findings: [{ rule: "empty_catch", category: "slop_correctness", severity: "high", file: "src/a.js", line: 1, message: "m1" }, { rule: "debug_log", category: "slop_correctness", severity: "low", file: "src/a.js", line: 2, message: "m2" }, { rule: "debug_log", category: "slop_correctness", severity: "low", file: "src/a.js", line: 3, message: "m3" }],
            });
            const t1 = loadHealthTrend(ctxDir);
            assert.equal(t1.direction, "initial");
            assert.equal(t1.runs.length, 1);
            assert.equal(t1.latest.objectiveScore, 72.5);
            assert.equal(t1.previous, null);

            // Run 2 -> improving (+10.0 score, -2 findings)
            saveHealthRun(ctxDir, {
                gitSha: "bbb222222222",
                scope: "repo",
                objectiveScore: 82.5,
                dimScores: { slop_correctness: 85 },
                findings: [{ rule: "debug_log", category: "slop_correctness", severity: "low", file: "src/a.js", line: 3, message: "m3" }],
            });
            const t2 = loadHealthTrend(ctxDir);
            assert.equal(t2.direction, "improving");
            assert.equal(t2.scoreDelta, 10);
            assert.equal(t2.findingsDelta, -2);
            assert.equal(t2.runs.length, 2);
            assert.equal(t2.runs[0].gitSha, "aaa111111111", "runs must be ordered oldest-first");
            assert.equal(t2.runs[1].gitSha, "bbb222222222");

            // Run 3 -> regressing (-4.3 score, +3 findings)
            saveHealthRun(ctxDir, {
                gitSha: "ccc333333333",
                scope: "repo",
                objectiveScore: 78.2,
                dimScores: { slop_correctness: 78 },
                findings: Array.from({ length: 4 }, (_, i) => ({
                    rule: "empty_catch", category: "slop_correctness", severity: "high", file: "src/a.js", line: i + 1, message: `m${i}`,
                })),
            });
            const t3 = loadHealthTrend(ctxDir);
            assert.equal(t3.direction, "regressing");
            assert.equal(t3.scoreDelta, -4.3);
            assert.equal(t3.findingsDelta, 3);
            assert.equal(t3.runs.length, 3);
            assert.deepEqual(t3.runs.map((r) => r.gitSha), ["aaa111111111", "bbb222222222", "ccc333333333"]);

            // Separate scope does not pollute repo trend
            saveHealthRun(ctxDir, { gitSha: "ddd444444444", scope: "src/sub", objectiveScore: 99, findings: [] });
            const tRepoAfterSub = loadHealthTrend(ctxDir, { scope: "repo" });
            assert.equal(tRepoAfterSub.latest.gitSha, "ccc333333333");

            // Run 4 -> stable (0.0 score delta, 0 findings delta)
            saveHealthRun(ctxDir, {
                gitSha: "eee555555555",
                scope: "repo",
                objectiveScore: 78.2,
                dimScores: { slop_correctness: 78 },
                findings: Array.from({ length: 4 }, (_, i) => ({
                    rule: "empty_catch", category: "slop_correctness", severity: "high", file: "src/a.js", line: i + 1, message: `m${i}`,
                })),
            });
            const t4 = loadHealthTrend(ctxDir, { scope: "repo", limit: 3 });
            assert.equal(t4.direction, "stable");
            assert.equal(t4.scoreDelta, 0);
            assert.equal(t4.findingsDelta, 0);
            assert.equal(t4.runs.length, 3, "limit must cap returned history to most recent N runs");
            assert.deepEqual(t4.runs.map((r) => r.gitSha), ["bbb222222222", "ccc333333333", "eee555555555"]);
        });
    });
});

describe("Workstream H1 — rankFindingsByRisk", () => {
    it("prioritizes high-churn + high-fanIn + uncovered files and places introduced: true first", () => {
        const input = [
            { rule: "empty_catch", severity: "high", file: "src/cold.js", line: 10, message: "cold file" },
            { rule: "floating_promise", severity: "medium", file: "src/hot-hub.js", line: 22, message: "hot uncovered hub" },
            { rule: "debug_log", severity: "low", file: "src/new-change.js", line: 5, introduced: true, message: "newly introduced" },
            { rule: "empty_catch", severity: "high", file: "src/cold.js", line: 4, message: "earlier line tiebreaker" },
        ];
        const snapshot = structuredClone(input);

        const ranked = rankFindingsByRisk(input, {
            churnByFile: new Map([["src/hot-hub.js", 15], ["src/cold.js", 0], ["src/new-change.js", 0]]),
            fanInByFile: { "src/hot-hub.js": 15, "src/cold.js": 0, "src/new-change.js": 0 },
            uncoveredFiles: new Set(["src/hot-hub.js"]),
        });

        // Must not mutate input
        assert.deepEqual(input, snapshot);

        // Order: introduced: true first -> hot-hub (riskScore 24.3) -> cold L4 (riskScore 3.0) -> cold L10 (riskScore 3.0)
        assert.deepEqual(ranked.map((f) => `${f.file}:${f.line}`), [
            "src/new-change.js:5",
            "src/hot-hub.js:22",
            "src/cold.js:4",
            "src/cold.js:10",
        ]);

        // Verify exact formula rounding to 1 decimal:
        // hot-hub: 1.2 * (1 + log2(16)) * (1 + 0.5 * log2(16)) * 1.35 = 1.2 * 5 * 3 * 1.35 = 24.3
        assert.equal(ranked[1].riskScore, 24.3);
        assert.deepEqual(ranked[1].meta, { churn: 15, fanIn: 15, uncovered: true });

        // cold: 3.0 * (1 + 0) * (1 + 0) * 1 = 3.0
        assert.equal(ranked[2].riskScore, 3);
        assert.deepEqual(ranked[2].meta, { churn: 0, fanIn: 0, uncovered: false });

        // introduced low finding: 0.4 * 1 * 1 * 1 = 0.4, still placed first due to introduced: true
        assert.equal(ranked[0].riskScore, 0.4);
        assert.equal(ranked[0].introduced, true);
    });

    it("supports gitHistory file objects and preserves existing finding meta without polluting when signals are omitted", () => {
        const input = [
            { rule: "unsafe_sink", severity: "high", file: "src/api.js", line: 8, meta: { sink: "eval" } },
        ];
        const withGitObj = rankFindingsByRisk(input, {
            churnByFile: { "src/api.js": { commits: 7, churnScore: 7 } },
        });
        // 3.0 * (1 + log2(8)) * 1 * 1 = 12.0
        assert.equal(withGitObj[0].riskScore, 12);
        assert.deepEqual(withGitObj[0].meta, { sink: "eval", churn: 7 });

        const noSignals = rankFindingsByRisk(input);
        assert.equal(noSignals[0].riskScore, 3);
        assert.deepEqual(noSignals[0].meta, { sink: "eval" });
    });
});
