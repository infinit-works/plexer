import test, { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, fork } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { once } from "node:events";
import { buildGraph } from "../../src/index.js";
import { ask } from "../../src/ask/ask.js";
import { loadAskVocabCached, queryAskPostings, queryAskPostingsFast } from "../../src/ask/index-file.js";
import { checkGraph } from "../../src/graph/check.js";
import { seedGraph } from "../../src/graph/seed.js";
import { closeSqliteStores, computeNormalizedShingles, createBatchInserter, DatabaseSync, decodeRawEdges, decodeShingleHashes, encodeRawEdges, encodeShingleHashes, flushWiringJsonIfDirty, FRICTION_EVENTS_RING_CAP, getHealthFindings, getLatestHealthRun, getRepoCounts, getSqliteMeta, hasIncomingArtifact, insertHealthFindingsBatch, insertHealthRun, isSqliteWiringDirty, listFrictionEvents, listHealthRuns, openSqliteStore, prepareStmt, queryAstShingles, recordFrictionEvent, SQLITE_SCHEMA_VERSION, sqliteHasGraph, sqliteStoreExists, sqliteStorePath } from "../../src/storage/sqlite-store.js";
import { createTempTracker, initGitCommit, makeShortSocketDir } from "../helpers/git-fixture.js";
import { ensureFreshGraph } from "../../src/graph/refresh.js";
import { invalidateGraphCaches, loadGraphCached, readGraphRevision } from "../../src/context/graph-store.js";
import { wiringPath } from "../../src/context/node-file.js";
import { contextDirFor } from "../../src/util/paths.js";
import { serializeGraph, writeGraphStreaming } from "../../src/storage/wiring-io.js";
import { personalizedPageRank, preparePageRankTopology } from "../../src/ask/graph-rank.js";
import { computeStaticPagerankArray } from "../../src/ask/static-pr.js";
import { awaitPendingRepoBuildForCli, maybeRecordDaemonCliFriction, READ_ONLY_REFRESH_AWAIT_MS, startDaemon } from "../../src/daemon/plexerd.js";
import { sendDaemonRpc } from "../../src/util/socket-path.js";
import { runCli } from "../../src/cli/cli-main.js";
import { emptyExtractCache, extractSourceFiles, loadExtractCacheFiles } from "../../src/graph/extract-cache.js";
import { collectWorktreeGitDelta, detectGitWorktree, prepareWorktreeDeltaIndex, resolveWorktreeBase } from "../../src/storage/worktree.js";
import { graphRevStamp } from "../../src/viz/serve.js";
import * as canonicalSpans from "../../src/util/spans.js";
import { detectCompactionReset } from "../../src/hooks/session.js";
import { CAS_PATH_SENTINEL, computeAstCasKey, normalizeCasPayload, pruneAstCas, readAstCasEntry, rebaseCasPayload, writeAstCasEntry } from "../../src/graph/ast-cas.js";
import { createWorkingCapsuleStore } from "../../src/daemon/working-capsule.js";
import { clearReadSnapshots, computeGuardedReadDelta, recordReadSnapshot } from "../../src/ask/read-delta.js";
import { formatReadSpans, readSpans } from "../../src/ask/read-spans.js";
import { contentHash } from "../../src/util/id.js";

describe("sqlite: dirty-cone incremental updates", () => {
const { makeTempDir, cleanup } = createTempTracker("plexer-sqlite-cone-");

function normalizeGraphSnapshot(g) {
    const nodes = [...g.nodes]
        .map((n) => ({ id: n.id, kind: n.kind, name: n.name, path: n.path, span: n.span, exported: Boolean(n.exported) }))
        .sort((a, b) => a.id.localeCompare(b.id));
    const edges = [...g.edges]
        .map((e) => ({ source: e.source, target: e.target, relation: e.relation, confidence: e.confidence, typeOnly: Boolean(e.typeOnly) }))
        .sort((a, b) =>
            a.source.localeCompare(b.source) ||
            a.target.localeCompare(b.target) ||
            a.relation.localeCompare(b.relation),
        );
    return { nodes, edges };
}

after(() => {
    closeSqliteStores();
    cleanup();
});

describe("SQLite WAL Persistence, Postings, Dirty-Cone Parity, & Drift/Seed Edge Cases", () => {
    it("persists index.sqlite with 0 extract.*.json files, queries O(|Q|) postings, and preserves dirty-cone parity & .md wiring stability", async () => {
        const incRepo = makeTempDir("plexer-cone-inc-");
        const coldRepo = makeTempDir("plexer-cone-cold-");

        const initialFiles = {
            "README.md": "# Service Overview\nInitial documentation section.\n",
            "src/core.ts": [
                "export function computeDiscount(price: number): number {",
                "    return price * 0.9;",
                "}",
            ].join("\n") + "\n",
            "src/billing.ts": [
                'import { computeDiscount } from "./core";',
                "export function chargeOrder(amount: number): number {",
                "    return computeDiscount(amount);",
                "}",
            ].join("\n") + "\n",
            "src/legacy.ts": "export function deprecatedHook(): number { return 0; }\n",
            "src/extraA.ts": "export const alphaConst = 1;\n",
            "src/extraB.ts": "export const betaConst = 2;\n",
            "src/extraC.ts": "export const gammaConst = 3;\n",
        };
        for (const repo of [incRepo, coldRepo]) {
            for (const [rel, content] of Object.entries(initialFiles)) {
                const full = join(repo, rel);
                mkdirSync(join(full, ".."), { recursive: true });
                writeFileSync(full, content, "utf8");
            }
            initGitCommit(repo);
        }

        await buildGraph(incRepo, { force: true, exportWiring: true });
        const cacheDir = join(incRepo, "plexer", ".cache");
        assert.equal(existsSync(sqliteStorePath(join(incRepo, "plexer"))), true, "index.sqlite must be created");
        const extractJsonFiles = readdirSync(cacheDir).filter((f) => f.startsWith("extract.") && f.endsWith(".json"));
        assert.equal(extractJsonFiles.length, 0, "legacy extract.*.json files must not exist when index.sqlite is active");

        // Verify O(|Q|) queryAskPostings direct lookup across name, exact_ident and stem channels
        const postings = queryAskPostings(join(incRepo, "plexer"), {
            name: ["compute", "discount", "charge", "order"],
            exact_ident: ["from"],
            stem: ["discount", "order"],
        });
        assert.ok(postings && postings.docCount > 0, "queryAskPostings should return active corpus docCount");
        assert.ok(postings.docs instanceof Map && postings.docs.size >= 2, "queryAskPostings.docs must return matched documents");
        assert.ok(postings.postings.name.get("compute")?.length >= 1, "name postings must index identifier split compute");
        assert.ok(postings.postings.exact_ident.get("from")?.length >= 1, "exact_ident postings must index stopword token from");
        assert.ok(postings.postings.stem.get("discount")?.length >= 1, "stem postings must index discount");

        // .md-only doc update refreshes docs index WITHOUT touching wiring.json
        const wiringFile = join(incRepo, "plexer", ".graph", "wiring.json");
        const statBeforeMd = statSync(wiringFile);
        await new Promise((r) => setTimeout(r, 20));
        writeFileSync(
            join(incRepo, "README.md"),
            "# Service Overview\nUpdated quantum reconciliation architecture notes.\n",
            "utf8",
        );
        await buildGraph(incRepo);
        const statAfterMd = statSync(wiringFile);
        assert.equal(statAfterMd.mtimeMs, statBeforeMd.mtimeMs, ".md-only doc change must NOT rewrite wiring.json");
        assert.equal(statAfterMd.ino, statBeforeMd.ino, ".md-only doc change must preserve wiring.json inode");
        const docAsk = ask(incRepo, "quantum reconciliation architecture");
        assert.ok(
            docAsk.hits.some((h) => h.pointer?.startsWith("README.md:")),
            "ask must pick up updated markdown docs",
        );

        // Dirty-cone incremental rebuild parity vs cold build: modify 1 file, add 1 file, delete 1 file
        const updatedFiles = {
            "src/core.ts": [
                "export function computeDiscount(price: number): number {",
                "    return price * 0.85;",
                "}",
                "export function computeTax(price: number): number {",
                "    return price * 0.05;",
                "}",
            ].join("\n") + "\n",
            "src/reporting.ts": [
                'import { computeTax } from "./core";',
                "export function formatTaxLine(total: number): number {",
                "    return computeTax(total);",
                "}",
            ].join("\n") + "\n",
        };
        for (const repo of [incRepo, coldRepo]) {
            rmSync(join(repo, "src", "legacy.ts"), { force: true });
            for (const [rel, txt] of Object.entries(updatedFiles)) {
                writeFileSync(join(repo, rel), txt, "utf8");
            }
        }

        await buildGraph(incRepo, { exportWiring: true }); // incremental dirty-cone rebuild + exportWiring
        await buildGraph(coldRepo, { force: true, reuse: false, exportWiring: true }); // clean cold build + exportWiring

        const incWiring = normalizeGraphSnapshot(JSON.parse(readFileSync(wiringFile, "utf8")));
        const coldWiring = normalizeGraphSnapshot(JSON.parse(readFileSync(join(coldRepo, "plexer", ".graph", "wiring.json"), "utf8")));
        assert.deepEqual(incWiring, coldWiring, "dirty-cone incremental rebuild must match cold build node-for-node and edge-for-edge");
    });

    it("detects tsconfig.base.json drift, prunes .gitignore entries, tracks linked-worktree .git index mtime, and seeds file:// + # + config.json", async () => {
        const origin = makeTempDir("plexer-seed-origin-");
        mkdirSync(join(origin, "packages", "core", "src"), { recursive: true });
        mkdirSync(join(origin, "src"), { recursive: true });

        writeFileSync(
            join(origin, "tsconfig.base.json"),
            JSON.stringify({
                compilerOptions: {
                    baseUrl: ".",
                    paths: { "@core/*": ["packages/core/src/*"] },
                },
            }, null, 2),
            "utf8",
        );
        writeFileSync(
            join(origin, "packages", "core", "src", "index.ts"),
            "export function sharedCoreUtil(): string { return 'v1'; }\n",
            "utf8",
        );
        writeFileSync(
            join(origin, "src", "entry.ts"),
            'import { sharedCoreUtil } from "@core/index";\nexport function runEntry() { return sharedCoreUtil(); }\n',
            "utf8",
        );
        initGitCommit(origin);
        writeFileSync(join(origin, "src", "ephemeral.ts"), "export const ephem = 1;\n", "utf8");

        // Persist custom build config inside .cache/config.json
        mkdirSync(join(origin, "plexer", ".cache"), { recursive: true });
        writeFileSync(join(origin, "plexer", ".cache", "config.json"), JSON.stringify({ includeDirs: ["generated"] }), "utf8");

        await buildGraph(origin, { force: true });
        const chkClean = await checkGraph(origin);
        assert.equal(chkClean.ok, true);

        // 1. In-place tsconfig.base.json drift detection
        await new Promise((r) => setTimeout(r, 20));
        writeFileSync(
            join(origin, "tsconfig.base.json"),
            JSON.stringify({
                compilerOptions: {
                    baseUrl: ".",
                    paths: { "@core/*": ["packages/core/src/*"], "@alt/*": ["src/*"] },
                },
            }, null, 2),
            "utf8",
        );
        const chkTs = await checkGraph(origin);
        assert.equal(chkTs.ok, false, "in-place tsconfig.base.json change must mark graph stale in checkGraph");
        await buildGraph(origin);

        // 2. .gitignore pruning removes newly ignored files from graph
        writeFileSync(join(origin, ".gitignore"), "src/ephemeral.ts\n", "utf8");
        await buildGraph(origin, { exportWiring: true });
        const afterIgnore = JSON.parse(readFileSync(join(origin, "plexer", ".graph", "wiring.json"), "utf8"));
        assert.equal(afterIgnore.nodes.some((n) => n.path === "src/ephemeral.ts"), false, "newly gitignored file must be pruned from graph");

        // 3. Linked-worktree `.git` index mtime + `seedGraph` with file:// origin + `#` comment + .cache/config.json
        const wtPath = makeTempDir("plexer-linked-wt-");
        rmSync(wtPath, { recursive: true, force: true });
        execFileSync("git", ["worktree", "add", "-q", "-b", "wt-branch", wtPath], { cwd: origin });
        try {
            const wtSeedRes = seedGraph(wtPath);
            assert.equal(wtSeedRes.seeded, true, "linked worktree must seed from main checkout");
            assert.equal(existsSync(join(wtPath, "plexer", ".cache", "config.json")), true, "seedGraph must copy .cache/config.json");
            assert.equal(existsSync(join(wtPath, "plexer", "INDEX.md")), false, "seedGraph must NOT copy parent INDEX.md");

            // Touch staging index inside linked worktree `.git/index` and verify checkGraph detects git-index shift
            await new Promise((r) => setTimeout(r, 20));
            writeFileSync(join(wtPath, "src", "stagedFile.ts"), "export const stagedVal = 99;\n", "utf8");
            execFileSync("git", ["add", "src/stagedFile.ts"], { cwd: wtPath });
            const wtCheck = await checkGraph(wtPath);
            assert.equal(wtCheck.ok, false, "linked worktree staged index change must be detected by checkGraph");
        } finally {
            try {
                execFileSync("git", ["worktree", "remove", "--force", wtPath], { cwd: origin });
            } catch {
                rmSync(wtPath, { recursive: true, force: true });
            }
        }

        // 4. Clone seeded via file:// URL + `#` inline comment in `.git/config`
        const cloneDir = makeTempDir("plexer-seed-fileurl-");
        rmSync(cloneDir, { recursive: true, force: true });
        execFileSync("git", ["clone", "-q", origin, cloneDir]);
        const gitCfgPath = join(cloneDir, ".git", "config");
        const origCfg = readFileSync(gitCfgPath, "utf8");
        const originUrlLine = `${pathToFileURL(origin).href} # local origin comment`;
        const rewrittenCfg = origCfg.replace(/url\s*=\s*.+/, `url = "${pathToFileURL(origin).href}" # comment`);
        assert.ok(originUrlLine.includes("file://"));
        writeFileSync(gitCfgPath, rewrittenCfg, "utf8");
        rmSync(join(cloneDir, "plexer"), { recursive: true, force: true });
        const cloneSeed = seedGraph(cloneDir);
        assert.equal(cloneSeed.seeded, true, "seedGraph must parse quoted file:// origin URL with trailing # comment");
        assert.equal(existsSync(join(cloneDir, "plexer", ".cache", "config.json")), true, "seedGraph must bring .cache/config.json");
    });
});
});

describe("sqlite: query performance and worker extraction", () => {
const REPO_ROOT = resolve(fileURLToPath(new URL("../..", import.meta.url)));

function sha256File(filePath) {
    return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

function makeTempDir(prefix) {
    return mkdtempSync(join(tmpdir(), prefix));
}

function writeSyntheticRepo(root, fileCount = 72) {
    for (let i = 0; i < fileCount; i++) {
        const sub = join(root, `pkg_${String(i % 6).padStart(2, "0")}`);
        mkdirSync(sub, { recursive: true });
        const nextIdx = (i + 1) % fileCount;
        const nextPkg = `pkg_${String(nextIdx % 6).padStart(2, "0")}`;
        const ext = i % 4 === 0 ? "ts" : i % 4 === 1 ? "js" : i % 4 === 2 ? "py" : "go";
        if (ext === "ts" || ext === "js") {
            const importLine = (nextIdx % 4 < 2)
                ? `import { sharedHelper_${nextIdx} } from "../${nextPkg}/mod_${String(nextIdx).padStart(3, "0")}.js";\n`
                : "";
            const callExpr = importLine ? `sharedHelper_${nextIdx}(x)` : `x + 1`;
            writeFileSync(
                join(sub, `mod_${String(i).padStart(3, "0")}.${ext}`),
                `${importLine}export function computeQuota_${i}(x${ext === "ts" ? ": number" : ""}) {\n` +
                `    // commonSharedToken verifyLimit\n` +
                `    return ${callExpr} + internalStep_${i}(x);\n}\n` +
                `export function sharedHelper_${i}(v${ext === "ts" ? ": number" : ""}) { return v * 2; }\n` +
                `function internalStep_${i}(n${ext === "ts" ? ": number" : ""}) { return n + ${i}; }\n`,
                "utf8",
            );
        }
        else if (ext === "py") {
            writeFileSync(
                join(sub, `mod_${String(i).padStart(3, "0")}.py`),
                `def compute_quota_${i}(x):\n    # commonSharedToken pythonLimit\n    return shared_py_${i}(x) + 1\n\ndef shared_py_${i}(v):\n    return v * 3\n`,
                "utf8",
            );
        }
        else {
            writeFileSync(
                join(sub, `mod_${String(i).padStart(3, "0")}.go`),
                `package pkg_${String(i % 6).padStart(2, "0")}\n\nfunc ComputeQuota_${i}(x int) int {\n\t// commonSharedToken goLimit\n\treturn sharedGo_${i}(x)\n}\n\nfunc sharedGo_${i}(v int) int {\n\treturn v + 7\n}\n`,
                "utf8",
            );
        }
    }
}

describe("SQLite v3 Packing, Streaming, Worker Determinism & Daemon Perf", () => {
    it("preserves static ranks for ordered and interleaved sources with ignored edges", () => {
        const nodes = ["a", "b", "c", "d"].map(id => ({ id }));
        const edges = [["a", "b"], ["a", "c"], ["b", "c"], ["c", "a"]]
            .map(([source, target]) => ({ source, target, relation: "calls" }));
        const rank = computeStaticPagerankArray(nodes, edges);
        assert.ok(rank[2] > rank[3]);
        assert.deepEqual(computeStaticPagerankArray(nodes, [
            edges[2], edges[0], { ...edges[0], target: "missing" }, edges[3],
            { ...edges[3], target: "c" }, edges[1], { ...edges[3], relation: "asset_link" },
        ]), rank);
    });

    it("keeps posting requests independent across fields with different cached terms", async () => {
        const root = makeTempDir("plexer-field-misses-");
        try {
            writeSyntheticRepo(root, 8);
            await buildGraph(root, { graphOnly: true });
            const out = contextDirFor(root);
            const { db } = openSqliteStore(out);
            const row = db.prepare("SELECT df FROM ask_term_postings WHERE channel = ? AND term = ?");
            queryAskPostingsFast(out, { name: ["quota"], path: ["mod"] });
            const common = [" QUOTA ", "mod", "shared", "quota", "missingword"];
            const terms = { name: common, path: common, body: common, sig: ["quota", "shared"], summary: ["shared"] };
            for (let i = 0; i < 2; i++) {
                const { df, packedPostings } = queryAskPostingsFast(out, terms);
                for (const [field, raw] of Object.entries(terms)) {
                    const expected = new Map();
                    for (const word of raw) {
                        const term = word.trim().toLowerCase();
                        const record = row.get(field, term);
                        if (record) expected.set(term, record.df);
                    }
                    assert.deepEqual(df[field], expected);
                    for (const [term, count] of expected) assert.equal(packedPostings[field].get(term).length, count * 2);
                }
                assert.ok(df.name.get("quota") > 0);
                common.push("helper");
            }
        } finally {
            closeSqliteStores();
            rmSync(root, { recursive: true, force: true });
        }
    });

    it("keeps BM25F scores stable across buffer growth and overlapping queries", async () => {
        const root = makeTempDir("plexer-score-growth-");
        try {
            writeSyntheticRepo(root, 8);
            await buildGraph(root, { graphOnly: true });
            const search = () => ask(root, "computing quota shared helpers", { source: true }).hits
                .map(({ pointer, score }) => [pointer, score]);
            assert.ok(search().length);
            writeSyntheticRepo(root, 380);
            await buildGraph(root, { graphOnly: true, force: true });
            const { db } = openSqliteStore(contextDirFor(root));
            const ids = db.prepare("SELECT doc_id FROM ask_docs ORDER BY doc_id DESC").all().map(r => r.doc_id);
            assert.ok(ids.length > 1024);
            const snapshot = queryAskPostingsFast(contextDirFor(root), { name: ["quota"] });
            assert.deepEqual([...snapshot.hydrateDocs(ids).keys()], ids);
            const mixed = [ids.at(-1), -1, ids[0], ids.at(-1)];
            assert.deepEqual([...snapshot.hydrateDocs(mixed).keys()], [ids.at(-1), ids[0]]);
            const first = search();
            assert.ok(first.length && first.every(([, score]) => Number.isFinite(score)));
            ask(root, "verifyLimit commonSharedToken", { source: true });
            ask(root, "sharedHelper_1", { source: true });
            assert.deepEqual(search(), first);
        } finally {
            closeSqliteStores();
            rmSync(root, { recursive: true, force: true });
        }
    });

    it("resolves renamed imports after repeated edits with the same file count", async () => {
        const root = makeTempDir("plexer-import-paths-");
        try {
            const app = join(root, "app.ts");
            writeFileSync(join(root, "fees.ts"), "export function fee() { return 2; }\n");
            writeFileSync(app, "export const total = 0;\n");
            await buildGraph(root, { graphOnly: true });
            for (const [name, amount] of [["fees", 1], ["fees", 12], ["charges", 123]]) {
                if (name === "charges") renameSync(join(root, "fees.ts"), join(root, "charges.ts"));
                writeFileSync(app, `import { fee } from './${name}';\nexport function total() { return fee() + ${amount}; }\n`);
                assert.equal((await ensureFreshGraph(root)).refreshed, true);
                const { db } = openSqliteStore(contextDirFor(root));
                const paths = db.prepare("SELECT DISTINCT target_path FROM graph_edges WHERE source_path = 'app.ts' AND relation = 'imports'").all();
                assert.deepEqual(paths.map(row => row.target_path), [`${name}.ts`]);
            }
        } finally {
            closeSqliteStores();
            rmSync(root, { recursive: true, force: true });
        }
    });

    it("checks incoming artifacts by path or ID and distinguishes mount links", async () => {
        const tmp = makeTempDir("plexer-artifact-index-");
        try {
            writeFileSync(join(tmp, "app.js"), "export function total() { return 42; }\n");
            await buildGraph(tmp, { graphOnly: true });
            const store = openSqliteStore(contextDirFor(tmp));
            const add = store.db.prepare("INSERT INTO graph_edges(source, source_path, relation, target, target_path) VALUES ('test', 'test', ?, ?, ?)");
            add.run("calls", "ignored.js", "ignored.js");
            add.run("workflow_link", "app.js#total", "app.js");
            add.run("mount_link", "mount.js", null);
            assert.equal(hasIncomingArtifact(store, ["ignored.js"]), false);
            assert.equal(hasIncomingArtifact(store, ["ignored.js", "app.js"]), true);
            assert.equal(hasIncomingArtifact(store, ["app.js"], { mountsOnly: true }), false);
            assert.equal(hasIncomingArtifact(store, ["mount.js"], { mountsOnly: true }), true);
        } finally {
            closeSqliteStores();
            rmSync(tmp, { recursive: true, force: true });
        }
    });

    it("flushes partial SQLite batches in order before recycling their blob arena", () => {
        const db = new DatabaseSync(":memory:");
        try {
            db.exec("CREATE TABLE items(id INTEGER PRIMARY KEY, value BLOB)");
            const store = { db, stmts: new Map() };
            const arena = Buffer.alloc(130);
            let flushes = 0;
            const writer = createBatchInserter(store, "INSERT INTO items(id,value)", 2, 130, () => {
                flushes++;
                arena.fill(0);
            });
            let id = 0;
            for (const n of [1, 31, 32, 33, 64, 129, 130, 131]) {
                const before = flushes;
                for (let i = 0; i < n; i++) {
                    const offset = i % arena.length;
                    arena[offset] = ++id % 251;
                    writer.push(id, arena.subarray(offset, offset + 1));
                }
                writer.flush();
                writer.flush();
                assert.equal(flushes - before, Math.ceil(n / arena.length));
            }
            const rows = db.prepare("SELECT * FROM items ORDER BY id").all();
            assert.equal(rows.length, id);
            for (const row of rows) assert.equal(row.value[0], row.id % 251);
        } finally {
            db.close();
        }
    });

    it("upgrades legacy v3 schema DBs to include ask_term_postings and ask_docs.terms_blob", () => {
        const tmp = makeTempDir("plexer-v3-mig-");
        try {
            const outDir = join(tmp, ".plexer");
            mkdirSync(join(outDir, ".cache"), { recursive: true });
            const dbFile = sqliteStorePath(outDir);
            const raw = new DatabaseSync(dbFile);
            raw.exec(`
                CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID;
                INSERT INTO meta(key, value) VALUES ('schema_version', '${SQLITE_SCHEMA_VERSION}');
                CREATE TABLE ask_docs (
                    doc_id INTEGER PRIMARY KEY,
                    node_id TEXT NOT NULL UNIQUE,
                    path TEXT NOT NULL,
                    kind TEXT NOT NULL,
                    name TEXT NOT NULL,
                    span TEXT NOT NULL,
                    signature TEXT,
                    summary TEXT,
                    exported INTEGER NOT NULL DEFAULT 0,
                    len_name INTEGER NOT NULL DEFAULT 0,
                    len_path INTEGER NOT NULL DEFAULT 0,
                    len_sig INTEGER NOT NULL DEFAULT 0,
                    len_summary INTEGER NOT NULL DEFAULT 0,
                    len_literals INTEGER NOT NULL DEFAULT 0,
                    len_body INTEGER NOT NULL DEFAULT 0,
                    len_exact INTEGER NOT NULL DEFAULT 0,
                    pagerank REAL NOT NULL DEFAULT 0
                );
            `);
            raw.close();

            const store = openSqliteStore(outDir, { create: false });
            assert.ok(store);
            const cols = store.db.prepare("PRAGMA table_info(ask_docs)").all().map((c) => c.name);
            assert.ok(cols.includes("terms_blob"), "ask_docs should gain terms_blob column on schema upgrade");
            const tbl = store.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='ask_term_postings'").get();
            assert.equal(tbl?.name, "ask_term_postings");
            assert.equal(getSqliteMeta(store, "schema_version"), String(SQLITE_SCHEMA_VERSION));
            closeSqliteStores(outDir);
        }
        finally {
            rmSync(tmp, { recursive: true, force: true });
        }
    });

    it("supports lazy wiring.json flush, loadGraphCached from SQLite, and exact writeGraphStreaming SHA-256 parity", async () => {
        const tmp = makeTempDir("plexer-v3-stream-");
        try {
            writeSyntheticRepo(tmp, 24);
            const outDir = contextDirFor(tmp);
            await buildGraph(tmp, { contextDir: outDir, graphOnly: true, force: true });

            assert.equal(existsSync(wiringPath(outDir)), false, "graphOnly build skips eager wiring.json write");
            assert.equal(sqliteHasGraph(outDir), true);
            assert.equal(isSqliteWiringDirty(outDir), true);

            const fromSql = loadGraphCached(outDir);
            assert.ok(fromSql && fromSql.nodes.length > 0 && fromSql.edges.length > 0);

            const { json: expectedJson, graphHash: expectedHash } = serializeGraph(fromSql, { alreadySorted: true });
            const streamDir = join(tmp, "stream-check");
            const streamedHash = writeGraphStreaming(fromSql, streamDir, { alreadySorted: true });
            assert.equal(streamedHash, expectedHash);
            assert.equal(readFileSync(wiringPath(streamDir), "utf8"), expectedJson);
            assert.equal(sha256File(wiringPath(streamDir)), expectedHash);

            assert.equal(flushWiringJsonIfDirty(outDir), true);
            assert.equal(isSqliteWiringDirty(outDir), false);
            const store = openSqliteStore(outDir, { create: false, readOnly: true });
            const flushedMetaHash = getSqliteMeta(store, "graph_hash");
            closeSqliteStores(outDir);
            assert.equal(sha256File(wiringPath(outDir)), flushedMetaHash);
            const reparsed = JSON.parse(readFileSync(wiringPath(outDir), "utf8"));
            assert.equal(reparsed.nodes.length, fromSql.nodes.length);
            assert.equal(reparsed.edges.length, fromSql.edges.length);
        }
        finally {
            closeSqliteStores(join(tmp, ".plexer"));
            invalidateGraphCaches();
            rmSync(tmp, { recursive: true, force: true });
        }
    });

    it("produces identical nodes, edges, and wiring hashes between >=64-file fork workers and PLEXER_NO_WORKERS=1", () => {
        const tmp = makeTempDir("plexer-v3-fork-");
        try {
            const repoA = join(tmp, "repo-workers");
            const repoB = join(tmp, "repo-single");
            const repoC = join(tmp, "repo-fallback");
            writeSyntheticRepo(repoA, 72);
            writeSyntheticRepo(repoB, 72);
            writeSyntheticRepo(repoC, 72);

            const childScript = `
                import { buildGraph } from ${JSON.stringify(join(REPO_ROOT, "src/graph/build.js"))};
                const repo = process.argv[1];
                const out = await buildGraph(repo, { force: true, exportWiring: true });
                console.log(JSON.stringify({ nodes: out.nodes, edges: out.edges }));
            `;
            const baseEnv = { ...process.env };
            delete baseEnv.NODE_TEST_CONTEXT;
            delete baseEnv.PLEXER_NO_WORKERS;
            delete baseEnv.PLEXER_WORKERS;
            delete baseEnv.PLEXER_NO_DAEMON;

            const workerOut = execFileSync(process.execPath, ["--input-type=module", "-e", childScript, repoA], {
                env: { ...baseEnv, PLEXER_WORKERS: "2", PLEXER_NO_DAEMON: "1" },
                encoding: "utf8",
            });
            const singleOut = execFileSync(process.execPath, ["--input-type=module", "-e", childScript, repoB], {
                env: { ...baseEnv, PLEXER_NO_WORKERS: "1", PLEXER_NO_DAEMON: "1" },
                encoding: "utf8",
            });
            const fallbackOut = execFileSync(process.execPath, ["--input-type=module", "-e", childScript, repoC], {
                env: { ...baseEnv, PLEXER_WORKERS: "1", PLEXER_NO_DAEMON: "1" },
                encoding: "utf8",
            });

            const resA = JSON.parse(workerOut.trim().split("\n").pop());
            const resB = JSON.parse(singleOut.trim().split("\n").pop());
            const resC = JSON.parse(fallbackOut.trim().split("\n").pop());
            assert.equal(resA.nodes, resB.nodes);
            assert.equal(resA.edges, resB.edges);
            assert.equal(resC.nodes, resB.nodes);
            assert.equal(resC.edges, resB.edges);
            const expectedWiringHash = sha256File(wiringPath(contextDirFor(repoB)));
            assert.equal(
                sha256File(wiringPath(contextDirFor(repoA))),
                expectedWiringHash,
                "fork worker extraction must be byte-for-byte deterministic with single-thread extraction",
            );
            assert.equal(
                sha256File(wiringPath(contextDirFor(repoC))),
                expectedWiringHash,
                "single-worker fallback extraction must match single-thread extraction",
            );
        }
        finally {
            rmSync(tmp, { recursive: true, force: true });
        }
    });

    it("keeps incremental packed dirty1 refresh, binary-search postings merge, ask_vocab deltas, and sparse PPR equivalent", async () => {
        const tmp = makeTempDir("plexer-v3-inc-");
        try {
            const repoInc = join(tmp, "repo-inc");
            const repoFull = join(tmp, "repo-full");
            const outInc = contextDirFor(repoInc);
            const outFull = contextDirFor(repoFull);
            writeSyntheticRepo(repoInc, 48);
            await buildGraph(repoInc, { force: true });

            // Verify packed storage is active
            const storeInc = openSqliteStore(outInc, { create: false, readOnly: true });
            assert.equal(getSqliteMeta(storeInc, "postings_packed"), "1");
            const legacyPostingsCnt = storeInc.db.prepare("SELECT COUNT(*) AS c FROM ask_postings").get().c;
            assert.equal(legacyPostingsCnt, 0);
            const commonBlobRow = storeInc.db
                .prepare("SELECT df, postings FROM ask_term_postings WHERE channel='body' AND term='common'")
                .get();
            assert.ok(commonBlobRow && commonBlobRow.df >= 48 && commonBlobRow.postings.byteLength === commonBlobRow.df * 8);
            const exactBlobRow = storeInc.db
                .prepare("SELECT df, postings FROM ask_term_postings WHERE channel='name' AND term='quota'")
                .get();
            assert.ok(exactBlobRow && exactBlobRow.df >= 48 && exactBlobRow.postings.byteLength === exactBlobRow.df * 8);
            closeSqliteStores(outInc);

            // Mutate 2 files (updating shared commonSharedToken + adding new symbol + removing old step) across both clones
            const f1Rel = "pkg_00/mod_000.ts";
            const f2Rel = "pkg_02/mod_002.py";
            const nextTs = `export function computeQuota_0(x: number) {\n    // commonSharedToken brandNewAlphaSignal\n    return x * 11;\n}\nexport function uniqueBrandNewTarget(z: number) { return computeQuota_0(z); }\n`;
            const nextPy = `def compute_quota_2(x):\n    # pythonLimit\n    return x + 99\n`;
            writeFileSync(join(repoInc, f1Rel), nextTs, "utf8");
            writeFileSync(join(repoInc, f2Rel), nextPy, "utf8");

            await ensureFreshGraph(repoInc);
            writeSyntheticRepo(repoFull, 48);
            writeFileSync(join(repoFull, f1Rel), nextTs, "utf8");
            writeFileSync(join(repoFull, f2Rel), nextPy, "utf8");
            await buildGraph(repoFull, { force: true });

            const askInc = ask(repoInc, "uniqueBrandNewTarget", { source: true });
            const askFull = ask(repoFull, "uniqueBrandNewTarget", { source: true });
            assert.ok(askInc.hits[0]?.title.startsWith("uniqueBrandNewTarget"));
            assert.ok(askFull.hits[0]?.title.startsWith("uniqueBrandNewTarget"));
            assert.ok(Math.abs(askInc.hits[0].score - askFull.hits[0].score) < 1e-6);

            const vocabInc = loadAskVocabCached(outInc);
            const vocabFull = loadAskVocabCached(outFull);
            assert.equal(vocabInc.nameTokens.has("unique"), vocabFull.nameTokens.has("unique"));
            assert.equal(vocabInc.nameTokens.has("internal"), vocabFull.nameTokens.has("internal"));
            assert.equal(vocabInc.dfMap.get("common"), vocabFull.dfMap.get("common"));
            assert.equal(vocabInc.stemDf.get("common"), vocabFull.stemDf.get("common"));

            const fastCommon = queryAskPostingsFast(outInc, { body: ["common", "alpha"], name: ["quota"] });
            const fullCommon = queryAskPostingsFast(outFull, { body: ["common", "alpha"], name: ["quota"] });
            assert.equal(fastCommon.packedPostings.body.get("common").length >>> 1, fullCommon.packedPostings.body.get("common").length >>> 1);
            assert.equal(fastCommon.packedPostings.name.get("quota").length >>> 1, fullCommon.packedPostings.name.get("quota").length >>> 1);
            assert.equal(fastCommon.packedPostings.body.get("alpha").length >>> 1, 1);

            const g = loadGraphCached(outInc);
            const topo = preparePageRankTopology(g);
            const seedNode = g.nodes.find((n) => n.name === "uniqueBrandNewTarget");
            const pprSparse = personalizedPageRank(g, new Map([[seedNode.id, 1]]), { maxActive: 16 });
            const pprTopo = personalizedPageRank({ nodes: g.nodes, edges: g.edges }, new Map([[seedNode.id, 1]]), { maxActive: 0 });
            assert.ok(topo.ids.has(seedNode.id));
            assert.equal(pprSparse.get(seedNode.id), 1);
            assert.equal(pprTopo.get(seedNode.id), 1);
            const callerNode = g.nodes.find((n) => n.name === "computeQuota_0");
            assert.ok((pprSparse.get(callerNode.id) ?? 0) > 0);
        }
        finally {
            closeSqliteStores(contextDirFor(join(tmp, "repo-inc")));
            closeSqliteStores(contextDirFor(join(tmp, "repo-full")));
            invalidateGraphCaches();
            rmSync(tmp, { recursive: true, force: true });
        }
    });

    it("starts daemon socket-first quickly and routes CLI fast read subcommands cleanly", async (t) => {
        const tmp = makeTempDir("plexer-v3-daemon-");
        const { sockPath } = makeShortSocketDir(t, { prefix: "pxv3-", sockName: "d.sock" });
        let daemon = null;
        try {
            writeSyntheticRepo(tmp, 12);
            await buildGraph(tmp, { graphOnly: true, force: true });

            const t0 = performance.now();
            daemon = await startDaemon({ socketPath: sockPath, idleTimeoutMs: 15_000 });
            const readyMs = performance.now() - t0;
            assert.ok(readyMs < 2500, `expected fast daemon socket startup (<2500ms), got ${readyMs.toFixed(1)}ms`);
            assert.ok(daemon.version && daemon.codeStamp);

            const ping = await sendDaemonRpc(sockPath, { id: 1, type: "ping", version: daemon.version, codeStamp: daemon.codeStamp });
            assert.equal(ping.ok, true);

            const rpcAsk = await sendDaemonRpc(sockPath, {
                id: 2,
                type: "cli",
                version: daemon.version,
                codeStamp: daemon.codeStamp,
                argv: ["ask", "computeQuota_1", "--json", "--no-refresh"],
                cwd: tmp,
            });
            assert.equal(rpcAsk.ok, true);
            const parsedAsk = JSON.parse(rpcAsk.stdout);
            assert.ok(parsedAsk.hits.some((h) => h.title?.startsWith("computeQuota_1")));

            let fastOut = "";
            await runCli(["node", "plexer", "callers", "sharedHelper_1", "--json", "--no-refresh"], {
                isCaptured: true,
                cwd: tmp,
                writeOut: (s) => { fastOut += String(s); },
                writeErr: () => {},
                exit: (code = 0) => {
                    const err = new Error(`exit ${code}`);
                    err.code = code;
                    throw err;
                },
            });
            const parsedCallers = JSON.parse(fastOut);
            assert.equal(parsedCallers.query, "sharedHelper_1");
            assert.ok(Array.isArray(parsedCallers.matches) && parsedCallers.matches.length >= 1);
            assert.ok(parsedCallers.matches[0].hits.length >= 1);
        }
        finally {
            if (daemon)
                await daemon.close();
            closeSqliteStores(contextDirFor(tmp));
            invalidateGraphCaches();
            rmSync(tmp, { recursive: true, force: true });
        }
    });
});
});

describe("sqlite: storage speed paths", () => {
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
});

describe("sqlite: memory bounds and content-addressed caches", () => {
function withTempDir(fn) {
    const dir = mkdtempSync(join(tmpdir(), "plexer-p3-"));
    try {
        return fn(dir);
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
}

async function withTempDirAsync(fn) {
    const dir = mkdtempSync(join(tmpdir(), "plexer-p3-"));
    try {
        return await fn(dir);
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
}

async function withEnv(overrides, fn) {
    const prev = {};
    for (const [k, v] of Object.entries(overrides)) {
        prev[k] = process.env[k];
        if (v === undefined) delete process.env[k];
        else process.env[k] = String(v);
    }
    try {
        return await fn();
    } finally {
        for (const [k, v] of Object.entries(prev)) {
            if (v === undefined) delete process.env[k];
            else process.env[k] = v;
        }
    }
}

it("keeps search bodies in deferred worker cache entries", async () => {
    await withTempDirAsync(async (dir) => {
        const source = 'export function label() { return "cedar-orchard"; }\n';
        const casDir = join(dir, "cas");
        const items = Array.from({ length: 65 }, (_, i) => ({
            ...makeFileStat(dir, `label-${i}.ts`, source), lang: "typescript",
        }));
        const worker = fork(new URL("../../src/graph/extract-worker.js", import.meta.url), [], {
            execArgv: [], serialization: "advanced", timeout: 20000,
            env: { ...process.env, PLEXER_AST_CAS_DIR: casDir, PLEXER_NO_AST_CAS: "0" },
        });
        try {
            const exit = once(worker, "exit");
            const reply = once(worker, "message");
            worker.send({ items, collectAskPayloads: true, casWriteStamp: "deferred" });
            const [batch] = await Promise.race([reply, exit]);
            assert.ok(batch?.results?.[0]?.askBuf?.length, batch?.fatal ?? "missing search payload");
            assert.ok(batch.vocabPairs instanceof Map && batch.vocabPairs.size > 0);
            assert.ok([...batch.vocabPairs.values()].every(count => Number.isInteger(count) && count > 0));
            worker.send({ shutdown: true });
            assert.equal((await exit)[0], 0);
            const hit = readAstCasEntry({ casDir, stamp: "deferred", hash: contentHash(source),
                relPath: "moved.ts", langKey: "depth:typescript" });
            assert.match(hit?.nodes.find(n => n.name === "label")?.body_text ?? "", /cedar-orchard/);
        } finally {
            if (worker.exitCode === null) worker.kill();
        }
    });
});

function makeFileStat(root, rel, content) {
    const abs = join(root, rel);
    mkdirSync(join(abs, ".."), { recursive: true });
    writeFileSync(abs, content, "utf8");
    const st = statSync(abs);
    return { abs, rel, size: st.size, mtimeMs: st.mtimeMs };
}

function collectCasJsonFiles(casDir) {
    const out = [];
    for (const shard of readdirSync(casDir)) {
        const sp = join(casDir, shard);
        if (!statSync(sp).isDirectory()) continue;
        for (const f of readdirSync(sp)) {
            if (f.endsWith(".json")) out.push(join(sp, f));
        }
    }
    return out;
}

const SAMPLE_TS = `import { helper } from "./helper.js";

export class OrderService {
    private count = 0;

    createOrder(userId: string, amount: number): string {
        this.count += 1;
        return helper(userId, amount + this.count);
    }
}

export function formatReceipt(id: string): string {
    return \`receipt:\${id}\`;
}
`;

const SAMPLE_HELPER_TS = `export function helper(userId: string, total: number): string {
    return \`\${userId}:\${total}\`;
}
`;

const SAMPLE_PY = `def compute_score(items):
    total = 0
    for item in items:
        total += item * 2
    return total

class Scorer:
    def run(self, items):
        return compute_score(items)
`;

describe("Pillar 3.1 — Bounded Private Global AST CAS", () => {
    it("cross-worktree CAS hit skips Tree-sitter parsing and hydrates deep-equal output", async () => {
        await withTempDirAsync(async (tmp) => {
            const casDir = join(tmp, "cas");
            const wtA = join(tmp, "worktree-a");
            const wtB = join(tmp, "worktree-b");
            const wtFresh = join(tmp, "worktree-fresh");

            const filesA = [
                makeFileStat(wtA, "src/order.ts", SAMPLE_TS),
                makeFileStat(wtA, "src/helper.ts", SAMPLE_HELPER_TS),
                makeFileStat(wtA, "py/scorer.py", SAMPLE_PY),
            ];
            const filesB = [
                makeFileStat(wtB, "src/order.ts", SAMPLE_TS),
                makeFileStat(wtB, "src/helper.ts", SAMPLE_HELPER_TS),
                makeFileStat(wtB, "py/scorer.py", SAMPLE_PY),
            ];
            const filesFresh = [
                makeFileStat(wtFresh, "src/order.ts", SAMPLE_TS),
                makeFileStat(wtFresh, "src/helper.ts", SAMPLE_HELPER_TS),
                makeFileStat(wtFresh, "py/scorer.py", SAMPLE_PY),
            ];

            let resA;
            let resB;
            let resFresh;

            await withEnv({ PLEXER_AST_CAS_DIR: casDir, PLEXER_NO_AST_CAS: undefined }, async () => {
                resA = await extractSourceFiles(filesA, emptyExtractCache());
                assert.equal(resA.parsed, 3);
                assert.equal(resA.casHits, 0);

                resB = await extractSourceFiles(filesB, emptyExtractCache());
                assert.equal(resB.casHits, 3, "worktree B should hit CAS for all 3 files");
                assert.equal(resB.parsed, 0, "worktree B should skip Tree-sitter parsing completely");
            });

            await withEnv({ PLEXER_AST_CAS_DIR: casDir, PLEXER_NO_AST_CAS: "1" }, async () => {
                resFresh = await extractSourceFiles(filesFresh, emptyExtractCache());
                assert.equal(resFresh.casHits, 0, "PLEXER_NO_AST_CAS=1 must disable CAS");
                assert.equal(resFresh.parsed, 3);
            });

            assert.deepEqual(resB.nodes, resFresh.nodes, "CAS-hydrated nodes must be deep-equal to fresh Tree-sitter extraction");
            assert.deepEqual(resB.rawEdges, resFresh.rawEdges, "CAS-hydrated rawEdges must be deep-equal to fresh Tree-sitter extraction");

            if (process.platform !== "win32") {
                assert.equal(statSync(casDir).mode & 0o777, 0o700, "CAS directory must have 0o700 permissions");
                const casFiles = collectCasJsonFiles(casDir);
                assert.equal(casFiles.length, 3);
                for (const fp of casFiles) {
                    assert.equal(statSync(fp).mode & 0o777, 0o600, `CAS file ${fp} must have 0o600 permissions`);
                }
            }
        });
    });

    it("rebases paths, file basenames, IDs, and edges across different relPaths to deep-equal fresh extraction", async () => {
        await withTempDirAsync(async (tmp) => {
            const casDir = join(tmp, "cas");
            const wtA = join(tmp, "wt-a");
            const wtMoved = join(tmp, "wt-moved");
            const wtFresh = join(tmp, "wt-fresh");

            const filesA = [makeFileStat(wtA, "src/v1/orders.ts", SAMPLE_TS)];
            const filesMoved = [makeFileStat(wtMoved, "packages/billing/checkout.ts", SAMPLE_TS)];
            const filesFresh = [makeFileStat(wtFresh, "packages/billing/checkout.ts", SAMPLE_TS)];

            let resMoved;
            let resFresh;
            await withEnv({ PLEXER_AST_CAS_DIR: casDir, PLEXER_NO_AST_CAS: undefined }, async () => {
                const resA = await extractSourceFiles(filesA, emptyExtractCache());
                assert.equal(resA.parsed, 1);

                resMoved = await extractSourceFiles(filesMoved, emptyExtractCache());
                assert.equal(resMoved.casHits, 1, "moved path with identical bytes should hit CAS");
                assert.equal(resMoved.parsed, 0);
            });

            await withEnv({ PLEXER_AST_CAS_DIR: casDir, PLEXER_NO_AST_CAS: "1" }, async () => {
                resFresh = await extractSourceFiles(filesFresh, emptyExtractCache());
            });

            assert.deepEqual(resMoved.nodes, resFresh.nodes, "rebased nodes across relPaths must be deep-equal to fresh parse");
            assert.deepEqual(resMoved.rawEdges, resFresh.rawEdges, "rebased rawEdges across relPaths must be deep-equal to fresh parse");
            assert.ok(resMoved.nodes.every((n) => n.path === "packages/billing/checkout.ts"));
            assert.equal(resMoved.nodes[0].name, "checkout.ts");

            // Also verify :: and file: prefix rebasing directly via payload helpers
            const rawNodes = [
                { id: "file:a/foo.ts", path: "a/foo.ts", kind: "file", name: "foo.ts" },
                { id: "a/foo.ts::fn", path: "a/foo.ts", kind: "function", name: "fn" },
            ];
            const rawEdges = [
                { source: "file:a/foo.ts", target: "a/foo.ts::fn", file: "a/foo.ts", relation: "contains" },
            ];
            const norm = normalizeCasPayload("a/foo.ts", rawNodes, rawEdges);
            assert.equal(norm.nodes[0].id, `file:${CAS_PATH_SENTINEL}`);
            assert.equal(norm.nodes[1].id, `${CAS_PATH_SENTINEL}::fn`);
            const rebased = rebaseCasPayload(norm, "b/bar.ts");
            assert.equal(rebased.nodes[0].id, "file:b/bar.ts");
            assert.equal(rebased.nodes[0].name, "bar.ts");
            assert.equal(rebased.nodes[1].id, "b/bar.ts::fn");
            assert.equal(rebased.rawEdges[0].source, "file:b/bar.ts");
            assert.equal(rebased.rawEdges[0].target, "b/bar.ts::fn");
        });
    });

    it("full buildGraph across worktrees yields deep-equal graph vs PLEXER_NO_AST_CAS=1", async () => {
        await withTempDirAsync(async (tmp) => {
            const casDir = join(tmp, "cas");
            const repoA = join(tmp, "repo-a");
            const repoB = join(tmp, "repo-b");
            const repoFresh = join(tmp, "repo-fresh");

            for (const r of [repoA, repoB, repoFresh]) {
                makeFileStat(r, "src/order.ts", SAMPLE_TS);
                makeFileStat(r, "src/helper.ts", SAMPLE_HELPER_TS);
            }

            let buildB;
            let buildFresh;
            await withEnv({ PLEXER_AST_CAS_DIR: casDir, PLEXER_NO_AST_CAS: undefined }, async () => {
                await buildGraph(repoA, { skipSeed: true, graphOnly: true });
                buildB = await buildGraph(repoB, { skipSeed: true, graphOnly: true });
                assert.equal(buildB.parsed, 0, "second worktree full build should hydrate from CAS with 0 parses");
            });

            await withEnv({ PLEXER_AST_CAS_DIR: casDir, PLEXER_NO_AST_CAS: "1" }, async () => {
                buildFresh = await buildGraph(repoFresh, { skipSeed: true, graphOnly: true });
            });

            invalidateGraphCaches();
            const graphB = loadGraphCached(buildB.contextDir);
            const graphFresh = loadGraphCached(buildFresh.contextDir);
            assert.ok(graphB && graphFresh);
            assert.deepEqual(graphB.nodes, graphFresh.nodes);
            assert.deepEqual(graphB.edges, graphFresh.edges);
        });
    });

    it("reuses deferred source reads when only one parser is available or the dirty subset is small", async () => {
        await withTempDirAsync(async (tmp) => {
            const files = Array.from({ length: 72 }, (_, i) => makeFileStat(join(tmp, "repo"), `src/part${i}.ts`, SAMPLE_TS));
            await withEnv({ PLEXER_AST_CAS_DIR: join(tmp, "cas"), PLEXER_NO_AST_CAS: undefined, PLEXER_NO_WORKERS: undefined, PLEXER_WORKERS: "1" }, async () => {
                const first = await extractSourceFiles(files, emptyExtractCache());
                const warm = await extractSourceFiles(files, emptyExtractCache());
                assert.equal(warm.casHits, files.length);
                assert.equal(warm.parsed, 0);
                assert.deepEqual(warm.nodes, first.nodes);
                const partial = { ...emptyExtractCache(), files: { ...warm.entries } };
                delete partial.files[files.at(-1).rel];
                const one = await extractSourceFiles(files, partial);
                assert.equal(one.casHits, 1);
                assert.equal(one.reused, files.length);
                assert.equal(one.parsed, 0);
                assert.deepEqual(one.rawEdges, warm.rawEdges);
            });
        });
    });

    it("invalidates CAS hit when extractorStamp bumps and disables writes under PLEXER_NO_AST_CAS=1", async () => {
        await withTempDirAsync(async (tmp) => {
            const casDir = join(tmp, "cas");
            const noCasDir = join(tmp, "cas-disabled");
            const repo = join(tmp, "repo");
            const files = [makeFileStat(repo, "src/order.ts", SAMPLE_TS)];

            await withEnv({ PLEXER_AST_CAS_DIR: casDir, PLEXER_NO_AST_CAS: undefined }, async () => {
                const r1 = await extractSourceFiles(files, emptyExtractCache(), { casStamp: "stamp-v1" });
                assert.equal(r1.parsed, 1);
                assert.equal(r1.casHits, 0);

                const r2 = await extractSourceFiles(files, emptyExtractCache(), { casStamp: "stamp-v1" });
                assert.equal(r2.casHits, 1);
                assert.equal(r2.parsed, 0);

                const r3 = await extractSourceFiles(files, emptyExtractCache(), { casStamp: "stamp-v2" });
                assert.equal(r3.casHits, 0, "bumped extractorStamp must invalidate CAS hit");
                assert.equal(r3.parsed, 1);
            });

            await withEnv({ PLEXER_AST_CAS_DIR: noCasDir, PLEXER_NO_AST_CAS: "1" }, async () => {
                const r = await extractSourceFiles(files, emptyExtractCache());
                assert.equal(r.parsed, 1);
                assert.equal(r.casHits, 0);
                assert.throws(() => statSync(noCasDir), "PLEXER_NO_AST_CAS=1 must not create CAS directory");
            });
        });
    });

    it("enforces bounded LRU eviction cap by mtime and handles unwritable dirs gracefully", () => {
        withTempDir((tmp) => {
            const casDir = join(tmp, "cas-lru");
            const makePayload = (i) => ({
                stamp: "s1",
                relPath: `src/f${i}.ts`,
                hash: contentHash(`content-${i}`),
                langKey: "depth:typescript",
                nodes: [{ id: `src/f${i}.ts`, path: `src/f${i}.ts`, kind: "file", name: `f${i}.ts`, body_text: "x".repeat(200) }],
                rawEdges: [],
                casDir,
            });

            // Write 5 entries with strictly increasing mtimes, then prune to maxEntries=3
            const keys = [];
            for (let i = 0; i < 5; i++) {
                const p = makePayload(i);
                assert.equal(writeAstCasEntry({ ...p, pruneInterval: 100 }), true);
                const key = computeAstCasKey(p);
                keys.push({ key, p });
                const fp = join(casDir, key.slice(0, 2), `${key}.json`);
                const t = new Date(Date.now() - (10 - i) * 10_000);
                utimesSync(fp, t, t);
            }

            const stats = pruneAstCas(casDir, { maxEntries: 3 });
            assert.equal(stats.evicted, 2);
            assert.equal(stats.remainingEntries, 3);

            // Oldest 2 (i=0,1) evicted; newest 3 (i=2,3,4) retained
            assert.equal(readAstCasEntry(keys[0].p), null);
            assert.equal(readAstCasEntry(keys[1].p), null);
            assert.notEqual(readAstCasEntry(keys[2].p), null);
            assert.notEqual(readAstCasEntry(keys[3].p), null);
            assert.notEqual(readAstCasEntry(keys[4].p), null);

            // Also verify automatic pruning on write with tight maxBytes cap
            const ok = writeAstCasEntry({ ...makePayload(5), maxBytes: 500, maxEntries: 10 });
            assert.equal(ok, true);
            assert.ok(collectCasJsonFiles(casDir).length <= 2, "byte cap should evict older entries on write");

            // Graceful skip when CAS dir is a regular file (ENOTDIR) or read-only
            const badPath = join(tmp, "not-a-dir");
            writeFileSync(badPath, "blocker", "utf8");
            assert.equal(writeAstCasEntry({ ...makePayload(99), casDir: badPath }), false);
            assert.equal(readAstCasEntry({ ...makePayload(99), casDir: badPath }), null);

            if (process.platform !== "win32" && typeof process.getuid === "function" && process.getuid() !== 0) {
                const roDir = join(tmp, "readonly-cas");
                mkdirSync(roDir, { mode: 0o500 });
                try {
                    assert.equal(writeAstCasEntry({ ...makePayload(98), casDir: roDir }), false);
                } finally {
                    chmodSync(roDir, 0o700);
                }
            }
        });
    });
});

describe("Pillar 3.2 — RAM-Only Repo-Scoped Working Capsule", () => {
    it("isolates repos strictly by realpath, resolves symlinks, and enforces session/postCompact rules", () => {
        withTempDir((tmp) => {
            const repoA = join(tmp, "repo-a");
            const repoB = join(tmp, "repo-b");
            const linkA = join(tmp, "repo-a-link");
            mkdirSync(repoA, { recursive: true });
            mkdirSync(repoB, { recursive: true });
            symlinkSync(repoA, linkA);

            let clock = 1_000_000;
            const store = createWorkingCapsuleStore({ maxRepos: 4, ttlMs: 10_000, nowFn: () => clock });

            store.recordEdit(repoA, {
                sessionId: "sess-main",
                relFile: "src/auth.ts",
                symbols: ["verifyToken", "refreshSession"],
                contractBreaks: ["verifyToken arity 2->3"],
                driftLinks: ["docs/auth.md -> src/auth.ts"],
            });
            store.recordFailure(repoA, {
                sessionId: "sess-main",
                cmd: "node --test test/auth.test.js",
                summary: "AssertionError: expected 200 got 401",
                frames: ["src/auth.ts:42", "test/auth.test.js:18"],
            });
            store.recordRead(repoA, { sessionId: "sess-main", relFile: "src/auth.ts", span: "L1-L80" });

            // Repo B sees ZERO data from Repo A
            assert.equal(store.formatCapsule(repoB, { forSessionId: "sess-sub" }), null);

            // Same non-compacted session gets null (already saw its own activity)
            assert.equal(store.formatCapsule(repoA, { forSessionId: "sess-main", postCompact: false }), null);

            // Same session after /compact gets full capsule (and works through symlink!)
            const postCompactCap = store.formatCapsule(linkA, { forSessionId: "sess-main", postCompact: true });
            assert.ok(postCompactCap && postCompactCap.startsWith("[plexer capsule]"));
            assert.match(postCompactCap, /src\/auth\.ts/);
            assert.match(postCompactCap, /verifyToken/);
            assert.match(postCompactCap, /AssertionError/);
            assert.match(postCompactCap, /contract\(src\/auth\.ts\)/);
            assert.match(postCompactCap, /drift\(src\/auth\.ts\)/);

            // Subagent (different sessionId) gets capsule even without postCompact
            const subCap = store.formatCapsule(repoA, { forSessionId: "sess-subagent", postCompact: false });
            assert.ok(subCap && subCap.includes("src/auth.ts"));

            // clearFailures removes failure alert while keeping edits
            assert.equal(store.clearFailures(repoA), true);
            const afterPass = store.formatCapsule(repoA, { forSessionId: "sess-subagent" });
            assert.ok(afterPass && !afterPass.includes("AssertionError") && afterPass.includes("src/auth.ts"));

            // TTL pruning clears stale repo entries
            clock += 15_000;
            assert.equal(store.prune(clock), 1);
            assert.equal(store.formatCapsule(repoA, { postCompact: true }), null);
            assert.equal(store.getStats().repos, 0);
        });
    });

    it("enforces <= 1200 B cap under flood and LRU maxRepos eviction", () => {
        withTempDir((tmp) => {
            const store = createWorkingCapsuleStore({ maxRepos: 2, ttlMs: 60_000 });
            const r1 = join(tmp, "r1");
            const r2 = join(tmp, "r2");
            const r3 = join(tmp, "r3");
            for (const r of [r1, r2, r3]) mkdirSync(r, { recursive: true });

            // Flood r1 with 50 files, long symbols, alerts, and failure frames
            for (let i = 0; i < 50; i++) {
                store.recordEdit(r1, {
                    sessionId: "s1",
                    relFile: `src/deep/module_${i}/very_long_filename_${i}.ts`,
                    symbols: Array.from({ length: 20 }, (_, j) => `computeLongSymbolName_${i}_${j}`),
                    contractBreaks: [`signature mismatch on veryLongFunction_${i}(a, b, c, d)`],
                    driftLinks: [`docs/guide_${i}.md -> src/deep/module_${i}/very_long_filename_${i}.ts`],
                });
                store.recordRead(r1, { sessionId: "s1", relFile: `src/hot/file_${i}.ts`, span: `L1-L${100 + i}` });
            }
            store.recordFailure(r1, {
                sessionId: "s1",
                cmd: "npm test -- --grep very-long-test-suite-name-with-many-flags",
                summary: "TypeError: Cannot read properties of undefined (reading 'veryLongNestedPropertyName') ".repeat(4),
                frames: Array.from({ length: 10 }, (_, k) => `src/deep/frame_${k}.ts:${k * 10}`),
            });

            const cap = store.formatCapsule(r1, { forSessionId: "s2", maxBytes: 1200 });
            assert.ok(cap && cap.startsWith("[plexer capsule]"));
            assert.ok(Buffer.byteLength(cap, "utf8") <= 1200, `capsule must be <= 1200 B, got ${Buffer.byteLength(cap, "utf8")}`);

            // LRU eviction when maxRepos=2
            store.recordEdit(r2, { sessionId: "s1", relFile: "b.ts" });
            store.recordEdit(r3, { sessionId: "s1", relFile: "c.ts" });
            assert.equal(store.getStats().repos, 2);
            assert.equal(store.formatCapsule(r1, { postCompact: true }), null, "oldest repo r1 should be evicted");
            assert.ok(store.formatCapsule(r2, { postCompact: true }));
            assert.ok(store.formatCapsule(r3, { postCompact: true }));
        });
    });
});

describe("Pillar 3.3 — Guarded Delta-Only Re-Reads", () => {
    function makeLines(count, mutate = null) {
        const lines = [];
        for (let i = 1; i <= count; i++) {
            const base = `export function fn_${String(i).padStart(3, "0")}(v: number) { return v + ${i}; }`;
            lines.push(mutate ? mutate(i, base) : base);
        }
        return lines;
    }

    it("emits tiny delta (<30% bytes) with +-3 anchor lines + footer on 3-line edit in 120-line file", () => {
        withTempDir((tmp) => {
            const rel = "src/service.ts";
            const origLines = makeLines(120);
            const editedLines = makeLines(120, (ln, base) =>
                (ln >= 60 && ln <= 62 ? `export function fn_${String(ln).padStart(3, "0")}(v: number) { return v * ${ln + 100}; }` : base),
            );
            const abs = join(tmp, rel);
            mkdirSync(join(abs, ".."), { recursive: true });
            writeFileSync(abs, `${origLines.join("\n")}\n`, "utf8");

            const snapshots = new Map();
            const first = readSpans(tmp, `${rel}:L1-L120`, { readSnapshots: snapshots, sessionTurn: 2 });
            assert.equal(first.blocks.length, 1);
            assert.equal(first.blocks[0].truncated, false);
            assert.ok(!first.blocks[0].isDelta);
            const fullBytes = Buffer.byteLength(first.blocks[0].code, "utf8");

            // Edit 3 lines in the middle and re-read at turn 5 (gap = 3 <= 8)
            writeFileSync(abs, `${editedLines.join("\n")}\n`, "utf8");
            const second = readSpans(tmp, `${rel}:L1-L120`, { readSnapshots: snapshots, sessionTurn: 5 });
            const blk = second.blocks[0];
            assert.equal(blk.isDelta, true, "small edit within turn gap should emit delta");
            const deltaBytes = Buffer.byteLength(blk.code, "utf8");
            assert.ok(deltaBytes < fullBytes * 0.30, `expected delta <30% of full (${deltaBytes}/${fullBytes})`);

            // Check +-3 anchor lines (L57-L59 before, L63-L65 after) and +/- lines
            assert.match(blk.code, / L57: /);
            assert.match(blk.code, / L58: /);
            assert.match(blk.code, / L59: /);
            assert.match(blk.code, /-L60: /);
            assert.match(blk.code, /\+L60: /);
            assert.match(blk.code, /\+L62: /);
            assert.match(blk.code, / L63: /);
            assert.match(blk.code, / L64: /);
            assert.match(blk.code, / L65: /);
            assert.ok(!blk.code.includes(" L56: "), "anchor should stop at -3 lines");
            assert.ok(!blk.code.includes(" L66: "), "anchor should stop at +3 lines");
            assert.ok(
                blk.code.endsWith("[plexer delta vs turn 2 — pass --full for complete span]"),
                `unexpected footer:\n${blk.code}`,
            );

            // Rendered text preserves span header + delta body
            const rendered = formatReadSpans(second);
            assert.ok(rendered.includes("[plexer delta vs turn 2 — pass --full for complete span]"));
        });
    });

    it("falls back to full span on --full, turn gap > 8, clearReadSnapshots (/compact), and large rewrite (>55%)", () => {
        withTempDir((tmp) => {
            const rel = "src/service.ts";
            const abs = join(tmp, rel);
            mkdirSync(join(abs, ".."), { recursive: true });
            const v1 = makeLines(120);
            const v2 = makeLines(120, (ln, base) => (ln === 50 ? `${base} // patched` : base));
            const v3 = makeLines(120, (ln) => `export const rewritten_${ln} = ${ln * 7}; // full rewrite line`);

            // Test with plain Object snapshot store as well as Map
            const snaps = {};
            writeFileSync(abs, `${v1.join("\n")}\n`, "utf8");
            readSpans(tmp, `${rel}:L1-L120`, { readSnapshots: snaps, sessionTurn: 1 });

            // 1. --full always returns complete span
            writeFileSync(abs, `${v2.join("\n")}\n`, "utf8");
            const fullRes = readSpans(tmp, `${rel}:L1-L120`, { readSnapshots: snaps, sessionTurn: 2, full: true });
            assert.ok(!fullRes.blocks[0].isDelta);
            assert.ok(fullRes.blocks[0].code.includes("1: export function fn_001"));
            assert.ok(fullRes.blocks[0].code.includes("120: export function fn_120"));

            // 2. Turn gap > 8 resets to full span
            writeFileSync(abs, `${v1.join("\n")}\n`, "utf8");
            const staleRes = readSpans(tmp, `${rel}:L1-L120`, { readSnapshots: snaps, sessionTurn: 12 });
            assert.ok(!staleRes.blocks[0].isDelta, "turn gap 10 > 8 must reset to full span");

            // 3. clearReadSnapshots (on /compact) resets to full span
            clearReadSnapshots(snaps);
            assert.equal(Object.keys(snaps).length, 0);
            writeFileSync(abs, `${v2.join("\n")}\n`, "utf8");
            const afterCompact = readSpans(tmp, `${rel}:L1-L120`, { readSnapshots: snaps, sessionTurn: 13 });
            assert.ok(!afterCompact.blocks[0].isDelta, "cleared snapshots must return full span");

            // 4. Large rewrite (>55% bytes) automatically falls back to full span
            writeFileSync(abs, `${v3.join("\n")}\n`, "utf8");
            const rewriteRes = readSpans(tmp, `${rel}:L1-L120`, { readSnapshots: snaps, sessionTurn: 14 });
            assert.ok(!rewriteRes.blocks[0].isDelta, "large rewrite (>55%) must fall back to full span");
            assert.ok(rewriteRes.blocks[0].code.includes("1: export const rewritten_1"));

            // 5. Unchanged file returns null directly from computeGuardedReadDelta
            const unchangedDelta = computeGuardedReadDelta(
                { hash: contentHash(v3.join("\n")), lines: v3, turn: 14, start: 1, end: 120 },
                v3, 1, 120, 15,
            );
            assert.equal(unchangedDelta, null);

            // 6. Small 8-line function where delta > 55% falls back to null
            const smallPrev = makeLines(8);
            const smallCur = makeLines(8, (ln, base) => (ln === 4 || ln === 5 ? `${base} // changed` : base));
            const snapMap = new Map();
            recordReadSnapshot(snapMap, "small.ts", { hash: contentHash(smallPrev.join("\n")), lines: smallPrev, turn: 1, start: 1, end: 8 });
            const smallDelta = computeGuardedReadDelta(snapMap.get("small.ts"), smallCur, 1, 8, 2);
            assert.equal(smallDelta, null, "small span where delta > 55% should fall back to null");

            // 7. Unread region in same edited file returns null (never hides unseen code)
            const partialSnap = new Map();
            recordReadSnapshot(partialSnap, "partial.ts", { hash: contentHash(v1.join("\n")), lines: v1, turn: 1, start: 1, end: 30 });
            const unreadDelta = computeGuardedReadDelta(partialSnap.get("partial.ts"), v2, 70, 120, 2);
            assert.equal(unreadDelta, null, "unread line region must return null so agent receives full span");

            // 8. Backwards compatibility: readSpans without readSnapshots behaves identically
            const plain = readSpans(tmp, `${rel}:L1-L10`);
            assert.equal(plain.blocks.length, 1);
            assert.ok(!plain.blocks[0].isDelta);
            assert.ok(plain.blocks[0].code.includes("1: export const rewritten_1"));
        });
    });
});
});
