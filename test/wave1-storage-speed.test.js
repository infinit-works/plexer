import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { buildGraph } from "../src/graph/build.js";
import { ensureFreshGraph } from "../src/graph/refresh.js";
import { loadExtractCacheFiles } from "../src/graph/extract-cache.js";
import { FRICTION_EVENTS_RING_CAP, closeSqliteStores, computeNormalizedShingles, decodeRawEdges, decodeShingleHashes, encodeRawEdges, encodeShingleHashes, getHealthFindings, getLatestHealthRun, getRepoCounts, insertHealthFindingsBatch, insertHealthRun, listFrictionEvents, listHealthRuns, openSqliteStore, prepareStmt, queryAstShingles, recordFrictionEvent, sqliteStoreExists, sqliteStorePath } from "../src/storage/sqlite-store.js";
import {
    collectWorktreeGitDelta,
    detectGitWorktree,
    prepareWorktreeDeltaIndex,
    resolveWorktreeBase,
} from "../src/storage/worktree.js";
import {
    READ_ONLY_REFRESH_AWAIT_MS,
    awaitPendingRepoBuildForCli,
    maybeRecordDaemonCliFriction,
} from "../src/daemon/plexerd.js";
import { graphRevStamp } from "../src/viz/serve.js";
import { readGraphRevision } from "../src/context/graph-store.js";
import { contextDirFor } from "../src/util/paths.js";
import * as canonicalSpans from "../src/util/spans.js";
import { detectCompactionReset } from "../src/hooks/session.js";

function makeTempDir(prefix) {
    return mkdtempSync(join(tmpdir(), `plexer-w1ss-${prefix}-`));
}

function writeFiles(root, files) {
    for (const [rel, content] of Object.entries(files)) {
        const abs = join(root, rel);
        mkdirSync(join(abs, ".."), { recursive: true });
        writeFileSync(abs, content, "utf8");
    }
}

function git(cwd, args) {
    return execFileSync("git", args, {
        cwd,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        env: {
            ...process.env,
            GIT_AUTHOR_NAME: "Plexer Test",
            GIT_AUTHOR_EMAIL: "test@plexer.local",
            GIT_COMMITTER_NAME: "Plexer Test",
            GIT_COMMITTER_EMAIL: "test@plexer.local",
        },
    });
}

test("Task 2a: encodeRawEdges / decodeRawEdges deflate compression & legacy JSON fallback", () => {
    const sampleEdges = Array.from({ length: 120 }, (_, i) => ({
        source: `src/mod/file${i % 5}.js#handler${i}`,
        relation: "calls",
        name: `helperFn${i % 7}`,
        file: `src/mod/file${i % 5}.js`,
        line: 10 + i,
        sites: [10 + i],
    }));
    const rawJson = JSON.stringify(sampleEdges);
    const encoded = encodeRawEdges(sampleEdges);
    assert.ok(encoded instanceof Uint8Array, "large rawEdges must deflate into Uint8Array BLOB");
    assert.equal(encoded[0], 0x50); // 'P'
    assert.equal(encoded[1], 0x58); // 'X'
    assert.equal(encoded[2], 0x5a); // 'Z'
    assert.equal(encoded[3], 0x01); // version 1
    assert.ok(encoded.byteLength < rawJson.length * 0.25, `expected >4x compression, got ${encoded.byteLength} vs ${rawJson.length}`);
    assert.deepEqual(decodeRawEdges(encoded), sampleEdges);

    // Small payload stays plain JSON string
    const tiny = encodeRawEdges([]);
    assert.equal(typeof tiny, "string");
    assert.deepEqual(decodeRawEdges(tiny), []);

    // Legacy uncompressed JSON string fallback
    assert.deepEqual(decodeRawEdges(rawJson), sampleEdges);

    // PXZ1: base64 text prefix fallback
    const b64Payload = `PXZ1:${Buffer.from(encoded.subarray(4)).toString("base64")}`;
    assert.deepEqual(decodeRawEdges(b64Payload), sampleEdges);
});

test("Task 2b: new SQLite tables (ast_shingles, health_runs, health_findings, friction_events ring buffer) & canonical getRepoCounts", async () => {
    const root = makeTempDir("schema");
    try {
        writeFiles(root, {
            "package.json": JSON.stringify({ name: "schema-fixture", version: "1.0.0" }),
            "README.md": "# Schema Fixture\nSee `src/math.js` for math helpers.\n",
            "src/math.js": [
                "export function sumPositive(items) {",
                "  let total = 0;",
                "  for (const val of items) {",
                "    if (val > 0) total += val;",
                "  }",
                "  return total;",
                "}",
                "export function sumPositiveClone(list) {",
                "  let acc = 0;",
                "  for (const num of list) {",
                "    if (num > 0) acc += num;",
                "  }",
                "  return acc;",
                "}",
            ].join("\n"),
        });

        await buildGraph(root, { graphOnly: true });
        const outDir = contextDirFor(root);
        // Default build does NOT emit .graph/wiring.json
        assert.equal(existsSync(join(outDir, ".graph", "wiring.json")), false, "wiring.json must be opt-in");

        const store = openSqliteStore(outDir);

        // Verify compressed raw_edges_json roundtrips via extract-cache
        const loadedCache = loadExtractCacheFiles(outDir, ["src/math.js"], { rawEdgesOnly: true });
        assert.ok(loadedCache.has("src/math.js"));

        // Canonical getRepoCounts accepts store, raw DatabaseSync, and outDir
        const fromStore = getRepoCounts(store);
        const fromDb = getRepoCounts(store.db);
        const fromDir = getRepoCounts(outDir);
        assert.deepEqual(fromStore, fromDb);
        assert.deepEqual(fromStore, fromDir);
        assert.equal(fromStore.codeFiles, 1);
        assert.ok(fromStore.artifactFiles >= 2, "package.json and README.md are artifact files");
        assert.equal(fromStore.files, fromStore.codeFiles + fromStore.artifactFiles);
        assert.equal(fromStore.symbols, 2);
        assert.ok(fromStore.edges > 0);
        assert.ok(fromStore.graphVersion >= 1);

        // AST shingles populated and alpha-normalized clones match identically
        const shingles = queryAstShingles(store, "src/math.js");
        assert.equal(shingles.length, 2);
        const s1 = shingles.find((s) => s.symbolId.endsWith("#sumPositive"));
        const s2 = shingles.find((s) => s.symbolId.endsWith("#sumPositiveClone"));
        assert.ok(s1 && s2);
        assert.deepEqual([...s1.hashes], [...s2.hashes], "alpha-renamed clone functions must have identical normalized shingles");
        assert.deepEqual([...decodeShingleHashes(encodeShingleHashes(s1.hashes))], [...s1.hashes]);

        // health_runs & health_findings CRUD
        const runId = insertHealthRun(store, {
            gitSha: "abc1234",
            scope: "src/",
            objectiveScore: 91.5,
            dimScores: { dead_code: 100, clones: 83 },
            findingsCount: 2,
            waivedCount: 1,
        });
        assert.ok(runId > 0);
        insertHealthFindingsBatch(store, runId, [
            {
                rule: "clone_pair",
                category: "duplication",
                severity: "warn",
                file: "src/math.js",
                startLine: 8,
                endLine: 14,
                symbol: "sumPositiveClone",
                message: "Duplicate logic of sumPositive",
                waived: false,
            },
            {
                rule: "unused_export",
                category: "dead_code",
                severity: "info",
                file: "src/math.js",
                startLine: 1,
                endLine: 7,
                symbol: "sumPositive",
                message: "Public API export",
                waived: true,
                waiverReason: "public library entry",
            },
        ]);
        const latestRun = getLatestHealthRun(store, "src/");
        assert.equal(latestRun.id, runId);
        assert.equal(latestRun.objectiveScore, 91.5);
        assert.equal(latestRun.dimScores.clones, 83);
        assert.equal(listHealthRuns(store, 5).length, 1);
        assert.equal(getHealthFindings(store, runId).length, 2);
        assert.equal(getHealthFindings(store, runId, { waived: true }).length, 1);
        assert.equal(getHealthFindings(store, runId, { rule: "clone_pair" }).length, 1);

        // friction_events ring-buffer capped strictly at 500
        for (let i = 0; i < FRICTION_EVENTS_RING_CAP + 25; i++) {
            recordFrictionEvent(store, {
                kind: "cli_error",
                command: `ask q${i}`,
                durationMs: 10 + i,
                detail: `err-${i}`,
            });
        }
        const totalRows = Number(prepareStmt(store, "SELECT COUNT(*) AS c FROM friction_events").get().c);
        assert.equal(totalRows, FRICTION_EVENTS_RING_CAP);
        const recent = listFrictionEvents(store, { limit: 5 });
        assert.equal(recent.length, 5);
        assert.equal(recent[0].detail, `err-${FRICTION_EVENTS_RING_CAP + 24}`);

        // Verify additive upgrade on an existing v4 DB missing the 4 new tables
        store.db.exec("DROP TABLE friction_events; DROP TABLE health_findings; DROP TABLE health_runs; DROP TABLE ast_shingles;");
        closeSqliteStores(outDir);
        const reopened = openSqliteStore(outDir);
        const upgradedTables = reopened.db
            .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('ast_shingles','health_runs','health_findings','friction_events')")
            .all()
            .map((r) => r.name)
            .sort();
        assert.deepEqual(upgradedTables, ["ast_shingles", "friction_events", "health_findings", "health_runs"]);
        assert.equal(getRepoCounts(reopened).symbols, 2, "additive migration must preserve existing graph tables");
    }
    finally {
        closeSqliteStores(contextDirFor(root));
        rmSync(root, { recursive: true, force: true });
    }
});

test("Task 1: incremental 1-file refresh skips unchanged artifacts, updates shingles, and keeps wiring.json opt-in", async () => {
    const root = makeTempDir("inc");
    try {
        writeFiles(root, {
            "package.json": JSON.stringify({ name: "inc-fixture", version: "1.0.0" }),
            "README.md": "# Inc Fixture\nUses `src/core.js`.\n",
            "src/core.js": [
                "export function computeScore(a, b) {",
                "  const s = a + b;",
                "  return s > 10 ? s * 2 : s;",
                "}",
            ].join("\n"),
            "src/caller.js": [
                "import { computeScore } from './core.js';",
                "export function runCaller(x) {",
                "  return computeScore(x, 5);",
                "}",
            ].join("\n"),
        });

        await buildGraph(root, { graphOnly: true });
        const outDir = contextDirFor(root);
        assert.equal(existsSync(join(outDir, ".graph", "wiring.json")), false);

        const v1 = getRepoCounts(outDir).graphVersion;

        // Body-only edit to src/core.js (keeps signature/interface identical)
        writeFileSync(
            join(root, "src/core.js"),
            [
                "export function computeScore(a, b) {",
                "  const s = a + b + 1;",
                "  if (s < 0) return 0;",
                "  return s > 10 ? s * 3 : s;",
                "}",
            ].join("\n"),
            "utf8",
        );
        const t0 = performance.now();
        const refreshed = await ensureFreshGraph(root);
        const elapsedMs = performance.now() - t0;
        assert.equal(refreshed.refreshed, true);
        assert.ok(elapsedMs < 250, `expected fast incremental refresh, took ${elapsedMs.toFixed(1)}ms`);
        const countsAfter = getRepoCounts(outDir);
        assert.ok(countsAfter.graphVersion > v1);
        assert.equal(countsAfter.symbols, 2);

        const store = openSqliteStore(outDir);
        const updatedShingle = queryAstShingles(store, "src/core.js")[0];
        assert.equal(updatedShingle.endLine, 5, "shingle line span must reflect edited body");

        // Explicit opt-in exportWiring writes .graph/wiring.json
        await buildGraph(root, { graphOnly: true, exportWiring: true });
        assert.equal(existsSync(join(outDir, ".graph", "wiring.json")), true);
    }
    finally {
        closeSqliteStores(contextDirFor(root));
        rmSync(root, { recursive: true, force: true });
    }
});

test("Task 3: git worktree detection, read-only parent base, fast delta bootstrap, and overlay graph", async () => {
    const parent = makeTempDir("wt-parent");
    const wtRoot = makeTempDir("wt-child");
    const claudeWt = join(parent, ".claude", "worktrees", "agent-wt");
    rmSync(wtRoot, { recursive: true, force: true });
    try {
        writeFiles(parent, {
            ".gitignore": "plexer/\n.claude/\n",
            "src/a.js": "export function alpha(x) {\n  return x + 1;\n}\n",
            "src/b.js": "import { alpha } from './a.js';\nexport function beta(x) {\n  return alpha(x) * 2;\n}\n",
            "src/c.js": "export function gamma(x) {\n  return x - 1;\n}\n",
        });
        git(parent, ["init", "-b", "main"]);
        git(parent, ["add", "."]);
        git(parent, ["commit", "-m", "init"]);

        // Build parent repo index
        await buildGraph(parent, { graphOnly: true });
        const parentDbPath = sqliteStorePath(contextDirFor(parent));
        const parentMtimeBefore = statSync(parentDbPath).mtimeMs;

        // Create standard worktree AND .claude/worktrees/* worktree
        git(parent, ["worktree", "add", "-b", "feat-delta", wtRoot]);
        mkdirSync(join(parent, ".claude", "worktrees"), { recursive: true });
        git(parent, ["worktree", "add", "-b", "feat-claude", claudeWt]);

        assert.equal(detectGitWorktree(parent).isWorktree, false);
        const wtInfo = detectGitWorktree(wtRoot);
        assert.equal(wtInfo.isWorktree, true);
        assert.equal(wtInfo.parentRoot, parent);
        const claudeInfo = detectGitWorktree(claudeWt);
        assert.equal(claudeInfo.isWorktree, true);
        assert.equal(claudeInfo.parentRoot, parent);

        // Submodule .git file must NOT be misclassified as worktree
        const fakeSub = makeTempDir("wt-sub");
        try {
            writeFileSync(join(fakeSub, ".git"), `gitdir: ${join(parent, ".git", "modules", "sub")}\n`, "utf8");
            assert.equal(detectGitWorktree(fakeSub).isWorktree, false);
        }
        finally {
            rmSync(fakeSub, { recursive: true, force: true });
        }

        // Modify 1 file and add 1 untracked file inside wtRoot
        writeFileSync(join(wtRoot, "src/a.js"), "export function alpha(x) {\n  return x + 42;\n}\n", "utf8");
        writeFileSync(join(wtRoot, "src/d.js"), "export function deltaFn(x) {\n  return x * 3;\n}\n", "utf8");

        const gitDelta = collectWorktreeGitDelta(wtRoot, parent);
        assert.deepEqual(gitDelta.modified, ["src/a.js"]);
        assert.deepEqual(gitDelta.added, ["src/d.js"]);
        assert.deepEqual(gitDelta.deleted, []);

        // Build worktree via fast parent-base delta path
        const wtBuild = await buildGraph(wtRoot, { graphOnly: true });
        assert.equal(wtBuild.seededFrom, parent);
        assert.ok(wtBuild.parsed <= 2, `worktree should parse only delta files, parsed=${wtBuild.parsed}`);
        assert.ok(wtBuild.reused >= 2, `worktree should reuse unchanged parent files, reused=${wtBuild.reused}`);
        assert.equal(statSync(parentDbPath).mtimeMs, parentMtimeBefore, "parent index.sqlite must never be mutated");

        // Verify read-only parent base resolution on claudeWt
        const baseInfo = resolveWorktreeBase(claudeWt);
        assert.equal(baseInfo.hasParentGraph, true);

        // prepareWorktreeDeltaIndex is idempotent once bootstrapped
        const secondPrep = prepareWorktreeDeltaIndex(wtRoot);
        assert.equal(secondPrep.bootstrapped, false);
        assert.equal(secondPrep.alreadyInitialized, true);
    }
    finally {
        closeSqliteStores(contextDirFor(parent));
        closeSqliteStores(contextDirFor(wtRoot));
        closeSqliteStores(contextDirFor(claudeWt));
        rmSync(wtRoot, { recursive: true, force: true });
        rmSync(parent, { recursive: true, force: true });
    }
});

test("Task 4: daemon awaitPendingRepoBuildForCli awaits read-only CLI bounded to 250ms & records friction telemetry", async () => {
    const root = makeTempDir("daemon");
    try {
        writeFiles(root, { "src/a.js": "export function a() { return 1; }\n" });
        await buildGraph(root, { graphOnly: true });
        const outDir = contextDirFor(root);
        const rt = {
            sqliteHasGraph: () => true,
            sqliteStoreExists,
            recordFrictionEvent,
            wiringPath: (d) => join(d, ".graph", "wiring.json"),
        };

        // Case 1: fast in-flight refresh (40ms) completes before read-only CLI proceeds
        let finished = false;
        const fastJob = new Promise((r) => setTimeout(() => { finished = true; r(); }, 40));
        const state1 = {
            repoRefreshChains: new Map([[root, fastJob]]),
            pendingRefreshTimers: new Map(),
        };
        const r1 = await awaitPendingRepoBuildForCli(state1, rt, root, true);
        assert.equal(r1.awaited, true);
        assert.equal(r1.timedOut, false);
        assert.equal(finished, true, "read-only CLI must await in-flight refresh");

        // Case 2: slow in-flight refresh (900ms) is bounded at READ_ONLY_REFRESH_AWAIT_MS (120ms)
        assert.equal(READ_ONLY_REFRESH_AWAIT_MS, 120);
        let slowTimer = null;
        const slowJob = new Promise((r) => {
            slowTimer = setTimeout(r, 900);
            slowTimer.unref();
        });
        const state2 = {
            repoRefreshChains: new Map([[root, slowJob]]),
            pendingRefreshTimers: new Map(),
        };
        const t0 = performance.now();
        const r2 = await awaitPendingRepoBuildForCli(state2, rt, root, true);
        const elapsed = performance.now() - t0;
        clearTimeout(slowTimer);
        assert.equal(r2.awaited, true);
        assert.equal(r2.timedOut, true);
        assert.ok(elapsed >= 90 && elapsed < 500, `expected ~120ms bound, got ${elapsed.toFixed(1)}ms`);

        // Case 3: friction telemetry records cli_error, slow_cli, exec_spill and respects PLEXER_TELEMETRY=0
        const prevTel = process.env.PLEXER_TELEMETRY;
        try {
            delete process.env.PLEXER_TELEMETRY;
            assert.equal(maybeRecordDaemonCliFriction(rt, root, ["map"], { exitCode: 0, stdout: "ok", stderr: "" }, 30), false);
            assert.equal(maybeRecordDaemonCliFriction(rt, root, ["badcmd"], { exitCode: 1, stdout: "", stderr: "unknown command" }, 20), true);
            assert.equal(maybeRecordDaemonCliFriction(rt, root, ["grep", "foo"], { exitCode: 0, stdout: "ok", stderr: "" }, 1250), true);
            assert.equal(maybeRecordDaemonCliFriction(rt, root, ["exec", "npm test"], { exitCode: 0, stdout: "full output saved to /tmp/plexer-exec-logs-1000/exec-1.log", stderr: "" }, 50), true);

            // Wait one event-loop turn for non-blocking setImmediate writes
            await new Promise((r) => setImmediate(r));
            const events = listFrictionEvents(outDir, { limit: 10 });
            assert.equal(events.length, 3);
            assert.deepEqual(events.map((e) => e.kind).sort(), ["cli_error", "exec_spill", "slow_cli"]);

            process.env.PLEXER_TELEMETRY = "0";
            assert.equal(maybeRecordDaemonCliFriction(rt, root, ["badcmd2"], { exitCode: 1, stdout: "", stderr: "err" }, 20), false);
        }
        finally {
            if (prevTel === undefined) delete process.env.PLEXER_TELEMETRY;
            else process.env.PLEXER_TELEMETRY = prevTel;
        }
    }
    finally {
        closeSqliteStores(contextDirFor(root));
        rmSync(root, { recursive: true, force: true });
    }
});

test("Task 5: graphRevStamp and readGraphRevision use live SQLite graph_version with legacy wiring.json fallback", async () => {
    const root = makeTempDir("revstamp");
    try {
        writeFiles(root, { "src/app.js": "export function start() { return 1; }\n" });
        await buildGraph(root, { graphOnly: true });
        const outDir = contextDirFor(root);
        assert.equal(existsSync(join(outDir, ".graph", "wiring.json")), false);

        const rev1 = graphRevStamp(outDir);
        const stateRev1 = readGraphRevision(root);
        assert.ok(rev1.startsWith("sql:v"), `expected sqlite graph_version rev stamp, got ${rev1}`);
        assert.equal(stateRev1.source, "sqlite");
        assert.equal(stateRev1.graphVersion, 1);

        // Edit file and refresh -> graph_version bumps and rev stamp changes without wiring.json
        writeFileSync(join(root, "src/app.js"), "export function start() { return 2; }\n", "utf8");
        await ensureFreshGraph(root);
        const rev2 = graphRevStamp(outDir);
        const stateRev2 = readGraphRevision(root);
        assert.notEqual(rev1, rev2);
        assert.equal(stateRev2.graphVersion, 2);

        // Legacy fallback when only .graph/wiring.json exists
        const legacyRoot = makeTempDir("rev-legacy");
        try {
            const legacyCtx = contextDirFor(legacyRoot);
            mkdirSync(join(legacyCtx, ".graph"), { recursive: true });
            writeFileSync(join(legacyCtx, ".graph", "wiring.json"), JSON.stringify({ meta: { version: 1 }, nodes: [], edges: [] }), "utf8");
            const lRev = graphRevStamp(legacyCtx);
            assert.ok(!lRev.startsWith("sql:") && lRev !== "missing");
            const lState = readGraphRevision(legacyRoot);
            assert.equal(lState.source, "wiring_json");
        }
        finally {
            rmSync(legacyRoot, { recursive: true, force: true });
        }
    }
    finally {
        closeSqliteStores(contextDirFor(root));
        rmSync(root, { recursive: true, force: true });
    }
});

test("Task 6: consolidated src/util/spans.js supports L1-L2, 1-2, symbol, and --full preservation", () => {
    assert.deepEqual(canonicalSpans.parseSpanSpec("src/a.js:L10-L25"), {
        raw: "src/a.js:L10-L25",
        file: "src/a.js",
        start: 10,
        end: 25,
        hasExplicitRange: true,
        symbol: null,
    });
    assert.deepEqual(canonicalSpans.parseSpanSpec("src/a.js:10-25"), {
        raw: "src/a.js:10-25",
        file: "src/a.js",
        start: 10,
        end: 25,
        hasExplicitRange: true,
        symbol: null,
    });
    assert.deepEqual(canonicalSpans.parseSpanSpec("src/a.js:MyClass.run"), {
        raw: "src/a.js:MyClass.run",
        file: "src/a.js",
        start: null,
        end: null,
        hasExplicitRange: false,
        symbol: "MyClass.run",
    });
    assert.deepEqual(canonicalSpans.parseSpan("src/a.js:12-30"), { path: "src/a.js", start: 12, end: 30 });
    assert.deepEqual(canonicalSpans.parsePointerSpan("src/a.js:12-30"), { file: "src/a.js", start: 12, end: 30 });
    assert.equal(canonicalSpans.hasFullFlag(["read", "--full", "src/a.js:1-10"]), true);
    assert.equal(canonicalSpans.hasFullFlag(["read", "--raw", "src/a.js:1-10"]), true);
    assert.deepEqual(
        canonicalSpans.preserveFullFlag(["read", "--full", "a:1-5", "b:1-5"], ["read", "a:1-5", "b:1-5"]),
        ["read", "a:1-5", "b:1-5", "--full"],
    );

    // Canonical span and compaction helpers are exported directly from their canonical modules
    assert.equal(typeof canonicalSpans.spanRange, "function");
    assert.equal(typeof canonicalSpans.fileReader, "function");
    assert.equal(typeof canonicalSpans.mergeSpan, "function");
    assert.equal(typeof detectCompactionReset, "function");

    // Verify shingle helper determinism
    const sh = computeNormalizedShingles("function f(a, b) { if (a > b) return a + 1; return b + 2; }");
    assert.ok(sh.tokenCount >= 10);
    assert.ok(sh.hashes.length > 0);
});
