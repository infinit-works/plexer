import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { extractCodeFileArtifactEdgesOnly } from "../src/graph/artifact-links.js";
import { buildGraph } from "../src/graph/build.js";
import { extractFile, warmDepthGrammars } from "../src/graph/extract.js";
import { ensureFreshChildren, refreshNote } from "../src/graph/refresh.js";
import { resolveEdges } from "../src/graph/resolve.js";
import {
    closeSqliteStores,
    computeNormalizedShingles,
    flushWiringJsonIfDirty,
    getHealthFindings,
    getLatestHealthRun,
    listFrictionEvents,
    listHealthRuns,
    openSqliteStore,
    queryAstShingles,
    readGraphFromSqlite,
    recordFrictionEvent,
    sqliteHasGraph,
    sqliteStorePath,
} from "../src/storage/sqlite-store.js";
import { isWithinRoot } from "../src/util/fs.js";
import { CACHE_DIR, contextDirFor } from "../src/util/paths.js";
import { federateAsk, federateCallers, federateGrep, writeWorkspace } from "../src/workspace/workspace.js";

function makeTempDir(prefix) {
    return mkdtempSync(join(tmpdir(), `plexer-fix-${prefix}-`));
}

function writeFiles(root, files) {
    for (const [rel, content] of Object.entries(files)) {
        const abs = join(root, rel);
        mkdirSync(join(abs, ".."), { recursive: true });
        writeFileSync(abs, content, "utf8");
    }
}

test("#2 & #3: incremental code->artifact edits, art.skipped cone preservation, and mount_link cleanup", async () => {
    const root = makeTempDir("art-inc");
    const outDir = contextDirFor(root);
    try {
        writeFiles(root, {
            "data/config.json": JSON.stringify({ port: 8080 }),
            "public/index.html": '<!doctype html><html><body><div id="app-root" data-widget="clock"></div></body></html>\n',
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
            loaded.edges.some((e) => e.source === "src/b.js" && e.relation === "asset_link" && e.target === "data/config.json"),
            "initial build has src/b.js -> data/config.json asset_link",
        );
        assert.ok(
            loaded.edges.some((e) => e.source === "public/index.html" && e.relation === "mount_link" && e.target === "src/ui.js"),
            "initial build has public/index.html -> src/ui.js mount_link",
        );

        // #2 direct iterable support in extractCodeFileArtifactEdgesOnly
        const setEdges = extractCodeFileArtifactEdgesOnly(root, loaded.nodes, new Set(["src/b.js"]), {
            repoFileSet: new Set(["data/config.json", "src/a.js", "src/b.js", "src/ui.js", "public/index.html"]),
            repoDirSet: new Set(["data", "src", "public"]),
        });
        assert.ok(
            setEdges.some((e) => e.source === "src/b.js" && e.relation === "asset_link" && e.target === "data/config.json"),
            "extractCodeFileArtifactEdgesOnly accepts Set input",
        );

        // #3: edit src/a.js (pulls src/b.js into conePaths while art.skipped is true)
        writeFileSync(join(root, "src/a.js"), "export function alpha() { return 1; }\nexport function gamma() { return 2; }\n", "utf8");
        await buildGraph(root, { exportWiring: true });
        loaded = readGraphFromSqlite(outDir).graph;
        assert.ok(
            loaded.edges.some((e) => e.source === "src/b.js" && e.relation === "asset_link" && e.target === "data/config.json"),
            "art.skipped cone rebuild preserves src/b.js -> data/config.json in SQLite",
        );
        const wiring = JSON.parse(readFileSync(join(outDir, ".graph", "wiring.json"), "utf8"));
        assert.ok(
            wiring.edges.some((e) => e.source === "src/b.js" && e.relation === "asset_link" && e.target === "data/config.json"),
            "art.skipped cone rebuild preserves src/b.js -> data/config.json in wiring.json",
        );

        // #2: body-only edit to src/a.js adding a new readFileSync("data/config.json")
        writeFileSync(
            join(root, "src/a.js"),
            'import { readFileSync } from "node:fs";\nexport function alpha() { return readFileSync("data/config.json", "utf8").length; }\nexport function gamma() { return 2; }\n',
            "utf8",
        );
        await buildGraph(root, { exportWiring: true });
        loaded = readGraphFromSqlite(outDir).graph;
        assert.ok(
            loaded.edges.some((e) => e.source === "src/a.js" && e.relation === "asset_link" && e.target === "data/config.json"),
            "incremental body-only edit persists newly added code->artifact edge",
        );

        // #2 & #3: removing DOM mount from src/ui.js triggers artifact rescan AND cleans stale mount_link from SQLite + wiring.json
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

        // #2: re-adding DOM mount in src/ui.js detects DOM-mount indicator and restores mount_link
        writeFileSync(join(root, "src/ui.js"), 'export function mount() { return document.querySelector("[data-widget=\\"clock\\"]"); }\n', "utf8");
        await buildGraph(root, { exportWiring: true });
        loaded = readGraphFromSqlite(outDir).graph;
        assert.ok(
            loaded.edges.some((e) => e.source === "public/index.html" && e.relation === "mount_link" && e.target === "src/ui.js"),
            "re-adding DOM mount selector in JS incrementally restores mount_link",
        );
    }
    finally {
        closeSqliteStores(outDir);
        rmSync(root, { recursive: true, force: true });
    }
});

test("#23 & #24: Kotlin extension return types and Go NewX() cross-file interface factory upgrade", async () => {
    await warmDepthGrammars(["kotlin", "go"]);

    // #23: Kotlin extension function receiver must NOT be treated as return type
    const ktSrc = [
        "class Foo { fun run() {} }",
        "class Baz { fun execute() {} }",
        "fun Foo.toBaz(): Baz { return Baz() }",
        "fun Foo.noop() {}",
        "fun demo(f: Foo) {",
        "    val x = f.toBaz()",
        "    x.execute()",
        "}",
        "",
    ].join("\n");
    const ktRes = extractFile("src/ext.kt", ktSrc, "kotlin");
    const toBazNode = ktRes.nodes.find((n) => n.name === "toBaz");
    const noopNode = ktRes.nodes.find((n) => n.name === "noop");
    assert.equal(toBazNode?.returnType, "Baz", "Kotlin extension function returnType is Baz, not receiver Foo");
    assert.equal(noopNode?.returnType ?? null, null, "Unit Kotlin extension function has no returnType");
    const ktResolved = resolveEdges(ktRes.nodes, ktRes.rawEdges, {});
    assert.ok(
        ktResolved.some((e) => e.source === "src/ext.kt#demo" && e.relation === "calls" && e.target === "src/ext.kt#Baz.execute"),
        "x = f.toBaz(); x.execute() resolves through Foo.toBaz returnType to Baz.execute",
    );

    // #24: Go cross-file NewStore() returning interface Storage upgrades s.Save()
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
    const goCaller = [
        "package data",
        "func Run() {",
        "    s := NewStore()",
        "    _ = s.Save()",
        "}",
        "",
    ].join("\n");
    const f1 = extractFile("pkg/store.go", goFactory, "go");
    const f2 = extractFile("pkg/caller.go", goCaller, "go");
    const saveRaw = f2.rawEdges.find((e) => e.relation === "calls" && e.name === "Save");
    assert.equal(saveRaw?.factoryName, "NewStore", "Go short-var NewStore() preserves factoryName alongside heuristic recvType");
    const resolved = resolveEdges([...f1.nodes, ...f2.nodes], [...f1.rawEdges, ...f2.rawEdges], {});
    assert.ok(
        resolved.some((e) => e.source === "pkg/caller.go#Run" && e.relation === "calls" && e.target === "pkg/store.go#Storage.Save"),
        "Go cross-file NewStore() resolves s.Save() to Storage.Save",
    );
});

test("#25: ensureFreshChildren returns per-child drift and refreshNote avoids double-prefixing", async () => {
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
        assert.ok(Array.isArray(res.children) && res.children.length === 1, "ensureFreshChildren populates children array");
        assert.equal(res.children[0].child, "repoA");
        assert.ok(res.children[0].drift?.changed?.includes("src/index.js"), "child drift records modified file");

        const note = refreshNote(res);
        assert.equal(note, `[plexer] ${res.note}`, "refreshNote does not double-prepend workspace refresh note");
        assert.equal(note.includes("? files"), false);

        const autoBuildNote = refreshNote({ refreshed: true, note: "indexed repo into /tmp/x/plexer" });
        assert.equal(autoBuildNote, "[plexer] indexed repo into /tmp/x/plexer");
    }
    finally {
        closeSqliteStores(contextDirFor(childA));
        rmSync(wsRoot, { recursive: true, force: true });
    }
});

test("#26: CHA subtype reachability enforces fixture/bench isolation in monorepos and root+1-subpackage scopes", () => {
    const nodes = [
        { id: "packages/a/src/base.js", path: "packages/a/src/base.js", kind: "file", name: "base.js", span: "L1-L5", exported: true },
        { id: "packages/a/src/base.js#Base", path: "packages/a/src/base.js", kind: "class", name: "Base", span: "L1-L5", exported: true },
        { id: "packages/a/src/base.js#Base.run", path: "packages/a/src/base.js", kind: "method", name: "run", owner: "Base", span: "L2-L4", exported: true },
        { id: "packages/a/src/app.js", path: "packages/a/src/app.js", kind: "file", name: "app.js", span: "L1-L5", exported: true },
        { id: "packages/a/src/app.js#go", path: "packages/a/src/app.js", kind: "function", name: "go", span: "L1-L5", exported: true },
        { id: "packages/a/bench/fake.js", path: "packages/a/bench/fake.js", kind: "file", name: "fake.js", span: "L1-L5", exported: true },
        { id: "packages/a/bench/fake.js#Fake", path: "packages/a/bench/fake.js", kind: "class", name: "Fake", span: "L1-L5", exported: true },
        { id: "packages/a/bench/fake.js#Fake.run", path: "packages/a/bench/fake.js", kind: "method", name: "run", owner: "Fake", span: "L2-L4", exported: true },
        { id: "packages/a/__fixtures__/demo/stub.js", path: "packages/a/__fixtures__/demo/stub.js", kind: "file", name: "stub.js", span: "L1-L5", exported: true },
        { id: "packages/a/__fixtures__/demo/stub.js#Stub", path: "packages/a/__fixtures__/demo/stub.js", kind: "class", name: "Stub", span: "L1-L5", exported: true },
        { id: "packages/a/__fixtures__/demo/stub.js#Stub.run", path: "packages/a/__fixtures__/demo/stub.js", kind: "method", name: "run", owner: "Stub", span: "L2-L4", exported: true },
        { id: "packages/b/src/other.js", path: "packages/b/src/other.js", kind: "file", name: "other.js", span: "L1-L2", exported: true },
    ];
    const rawEdges = [
        { source: "packages/a/src/app.js", relation: "imports", specifier: "./base.js", file: "packages/a/src/app.js" },
        { source: "packages/a/bench/fake.js#Fake", relation: "extends", name: "Base", file: "packages/a/bench/fake.js" },
        { source: "packages/a/__fixtures__/demo/stub.js#Stub", relation: "extends", name: "Base", file: "packages/a/__fixtures__/demo/stub.js" },
        { source: "packages/a/src/app.js#go", relation: "calls", name: "run", viaMember: true, recvType: "Base", file: "packages/a/src/app.js" },
    ];
    const edges = resolveEdges(nodes, rawEdges, { scopes: [{ prefix: "packages/a" }, { prefix: "packages/b" }] });
    assert.equal(edges.some((e) => e.target === "packages/a/bench/fake.js#Fake.run"), false, "bench subtype blocked in multi-scope repo");
    assert.equal(edges.some((e) => e.target === "packages/a/__fixtures__/demo/stub.js#Stub.run"), false, "fixture subtype blocked in multi-scope repo");

    // Root ("") + 1 sub-package ("sidecars/viz") must enable hasMultiScopes isolation
    const twoScopeNodes = [
        { id: "src/app.js", path: "src/app.js", kind: "file", name: "app.js", span: "L1-L5", exported: true },
        { id: "src/app.js#main", path: "src/app.js", kind: "function", name: "main", span: "L1-L5", exported: true },
        { id: "sidecars/viz/helper.js", path: "sidecars/viz/helper.js", kind: "file", name: "helper.js", span: "L1-L5", exported: true },
        { id: "sidecars/viz/helper.js#uniqueVizFn", path: "sidecars/viz/helper.js", kind: "function", name: "uniqueVizFn", span: "L1-L5", exported: true },
    ];
    const twoScopeRaw = [
        { source: "src/app.js#main", relation: "calls", name: "uniqueVizFn", file: "src/app.js" },
    ];
    const twoScopeEdges = resolveEdges(twoScopeNodes, twoScopeRaw, { scopes: [{ prefix: "" }, { prefix: "sidecars/viz" }] });
    assert.equal(
        twoScopeEdges.some((e) => e.target === "sidecars/viz/helper.js#uniqueVizFn"),
        false,
        "root + 1 sub-package repo enforces cross-scope isolation",
    );
});

test("#27: fixture opt-in via config.json includeDirs and buildGraph(onlyDirs) preserves targeted fixture files", async () => {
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
        assert.equal(loaded.nodes.some((n) => n.path === "test/fixtures/sample/index.js"), false, "default excludes fixture");

        // Explicit onlyDirs targeting fixture preserves it
        res = await buildGraph(root, { graphOnly: true, reuse: false, onlyDirs: ["test/fixtures/sample"] });
        loaded = readGraphFromSqlite(outDir).graph;
        assert.ok(loaded.nodes.some((n) => n.path === "test/fixtures/sample/index.js"), "buildGraph(onlyDirs) includes targeted fixture");
        assert.ok(res.nodes > 0);

        // Explicit includeDirs in plexer/.cache/config.json preserves fixture
        mkdirSync(join(outDir, CACHE_DIR), { recursive: true });
        writeFileSync(join(outDir, CACHE_DIR, "config.json"), JSON.stringify({ includeDirs: ["test/fixtures/sample"] }), "utf8");
        await buildGraph(root, { graphOnly: true, reuse: false });
        loaded = readGraphFromSqlite(outDir).graph;
        assert.ok(loaded.nodes.some((n) => n.path === "test/fixtures/sample/index.js"), "config.json includeDirs opts into fixture");
    }
    finally {
        closeSqliteStores(outDir);
        rmSync(root, { recursive: true, force: true });
    }
});

test("#44, #45 & #78: RO->RW handle upgrade with create:false, pre-Wave-1 v4 RO safety, and custom gramSize shingles", async () => {
    const root = makeTempDir("sqlite-ro");
    const outDir = contextDirFor(root);
    try {
        writeFiles(root, { "src/a.js": "export function alpha(x) {\n  return x + 1;\n}\n" });
        await buildGraph(root, { graphOnly: true });
        closeSqliteStores(outDir);

        // #44: sqliteHasGraph caches a readOnly handle; recordFrictionEvent & flushWiringJsonIfDirty must upgrade it
        assert.equal(sqliteHasGraph(outDir), true);
        const recOk = recordFrictionEvent(outDir, { kind: "test_upgrade", command: "status", durationMs: 12 });
        assert.equal(recOk, true, "recordFrictionEvent upgrades cached RO handle even with create:false");
        assert.equal(listFrictionEvents(outDir).length, 1);

        closeSqliteStores(outDir);
        assert.equal(sqliteHasGraph(outDir), true);
        const flushed = flushWiringJsonIfDirty(outDir);
        assert.equal(flushed, true, "flushWiringJsonIfDirty upgrades cached RO handle with create:false");

        // #45: Drop Wave-1 additive tables to simulate pre-Wave-1 v4 DB, reopen readOnly, and query safely
        const rw = openSqliteStore(outDir, { create: false, readOnly: false });
        rw.db.exec("DROP TABLE IF EXISTS ast_shingles; DROP TABLE IF EXISTS health_findings; DROP TABLE IF EXISTS health_runs; DROP TABLE IF EXISTS friction_events;");
        closeSqliteStores(outDir);
        assert.ok(sqliteStorePath(outDir));
        const ro = openSqliteStore(outDir, { create: false, readOnly: true });
        assert.deepEqual(queryAstShingles(ro), []);
        assert.equal(getLatestHealthRun(ro), null);
        assert.deepEqual(listHealthRuns(ro), []);
        assert.deepEqual(getHealthFindings(ro, 1), []);
        assert.deepEqual(listFrictionEvents(ro), []);

        // #78: computeNormalizedShingles honors custom gramSize (2, 3, 5)
        const s3 = computeNormalizedShingles("return a;", { gramSize: 3 });
        const s3Dup = computeNormalizedShingles("return b;", { gramSize: 3 });
        assert.equal(s3.tokenCount, 3);
        assert.equal(s3.hashes.length, 1, "3-token snippet produces 1 3-gram");
        assert.equal(s3.hashes[0], s3Dup.hashes[0], "alpha-normalized 3-gram matches across rename");
        const s5a = computeNormalizedShingles("if (a > 1) return a;", { gramSize: 5 });
        const s5b = computeNormalizedShingles("if (a > 1) throw a;", { gramSize: 5 });
        assert.notDeepEqual([...s5a.hashes], [...s5b.hashes], "5-gram distinguishes 5th token");
    }
    finally {
        closeSqliteStores(outDir);
        rmSync(root, { recursive: true, force: true });
    }
});

test("#49 & #50: workspace multi-prefix opts.in stripping and renderFederatedCallersChild links/seenSpans", async () => {
    const ws = makeTempDir("workspace-multi");
    const repoA = join(ws, "repoA");
    const repoB = join(ws, "repoB");
    const repoC = join(ws, "repoC");
    try {
        const longFnBody = Array.from({ length: 18 }, (_, i) => `  const v${i} = ${i};`).join("\n");
        writeFiles(repoA, {
            "docs/guide.md": "See [target](../src/mod.js) for `targetFn`.\n",
            "src/mod.js": `export function targetFn() {\n${longFnBody}\n  return v0;\n}\n`,
            "src/caller.js": 'import { targetFn } from "./mod.js";\nexport function useA() { return targetFn(); }\n',
        });
        writeFiles(repoB, {
            "lib/mod.js": "export function targetFn() { return 99; }\n",
            "lib/caller.js": 'import { targetFn } from "./mod.js";\nexport function useB() { return targetFn(); }\n',
        });
        writeFiles(repoC, {
            "src/mod.js": "export function targetFn() { return 777; }\n",
        });

        await buildGraph(repoA, { graphOnly: true });
        await buildGraph(repoB, { graphOnly: true });
        await buildGraph(repoC, { graphOnly: true });
        writeWorkspace(ws, { children: ["repoA", "repoB", "repoC"] });

        // #49: multi-prefix opts.in strips child prefixes and skips repoC
        const grepRes = federateGrep(ws, undefined, "targetFn", { in: ["repoA/src", "repoB/lib"] }).result;
        const grepPaths = new Set(grepRes.groups.map((g) => g.path));
        assert.ok(grepPaths.has("repoA/src/mod.js"), "federateGrep matches repoA/src");
        assert.ok(grepPaths.has("repoB/lib/mod.js"), "federateGrep matches repoB/lib");
        assert.equal(grepPaths.has("repoC/src/mod.js"), false, "federateGrep excludes unmentioned repoC");

        const askRes = federateAsk(ws, undefined, "targetFn", { in: ["repoA/src", "repoB/lib"] });
        assert.ok(askRes.hits.some((h) => String(h.pointer ?? h.id ?? "").startsWith("repoA/src/")));
        assert.ok(askRes.hits.some((h) => String(h.pointer ?? h.id ?? "").startsWith("repoB/lib/")));
        assert.equal(askRes.hits.some((h) => String(h.pointer ?? h.id ?? "").startsWith("repoC/")), false);

        // #50: federateCallers forwards links: true and honors child-prefixed seenSpans
        const shownTargetSpans = [];
        const callers1 = federateCallers(ws, undefined, "targetFn", {
            in: ["repoA/src", "repoB/lib"],
            links: true,
            source: true,
            shownTargetSpans,
        });
        assert.ok(callers1.text.includes("docs/guide.md"), "federateCallers forwards links: true and prints artifact links footer");
        assert.equal(callers1.text.includes("repoC/"), false);
        const targetSpan = shownTargetSpans.find((s) => s.file === "repoA/src/mod.js");
        assert.ok(targetSpan, "shownTargetSpans records child-prefixed span");

        const seenSpans = { [targetSpan.file]: [[targetSpan.start, targetSpan.end]] };
        const callers2 = federateCallers(ws, undefined, "targetFn", {
            in: ["repoA/src"],
            source: true,
            seenSpans,
        });
        assert.ok(callers2.text.includes("// [seen: src/mod.js:"), "federateCallers deduplicates target source via child-prefixed seenSpans");
    }
    finally {
        closeSqliteStores(contextDirFor(repoA));
        closeSqliteStores(contextDirFor(repoB));
        closeSqliteStores(contextDirFor(repoC));
        rmSync(ws, { recursive: true, force: true });
    }
});

test("#62: incremental new symbol-less file and dynamic_load prefix invalidation", async () => {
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
        assert.equal(loaded.edges.some((e) => e.source === "src/app.js" && e.target === "src/plugins/init.js"), false);
        assert.ok(loaded.edges.some((e) => e.source === "src/loader.js" && e.relation === "dynamic_load" && e.target === "src/plugins/alpha.js"));

        // Add symbol-less side-effect file src/plugins/init.js
        writeFileSync(join(root, "src/plugins/init.js"), "console.log('bootstrapped');\n", "utf8");
        await buildGraph(root, { graphOnly: true });
        loaded = readGraphFromSqlite(outDir).graph;
        assert.ok(
            loaded.edges.some((e) => e.source === "src/app.js" && e.relation === "imports" && e.target === "src/plugins/init.js"),
            "new symbol-less file resolves previously broken importer edge incrementally",
        );
        assert.ok(
            loaded.edges.some((e) => e.source === "src/loader.js" && e.relation === "dynamic_load" && e.target === "src/plugins/init.js"),
            "dynamic_load prefix loader picks up newly added plugin incrementally",
        );
    }
    finally {
        closeSqliteStores(outDir);
        rmSync(root, { recursive: true, force: true });
    }
});

test("#65, #66, #67 & #80: Python relative importlib, CJS non-export require, Java visibility, and isWithinRoot symlink escape", async () => {
    await warmDepthGrammars(["python", "typescript", "java"]);

    // #65: Python relative importlib.import_module ascends package levels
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

    // #66: Non-export obj.prop = require(...) must not emit reexports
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
        jsRes.rawEdges.some((e) => e.relation === "reexports" && e.specifier === "./api" && e.exportedName === "api"),
        "exports.api = require() emits named reexports",
    );
    assert.ok(
        jsRes.rawEdges.some((e) => e.relation === "reexports" && e.specifier === "./core" && !e.exportedName),
        "module.exports = require() emits star reexports",
    );

    // #67: Java public/protected fields, enum constants, and interface methods are exported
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

    // #80: isWithinRoot rejects non-existent paths under outbound symlinks and dangling symlinks
    const outer = makeTempDir("sym-outer");
    const repo = join(outer, "repo");
    const secretDir = join(outer, "secret");
    try {
        mkdirSync(repo, { recursive: true });
        mkdirSync(secretDir, { recursive: true });
        symlinkSync(secretDir, join(repo, "escape"));
        symlinkSync(join(secretDir, "nonexistent-target"), join(repo, "dangling"));

        assert.equal(isWithinRoot(join(repo, "escape", "new-file.txt"), repo), false, "non-existent child under outbound symlink is rejected");
        assert.equal(isWithinRoot(join(repo, "dangling"), repo), false, "dangling outbound symlink is rejected");
        assert.equal(isWithinRoot(join(repo, "dangling", "nested.txt"), repo), false, "child under dangling outbound symlink is rejected");
        assert.equal(isWithinRoot(join(repo, "src", "new-file.txt"), repo), true, "normal non-existent path inside root is allowed");
    }
    finally {
        rmSync(outer, { recursive: true, force: true });
    }
});
