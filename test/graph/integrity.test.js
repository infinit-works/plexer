import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { describe, it } from "node:test";
import { invalidateGraphCaches, loadGraphCached } from "../../src/context/graph-store.js";
import { resolveSymbol } from "../../src/context/symbol-query.js";
import {
    WALK_RELATIONS,
    ARTIFACT_LINK_RELATIONS,
    NON_SCHEMA_ARTIFACT_LINK_RELATIONS,
} from "../../src/util/graph-types.js";
import { parseLightweightToml, parseLightweightYaml } from "../../src/graph/artifact-manifests.js";
import { buildGraph } from "../../src/graph/build.js";
import { checkGraph } from "../../src/graph/check.js";
import { pruneSidecars } from "../../src/graph/extractor-stamp.js";
import { buildRepoMap } from "../../src/graph/map.js";
import { ensureFreshGraph } from "../../src/graph/refresh.js";
import { linkTestsForGraph } from "../../src/context/test-links.js";
import {
    closeSqliteStores,
    openSqliteStore,
    setSqliteMeta,
    sqliteWalRevision,
    withSqliteTransaction,
} from "../../src/storage/sqlite-store.js";
import { inspectArtifactLinks } from "../../src/graph/artifact-links.js";
import { artifactLinksForTarget, collectTransitiveIncomingArtifactLinks } from "../../src/graph/traverse.js";
import { blastRadius, computeSymbolPostEditImpact } from "../../src/blast/blast.js";
import { textReport } from "../../src/blast/render.js";
import { contextDirFor } from "../../src/util/paths.js";
import { collectCoupledArtifacts } from "../../src/hooks/engine/drift-links.js";
import { editTargetsByPath, isPureCommentOrWhitespaceEdit } from "../../src/hooks/engine/post-tool/edit-blast.js";

describe("integrity: graph edge integrity", () => {
    function makeTempRepo(prefix) {
        return mkdtempSync(join(tmpdir(), `plexer-v34-${prefix}-`));
    }

    function writeFiles(root, map) {
        for (const [rel, content] of Object.entries(map)) {
            const abs = join(root, rel);
            mkdirSync(dirname(abs), { recursive: true });
            writeFileSync(abs, content);
        }
    }

    describe("graph-integrity-v34", () => {
        it("C1: checkGraph returns ok:true, removed:0 on repo with web/config/other files and resolves extensionless manifests", async () => {
            const root = makeTempRepo("c1-check");
            try {
                writeFiles(root, {
                    "src/app.js": "export function main() { return 42; }\n",
                    "public/index.html":
                        '<!doctype html><link rel="stylesheet" href="./style.css"><script src="../src/app.js"></script>\n',
                    "public/style.css": "body { color: #111; }\n",
                    ".editorconfig": "root = true\n[*]\nindent_style = space\n",
                    "notes.txt": "plain text other artifact\n",
                    Makefile: "build:\n\tnode src/app.js\n",
                    Dockerfile: "FROM node:22\nCOPY src/app.js /app/app.js\n",
                });

                await buildGraph(root);
                const check = await checkGraph(root);
                assert.equal(check.ok, true, `expected ok:true, got ${JSON.stringify(check)}`);
                assert.equal(check.removed.length, 0, `expected removed:0, got ${JSON.stringify(check.removed)}`);
                assert.equal(check.added.length, 0);
                assert.equal(check.changed.length, 0);

                assert.equal(WALK_RELATIONS.has("schema_link"), true, "WALK_RELATIONS includes schema_link");
                for (const rel of NON_SCHEMA_ARTIFACT_LINK_RELATIONS) {
                    assert.equal(WALK_RELATIONS.has(rel), false, `WALK_RELATIONS stays separate from ${rel}`);
                }

                const graph = loadGraphCached(join(root, "plexer"));
                assert.ok(graph, "graph loads from sqlite");
                const kinds = new Set(graph.nodes.map((n) => n.kind));
                assert.ok(kinds.has("web"), "graph has web nodes");
                assert.ok(kinds.has("config") || kinds.has("other"), "graph has config/other nodes");

                const makeHits = resolveSymbol(graph, "Makefile");
                assert.ok(
                    makeHits.some((n) => n.path === "Makefile"),
                    "resolveSymbol finds extensionless Makefile",
                );
                const dockerHits = resolveSymbol(graph, "Dockerfile");
                assert.ok(
                    dockerHits.some((n) => n.path === "Dockerfile"),
                    "resolveSymbol finds extensionless Dockerfile",
                );

                // H1: non-code file nodes must not pollute byName/byBareName or repo map symbol count
                assert.equal(graph.byName.has("index.html"), false, "web filename excluded from byName");
                assert.equal(graph.byName.has("notes.txt"), false, "other filename excluded from byName");
                const map = buildRepoMap(graph);
                assert.equal(map.totals.symbols, 1, "buildRepoMap counts only code symbols, not non-code artifacts");
            } finally {
                closeSqliteStores();
                invalidateGraphCaches();
                rmSync(root, { recursive: true, force: true });
            }
        });

        it("C2: adding a new code file and running incremental ensureFreshGraph preserves all existing artifact nodes and edges in SQLite", async () => {
            const root = makeTempRepo("c2-preserve");
            try {
                writeFiles(root, {
                    "src/index.js": "export function alpha() { return 1; }\n",
                    "README.md": "# Repo\nSee [src/index.js](src/index.js) and [assets/logo.svg](assets/logo.svg).\n",
                    "package.json": JSON.stringify({ name: "c2-test", main: "./src/index.js" }, null, 2) + "\n",
                    ".github/workflows/ci.yml":
                        "name: CI\non: [push]\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - run: node src/index.js\n",
                    "web/index.html":
                        '<html><head><link rel="stylesheet" href="./app.css"></head><body><img src="../assets/logo.svg"></body></html>\n',
                    "web/app.css": "body { margin: 0; }\n",
                    "assets/logo.svg": "<svg xmlns='http://www.w3.org/2000/svg'></svg>\n",
                });

                await buildGraph(root);
                const ctxDir = join(root, "plexer");
                const before = loadGraphCached(ctxDir);
                assert.ok(before);

                const artKinds = new Set(["doc", "manifest", "workflow", "web", "asset"]);
                const beforeArtIds = new Set(before.nodes.filter((n) => artKinds.has(n.kind)).map((n) => n.id));
                const beforeArtEdges = before.edges.filter((e) => NON_SCHEMA_ARTIFACT_LINK_RELATIONS.has(e.relation));
                assert.ok(beforeArtIds.has("README.md"), "before has doc");
                assert.ok(beforeArtIds.has("package.json"), "before has manifest");
                assert.ok(beforeArtIds.has(".github/workflows/ci.yml"), "before has workflow");
                assert.ok(beforeArtIds.has("web/index.html"), "before has web");
                assert.ok(beforeArtIds.has("assets/logo.svg"), "before has asset");
                assert.ok(
                    beforeArtEdges.length >= 3,
                    `expected >= 3 artifact edges before, got ${beforeArtEdges.length}`,
                );

                // Add a brand new code file in `src/` (triggers fast delta probe with changedDirNames.size > 0)
                const newFile = join(root, "src/added.js");
                writeFileSync(
                    newFile,
                    "import { alpha } from './index.js';\nexport function beta() { return alpha() + 1; }\n",
                );
                // Bump directory mtime explicitly in case filesystem tick matches build timestamp
                const future = new Date(Date.now() + 2000);
                utimesSync(join(root, "src"), future, future);

                const res = await ensureFreshGraph(root);
                assert.equal(res.refreshed, true, "ensureFreshGraph should detect added code file and refresh");

                // Reload fresh from SQLite (cold in-memory cache)
                invalidateGraphCaches(ctxDir);
                const after = loadGraphCached(ctxDir);
                assert.ok(after);

                assert.ok(
                    after.nodes.some((n) => n.id === "src/added.js"),
                    "new code file indexed",
                );
                const afterArtIds = new Set(after.nodes.filter((n) => artKinds.has(n.kind)).map((n) => n.id));
                for (const id of beforeArtIds) {
                    assert.ok(afterArtIds.has(id), `artifact node ${id} must survive incremental code-file addition`);
                }
                const afterArtEdgeKeys = new Set(
                    after.edges
                        .filter((e) => NON_SCHEMA_ARTIFACT_LINK_RELATIONS.has(e.relation))
                        .map((e) => `${e.source}|${e.relation}|${e.target}`),
                );
                for (const e of beforeArtEdges) {
                    const k = `${e.source}|${e.relation}|${e.target}`;
                    assert.ok(
                        afterArtEdgeKeys.has(k),
                        `artifact edge ${k} must survive incremental code-file addition`,
                    );
                }
            } finally {
                closeSqliteStores();
                invalidateGraphCaches();
                rmSync(root, { recursive: true, force: true });
            }
        });

        it("C3: parseLightweightToml and parseLightweightYaml block prototype pollution (__proto__/constructor/prototype)", () => {
            const tomlPayload =
                [
                    "[__proto__]",
                    'polluted = "x"',
                    "[a.constructor.prototype]",
                    'polluted2 = "y"',
                    "[safe]",
                    'inline = { __proto__ = "bad", constructor = "bad", ok = "yes" }',
                    '__proto__ = "direct"',
                    'val = "ok"',
                ].join("\n") + "\n";

            const yamlPayload =
                [
                    "__proto__:",
                    '  polluted: "x"',
                    "constructor:",
                    "  prototype:",
                    '    polluted2: "y"',
                    "safe:",
                    '  inline: { __proto__: "bad", prototype: "bad", ok: "yes" }',
                    "  items:",
                    '    - __proto__: "bad"',
                    '    - ok: "yes"',
                ].join("\n") + "\n";

            const t = parseLightweightToml(tomlPayload);
            const y = parseLightweightYaml(yamlPayload);

            assert.equal({}.polluted, undefined, "TOML must not pollute Object.prototype.polluted");
            assert.equal({}.polluted2, undefined, "TOML must not pollute Object.prototype.polluted2");
            assert.equal(Object.getPrototypeOf(t), null, "TOML root uses null prototype");
            assert.equal(Object.getPrototypeOf(t.safe), null, "TOML section uses null prototype");
            assert.equal(t.safe.val, "ok");
            assert.equal(t.safe.inline.ok, "yes");
            assert.equal(Object.hasOwn(t.safe.inline, "__proto__"), false);
            assert.equal(Object.hasOwn(t.safe.inline, "constructor"), false);

            assert.equal({}.polluted, undefined, "YAML must not pollute Object.prototype.polluted");
            assert.equal({}.polluted2, undefined, "YAML must not pollute Object.prototype.polluted2");
            assert.equal(Object.getPrototypeOf(y), null, "YAML root uses null prototype");
            assert.equal(Object.getPrototypeOf(y.safe), null, "YAML section uses null prototype");
            assert.equal(y.safe.inline.ok, "yes");
            assert.equal(Object.hasOwn(y.safe.inline, "__proto__"), false);
            assert.equal(Object.hasOwn(y.safe.inline, "prototype"), false);
        });

        it("H3: an update preserves schema_link and removing dynamic_loader/code_dir_io removes SQLite ghost rows", async () => {
            const root = makeTempRepo("h3-schema-ghosts");
            try {
                writeFiles(root, {
                    "db/schema.sql": "CREATE TABLE billing_accounts (\n  id INTEGER PRIMARY KEY\n);\n",
                    "src/billing_repo.ts": "export class BillingAccountRepository {\n  find() { return 1; }\n}\n",
                    "src/plugins/alpha.ts": "export const alpha = 1;\n",
                    "templates/welcome.txt": "hello\n",
                    "src/styles.css": ".root { display: block; }\n",
                    "src/loader.ts":
                        [
                            'import fs from "node:fs";',
                            'import "./styles.css";',
                            "export function loadAll() {",
                            '    const mods = import.meta.glob("./plugins/*.ts");',
                            '    const tpls = fs.readdirSync("../templates");',
                            "    return [mods, tpls];",
                            "}",
                        ].join("\n") + "\n",
                });

                await buildGraph(root);
                const ctxDir = join(root, "plexer");
                const before = loadGraphCached(ctxDir);
                assert.ok(before);

                const hasSchemaLink = (g) =>
                    g.edges.some(
                        (e) =>
                            e.relation === "schema_link" &&
                            e.source.startsWith("db/schema.sql#") &&
                            e.target.includes("BillingAccountRepository"),
                    );
                assert.equal(
                    hasSchemaLink(before),
                    true,
                    "initial build emits schema_link from SQL table to repository",
                );
                assert.ok(
                    before.edges.some(
                        (e) =>
                            e.source === "src/loader.ts" &&
                            e.relation === "asset_link" &&
                            e.refKind === "dynamic_loader",
                    ),
                    "initial build emits dynamic_loader asset_link",
                );
                assert.ok(
                    before.edges.some(
                        (e) =>
                            e.source === "src/loader.ts" && e.relation === "asset_link" && e.refKind === "code_dir_io",
                    ),
                    "initial build emits code_dir_io asset_link",
                );
                assert.ok(
                    before.edges.some(
                        (e) =>
                            e.source === "src/loader.ts" &&
                            e.relation === "asset_link" &&
                            e.target === "src/styles.css",
                    ),
                    "initial build emits code_import asset_link for styles.css",
                );

                // 1) Incremental edit to billing_repo.ts must preserve schema_link
                const future1 = new Date(Date.now() + 2000);
                writeFileSync(
                    join(root, "src/billing_repo.ts"),
                    "export class BillingAccountRepository {\n  find() { return 2; }\n}\n",
                );
                utimesSync(join(root, "src/billing_repo.ts"), future1, future1);
                const r1 = await ensureFreshGraph(root);
                assert.equal(r1.refreshed, true, "refresh runs after handler edit");
                invalidateGraphCaches(ctxDir);
                const afterHandlerEdit = loadGraphCached(ctxDir);
                assert.equal(hasSchemaLink(afterHandlerEdit), true, "handler edit preserves schema_link");

                // 2) Incremental edit to db/schema.sql must preserve schema_link
                const future2 = new Date(Date.now() + 4000);
                writeFileSync(
                    join(root, "db/schema.sql"),
                    "CREATE TABLE billing_accounts (\n  id INTEGER PRIMARY KEY,\n  label TEXT\n);\n",
                );
                utimesSync(join(root, "db/schema.sql"), future2, future2);
                const r2 = await ensureFreshGraph(root);
                assert.equal(r2.refreshed, true, "refresh runs after schema edit");
                invalidateGraphCaches(ctxDir);
                const afterSchemaEdit = loadGraphCached(ctxDir);
                assert.equal(hasSchemaLink(afterSchemaEdit), true, "schema edit preserves schema_link");

                // 3) Removing dynamic_loader & code_dir_io references removes ghost asset_links while preserving styles.css code_import
                const future3 = new Date(Date.now() + 6000);
                writeFileSync(
                    join(root, "src/loader.ts"),
                    'import "./styles.css";\nexport function loadAll() { return []; }\n',
                );
                utimesSync(join(root, "src/loader.ts"), future3, future3);
                const r3 = await ensureFreshGraph(root);
                assert.equal(r3.refreshed, true, "refresh runs after removing dynamic_loader/code_dir_io");
                invalidateGraphCaches(ctxDir);
                const afterRemoval = loadGraphCached(ctxDir);

                const ghosts = afterRemoval.edges.filter(
                    (e) =>
                        e.source === "src/loader.ts" &&
                        e.relation === "asset_link" &&
                        (e.refKind === "dynamic_loader" ||
                            e.refKind === "dynamic_loader_recursive" ||
                            e.refKind === "code_dir_io"),
                );
                assert.equal(ghosts.length, 0, `expected 0 ghost asset_links, found ${JSON.stringify(ghosts)}`);
                assert.ok(
                    afterRemoval.edges.some(
                        (e) =>
                            e.source === "src/loader.ts" &&
                            e.relation === "asset_link" &&
                            e.target === "src/styles.css",
                    ),
                    "valid code_import asset_link preserved after artifact replacement",
                );
            } finally {
                closeSqliteStores();
                invalidateGraphCaches();
                rmSync(root, { recursive: true, force: true });
            }
        });

        it("FP #2: fileURLToPath(new URL('./b.js', import.meta.url)) does NOT emit imports edge, while Worker/import(new URL) do", async () => {
            const root = makeTempRepo("fp2-meta-url");
            try {
                writeFiles(root, {
                    "src/b.js": "export function b() { return 1; }\n",
                    "src/worker.js": "export function runWorker() { return 2; }\n",
                    "src/dyn.js": "export function dynFn() { return 3; }\n",
                    "src/a.js":
                        [
                            'import { fileURLToPath } from "node:url";',
                            'const B_PATH = fileURLToPath(new URL("./b.js", import.meta.url));',
                            "export async function start() {",
                            '    const w = new Worker(new URL("./worker.js", import.meta.url));',
                            '    const m = await import(new URL("./dyn.js", import.meta.url));',
                            "    return [B_PATH, w, m];",
                            "}",
                        ].join("\n") + "\n",
                });

                await buildGraph(root);
                const graph = loadGraphCached(join(root, "plexer"));
                assert.ok(graph);

                const hasImport = (src, tgt) =>
                    graph.edges.some((e) => e.source === src && e.relation === "imports" && e.target === tgt);
                const hasAsset = (src, tgt) =>
                    graph.edges.some((e) => e.source === src && e.relation === "asset_link" && e.target === tgt);

                assert.equal(
                    hasImport("src/a.js", "src/b.js"),
                    false,
                    "fileURLToPath(new URL(...)) must NOT emit code imports edge",
                );
                assert.equal(
                    hasAsset("src/a.js", "src/b.js"),
                    true,
                    "fileURLToPath(new URL(...)) kept as asset_link path ref",
                );
                assert.equal(
                    hasImport("src/a.js", "src/worker.js"),
                    true,
                    "new Worker(new URL(...)) keeps code imports edge",
                );
                assert.equal(hasImport("src/a.js", "src/dyn.js"), true, "import(new URL(...)) keeps code imports edge");
            } finally {
                closeSqliteStores();
                invalidateGraphCaches();
                rmSync(root, { recursive: true, force: true });
            }
        });

        it("H1 & H2 & L1: bench/archive JSON never classified as test, sqliteWalRevision detects graph_version bump, pruneSidecars prunes .delta.jsonl", async () => {
            const root = makeTempRepo("h1-h2-l1");
            try {
                // 1) H1: linkTestsForGraph must never classify bench/archive/*.json as a covering test
                const mockGraph = {
                    nodes: [
                        { id: "src/core.js", path: "src/core.js", kind: "file", name: "core.js" },
                        { id: "src/core.js#run", path: "src/core.js", kind: "function", name: "run" },
                        {
                            id: "bench/archive/results-v2.json",
                            path: "bench/archive/results-v2.json",
                            kind: "manifest",
                            name: "results-v2.json",
                            artifact: true,
                        },
                        { id: "test/core.test.js", path: "test/core.test.js", kind: "file", name: "core.test.js" },
                    ],
                    edges: [
                        {
                            source: "bench/archive/results-v2.json",
                            target: "src/core.js#run",
                            relation: "manifest_link",
                        },
                        { source: "bench/archive/results-v2.json", target: "src/core.js", relation: "imports" },
                        { source: "test/core.test.js", target: "src/core.js", relation: "imports" },
                    ],
                };
                const links = linkTestsForGraph(mockGraph);
                const covering = links.testsForSymbol("src/core.js#run", "src/core.js");
                assert.equal(
                    covering.some((t) => t.testFile.includes("bench/archive/")),
                    false,
                    `bench/archive JSON must never appear in covering tests: ${JSON.stringify(covering)}`,
                );
                assert.ok(
                    covering.some((t) => t.testFile === "test/core.test.js"),
                    "real test file still linked",
                );

                // 2) H2: sqliteWalRevision includes graphVersion/dataVersion so loadGraphCached invalidates on version bump
                writeFiles(root, { "src/x.js": "export const x = 1;\n" });
                await buildGraph(root);
                const ctxDir = join(root, "plexer");
                const g1 = loadGraphCached(ctxDir);
                const rev1 = sqliteWalRevision(ctxDir);
                assert.ok(g1 && rev1 && rev1.graphVersion !== "");

                const store = openSqliteStore(ctxDir, { create: false });
                withSqliteTransaction(store, () => {
                    setSqliteMeta(store, "graph_version", String(Number(rev1.graphVersion) + 1));
                });
                const rev2 = sqliteWalRevision(ctxDir);
                assert.notEqual(
                    rev2.graphVersion,
                    rev1.graphVersion,
                    "sqliteWalRevision reflects graph_version change immediately",
                );
                const g2 = loadGraphCached(ctxDir);
                assert.notEqual(g2, g1, "loadGraphCached invalidates when graph_version increments");

                // 3) L1: pruneSidecars prunes stale .json AND stale .delta.jsonl files
                const cacheDir = join(root, "prune-test");
                mkdirSync(cacheDir, { recursive: true });
                const t0 = Date.now() - 10_000;
                for (let i = 0; i < 4; i++) {
                    const jf = join(cacheDir, `fingerprint.v${i}.json`);
                    const df = join(cacheDir, `fingerprint.v${i}.delta.jsonl`);
                    writeFileSync(jf, "{}");
                    writeFileSync(df, "{}\n");
                    const dt = new Date(t0 + i * 1000);
                    utimesSync(jf, dt, dt);
                    utimesSync(df, dt, dt);
                }
                pruneSidecars(cacheDir, "fingerprint", 2);
                const { readdirSync } = await import("node:fs");
                const remaining = readdirSync(cacheDir).sort();
                assert.deepEqual(
                    remaining,
                    [
                        "fingerprint.v2.delta.jsonl",
                        "fingerprint.v2.json",
                        "fingerprint.v3.delta.jsonl",
                        "fingerprint.v3.json",
                    ],
                    "pruneSidecars retains newest 2 .json and newest 2 .delta.jsonl sidecars",
                );
            } finally {
                closeSqliteStores();
                invalidateGraphCaches();
                rmSync(root, { recursive: true, force: true });
            }
        });

        it("src/index.d.ts NodeKind and EdgeRelation stay in sync with FILE_NODE_KINDS and GRAPH_RELATIONS", async () => {
            const { readFileSync } = await import("node:fs");
            const { FILE_NODE_KINDS } = await import("../../src/util/fs.js");
            const { GRAPH_RELATIONS } = await import("../../src/storage/sqlite-store.js");
            const dts = readFileSync(new URL("../../src/index.d.ts", import.meta.url), "utf8");
            const nodeKindBlock = dts.match(/export type NodeKind =([\s\S]*?);/)?.[1] ?? "";
            const edgeRelBlock = dts.match(/export type EdgeRelation =([\s\S]*?);/)?.[1] ?? "";
            for (const k of FILE_NODE_KINDS) {
                assert.ok(nodeKindBlock.includes(`"${k}"`), `NodeKind missing FILE_NODE_KINDS member "${k}"`);
            }
            for (const r of GRAPH_RELATIONS) {
                assert.ok(edgeRelBlock.includes(`"${r}"`), `EdgeRelation missing GRAPH_RELATIONS member "${r}"`);
            }
        });
    });
});

describe("integrity: anti-drift coupling", () => {
    function withTmpRepo(files, fn) {
        const root = mkdtempSync(join(tmpdir(), "plexer-v44-antidrift-"));
        try {
            for (const [rel, content] of Object.entries(files)) {
                const abs = join(root, rel);
                mkdirSync(join(abs, ".."), { recursive: true });
                writeFileSync(abs, content, "utf8");
            }
            return Promise.resolve(fn(root)).finally(() => {
                closeSqliteStores();
                invalidateGraphCaches();
                rmSync(root, { recursive: true, force: true });
            });
        } catch (err) {
            closeSqliteStores();
            invalidateGraphCaches();
            rmSync(root, { recursive: true, force: true });
            throw err;
        }
    }

    function writeAndBump(root, rel, content, deltaMs = 5000) {
        const abs = join(root, rel);
        mkdirSync(join(abs, ".."), { recursive: true });
        writeFileSync(abs, content, "utf8");
        const t = new Date(Date.now() + deltaMs);
        utimesSync(abs, t, t);
    }

    test("v44: incremental refresh preserves, adds, and removes cross-artifact contract links with cold-build parity", async () => {
        await withTmpRepo(
            {
                "db/schema.sql":
                    "CREATE TABLE ledger_entries (\n  id INTEGER PRIMARY KEY,\n  amount_cents INTEGER NOT NULL\n);\n",
                "openapi.yaml": [
                    "openapi: 3.0.3",
                    "info:",
                    "  title: Ledger API",
                    "  version: 1.0.0",
                    "paths:",
                    "  /api/v2/ledger/{entryId}:",
                    "    get:",
                    "      operationId: fetchLedgerEntry",
                    "",
                ].join("\n"),
                "docs/api.md": "# API\n\nCall `GET /api/v2/ledger/{entryId}` or set `LEDGER_AUDIT_BUCKET`.\n",
                "src/db/queries.js":
                    "export function loadLedger(db) {\n  return db.all('SELECT id FROM ledger_entries');\n}\n",
                "src/client.js": "export async function getEntry(id) {\n  return fetch('/api/v2/ledger/' + id);\n}\n",
                "src/routes.js": "export function registerRoutes(app) {\n  return app;\n}\n",
            },
            async (root) => {
                await buildGraph(root, { quiet: true });
                let graph = loadGraphCached(contextDirFor(root));
                const hasEdge = (g, src, tgt, rel) =>
                    g.edges.some((e) => e.source === src && e.target === tgt && e.relation === rel);

                // inspectArtifactLinks must include schema_link
                const inspected = inspectArtifactLinks(root, graph);
                assert.ok(Array.isArray(inspected.byRelation.schema_link), "inspectArtifactLinks exposes schema_link");
                assert.ok(inspected.summary.byRelation.schema_link >= 1, "schema_link count reported in summary");
                assert.equal(hasEdge(graph, "src/db/queries.js", "db/schema.sql", "schema_link"), true);

                // 1) Incremental edit to src/db/queries.js (unrelated body edit) MUST preserve SQL schema_link
                writeAndBump(
                    root,
                    "src/db/queries.js",
                    "export function loadLedger(db) {\n  // keep query\n  return db.all('SELECT id FROM ledger_entries');\n}\n",
                    5000,
                );
                await buildGraph(root, { quiet: true });
                invalidateGraphCaches();
                graph = loadGraphCached(contextDirFor(root));
                assert.equal(
                    hasEdge(graph, "src/db/queries.js", "db/schema.sql", "schema_link"),
                    true,
                    "incremental edit must NOT lose SQL schema_link",
                );

                // 2) Incremental edit adding HTTP route + env var in src/routes.js must trigger artifact re-resolution
                writeAndBump(
                    root,
                    "src/routes.js",
                    [
                        "export function fetchLedgerEntry(req, res) {",
                        "  const bucket = process.env.LEDGER_AUDIT_BUCKET;",
                        "  return res.json({ bucket });",
                        "}",
                        "export function registerRoutes(app) {",
                        "  app.get('/api/v2/ledger/:entryId', fetchLedgerEntry);",
                        "}",
                        "",
                    ].join("\n"),
                    10000,
                );
                await buildGraph(root, { quiet: true });
                invalidateGraphCaches();
                graph = loadGraphCached(contextDirFor(root));
                assert.equal(
                    hasEdge(graph, "openapi.yaml", "src/routes.js", "schema_link"),
                    true,
                    "OpenAPI route schema_link appears after incremental code edit",
                );
                assert.equal(
                    hasEdge(graph, "openapi.yaml", "src/routes.js#fetchLedgerEntry", "schema_link"),
                    true,
                    "OpenAPI operationId schema_link appears after incremental code edit",
                );
                assert.equal(
                    hasEdge(graph, "docs/api.md", "src/routes.js", "doc_link"),
                    true,
                    "doc route/env link appears after incremental code edit",
                );

                // 3) Incremental edit removing SQL query + route + env var must remove stale edges cleanly
                writeAndBump(root, "src/db/queries.js", "export function loadLedger() {\n  return [];\n}\n", 15000);
                writeAndBump(root, "src/routes.js", "export function registerRoutes(app) {\n  return app;\n}\n", 15000);
                await buildGraph(root, { quiet: true });
                invalidateGraphCaches();
                graph = loadGraphCached(contextDirFor(root));
                assert.equal(
                    hasEdge(graph, "src/db/queries.js", "db/schema.sql", "schema_link"),
                    false,
                    "removed SQL query must not leave ghost schema_link",
                );
                assert.equal(
                    hasEdge(graph, "openapi.yaml", "src/routes.js", "schema_link"),
                    false,
                    "removed HTTP route must not leave ghost OpenAPI schema_link",
                );
                assert.equal(
                    hasEdge(graph, "docs/api.md", "src/routes.js", "doc_link"),
                    false,
                    "removed route/env must not leave ghost doc_link",
                );
            },
        );
    });

    test("v44: Markdown fenced blocks, inline backtick contract anchors, section-scoped symbols, and zero-FP controls", async () => {
        await withTmpRepo(
            {
                "package.json": JSON.stringify(
                    {
                        name: "runbook-demo",
                        scripts: { deploy: "node scripts/deploy.js" },
                    },
                    null,
                    2,
                ),
                "scripts/deploy.js": "console.log('deploying');\n",
                "db/schema.sql": "CREATE TABLE billing_schedules (\n  id INTEGER PRIMARY KEY\n);\n",
                "src/cli.js": [
                    "export function parseCliArgs(argv) {",
                    "  const strict = argv.includes('--strict-ledger');",
                    "  const mode = process.env.BILLING_LEDGER_MODE;",
                    "  const env = process.env.NODE_ENV;",
                    "  return { strict, mode, env };",
                    "}",
                    "",
                ].join("\n"),
                "src/api/schedules.js": [
                    "export function calculateLedgerBalance(rows) { return rows.length; }",
                    "export function mountScheduleRoutes(app) {",
                    "  app.get('/api/v1/schedules/:id', (req, res) => res.json({}));",
                    "}",
                    "",
                ].join("\n"),
                "src/alpha.js": "export function execute() { return 'alpha'; }\n",
                "src/beta.js": "export function execute() { return 'beta'; }\n",
                "docs/runbook.md": [
                    "# Operations Runbook",
                    "",
                    "Pass `--strict-ledger` (not `--fake-nonexistent-flag`) and configure `BILLING_LEDGER_MODE` (not `NODE_ENV`).",
                    "Endpoint `GET /api/v1/schedules/{id}` reads `billing_schedules` (ignore `/api/v1/not/real`).",
                    "",
                    "```bash",
                    "$ node scripts/deploy.js --strict-ledger",
                    "npm run deploy",
                    "./does-not-exist-illustrative.sh",
                    "```",
                    "",
                    "```js",
                    "import { calculateLedgerBalance } from '../src/api/schedules.js';",
                    "import { fakeHelper } from './illustrative-missing.js';",
                    "calculateLedgerBalance([]);",
                    "```",
                    "",
                    "```yaml",
                    "env:",
                    "  BILLING_LEDGER_MODE: strict",
                    "  NODE_ENV: production",
                    "endpoint: /api/v1/schedules/{id}",
                    "```",
                    "",
                    "## Alpha (`src/alpha.js`)",
                    "",
                    "In a new paragraph, call `execute()` to run the alpha worker.",
                    "",
                    "## Beta (`src/beta.js`)",
                    "",
                    "In a new paragraph, call `execute()` to run the beta worker.",
                    "",
                    "## Unscoped Section",
                    "",
                    "Calling `execute()` here is ambiguous and must not link.",
                    "",
                ].join("\n"),
            },
            async (root) => {
                await buildGraph(root, { quiet: true });
                const graph = loadGraphCached(contextDirFor(root));
                const docEdges = graph.edges.filter((e) => e.source === "docs/runbook.md" && e.relation === "doc_link");
                const hasDoc = (tgt) => docEdges.some((e) => e.target === tgt && !e.broken);

                // Zero false broken links from fenced blocks or contract anchors
                const brokenDocEdges = docEdges.filter((e) => e.broken);
                assert.deepEqual(
                    brokenDocEdges,
                    [],
                    `expected 0 broken doc edges, got ${JSON.stringify(brokenDocEdges)}`,
                );

                // Fenced shell, code, config + inline backtick anchors
                assert.equal(hasDoc("scripts/deploy.js"), true, "fenced bash script links to scripts/deploy.js");
                assert.equal(hasDoc("package.json"), true, "fenced npm run deploy links to package.json");
                assert.equal(hasDoc("src/cli.js"), true, "CLI flag + env var anchors link to src/cli.js");
                assert.equal(
                    hasDoc("src/api/schedules.js"),
                    true,
                    "route + fenced import link to src/api/schedules.js",
                );
                assert.equal(
                    hasDoc("src/api/schedules.js#calculateLedgerBalance"),
                    true,
                    "fenced unique exported symbol links",
                );
                assert.equal(hasDoc("db/schema.sql"), true, "inline backtick SQL table name links to db/schema.sql");

                // Section-scoped symbol resolution across paragraph boundaries
                assert.equal(
                    hasDoc("src/alpha.js#execute"),
                    true,
                    "section-scoped execute() resolves to src/alpha.js#execute",
                );
                assert.equal(
                    hasDoc("src/beta.js#execute"),
                    true,
                    "section-scoped execute() resets on new heading to src/beta.js#execute",
                );
            },
        );
    });

    test("v44: first-class OpenAPI, GraphQL, Protobuf, JSON Schema, Dockerfile, Taskfile, Makefile, and i18n linkers", async () => {
        await withTmpRepo(
            {
                "package.json": JSON.stringify(
                    {
                        $schema: "https://json.schemastore.org/package.json",
                        name: "poly-contracts",
                    },
                    null,
                    2,
                ),
                "scripts/migrate.js": "console.log('migrating');\n",
                "scripts/start.js": "console.log('starting');\n",
                "src/config.js":
                    "export const SECRET = process.env.WEBHOOK_SIGNING_SECRET;\nexport const ENV = process.env.NODE_ENV;\n",
                "src/orders.js": [
                    "export function createOrderInvoice(req, res) { return res.json({}); }",
                    "export function mountOrders(app) {",
                    "  app.post('/api/v1/orders/:orderId/invoice', createOrderInvoice);",
                    "}",
                    "",
                ].join("\n"),
                "src/graphql/resolvers.js": [
                    "export class LedgerAdjustmentResolver {}",
                    "export function submitLedgerAdjustment(args) { return args; }",
                    "",
                ].join("\n"),
                "src/grpc/ledger.js": [
                    "export class LedgerBatchPayload {}",
                    "export class LedgerGatewayServer {",
                    "  commitLedgerBatch(req) { return req; }",
                    "}",
                    "",
                ].join("\n"),
                "src/validators/webhook.js": [
                    "export class OrderWebhookEnvelope {}",
                    "export const SCHEMA_FILE = 'schemas/order.schema.json';",
                    "",
                ].join("\n"),
                "src/ui/checkout.js": [
                    "export function renderCheckout(t, intl) {",
                    "  const a = t('checkout.errors.cardDeclined');",
                    "  const b = intl.formatMessage({ id: 'invoice_payment_declined' });",
                    "  const c = t('ok');",
                    "  return [a, b, c];",
                    "}",
                    "",
                ].join("\n"),
                "openapi.yaml": [
                    "openapi: 3.0.3",
                    "info:",
                    "  title: Orders",
                    "  version: 1.0.0",
                    "paths:",
                    "  /api/v1/orders/{orderId}/invoice:",
                    "    post:",
                    "      operationId: createOrderInvoice",
                    "",
                ].join("\n"),
                "schema.graphql": [
                    "type LedgerAdjustment {",
                    "  id: ID!",
                    "}",
                    "type Mutation {",
                    "  submitLedgerAdjustment(amount: Int!): LedgerAdjustment",
                    "}",
                    "",
                ].join("\n"),
                "ledger.proto": [
                    'syntax = "proto3";',
                    "message LedgerBatchPayload {",
                    "  string id = 1;",
                    "}",
                    "service LedgerGateway {",
                    "  rpc CommitLedgerBatch (LedgerBatchPayload) returns (LedgerBatchPayload);",
                    "}",
                    "",
                ].join("\n"),
                "schemas/order.schema.json": JSON.stringify(
                    {
                        $schema: "https://json-schema.org/draft/2020-12/schema",
                        title: "OrderWebhookEnvelope",
                        type: "object",
                        properties: { id: { type: "string" } },
                    },
                    null,
                    2,
                ),
                Dockerfile: [
                    "FROM node:22-alpine",
                    "ARG WEBHOOK_SIGNING_SECRET=dev",
                    "ENV NODE_ENV=production",
                    "COPY scripts/start.js /app/scripts/start.js",
                    "CMD node scripts/start.js",
                    "",
                ].join("\n"),
                Makefile: "migrate:\n\tnode scripts/migrate.js\n\t./illustrative-nonexistent.sh\n",
                "Taskfile.yml": [
                    "version: '3'",
                    "tasks:",
                    "  migrate:",
                    "    cmds:",
                    "      - node scripts/migrate.js",
                    "      - ./illustrative-missing-task.sh",
                    "",
                ].join("\n"),
                "locales/en.json": JSON.stringify(
                    {
                        ok: "OK",
                        checkout: { errors: { cardDeclined: "Card was declined" } },
                        invoice_payment_declined: "Payment declined",
                    },
                    null,
                    2,
                ),
            },
            async (root) => {
                await buildGraph(root, { quiet: true });
                const graph = loadGraphCached(contextDirFor(root));
                const hasEdge = (src, tgt, rel) =>
                    graph.edges.some((e) => e.source === src && e.target === tgt && e.relation === rel && !e.broken);

                // OpenAPI
                assert.equal(
                    hasEdge("openapi.yaml", "src/orders.js", "schema_link"),
                    true,
                    "OpenAPI path links to handler file",
                );
                assert.equal(
                    hasEdge("openapi.yaml", "src/orders.js#createOrderInvoice", "schema_link"),
                    true,
                    "OpenAPI operationId links to handler symbol",
                );

                // GraphQL
                assert.equal(
                    hasEdge("schema.graphql", "src/graphql/resolvers.js#submitLedgerAdjustment", "schema_link"),
                    true,
                    "GraphQL mutation field links to resolver",
                );
                assert.equal(
                    hasEdge("schema.graphql", "src/graphql/resolvers.js#LedgerAdjustmentResolver", "schema_link"),
                    true,
                    "GraphQL domain type links to resolver class",
                );

                // Protobuf
                assert.equal(
                    hasEdge("ledger.proto", "src/grpc/ledger.js#LedgerGatewayServer", "schema_link"),
                    true,
                    "Proto service links to server class",
                );
                assert.equal(
                    hasEdge("ledger.proto", "src/grpc/ledger.js#LedgerGatewayServer.commitLedgerBatch", "schema_link"),
                    true,
                    "Proto rpc links to server method",
                );
                assert.equal(
                    hasEdge("ledger.proto", "src/grpc/ledger.js#LedgerBatchPayload", "schema_link"),
                    true,
                    "Proto message links to type",
                );

                // JSON Schema (and package.json with $schema must NOT emit schema_link)
                assert.equal(
                    hasEdge("schemas/order.schema.json", "src/validators/webhook.js", "schema_link"),
                    true,
                    "JSON schema ref links to validator file",
                );
                assert.equal(
                    hasEdge(
                        "schemas/order.schema.json",
                        "src/validators/webhook.js#OrderWebhookEnvelope",
                        "schema_link",
                    ),
                    true,
                    "JSON schema title links to type",
                );
                assert.equal(
                    graph.edges.some((e) => e.source === "package.json" && e.relation === "schema_link"),
                    false,
                    "package.json IDE $schema must not emit schema_link",
                );

                // Dockerfile
                assert.equal(
                    hasEdge("Dockerfile", "scripts/start.js", "manifest_link"),
                    true,
                    "Dockerfile COPY/CMD links to scripts/start.js",
                );
                assert.equal(
                    hasEdge("Dockerfile", "src/config.js", "manifest_link"),
                    true,
                    "Dockerfile ARG links to code env var",
                );

                // Makefile & Taskfile (verified targets only, 0 broken links)
                assert.equal(
                    hasEdge("Makefile", "scripts/migrate.js", "manifest_link"),
                    true,
                    "Makefile links to scripts/migrate.js",
                );
                assert.equal(
                    hasEdge("Taskfile.yml", "scripts/migrate.js", "workflow_link"),
                    true,
                    "Taskfile links to scripts/migrate.js",
                );
                assert.equal(
                    graph.edges.some((e) => (e.source === "Makefile" || e.source === "Taskfile.yml") && e.broken),
                    false,
                    "Makefile/Taskfile emit 0 broken links on illustrative commands",
                );

                // i18n locale JSON
                const i18nEdges = graph.edges.filter(
                    (e) => e.source === "locales/en.json" && e.relation === "mount_link",
                );
                assert.ok(
                    i18nEdges.some((e) => e.target === "src/ui/checkout.js"),
                    "i18n locale JSON links to code call site",
                );
                assert.equal(
                    i18nEdges.some((e) => e.rawRef === "ok"),
                    false,
                    "short generic i18n key 'ok' must not link",
                );
            },
        );
    });

    test("v44: code-only repo with GraphQL/Proto (0 non-code artifacts) still emits schema_link", async () => {
        await withTmpRepo(
            {
                "api.graphql": "type Query {\n  fetchAccountSnapshot(id: ID!): String\n}\n",
                "src/resolvers.js": "export function fetchAccountSnapshot(id) { return id; }\n",
            },
            async (root) => {
                await buildGraph(root, { quiet: true });
                const graph = loadGraphCached(contextDirFor(root));
                assert.equal(
                    graph.edges.some(
                        (e) =>
                            e.source === "api.graphql" &&
                            e.target === "src/resolvers.js#fetchAccountSnapshot" &&
                            e.relation === "schema_link",
                    ),
                    true,
                    "code-only GraphQL repo emits schema_link even when artifactFiles.length === 0",
                );
            },
        );
    });

    test("v44: multi-hop barrel re-exports (depth 4), 2-hop cross-artifact blast closure, and root README/CHANGELOG FP cap", () => {
        assert.equal(ARTIFACT_LINK_RELATIONS.has("mount_link"), true);
        assert.equal(ARTIFACT_LINK_RELATIONS.has("schema_link"), true);
        assert.equal(WALK_RELATIONS.has("schema_link"), true);
        assert.equal(NON_SCHEMA_ARTIFACT_LINK_RELATIONS.has("mount_link"), true);

        const nodes = [
            // 4-hop barrel re-export chain: core -> b1 -> b2 -> b3 -> index <- docs/public-api.md
            { id: "src/core.js", name: "core.js", kind: "file", path: "src/core.js", span: "L1-L10" },
            {
                id: "src/core.js#computeTax",
                name: "computeTax",
                kind: "function",
                path: "src/core.js",
                span: "L1-L10",
                exported: true,
            },
            { id: "src/b1.js", name: "b1.js", kind: "file", path: "src/b1.js", span: "L1-L2" },
            { id: "src/b2.js", name: "b2.js", kind: "file", path: "src/b2.js", span: "L1-L2" },
            { id: "src/b3.js", name: "b3.js", kind: "file", path: "src/b3.js", span: "L1-L2" },
            { id: "src/index.js", name: "index.js", kind: "file", path: "src/index.js", span: "L1-L2" },
            {
                id: "docs/public-api.md",
                name: "public-api.md",
                kind: "doc",
                path: "docs/public-api.md",
                span: "L1-L20",
                artifact: true,
            },

            // 2-hop cross-artifact chain via OpenAPI + doc->doc + SQL
            {
                id: "openapi.yaml",
                name: "openapi.yaml",
                kind: "config",
                path: "openapi.yaml",
                span: "L1-L20",
                artifact: true,
            },
            { id: "docs/api.md", name: "api.md", kind: "doc", path: "docs/api.md", span: "L1-L20", artifact: true },
            {
                id: "docs/index.md",
                name: "index.md",
                kind: "doc",
                path: "docs/index.md",
                span: "L1-L20",
                artifact: true,
            },
            {
                id: ".github/workflows/api.yml",
                name: "api.yml",
                kind: "workflow",
                path: ".github/workflows/api.yml",
                span: "L1-L20",
                artifact: true,
            },
            { id: "src/webhook.js", name: "webhook.js", kind: "file", path: "src/webhook.js", span: "L1-L10" },
            { id: "db/schema.sql", name: "schema.sql", kind: "file", path: "db/schema.sql", span: "L1-L10" },
            { id: "docs/db.md", name: "db.md", kind: "doc", path: "docs/db.md", span: "L1-L10", artifact: true },
            { id: "src/reports.js", name: "reports.js", kind: "file", path: "src/reports.js", span: "L1-L10" },

            // Generic root README/CHANGELOG FP controls
            { id: "README.md", name: "README.md", kind: "doc", path: "README.md", span: "L1-L50", artifact: true },
            {
                id: "CHANGELOG.md",
                name: "CHANGELOG.md",
                kind: "doc",
                path: "CHANGELOG.md",
                span: "L1-L50",
                artifact: true,
            },
            {
                id: "docs/unrelated.md",
                name: "unrelated.md",
                kind: "doc",
                path: "docs/unrelated.md",
                span: "L1-L10",
                artifact: true,
            },
        ];
        const edges = [
            // 4-hop barrel re-exports
            { source: "src/b1.js", target: "src/core.js", relation: "reexports" },
            { source: "src/b2.js", target: "src/b1.js", relation: "reexports" },
            { source: "src/b3.js", target: "src/b2.js", relation: "reexports" },
            { source: "src/index.js", target: "src/b3.js", relation: "reexports" },
            { source: "docs/public-api.md", target: "src/index.js", relation: "doc_link", sites: [3] },

            // 2-hop cross-artifact via OpenAPI
            {
                source: "openapi.yaml",
                target: "src/core.js",
                relation: "schema_link",
                sites: [8],
                refKind: "openapi_path",
            },
            { source: "docs/api.md", target: "openapi.yaml", relation: "doc_link", sites: [4] },
            { source: ".github/workflows/api.yml", target: "openapi.yaml", relation: "workflow_link", sites: [12] },
            {
                source: "openapi.yaml",
                target: "src/webhook.js",
                relation: "schema_link",
                sites: [15],
                refKind: "openapi_operation",
            },

            // 2-hop doc -> doc -> code
            { source: "docs/api.md", target: "src/core.js", relation: "doc_link", sites: [9] },
            { source: "docs/index.md", target: "docs/api.md", relation: "doc_link", sites: [2] },

            // 2-hop via outgoing SQL schema_link
            {
                source: "src/core.js",
                target: "db/schema.sql",
                relation: "schema_link",
                sites: [6],
                refKind: "sql_table",
            },
            { source: "docs/db.md", target: "db/schema.sql", relation: "doc_link", sites: [5] },
            {
                source: "src/reports.js",
                target: "db/schema.sql",
                relation: "schema_link",
                sites: [4],
                refKind: "sql_table",
            },

            // Root README/CHANGELOG noise traps
            { source: "README.md", target: "src/core.js", relation: "doc_link", sites: [10] },
            { source: "docs/unrelated.md", target: "README.md", relation: "doc_link", sites: [1] },
            { source: "CHANGELOG.md", target: "docs/api.md", relation: "doc_link", sites: [1] },
        ];
        const graph = { nodes, edges };

        // Direct + transitive incoming artifact links
        const trans = collectTransitiveIncomingArtifactLinks(graph, ["src/core.js", "src/core.js#computeTax"]);
        const hasLink = (list, src, tgt, rel) =>
            list.some((l) => l.source === src && l.target === tgt && l.relation === rel);

        assert.equal(
            hasLink(trans, "docs/public-api.md", "src/index.js", "doc_link"),
            true,
            "4-hop barrel chain reaches docs/public-api.md",
        );
        assert.equal(
            trans.some(
                (l) =>
                    l.source === ".github/workflows/api.yml" &&
                    l.target === "openapi.yaml" &&
                    l.relation === "workflow_link" &&
                    l.hop === 2 &&
                    l.via === "openapi.yaml",
            ),
            true,
            "2-hop schema->workflow reaches api.yml with via: openapi.yaml",
        );
        assert.equal(
            hasLink(trans, "openapi.yaml", "src/webhook.js", "schema_link"),
            true,
            "2-hop schema->other code consumer reaches src/webhook.js",
        );
        assert.equal(
            hasLink(trans, "docs/db.md", "db/schema.sql", "doc_link"),
            true,
            "2-hop outgoing SQL schema -> docs/db.md",
        );
        assert.equal(
            hasLink(trans, "src/reports.js", "db/schema.sql", "schema_link"),
            true,
            "2-hop outgoing SQL schema -> other SQL consumer src/reports.js",
        );
        assert.equal(
            hasLink(trans, "docs/index.md", "docs/api.md", "doc_link"),
            true,
            "2-hop doc->doc reaches docs/index.md",
        );

        // Strict FP guards: README.md must NOT transit to docs/unrelated.md, CHANGELOG.md must NOT flood hop-2
        assert.equal(
            trans.some((l) => l.source === "docs/unrelated.md"),
            false,
            "root README.md must NOT act as 2-hop transit pivot",
        );
        assert.equal(
            trans.some((l) => l.source === "CHANGELOG.md"),
            false,
            "root CHANGELOG.md must NOT flood 2-hop doc links",
        );

        // Blast radius + render + post-edit impact integration
        const blast = blastRadius(
            graph,
            [{ path: "src/core.js", status: "modified", ranges: [{ start: 1, end: 10 }] }],
            "working tree",
            { depth: 2 },
        );
        assert.ok(
            blast.artifactLinks.some((l) => l.sourcePath === "docs/public-api.md" && l.via === "src/index.js"),
            "blastRadius includes 4-hop barrel doc",
        );
        assert.ok(
            blast.artifactLinks.some(
                (l) => l.sourcePath === "src/core.js" && l.targetPath === "db/schema.sql" && l.direction === "out",
            ),
            "blastRadius includes outgoing SQL schema_link",
        );
        assert.ok(
            blast.artifactLinks.some((l) => l.sourcePath === "docs/db.md" && l.via === "db/schema.sql"),
            "blastRadius includes 2-hop SQL doc",
        );
        assert.ok(
            blast.artifactLinks.some(
                (l) => l.sourcePath === ".github/workflows/api.yml" && l.targetPath === "openapi.yaml",
            ),
            "blastRadius includes 2-hop OpenAPI workflow",
        );

        const rendered = textReport(blast);
        assert.ok(rendered.includes("via: "), `expected via: formatting in textReport:\n${rendered}`);

        const postEdit = computeSymbolPostEditImpact(graph, process.cwd(), { file: "src/core.js", limit: 20 });
        assert.ok(
            postEdit.driftLinks.some((d) => d.target === "docs/public-api.md"),
            "post-edit driftLinks includes 4-hop barrel doc",
        );
        assert.ok(
            postEdit.driftLinks.some((d) => d.target === "src/webhook.js"),
            "post-edit driftLinks includes 2-hop OpenAPI sibling consumer",
        );
        assert.ok(
            postEdit.driftLinks.some((d) => d.target === "docs/db.md"),
            "post-edit driftLinks includes 2-hop SQL doc",
        );

        // Deterministic ordering of artifactLinksForTarget
        const revGraph = { nodes: [...nodes].reverse(), edges: [...edges].reverse() };
        const orderA = artifactLinksForTarget(graph, ["src/core.js"], { direction: "in", transitive: true }).map(
            (l) => `${l.hop}:${l.relation}:${l.source}->${l.target}`,
        );
        const orderB = artifactLinksForTarget(revGraph, ["src/core.js"], { direction: "in", transitive: true }).map(
            (l) => `${l.hop}:${l.relation}:${l.source}->${l.target}`,
        );
        assert.deepEqual(orderA, orderB, "artifactLinksForTarget ordering must be strictly deterministic");
    });
});

describe("integrity: incremental schema links and drift review fixes", () => {
    async function withTmpRepo(files, fn) {
        const dir = mkdtempSync(join(tmpdir(), "plexer-v44-rev-"));
        try {
            for (const [rel, content] of Object.entries(files)) {
                const full = join(dir, rel);
                mkdirSync(join(full, ".."), { recursive: true });
                writeFileSync(full, content, "utf8");
            }
            return await fn(dir);
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    }

    describe("v4.4 dual-review regression fixes", () => {
        it("incremental refresh preserves schema_link of unchanged files, cleans stale artifact schema_link, and detects new schemas/user.json refs", async () => {
            await withTmpRepo(
                {
                    "schema/orders.sql": "CREATE TABLE billing_orders (id INT PRIMARY KEY);\n",
                    "schemas/user.json": JSON.stringify({
                        $schema: "https://json-schema.org/draft/2020-12/schema",
                        type: "object",
                        properties: { id: { type: "string" } },
                    }),
                    "src/utils.js": "export function fmt(x) { return String(x); }\n",
                    "src/repo.js":
                        'import { fmt } from "./utils.js";\nexport function loadOrders() { return fmt("SELECT id FROM billing_orders"); }\n',
                    "src/validator.js": "export function checkUser(u) { return Boolean(u); }\n",
                },
                async (dir) => {
                    await buildGraph(dir, { quiet: true });
                    const outDir = contextDirFor(dir);
                    invalidateGraphCaches(outDir);
                    let g = loadGraphCached(outDir);
                    assert.ok(
                        g.edges.some(
                            (e) =>
                                e.relation === "schema_link" &&
                                e.source === "src/repo.js" &&
                                e.target === "schema/orders.sql",
                        ),
                        "initial SQL schema_link exists",
                    );

                    // Edit unrelated dependency src/utils.js of src/repo.js
                    writeFileSync(
                        join(dir, "src/utils.js"),
                        "export function fmt(x) { return String(x).trim(); }\n",
                        "utf8",
                    );
                    await buildGraph(dir, { quiet: true, incremental: true });
                    invalidateGraphCaches(outDir);
                    g = loadGraphCached(outDir);
                    assert.ok(
                        g.edges.some(
                            (e) =>
                                e.relation === "schema_link" &&
                                e.source === "src/repo.js" &&
                                e.target === "schema/orders.sql",
                        ),
                        "clean cone dependent keeps SQL schema_link",
                    );

                    // Add schemas/user.json ref without leading slash to existing file
                    writeFileSync(
                        join(dir, "src/validator.js"),
                        'const s = "schemas/user.json";\nexport function checkUser(u) { return Boolean(u && s); }\n',
                        "utf8",
                    );
                    await buildGraph(dir, { quiet: true, incremental: true });
                    invalidateGraphCaches(outDir);
                    g = loadGraphCached(outDir);
                    assert.ok(
                        g.edges.some(
                            (e) =>
                                e.relation === "schema_link" &&
                                e.source === "schemas/user.json" &&
                                e.target === "src/validator.js",
                        ),
                        "incremental edit detects schemas/user.json ref",
                    );

                    // Artifact-only deletion removes stale schema_link cleanly
                    rmSync(join(dir, "schemas/user.json"));
                    await buildGraph(dir, { quiet: true, incremental: true });
                    invalidateGraphCaches(outDir);
                    g = loadGraphCached(outDir);
                    assert.ok(
                        !g.edges.some((e) => e.relation === "schema_link" && e.source === "schemas/user.json"),
                        "artifact-only refresh deletes stale schema_link",
                    );
                },
            );
        });

        it("extracts Prisma models, Flask <param> & JS ${param} routes, compact/Allman GraphQL & Protobuf, filters i18n before slice, and rejects external JSON schema URLs", async () => {
            const localeObj = {};
            for (let i = 0; i < 550; i++) localeObj[`a_${String(i).padStart(4, "0")}.label`] = "x";
            localeObj["z_checkout.error.declined"] = "Declined";
            await withTmpRepo(
                {
                    "prisma/schema.prisma": "model LedgerAccount {\n  id Int @id\n}\n",
                    "src/ledger_repo.js": 'export function q() { return "SELECT id FROM ledgeraccount"; }\n',
                    "src/flask_api.py":
                        '@app.route("/api/users/<int:user_id>")\ndef get_user(user_id):\n    return user_id\n',
                    "src/web_client.js": "export function loadUser(id) { return fetch(`/api/users/${id}`); }\n",
                    "schema/api.graphql": "type Query { fetchAccountSnapshot: String }\n",
                    "schema/allman.proto": "service BillingRpc\n{\n  rpc IssueRefund(Req) returns (Res);\n}\n",
                    "src/resolvers.js":
                        "export function fetchAccountSnapshot() { return 'ok'; }\nexport function IssueRefund() { return 'ok'; }\n",
                    "schemas/user.schema.json": JSON.stringify({
                        $schema: "https://json-schema.org/draft/2020-12/schema",
                        type: "object",
                        properties: { id: { type: "string" } },
                    }),
                    "src/ext_ref.js": 'export const EXT = "https://example.org/user.schema.json";\n',
                    "locales/en.json": JSON.stringify(localeObj),
                    "src/ui.js": 'export function msg(t) { return t("z_checkout.error.declined"); }\n',
                },
                async (dir) => {
                    await buildGraph(dir, { quiet: true });
                    const outDir = contextDirFor(dir);
                    invalidateGraphCaches(outDir);
                    const g = loadGraphCached(outDir);
                    assert.ok(
                        g.edges.some((e) => e.relation === "schema_link" && e.target === "prisma/schema.prisma"),
                        "Prisma model extracted",
                    );
                    assert.ok(
                        g.edges.some(
                            (e) =>
                                e.relation === "mount_link" &&
                                e.refKind === "http_route" &&
                                e.source === "src/web_client.js" &&
                                e.target === "src/flask_api.py",
                        ),
                        "Flask <param> and JS ${param} route linked",
                    );
                    assert.ok(
                        g.edges.some(
                            (e) =>
                                e.relation === "schema_link" &&
                                e.source === "schema/api.graphql" &&
                                e.target.startsWith("src/resolvers.js#"),
                        ),
                        "compact GraphQL root field linked",
                    );
                    assert.ok(
                        g.edges.some(
                            (e) =>
                                e.relation === "schema_link" &&
                                e.source === "schema/allman.proto" &&
                                e.target.startsWith("src/resolvers.js#"),
                        ),
                        "Allman-brace Protobuf RPC linked",
                    );
                    assert.ok(
                        !g.edges.some(
                            (e) =>
                                e.relation === "schema_link" &&
                                e.source === "schemas/user.schema.json" &&
                                e.target === "src/ext_ref.js",
                        ),
                        "external URL does not link to local JSON schema",
                    );
                    assert.ok(
                        g.edges.some(
                            (e) =>
                                e.relation === "mount_link" &&
                                e.refKind === "i18n_key" &&
                                e.source === "locales/en.json" &&
                                e.target === "src/ui.js",
                        ),
                        "i18n key past index 500 still links",
                    );
                },
            );
        });

        it("handles Codex cmd patches, Python/Luau // floor division, and 2-hop schema direction/priority", () => {
            const targets = editTargetsByPath(
                {
                    tool_input: {
                        cmd: "apply_patch <<'EOF'\n*** Begin Patch\n*** Update File: src/a.js\n-const x = 1;\n+const x = 2;\n*** End Patch\nEOF",
                    },
                },
                "/tmp/repo",
            );
            assert.equal(targets.has("/tmp/repo/src/a.js"), true, "accepts tool_input.cmd for apply_patch");

            assert.equal(
                isPureCommentOrWhitespaceEdit([{ oldText: "// 2", newText: "// 0" }], "calc.py"),
                false,
                "Python floor division is not a comment",
            );
            assert.equal(
                isPureCommentOrWhitespaceEdit([{ oldText: "// 2", newText: "// 0" }], "calc.luau"),
                false,
                "Luau floor division is not a comment",
            );
            assert.equal(
                isPureCommentOrWhitespaceEdit([{ oldText: "// old", newText: "// new" }], "calc.js"),
                true,
                "JS // line is a comment",
            );

            // 2-hop schema_link direction + hop-1 priority over hop-2
            const graph = {
                nodes: [
                    { id: "src/billing.js", name: "billing.js", kind: "file", path: "src/billing.js", span: "L1-L5" },
                    {
                        id: "src/billing.js#charge",
                        name: "charge",
                        kind: "function",
                        path: "src/billing.js",
                        span: "L1-L5",
                        exported: true,
                    },
                    { id: "src/auth.js", name: "auth.js", kind: "file", path: "src/auth.js", span: "L1-L5" },
                    { id: "z_spec/api.yaml", name: "api.yaml", kind: "config", path: "z_spec/api.yaml" },
                ],
                edges: [
                    {
                        source: "z_spec/api.yaml",
                        target: "src/billing.js",
                        relation: "schema_link",
                        refKind: "openapi_route",
                    },
                    {
                        source: "z_spec/api.yaml",
                        target: "src/auth.js",
                        relation: "schema_link",
                        refKind: "openapi_route",
                    },
                ],
            };
            const coupled = collectCoupledArtifacts(graph, ["src/billing.js"], ["src/billing.js#charge"]);
            assert.ok(
                coupled.some((c) => c.path === "src/auth.js" && c.hop === 2),
                "drift-links resolves 2-hop outgoing schema peer",
            );
            const impact = computeSymbolPostEditImpact(graph, "/tmp/repo", {
                file: "src/billing.js",
                lines: [1],
                limit: 1,
            });
            assert.equal(
                impact.driftLinks[0].target,
                "z_spec/api.yaml",
                "hop-1 schema sorts ahead of alphabetically earlier hop-2 peer",
            );
        });
    });
});
