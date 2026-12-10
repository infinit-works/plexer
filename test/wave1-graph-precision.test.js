import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { buildGraph } from "../src/graph/build.js";
import {
    ARTIFACT_RELATION_PRECEDENCE,
    extractAndResolveArtifactLinks,
    inspectArtifactLinks,
    inspectManifestDependencies,
    inspectRepoScripts,
} from "../src/graph/artifact-links.js";
import { resolveEdges } from "../src/graph/resolve.js";
import {
    isNestedFixtureSubprojectPath,
    listRepoFiles,
    listSourceFiles,
} from "../src/graph/source-files.js";
import { closeSqliteStores, readGraphFromSqlite } from "../src/storage/sqlite-store.js";

const TEMP_DIRS = [];

function makeTempRepo(prefix = "plexer-w1-prec-") {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    TEMP_DIRS.push(dir);
    return dir;
}

function writeFiles(root, files) {
    for (const [rel, content] of Object.entries(files)) {
        const abs = join(root, rel);
        mkdirSync(dirname(abs), { recursive: true });
        writeFileSync(abs, content, "utf8");
    }
}

function loadBuiltGraph(repoRoot) {
    return readGraphFromSqlite(join(repoRoot, "plexer"))?.graph ?? null;
}

after(() => {
    closeSqliteStores();
    for (const dir of TEMP_DIRS) {
        try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
});

describe("Wave 1 Graph Precision: CHA, Global Fallbacks, Dynamic Loaders, Mount Links, Dedupe & Fixture Isolation", () => {
    it("Task 1: blocks built-in supertype CHA explosion (extends Map/Error) and concrete constructor CHA, while preserving polymorphic CHA", async () => {
        const repo = makeTempRepo("w1-cha-");
        writeFiles(repo, {
            "package.json": JSON.stringify({ name: "cha-precision", type: "module" }) + "\n",
            "src/maps.js": [
                "export class LazyScoreMap extends Map {",
                "    get(key) { return super.get(key) ?? 0; }",
                "}",
                "export class CustomError extends Error {",
                "    toString() { return 'custom'; }",
                "}",
            ].join("\n") + "\n",
            "src/users.js": [
                "export function lookupUser(id) {",
                "    const cache = new Map();",
                "    const err = new Error('boom');",
                "    return [cache.get(id), err.toString()];",
                "}",
            ].join("\n") + "\n",
            "src/service.ts": [
                "export interface Notifier {",
                "    send(msg: string): boolean;",
                "}",
                "export class BaseNotifier implements Notifier {",
                "    send(msg: string): boolean { return msg.length > 0; }",
                "}",
                "export class EmailNotifier extends BaseNotifier {",
                "    send(msg: string): boolean { return msg.startsWith('email:'); }",
                "}",
                "export function dispatchPolymorphic(n: Notifier, msg: string) {",
                "    return n.send(msg);",
                "}",
                "export function dispatchConcrete(msg: string) {",
                "    const local = new BaseNotifier();",
                "    const direct = new BaseNotifier().send(msg);",
                "    return local.send(msg) && direct;",
                "}",
            ].join("\n") + "\n",
        });

        await buildGraph(repo, { graphOnly: true });
        const graph = loadBuiltGraph(repo);
        assert.ok(graph);

        // 1. No interface_dispatch from new Map().get() -> LazyScoreMap.get or Error.toString -> CustomError.toString
        const badBuiltinCha = graph.edges.filter(
            (e) => e.confidence === "interface_dispatch"
                && (e.target.includes("LazyScoreMap.get") || e.target.includes("CustomError.toString")),
        );
        assert.equal(badBuiltinCha.length, 0, `unexpected built-in CHA edges: ${JSON.stringify(badBuiltinCha)}`);

        // 2. Polymorphic parameter dispatch (n: Notifier -> EmailNotifier.send / BaseNotifier.send) MUST still work
        const polyCha = graph.edges.filter(
            (e) => e.source === "src/service.ts#dispatchPolymorphic"
                && e.confidence === "interface_dispatch"
                && e.target.endsWith(".send"),
        );
        assert.ok(
            polyCha.some((e) => e.target === "src/service.ts#EmailNotifier.send"),
            `expected polymorphic CHA to EmailNotifier.send, got ${JSON.stringify(polyCha)}`,
        );

        // 3. Concrete constructor receiver (const local = new BaseNotifier(); local.send(); new BaseNotifier().send())
        //    must call BaseNotifier.send directly without CHA fan-out to EmailNotifier.send
        const concreteCalls = graph.edges.filter((e) => e.source === "src/service.ts#dispatchConcrete" && e.relation === "calls");
        assert.ok(
            concreteCalls.some((e) => e.target === "src/service.ts#BaseNotifier.send"),
            "concrete constructor call should resolve to BaseNotifier.send",
        );
        assert.equal(
            concreteCalls.some((e) => e.target === "src/service.ts#EmailNotifier.send" && e.confidence === "interface_dispatch"),
            false,
            `concrete new BaseNotifier() must not fan out CHA to EmailNotifier.send: ${JSON.stringify(concreteCalls)}`,
        );
    });

    it("Task 1b: gates CHA subtypes by multi-scope workspace reachability", () => {
        const nodes = [
            { id: "packages/a/src/iface.ts", path: "packages/a/src/iface.ts", kind: "file", name: "iface.ts", exported: true },
            { id: "packages/a/src/iface.ts#Runner", path: "packages/a/src/iface.ts", kind: "interface", name: "Runner", exported: true },
            { id: "packages/a/src/iface.ts#Runner.run", path: "packages/a/src/iface.ts", kind: "method", name: "run", owner: "Runner", exported: true },
            { id: "packages/a/src/implA.ts", path: "packages/a/src/implA.ts", kind: "file", name: "implA.ts", exported: true },
            { id: "packages/a/src/implA.ts#ImplA", path: "packages/a/src/implA.ts", kind: "class", name: "ImplA", exported: true },
            { id: "packages/a/src/implA.ts#ImplA.run", path: "packages/a/src/implA.ts", kind: "method", name: "run", owner: "ImplA", exported: true },
            { id: "packages/a/src/caller.ts", path: "packages/a/src/caller.ts", kind: "file", name: "caller.ts", exported: true },
            { id: "packages/a/src/caller.ts#exec", path: "packages/a/src/caller.ts", kind: "function", name: "exec", exported: true },
            { id: "packages/b/src/implB.ts", path: "packages/b/src/implB.ts", kind: "file", name: "implB.ts", exported: true },
            { id: "packages/b/src/implB.ts#ImplB", path: "packages/b/src/implB.ts", kind: "class", name: "ImplB", exported: true },
            { id: "packages/b/src/implB.ts#ImplB.run", path: "packages/b/src/implB.ts", kind: "method", name: "run", owner: "ImplB", exported: true },
        ];
        const rawEdges = [
            { source: "packages/a/src/implA.ts#ImplA", relation: "implements", name: "Runner", file: "packages/a/src/implA.ts" },
            { source: "packages/b/src/implB.ts#ImplB", relation: "implements", name: "Runner", file: "packages/b/src/implB.ts" },
            { source: "packages/a/src/caller.ts", relation: "imports", specifier: "./iface", file: "packages/a/src/caller.ts" },
            { source: "packages/a/src/caller.ts#exec", relation: "calls", name: "run", viaMember: true, recvType: "Runner", file: "packages/a/src/caller.ts" },
        ];
        const edges = resolveEdges(nodes, rawEdges, {
            scopes: [{ prefix: "packages/a" }, { prefix: "packages/b" }],
        });
        assert.ok(
            edges.some((e) => e.source === "packages/a/src/caller.ts#exec" && e.target === "packages/a/src/implA.ts#ImplA.run" && e.confidence === "interface_dispatch"),
            "same-scope subtype ImplA.run should be dispatched",
        );
        assert.equal(
            edges.some((e) => e.source === "packages/a/src/caller.ts#exec" && e.target === "packages/b/src/implB.ts#ImplB.run"),
            false,
            "unrelated-scope subtype ImplB.run must not be dispatched",
        );
    });

    it("Task 2: restricts cross-file inferred fallbacks to exported same-workspace symbols and blocks src -> bench/test/fixtures", () => {
        const nodes = [
            { id: "src/app.js", path: "src/app.js", kind: "file", name: "app.js", exported: true },
            { id: "src/app.js#runApp", path: "src/app.js", kind: "function", name: "runApp", exported: true },
            { id: "src/private.js", path: "src/private.js", kind: "file", name: "private.js", exported: true },
            { id: "src/private.js#secretHelper", path: "src/private.js", kind: "function", name: "secretHelper", exported: false },
            { id: "src/public.js", path: "src/public.js", kind: "file", name: "public.js", exported: true },
            { id: "src/public.js#sharedExportedHelper", path: "src/public.js", kind: "function", name: "sharedExportedHelper", exported: true },
            { id: "bench/corpus.js", path: "bench/corpus.js", kind: "file", name: "corpus.js", exported: true },
            { id: "bench/corpus.js#buildCorpus.write", path: "bench/corpus.js", kind: "function", name: "write", exported: false },
            { id: "bench/corpus.js#benchOnlyExport", path: "bench/corpus.js", kind: "function", name: "benchOnlyExport", exported: true },
            { id: "test/helper.test.js", path: "test/helper.test.js", kind: "file", name: "helper.test.js", exported: true },
            { id: "test/helper.test.js#testOnlyExport", path: "test/helper.test.js", kind: "function", name: "testOnlyExport", exported: true },
        ];
        const rawEdges = [
            { source: "src/app.js#runApp", relation: "calls", name: "secretHelper", viaMember: false, file: "src/app.js" },
            { source: "src/app.js#runApp", relation: "calls", name: "write", viaMember: false, file: "src/app.js" },
            { source: "src/app.js#runApp", relation: "calls", name: "benchOnlyExport", viaMember: false, file: "src/app.js" },
            { source: "src/app.js#runApp", relation: "calls", name: "testOnlyExport", viaMember: false, file: "src/app.js" },
            { source: "src/app.js#runApp", relation: "calls", name: "sharedExportedHelper", viaMember: false, file: "src/app.js" },
        ];
        const edges = resolveEdges(nodes, rawEdges, {});
        const targets = new Set(edges.filter((e) => e.source === "src/app.js#runApp").map((e) => e.target));

        assert.equal(targets.has("src/private.js#secretHelper"), false, "non-exported cross-file symbol must not resolve via inferred fallback");
        assert.equal(targets.has("bench/corpus.js#buildCorpus.write"), false, "nested inner bench helper must not resolve from src/");
        assert.equal(targets.has("bench/corpus.js#benchOnlyExport"), false, "bench/ export must not resolve from src/");
        assert.equal(targets.has("test/helper.test.js#testOnlyExport"), false, "test/ export must not resolve from src/");
        assert.equal(targets.has("src/public.js#sharedExportedHelper"), true, "exported same-workspace symbol should resolve");
    });

    it("Task 3: ignores monkeypatch assignments inside function bodies while preserving exports/prototype/this, and extracts JS & Python dynamic_load edges", async () => {
        const repo = makeTempRepo("w1-dyn-");
        writeFiles(repo, {
            "package.json": JSON.stringify({ name: "dyn-loaders", type: "module" }) + "\n",
            "src/bridge.js": [
                "export function installBridge(origExit) {",
                "    process.exit = (code = 0) => origExit(code);",
                "    console.warn = () => {};",
                "    this.onReady = () => true;",
                "}",
                "export function runCli() {",
                "    process.exit(1);",
                "}",
                "export function Widget() {}",
                "Widget.prototype.render = function () { return 'ok'; };",
            ].join("\n") + "\n",
            "src/plugins/tax_plugin.js": "export default function handleTax() { return 8; }\n",
            "src/plugins/fee_plugin.js": "export default function handleFee() { return 2; }\n",
            "src/worker.js": "export function runWorker() { return 1; }\n",
            "src/loader.js": [
                "export async function loadAll(name) {",
                '    const direct = await import("./worker.js");',
                '    const resolved = require.resolve("./worker.js");',
                "    const byTpl = await import(`./plugins/${name}.js`);",
                "    const byUrl = await import(new URL(`./plugins/${name}`, import.meta.url).href);",
                "    return [direct, resolved, byTpl, byUrl];",
                "}",
            ].join("\n") + "\n",
            "pkg/__init__.py": "",
            "pkg/static_mod.py": "def run_static():\n    return 1\n",
            "pkg/dunder_mod.py": "def run_dunder():\n    return 2\n",
            "pkg/plugins/__init__.py": "",
            "pkg/plugins/alpha.py": "def execute():\n    return 'a'\n",
            "pkg/plugins/beta.py": "def execute():\n    return 'b'\n",
            "pkg/loader.py": [
                "import importlib",
                "def load_all(name):",
                '    m1 = importlib.import_module("pkg.static_mod")',
                '    m2 = __import__("pkg.dunder_mod")',
                '    m3 = importlib.import_module(f"pkg.plugins.{name}")',
                '    m4 = importlib.import_module("pkg.plugins." + name)',
                "    return (m1, m2, m3, m4)",
            ].join("\n") + "\n",
        });

        await buildGraph(repo, { graphOnly: true });
        const graph = loadBuiltGraph(repo);
        assert.ok(graph);

        // Monkeypatch assignments inside function bodies are ignored
        assert.equal(
            graph.nodes.some((n) => n.path === "src/bridge.js" && (n.name === "exit" || n.name === "warn")),
            false,
            "process.exit / console.warn monkeypatches inside function bodies must not be extracted as symbols",
        );
        // Allowed targets (prototype, this) are preserved
        assert.ok(
            graph.nodes.some((n) => n.path === "src/bridge.js" && n.name === "render" && n.owner === "Widget"),
            "Widget.prototype.render must still be extracted",
        );
        assert.ok(
            graph.nodes.some((n) => n.path === "src/bridge.js" && n.name === "onReady"),
            "this.onReady must still be extracted",
        );

        // JS dynamic_load edges (literal + template prefix + new URL template prefix)
        const jsDynTargets = new Set(
            graph.edges
                .filter((e) => e.source === "src/loader.js" && e.relation === "dynamic_load")
                .map((e) => e.target),
        );
        assert.ok(jsDynTargets.has("src/worker.js"), `expected dynamic_load to src/worker.js, got ${[...jsDynTargets]}`);
        assert.ok(jsDynTargets.has("src/plugins/tax_plugin.js"), `expected template-prefix dynamic_load to src/plugins/tax_plugin.js, got ${[...jsDynTargets]}`);
        assert.ok(jsDynTargets.has("src/plugins/fee_plugin.js"), `expected template-prefix dynamic_load to src/plugins/fee_plugin.js, got ${[...jsDynTargets]}`);

        // Python dynamic_load edges (importlib.import_module + __import__ + f-string/concat prefix)
        const pyDynTargets = new Set(
            graph.edges
                .filter((e) => e.source === "pkg/loader.py" && e.relation === "dynamic_load")
                .map((e) => e.target),
        );
        assert.ok(pyDynTargets.has("pkg/static_mod.py"), `expected py dynamic_load to pkg/static_mod.py, got ${[...pyDynTargets]}`);
        assert.ok(pyDynTargets.has("pkg/dunder_mod.py"), `expected py dynamic_load to pkg/dunder_mod.py, got ${[...pyDynTargets]}`);
        assert.ok(pyDynTargets.has("pkg/plugins/alpha.py"), `expected py prefix dynamic_load to pkg/plugins/alpha.py, got ${[...pyDynTargets]}`);
        assert.ok(pyDynTargets.has("pkg/plugins/beta.py"), `expected py prefix dynamic_load to pkg/plugins/beta.py, got ${[...pyDynTargets]}`);
    });

    it("Task 4: extracts HTML data-*/#id mount_link edges, deduplicates artifact edges by precedence, and exposes unified integrity helpers", async () => {
        const repo = makeTempRepo("w1-art-");
        writeFiles(repo, {
            "package.json": JSON.stringify({
                name: "web-mount-demo",
                version: "1.0.0",
                main: "src/index.js",
                scripts: {
                    build: "node scripts/used.js",
                },
                dependencies: {
                    commander: "^12.0.0",
                },
                devDependencies: {
                    eslint: "^9.0.0",
                },
            }, null, 2) + "\n",
            "plugin.json": JSON.stringify({
                name: "web-mount-demo",
                logo: "assets/logo.svg",
            }, null, 2) + "\n",
            "assets/logo.svg": "<svg></svg>\n",
            "README.md": "# Demo\nSee [Missing](docs/missing.md) and ![Logo](assets/logo.svg).\n",
            "scripts/used.js": "console.log('used');\n",
            "scripts/orphan.js": "console.log('orphan');\n",
            "src/index.js": "export const ready = true;\n",
            "web/index.html": [
                "<!doctype html>",
                "<html>",
                "  <head>",
                '    <script type="module" src="../src/widget.js"></script>',
                "  </head>",
                "  <body>",
                '    <div id="widget-root" data-locale="en-US" data-widget-theme="dark" data-testid="ignore-me"></div>',
                "  </body>",
                "</html>",
            ].join("\n") + "\n",
            "src/widget.js": [
                "export function mountWidget(rootEl) {",
                "    const locale = rootEl.dataset.locale;",
                "    return { locale };",
                "}",
            ].join("\n") + "\n",
            "src/theme.js": [
                "export function initTheme() {",
                '    const node = document.querySelector("[data-widget-theme]");',
                '    const root = document.getElementById("widget-root");',
                "    return [node, root];",
                "}",
            ].join("\n") + "\n",
            "src/test-only-attr.js": [
                "export function grabTestId() {",
                '    return document.querySelector("[data-testid]");',
                "}",
            ].join("\n") + "\n",
            "pyproject.toml": [
                "[project]",
                'name = "demo-py"',
                'dependencies = ["requests>=2.31", "pydantic==2.5"]',
            ].join("\n") + "\n",
            "Cargo.toml": [
                "[package]",
                'name = "demo-rs"',
                "[dependencies]",
                'serde = "1.0"',
            ].join("\n") + "\n",
            "go.mod": [
                "module example.com/demo",
                "go 1.22",
                "require (",
                "    github.com/pkg/errors v0.9.1",
                "    golang.org/x/sys v0.1.0 // indirect",
                ")",
            ].join("\n") + "\n",
        });

        await buildGraph(repo, { graphOnly: true });
        const graph = loadBuiltGraph(repo);
        assert.ok(graph);

        // 1. mount_link extraction for dataset.*, querySelector('[data-...]'), and getElementById
        const mountEdges = graph.edges.filter((e) => e.relation === "mount_link");
        assert.ok(
            mountEdges.some((e) => e.source === "web/index.html" && e.target === "src/widget.js"),
            `expected mount_link web/index.html -> src/widget.js, got ${JSON.stringify(mountEdges)}`,
        );
        assert.ok(
            mountEdges.some((e) => e.source === "web/index.html" && e.target === "src/theme.js"),
            `expected mount_link web/index.html -> src/theme.js, got ${JSON.stringify(mountEdges)}`,
        );
        assert.equal(
            mountEdges.some((e) => e.target === "src/test-only-attr.js"),
            false,
            "data-testid must not emit mount_link",
        );
        // Classic <script src> asset_link is preserved alongside mount_link
        assert.ok(
            graph.edges.some((e) => e.source === "web/index.html" && e.target === "src/widget.js" && e.relation === "asset_link"),
            "existing HTML script asset_link should be preserved",
        );

        // 2. Artifact edge deduplication precedence: manifest_link > workflow_link > doc_link > asset_link
        assert.ok(
            ARTIFACT_RELATION_PRECEDENCE.manifest_link > ARTIFACT_RELATION_PRECEDENCE.workflow_link
            && ARTIFACT_RELATION_PRECEDENCE.workflow_link > ARTIFACT_RELATION_PRECEDENCE.doc_link
            && ARTIFACT_RELATION_PRECEDENCE.doc_link > ARTIFACT_RELATION_PRECEDENCE.asset_link,
        );
        const pluginLogoEdges = graph.edges.filter((e) => e.source === "plugin.json" && e.target === "assets/logo.svg");
        assert.equal(pluginLogoEdges.length, 1, `expected deduplicated single edge for plugin.json -> assets/logo.svg, got ${JSON.stringify(pluginLogoEdges)}`);
        assert.equal(pluginLogoEdges[0].relation, "manifest_link");

        // 3. Unified Wave 4 inspection helpers
        const linkReport = inspectArtifactLinks(repo, graph);
        assert.ok(linkReport.brokenByRelation.doc_link.some((e) => e.source === "README.md" && e.target === "docs/missing.md"));
        assert.ok(linkReport.byRelation.mount_link.length >= 2);
        assert.equal(linkReport.summary.broken, linkReport.broken.length);

        const depReport = inspectManifestDependencies(repo);
        assert.ok(depReport.allDeclared.has("commander"));
        assert.ok(depReport.allDeclared.has("eslint"));
        assert.ok(depReport.allDeclared.has("requests"));
        assert.ok(depReport.allDeclared.has("pydantic"));
        assert.ok(depReport.allDeclared.has("serde"));
        assert.ok(depReport.allDeclared.has("github.com/pkg/errors"));
        assert.equal(depReport.allDeclared.has("golang.org/x/sys"), false, "indirect go.mod deps should be excluded");

        const scriptReport = inspectRepoScripts(repo, graph);
        assert.ok(scriptReport.scriptFiles.some((s) => s.path === "scripts/used.js" && s.referenced));
        assert.ok(scriptReport.orphanScripts.includes("scripts/orphan.js"));
        assert.equal(scriptReport.orphanScripts.includes("scripts/used.js"), false);
        assert.ok(scriptReport.packageScripts.some((s) => s.name === "build" && s.command.includes("scripts/used.js")));
    });

    it("Task 5: excludes nested fixture sub-projects by default and allows explicit opt-in", async () => {
        const repo = makeTempRepo("w1-fixtures-");
        writeFiles(repo, {
            "package.json": JSON.stringify({ name: "fixture-iso", type: "module" }) + "\n",
            "src/core.js": "export function main() { return 42; }\n",
            "bench/fixtures/rust-case/src/lib.rs": "pub fn fake_rs() -> i32 { 1 }\n",
            "test/fixtures/py-case/app.py": "def fake_py():\n    return 2\n",
            "nested-marked/.plexer-fixture": "",
            "nested-marked/demo.go": "package demo\nfunc FakeGo() int { return 3 }\n",
        });

        assert.equal(isNestedFixtureSubprojectPath("bench/fixtures/rust-case/src/lib.rs", repo), true);
        assert.equal(isNestedFixtureSubprojectPath("test/fixtures/py-case/app.py", repo), true);
        assert.equal(isNestedFixtureSubprojectPath("nested-marked/demo.go", repo), true);
        assert.equal(isNestedFixtureSubprojectPath("src/core.js", repo), false);

        // Default discovery excludes nested fixture sub-projects
        const built = await buildGraph(repo, { graphOnly: true });
        assert.deepEqual(built.languages, ["javascript"], `fixture languages must not pollute root repo: ${JSON.stringify(built.languages)}`);
        const graph = loadBuiltGraph(repo);
        assert.ok(graph.nodes.some((n) => n.path === "src/core.js"));
        assert.equal(graph.nodes.some((n) => n.path?.includes("fixtures/")), false);
        assert.equal(graph.nodes.some((n) => n.path?.startsWith("nested-marked/")), false);

        // Explicit opt-in includes fixture files
        const optedIn = listRepoFiles(repo, { includeFixtures: true });
        assert.ok(optedIn.fileSet.has("bench/fixtures/rust-case/src/lib.rs"));
        assert.ok(optedIn.fileSet.has("test/fixtures/py-case/app.py"));
        assert.ok(optedIn.fileSet.has("nested-marked/demo.go"));

        const scopedSources = listSourceFiles(repo, join(repo, "plexer"), null, new Set(["bench/fixtures/rust-case"]));
        assert.ok(scopedSources.some((p) => p.endsWith("bench/fixtures/rust-case/src/lib.rs")));

        // Direct artifact extraction also respects fixture exclusion by default
        const art = extractAndResolveArtifactLinks(repo, graph.nodes, {});
        assert.equal(art.nodes.some((n) => n.path?.includes("fixtures/")), false);
    });
});
