import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { invalidateGraphCaches, loadGraphCached } from "../src/context/graph-store.js";
import { ARTIFACT_LINK_RELATIONS, resolveSymbol, WALK_RELATIONS } from "../src/context/symbol-query.js";
import { parseLightweightToml, parseLightweightYaml } from "../src/graph/artifact-manifests.js";
import { buildGraph } from "../src/graph/build.js";
import { checkGraph } from "../src/graph/check.js";
import { pruneSidecars } from "../src/graph/extractor-stamp.js";
import { buildRepoMap } from "../src/graph/map.js";
import { ensureFreshGraph } from "../src/graph/refresh.js";
import { linkTestsForGraph } from "../src/context/test-links.js";
import { closeSqliteStores, openSqliteStore, setSqliteMeta, sqliteWalRevision, withSqliteTransaction } from "../src/storage/sqlite-store.js";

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
                "public/index.html": '<!doctype html><link rel="stylesheet" href="./style.css"><script src="../src/app.js"></script>\n',
                "public/style.css": "body { color: #111; }\n",
                ".editorconfig": "root = true\n[*]\nindent_style = space\n",
                "notes.txt": "plain text other artifact\n",
                "Makefile": "build:\n\tnode src/app.js\n",
                "Dockerfile": "FROM node:22\nCOPY src/app.js /app/app.js\n",
            });

            await buildGraph(root);
            const check = await checkGraph(root);
            assert.equal(check.ok, true, `expected ok:true, got ${JSON.stringify(check)}`);
            assert.equal(check.removed.length, 0, `expected removed:0, got ${JSON.stringify(check.removed)}`);
            assert.equal(check.added.length, 0);
            assert.equal(check.changed.length, 0);

            assert.equal(WALK_RELATIONS.has("schema_link"), true, "WALK_RELATIONS includes schema_link");
            for (const rel of ARTIFACT_LINK_RELATIONS) {
                assert.equal(WALK_RELATIONS.has(rel), false, `WALK_RELATIONS stays separate from ${rel}`);
            }

            const graph = loadGraphCached(join(root, "plexer"));
            assert.ok(graph, "graph loads from sqlite");
            const kinds = new Set(graph.nodes.map((n) => n.kind));
            assert.ok(kinds.has("web"), "graph has web nodes");
            assert.ok(kinds.has("config") || kinds.has("other"), "graph has config/other nodes");

            const makeHits = resolveSymbol(graph, "Makefile");
            assert.ok(makeHits.some((n) => n.path === "Makefile"), "resolveSymbol finds extensionless Makefile");
            const dockerHits = resolveSymbol(graph, "Dockerfile");
            assert.ok(dockerHits.some((n) => n.path === "Dockerfile"), "resolveSymbol finds extensionless Dockerfile");

            // H1: non-code file nodes must not pollute byName/byBareName or repo map symbol count
            assert.equal(graph.byName.has("index.html"), false, "web filename excluded from byName");
            assert.equal(graph.byName.has("notes.txt"), false, "other filename excluded from byName");
            const map = buildRepoMap(graph);
            assert.equal(map.totals.symbols, 1, "buildRepoMap counts only code symbols, not non-code artifacts");
        }
        finally {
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
                ".github/workflows/ci.yml": "name: CI\non: [push]\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - run: node src/index.js\n",
                "web/index.html": '<html><head><link rel="stylesheet" href="./app.css"></head><body><img src="../assets/logo.svg"></body></html>\n',
                "web/app.css": "body { margin: 0; }\n",
                "assets/logo.svg": "<svg xmlns='http://www.w3.org/2000/svg'></svg>\n",
            });

            await buildGraph(root);
            const ctxDir = join(root, "plexer");
            const before = loadGraphCached(ctxDir);
            assert.ok(before);

            const artKinds = new Set(["doc", "manifest", "workflow", "web", "asset"]);
            const beforeArtIds = new Set(before.nodes.filter((n) => artKinds.has(n.kind)).map((n) => n.id));
            const beforeArtEdges = before.edges.filter((e) => ARTIFACT_LINK_RELATIONS.has(e.relation));
            assert.ok(beforeArtIds.has("README.md"), "before has doc");
            assert.ok(beforeArtIds.has("package.json"), "before has manifest");
            assert.ok(beforeArtIds.has(".github/workflows/ci.yml"), "before has workflow");
            assert.ok(beforeArtIds.has("web/index.html"), "before has web");
            assert.ok(beforeArtIds.has("assets/logo.svg"), "before has asset");
            assert.ok(beforeArtEdges.length >= 3, `expected >= 3 artifact edges before, got ${beforeArtEdges.length}`);

            // Add a brand new code file in `src/` (triggers fast delta probe with changedDirNames.size > 0)
            const newFile = join(root, "src/added.js");
            writeFileSync(newFile, "import { alpha } from './index.js';\nexport function beta() { return alpha() + 1; }\n");
            // Bump directory mtime explicitly in case filesystem tick matches build timestamp
            const future = new Date(Date.now() + 2000);
            utimesSync(join(root, "src"), future, future);

            const res = await ensureFreshGraph(root);
            assert.equal(res.refreshed, true, "ensureFreshGraph should detect added code file and refresh");

            // Reload fresh from SQLite (cold in-memory cache)
            invalidateGraphCaches(ctxDir);
            const after = loadGraphCached(ctxDir);
            assert.ok(after);

            assert.ok(after.nodes.some((n) => n.id === "src/added.js"), "new code file indexed");
            const afterArtIds = new Set(after.nodes.filter((n) => artKinds.has(n.kind)).map((n) => n.id));
            for (const id of beforeArtIds) {
                assert.ok(afterArtIds.has(id), `artifact node ${id} must survive incremental code-file addition`);
            }
            const afterArtEdgeKeys = new Set(
                after.edges
                    .filter((e) => ARTIFACT_LINK_RELATIONS.has(e.relation))
                    .map((e) => `${e.source}|${e.relation}|${e.target}`),
            );
            for (const e of beforeArtEdges) {
                const k = `${e.source}|${e.relation}|${e.target}`;
                assert.ok(afterArtEdgeKeys.has(k), `artifact edge ${k} must survive incremental code-file addition`);
            }
        }
        finally {
            closeSqliteStores();
            invalidateGraphCaches();
            rmSync(root, { recursive: true, force: true });
        }
    });

    it("C3: parseLightweightToml and parseLightweightYaml block prototype pollution (__proto__/constructor/prototype)", () => {
        const tomlPayload = [
            "[__proto__]",
            'polluted = "x"',
            "[a.constructor.prototype]",
            'polluted2 = "y"',
            "[safe]",
            'inline = { __proto__ = "bad", constructor = "bad", ok = "yes" }',
            '__proto__ = "direct"',
            'val = "ok"',
        ].join("\n") + "\n";

        const yamlPayload = [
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

        assert.equal(({}).polluted, undefined, "TOML must not pollute Object.prototype.polluted");
        assert.equal(({}).polluted2, undefined, "TOML must not pollute Object.prototype.polluted2");
        assert.equal(Object.getPrototypeOf(t), null, "TOML root uses null prototype");
        assert.equal(Object.getPrototypeOf(t.safe), null, "TOML section uses null prototype");
        assert.equal(t.safe.val, "ok");
        assert.equal(t.safe.inline.ok, "yes");
        assert.equal(Object.hasOwn(t.safe.inline, "__proto__"), false);
        assert.equal(Object.hasOwn(t.safe.inline, "constructor"), false);

        assert.equal(({}).polluted, undefined, "YAML must not pollute Object.prototype.polluted");
        assert.equal(({}).polluted2, undefined, "YAML must not pollute Object.prototype.polluted2");
        assert.equal(Object.getPrototypeOf(y), null, "YAML root uses null prototype");
        assert.equal(Object.getPrototypeOf(y.safe), null, "YAML section uses null prototype");
        assert.equal(y.safe.inline.ok, "yes");
        assert.equal(Object.hasOwn(y.safe.inline, "__proto__"), false);
        assert.equal(Object.hasOwn(y.safe.inline, "prototype"), false);
    });

    it("H3: coneOnly rebuild preserves schema_link and removing dynamic_loader/code_dir_io removes SQLite ghost rows", async () => {
        const root = makeTempRepo("h3-schema-ghosts");
        try {
            writeFiles(root, {
                "db/schema.sql": "CREATE TABLE billing_accounts (\n  id INTEGER PRIMARY KEY\n);\n",
                "src/billing_repo.ts": "export class BillingAccountRepository {\n  find() { return 1; }\n}\n",
                "src/plugins/alpha.ts": "export const alpha = 1;\n",
                "templates/welcome.txt": "hello\n",
                "src/styles.css": ".root { display: block; }\n",
                "src/loader.ts": [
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

            const hasSchemaLink = (g) => g.edges.some(
                (e) => e.relation === "schema_link" && e.source.startsWith("db/schema.sql#") && e.target.includes("BillingAccountRepository"),
            );
            assert.equal(hasSchemaLink(before), true, "initial build emits schema_link from SQL table to repository");
            assert.ok(
                before.edges.some((e) => e.source === "src/loader.ts" && e.relation === "asset_link" && e.refKind === "dynamic_loader"),
                "initial build emits dynamic_loader asset_link",
            );
            assert.ok(
                before.edges.some((e) => e.source === "src/loader.ts" && e.relation === "asset_link" && e.refKind === "code_dir_io"),
                "initial build emits code_dir_io asset_link",
            );
            assert.ok(
                before.edges.some((e) => e.source === "src/loader.ts" && e.relation === "asset_link" && e.target === "src/styles.css"),
                "initial build emits code_import asset_link for styles.css",
            );

            // 1) Incremental edit to billing_repo.ts (triggers coneOnly rebuild) must preserve schema_link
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
            assert.equal(hasSchemaLink(afterHandlerEdit), true, "coneOnly handler edit preserves schema_link");

            // 2) Incremental edit to db/schema.sql (triggers coneOnly rebuild) must preserve schema_link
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
            assert.equal(hasSchemaLink(afterSchemaEdit), true, "coneOnly schema edit preserves schema_link");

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
                (e) => e.source === "src/loader.ts" && e.relation === "asset_link" &&
                    (e.refKind === "dynamic_loader" || e.refKind === "dynamic_loader_recursive" || e.refKind === "code_dir_io"),
            );
            assert.equal(ghosts.length, 0, `expected 0 ghost asset_links, found ${JSON.stringify(ghosts)}`);
            assert.ok(
                afterRemoval.edges.some((e) => e.source === "src/loader.ts" && e.relation === "asset_link" && e.target === "src/styles.css"),
                "valid code_import asset_link preserved after artifact replacement",
            );
        }
        finally {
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
                "src/a.js": [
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

            const hasImport = (src, tgt) => graph.edges.some((e) => e.source === src && e.relation === "imports" && e.target === tgt);
            const hasAsset = (src, tgt) => graph.edges.some((e) => e.source === src && e.relation === "asset_link" && e.target === tgt);

            assert.equal(hasImport("src/a.js", "src/b.js"), false, "fileURLToPath(new URL(...)) must NOT emit code imports edge");
            assert.equal(hasAsset("src/a.js", "src/b.js"), true, "fileURLToPath(new URL(...)) kept as asset_link path ref");
            assert.equal(hasImport("src/a.js", "src/worker.js"), true, "new Worker(new URL(...)) keeps code imports edge");
            assert.equal(hasImport("src/a.js", "src/dyn.js"), true, "import(new URL(...)) keeps code imports edge");
        }
        finally {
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
                    { id: "bench/archive/results-v2.json", path: "bench/archive/results-v2.json", kind: "manifest", name: "results-v2.json", artifact: true },
                    { id: "test/core.test.js", path: "test/core.test.js", kind: "file", name: "core.test.js" },
                ],
                edges: [
                    { source: "bench/archive/results-v2.json", target: "src/core.js#run", relation: "manifest_link" },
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
            assert.ok(covering.some((t) => t.testFile === "test/core.test.js"), "real test file still linked");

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
            assert.notEqual(rev2.graphVersion, rev1.graphVersion, "sqliteWalRevision reflects graph_version change immediately");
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
                ["fingerprint.v2.delta.jsonl", "fingerprint.v2.json", "fingerprint.v3.delta.jsonl", "fingerprint.v3.json"],
                "pruneSidecars retains newest 2 .json and newest 2 .delta.jsonl sidecars",
            );
        }
        finally {
            closeSqliteStores();
            invalidateGraphCaches();
            rmSync(root, { recursive: true, force: true });
        }
    });

    it("src/index.d.ts NodeKind and EdgeRelation stay in sync with FILE_NODE_KINDS and GRAPH_RELATIONS", async () => {
        const { readFileSync } = await import("node:fs");
        const { FILE_NODE_KINDS } = await import("../src/util/fs.js");
        const { GRAPH_RELATIONS } = await import("../src/storage/sqlite-store.js");
        const dts = readFileSync(new URL("../src/index.d.ts", import.meta.url), "utf8");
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
