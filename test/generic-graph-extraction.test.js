import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { buildGraph } from "../src/graph/build.js";
import { loadGraphCached } from "../src/context/graph-store.js";
import { closeSqliteStores } from "../src/storage/sqlite-store.js";
import { FILE_NODE_KINDS, NON_CODE_FILE_NODE_KINDS, isSecretFile, isMinifiedBundle } from "../src/util/fs.js";
import { listRepoFiles } from "../src/graph/source-files.js";
import { detectActiveAdapters } from "../src/graph/adapters.js";
import { loadAskMarkdownDocs } from "../src/ask/docs-md.js";
import { classifyZone, createZoneClassifier } from "../src/health/zones.js";
import { collectDynamicLoaderDirs, isDynamicLoaderChild } from "../src/health/graph-topology.js";

function makeTempRepo(label) {
    return mkdtempSync(join(tmpdir(), `plexer-generic-${label}-`));
}

function writeFiles(root, files) {
    for (const [rel, body] of Object.entries(files)) {
        const abs = join(root, rel);
        mkdirSync(dirname(abs), { recursive: true });
        if (Buffer.isBuffer(body))
            writeFileSync(abs, body);
        else
            writeFileSync(abs, body, "utf8");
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

        assert.equal(isSecretFile(".env"), true);
        assert.equal(isSecretFile(".env.local"), true);
        assert.equal(isSecretFile(".env.prod.local"), true);
        assert.equal(isSecretFile("certs/private.key"), true);
        assert.equal(isSecretFile("certs/server.pem"), true);
        assert.equal(isSecretFile("keys/id_rsa"), true);
        assert.equal(isSecretFile(".env.example"), false);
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

        // ask/docs-md indexes .md and .mdx across all non-ignored dirs
        const { mdNodes } = loadAskMarkdownDocs(root, true);
        assert.equal(mdNodes.some((n) => n.path === "README.md"), true);
        assert.equal(mdNodes.some((n) => n.path === "docs/nested/guide.mdx"), true);
        assert.equal(mdNodes.some((n) => n.path === "secret_dir/notes.md"), false);
    }
    finally {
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
        for (const removed of ["CHANGELOG.md", "web/styles.css", ".editorconfig", "data/notes.txt", "assets/icon.png"]) {
            assert.equal(graph2.nodes.some((n) => n.id === removed), false, `stale node ${removed} must be purged`);
        }
        assert.equal(graph2.nodes.some((n) => n.id === "README.md" && n.kind === "doc"), true);
        assert.equal(graph2.nodes.some((n) => n.id === "web/page.html" && n.kind === "web"), true);
    }
    finally {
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
            "tsconfig.json": JSON.stringify({
                extends: "./tsconfig.base.json",
                compilerOptions: {
                    paths: { "@utils/*": ["${configDir}/src/utils/*"] },
                },
                include: ["${configDir}/src/index.ts"],
                files: ["src/browser.ts"],
            }, null, 2) + "\n",
            "package.json": JSON.stringify({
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
            }, null, 2) + "\n",
            "renovate.json": JSON.stringify({
                $schema: "https://docs.renovatebot.com/renovate-schema.json",
                extends: ["local>config/version.json"],
                customManagers: [{ fileMatch: ["config/version.json"] }],
            }, null, 2) + "\n",
            "vercel.json": JSON.stringify({
                outputDirectory: "./web",
                builds: [{ src: "web/index.html", use: "@vercel/static" }],
            }, null, 2) + "\n",
            "netlify.toml": [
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
            "fly.toml": [
                'app = "demo-fly"',
                "[build]",
                '  dockerfile = "docker/Dockerfile.web"',
            ].join("\n") + "\n",
            "pipeline.yml": [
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
    }
    finally {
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
            "src/sub/consumer.ts": [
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

        assert.ok(findEdge(graph, "src/sub/consumer.ts", "imports", "src/sub/types.d.ts"), "triple-slash reference path");
        assert.ok(findEdge(graph, "src/sub/consumer.ts", "imports", "src/index.ts"), 'import ".." and new URL("../index.ts")');
        assert.ok(findEdge(graph, "src/sub/consumer.ts", "imports", "src/sub/index.ts"), 'import "."');
        assert.ok(findEdge(graph, "src/sub/consumer.ts", "imports", "packages/lib/src/index.ts"), "pkg.main dist/ -> src/ fallback");
        assert.ok(findEdge(graph, "src/sub/consumer.ts", "imports", "src/sub/worker.ts"), "require.resolve / new Worker");
        assert.ok(findEdge(graph, "src/sub/consumer.ts", "imports", "src/sub/shared-worker.ts"), "import.meta.resolve / new SharedWorker");
        assert.equal(findEdge(graph, "src/sub/consumer.ts", "asset_link", "src/sub/plugins")?.broken, false, "import.meta.glob / require.context dir");
        assert.equal(findEdge(graph, "src/sub/consumer.ts", "asset_link", "src/sub/theme.css")?.broken, false, "CSS ?raw import -> asset_link");
        assert.equal(findEdge(graph, "src/sub/consumer.ts", "asset_link", "src/sub/logo.svg")?.broken, false, "SVG ?url import -> asset_link");
        assert.equal(findEdge(graph, "src/sub/consumer.ts", "manifest_link", "src/sub/data.json")?.broken, false, "JSON import -> manifest_link");
    }
    finally {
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
            "styles/main.scss": [
                '@use "./vars";',
                '@forward "./mixins";',
                '.banner { background: url("../assets/hero.png"); }',
            ].join("\n") + "\n",
            "web/other.html": "<html><body>Other</body></html>\n",
            "web/app.js": "export const v = 1;\n",
            "web/index.html": [
                "<html>",
                '<head><link rel="stylesheet" href="../styles/main.scss"></head>',
                "<body>",
                '  <img src="../assets/hero.png">',
                '  <video><source src="../assets/clip.mp4"></video>',
                '  <a href="./other.html">Other</a>',
                '  <script src="./app.js"></script>',
                "</body></html>",
            ].join("\n") + "\n",
            "src/Card.vue": [
                "<template>",
                '  <div><img src="../assets/hero.png" /><video src="../assets/clip.mp4"></video><a href="../web/other.html">More</a></div>',
                "</template>",
                "<script>export default {};</script>",
                "<style>",
                '  .card { background-image: url("../assets/hero.png"); }',
                "</style>",
            ].join("\n") + "\n",
            "src/Widget.tsx": "export function Widget() { return null; }\n",
            "docs/intro.mdx": [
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
            "docs/manual.rst": [
                "Manual",
                "======",
                ".. include:: inc.rst",
                ".. literalinclude:: ../web/app.js",
                "See :doc:`inc`.",
            ].join("\n") + "\n",
            "docs/guide.adoc": [
                "= Guide",
                "include::inc.rst[]",
                "See xref:manual.rst[Manual].",
            ].join("\n") + "\n",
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
    }
    finally {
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
            "svc/main.go": [
                "package svc",
                "",
                "func runZeroImport() int {",
                "    return localHelper()",
                "}",
            ].join("\n") + "\n",
            "svc/embed.go": [
                "package svc",
                'import _ "embed"',
                'import "example.com/shared"',
                "//go:embed templates/*",
                "var tplFS string",
                "func useShared() int { return shared.SharedHelper() }",
            ].join("\n") + "\n",

            // Rust: custom [lib] path, [[bin]], examples, tests, nested inline mod, include!(r#"..."#)
            "rustpkg/Cargo.toml": [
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
            "rustpkg/src/custom_lib.rs": [
                "pub mod inner {",
                "    pub mod leaf;",
                "}",
                'include!(r#"generated.rs"#);',
                "pub fn lib_entry() -> i32 { inner::leaf::leaf_fn() + gen_val() }",
            ].join("\n") + "\n",
            "rustpkg/src/cli_main.rs": "use rustpkg::lib_entry;\nfn main() { let _ = lib_entry(); }\n",
            "rustpkg/examples/demo.rs": "use rustpkg::lib_entry;\nfn main() { let _ = lib_entry(); }\n",

            // Python: importlib, __import__, star re-export, PEP 420 namespace, pyproject uv/poetry
            "pyproject.toml": [
                "[tool.poetry.dependencies]",
                'mylib = { path = "pylib" }',
                "[tool.uv.sources]",
                'mylib = { path = "pylib" }',
            ].join("\n") + "\n",
            "pylib/mylib/__init__.py": "from .sub import *\n",
            "pylib/mylib/sub.py": "def star_fn():\n    return 1\n",
            "pylib/mylib/dyn.py": "def dyn_fn():\n    return 2\n",
            "ns_pkg/part.py": "def ns_fn():\n    return 3\n",
            "app.py": [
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
        assert.ok(findEdge(graph, "svc/main.go#runZeroImport", "calls", "svc/helper.go#localHelper"), "0-import Go file resolves same-package sibling call");
        assert.ok(findEdge(graph, "svc/embed.go", "imports", "shared/util.go"), "go.work resolves cross-module Go import");
        assert.equal(findEdge(graph, "svc/embed.go", "asset_link", "svc/templates")?.broken, false, "//go:embed dir glob resolves to directory");
        assert.equal(findEdge(graph, "go.work", "manifest_link", "svc/go.mod")?.broken, false, "go.work manifest_link -> svc/go.mod");
        assert.equal(findEdge(graph, "go.work", "manifest_link", "shared/go.mod")?.broken, false, "go.work manifest_link -> shared/go.mod");

        // Rust checks
        assert.ok(findEdge(graph, "rustpkg/src/custom_lib.rs", "imports", "rustpkg/src/inner/leaf.rs"), "inline mod inner { mod leaf; } resolves nested path");
        assert.ok(findEdge(graph, "rustpkg/src/custom_lib.rs", "imports", "rustpkg/src/generated.rs"), 'include!(r#"generated.rs"#) resolves');
        assert.ok(findEdge(graph, "rustpkg/src/cli_main.rs", "imports", "rustpkg/src/custom_lib.rs"), "[[bin]] imports custom [lib] path");
        assert.ok(findEdge(graph, "rustpkg/examples/demo.rs", "imports", "rustpkg/src/custom_lib.rs"), "examples/*.rs imports custom [lib] path");

        // Python checks
        assert.ok(findEdge(graph, "app.py#run_py", "calls", "pylib/mylib/sub.py#star_fn"), "from .sub import * re-export resolves via pyproject path dep");
        assert.ok(findEdge(graph, "app.py", "imports", "pylib/mylib/dyn.py"), "importlib.import_module literal resolves");
        assert.ok(findEdge(graph, "app.py", "imports", "ns_pkg/part.py"), "PEP 420 namespace package import resolves");
    }
    finally {
        closeSqliteStores();
        rmSync(root, { recursive: true, force: true });
    }
});

test("7. C/C++ angle includes + CMakeLists, SQL/GraphQL/HCL/Bash breadth, expanded CI workflows, and Code I/O -> health topology", async () => {
    const root = makeTempRepo("breadth-workflows-io");
    try {
        writeFiles(root, {
            // C/C++ + CMakeLists.txt
            "CMakeLists.txt": [
                "cmake_minimum_required(VERSION 3.20)",
                "add_subdirectory(sub)",
                "include_directories(custom_inc)",
                "add_executable(app src/main.cpp)",
            ].join("\n") + "\n",
            "sub/CMakeLists.txt": "add_library(sublib lib.cpp)\n",
            "sub/lib.cpp": "int sub_fn() { return 1; }\n",
            "custom_inc/engine.hpp": "int run_engine();\n",
            "src/main.cpp": '#include <engine.hpp>\nint main() { return run_engine(); }\n',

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
            ".github/workflows/main.yml": "name: main\non: [push]\njobs:\n  t:\n    steps:\n      - run: bash .github/scripts/nested/task.sh\n",
            ".gitlab/ci/base.yml": "lint:\n  script:\n    - bash scripts/parent.sh\n",
            ".gitlab-ci.yml": "include:\n  - local: '.gitlab/ci/base.yml'\n",
            "azure-pipelines.yml": "steps:\n  - template: .github/workflows/main.yml\n",
            ".buildkite/pipeline.yml": "steps:\n  - command: bash scripts/parent.sh\n",
            ".pre-commit-config.yaml": "repos:\n  - repo: local\n    hooks:\n      - id: p\n        entry: bash scripts/parent.sh\n",

            // Cross-language Code I/O & directory loader consumed by health/graph-topology
            "data/cfg.json": '{"k":1}\n',
            "plugins/p1.js": "export const p1 = 1;\n",
            "src/loader.js": [
                'import { promises as fs } from "node:fs";',
                'import { readdirSync } from "node:fs";',
                "export async function loadAll() {",
                '    const cfg = await fs.readFile("data/cfg.json", "utf8");',
                '    const list = readdirSync("plugins");',
                "    return [cfg, list];",
                "}",
            ].join("\n") + "\n",
            "src/reader.py": 'from pathlib import Path\ndef read_cfg():\n    return Path("data/cfg.json").read_text()\n',
            "src/reader.go": 'package main\nimport "os"\nfunc readCfg() { _, _ = os.ReadFile("data/cfg.json") }\n',
            "src/reader.rb": 'def read_cfg\n  File.read("data/cfg.json")\nend\n',
            "src/reader.php": '<?php\nfunction read_cfg() { return file_get_contents("data/cfg.json"); }\n',
        });

        await buildGraph(root);
        const graph = loadGraphCached(join(root, "plexer"));
        assert.ok(graph);

        // C/C++ + CMake
        assert.ok(findEdge(graph, "src/main.cpp", "imports", "custom_inc/engine.hpp"), "#include <engine.hpp> resolved via CMake include_directories");
        assert.equal(findEdge(graph, "CMakeLists.txt", "manifest_link", "sub/CMakeLists.txt")?.broken, false);
        assert.equal(findEdge(graph, "CMakeLists.txt", "manifest_link", "src/main.cpp")?.broken, false);
        assert.equal(findEdge(graph, "sub/CMakeLists.txt", "manifest_link", "sub/lib.cpp")?.broken, false);

        // SQL, GraphQL, HCL, Bash
        assert.ok(findEdge(graph, "db/report.sql", "imports", "db/base.sql"));
        assert.ok(findEdge(graph, "gql/user.graphql", "imports", "gql/base.graphql"));
        assert.equal(findEdge(graph, "infra/main.tf", "asset_link", "infra/user_data.sh")?.broken, false);
        assert.ok(findEdge(graph, "scripts/parent.sh", "imports", "scripts/child.sh"));

        // Workflows
        assert.equal(findEdge(graph, ".github/workflows/main.yml", "workflow_link", ".github/scripts/nested/task.sh")?.broken, false);
        assert.equal(findEdge(graph, ".gitlab-ci.yml", "workflow_link", ".gitlab/ci/base.yml")?.broken, false);
        assert.equal(findEdge(graph, ".gitlab/ci/base.yml", "workflow_link", "scripts/parent.sh")?.broken, false);
        assert.equal(findEdge(graph, "azure-pipelines.yml", "workflow_link", ".github/workflows/main.yml")?.broken, false);
        assert.equal(findEdge(graph, ".buildkite/pipeline.yml", "workflow_link", "scripts/parent.sh")?.broken, false);
        assert.equal(findEdge(graph, ".pre-commit-config.yaml", "workflow_link", "scripts/parent.sh")?.broken, false);

        // Cross-language Code I/O
        assert.equal(findEdge(graph, "src/loader.js", "asset_link", "data/cfg.json")?.broken, false);
        assert.equal(findEdge(graph, "src/loader.js", "asset_link", "plugins")?.broken, false);
        assert.equal(findEdge(graph, "src/reader.py", "asset_link", "data/cfg.json")?.broken, false);
        assert.equal(findEdge(graph, "src/reader.go", "asset_link", "data/cfg.json")?.broken, false);
        assert.equal(findEdge(graph, "src/reader.rb", "asset_link", "data/cfg.json")?.broken, false);
        assert.equal(findEdge(graph, "src/reader.php", "asset_link", "data/cfg.json")?.broken, false);

        // Health topology consumes graph directory-loader edges directly (without re-reading source files!)
        const fileNodes = graph.nodes.filter((n) => n.kind === "file");
        const loaderInfo = collectDynamicLoaderDirs(fileNodes, () => null, { graph });
        assert.equal(
            isDynamicLoaderChild("plugins/p1.js", loaderInfo),
            true,
            "plugins/p1.js inside dynamically loaded directory must be recognized directly from graph edges",
        );
    }
    finally {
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
        const plainClassify = createZoneClassifier({}, plainRoot);
        assert.equal(plainClassify("Packages/core/index.ts"), "production", "Packages/ is production in plain TS repo");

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
        const robloxClassify = createZoneClassifier({}, robloxRoot);
        assert.equal(robloxClassify("Packages/Signal/init.luau"), "vendor", "Packages/ is vendor in Roblox repo");
        assert.equal(classifyZone("Packages/Signal/init.luau"), "vendor", "standalone .luau Packages/ classifies as vendor");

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
    }
    finally {
        closeSqliteStores();
        rmSync(plainRoot, { recursive: true, force: true });
        rmSync(robloxRoot, { recursive: true, force: true });
        rmSync(aiRoot, { recursive: true, force: true });
    }
});
