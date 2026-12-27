import test, { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { buildGraph } from "../../src/graph/build.js";
import { loadGraphCached } from "../../src/context/graph-store.js";
import { closeSqliteStores, readGraphFromSqlite } from "../../src/storage/sqlite-store.js";
import { FILE_NODE_KINDS, isMinifiedBundle, NON_CODE_FILE_NODE_KINDS } from "../../src/util/fs.js";
import { isNestedFixtureSubprojectPath, contextDirFor } from "../../src/util/paths.js";
import { listRepoFiles, listSourceFiles } from "../../src/graph/source-files.js";
import { detectActiveAdapters } from "../../src/graph/adapters.js";
import { pointersFor } from "../helpers/rank.js";
import { warmAllGrammars } from "../helpers/grammars.js";
import { classifyZone } from "../../src/health/store.js";
import { runGraphMetrics } from "../../src/health/graph-metrics.js";
import { inspectSyntaxErrorsSync } from "../../src/graph/ast-guard.js";
import { extractGeneric } from "../../src/graph/generic.js";
import { grammarOf, parseWasm, warmGrammars } from "../../src/graph/grammars.js";
import { extractFile } from "../../src/graph/extract.js";
import { extractContainer } from "../../src/graph/container.js";
import { outsideNames } from "../../src/graph/types/names.js";
import { languageLabelOf, languageOf } from "../../src/util/languages.js";
import {
    DEFAULT_PARSE_TIMEOUT_MS,
    formatParseTimeoutWarning,
    parseTreeWithTimeout,
    resolveParseTimeoutMs,
} from "../../src/graph/parse-timeout.js";
import { normalizeLuauForParse } from "../../src/graph/luau/normalize.js";
import { syntaxTree } from "../../src/graph/extract-any.js";
import { extractSourceFiles } from "../../src/graph/extract-files.js";
import {
    ARTIFACT_RELATION_PRECEDENCE,
    extractAndResolveArtifactLinks,
    inspectArtifactLinks,
    inspectManifestDependencies,
    inspectRepoScripts,
} from "../../src/graph/artifact-links.js";
import { ensureFreshGraph } from "../../src/graph/refresh.js";
import { resolveEdges } from "../helpers/links.js";

describe("extraction: generic multi-language graph", () => {
    test("syntax checks release each WASM tree once, including trees with errors", async (t) => {
        await warmGrammars(["sample.ts"]);
        const root = parseWasm(grammarOf("typescript"), "const x = 1;");
        assert.ok(root);
        const tree = root.tree;
        try {
            assert.equal(root._tree, tree);
        } finally {
            tree.delete();
        }

        const release = t.mock.method(Object.getPrototypeOf(tree), "delete");
        assert.ok(inspectSyntaxErrorsSync("sample.ts", "const x = ;").errorCount > 0);
        assert.equal(inspectSyntaxErrorsSync("sample.ts", "const x = 1;").errorCount, 0);
        assert.equal(release.mock.callCount(), 2);
        assert.notEqual(release.mock.calls[0].this, release.mock.calls[1].this);
    });

    function makeTempRepo(label) {
        return mkdtempSync(join(tmpdir(), `plexer-generic-${label}-`));
    }

    function writeFiles(root, files) {
        for (const [rel, body] of Object.entries(files)) {
            const abs = join(root, rel);
            mkdirSync(dirname(abs), { recursive: true });
            if (Buffer.isBuffer(body)) writeFileSync(abs, body);
            else writeFileSync(abs, body, "utf8");
        }
    }

    function findEdge(graph, source, relation, target) {
        return graph.edges.find((e) => e.source === source && e.relation === relation && e.target === target);
    }

    test("1. Unified ignore policy: skips VCS/build/caches/minified/secrets while allowing config/CI dotfiles and respecting .gitignore", async () => {
        const root = makeTempRepo("ignore-policy");
        try {
            writeFiles(root, {
                ".gitignore": "ignored_out.txt\nsecret_dir/\n",
                ".git/config": "[core]\n",
                "node_modules/pkg/index.js": "export const x = 1;\n",
                "dist/bundle.js": "export const y = 2;\n",
                "target/debug/out.rs": "fn x() {}\n",
                ".venv/lib/mod.py": "x = 1\n",
                "__pycache__/mod.cpython-312.pyc": Buffer.from([0, 1, 2, 3]),
                ".next/cache/chunk.js": "export const c = 1;\n",
                ".cache/tmp.json": "{}\n",
                "public/app.min.js": "var a=1;\n",
                ".env": "SECRET=1\n",
                ".env.local": "SECRET=2\n",
                ".env.production.local": "SECRET=3\n",
                "certs/server.pem": "-----BEGIN CERT-----\n",
                "certs/private.key": "-----BEGIN KEY-----\n",
                "keys/id_rsa": "PRIVATE\n",
                "ignored_out.txt": "ignored\n",
                "secret_dir/notes.md": "# secret\n",
                // Allowed dotfiles & repo files
                ".github/workflows/ci.yml": "name: ci\non: [push]\njobs: {}\n",
                ".gitlab/ci.yml": "stages: [test]\n",
                ".circleci/config.yml": "version: 2.1\n",
                ".husky/pre-commit": "#!/bin/sh\necho ok\n",
                ".vscode/settings.json": '{"editor.tabSize": 4}\n',
                ".luaurc": '{"languageMode": "strict"}\n',
                ".eslintrc.json": '{"root": true}\n',
                ".prettierrc.json": '{"semi": true}\n',
                ".pre-commit-config.yaml": "repos: []\n",
                ".editorconfig": "root = true\n",
                ".env.example": "SECRET=placeholder\n",
                "src/index.js": "export function main() { return 1; }\n",
                "README.md": "# Demo\n",
                "docs/nested/guide.mdx": "# Nested MDX\nBody text.\n",
            });

            assert.equal(isMinifiedBundle("public/app.min.js"), true);

            const catalog = listRepoFiles(root);
            const paths = catalog.fileSet;

            // Excluded paths
            for (const banned of [
                ".git/config",
                "node_modules/pkg/index.js",
                "dist/bundle.js",
                "target/debug/out.rs",
                ".venv/lib/mod.py",
                "__pycache__/mod.cpython-312.pyc",
                ".next/cache/chunk.js",
                ".cache/tmp.json",
                "public/app.min.js",
                ".env",
                ".env.local",
                ".env.production.local",
                "certs/server.pem",
                "certs/private.key",
                "keys/id_rsa",
                "ignored_out.txt",
                "secret_dir/notes.md",
            ]) {
                assert.equal(paths.has(banned), false, `expected ${banned} to be excluded`);
            }

            // Allowed dotfiles & repo files
            for (const allowed of [
                ".gitignore",
                ".github/workflows/ci.yml",
                ".gitlab/ci.yml",
                ".circleci/config.yml",
                ".husky/pre-commit",
                ".vscode/settings.json",
                ".luaurc",
                ".eslintrc.json",
                ".prettierrc.json",
                ".pre-commit-config.yaml",
                ".editorconfig",
                ".env.example",
                "src/index.js",
                "README.md",
                "docs/nested/guide.mdx",
            ]) {
                assert.equal(paths.has(allowed), true, `expected ${allowed} to be included`);
            }

            // Questions search .md and .mdx files in all folders that are not ignored
            await buildGraph(root);
            const docPaths = pointersFor(root, "demo, nested mdx body text and secret notes").map(
                (pointer) => pointer.split(":")[0],
            );
            assert.equal(docPaths.includes("README.md"), true);
            assert.equal(docPaths.includes("docs/nested/guide.mdx"), true);
            assert.equal(docPaths.includes("secret_dir/notes.md"), false);
        } finally {
            closeSqliteStores();
            rmSync(root, { recursive: true, force: true });
        }
    });

    test("2. Non-pruned unified file catalog materializes all FILE_NODE_KINDS and cleans stale nodes on incremental SQLite rebuild", async () => {
        const root = makeTempRepo("non-pruned-catalog");
        try {
            writeFiles(root, {
                "src/app.js": "export function run() { return 42; }\n",
                "README.md": "# Standalone Readme\nNo links here.\n",
                "CHANGELOG.md": "# Changelog\n- 1.0.0\n",
                "package.json": '{"name":"catalog-demo","version":"1.0.0"}\n',
                ".github/workflows/ci.yml": "name: ci\non: [push]\njobs: {}\n",
                "web/page.html": "<!doctype html><html><body>Hi</body></html>\n",
                "web/styles.css": "body { color: #222; }\n",
                "assets/icon.png": Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]),
                ".editorconfig": "root = true\n",
                "data/notes.txt": "plain text note\nline 2\n",
            });

            await buildGraph(root);
            const outDir = join(root, "plexer");
            const graph1 = loadGraphCached(outDir);
            assert.ok(graph1);

            const expectedKinds = {
                "src/app.js": "file",
                "README.md": "doc",
                "CHANGELOG.md": "doc",
                "package.json": "manifest",
                ".github/workflows/ci.yml": "workflow",
                "web/page.html": "web",
                "web/styles.css": "web",
                "assets/icon.png": "asset",
                ".editorconfig": "config",
                "data/notes.txt": "other",
            };
            for (const [relPath, kind] of Object.entries(expectedKinds)) {
                assert.equal(FILE_NODE_KINDS.has(kind), true);
                const node = graph1.nodes.find((n) => n.id === relPath);
                assert.ok(node, `expected standalone file node ${relPath}`);
                assert.equal(node.kind, kind, `expected kind ${kind} for ${relPath}`);
                assert.equal(node.path, relPath);
                assert.equal(typeof node.chars, "number");
                if (kind !== "asset" && kind !== "file") {
                    assert.equal(typeof node.lineCount, "number", `expected lineCount on text node ${relPath}`);
                    assert.ok(node.lineCount >= 1);
                }
                if (NON_CODE_FILE_NODE_KINDS.has(kind)) {
                    assert.equal(node.artifact, true, `non-code node ${relPath} must set artifact: true`);
                }
            }

            // Incremental rebuild after deleting non-code files across multiple kinds
            unlinkSync(join(root, "CHANGELOG.md"));
            unlinkSync(join(root, "web/styles.css"));
            unlinkSync(join(root, ".editorconfig"));
            unlinkSync(join(root, "data/notes.txt"));
            unlinkSync(join(root, "assets/icon.png"));

            await buildGraph(root);
            const graph2 = loadGraphCached(outDir);
            assert.ok(graph2);
            for (const removed of [
                "CHANGELOG.md",
                "web/styles.css",
                ".editorconfig",
                "data/notes.txt",
                "assets/icon.png",
            ]) {
                assert.equal(
                    graph2.nodes.some((n) => n.id === removed),
                    false,
                    `stale node ${removed} must be purged`,
                );
            }
            assert.equal(
                graph2.nodes.some((n) => n.id === "README.md" && n.kind === "doc"),
                true,
            );
            assert.equal(
                graph2.nodes.some((n) => n.id === "web/page.html" && n.kind === "web"),
                true,
            );
        } finally {
            closeSqliteStores();
            rmSync(root, { recursive: true, force: true });
        }
    });

    test("3. Bounded generic repo-path-verified walker across JSON/JSONC, YAML, and TOML manifests with zero false positives", async () => {
        const root = makeTempRepo("manifest-walker");
        try {
            writeFiles(root, {
                "src/index.ts": "export const ok = 1;\n",
                "src/browser.ts": "export const web = 1;\n",
                "src/side.ts": "export const side = 1;\n",
                "src/utils/fmt.ts": "export const fmt = (s: string) => s;\n",
                "packages/core/package.json": '{"name":"@demo/core","main":"src/index.ts"}\n',
                "packages/core/src/index.ts": "export const core = 1;\n",
                "schemas/pkg.schema.json": '{"type":"object"}\n',
                "config/version.json": '{"v":"1.0.0"}\n',
                "config/jest.setup.js": "export const setup = true;\n",
                "scripts/lint.sh": "#!/usr/bin/env bash\necho lint\n",
                "docker/Dockerfile.web": "FROM node:22-alpine\n",
                "web/index.html": "<html></html>\n",
                "tsconfig.base.json": '{"compilerOptions":{"strict":true}}\n',
                "tsconfig.json":
                    JSON.stringify(
                        {
                            extends: "./tsconfig.base.json",
                            compilerOptions: {
                                paths: { "@utils/*": ["${configDir}/src/utils/*"] },
                            },
                            include: ["${configDir}/src/index.ts"],
                            files: ["src/browser.ts"],
                        },
                        null,
                        2,
                    ) + "\n",
                "package.json":
                    JSON.stringify(
                        {
                            $schema: "./schemas/pkg.schema.json",
                            name: "demo-app",
                            version: "2.3.4",
                            license: "MIT",
                            homepage: "https://example.test/docs/index.html",
                            commitHash: "0123456789abcdef0123456789abcdef01234567",
                            dependencies: {
                                "local-core": "file:./packages/core",
                                "semver-pkg": "^1.2.3",
                            },
                            workspaces: ["packages/*"],
                            imports: { "#utils/*": "./src/utils/*" },
                            browser: "./src/browser.ts",
                            sideEffects: ["./src/side.ts"],
                            release: { versions: ["config/version.json"] },
                            "lint-staged": { "*.ts": ["scripts/lint.sh"] },
                            jest: { setupFilesAfterEnv: ["<rootDir>/config/jest.setup.js", "./config/jest.setup.js"] },
                        },
                        null,
                        2,
                    ) + "\n",
                "renovate.json":
                    JSON.stringify(
                        {
                            $schema: "https://docs.renovatebot.com/renovate-schema.json",
                            extends: ["local>config/version.json"],
                            customManagers: [{ fileMatch: ["config/version.json"] }],
                        },
                        null,
                        2,
                    ) + "\n",
                "vercel.json":
                    JSON.stringify(
                        {
                            outputDirectory: "./web",
                            builds: [{ src: "web/index.html", use: "@vercel/static" }],
                        },
                        null,
                        2,
                    ) + "\n",
                "netlify.toml":
                    [
                        "[build]",
                        '  publish = "./web"',
                        '  environment = "web"',
                        "[plugins]",
                        '  local = { path = "scripts/lint.sh" }',
                        "  extra = [",
                        '    "config/version.json",',
                        '    "schemas/pkg.schema.json"',
                        "  ]",
                    ].join("\n") + "\n",
                "fly.toml": ['app = "demo-fly"', "[build]", '  dockerfile = "docker/Dockerfile.web"'].join("\n") + "\n",
                "pipeline.yml":
                    [
                        "inputs: [config/version.json, schemas/pkg.schema.json]",
                        "steps:",
                        "  - script: scripts/lint.sh",
                        "  - url: https://example.test/config/version.json",
                        "  - tag: latest",
                    ].join("\n") + "\n",
            });

            await buildGraph(root);
            const graph = loadGraphCached(join(root, "plexer"));
            assert.ok(graph);

            // package.json generic walker + prefixes + globs
            for (const tgt of [
                "schemas/pkg.schema.json",
                "config/version.json",
                "config/jest.setup.js",
                "scripts/lint.sh",
                "src/browser.ts",
                "src/side.ts",
                "packages/core",
            ]) {
                assert.equal(
                    findEdge(graph, "package.json", "manifest_link", tgt)?.broken,
                    false,
                    `package.json should resolve manifest_link -> ${tgt}`,
                );
            }
            assert.deepEqual(
                graph.edges.filter((e) => e.source === "package.json" && e.broken),
                [],
                "package.json must have 0 broken links on semver/URL/hash/license",
            );

            // tsconfig ${configDir}, extends, include, files
            assert.equal(findEdge(graph, "tsconfig.json", "manifest_link", "tsconfig.base.json")?.broken, false);
            assert.equal(findEdge(graph, "tsconfig.json", "manifest_link", "src/index.ts")?.broken, false);
            assert.equal(findEdge(graph, "tsconfig.json", "manifest_link", "src/browser.ts")?.broken, false);

            // renovate.json, vercel.json, netlify.toml (inline table + multiline array), fly.toml, YAML inline array
            assert.equal(findEdge(graph, "renovate.json", "manifest_link", "config/version.json")?.broken, false);
            assert.equal(findEdge(graph, "vercel.json", "manifest_link", "web")?.broken, false);
            assert.equal(findEdge(graph, "vercel.json", "manifest_link", "web/index.html")?.broken, false);
            assert.equal(findEdge(graph, "netlify.toml", "manifest_link", "web")?.broken, false);
            assert.equal(findEdge(graph, "netlify.toml", "manifest_link", "scripts/lint.sh")?.broken, false);
            assert.equal(findEdge(graph, "netlify.toml", "manifest_link", "config/version.json")?.broken, false);
            assert.equal(findEdge(graph, "netlify.toml", "manifest_link", "schemas/pkg.schema.json")?.broken, false);
            assert.equal(findEdge(graph, "fly.toml", "manifest_link", "docker/Dockerfile.web")?.broken, false);
            assert.equal(findEdge(graph, "pipeline.yml", "manifest_link", "config/version.json")?.broken, false);
            assert.equal(findEdge(graph, "pipeline.yml", "manifest_link", "schemas/pkg.schema.json")?.broken, false);
            assert.equal(findEdge(graph, "pipeline.yml", "manifest_link", "scripts/lint.sh")?.broken, false);
        } finally {
            closeSqliteStores();
            rmSync(root, { recursive: true, force: true });
        }
    });

    test("4. JS/TS new edge classes, dot/parent imports, query stripping, dist->src fallback, and non-code import routing", async () => {
        const root = makeTempRepo("js-ts-edges");
        try {
            writeFiles(root, {
                "packages/lib/package.json": JSON.stringify({
                    name: "@acme/lib",
                    main: "./dist/index.js",
                }),
                "packages/lib/src/index.ts": "export function libFn() { return 1; }\n",
                "src/index.ts": "export function rootEntry() { return 1; }\n",
                "src/sub/index.ts": "export function subEntry() { return 2; }\n",
                "src/sub/worker.ts": "export function startWorker() { return 3; }\n",
                "src/sub/shared-worker.ts": "export function startShared() { return 4; }\n",
                "src/sub/types.d.ts": "export type GlobalId = string;\n",
                "src/sub/plugins/a.ts": "export const pluginA = 1;\n",
                "src/sub/data.json": '{"ok":true}\n',
                "src/sub/theme.css": ".x { color: red; }\n",
                "src/sub/logo.svg": "<svg/>\n",
                "src/sub/consumer.ts":
                    [
                        '/// <reference path="./types.d.ts" />',
                        'import { rootEntry } from "..";',
                        'import { subEntry } from ".";',
                        'import { libFn } from "@acme/lib";',
                        'import rawCss from "./theme.css?raw";',
                        'import logoUrl from "./logo.svg?url";',
                        'import cfg from "./data.json";',
                        "export function boot() {",
                        '    const r1 = require.resolve("./worker.ts");',
                        '    const r2 = import.meta.resolve("./shared-worker.ts");',
                        '    const u = new URL("../index.ts", import.meta.url);',
                        '    const w = new Worker(new URL("./worker.ts", import.meta.url));',
                        '    const sw = new SharedWorker("./shared-worker.ts");',
                        '    const mods = import.meta.glob("./plugins/*.ts");',
                        '    const ctx = require.context("./plugins", false, /\\.ts$/);',
                        "    return [rootEntry(), subEntry(), libFn(), rawCss, logoUrl, cfg, r1, r2, u, w, sw, mods, ctx];",
                        "}",
                    ].join("\n") + "\n",
            });

            await buildGraph(root);
            const graph = loadGraphCached(join(root, "plexer"));
            assert.ok(graph);

            assert.ok(
                findEdge(graph, "src/sub/consumer.ts", "imports", "src/sub/types.d.ts"),
                "triple-slash reference path",
            );
            assert.ok(
                findEdge(graph, "src/sub/consumer.ts", "imports", "src/index.ts"),
                'import ".." and new URL("../index.ts")',
            );
            assert.ok(findEdge(graph, "src/sub/consumer.ts", "imports", "src/sub/index.ts"), 'import "."');
            assert.ok(
                findEdge(graph, "src/sub/consumer.ts", "imports", "packages/lib/src/index.ts"),
                "pkg.main dist/ -> src/ fallback",
            );
            assert.ok(
                findEdge(graph, "src/sub/consumer.ts", "imports", "src/sub/worker.ts"),
                "require.resolve / new Worker",
            );
            assert.ok(
                findEdge(graph, "src/sub/consumer.ts", "imports", "src/sub/shared-worker.ts"),
                "import.meta.resolve / new SharedWorker",
            );
            assert.equal(
                findEdge(graph, "src/sub/consumer.ts", "asset_link", "src/sub/plugins")?.broken,
                false,
                "import.meta.glob / require.context dir",
            );
            assert.equal(
                findEdge(graph, "src/sub/consumer.ts", "asset_link", "src/sub/theme.css")?.broken,
                false,
                "CSS ?raw import -> asset_link",
            );
            assert.equal(
                findEdge(graph, "src/sub/consumer.ts", "asset_link", "src/sub/logo.svg")?.broken,
                false,
                "SVG ?url import -> asset_link",
            );
            assert.equal(
                findEdge(graph, "src/sub/consumer.ts", "manifest_link", "src/sub/data.json")?.broken,
                false,
                "JSON import -> manifest_link",
            );
        } finally {
            closeSqliteStores();
            rmSync(root, { recursive: true, force: true });
        }
    });

    test("5. Web, template (Vue/Svelte/Astro), CSS/SCSS, HTML, RST, AsciiDoc, and multi-line MDX links", async () => {
        const root = makeTempRepo("web-doc-templates");
        try {
            writeFiles(root, {
                "assets/hero.png": Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00]),
                "assets/clip.mp4": Buffer.from([0x00, 0x00, 0x00, 0x18]),
                "styles/_vars.scss": "$color: #333;\n",
                "styles/_mixins.scss": "@mixin flex { display: flex; }\n",
                "styles/main.scss":
                    [
                        '@use "./vars";',
                        '@forward "./mixins";',
                        '.banner { background: url("../assets/hero.png"); }',
                    ].join("\n") + "\n",
                "web/other.html": "<html><body>Other</body></html>\n",
                "web/app.js": "export const v = 1;\n",
                "web/index.html":
                    [
                        "<html>",
                        '<head><link rel="stylesheet" href="../styles/main.scss"></head>',
                        "<body>",
                        '  <img src="../assets/hero.png">',
                        '  <video><source src="../assets/clip.mp4"></video>',
                        '  <a href="./other.html">Other</a>',
                        '  <script src="./app.js"></script>',
                        "</body></html>",
                    ].join("\n") + "\n",
                "src/Card.vue":
                    [
                        "<template>",
                        '  <div><img src="../assets/hero.png" /><video src="../assets/clip.mp4"></video><a href="../web/other.html">More</a></div>',
                        "</template>",
                        "<script>export default {};</script>",
                        "<style>",
                        '  .card { background-image: url("../assets/hero.png"); }',
                        "</style>",
                    ].join("\n") + "\n",
                "src/Widget.tsx": "export function Widget() { return null; }\n",
                "docs/intro.mdx":
                    [
                        "import {",
                        "  Widget",
                        '} from "../src/Widget.tsx";',
                        "",
                        "export {",
                        "  Widget as ExportedWidget",
                        '} from "../src/Widget.tsx";',
                        "",
                        "# Intro",
                    ].join("\n") + "\n",
                "docs/inc.rst": "Included RST.\n",
                "docs/manual.rst":
                    [
                        "Manual",
                        "======",
                        ".. include:: inc.rst",
                        ".. literalinclude:: ../web/app.js",
                        "See :doc:`inc`.",
                    ].join("\n") + "\n",
                "docs/guide.adoc": ["= Guide", "include::inc.rst[]", "See xref:manual.rst[Manual]."].join("\n") + "\n",
            });

            await buildGraph(root);
            const graph = loadGraphCached(join(root, "plexer"));
            assert.ok(graph);

            // SCSS @use, @forward, url(...)
            assert.equal(findEdge(graph, "styles/main.scss", "asset_link", "styles/_vars.scss")?.broken, false);
            assert.equal(findEdge(graph, "styles/main.scss", "asset_link", "styles/_mixins.scss")?.broken, false);
            assert.equal(findEdge(graph, "styles/main.scss", "asset_link", "assets/hero.png")?.broken, false);

            // HTML links
            assert.equal(findEdge(graph, "web/index.html", "asset_link", "styles/main.scss")?.broken, false);
            assert.equal(findEdge(graph, "web/index.html", "asset_link", "assets/hero.png")?.broken, false);
            assert.equal(findEdge(graph, "web/index.html", "asset_link", "assets/clip.mp4")?.broken, false);
            assert.equal(findEdge(graph, "web/index.html", "doc_link", "web/other.html")?.broken, false);
            assert.equal(findEdge(graph, "web/index.html", "asset_link", "web/app.js")?.broken, false);

            // Vue template + style url(...)
            assert.equal(findEdge(graph, "src/Card.vue", "asset_link", "assets/hero.png")?.broken, false);
            assert.equal(findEdge(graph, "src/Card.vue", "asset_link", "assets/clip.mp4")?.broken, false);
            assert.equal(findEdge(graph, "src/Card.vue", "asset_link", "web/other.html")?.broken, false);

            // Multi-line MDX, RST, AsciiDoc
            assert.equal(findEdge(graph, "docs/intro.mdx", "doc_link", "src/Widget.tsx")?.broken, false);
            assert.equal(findEdge(graph, "docs/manual.rst", "doc_link", "docs/inc.rst")?.broken, false);
            assert.equal(findEdge(graph, "docs/manual.rst", "doc_link", "web/app.js")?.broken, false);
            assert.equal(findEdge(graph, "docs/guide.adoc", "doc_link", "docs/inc.rst")?.broken, false);
            assert.equal(findEdge(graph, "docs/guide.adoc", "doc_link", "docs/manual.rst")?.broken, false);
        } finally {
            closeSqliteStores();
            rmSync(root, { recursive: true, force: true });
        }
    });

    test("6. Go (0-import same-package, go.work, go:embed dir), Rust (Cargo bins/lib/examples/tests, nested mod, include!), Python (importlib, star re-export, PEP 420, uv/Poetry)", async () => {
        const root = makeTempRepo("polyglot-go-rs-py");
        try {
            writeFiles(root, {
                // Go: 0-import same-package siblings + go.work + //go:embed directory
                "go.work": "go 1.22\n\nuse (\n\t./svc\n\t./shared\n)\n",
                "shared/go.mod": "module example.com/shared\ngo 1.22\n",
                "shared/util.go": "package shared\n\nfunc SharedHelper() int { return 7 }\n",
                "svc/go.mod": "module example.com/svc\ngo 1.22\n",
                "svc/templates/a.txt": "tpl\n",
                "svc/helper.go": "package svc\n\nfunc localHelper() int { return 1 }\n",
                "svc/main.go":
                    ["package svc", "", "func runZeroImport() int {", "    return localHelper()", "}"].join("\n") +
                    "\n",
                "svc/embed.go":
                    [
                        "package svc",
                        'import _ "embed"',
                        'import "example.com/shared"',
                        "//go:embed templates/*",
                        "var tplFS string",
                        "func useShared() int { return shared.SharedHelper() }",
                    ].join("\n") + "\n",

                // Rust: custom [lib] path, [[bin]], examples, tests, nested inline mod, include!(r#"..."#)
                "rustpkg/Cargo.toml":
                    [
                        "[package]",
                        'name = "rustpkg"',
                        'version = "0.1.0"',
                        "[lib]",
                        'path = "src/custom_lib.rs"',
                        "[[bin]]",
                        'name = "cli"',
                        'path = "src/cli_main.rs"',
                    ].join("\n") + "\n",
                "rustpkg/src/generated.rs": "pub fn gen_val() -> i32 { 9 }\n",
                "rustpkg/src/inner/leaf.rs": "pub fn leaf_fn() -> i32 { 3 }\n",
                "rustpkg/src/custom_lib.rs":
                    [
                        "pub mod inner {",
                        "    pub mod leaf;",
                        "}",
                        'include!(r#"generated.rs"#);',
                        "pub fn lib_entry() -> i32 { inner::leaf::leaf_fn() + gen_val() }",
                    ].join("\n") + "\n",
                "rustpkg/src/cli_main.rs": "use rustpkg::lib_entry;\nfn main() { let _ = lib_entry(); }\n",
                "rustpkg/examples/demo.rs": "use rustpkg::lib_entry;\nfn main() { let _ = lib_entry(); }\n",

                // Python: importlib, __import__, star re-export, PEP 420 namespace, pyproject uv/poetry
                "pyproject.toml":
                    [
                        "[tool.poetry.dependencies]",
                        'mylib = { path = "pylib" }',
                        "[tool.uv.sources]",
                        'mylib = { path = "pylib" }',
                    ].join("\n") + "\n",
                "pylib/mylib/__init__.py": "from .sub import *\n",
                "pylib/mylib/sub.py": "def star_fn():\n    return 1\n",
                "pylib/mylib/dyn.py": "def dyn_fn():\n    return 2\n",
                "ns_pkg/part.py": "def ns_fn():\n    return 3\n",
                "app.py":
                    [
                        "import importlib",
                        "from mylib import star_fn",
                        "from ns_pkg import part",
                        "def run_py():",
                        '    d1 = importlib.import_module("mylib.dyn")',
                        '    d2 = __import__("ns_pkg.part")',
                        "    return star_fn() + part.ns_fn()",
                    ].join("\n") + "\n",
            });

            await buildGraph(root);
            const graph = loadGraphCached(join(root, "plexer"));
            assert.ok(graph);

            // Go checks
            assert.ok(
                findEdge(graph, "svc/main.go#runZeroImport", "calls", "svc/helper.go#localHelper"),
                "0-import Go file resolves same-package sibling call",
            );
            assert.ok(
                findEdge(graph, "svc/embed.go", "imports", "shared/util.go"),
                "go.work resolves cross-module Go import",
            );
            assert.equal(
                findEdge(graph, "svc/embed.go", "asset_link", "svc/templates")?.broken,
                false,
                "//go:embed dir glob resolves to directory",
            );
            assert.equal(
                findEdge(graph, "go.work", "manifest_link", "svc/go.mod")?.broken,
                false,
                "go.work manifest_link -> svc/go.mod",
            );
            assert.equal(
                findEdge(graph, "go.work", "manifest_link", "shared/go.mod")?.broken,
                false,
                "go.work manifest_link -> shared/go.mod",
            );

            // Rust checks
            assert.ok(
                findEdge(graph, "rustpkg/src/custom_lib.rs", "imports", "rustpkg/src/inner/leaf.rs"),
                "inline mod inner { mod leaf; } resolves nested path",
            );
            assert.ok(
                findEdge(graph, "rustpkg/src/custom_lib.rs", "imports", "rustpkg/src/generated.rs"),
                'include!(r#"generated.rs"#) resolves',
            );
            assert.ok(
                findEdge(graph, "rustpkg/src/cli_main.rs", "imports", "rustpkg/src/custom_lib.rs"),
                "[[bin]] imports custom [lib] path",
            );
            assert.ok(
                findEdge(graph, "rustpkg/examples/demo.rs", "imports", "rustpkg/src/custom_lib.rs"),
                "examples/*.rs imports custom [lib] path",
            );

            // Python checks
            assert.ok(
                findEdge(graph, "app.py#run_py", "calls", "pylib/mylib/sub.py#star_fn"),
                "from .sub import * re-export resolves via pyproject path dep",
            );
            assert.ok(
                findEdge(graph, "app.py", "imports", "pylib/mylib/dyn.py"),
                "importlib.import_module literal resolves",
            );
            assert.ok(
                findEdge(graph, "app.py", "imports", "ns_pkg/part.py"),
                "PEP 420 namespace package import resolves",
            );
        } finally {
            closeSqliteStores();
            rmSync(root, { recursive: true, force: true });
        }
    });

    test("languages without types: a call on a value is at most a guess", async () => {
        const files = {
            "lib/a.dart": "class Cart { void addItem(int i) {} }\nvoid run(Cart cart) { cart.addItem(1); }",
            "a.lua": "local util = {}\nfunction util.trim(s) end\nfunction run() util.trim(1) end",
        };
        await warmGrammars(["x.dart", "x.lua"]);
        const all = Object.entries(files).map(([path, source]) => extractGeneric(path, source));
        const links = resolveEdges(
            all.flatMap(({ nodes }) => nodes),
            all.flatMap(({ rawEdges }) => rawEdges),
        ).map((edge) => `${edge.target} ${edge.confidence}`);
        assert.deepEqual(links.sort(), ["a.lua#trim extracted", "lib/a.dart#Cart.addItem inferred"]);
    });

    test("c++: the class of a function, declarations without a body, and headers named .h", async () => {
        await warmGrammars(["x.c", "x.cpp"]);
        const nodes = (path, source, language = "cpp") =>
            extractGeneric(path, source, language).nodes.filter((node) => node.kind !== "file");
        const owners = (source) =>
            nodes("src/a.cpp", source)
                .filter((node) => node.name === "weight")
                .map((node) => node.owner);
        assert.deepEqual(owners("int garage::core::Wheel::weight() const { return 1; }"), ["Wheel"]);
        assert.deepEqual(owners("NOINLINE Lexeme Wheel::weight() { return {}; }"), ["Wheel"]);
        assert.deepEqual(owners("template<class T> int Wheel<T>::weight() { return 1; }"), ["Wheel"]);
        assert.deepEqual(owners("class API Wheel { int weight() { return 1; } };"), ["Wheel"]);

        assert.deepEqual(
            owners(
                "struct Wheel { void print(const char* format, ...) PRINTF_LIKE(2, 3)\n{ }\nint weight() { return 1; } };",
            ),
            ["Wheel"],
        );
        assert.equal(
            nodes("src/a.cpp", "/** Writes JSON for the pages. */\nvoid write() {}")[0].summary,
            "Writes JSON for the pages.",
        );

        const declared = nodes("src/a.cpp", "struct Part { virtual int stop() = 0; };\nvoid run() { Part part(1); }");
        assert.deepEqual(declared.map((node) => [node.name, Boolean(node.declaration)]).sort(), [
            ["Part", false],
            ["run", false],
            ["stop", true],
        ]);

        assert.equal(
            nodes("src/a.h", "namespace shop { class Cart { void add(); }; }", "c").find((node) => node.name === "add")
                ?.owner,
            "Cart",
        );
        assert.deepEqual(
            nodes(
                "src/b.h",
                "// class Cart: public Base\nstruct cart { int size; };\nstatic _Thread_local cart_t current;\nint add(struct cart *cart);",
                "c",
            ).map((node) => node.name),
            ["cart", "add"],
        );
    });

    test("7. C/C++ angle includes + CMakeLists, SQL/GraphQL/HCL/Bash breadth, expanded CI workflows, and Code I/O -> health topology", async () => {
        const root = makeTempRepo("breadth-workflows-io");
        try {
            writeFiles(root, {
                // C/C++ + CMakeLists.txt
                "CMakeLists.txt":
                    [
                        "cmake_minimum_required(VERSION 3.20)",
                        "add_subdirectory(sub)",
                        "include_directories(custom_inc)",
                        "add_executable(app src/main.cpp)",
                    ].join("\n") + "\n",
                "sub/CMakeLists.txt": "add_library(sublib lib.cpp)\n",
                "sub/lib.cpp": "int sub_fn() { return 1; }\n",
                "custom_inc/engine.hpp": "int run_engine();\n",
                "src/main.cpp": "#include <engine.hpp>\nint main() { return run_engine(); }\n",

                // SQL, GraphQL, HCL, Bash
                "db/base.sql": "CREATE TABLE items (id INT);\n",
                "db/report.sql": "SOURCE base.sql;\nCREATE VIEW v_items AS SELECT id FROM items;\n",
                "gql/base.graphql": "interface Entity { id: ID! }\n",
                "gql/user.graphql": '#import "./base.graphql"\ntype Account implements Entity { id: ID! }\n',
                "infra/user_data.sh": "#!/usr/bin/env bash\necho ready\n",
                "infra/main.tf": 'locals {\n  boot = file("./user_data.sh")\n}\n',
                "scripts/child.sh": "#!/usr/bin/env bash\necho child\n",
                "scripts/parent.sh": "#!/usr/bin/env bash\n./child.sh\n",

                // Expanded CI workflows
                ".github/scripts/nested/task.sh": "#!/usr/bin/env bash\necho task\n",
                ".github/workflows/main.yml":
                    "name: main\non: [push]\njobs:\n  t:\n    steps:\n      - run: bash .github/scripts/nested/task.sh\n",
                ".gitlab/ci/base.yml": "lint:\n  script:\n    - bash scripts/parent.sh\n",
                ".gitlab-ci.yml": "include:\n  - local: '.gitlab/ci/base.yml'\n",
                "azure-pipelines.yml": "steps:\n  - template: .github/workflows/main.yml\n",
                ".buildkite/pipeline.yml": "steps:\n  - command: bash scripts/parent.sh\n",
                ".pre-commit-config.yaml":
                    "repos:\n  - repo: local\n    hooks:\n      - id: p\n        entry: bash scripts/parent.sh\n",

                // Cross-language Code I/O & directory loader consumed by health/graph-topology
                "data/cfg.json": '{"k":1}\n',
                "plugins/p1.js": "export const p1 = 1;\n",
                "src/loader.js":
                    [
                        'import { promises as fs } from "node:fs";',
                        'import { readdirSync } from "node:fs";',
                        "export async function loadAll() {",
                        '    const cfg = await fs.readFile("data/cfg.json", "utf8");',
                        '    const list = readdirSync("plugins");',
                        "    return [cfg, list];",
                        "}",
                    ].join("\n") + "\n",
                "src/reader.py":
                    'from pathlib import Path\ndef read_cfg():\n    return Path("data/cfg.json").read_text()\n',
                "src/reader.go": 'package main\nimport "os"\nfunc readCfg() { _, _ = os.ReadFile("data/cfg.json") }\n',
                "src/reader.rb": 'def read_cfg\n  File.read("data/cfg.json")\nend\n',
                "src/reader.php": '<?php\nfunction read_cfg() { return file_get_contents("data/cfg.json"); }\n',
            });

            await buildGraph(root);
            const graph = loadGraphCached(join(root, "plexer"));
            assert.ok(graph);

            // C/C++ + CMake
            assert.ok(
                findEdge(graph, "src/main.cpp", "imports", "custom_inc/engine.hpp"),
                "#include <engine.hpp> resolved via CMake include_directories",
            );
            assert.equal(findEdge(graph, "CMakeLists.txt", "manifest_link", "sub/CMakeLists.txt")?.broken, false);
            assert.equal(findEdge(graph, "CMakeLists.txt", "manifest_link", "src/main.cpp")?.broken, false);
            assert.equal(findEdge(graph, "sub/CMakeLists.txt", "manifest_link", "sub/lib.cpp")?.broken, false);

            // SQL, GraphQL, HCL, Bash
            assert.ok(findEdge(graph, "db/report.sql", "imports", "db/base.sql"));
            assert.ok(findEdge(graph, "gql/user.graphql", "imports", "gql/base.graphql"));
            assert.equal(findEdge(graph, "infra/main.tf", "asset_link", "infra/user_data.sh")?.broken, false);
            assert.ok(findEdge(graph, "scripts/parent.sh", "imports", "scripts/child.sh"));

            // Workflows
            assert.equal(
                findEdge(graph, ".github/workflows/main.yml", "workflow_link", ".github/scripts/nested/task.sh")
                    ?.broken,
                false,
            );
            assert.equal(findEdge(graph, ".gitlab-ci.yml", "workflow_link", ".gitlab/ci/base.yml")?.broken, false);
            assert.equal(findEdge(graph, ".gitlab/ci/base.yml", "workflow_link", "scripts/parent.sh")?.broken, false);
            assert.equal(
                findEdge(graph, "azure-pipelines.yml", "workflow_link", ".github/workflows/main.yml")?.broken,
                false,
            );
            assert.equal(
                findEdge(graph, ".buildkite/pipeline.yml", "workflow_link", "scripts/parent.sh")?.broken,
                false,
            );
            assert.equal(
                findEdge(graph, ".pre-commit-config.yaml", "workflow_link", "scripts/parent.sh")?.broken,
                false,
            );

            // Cross-language Code I/O
            assert.equal(findEdge(graph, "src/loader.js", "asset_link", "data/cfg.json")?.broken, false);
            assert.equal(findEdge(graph, "src/loader.js", "asset_link", "plugins")?.broken, false);
            assert.equal(findEdge(graph, "src/reader.py", "asset_link", "data/cfg.json")?.broken, false);
            assert.equal(findEdge(graph, "src/reader.go", "asset_link", "data/cfg.json")?.broken, false);
            assert.equal(findEdge(graph, "src/reader.rb", "asset_link", "data/cfg.json")?.broken, false);
            assert.equal(findEdge(graph, "src/reader.php", "asset_link", "data/cfg.json")?.broken, false);

            // Health graph-metrics consumes graph directory-loader edges directly (plugins/p1.js is reachable, not dead_module)
            const gm = runGraphMetrics(graph, { repoRoot: root });
            assert.equal(
                gm.findings.some((f) => f.rule === "dead_module" && f.file === "plugins/p1.js"),
                false,
                "plugins/p1.js inside dynamically loaded directory must be reachable directly from graph edges",
            );
        } finally {
            closeSqliteStores();
            rmSync(root, { recursive: true, force: true });
        }
    });

    test("8. Ecosystem adapter isolation: Roblox and AI-harness rules activate ONLY when matching marker files exist", async () => {
        const plainRoot = makeTempRepo("adapter-plain");
        const robloxRoot = makeTempRepo("adapter-roblox");
        const aiRoot = makeTempRepo("adapter-ai");
        try {
            // Plain TS repo — ZERO ecosystem markers
            writeFiles(plainRoot, {
                "package.json": '{"name":"plain-repo"}\n',
                "Packages/core/index.ts": "export const core = 1;\n",
                "config/app.json": JSON.stringify({
                    command: "${CLAUDE_PLUGIN_ROOT}/scripts/run.js",
                }),
                "scripts/run.js": "export const run = 1;\n",
            });

            const plainAdapters = detectActiveAdapters(plainRoot);
            assert.equal(plainAdapters.roblox, false);
            assert.equal(plainAdapters.aiHarness, false);
            assert.deepEqual(plainAdapters.active, []);
            assert.equal(
                classifyZone("Packages/core/index.ts"),
                "production",
                "Packages/ is production in plain TS repo",
            );

            await buildGraph(plainRoot);
            const plainGraph = loadGraphCached(join(plainRoot, "plexer"));
            assert.ok(plainGraph);
            assert.equal(
                findEdge(plainGraph, "config/app.json", "manifest_link", "scripts/run.js"),
                undefined,
                "CLAUDE_PLUGIN_ROOT must NOT be stripped when AI-harness adapter is inactive",
            );

            // Roblox repo — activated by wally.toml
            writeFiles(robloxRoot, {
                "wally.toml": '[package]\nname = "demo/app"\nversion = "0.1.0"\n',
                "Packages/Signal/init.luau": "return {}\n",
            });
            const robloxAdapters = detectActiveAdapters(robloxRoot);
            assert.equal(robloxAdapters.roblox, true);
            assert.equal(robloxAdapters.aiHarness, false);
            assert.equal(classifyZone("vendor/Signal/init.luau"), "vendor", "vendor/ classifies as vendor");

            // AI-harness repo — activated by .claude-plugin/plugin.json
            writeFiles(aiRoot, {
                ".claude-plugin/plugin.json": '{"name":"demo-plugin","hooks":"./hooks/hooks.json"}\n',
                "hooks/hooks.json": JSON.stringify({
                    hooks: { PreToolUse: [{ command: "node ${CLAUDE_PLUGIN_ROOT}/scripts/run.js" }] },
                }),
                "scripts/run.js": "export const run = 1;\n",
            });
            const aiAdapters = detectActiveAdapters(aiRoot);
            assert.equal(aiAdapters.aiHarness, true);
            assert.equal(aiAdapters.roblox, false);

            await buildGraph(aiRoot);
            const aiGraph = loadGraphCached(join(aiRoot, "plexer"));
            assert.ok(aiGraph);
            assert.equal(
                findEdge(aiGraph, "hooks/hooks.json", "manifest_link", "scripts/run.js")?.broken,
                false,
                "AI-harness adapter resolves ${CLAUDE_PLUGIN_ROOT} and lifts hooks/ base dir",
            );
        } finally {
            closeSqliteStores();
            rmSync(plainRoot, { recursive: true, force: true });
            rmSync(robloxRoot, { recursive: true, force: true });
            rmSync(aiRoot, { recursive: true, force: true });
        }
    });
});

describe("extraction: language coverage matrix", () => {
    test("36-language extraction & cross-file resolution coverage", async (t) => {
        await warmAllGrammars();

        await t.test("Depth tier: TS/JSX/CJS, Python, Go, Java, Kotlin, Swift, PHP, R", () => {
            // 1. TS/JSX/CJS
            const tsx = extractFile(
                "src/App.tsx",
                [
                    "import { LocalCard } from './card';",
                    "import * as Ns from './ns';",
                    "function Header() { return null; }",
                    "function Component(target: any) {}",
                    "@Component",
                    "export class Panel extends React.Component {",
                    "  repo = new Repo();",
                    "  render() {",
                    "    return <><Header /><LocalCard /><Ns.Btn /></>;",
                    "  }",
                    "}",
                ].join("\n"),
                "tsx",
            );
            const linksOf = ({ nodes, rawEdges }) =>
                resolveEdges(nodes, rawEdges).map(
                    (e) => `${e.relation} ${e.source.split("#")[1]} -> ${e.target.split("#")[1]}`,
                );
            const namesOf = ({ rawEdges }) => rawEdges.flatMap((e) => (e.types ? [...outsideNames(e)] : []));
            const tsxLinks = linksOf(tsx),
                tsxNames = namesOf(tsx);
            assert.ok(tsxLinks.includes("references Panel.render -> Header"), "same-file JSX <Header />");
            assert.ok(tsxLinks.includes("references Panel -> Component"), "@Decorator reference");
            assert.ok(
                tsxNames.some((e) => e.relation === "references" && e.name === "LocalCard" && e.specifier === "./card"),
                "imported JSX <LocalCard />",
            );
            assert.ok(
                tsxNames.some((e) => e.relation === "references" && e.name === "Btn" && e.specifier === "./ns"),
                "member JSX <Ns.Btn />",
            );
            assert.ok(
                tsxNames.some((e) => e.relation === "extends" && e.name === "Component"),
                "qualified extends React.Component",
            );
            assert.ok(
                tsxNames.some((e) => e.relation === "calls" && e.name === "Repo"),
                "TS new Repo() constructor edge",
            );
            const textual = namesOf(
                extractFile("src/text.ts", "const text = { toString() { return 'a'; } }.trim();", "typescript"),
            );
            assert.ok(
                textual.some((e) => e.name === "trim" && !e.specifier),
                "a member of an object with its own toString()",
            );
            const inside = namesOf(
                extractFile(
                    "shop/run.py",
                    "def go():\n    from .store import load\n    import shop.tax as tax\n    load()\n    tax.rate()",
                    "python",
                ),
            );
            assert.deepEqual(
                inside.map((e) => `${e.name} ${e.specifier}`),
                ["load .store", "rate shop.tax"],
                "imports in a function",
            );

            const cjs = extractFile(
                "src/reset.js",
                [
                    "const helper = require('./helper').validate;",
                    "function send(uid) { return helper(uid); }",
                    "exports.VERSION = 2;",
                    "module.exports = { send };",
                ].join("\n"),
                "typescript",
            );
            assert.ok(
                cjs.nodes.some((n) => n.name === "VERSION" && n.exported),
                "exports.VERSION constant node",
            );
            assert.ok(
                cjs.nodes.some((n) => n.name === "send" && n.exported),
                "module.exports = { send } marks exported",
            );
            const chained = [
                ["src/helper.js", "exports.validate = function () {};"],
                [
                    "src/reset.js",
                    "const helper = require('./helper').validate;\nfunction send(uid) { return helper(uid); }",
                ],
            ].map(([path, code]) => extractFile(path, code, "typescript"));
            assert.ok(
                linksOf({
                    nodes: chained.flatMap((f) => f.nodes),
                    rawEdges: chained.flatMap((f) => f.rawEdges),
                }).includes("calls send -> validate"),
                "chained require().prop",
            );

            // 2. Python
            const py = extractFile(
                "pkg/proc.py",
                [
                    "import pkg.auth",
                    "from . import sub",
                    "MAX_RETRIES = 3",
                    "type ProcId = int",
                    "class BaseProc:",
                    "    def error(self): ...",
                    "class GUIProcess(BaseProc[int]):",
                    "    def on_err(self):",
                    "        super().error()",
                ].join("\n"),
                "python",
            );
            assert.ok(py.nodes.some((n) => n.name === "MAX_RETRIES" && n.kind === "constant"));
            assert.ok(py.nodes.some((n) => n.name === "ProcId" && n.kind === "type"));
            const pyLinks = linksOf(py);
            assert.ok(pyLinks.includes("extends GUIProcess -> BaseProc"));
            assert.ok(py.rawEdges.some((e) => e.relation === "imports" && e.specifier === ".sub"));
            assert.ok(pyLinks.includes("calls GUIProcess.on_err -> BaseProc.error"), "super().error()");

            // 3. Go
            const go = extractFile(
                "internal/svc.go",
                [
                    "package internal",
                    "const MaxConn = 10",
                    "type Base struct{}",
                    "type Repo struct{}",
                    "func (r *Repo) Save() {}",
                    "type Service struct { Base; repo *Repo }",
                    "func (s *Service) Run() { s.repo.Save() }",
                ].join("\n"),
                "go",
            );
            assert.ok(go.nodes.some((n) => n.name === "MaxConn" && n.kind === "constant"));
            const goLinks = linksOf(go);
            assert.ok(goLinks.includes("extends Service -> Base"), "Go struct embedding");
            assert.ok(goLinks.includes("calls Service.Run -> Repo.Save"), "Go chained s.repo.Save()");

            // 4. Java + Kotlin + Swift + PHP + R
            const java = extractFile(
                "src/UserService.java",
                [
                    "class Repo { void flush() {} }",
                    "class Outer { static class Inner {} }",
                    "enum Role { ADMIN }",
                    "class UserService { private final Repo repo; void save() { new Outer.Inner(); repo::flush; } }",
                ].join("\n"),
                "java",
            );
            assert.ok(java.nodes.some((n) => n.name === "ADMIN" && n.kind === "field"));
            assert.ok(linksOf(java).includes("calls UserService.save -> Outer.Inner"));
            assert.ok(linksOf(java).includes("references UserService.save -> Repo.flush"));

            const kt = extractFile(
                "src/Service.kt",
                [
                    "import com.acme.Repo as AcmeRepo",
                    "open class Base",
                    "class Log { fun flush() {} }",
                    "class Service(val repo: AcmeRepo, val log: Log) : Base() {",
                    "  companion object { fun create(): Service = Service(AcmeRepo(), Log()) }",
                    "  fun save() { log.flush() }",
                    "  fun sync() { repo.flush() }",
                    "}",
                    "fun Service.ping() { save() }",
                ].join("\n"),
                "kotlin",
            );
            assert.ok(kt.nodes.some((n) => n.name === "Companion" && n.kind === "class"));
            assert.ok(kt.nodes.some((n) => n.name === "repo" && n.kind === "field" && n.owner === "Service"));
            assert.ok(kt.nodes.some((n) => n.name === "ping" && n.owner === "Service"));
            const ktLinks = linksOf(kt);
            assert.ok(ktLinks.includes("extends Service -> Base"));
            assert.ok(ktLinks.includes("calls Service.save -> Log.flush"));
            assert.ok(ktLinks.includes("calls Service.ping -> Service.save"));
            assert.ok(
                !ktLinks.some((link) => link.includes("Service.sync -> Log.flush")),
                "a Repo from outside is no Log",
            );

            const php = extractFile(
                "app/Ctrl.php",
                [
                    "<?php",
                    "require_once __DIR__ . '/boot.php';",
                    "class Ctrl extends BaseCtrl {",
                    "  public function __construct(private Repo $repo) {}",
                    "  public function handle() { $this->repo->save(); }",
                    "}",
                    "class Repo { public function save() {} }",
                    "class Draft { public function save() {} }",
                ].join("\n"),
                "php",
            );
            assert.ok(php.rawEdges.some((e) => e.relation === "imports" && e.specifier === "./boot.php"));
            assert.deepEqual(
                linksOf(php).filter((link) => link.startsWith("calls")),
                ["calls Ctrl.handle -> Repo.save"],
            );

            const r = extractFile(
                "R/app.R",
                [
                    "Svc <- R6::R6Class('Svc', public = list(run = function() {}))",
                    "use_it <- function() { x <- Svc$new(); x$run() }",
                ].join("\n"),
                "r",
            );
            assert.ok(linksOf(r).includes("calls use_it -> Svc.run"));
        });

        await t.test("Containers: Vue/Svelte/Astro <template> markup extraction", () => {
            const vue = extractContainer(
                "components/Page.vue",
                [
                    "<template>",
                    '  <UserCard @click="save" />',
                    "</template>",
                    '<script setup lang="ts">',
                    "import UserCard from './UserCard.vue';",
                    "function save() {}",
                    "</script>",
                ].join("\n"),
                "vue",
            );
            assert.ok(
                vue.nodes.some((n) => n.name === "save" && n.span === "L6-L6"),
                "preserves exact script span",
            );
            const card = extractContainer("components/UserCard.vue", "<template><b /></template>", "vue");
            const links = resolveEdges([...vue.nodes, ...card.nodes], vue.rawEdges).map(
                (e) => `${e.relation} ${e.target} ${e.line ?? e.sites}`,
            );
            assert.ok(links.includes("references components/UserCard.vue 2"), String(links));
            assert.ok(links.includes("calls components/Page.vue#save 2"), String(links));
        });

        await t.test("Generic 15 existing + 9 new WASM languages", () => {
            const samples = [
                ["c", "src/a.h", "int proto_fn(int x);"],
                ["cpp", "src/a.cpp", "class A : public Base { void f(); };\nvoid A::f() {}"],
                ["rust", "src/lib.rs", "pub use auth::login;\npub fn run() -> User { login() }"],
                [
                    "c_sharp",
                    "src/Svc.cs",
                    "namespace App;\npublic class Svc : BaseSvc { private int id; public void Run() {} }",
                ],
                ["scala", "src/App.scala", "import foo.{Bar => B}\nclass Svc extends Base { def run() = B() }"],
                [
                    "elixir",
                    "lib/app/user.ex",
                    "defmodule App.User do\n  alias App.Repo, as: DB\n  defstruct [:id]\n  def get(), do: DB.find()\n  defp hidden(), do: :ok\nend",
                ],
                [
                    "dart",
                    "lib/btn.dart",
                    "import 'package:app/base.dart';\nclass Btn extends Base implements IBtn { void _priv() {} void tap() {} }",
                ],
                [
                    "ruby",
                    "lib/user.rb",
                    "class User < ActiveRecord::Base\n  include Loggable\n  attr_reader :email\n  private\n  def secret; end\nend",
                ],
                [
                    "solidity",
                    "contracts/Token.sol",
                    "import './ERC20.sol';\ncontract Token is ERC20 { constructor() {} function transfer() external {} }",
                ],
                [
                    "zig",
                    "src/main.zig",
                    'const util = @import("./util.zig");\npub const Box = struct { pub fn init() void { util.ok(); } };',
                ],
                ["clojure", "src/core.clj", "(ns app.core (:require [app.db :as db]))\n(defn run [] (db/save 1))"],
                ["nix", "default.nix", "let x = import (./sub.nix); in x"],
                ["lua", "init.lua", "local ok, mod = pcall(require, 'app.mod')\nfunction boot() end"],
                ["ocaml", "lib/a.ml", "open Utils\nlet run x = x"],
                ["ocaml_interface", "lib/a.mli", "val run : int -> int\ntype t = int"],
                ["bash", "scripts/deploy.sh", "source ./lib.sh\ndeploy() {\n  echo hi\n  helper\n}\ndeploy"],
                [
                    "sql",
                    "db/schema.sql",
                    "CREATE TABLE users (id INT PRIMARY KEY);\nCREATE VIEW active_users AS SELECT * FROM users;\nCREATE TABLE orders (user_id INT REFERENCES users(id));",
                ],
                [
                    "hcl",
                    "infra/main.tf",
                    'module "vpc" {\n  source = "./modules/vpc"\n}\nresource "aws_s3_bucket" "assets" {}\nvariable "env" {}\noutput "id" { value = "1" }',
                ],
                [
                    "proto",
                    "api/user.proto",
                    'import "common.proto";\nmessage User { string id = 1; }\nservice UserService { rpc GetUser (User) returns (User); }',
                ],
                [
                    "graphql",
                    "schema.graphql",
                    "interface Node { id: ID! }\ntype User implements Node { id: ID! }\nfragment UserFields on User { id }",
                ],
                [
                    "objc",
                    "ios/AppDelegate.m",
                    '#import "AppDelegate.h"\n@interface AppDelegate : BaseDelegate <UIApp>\n- (void)start;\n@end\n@implementation AppDelegate\n- (void)start {}\n@end',
                ],
                [
                    "haskell",
                    "src/Main.hs",
                    "module Main where\nimport qualified App.Auth as A\ndata User = User Int\nmain :: IO ()\nmain = A.run",
                ],
                [
                    "gleam",
                    "src/app.gleam",
                    "import app/user\npub type Id { Id(Int) }\npub fn main() { user.find() }\nfn priv() { 1 }",
                ],
                ["cuda", "kernels/vec.cu", '#include "vec.cuh"\nstruct Vec {};\n__global__ void add_vec(float *a) {}'],
            ];
            assert.equal(samples.length, 24);
            for (const [lang, file, code] of samples) {
                const res = extractGeneric(file, code, lang);
                assert.ok(
                    res.nodes.length >= 2 || res.rawEdges.length >= 1,
                    `${lang} (${file}) must extract nodes or edges`,
                );
                assert.ok(languageOf(file) !== undefined || genericLangOfCheck(file), `${file} mapped`);
                assert.ok(languageLabelOf(file), `label for ${file}`);
            }
            const csharpNames = extractGeneric(
                "src/A.cs",
                "class A { void Run() { Send(1); Mail.Push<int>(2); } }",
                "c_sharp",
            )
                .rawEdges.flatMap((e) => (e.types ? [...outsideNames(e)] : []))
                .map((e) => `${e.relation} ${e.name}`);
            assert.ok(
                ["calls Send", "calls Push", "references Mail"].every((one) => csharpNames.includes(one)),
                `C# names used from elsewhere: ${csharpNames}`,
            );
            assert.equal(
                extractGeneric("src/a.h", "int proto_fn(int x);", "c").nodes.find((n) => n.name === "proto_fn")
                    ?.declaration,
                true,
            );
            assert.equal(
                extractGeneric("src/a.cpp", "class A {}; void A::f() {}", "cpp").nodes.find((n) => n.name === "f")
                    ?.owner,
                "A",
            );
            assert.ok(
                extractGeneric(
                    "lib/a.ex",
                    "defmodule App.U do\n  defstruct [:id]\n  def ok(), do: 1\n  defp p(), do: 2\nend",
                    "elixir",
                ).nodes.some((n) => n.name === "ok" && n.exported && n.owner === "App.U"),
            );
            assert.equal(
                extractGeneric("lib/a.ex", "defmodule App.U do\n  defp p(), do: 2\nend", "elixir").nodes.find(
                    (n) => n.name === "p",
                )?.exported,
                false,
            );
            assert.equal(
                extractGeneric("lib/a.dart", "void _p() {}", "dart").nodes.find((n) => n.name === "_p")?.exported,
                false,
            );
            assert.equal(
                extractGeneric(
                    "contracts/T.sol",
                    "contract T { constructor() {} function f() private {} }",
                    "solidity",
                ).nodes.find((n) => n.name === "f")?.exported,
                false,
            );
            assert.ok(
                extractGeneric("contracts/T.sol", "contract T { constructor() {} }", "solidity").nodes.some(
                    (n) => n.name === "constructor" && n.owner === "T",
                ),
            );
            assert.ok(
                extractGeneric("infra/m.tf", 'module "vpc" {\n  source = "./modules/vpc"\n}', "hcl").rawEdges.some(
                    (e) => e.relation === "imports" && e.specifier === "./modules/vpc",
                ),
            );
            assert.ok(
                extractGeneric(
                    "schema.graphql",
                    "interface Node { id: ID! }\ntype User implements Node { id: ID! }",
                    "graphql",
                ).rawEdges.some((e) => e.relation === "implements" && e.name === "Node"),
            );
        });

        await t.test(
            "End-to-end resolution: .h prototype preference, manifest resolvers, & 9 new languages",
            async () => {
                const tmp = mkdtempSync(join(tmpdir(), "plexer-36-"));
                try {
                    mkdirSync(join(tmp, "scripts"), { recursive: true });
                    mkdirSync(join(tmp, "infra/modules/vpc"), { recursive: true });
                    mkdirSync(join(tmp, "api"), { recursive: true });
                    mkdirSync(join(tmp, "crates/core/src"), { recursive: true });
                    mkdirSync(join(tmp, "app/src"), { recursive: true });
                    mkdirSync(join(tmp, "src"), { recursive: true });

                    writeFileSync(join(tmp, "scripts/lib.sh"), "helper() {\n  echo ok\n}\n");
                    writeFileSync(join(tmp, "scripts/deploy.sh"), "source ./lib.sh\nhelper\n");
                    writeFileSync(join(tmp, "infra/main.tf"), 'module "vpc" {\n  source = "./modules/vpc"\n}\n');
                    writeFileSync(join(tmp, "infra/modules/vpc/main.tf"), 'variable "cidr" {}\n');
                    writeFileSync(join(tmp, "api/common.proto"), "message Empty {}\n");
                    writeFileSync(
                        join(tmp, "api/svc.proto"),
                        'import "common.proto";\nservice Svc { rpc Ping (Empty) returns (Empty); }\n',
                    );
                    writeFileSync(join(tmp, "src/calc.h"), "int sum_vals(int a, int b);\n");
                    writeFileSync(join(tmp, "src/calc.c"), "int sum_vals(int a, int b) { return a + b; }\n");
                    writeFileSync(join(tmp, "src/main.c"), '#include "calc.h"\nint run() { return sum_vals(1, 2); }\n');
                    writeFileSync(join(tmp, "crates/core/Cargo.toml"), '[package]\nname = "my-core"\n');
                    writeFileSync(join(tmp, "crates/core/src/lib.rs"), "pub fn init_core() {}\n");
                    writeFileSync(
                        join(tmp, "app/src/main.rs"),
                        "use my_core::init_core;\nfn main() { init_core(); }\n",
                    );

                    const res = await buildGraph(tmp, { graphOnly: true, reuse: false });
                    assert.equal(res.errors.length, 0, `unexpected build errors: ${res.errors.join("; ")}`);
                    const graph = loadGraphCached(res.contextDir);
                    const hasEdge = (src, rel, tgt) =>
                        graph.edges.some((e) => e.source === src && e.relation === rel && e.target === tgt);
                    assert.ok(hasEdge("scripts/deploy.sh", "imports", "scripts/lib.sh"), "Bash source import resolves");
                    assert.ok(
                        hasEdge("infra/main.tf", "imports", "infra/modules/vpc/main.tf"),
                        "HCL module source resolves",
                    );
                    assert.ok(hasEdge("api/svc.proto", "imports", "api/common.proto"), "Proto import resolves");
                    assert.ok(
                        hasEdge("src/main.c#run", "calls", "src/calc.c#sum_vals"),
                        "C call resolves to .c def instead of .h decl",
                    );
                    assert.ok(
                        hasEdge("app/src/main.rs", "imports", "crates/core/src/lib.rs"),
                        "Rust Cargo.toml crate name import resolves",
                    );
                } finally {
                    rmSync(tmp, { recursive: true, force: true });
                }
            },
        );
    });

    function genericLangOfCheck(f) {
        return /\.(?:sh|bash|zsh|sql|tf|tfvars|hcl|proto|graphql|gql|m|mm|hs|gleam|cu|cuh|ml|mli)$/i.test(f);
    }
});

describe("extraction: parse timeouts and Luau ambient globals", () => {
    describe("parse-timeout guard", () => {
        it("resolves PLEXER_PARSE_TIMEOUT_MS defaults, overrides, and disable flags", () => {
            assert.equal(resolveParseTimeoutMs({}), DEFAULT_PARSE_TIMEOUT_MS);
            assert.equal(resolveParseTimeoutMs({ PLEXER_PARSE_TIMEOUT_MS: "" }), DEFAULT_PARSE_TIMEOUT_MS);
            assert.equal(resolveParseTimeoutMs({ PLEXER_PARSE_TIMEOUT_MS: "250" }), 250);
            assert.equal(resolveParseTimeoutMs({ PLEXER_PARSE_TIMEOUT_MS: "0" }), 0);
            assert.equal(resolveParseTimeoutMs({ PLEXER_PARSE_TIMEOUT_MS: "off" }), 0);
            assert.equal(resolveParseTimeoutMs({ PLEXER_PARSE_TIMEOUT_MS: "false" }), 0);
            assert.equal(resolveParseTimeoutMs({ PLEXER_PARSE_TIMEOUT_MS: "not-a-number" }), DEFAULT_PARSE_TIMEOUT_MS);
            assert.equal(resolveParseTimeoutMs({ PLEXER_PARSE_TIMEOUT_MS: "-5" }), DEFAULT_PARSE_TIMEOUT_MS);
        });

        it("cancels slow parse via progressCallback and calls parser.reset()", () => {
            let resetCalled = false;
            let deleted = false;
            const fakeParser = {
                parse(_readChunk, _oldTree, opts) {
                    // Spin past the 1ms deadline and invoke progressCallback like web-tree-sitter does
                    const start = Date.now();
                    while (Date.now() - start < 5) {
                        /* burn > 1ms */
                    }
                    const cancel = opts?.progressCallback?.({ currentOffset: 128 });
                    assert.equal(cancel, true);
                    return {
                        delete() {
                            deleted = true;
                        },
                    };
                },
                reset() {
                    resetCalled = true;
                },
            };
            const res = parseTreeWithTimeout(fakeParser, "source", null, 1);
            assert.equal(res.timedOut, true);
            assert.equal(res.tree, null);
            assert.equal(res.timeoutMs, 1);
            assert.equal(resetCalled, true);
            assert.equal(deleted, true);
        });

        it("indexes large source files, and says which ones it leaves out", async () => {
            const tmp = mkdtempSync(join(tmpdir(), "plexer-large-"));
            try {
                const filler = (bytes) => `/* ${"some words ".repeat(8)}*/\n`.repeat(Math.ceil(bytes / 94));
                const write = (name, text) => writeFileSync(join(tmp, name), text);
                write("by-hand.c", `int big(int n) { return n; }\n${filler(1_100_000)}`);
                write(
                    "table.c",
                    `/* Automatically @generated by a tool */\nint table(void) { return 1; }\n${filler(1_100_000)}`,
                );
                write("bundle.js", `function bundled(){return [${"0,".repeat(600_000)}0]}\n`);
                write("huge.c", `int huge(void) { return 1; }\n${filler(5_100_000)}`);
                write("data.json", `["${"x".repeat(1_100_000)}"]\n`);
                write("small.c", "int small(int n) { return big(n); }\n");
                const { errors, files } = await buildGraph(tmp, { reuse: false });
                assert.deepEqual(errors.map((error) => error.split(":")[0]).sort(), ["bundle.js", "huge.c", "table.c"]);
                assert.match(
                    errors.find((error) => error.startsWith("huge.c")),
                    /not indexed, too large \(5\.1 MB/,
                );
                assert.equal(files, 2);
                write("other.c", "int other(void) { return 1; }\n"); // An update finds new files in another way.
                await ensureFreshGraph(tmp);
                const names = loadGraphCached(contextDirFor(tmp))
                    .nodes.filter((node) => node.kind === "function")
                    .map((node) => node.name);
                assert.deepEqual(names.sort(), ["big", "other", "small"]);
            } finally {
                rmSync(tmp, { recursive: true, force: true });
            }
        });

        it("degrades timed-out files to file nodes with non-fatal warnings while keeping sibling files intact", async () => {
            const tmp = mkdtempSync(join(tmpdir(), "plexer-parse-timeout-"));
            const prevTimeout = process.env.PLEXER_PARSE_TIMEOUT_MS;
            const prevWorkers = process.env.PLEXER_NO_WORKERS;
            try {
                mkdirSync(join(tmp, "src"), { recursive: true });
                // Construct a deeply malformed expression that triggers slow GLR error recovery in tree-sitter
                const pathological = Array.from(
                    { length: 1200 },
                    (_, i) => `type Bad${i} = (${"(".repeat(12)}a${i} | b${i}`,
                ).join("\n");
                writeFileSync(join(tmp, "src", "bad.luau"), pathological);
                writeFileSync(
                    join(tmp, "src", "good.luau"),
                    "local M = {}\nfunction M.hello(name: string): string\n    return name\nend\nreturn M\n",
                );
                process.env.PLEXER_PARSE_TIMEOUT_MS = "1";
                process.env.PLEXER_NO_WORKERS = "1";
                const res = await buildGraph(tmp, { reuse: false });
                assert.ok(
                    res.errors.some((e) => e.includes("src/bad.luau") && e.includes("parse timed out")),
                    `expected timeout warning in errors, got: ${JSON.stringify(res.errors)}`,
                );
                // Both files remain indexed (bad.luau as file node, good.luau with its symbol)
                assert.equal(res.files, 2);
                assert.ok(res.nodes >= 2, `expected at least file nodes, got ${res.nodes}`);
                assert.equal(
                    formatParseTimeoutWarning("src/bad.luau", 1),
                    "src/bad.luau: parse timed out after 1ms (degraded to file node)",
                );
            } finally {
                if (prevTimeout === undefined) delete process.env.PLEXER_PARSE_TIMEOUT_MS;
                else process.env.PLEXER_PARSE_TIMEOUT_MS = prevTimeout;
                if (prevWorkers === undefined) delete process.env.PLEXER_NO_WORKERS;
                else process.env.PLEXER_NO_WORKERS = prevWorkers;
                rmSync(tmp, { recursive: true, force: true });
            }
        });
    });

    describe("Luau .d.luau ambient declaration normalization", () => {
        it("reads a function type with a type pack after other parameters", async () => {
            await warmGrammars(["x.luau"]);
            const { hasError } = syntaxTree(
                "src/Signal.luau",
                "export type Signal<T...> = {\n    fire: (id: number, T...) -> (),\n    connect: (fn: (T...) -> ()) -> (),\n}",
            );
            assert.equal(hasError, false);
        });

        it("normalizes declare extern type, declare class, and nested-paren declare function with exact line preservation", async () => {
            await warmGrammars(["x.luau"]);
            const src = [
                "type ContentId = string",
                "declare extern type EnumItem with",
                "    Name: string",
                "    Value: number",
                "    @deprecated",
                "    function IsA(self, enumName: string): boolean",
                "end",
                "declare extern type EnumAccessModifierType extends EnumItem with end",
                "declare class LegacyPart extends Instance",
                "    Anchored: boolean",
                "    function Destroy(self): ()",
                "end",
                "declare function warn(...: any)",
                "declare function spawn(callback: (dt: number, gt: number) -> ())",
                "declare workspace: LegacyPart",
            ].join("\n");

            const norm = normalizeLuauForParse(src);
            assert.equal(norm.split("\n").length, src.split("\n").length, "line count must stay exact");

            const res = extractGeneric("types/globalTypes.d.luau", src, "luau", null);
            assert.equal(res.warning, undefined);
            const byName = new Map(res.nodes.map((n) => [n.name, n]));
            assert.equal(byName.get("EnumItem")?.kind, "type");
            assert.equal(byName.get("EnumItem")?.span, "L2-L7");
            assert.equal(byName.get("EnumAccessModifierType")?.kind, "type");
            assert.equal(byName.get("EnumAccessModifierType")?.span, "L8-L8");
            assert.equal(byName.get("LegacyPart")?.kind, "type");
            assert.equal(byName.get("LegacyPart")?.span, "L9-L12");
            assert.equal(byName.get("warn")?.kind, "function");
            assert.equal(byName.get("warn")?.span, "L13-L13");
            assert.equal(byName.get("spawn")?.kind, "function");
            assert.equal(byName.get("spawn")?.span, "L14-L14");
        });

        it("parses large multi-hundred-block .d.luau files linearly without timing out", async () => {
            await warmGrammars(["x.luau"]);
            const blocks = [];
            for (let i = 0; i < 400; i++) {
                blocks.push(
                    `declare extern type EnumKind${i} extends EnumItem with end`,
                    `declare extern type EnumKind${i}_INTERNAL extends Enum with`,
                    `\tValueA: EnumKind${i}`,
                    `\t@[deprecated {use = "EnumKind${i}.ValueA"}]`,
                    `\tfunction GetEnumItems(self): { EnumKind${i} }`,
                    `end`,
                );
            }
            const src = blocks.join("\n");
            const t0 = Date.now();
            const res = extractGeneric("types/large.d.luau", src, "luau", null);
            const dt = Date.now() - t0;
            assert.equal(res.warning, undefined);
            assert.ok(dt < 2000, `expected linear parse <2000ms, took ${dt}ms`);
            assert.ok(res.nodes.length >= 800, `expected >=800 type nodes, got ${res.nodes.length}`);
        });
    });
});

describe("extraction with several processes", () => {
    it("reads each file as it is now, and keeps what did not change", { timeout: 30000 }, async (t) => {
        const root = mkdtempSync(join(tmpdir(), "plexer-workers-"));
        for (const [key, value] of Object.entries({ PLEXER_NO_WORKERS: "0", PLEXER_WORKERS: "2" })) {
            const prior = process.env[key];
            process.env[key] = value;
            t.after(() => {
                if (prior === undefined) delete process.env[key];
                else process.env[key] = prior;
            });
        }
        t.after(() => rmSync(root, { recursive: true, force: true }));
        const write = (rel, content) => {
            const abs = join(root, rel);
            writeFileSync(abs, content);
            const { size, mtimeMs } = statSync(abs);
            return { abs, rel, size, mtimeMs };
        };
        const forked = t.mock.method(childProcess, "fork");
        syncBuiltinESMExports();
        t.after(() => {
            forked.mock.restore();
            syncBuiltinESMExports();
        });

        const files = Array.from({ length: 66 }, (_, i) => write(`item${i}.ts`, `export function old${i}() {}\n`));
        const before = await extractSourceFiles(files, null, { casStamp: "" });
        assert.equal(forked.mock.callCount(), 2);
        assert.deepEqual(
            Object.keys(before.entries),
            files.map(({ rel }) => rel),
        );

        const edited = files
            .slice(0, 65)
            .map(({ rel }, i) =>
                write(rel, `export function fresh${i}() { return "葉"; }\n${" ".repeat(i ? 12000 : 70000)}`),
            );
        // UTF-16 with a byte order mark.
        const added = write("sample.py", Buffer.from('\ufeffdef sample():\n    return "葉"\n', "utf16le"));
        const after = await extractSourceFiles([...edited, files[65], added], new Map(Object.entries(before.entries)), {
            casStamp: "",
            trustStat: false,
        });
        assert.equal(forked.mock.callCount(), 4);
        assert.deepEqual(after.errors, []);
        assert.deepEqual([...after.clean], ["item65.ts"]);
        for (const [i, { rel }] of edited.entries())
            assert.ok(after.entries[rel].nodes.some(({ name }) => name === `fresh${i}`));
        assert.ok(after.entries["sample.py"].nodes.some(({ name }) => name === "sample"));
    });
});

describe("extraction: edge precision", () => {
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
            try {
                rmSync(dir, { recursive: true, force: true });
            } catch {
                /* ignore */
            }
        }
    });

    describe("Wave 1 Graph Precision: CHA, Global Fallbacks, Dynamic Loaders, Mount Links, Dedupe & Fixture Isolation", () => {
        it("Task 1: blocks built-in supertype CHA explosion (extends Map/Error) and concrete constructor CHA, while preserving polymorphic CHA", async () => {
            const repo = makeTempRepo("w1-cha-");
            writeFiles(repo, {
                "package.json": JSON.stringify({ name: "cha-precision", type: "module" }) + "\n",
                "src/maps.js":
                    [
                        "export class LazyScoreMap extends Map {",
                        "    get(key) { return super.get(key) ?? 0; }",
                        "}",
                        "export class CustomError extends Error {",
                        "    toString() { return 'custom'; }",
                        "}",
                    ].join("\n") + "\n",
                "src/users.js":
                    [
                        "export function lookupUser(id) {",
                        "    const cache = new Map();",
                        "    const err = new Error('boom');",
                        "    return [cache.get(id), err.toString()];",
                        "}",
                    ].join("\n") + "\n",
                "src/service.ts":
                    [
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
                (e) =>
                    e.confidence === "interface_dispatch" &&
                    (e.target.includes("LazyScoreMap.get") || e.target.includes("CustomError.toString")),
            );
            assert.equal(badBuiltinCha.length, 0, `unexpected built-in CHA edges: ${JSON.stringify(badBuiltinCha)}`);

            // 2. Polymorphic parameter dispatch (n: Notifier -> EmailNotifier.send / BaseNotifier.send) MUST still work
            const polyCha = graph.edges.filter(
                (e) =>
                    e.source === "src/service.ts#dispatchPolymorphic" &&
                    e.confidence === "interface_dispatch" &&
                    e.target.endsWith(".send"),
            );
            assert.ok(
                polyCha.some((e) => e.target === "src/service.ts#EmailNotifier.send"),
                `expected polymorphic CHA to EmailNotifier.send, got ${JSON.stringify(polyCha)}`,
            );

            // 3. Concrete constructor receiver (const local = new BaseNotifier(); local.send(); new BaseNotifier().send())
            //    must call BaseNotifier.send directly without CHA fan-out to EmailNotifier.send
            const concreteCalls = graph.edges.filter(
                (e) => e.source === "src/service.ts#dispatchConcrete" && e.relation === "calls",
            );
            assert.ok(
                concreteCalls.some((e) => e.target === "src/service.ts#BaseNotifier.send"),
                "concrete constructor call should resolve to BaseNotifier.send",
            );
            assert.equal(
                concreteCalls.some(
                    (e) => e.target === "src/service.ts#EmailNotifier.send" && e.confidence === "interface_dispatch",
                ),
                false,
                `concrete new BaseNotifier() must not fan out CHA to EmailNotifier.send: ${JSON.stringify(concreteCalls)}`,
            );
        });

        it("Task 2: restricts cross-file inferred fallbacks to exported same-workspace symbols and blocks src -> bench/test/fixtures", () => {
            const nodes = [
                { id: "src/app.js", path: "src/app.js", kind: "file", name: "app.js", exported: true },
                { id: "src/app.js#runApp", path: "src/app.js", kind: "function", name: "runApp", exported: true },
                { id: "src/private.js", path: "src/private.js", kind: "file", name: "private.js", exported: true },
                {
                    id: "src/private.js#secretHelper",
                    path: "src/private.js",
                    kind: "function",
                    name: "secretHelper",
                    exported: false,
                },
                { id: "src/public.js", path: "src/public.js", kind: "file", name: "public.js", exported: true },
                {
                    id: "src/public.js#sharedExportedHelper",
                    path: "src/public.js",
                    kind: "function",
                    name: "sharedExportedHelper",
                    exported: true,
                },
                { id: "bench/corpus.js", path: "bench/corpus.js", kind: "file", name: "corpus.js", exported: true },
                {
                    id: "bench/corpus.js#buildCorpus.write",
                    path: "bench/corpus.js",
                    kind: "function",
                    name: "write",
                    exported: false,
                },
                {
                    id: "bench/corpus.js#benchOnlyExport",
                    path: "bench/corpus.js",
                    kind: "function",
                    name: "benchOnlyExport",
                    exported: true,
                },
                {
                    id: "test/helper.test.js",
                    path: "test/helper.test.js",
                    kind: "file",
                    name: "helper.test.js",
                    exported: true,
                },
                {
                    id: "test/helper.test.js#testOnlyExport",
                    path: "test/helper.test.js",
                    kind: "function",
                    name: "testOnlyExport",
                    exported: true,
                },
            ];
            const rawEdges = [
                {
                    source: "src/app.js#runApp",
                    relation: "calls",
                    name: "secretHelper",
                    viaMember: false,
                    file: "src/app.js",
                },
                { source: "src/app.js#runApp", relation: "calls", name: "write", viaMember: false, file: "src/app.js" },
                {
                    source: "src/app.js#runApp",
                    relation: "calls",
                    name: "benchOnlyExport",
                    viaMember: false,
                    file: "src/app.js",
                },
                {
                    source: "src/app.js#runApp",
                    relation: "calls",
                    name: "testOnlyExport",
                    viaMember: false,
                    file: "src/app.js",
                },
                {
                    source: "src/app.js#runApp",
                    relation: "calls",
                    name: "sharedExportedHelper",
                    viaMember: false,
                    file: "src/app.js",
                },
            ];
            const edges = resolveEdges(nodes, rawEdges, {});
            const targets = new Set(edges.filter((e) => e.source === "src/app.js#runApp").map((e) => e.target));

            assert.equal(
                targets.has("src/private.js#secretHelper"),
                false,
                "non-exported cross-file symbol must not resolve via inferred fallback",
            );
            assert.equal(
                targets.has("bench/corpus.js#buildCorpus.write"),
                false,
                "nested inner bench helper must not resolve from src/",
            );
            assert.equal(
                targets.has("bench/corpus.js#benchOnlyExport"),
                false,
                "bench/ export must not resolve from src/",
            );
            assert.equal(
                targets.has("test/helper.test.js#testOnlyExport"),
                false,
                "test/ export must not resolve from src/",
            );
            assert.equal(
                targets.has("src/public.js#sharedExportedHelper"),
                true,
                "exported same-workspace symbol should resolve",
            );
        });

        it("Task 3: ignores monkeypatch assignments inside function bodies while preserving exports/prototype/this, and extracts JS & Python dynamic_load edges", async () => {
            const repo = makeTempRepo("w1-dyn-");
            writeFiles(repo, {
                "package.json": JSON.stringify({ name: "dyn-loaders", type: "module" }) + "\n",
                "src/bridge.js":
                    [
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
                "src/loader.js":
                    [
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
                "pkg/loader.py":
                    [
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
            assert.ok(
                jsDynTargets.has("src/worker.js"),
                `expected dynamic_load to src/worker.js, got ${[...jsDynTargets]}`,
            );
            assert.ok(
                jsDynTargets.has("src/plugins/tax_plugin.js"),
                `expected template-prefix dynamic_load to src/plugins/tax_plugin.js, got ${[...jsDynTargets]}`,
            );
            assert.ok(
                jsDynTargets.has("src/plugins/fee_plugin.js"),
                `expected template-prefix dynamic_load to src/plugins/fee_plugin.js, got ${[...jsDynTargets]}`,
            );

            // Python dynamic_load edges (importlib.import_module + __import__ + f-string/concat prefix)
            const pyDynTargets = new Set(
                graph.edges
                    .filter((e) => e.source === "pkg/loader.py" && e.relation === "dynamic_load")
                    .map((e) => e.target),
            );
            assert.ok(
                pyDynTargets.has("pkg/static_mod.py"),
                `expected py dynamic_load to pkg/static_mod.py, got ${[...pyDynTargets]}`,
            );
            assert.ok(
                pyDynTargets.has("pkg/dunder_mod.py"),
                `expected py dynamic_load to pkg/dunder_mod.py, got ${[...pyDynTargets]}`,
            );
            assert.ok(
                pyDynTargets.has("pkg/plugins/alpha.py"),
                `expected py prefix dynamic_load to pkg/plugins/alpha.py, got ${[...pyDynTargets]}`,
            );
            assert.ok(
                pyDynTargets.has("pkg/plugins/beta.py"),
                `expected py prefix dynamic_load to pkg/plugins/beta.py, got ${[...pyDynTargets]}`,
            );
        });

        it("Task 4: extracts HTML data-*/#id mount_link edges, deduplicates artifact edges by precedence, and exposes unified integrity helpers", async () => {
            const repo = makeTempRepo("w1-art-");
            writeFiles(repo, {
                "package.json":
                    JSON.stringify(
                        {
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
                        },
                        null,
                        2,
                    ) + "\n",
                "plugin.json":
                    JSON.stringify(
                        {
                            name: "web-mount-demo",
                            logo: "assets/logo.svg",
                        },
                        null,
                        2,
                    ) + "\n",
                "assets/logo.svg": "<svg></svg>\n",
                "README.md": "# Demo\nSee [Missing](docs/missing.md) and ![Logo](assets/logo.svg).\n",
                "scripts/used.js": "console.log('used');\n",
                "scripts/orphan.js": "console.log('orphan');\n",
                "src/index.js": "export const ready = true;\n",
                "web/index.html":
                    [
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
                "src/widget.js":
                    [
                        "export function mountWidget(rootEl) {",
                        "    const locale = rootEl.dataset.locale;",
                        "    return { locale };",
                        "}",
                    ].join("\n") + "\n",
                "src/theme.js":
                    [
                        "export function initTheme() {",
                        '    const node = document.querySelector("[data-widget-theme]");',
                        '    const root = document.getElementById("widget-root");',
                        "    return [node, root];",
                        "}",
                    ].join("\n") + "\n",
                "src/test-only-attr.js":
                    ["export function grabTestId() {", '    return document.querySelector("[data-testid]");', "}"].join(
                        "\n",
                    ) + "\n",
                "pyproject.toml":
                    ["[project]", 'name = "demo-py"', 'dependencies = ["requests>=2.31", "pydantic==2.5"]'].join("\n") +
                    "\n",
                "Cargo.toml": ["[package]", 'name = "demo-rs"', "[dependencies]", 'serde = "1.0"'].join("\n") + "\n",
                "go.mod":
                    [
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
                graph.edges.some(
                    (e) => e.source === "web/index.html" && e.target === "src/widget.js" && e.relation === "asset_link",
                ),
                "existing HTML script asset_link should be preserved",
            );

            // 2. Artifact edge deduplication precedence: manifest_link > workflow_link > doc_link > asset_link
            assert.ok(
                ARTIFACT_RELATION_PRECEDENCE.manifest_link > ARTIFACT_RELATION_PRECEDENCE.workflow_link &&
                    ARTIFACT_RELATION_PRECEDENCE.workflow_link > ARTIFACT_RELATION_PRECEDENCE.doc_link &&
                    ARTIFACT_RELATION_PRECEDENCE.doc_link > ARTIFACT_RELATION_PRECEDENCE.asset_link,
            );
            const pluginLogoEdges = graph.edges.filter(
                (e) => e.source === "plugin.json" && e.target === "assets/logo.svg",
            );
            assert.equal(
                pluginLogoEdges.length,
                1,
                `expected deduplicated single edge for plugin.json -> assets/logo.svg, got ${JSON.stringify(pluginLogoEdges)}`,
            );
            assert.equal(pluginLogoEdges[0].relation, "manifest_link");

            // 3. Unified Wave 4 inspection helpers
            const linkReport = inspectArtifactLinks(repo, graph);
            assert.ok(
                linkReport.brokenByRelation.doc_link.some(
                    (e) => e.source === "README.md" && e.target === "docs/missing.md",
                ),
            );
            assert.ok(linkReport.byRelation.mount_link.length >= 2);
            assert.equal(linkReport.summary.broken, linkReport.broken.length);

            const depReport = inspectManifestDependencies(repo);
            assert.ok(depReport.allDeclared.has("commander"));
            assert.ok(depReport.allDeclared.has("eslint"));
            assert.ok(depReport.allDeclared.has("requests"));
            assert.ok(depReport.allDeclared.has("pydantic"));
            assert.ok(depReport.allDeclared.has("serde"));
            assert.ok(depReport.allDeclared.has("github.com/pkg/errors"));
            assert.equal(
                depReport.allDeclared.has("golang.org/x/sys"),
                false,
                "indirect go.mod deps should be excluded",
            );

            const scriptReport = inspectRepoScripts(repo, graph);
            assert.ok(scriptReport.scriptFiles.some((s) => s.path === "scripts/used.js" && s.referenced));
            assert.ok(scriptReport.orphanScripts.includes("scripts/orphan.js"));
            assert.equal(scriptReport.orphanScripts.includes("scripts/used.js"), false);
            assert.ok(
                scriptReport.packageScripts.some((s) => s.name === "build" && s.command.includes("scripts/used.js")),
            );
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
            assert.deepEqual(
                built.languages,
                ["javascript"],
                `fixture languages must not pollute root repo: ${JSON.stringify(built.languages)}`,
            );
            const graph = loadBuiltGraph(repo);
            assert.ok(graph.nodes.some((n) => n.path === "src/core.js"));
            assert.equal(
                graph.nodes.some((n) => n.path?.includes("fixtures/")),
                false,
            );
            assert.equal(
                graph.nodes.some((n) => n.path?.startsWith("nested-marked/")),
                false,
            );

            // Explicit opt-in includes fixture files
            const optedIn = listRepoFiles(repo, { includeFixtures: true });
            assert.ok(optedIn.fileSet.has("bench/fixtures/rust-case/src/lib.rs"));
            assert.ok(optedIn.fileSet.has("test/fixtures/py-case/app.py"));
            assert.ok(optedIn.fileSet.has("nested-marked/demo.go"));

            const scopedSources = listSourceFiles(
                repo,
                join(repo, "plexer"),
                null,
                new Set(["bench/fixtures/rust-case"]),
            );
            assert.ok(scopedSources.some((p) => p.endsWith("bench/fixtures/rust-case/src/lib.rs")));

            // Direct artifact extraction also respects fixture exclusion by default
            const art = extractAndResolveArtifactLinks(repo, graph.nodes, {});
            assert.equal(
                art.nodes.some((n) => n.path?.includes("fixtures/")),
                false,
            );
        });

        it("GS-026..028 & GS-011: accurate TS/CJS export flags and linear quote stripping", async () => {
            const repo = mkdtempSync(join(tmpdir(), "plexer-reg-exports-"));
            try {
                mkdirSync(join(repo, "src"), { recursive: true });
                writeFileSync(
                    join(repo, "src/anon.ts"),
                    "export default class {\n  helper() { return 1; }\n  run() { return 2; }\n}\n",
                    "utf8",
                );
                writeFileSync(
                    join(repo, "src/cjs.js"),
                    "function foo() {}\nfunction bar() {}\nmodule.exports = { foo, bar };\n",
                    "utf8",
                );
                writeFileSync(
                    join(repo, "src/re.ts"),
                    "function localFn() {}\nconst localConst = 1;\nexport { localFn, localConst };\n",
                    "utf8",
                );
                await buildGraph(repo, { noGitignore: true, noIgnore: true, quiet: true });
                const g = loadGraphCached(join(repo, "plexer"));
                const syms = (p) =>
                    Object.fromEntries(
                        g.nodes.filter((n) => n.path === p && n.kind !== "file").map((n) => [n.name, n]),
                    );

                const anon = syms("src/anon.ts");
                assert.equal(anon.default?.exported, true);
                assert.equal(anon.default?.defaultExport, true);
                assert.notEqual(
                    anon.helper?.defaultExport,
                    true,
                    "anonymous default class methods must not inherit defaultExport",
                );
                assert.notEqual(anon.run?.defaultExport, true);

                const cjs = syms("src/cjs.js");
                assert.equal(cjs.foo?.exported, true);
                assert.equal(cjs.bar?.exported, true);
                assert.notEqual(
                    cjs.foo?.defaultExport,
                    true,
                    "module.exports object keys are named exports, not defaultExport",
                );
                assert.notEqual(cjs.bar?.defaultExport, true);

                const re = syms("src/re.ts");
                assert.equal(re.localFn?.exported, true);
                assert.equal(re.localConst?.exported, true);
            } finally {
                closeSqliteStores(join(repo, "plexer"));
                rmSync(repo, { recursive: true, force: true });
            }

            // GS-011: quote-stripping regex of `callers` must not suffer Fibonacci backtracking
            const adversarial = `"${"\\".repeat(20)}${"a".repeat(40)}`;
            const t0 = performance.now();
            adversarial.replace(/(["'`])(?:\\.|(?!\1|\\).)*\1/g, "$1$1");
            assert.ok(performance.now() - t0 < 200, "quote stripping must stay linear on unterminated input");
        });
    });
});
