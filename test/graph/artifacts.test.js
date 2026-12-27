import test, { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, parse, resolve } from "node:path";
import { execFileSync } from "node:child_process";
import { buildGraph } from "../../src/graph/build.js";
import { checkGraph } from "../../src/graph/check.js";
import { isClean, probeDrift } from "../../src/graph/fingerprint.js";
import { writeCards } from "../../src/graph/cards.js";
import { artifactLinksForTarget, edgeWalk } from "../../src/graph/traverse.js";
import { findCallers, formatCallers } from "../../src/graph/callers.js";
import { blastRadius } from "../../src/blast/blast.js";
import { markdownReport, textReport } from "../../src/blast/render.js";
import { invalidateGraphCaches, loadGraphCached, readWiring } from "../../src/context/graph-store.js";
import { resolveSymbol } from "../../src/context/symbol-query.js";
import { isArtifactNode, WALK_RELATIONS, NON_SCHEMA_ARTIFACT_LINK_RELATIONS } from "../../src/util/graph-types.js";
import { closeSqliteStores } from "../../src/storage/sqlite-store.js";
import { fileReader } from "../../src/util/spans.js";
import { pointersFor, rankPlaces } from "../helpers/rank.js";
import { reachable } from "../../src/util/languages.js";
import { discoverManifestMounts } from "../../src/graph/manifest-mounts.js";
import { runHealthScan } from "../../src/health/index.js";
import { walkDir } from "../../src/util/fs.js";
import { readWalkConfig } from "../../src/graph/walk-config.js";
import { contextDirFor } from "../../src/util/paths.js";
import { computeSubsystemCommunities } from "../../src/graph/communities.js";
import { buildRepoMap, formatRepoMap } from "../../src/graph/map.js";
import { findRepoRoot, isBoundaryDir, nearestPlexerRoot } from "../../src/graph/root.js";
import { findNearestRepoAncestor } from "../../src/hooks/agy/workspace-paths.js";
import { writeFiles } from "../helpers/fixture.js";
import { makeTrackedTempDir } from "../helpers/git-fixture.js";

describe("artifacts: cross-artifact links", () => {
    function makeTempRepo(prefix) {
        return mkdtempSync(join(tmpdir(), `plexer-art-${prefix}-`));
    }

    function writeFiles(root, files) {
        for (const [rel, content] of Object.entries(files)) {
            const abs = join(root, rel);
            mkdirSync(join(abs, ".."), { recursive: true });
            writeFileSync(abs, content, "utf8");
        }
    }

    function bumpMtime(filePath, deltaMs = 5000) {
        const t = new Date(Date.now() + deltaMs);
        utimesSync(filePath, t, t);
    }

    test("schema constants strictly segregate artifact link relations from WALK_RELATIONS", () => {
        for (const rel of ["doc_link", "manifest_link", "workflow_link", "asset_link"]) {
            assert.equal(WALK_RELATIONS.has(rel), false, `${rel} must NOT be in WALK_RELATIONS`);
            assert.equal(
                NON_SCHEMA_ARTIFACT_LINK_RELATIONS.has(rel),
                true,
                `${rel} must be in NON_SCHEMA_ARTIFACT_LINK_RELATIONS`,
            );
        }
    });

    test("markdown docs: relative links, backtick paths, line bounds, symbols, and false-positive guards", async () => {
        const root = makeTempRepo("md");
        try {
            writeFiles(root, {
                "src/core.js":
                    [
                        "export function computeChecksum(input) {",
                        "    return String(input).length;",
                        "}",
                        "export function helperFn() {",
                        "    return computeChecksum('ok');",
                        "}",
                    ].join("\n") + "\n",
                "docs/guide.md": "# Guide\n\nSee [core](../src/core.js) and [missing](../src/gone.js).\n",
                "README.md":
                    [
                        "# Project",
                        "",
                        "Entry point: [Core](src/core.js#L1-L3) and [Guide](./docs/guide.md).",
                        "Broken markdown link: [Missing](./docs/missing.md).",
                        "Valid backtick path: `src/core.js` and `src/core.js:L1-L6` and `src/core.js:computeChecksum`.",
                        "Broken line range: `src/core.js:L1-L999`.",
                        "Broken real-prefix path: `src/does-not-exist.js`.",
                        "Unique symbol mention: call `computeChecksum()` to hash.",
                        "Ignore URLs: [site](https://example.com/foo), `https://example.com/src/fake.js`, [mail](mailto:a@b.com), [anchor](#section).",
                        "Ignore placeholders & non-existent prefixes: `foo/bar.js`, `src/<name>.js`, `src/*.js`, `@scope/pkg`, `--verbose`, `application/json`.",
                        "```js",
                        "// Fenced code block must be ignored:",
                        "const fake = 'src/never-in-code-fence.js';",
                        "```",
                    ].join("\n") + "\n",
                "skills/deploy/SKILL.md":
                    [
                        "---",
                        "name: deploy",
                        "---",
                        "# Deploy Skill",
                        "Uses `src/core.js` and [reference](./references/notes.md).",
                    ].join("\n") + "\n",
                "skills/deploy/references/notes.md": "# Notes\nSee `src/core.js`.\n",
            });

            await buildGraph(root, { exportWiring: true });
            const outDir = join(root, "plexer");
            const graph = loadGraphCached(outDir);
            assert.ok(graph);

            const docNodes = graph.nodes.filter((n) => n.kind === "doc");
            const docIds = new Set(docNodes.map((n) => n.id));
            assert.ok(docIds.has("README.md"));
            assert.ok(docIds.has("docs/guide.md"));
            assert.ok(docIds.has("skills/deploy/SKILL.md"));
            assert.ok(docIds.has("skills/deploy/references/notes.md"));
            assert.ok(docNodes.every((n) => isArtifactNode(n)));

            const readmeEdges = graph.edges.filter((e) => e.source === "README.md" && e.relation === "doc_link");
            const byTarget = new Map(readmeEdges.map((e) => [e.target, e]));

            // Valid doc link to guide.md
            assert.equal(byTarget.get("docs/guide.md")?.broken, false);
            assert.equal(byTarget.get("docs/guide.md")?.refKind, "md_link");

            // Broken relative markdown link
            assert.equal(byTarget.get("docs/missing.md")?.broken, true);
            assert.equal(byTarget.get("docs/missing.md")?.reason, "missing_target");

            // Broken backtick path under existing `src/` prefix
            assert.equal(byTarget.get("src/does-not-exist.js")?.broken, true);
            assert.equal(byTarget.get("src/does-not-exist.js")?.reason, "missing_target");
            assert.equal(byTarget.get("src/does-not-exist.js")?.refKind, "md_path");

            // Line-out-of-range flagged on src/core.js
            assert.equal(byTarget.get("src/core.js")?.broken, true);
            assert.equal(byTarget.get("src/core.js")?.reason, "line_out_of_range");

            // Unique symbol link resolved to src/core.js#computeChecksum
            const symEdge = byTarget.get("src/core.js#computeChecksum");
            assert.ok(symEdge, "expected doc_link to src/core.js#computeChecksum");
            assert.equal(symEdge.broken, false);

            // False-positive guards: none of these should appear!
            for (const bogus of [
                "foo/bar.js",
                "src/<name>.js",
                "src/*.js",
                "@scope/pkg",
                "--verbose",
                "application/json",
                "src/never-in-code-fence.js",
                "https://example.com/foo",
            ]) {
                assert.equal(byTarget.has(bogus), false, `unexpected false-positive doc_link to ${bogus}`);
            }

            // Skill and reference doc links
            const skillEdges = graph.edges.filter(
                (e) => e.source === "skills/deploy/SKILL.md" && e.relation === "doc_link",
            );
            assert.ok(skillEdges.some((e) => e.target === "src/core.js" && !e.broken));
            assert.ok(skillEdges.some((e) => e.target === "skills/deploy/references/notes.md" && !e.broken));

            // Verify SQLite meta_json round-trip after clearing cache
            invalidateGraphCaches(outDir);
            const reloaded = loadGraphCached(outDir);
            const reloadedMissing = reloaded.edges.find(
                (e) => e.source === "README.md" && e.target === "docs/missing.md",
            );
            assert.ok(reloadedMissing);
            assert.equal(reloadedMissing.broken, true);
            assert.equal(reloadedMissing.reason, "missing_target");
            assert.equal(reloadedMissing.rawRef, "./docs/missing.md");
            assert.equal(reloadedMissing.refKind, "md_link");
        } finally {
            closeSqliteStores();
            rmSync(root, { recursive: true, force: true });
        }
    });

    test("manifests & workflows: package.json, plugin.json, hooks.json, Rojo, pyproject, Cargo, workflows (valid + broken)", async () => {
        const root = makeTempRepo("manifests");
        try {
            writeFiles(root, {
                "bin/cli.js": "export function runCli() { return 1; }\n",
                "src/index.js": "export function main() { return 0; }\n",
                "src/lib.rs": "pub fn greet() {}\n",
                "src/bin/tool.rs": "fn main() {}\n",
                "src/pkg/app.py": "def run_app():\n    return True\n",
                "src/server/init.luau": "local M = {}\nreturn M\n",
                "scripts/check.sh": "#!/usr/bin/env bash\necho ok\n",
                "scripts/setup.js": "export const loaded = true;\n",
                "scripts/run.js": "export const run = true;\n",
                "hooks/pre-tool.js": "export function onPreTool() { return true; }\n",
                "assets/logo.svg": "<svg></svg>\n",
                ".github/actions/setup/action.yml": "name: setup\nruns:\n  using: composite\n  steps: []\n",
                "package.json":
                    JSON.stringify(
                        {
                            name: "sample-pkg",
                            main: "./src/index.js",
                            bin: {
                                sample: "./bin/cli.js",
                                broken: "./bin/missing.js",
                            },
                            exports: {
                                ".": "./src/index.js",
                                "./bad": "./src/no-such-export.js",
                            },
                            files: ["src", "bin"],
                            scripts: {
                                check: "bash ./scripts/check.sh",
                                test: "node --import ./scripts/setup.js --require @scope/register --test",
                                start: "node.exe -r ./scripts/setup.js --loader=./scripts/missing-loader.js ./scripts/run.js",
                                brokenScript: "node ./scripts/missing-script.js",
                            },
                        },
                        null,
                        2,
                    ) + "\n",
                "plugin.json":
                    JSON.stringify(
                        {
                            name: "demo-plugin",
                            entrypoint: "./src/index.js",
                            logo: "./assets/logo.svg",
                            missingLogo: "./assets/missing.svg",
                        },
                        null,
                        2,
                    ) + "\n",
                "hooks.json":
                    JSON.stringify(
                        {
                            hooks: [
                                {
                                    command: "node",
                                    args: ["${CLAUDE_PLUGIN_ROOT}/hooks/pre-tool.js", "--strict"],
                                },
                                {
                                    command: "node ./hooks/missing-hook.js",
                                },
                            ],
                        },
                        null,
                        2,
                    ) + "\n",
                "default.project.json":
                    JSON.stringify(
                        {
                            name: "DemoGame",
                            tree: {
                                $className: "DataModel",
                                ServerScriptService: {
                                    $path: "src/server",
                                },
                                MissingService: {
                                    $path: "src/missing-rojo",
                                },
                            },
                        },
                        null,
                        2,
                    ) + "\n",
                "pyproject.toml":
                    [
                        "[project]",
                        'name = "demo"',
                        "",
                        "[project.scripts]",
                        'demo = "pkg.app:run_app"',
                        'broken = "pkg.missing:entry"',
                    ].join("\n") + "\n",
                "Cargo.toml":
                    [
                        "[package]",
                        'name = "demo"',
                        'version = "0.1.0"',
                        "",
                        "[[bin]]",
                        'name = "tool"',
                        'path = "src/bin/tool.rs"',
                        "",
                        "[[example]]",
                        'name = "bad_ex"',
                        'path = "examples/missing.rs"',
                    ].join("\n") + "\n",
                ".github/workflows/ci.yml":
                    [
                        "name: CI",
                        "on: [push]",
                        "jobs:",
                        "  test:",
                        "    runs-on: ubuntu-latest",
                        "    steps:",
                        "      - uses: actions/checkout@v4",
                        "      - uses: ./.github/actions/setup",
                        "      - uses: ./.github/actions/missing-action",
                        "      - name: Run checks",
                        "        run: |",
                        "          bash ./scripts/check.sh",
                        "          node ./scripts/absent.js",
                    ].join("\n") + "\n",
            });

            await buildGraph(root);
            const outDir = join(root, "plexer");
            const graph = loadGraphCached(outDir);
            assert.ok(graph);

            const edgeFor = (src, rel, tgt) =>
                graph.edges.find((e) => e.source === src && e.relation === rel && e.target === tgt);

            // package.json
            assert.equal(edgeFor("package.json", "manifest_link", "src/index.js")?.broken, false);
            assert.equal(edgeFor("package.json", "manifest_link", "bin/cli.js")?.broken, false);
            assert.equal(edgeFor("package.json", "manifest_link", "scripts/check.sh")?.broken, false);
            assert.equal(edgeFor("package.json", "manifest_link", "scripts/setup.js")?.broken, false);
            assert.equal(edgeFor("package.json", "manifest_link", "scripts/run.js")?.broken, false);
            assert.equal(edgeFor("package.json", "manifest_link", "scripts/missing-loader.js")?.broken, true);
            assert.equal(edgeFor("package.json", "manifest_link", "@scope/register"), undefined);
            assert.equal(edgeFor("package.json", "manifest_link", "bin/missing.js")?.broken, true);
            assert.equal(edgeFor("package.json", "manifest_link", "src/no-such-export.js")?.broken, true);
            assert.equal(edgeFor("package.json", "manifest_link", "scripts/missing-script.js")?.broken, true);

            // plugin.json
            assert.equal(edgeFor("plugin.json", "manifest_link", "src/index.js")?.broken, false);
            assert.equal(edgeFor("plugin.json", "manifest_link", "assets/logo.svg")?.broken, false);
            assert.equal(
                graph.nodes.some((n) => n.id === "assets/logo.svg" && n.kind === "asset"),
                true,
            );

            // hooks.json (must NOT emit bare binary `node` or flag `--strict`)
            const hookEdges = graph.edges.filter((e) => e.source === "hooks.json" && e.relation === "manifest_link");
            assert.equal(
                hookEdges.some((e) => e.target === "hooks/pre-tool.js" && !e.broken),
                true,
            );
            assert.equal(
                hookEdges.some((e) => e.target === "hooks/missing-hook.js" && e.broken),
                true,
            );
            assert.equal(
                hookEdges.some((e) => e.target === "node" || e.target === "--strict"),
                false,
            );

            // Rojo default.project.json
            assert.equal(edgeFor("default.project.json", "manifest_link", "src/server")?.broken, false);
            assert.equal(edgeFor("default.project.json", "manifest_link", "src/missing-rojo")?.broken, true);

            // pyproject.toml
            assert.equal(edgeFor("pyproject.toml", "manifest_link", "src/pkg/app.py#run_app")?.broken, false);
            assert.equal(edgeFor("pyproject.toml", "manifest_link", "pkg/missing.py")?.broken, true);

            // Cargo.toml
            assert.equal(edgeFor("Cargo.toml", "manifest_link", "src/bin/tool.rs")?.broken, false);
            assert.equal(edgeFor("Cargo.toml", "manifest_link", "examples/missing.rs")?.broken, true);

            // GitHub workflow
            const wfEdges = graph.edges.filter(
                (e) => e.source === ".github/workflows/ci.yml" && e.relation === "workflow_link",
            );
            assert.equal(
                wfEdges.some(
                    (e) =>
                        (e.target === ".github/actions/setup/action.yml" || e.target === ".github/actions/setup") &&
                        !e.broken,
                ),
                true,
            );
            assert.equal(
                wfEdges.some((e) => e.target === ".github/actions/missing-action" && e.broken),
                true,
            );
            assert.equal(
                wfEdges.some((e) => e.target === "scripts/check.sh" && !e.broken),
                true,
            );
            assert.equal(
                wfEdges.some((e) => e.target === "scripts/absent.js" && e.broken),
                true,
            );
            assert.equal(
                wfEdges.some((e) => e.target.includes("actions/checkout")),
                false,
            );
        } finally {
            closeSqliteStores();
            rmSync(root, { recursive: true, force: true });
        }
    });

    test("astro container extraction: nested client <script>, <script src>, <link href>, CSS @import, and frontmatter CSS", async () => {
        const root = makeTempRepo("astro");
        try {
            writeFiles(root, {
                "src/scripts/chrome.js": "export function initChrome() { return 'ready'; }\n",
                "src/scripts/vendor.js": "export function bootVendor() { return true; }\n",
                "src/styles/global.css": "body { margin: 0; }\n",
                "src/styles/theme.css": ":root { --bg: #fff; }\n",
                "src/styles/tokens.css": ":root { --fg: #111; }\n",
                "src/layouts/Base.astro":
                    [
                        "---",
                        'import "../styles/global.css";',
                        "const title = 'Demo';",
                        "---",
                        "<html>",
                        "  <head>",
                        '    <link rel="stylesheet" href="../styles/theme.css" />',
                        '    <link rel="stylesheet" href="../styles/missing.css" />',
                        '    <script src="../scripts/vendor.js"></script>',
                        "  </head>",
                        "  <body>",
                        "    <main><slot /></main>",
                        "    <script>",
                        '      import { initChrome } from "../scripts/chrome.js";',
                        "      initChrome();",
                        "    </script>",
                        "    <style>",
                        '      @import "../styles/tokens.css";',
                        "    </style>",
                        "  </body>",
                        "</html>",
                    ].join("\n") + "\n",
            });

            await buildGraph(root);
            const outDir = join(root, "plexer");
            const graph = loadGraphCached(outDir);
            assert.ok(graph);

            // Nested client <script> import -> real resolved `imports` + `calls` edge (not orphan!)
            const chromeImport = graph.edges.find(
                (e) =>
                    e.source === "src/layouts/Base.astro" &&
                    e.target === "src/scripts/chrome.js" &&
                    e.relation === "imports",
            );
            assert.ok(chromeImport, "expected resolved imports edge from Base.astro client <script> to chrome.js");

            const chromeCall = graph.edges.find(
                (e) =>
                    e.source === "src/layouts/Base.astro" &&
                    e.target === "src/scripts/chrome.js#initChrome" &&
                    e.relation === "calls",
            );
            assert.ok(chromeCall, "expected resolved calls edge from Base.astro client <script> to initChrome");

            // <script src="../scripts/vendor.js"> targeting indexed JS file -> resolved `imports` edge
            const vendorImport = graph.edges.find(
                (e) =>
                    e.source === "src/layouts/Base.astro" &&
                    e.target === "src/scripts/vendor.js" &&
                    e.relation === "imports",
            );
            assert.ok(vendorImport, "expected resolved imports edge from <script src> to vendor.js");

            // Frontmatter CSS, <link href>, CSS @import -> resolved asset_link + broken missing.css
            const assetEdges = graph.edges.filter(
                (e) => e.source === "src/layouts/Base.astro" && e.relation === "asset_link",
            );
            assert.equal(
                assetEdges.some((e) => e.target === "src/styles/global.css" && !e.broken),
                true,
            );
            assert.equal(
                assetEdges.some((e) => e.target === "src/styles/theme.css" && !e.broken),
                true,
            );
            assert.equal(
                assetEdges.some((e) => e.target === "src/styles/tokens.css" && !e.broken),
                true,
            );
            assert.equal(
                assetEdges.some(
                    (e) => e.target === "src/styles/missing.css" && e.broken && e.reason === "missing_target",
                ),
                true,
            );

            // Web nodes materialized for valid CSS targets
            assert.equal(
                graph.nodes.some((n) => n.id === "src/styles/theme.css" && n.kind === "web"),
                true,
            );
        } finally {
            closeSqliteStores();
            rmSync(root, { recursive: true, force: true });
        }
    });

    test("Turn-0 segregation, callers --links, blast doc/config footer, cards, checkGraph, and incremental artifact refresh", async () => {
        const root = makeTempRepo("segregation");
        try {
            writeFiles(root, {
                "src/engine.js": ["export function runEngine(x) {", "    return x * 2;", "}"].join("\n") + "\n",
                "src/caller.js":
                    [
                        'import { runEngine } from "./engine.js";',
                        "export function invoke() {",
                        "    return runEngine(21);",
                        "}",
                    ].join("\n") + "\n",
                "SKILL.md": ["# Engine Skill", "", "Invoke `src/engine.js` via `runEngine()`."].join("\n") + "\n",
                "hooks.json":
                    JSON.stringify(
                        {
                            hooks: [{ command: "node ./src/engine.js" }],
                        },
                        null,
                        2,
                    ) + "\n",
                "README.md": "# Demo\n\nSee `src/engine.js`.\n",
            });

            await buildGraph(root);
            const outDir = join(root, "plexer");
            const graph = loadGraphCached(outDir);
            assert.ok(graph);

            // 1. Answers name code and Markdown sections, never a manifest, workflow, asset or whole document
            const found = (({ sections, ranked }) => [...sections, ...ranked].map(({ node }) => node.id))(
                rankPlaces(root, "engine skill demo hooks command"),
            );
            assert.ok(
                found.includes("src/engine.js#runEngine") && found.some((id) => id.startsWith("doc:SKILL.md#")),
                found.join(", "),
            );
            assert.equal(
                found.some((id) => ["README.md", "SKILL.md", "hooks.json"].includes(id)),
                false,
                found.join(", "),
            );

            // 2. writeCards skips artifact nodes (does NOT mirror README.md, SKILL.md, hooks.json)
            const cardRes = writeCards(graph, outDir);
            assert.equal(existsSync(join(outDir, "README.md")), false);
            assert.equal(existsSync(join(outDir, "SKILL.md")), false);
            assert.equal(existsSync(join(outDir, "hooks.md")), false);
            assert.equal(
                cardRes.files.some((f) => f.path === "src/engine.js"),
                true,
            );

            // 3. Default callers / impact stays 100% code-only; --links opts in to docs/configs footer
            const [engineSym] = resolveSymbol(graph, "runEngine");
            assert.ok(engineSym);
            const defaultHits = edgeWalk(graph, engineSym, "in", 1);
            assert.equal(
                defaultHits.some((h) => h.node && isArtifactNode(h.node)),
                false,
            );

            const read = fileReader(root);
            const defaultText = formatCallers(findCallers(graph, read, ["runEngine"]), read, { source: false });
            assert.doesNotMatch(defaultText, /Linked from/);

            const withLinksText = formatCallers(findCallers(graph, read, ["runEngine"], { links: true }), read, {
                source: false,
            });
            assert.ok(/^Linked from: /m.test(withLinksText), `expected links in:\n${withLinksText}`);
            assert.ok(withLinksText.includes("SKILL.md:3"));
            assert.ok(withLinksText.includes("hooks.json:"));

            const directArtLinks = artifactLinksForTarget(graph, [engineSym.id, engineSym.path]);
            assert.ok(directArtLinks.length >= 2);

            // 4. Blast surfaces compact 1-3 line doc/config links footer and factors artifactLinks into scoreBlastRisk
            const blast = blastRadius(
                graph,
                [{ path: "src/engine.js", status: "modified", ranges: [{ start: 1, end: 3 }] }],
                "working tree",
                { depth: 2 },
            );
            assert.ok(Array.isArray(blast.artifactLinks) && blast.artifactLinks.length >= 2);
            const blastText = textReport(blast);
            assert.ok(blastText.includes("doc/config links"), `expected doc/config links in blast text:\n${blastText}`);
            const artSectionLines = blastText
                .split("\n")
                .filter(
                    (l) =>
                        l.startsWith("doc/config links") ||
                        l.startsWith("  configs/workflows/assets:") ||
                        l.startsWith("  docs:"),
                );
            assert.ok(
                artSectionLines.length >= 1 && artSectionLines.length <= 3,
                `expected 1-3 lines, got ${artSectionLines.length}`,
            );
            const blastMd = markdownReport(blast);
            assert.ok(blastMd.includes("Doc/config links"));

            // Verify scoreBlastRisk accounts for artifactLinks when present on graph
            const codeOnlyGraph = {
                meta: graph.meta,
                nodes: graph.nodes.filter((n) => !isArtifactNode(n)),
                edges: graph.edges.filter((e) => !NON_SCHEMA_ARTIFACT_LINK_RELATIONS.has(e.relation)),
            };
            const codeOnlyBlast = blastRadius(
                codeOnlyGraph,
                [{ path: "src/engine.js", status: "modified", ranges: [{ start: 1, end: 3 }] }],
                "working tree",
                { depth: 2 },
            );
            assert.ok(
                blast.risk.score >= codeOnlyBlast.risk.score,
                `expected blast risk (${blast.risk.score}) >= code-only risk (${codeOnlyBlast.risk.score})`,
            );
            assert.equal(blast.risk.artifactLinks, blast.artifactLinks.length);

            // 5. checkGraph passes cleanly when artifact nodes/edges exist (no false `removed` nodes!)
            const check1 = await checkGraph(root);
            assert.equal(check1.ok, true, `expected checkGraph ok, got: ${JSON.stringify(check1)}`);
            assert.deepEqual(check1.removed, []);
            assert.deepEqual(check1.added, []);
            assert.deepEqual(check1.changed, []);

            // 6. Fingerprint detects artifact-only edit & incremental build refreshes WITHOUT re-parsing code!
            const cleanDrift = probeDrift(root, outDir);
            assert.ok(cleanDrift && isClean(cleanDrift), `expected clean drift, got ${JSON.stringify(cleanDrift)}`);

            const skillAbs = join(root, "SKILL.md");
            writeFileSync(skillAbs, "# Engine Skill\n\nNow points to `src/missing-after-edit.js`.\n", "utf8");
            bumpMtime(skillAbs);

            const dirtyDrift = probeDrift(root, outDir);
            assert.ok(dirtyDrift && !isClean(dirtyDrift), "expected probeDrift to detect SKILL.md change");
            assert.ok(dirtyDrift.changed.includes("SKILL.md"));

            const incRes = await buildGraph(root);
            assert.equal(incRes.parsed, 0, "artifact-only edit must NOT re-parse code files");

            invalidateGraphCaches(outDir);
            const refreshed = loadGraphCached(outDir);
            const brokenAfterEdit = refreshed.edges.find(
                (e) => e.source === "SKILL.md" && e.target === "src/missing-after-edit.js" && e.relation === "doc_link",
            );
            assert.ok(
                brokenAfterEdit && brokenAfterEdit.broken === true && brokenAfterEdit.reason === "missing_target",
            );
            const oldLink = refreshed.edges.find((e) => e.source === "SKILL.md" && e.target === "src/engine.js");
            assert.equal(oldLink, undefined, "stale doc_link should be removed after refresh");

            // checkGraph STILL passes cleanly after incremental artifact refresh!
            const check2 = await checkGraph(root);
            assert.equal(check2.ok, true, `expected checkGraph ok after refresh, got: ${JSON.stringify(check2)}`);

            // 7. Dirty-cone code edit repairs broken doc_link automatically
            const newlyCreated = join(root, "src/missing-after-edit.js");
            writeFileSync(newlyCreated, "export function fixed() { return 42; }\n", "utf8");
            const coneRes = await buildGraph(root);
            assert.equal(coneRes.parsed, 1, "only newly added code file should be parsed");

            invalidateGraphCaches(outDir);
            const repaired = loadGraphCached(outDir);
            const repairedEdge = repaired.edges.find(
                (e) => e.source === "SKILL.md" && e.target === "src/missing-after-edit.js" && e.relation === "doc_link",
            );
            assert.ok(
                repairedEdge && repairedEdge.broken === false,
                "creating target file should heal broken doc_link",
            );
            const check3 = await checkGraph(root);
            assert.equal(check3.ok, true);
        } finally {
            closeSqliteStores();
            rmSync(root, { recursive: true, force: true });
        }
    });

    test("tsconfig, docker-compose, sidecar.json enum guard, dot-dir prose guard, and vue/svelte scripts", async () => {
        const root = makeTempRepo("extras");
        try {
            writeFiles(root, {
                "src/util.js": "export function formatLabel(v) { return String(v); }\n",
                "src/styles/card.css": ".card { display: block; }\n",
                "src/Card.vue":
                    [
                        "<template><div>{{ formatLabel('x') }}</div></template>",
                        "<script>",
                        'import { formatLabel } from "./util.js";',
                        "export default { methods: { run() { return formatLabel('ok'); } } };",
                        "</script>",
                        "<style>",
                        '@import "./styles/card.css";',
                        "</style>",
                    ].join("\n") + "\n",
                "tsconfig.base.json": JSON.stringify({ compilerOptions: { strict: true } }, null, 2) + "\n",
                "packages/sub/tsconfig.json": JSON.stringify({ compilerOptions: { composite: true } }, null, 2) + "\n",
                "tsconfig.json":
                    JSON.stringify(
                        {
                            extends: "./tsconfig.base.json",
                            references: [{ path: "./packages/sub" }, { path: "./packages/missing-ref" }],
                        },
                        null,
                        2,
                    ) + "\n",
                "docker/Dockerfile.app": "FROM node:22-alpine\n",
                "docker-compose.yml":
                    [
                        "services:",
                        "  app:",
                        "    build:",
                        "      context: ./docker",
                        "      dockerfile: Dockerfile.app",
                        "  worker:",
                        "    build:",
                        "      context: ./docker",
                        "      dockerfile: Dockerfile.missing",
                    ].join("\n") + "\n",
                "sidecars/panel/main.mjs": "export function startPanel() { return 1; }\n",
                "sidecars/panel/sidecar.json":
                    JSON.stringify(
                        {
                            name: "panel",
                            entrypoint: "SIDECAR_UI_ENTRYPOINT_AUX_PANE",
                            command: "node",
                            args: ["./main.mjs"],
                        },
                        null,
                        2,
                    ) + "\n",
                ".github/workflows/lint.yml": "name: lint\non: [push]\njobs: {}\n",
                "README.md": "See `src/util.js` and optional `.github/copilot-instructions.md`.\n",
            });

            await buildGraph(root);
            const outDir = join(root, "plexer");
            const graph = loadGraphCached(outDir);
            assert.ok(graph);

            const edgeFor = (src, rel, tgt) =>
                graph.edges.find((e) => e.source === src && e.relation === rel && e.target === tgt);

            // Vue script import + style @import
            assert.ok(edgeFor("src/Card.vue", "imports", "src/util.js"));
            assert.equal(edgeFor("src/Card.vue", "asset_link", "src/styles/card.css")?.broken, false);

            // tsconfig extends & references
            assert.equal(edgeFor("tsconfig.json", "manifest_link", "tsconfig.base.json")?.broken, false);
            assert.equal(edgeFor("tsconfig.json", "manifest_link", "packages/sub")?.broken, false);
            assert.equal(edgeFor("tsconfig.json", "manifest_link", "packages/missing-ref")?.broken, true);

            // docker-compose build & dockerfile
            assert.equal(edgeFor("docker-compose.yml", "manifest_link", "docker/Dockerfile.app")?.broken, false);
            assert.equal(edgeFor("docker-compose.yml", "manifest_link", "docker/Dockerfile.missing")?.broken, true);

            // sidecar.json enum-style entrypoint must NOT be flagged as broken path, while ./main.mjs resolves!
            const sidecarEdges = graph.edges.filter((e) => e.source === "sidecars/panel/sidecar.json");
            assert.equal(
                sidecarEdges.some((e) => e.target === "sidecars/panel/main.mjs" && !e.broken),
                true,
            );
            assert.equal(
                sidecarEdges.some((e) => e.target.includes("SIDECAR_UI_ENTRYPOINT_AUX_PANE")),
                false,
            );

            // README mention of `.github/copilot-instructions.md` must NOT be falsely flagged broken
            const readmeEdges = graph.edges.filter((e) => e.source === "README.md");
            assert.equal(
                readmeEdges.some((e) => e.target === "src/util.js" && !e.broken),
                true,
            );
            assert.equal(
                readmeEdges.some((e) => e.target === ".github/copilot-instructions.md"),
                false,
            );
        } finally {
            closeSqliteStores();
            rmSync(root, { recursive: true, force: true });
        }
    });

    test("docs sites: .luaudocs + luaudocs.toml + nested .gitignore, clean URLs, includes, .mdx, frontmatter, self-repo URLs, and doc-comment URLs", async () => {
        const root = makeTempRepo("docs-sites");
        try {
            writeFiles(root, {
                "package.json":
                    JSON.stringify(
                        {
                            name: "demo-lib",
                            repository: "https://github.com/acme-org/demo-lib",
                        },
                        null,
                        2,
                    ) + "\n",
                "assets/hero.svg": "<svg/>\n",
                "src/Widget.luau":
                    [
                        "--!strict",
                        "--- @within DemoRoot",
                        "-- See [Signals](https://docs.example.test/guide/concepts/signals) for reactive state.",
                        "local Widget = {}",
                        "function Widget.create()",
                        "    return true",
                        "end",
                        "return Widget",
                    ].join("\n") + "\n",
                "src/DemoRoot.luau":
                    [
                        "local DemoRoot = {}",
                        "function DemoRoot.mount()",
                        "    return true",
                        "end",
                        "return DemoRoot",
                    ].join("\n") + "\n",
                "luaudocs.toml":
                    [
                        'title = "Demo"',
                        "[source]",
                        'entries = ["src"]',
                        "[site]",
                        'logo = "/logo.svg"',
                        'favicon = "/missing-icon.svg"',
                        "[[site.nav]]",
                        'text = "Guide"',
                        'link = "/guide/concepts/signals"',
                        "[[site.nav]]",
                        'text = "API"',
                        'link = "/api/"',
                        "[docs]",
                        'dir = ".luaudocs"',
                        'url = "https://docs.example.test"',
                        "includeReadme = true",
                    ].join("\n") + "\n",
                ".luaudocs/.gitignore": ["/.vitepress/", "/api/", "/changelog.md", "/package.json"].join("\n") + "\n",
                ".luaudocs/public/logo.svg": "<svg/>\n",
                ".luaudocs/public/diagram.svg": "<svg/>\n",
                ".luaudocs/package.json": '{"name":"generated-site"}\n',
                ".luaudocs/api/Widget.md": "# Generated API page (must stay ignored)\n",
                ".luaudocs/index.md":
                    [
                        "---",
                        "layout: home",
                        "hero:",
                        "  actions:",
                        "    - link: /guide/concepts/signals",
                        "    - link: /guide/missing-page",
                        "---",
                        "",
                        '<img src="/diagram.svg" alt="diagram" />',
                        "See [API](/api/Widget) and [Changelog](/changelog) and [Broken](/guide/does-not-exist).",
                    ].join("\n") + "\n",
                ".luaudocs/guide/concepts/_snippets/types.md": "Shared type notes.\n",
                ".luaudocs/guide/concepts/signals.md":
                    [
                        "# Signals",
                        "",
                        "<!--@include: ./_snippets/types.md-->",
                        "<!--@include: ./_snippets/missing.md-->",
                        "<<< ../../../src/Widget.luau",
                        "See [MDX Guide](/guide/concepts/interactive).",
                    ].join("\n") + "\n",
                ".luaudocs/guide/concepts/interactive.mdx":
                    [
                        'import Banner from "./_snippets/types.md";',
                        "",
                        "# Interactive",
                        "Back to [Signals](/guide/concepts/signals).",
                    ].join("\n") + "\n",
                "README.md":
                    [
                        "# Demo Lib",
                        "",
                        '<img src="https://raw.githubusercontent.com/acme-org/demo-lib/main/assets/hero.svg" />',
                        "[Guide](https://github.com/acme-org/demo-lib/blob/main/.luaudocs/guide/concepts/signals.md)",
                    ].join("\n") + "\n",
                "llms.txt": "# LLMs Index\n\n- [Signals](.luaudocs/guide/concepts/signals.md)\n",
            });

            await buildGraph(root);
            const outDir = join(root, "plexer");
            const graph = loadGraphCached(outDir);
            assert.ok(graph);

            const edgeFor = (src, rel, tgt) =>
                graph.edges.find((e) => e.source === src && e.relation === rel && e.target === tgt);

            // Nested .luaudocs/.gitignore excludes generated .luaudocs/package.json and .luaudocs/api/Widget.md
            assert.equal(
                graph.nodes.some((n) => n.id === ".luaudocs/package.json"),
                false,
            );
            assert.equal(
                graph.nodes.some((n) => n.id === ".luaudocs/api/Widget.md"),
                false,
            );

            // luaudocs.toml manifest links (entries, public/ logo, clean nav URL, includeReadme, broken favicon)
            assert.equal(edgeFor("luaudocs.toml", "manifest_link", "src")?.broken, false);
            assert.equal(edgeFor("luaudocs.toml", "manifest_link", ".luaudocs/public/logo.svg")?.broken, false);
            assert.equal(
                edgeFor("luaudocs.toml", "manifest_link", ".luaudocs/guide/concepts/signals.md")?.broken,
                false,
            );
            assert.equal(edgeFor("luaudocs.toml", "manifest_link", "README.md")?.broken, false);
            assert.equal(edgeFor("luaudocs.toml", "manifest_link", ".luaudocs/missing-icon.svg")?.broken, true);
            // Gitignored /api/ nav link is NOT falsely flagged broken
            assert.equal(
                graph.edges.some((e) => e.source === "luaudocs.toml" && e.rawRef === "/api/" && e.broken),
                false,
            );

            // Frontmatter, HTML <img src>, clean URLs, gitignored /api/<Sym> symbol resolution, gitignored /changelog safety
            assert.equal(
                edgeFor(".luaudocs/index.md", "doc_link", ".luaudocs/guide/concepts/signals.md")?.broken,
                false,
            );
            assert.equal(edgeFor(".luaudocs/index.md", "asset_link", ".luaudocs/public/diagram.svg")?.broken, false);
            assert.equal(edgeFor(".luaudocs/index.md", "doc_link", "src/Widget.luau")?.broken, false);
            assert.equal(edgeFor(".luaudocs/index.md", "doc_link", ".luaudocs/guide/missing-page")?.broken, true);
            assert.equal(edgeFor(".luaudocs/index.md", "doc_link", ".luaudocs/guide/does-not-exist")?.broken, true);
            assert.equal(
                graph.edges.some((e) => e.source === ".luaudocs/index.md" && e.rawRef === "/changelog" && e.broken),
                false,
            );

            // <!--@include-->, <<< code include, .mdx clean URL & import
            assert.equal(
                edgeFor(
                    ".luaudocs/guide/concepts/signals.md",
                    "doc_link",
                    ".luaudocs/guide/concepts/_snippets/types.md",
                )?.broken,
                false,
            );
            assert.equal(
                edgeFor(
                    ".luaudocs/guide/concepts/signals.md",
                    "doc_link",
                    ".luaudocs/guide/concepts/_snippets/missing.md",
                )?.broken,
                true,
            );
            assert.equal(edgeFor(".luaudocs/guide/concepts/signals.md", "doc_link", "src/Widget.luau")?.broken, false);
            assert.equal(
                edgeFor(".luaudocs/guide/concepts/signals.md", "doc_link", ".luaudocs/guide/concepts/interactive.mdx")
                    ?.broken,
                false,
            );
            assert.equal(
                edgeFor(
                    ".luaudocs/guide/concepts/interactive.mdx",
                    "doc_link",
                    ".luaudocs/guide/concepts/_snippets/types.md",
                )?.broken,
                false,
            );

            // Self-repo GitHub raw/blob URLs & llms.txt
            assert.equal(edgeFor("README.md", "asset_link", "assets/hero.svg")?.broken, false);
            assert.equal(edgeFor("README.md", "doc_link", ".luaudocs/guide/concepts/signals.md")?.broken, false);
            assert.equal(edgeFor("llms.txt", "doc_link", ".luaudocs/guide/concepts/signals.md")?.broken, false);

            // Luau doc-comment configured-site URL + @within link
            assert.equal(edgeFor("src/Widget.luau", "doc_link", ".luaudocs/guide/concepts/signals.md")?.broken, false);

            // Incremental fingerprint detects edit inside .luaudocs/
            const cleanDrift = probeDrift(root, outDir);
            assert.ok(cleanDrift && isClean(cleanDrift));
            const sigAbs = join(root, ".luaudocs/guide/concepts/signals.md");
            writeFileSync(sigAbs, "# Signals\n\nUpdated.\n", "utf8");
            bumpMtime(sigAbs);
            const dirtyDrift = probeDrift(root, outDir);
            assert.ok(dirtyDrift && !isClean(dirtyDrift), "fingerprint must detect edits inside .luaudocs/");
        } finally {
            closeSqliteStores();
            rmSync(root, { recursive: true, force: true });
        }
    });

    test("enhanced workflows, composite actions, .github/scripts writers, git hooks, and ephemeral output guards", async () => {
        const root = makeTempRepo("workflows-ext");
        try {
            writeFiles(root, {
                "package.json":
                    JSON.stringify(
                        {
                            name: "wf-demo",
                            scripts: { gen: "node scripts/gen.js" },
                        },
                        null,
                        2,
                    ) + "\n",
                "scripts/gen.js": "export const ok = 1;\n",
                "src/schema.ts": "export const version = 1;\n",
                "src/generated.luau": "return {}\n",
                "wally.toml": '[package]\nname = "a/b"\nversion = "0.1.0"\n',
                "rokit.toml": '[tools]\ntool = "owner/tool@1.0.0"\n',
                "plugin.json": '{"name":"demo","version":"1.0.0"}\n',
                ".github/labeler.yml": "bug:\n  - src/**\n",
                ".github/model.project.json":
                    JSON.stringify({ name: "Model", tree: { $path: "../src" } }, null, 2) + "\n",
                ".github/scripts/gen_types.py":
                    [
                        'TARGET_FILE = "src/generated.luau"',
                        'with open(TARGET_FILE, "w") as f:',
                        '    f.write("return {}")',
                    ].join("\n") + "\n",
                ".github/scripts/lint.sh": ["#!/usr/bin/env bash", "grep -o 'tool' rokit.toml"].join("\n") + "\n",
                ".github/actions/build/action.yml":
                    [
                        "name: Build",
                        "runs:",
                        "  using: composite",
                        "  steps:",
                        "    - run: .github/scripts/lint.sh",
                    ].join("\n") + "\n",
                ".github/workflows/ci.yml":
                    [
                        "name: CI",
                        "on:",
                        "  push:",
                        "    paths:",
                        "      - src/**",
                        "jobs:",
                        "  check:",
                        "    steps:",
                        "      - uses: ./.github/actions/build",
                        "      - uses: actions/cache@v4",
                        "        with:",
                        "          key: k-${{ hashFiles('src/schema.ts') }}",
                        "      - uses: actions/labeler@v5",
                        "        with:",
                        "          configuration-path: .github/labeler.yml",
                        "          wait-for-ci: release.yml",
                        "          version-files: |",
                        '            plugin.json:^\\s*"version"',
                        "      - run: |",
                        "          curl -sL https://example.test/tool.zip -o tool.zip",
                        "          unzip -o tool.zip tool",
                        "          chmod +x ./tool",
                        "          ./tool src/generated.luau",
                        "          PCT=$(python3 .github/scripts/gen_types.py)",
                        "          git add src/generated.luau",
                        "          sed -i 's/0.1.0/0.2.0/' wally.toml",
                        "          rojo build .github/model.project.json --output Artifact.rbxm",
                        "          npm run gen",
                    ].join("\n") + "\n",
                ".github/workflows/release.yml": "name: Release\n",
                ".husky/pre-commit": "#!/bin/sh\nnode scripts/gen.js\n",
                ".gitlab-ci.yml": "test:\n  script:\n    - node scripts/gen.js\n",
            });

            await buildGraph(root);
            const outDir = join(root, "plexer");
            const graph = loadGraphCached(outDir);
            assert.ok(graph);

            const edgeFor = (src, rel, tgt) =>
                graph.edges.find((e) => e.source === src && e.relation === rel && e.target === tgt);

            // Workflow -> composite action -> .github/scripts/lint.sh -> rokit.toml
            assert.equal(
                edgeFor(".github/workflows/ci.yml", "workflow_link", ".github/actions/build/action.yml")?.broken,
                false,
            );
            assert.equal(
                edgeFor(".github/actions/build/action.yml", "workflow_link", ".github/scripts/lint.sh")?.broken,
                false,
            );
            assert.equal(edgeFor(".github/scripts/lint.sh", "workflow_link", "rokit.toml")?.broken, false);

            // hashFiles, with:, wait-for-ci, version-files, on.push.paths
            assert.equal(edgeFor(".github/workflows/ci.yml", "workflow_link", "src/schema.ts")?.broken, false);
            assert.equal(edgeFor(".github/workflows/ci.yml", "workflow_link", ".github/labeler.yml")?.broken, false);
            assert.equal(
                edgeFor(".github/workflows/ci.yml", "workflow_link", ".github/workflows/release.yml")?.broken,
                false,
            );
            assert.equal(edgeFor(".github/workflows/ci.yml", "workflow_link", "plugin.json")?.broken, false);
            assert.equal(edgeFor(".github/workflows/ci.yml", "workflow_link", "src")?.broken, false);

            // Command sub, file writes (git add, sed -i), rojo dot-dir project, transitive npm run gen
            assert.equal(
                edgeFor(".github/workflows/ci.yml", "workflow_link", ".github/scripts/gen_types.py")?.broken,
                false,
            );
            assert.equal(edgeFor(".github/workflows/ci.yml", "workflow_link", "src/generated.luau")?.broken, false);
            assert.equal(edgeFor(".github/workflows/ci.yml", "workflow_link", "wally.toml")?.broken, false);
            assert.equal(
                edgeFor(".github/workflows/ci.yml", "workflow_link", ".github/model.project.json")?.broken,
                false,
            );
            assert.equal(edgeFor(".github/workflows/ci.yml", "workflow_link", "package.json")?.broken, false);
            assert.equal(edgeFor(".github/workflows/ci.yml", "workflow_link", "scripts/gen.js")?.broken, false);

            // Generator python script writes src/generated.luau; Rojo dot-dir manifest links src; husky & gitlab link scripts/gen.js
            assert.equal(edgeFor(".github/scripts/gen_types.py", "workflow_link", "src/generated.luau")?.broken, false);
            assert.equal(edgeFor(".github/model.project.json", "manifest_link", "src")?.broken, false);
            assert.equal(edgeFor(".husky/pre-commit", "workflow_link", "scripts/gen.js")?.broken, false);
            assert.equal(edgeFor(".gitlab-ci.yml", "workflow_link", "scripts/gen.js")?.broken, false);

            // Zero false positives on downloaded `./tool` or ephemeral `Artifact.rbxm` / `tool.zip`
            const brokenWf = graph.edges.filter((e) => e.source === ".github/workflows/ci.yml" && e.broken);
            assert.deepEqual(brokenWf, [], `expected 0 broken edges in ci.yml, got ${JSON.stringify(brokenWf)}`);
        } finally {
            closeSqliteStores();
            rmSync(root, { recursive: true, force: true });
        }
    });

    test("build/infra manifests (.luaurc, mkdocs, wrangler, Dockerfile, Makefile, CODEOWNERS, Cargo workspace, go.mod) & verified code I/O / embeds", async () => {
        const root = makeTempRepo("configs-code-io");
        try {
            writeFiles(root, {
                ".gitignore": ".sert/\n",
                "src/shared/util.luau": "return {}\n",
                "src/worker.mjs": "export default { fetch() { return new Response('ok'); } };\n",
                "scripts/build.js":
                    [
                        'import { readFileSync, writeFileSync } from "node:fs";',
                        'const DATA_PATH = "data/template.txt";',
                        'const raw = readFileSync(DATA_PATH, "utf8");',
                        'const nope = readFileSync("data/never-existed-runtime.txt", "utf8");',
                        'writeFileSync("src/worker.mjs", raw);',
                    ].join("\n") + "\n",
                "data/template.txt": "hello\n",
                "resources.gresources": "bin\n",
                "src/loader.rs":
                    [
                        '#![doc = include_str!("../docs/intro.md")]',
                        'pub const RES: &[u8] = include_bytes!("../resources.gresources");',
                        'pub const IGNORED: &str = include_str!("../missing-never-flagged.txt");',
                    ].join("\n") + "\n",
                "pkg/embed.go": ["package pkg", "//go:embed ../data/template.txt", "var tmpl string"].join("\n") + "\n",
                "docs/intro.md": "# Intro\n",
                "docs/theme.css": "body {}\n",
                "mkdocs.yml":
                    [
                        "site_name: Demo",
                        "docs_dir: docs",
                        "extra_css:",
                        "  - theme.css",
                        "nav:",
                        "  - Home: intro.md",
                    ].join("\n") + "\n",
                ".luaurc":
                    JSON.stringify(
                        {
                            aliases: {
                                shared: "./src/shared",
                                sert: "./.sert/ignored-pkg",
                                broken: "./src/missing-alias",
                            },
                        },
                        null,
                        2,
                    ) + "\n",
                ".github/CODEOWNERS": "src/shared @team\n",
                "wrangler.toml": 'name = "edge"\nmain = "src/worker.mjs"\n',
                Dockerfile:
                    [
                        "FROM node:22 AS builder",
                        "COPY data/template.txt /app/template.txt",
                        "COPY --from=builder /dist /app/dist",
                        'ENTRYPOINT ["node", "./scripts/build.js"]',
                    ].join("\n") + "\n",
                Makefile: "build:\n\tnode scripts/build.js\n",
                "Cargo.toml": '[workspace]\nmembers = ["crates/core"]\n',
                "crates/core/Cargo.toml": '[package]\nname = "core"\nversion = "0.1.0"\n',
                "go.mod": "module example.com/demo\n\nreplace example.com/local => ./pkg\n",
            });

            await buildGraph(root);
            const outDir = join(root, "plexer");
            const graph = loadGraphCached(outDir);
            assert.ok(graph);

            const edgeFor = (src, rel, tgt) =>
                graph.edges.find((e) => e.source === src && e.relation === rel && e.target === tgt);

            // mkdocs.yml
            assert.equal(edgeFor("mkdocs.yml", "manifest_link", "docs/intro.md")?.broken, false);
            assert.equal(edgeFor("mkdocs.yml", "manifest_link", "docs/theme.css")?.broken, false);

            // .luaurc (valid resolves, gitignored .sert skipped, genuine missing flagged)
            assert.equal(edgeFor(".luaurc", "manifest_link", "src/shared")?.broken, false);
            assert.equal(edgeFor(".luaurc", "manifest_link", "src/missing-alias")?.broken, true);
            assert.equal(
                graph.edges.some((e) => e.source === ".luaurc" && e.target.includes(".sert")),
                false,
            );

            // CODEOWNERS, wrangler, Dockerfile, Makefile, Cargo workspace, go.mod
            assert.equal(edgeFor(".github/CODEOWNERS", "manifest_link", "src/shared")?.broken, false);
            assert.equal(edgeFor("wrangler.toml", "manifest_link", "src/worker.mjs")?.broken, false);
            assert.equal(edgeFor("Dockerfile", "manifest_link", "data/template.txt")?.broken, false);
            assert.equal(edgeFor("Dockerfile", "manifest_link", "scripts/build.js")?.broken, false);
            assert.equal(edgeFor("Makefile", "manifest_link", "scripts/build.js")?.broken, false);
            assert.equal(edgeFor("Cargo.toml", "manifest_link", "crates/core/Cargo.toml")?.broken, false);
            assert.equal(edgeFor("go.mod", "manifest_link", "pkg")?.broken, false);

            // Code I/O & embeds: verified targets emit edges; unverified literals NEVER emit broken edges
            assert.equal(edgeFor("scripts/build.js", "asset_link", "data/template.txt")?.broken, false);
            assert.equal(edgeFor("scripts/build.js", "asset_link", "src/worker.mjs")?.broken, false);
            assert.equal(edgeFor("src/loader.rs", "doc_link", "docs/intro.md")?.broken, false);
            assert.equal(edgeFor("src/loader.rs", "asset_link", "resources.gresources")?.broken, false);
            assert.equal(edgeFor("pkg/embed.go", "asset_link", "data/template.txt")?.broken, false);
            assert.equal(
                graph.edges.some((e) => (e.source === "scripts/build.js" || e.source === "src/loader.rs") && e.broken),
                false,
            );
        } finally {
            closeSqliteStores();
            rmSync(root, { recursive: true, force: true });
        }
    });
});

describe("artifacts: manifest mounts", () => {
    const tempDirs = [];
    function makeTmp(prefix = "plexer-manifest-test-") {
        const dir = mkdtempSync(join(tmpdir(), prefix));
        tempDirs.push(dir);
        return dir;
    }

    function writeFiles(root, files) {
        for (const [rel, content] of Object.entries(files)) {
            const abs = join(root, rel);
            mkdirSync(join(abs, ".."), { recursive: true });
            writeFileSync(abs, content, "utf8");
        }
    }

    function initGitRepo(root) {
        execFileSync("git", ["init", "-q"], { cwd: root });
        execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: root });
        execFileSync("git", ["config", "user.name", "Test User"], { cwd: root });
        execFileSync("git", ["add", "-A"], { cwd: root });
        execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: root });
    }

    afterEach(() => {
        while (tempDirs.length > 0) {
            rmSync(tempDirs.pop(), { recursive: true, force: true });
        }
    });

    describe("Manifest-Driven Local Dependency Auto-Inclusion & Luau/Lua Wiring", () => {
        it("discovers Rojo nested subprojects and Skips unreferenced vendor dumps, node_modules, and gitignored .sert", () => {
            const root = makeTmp();
            const extraDumpFiles = {};
            for (let i = 0; i < 6; i++) {
                extraDumpFiles[`vendor/huge-dump/junk_${i}.luau`] = `return { n = ${i} }\n`;
            }
            const oversizedAliasFiles = {};
            for (let i = 0; i < 260; i++) {
                oversizedAliasFiles[`out/gen_${i}.luau`] = `return { i = ${i} }\n`;
            }
            writeFiles(root, {
                ".gitignore": ".sert/\n",
                "default.project.json": JSON.stringify({
                    name: "demo-game",
                    tree: {
                        $path: "src",
                        Shared: { $path: "src/Shared" },
                        Flux: { $path: "vendor/flux" },
                        Z: { $path: "vendor/z" },
                        Server: {
                            $path: "src/Server",
                            Tools: {
                                $className: "Folder",
                                "Building Tools": { $path: "vendor/f3x" },
                            },
                        },
                    },
                }),
                ".luaurc": JSON.stringify({
                    aliases: {
                        sert: "./.sert/sert/src",
                        smalldot: "./.custom-alias/src",
                        toobig: "./out",
                    },
                }),
                ".sert/sert/src/init.luau": "return {}\n",
                ".custom-alias/src/helper.luau": "local M = {} function M.ping() return 1 end return M\n",
                "node_modules/badpkg/index.js": "export const x = 1;\n",
                "src/init.luau": "return {}\n",
                "vendor/flux/default.project.json": JSON.stringify({ name: "Flux", tree: { $path: "src" } }),
                "vendor/flux/src/init.luau": "return {}\n",
                "vendor/flux/test/flux.spec.luau": "return {}\n",
                "vendor/z/default.project.json": JSON.stringify({ name: "Z", tree: { $path: "src" } }),
                "vendor/z/src/init.luau": "return {}\n",
                "vendor/f3x/default.project.json": JSON.stringify({
                    name: "Building Tools",
                    tree: {
                        $className: "Tool",
                        Core: { $path: "Core" },
                        SyncAPI: { SyncModule: { $path: "SyncAPI.lua" } },
                        Vendor: { Roact: { $path: "Vendor/Roact/src" } },
                    },
                }),
                "vendor/f3x/Core/init.lua": "return {}\n",
                "vendor/f3x/SyncAPI.lua": "local Sync = {} return Sync\n",
                "vendor/f3x/Vendor/Roact/src/init.lua": "return {}\n",
                "vendor/f3x/Vendor/Roact/tests/roact.spec.lua": "return {}\n",
                ...extraDumpFiles,
                ...oversizedAliasFiles,
            });

            const mounts = discoverManifestMounts(root, { noCache: true });
            assert.ok(mounts.includePrefixes.includes("vendor/flux/src"));
            assert.ok(mounts.includePrefixes.includes("vendor/z/src"));
            assert.ok(mounts.includePrefixes.includes("vendor/f3x/Core"));
            assert.ok(mounts.includePrefixes.includes("vendor/f3x/Vendor/Roact/src"));
            assert.ok(mounts.includePrefixes.includes(".custom-alias/src"));
            assert.ok(mounts.exactFiles.includes("vendor/f3x/SyncAPI.lua"));
            assert.equal(
                mounts.includePrefixes.some((p) => p.includes("huge-dump")),
                false,
            );
            assert.equal(
                mounts.includePrefixes.some((p) => p.includes(".sert")),
                false,
            );
            assert.equal(
                mounts.includePrefixes.some((p) => p.includes("node_modules")),
                false,
            );
            assert.equal(
                mounts.includePrefixes.some((p) => p === "out"),
                false,
            );

            const verifyWalk = () => {
                const walkCfg = readWalkConfig(root);
                const rels = walkDir(root, walkCfg.includeDirs).map((f) =>
                    f.slice(root.length + 1).replace(/\\/g, "/"),
                );
                assert.ok(rels.includes("src/init.luau"));
                assert.ok(rels.includes("vendor/flux/src/init.luau"));
                assert.ok(rels.includes("vendor/z/src/init.luau"));
                assert.ok(rels.includes("vendor/f3x/Core/init.lua"));
                assert.ok(rels.includes("vendor/f3x/SyncAPI.lua"));
                assert.ok(rels.includes("vendor/f3x/Vendor/Roact/src/init.lua"));
                assert.ok(rels.includes(".custom-alias/src/helper.luau"));
                assert.equal(rels.includes("vendor/flux/test/flux.spec.luau"), false);
                assert.equal(
                    rels.some((r) => r.startsWith("vendor/huge-dump/")),
                    false,
                );
                assert.equal(
                    rels.some((r) => r.startsWith(".sert/")),
                    false,
                );
                assert.equal(
                    rels.some((r) => r.startsWith("node_modules/")),
                    false,
                );
                assert.equal(
                    rels.some((r) => r.startsWith("out/")),
                    false,
                );
            };
            // Non-git filesystem walk
            verifyWalk();
            // Git-tracked repo walk
            initGitRepo(root);
            verifyWalk();
        });

        it("supports multi-ecosystem manifest auto-inclusion (TS/JS, Cargo, Go, pyproject) and manual --include-dir prefix overrides", async () => {
            // 1. TS/JS repo: tsconfig paths/references + package.json workspaces/imports/file:
            const tsRoot = makeTmp();
            writeFiles(tsRoot, {
                "tsconfig.json": JSON.stringify({
                    compilerOptions: {
                        baseUrl: ".",
                        paths: { "@vend/*": ["vendor/ts-lib/src/*"] },
                    },
                    references: [{ path: "./dist/shared-ref" }],
                }),
                "package.json": JSON.stringify({
                    name: "app",
                    workspaces: ["vendor/ws-pkg"],
                    imports: { "#local-util": "./build/gen-util/index.ts" },
                    dependencies: { "local-dep": "file:./vendor/file-dep" },
                }),
                "vendor/ts-lib/src/math.ts": "export function add(a: number, b: number) { return a + b; }\n",
                "dist/shared-ref/tsconfig.json": JSON.stringify({ compilerOptions: {} }),
                "dist/shared-ref/index.ts": "export const VERSION = 1;\n",
                "vendor/ws-pkg/index.ts": "export const ws = true;\n",
                "build/gen-util/index.ts": "export function genUtil() { return 42; }\n",
                "vendor/file-dep/index.ts": "export const dep = 1;\n",
                "vendor/ignored-dump/junk.ts": "export const junk = 0;\n",
            });
            const tsMounts = discoverManifestMounts(tsRoot, { noCache: true });
            assert.ok(tsMounts.includePrefixes.includes("vendor/ts-lib/src"));
            assert.ok(tsMounts.includePrefixes.includes("dist/shared-ref"));
            assert.ok(tsMounts.includePrefixes.includes("vendor/ws-pkg"));
            assert.ok(tsMounts.includePrefixes.includes("vendor/file-dep"));
            assert.ok(tsMounts.exactFiles.includes("build/gen-util/index.ts"));
            assert.equal(
                tsMounts.includePrefixes.some((p) => p.includes("ignored-dump")),
                false,
            );

            // 2. Cargo, Go, and Python manifests
            const cargoRoot = makeTmp();
            writeFiles(cargoRoot, {
                "Cargo.toml": [
                    "[workspace]",
                    'members = ["vendor/my-crate"]',
                    "[dependencies]",
                    'local_rs = { path = "vendor/local-rs" }',
                ].join("\n"),
                "vendor/my-crate/src/lib.rs": "pub fn hi() {}\n",
                "vendor/local-rs/src/lib.rs": "pub fn loc() {}\n",
                "vendor/unused-rs/src/lib.rs": "pub fn nope() {}\n",
            });
            const cargoMounts = discoverManifestMounts(cargoRoot, { noCache: true });
            assert.ok(cargoMounts.includePrefixes.includes("vendor/my-crate"));
            assert.ok(cargoMounts.includePrefixes.includes("vendor/local-rs"));
            assert.equal(cargoMounts.includePrefixes.includes("vendor/unused-rs"), false);

            const goRoot = makeTmp();
            writeFiles(goRoot, {
                "go.mod": ["module example.com/app", "replace example.com/localgo => ./build/local-go"].join("\n"),
                "build/local-go/go.go": "package localgo\nfunc Ping() {}\n",
                "vendor/modules.txt": "# example.com/vendored v0.0.0\n",
                "vendor/vendored/lib.go": "package vendored\nfunc V() {}\n",
            });
            const goMounts = discoverManifestMounts(goRoot, { noCache: true });
            assert.ok(goMounts.includePrefixes.includes("build/local-go"));
            assert.ok(goMounts.includePrefixes.includes("vendor"));

            const pyRoot = makeTmp();
            writeFiles(pyRoot, {
                "pyproject.toml": ["[tool.uv.sources]", 'mylib = { path = "vendor/py-local" }'].join("\n"),
                "vendor/py-local/mod.py": "def helper():\n    return 1\n",
                "vendor/ignored-py/nope.py": "def nope():\n    return 0\n",
            });
            const pyMounts = discoverManifestMounts(pyRoot, { noCache: true });
            assert.ok(pyMounts.includePrefixes.includes("vendor/py-local"));
            assert.equal(pyMounts.includePrefixes.includes("vendor/ignored-py"), false);

            // Manual relative --include-dir prefix via CLI
            const cliRoot = makeTmp();
            writeFiles(cliRoot, {
                "src/index.ts": "export const x = 1;\n",
                "vendor/manual-only/keep.ts": "export const keep = 1;\n",
                "vendor/other/skip.ts": "export const skip = 2;\n",
            });
            const cliBin = join(process.cwd(), "bin/plexer.js");
            execFileSync(process.execPath, [cliBin, "build", cliRoot, "--include-dir", "vendor/manual-only"], {
                env: { ...process.env, PLEXER_NO_DAEMON: "1" },
                stdio: "pipe",
            });
            const g = readWiring(cliRoot);
            assert.ok(g.nodes.some((n) => n.path === "vendor/manual-only/keep.ts"));
            assert.equal(
                g.nodes.some((n) => n.path === "vendor/other/skip.ts"),
                false,
            );
        });

        it("wires Luau+Lua dependencies (table.freeze, setmetatable, __index, getfenv, Rojo instance_ref), ranking, and health isolation", async () => {
            assert.equal(reachable("src/Client/UI/init.luau", "vendor/f3x/Core/init.lua"), true);

            const root = makeTmp();
            writeFiles(root, {
                "default.project.json": JSON.stringify({
                    name: "kohls-mini",
                    tree: {
                        $path: "src",
                        Shared: { $path: "src/Shared" },
                        Flux: { $path: "vendor/flux" },
                        Z: { $path: "vendor/z" },
                        Server: {
                            $path: "src/Server",
                            Tools: {
                                $className: "Folder",
                                "Building Tools": { $path: "vendor/f3x" },
                            },
                        },
                    },
                }),
                "vendor/flux/default.project.json": JSON.stringify({ name: "Flux", tree: { $path: "src" } }),
                "vendor/flux/src/Async.luau": [
                    "local Async = {}",
                    "function Async.new(fn)",
                    "  return fn",
                    "end",
                    "return Async",
                ].join("\n"),
                "vendor/flux/src/Graph.luau": [
                    "local Graph = {}",
                    "--- Reactive computed signal",
                    "function Graph.computed(fn)",
                    "  return fn()",
                    "end",
                    "function Graph.signal(v)",
                    "  return v",
                    "end",
                    "return table.freeze(Graph)",
                ].join("\n"),
                "vendor/flux/src/init.luau": [
                    'local Async = require("@self/Async")',
                    'local Graph = require("@self/Graph")',
                    "local FluxMT = { __call = function(_, v) return Graph.signal(v) end }",
                    "local Flux = table.freeze(setmetatable({",
                    "  async = Async.new,",
                    "  computed = Graph.computed,",
                    "  signal = Graph.signal,",
                    "}, FluxMT))",
                    "return Flux",
                ].join("\n"),
                "vendor/z/default.project.json": JSON.stringify({ name: "Z", tree: { $path: "src" } }),
                "vendor/z/src/init.luau": [
                    "local Z = {}",
                    "function Z.des(schema, buf)",
                    "  return buf",
                    "end",
                    "return Z",
                ].join("\n"),
                "vendor/f3x/default.project.json": JSON.stringify({
                    name: "Building Tools",
                    tree: {
                        $className: "Tool",
                        Core: { $path: "Core" },
                        Loader: { $path: "Loader" },
                        Libraries: { $path: "Libraries" },
                    },
                }),
                "vendor/f3x/Libraries/Support.lua": [
                    "local Support = {}",
                    "function Support.Call(fn, arg)",
                    "  return fn(arg)",
                    "end",
                    "return Support",
                ].join("\n"),
                "vendor/f3x/Core/init.lua": [
                    "local Core = getfenv(0)",
                    "local Tool = script.Parent",
                    "Support = require(Tool.Libraries.Support)",
                    "function AssignHotkey(key, cb)",
                    "  return cb(key)",
                    "end",
                    "function Core.Helper()",
                    "  -- vendored lint bait: wait(1) should NOT pollute scored health",
                    "  wait(1)",
                    "  return 1",
                    "end",
                    "return Core",
                ].join("\n"),
                "vendor/f3x/Loader/init.lua": [
                    "local Tool = script.Parent",
                    "local Core = require(Tool:WaitForChild('Core'))",
                    "Core.AssignHotkey('Z', Core.Support.Call)",
                    "local SharedApi = require(script.Parent.Parent.Parent.Parent.Shared.ExposedToVendor)",
                    "SharedApi.pingFromVendor()",
                ].join("\n"),
                "src/Shared/ExposedToVendor.luau": [
                    "local Exposed = {}",
                    "function Exposed.pingFromVendor()",
                    "  return 1",
                    "end",
                    "return Exposed",
                ].join("\n"),
                "src/init.luau": [
                    "local Server = script:WaitForChild('Server')",
                    "local _K = {",
                    "  Flux = require(script:WaitForChild('Flux')),",
                    "  Z = require(script:WaitForChild('Z')),",
                    "  Tools = Server and Server:WaitForChild('Tools', 5),",
                    "}",
                    "return _K",
                ].join("\n"),
                "src/Client/UI/init.luau": [
                    "local Package = script.Parent.Parent",
                    "local Flux = require(Package:WaitForChild('Flux'))",
                    "local UI = {}",
                    "setmetatable(UI, { __index = Flux })",
                    "return UI",
                ].join("\n"),
                "src/Client/Widget.luau": [
                    "local UI = require(script.Parent.UI)",
                    "--- Compute widget badge layout",
                    "local function computeBadge()",
                    "  return UI.computed(function() return 1 end)",
                    "end",
                    "return { computeBadge = computeBadge }",
                ].join("\n"),
                "src/Server/Main.luau": [
                    "return function(_K)",
                    "  local s = _K.Flux.signal(10)",
                    "  local d = _K.Z.des({}, s)",
                    "  local tool = _K.Tools:WaitForChild('Building Tools', 5)",
                    "  return d, tool",
                    "end",
                ].join("\n"),
                "vendor/flux/src/SharedHelper.luau": [
                    "local M = {}",
                    "--- Render reactive badge state",
                    "function M.renderBadge()",
                    "  return 1",
                    "end",
                    "return M",
                ].join("\n"),
                "src/Shared/BadgeRenderer.luau": [
                    "local M = {}",
                    "--- Render reactive badge state",
                    "function M.renderBadge()",
                    "  return 2",
                    "end",
                    "return M",
                ].join("\n"),
            });

            await buildGraph(root);
            const graph = readWiring(root);

            // Dependency tags present ONLY on vendor/dependency nodes
            const fluxNodes = graph.nodes.filter((n) => n.path.startsWith("vendor/flux/"));
            const srcNodes = graph.nodes.filter((n) => n.path.startsWith("src/"));
            assert.ok(fluxNodes.length > 0);
            assert.ok(fluxNodes.every((n) => n.dependency === true));
            assert.ok(srcNodes.every((n) => n.dependency === undefined));

            // Symbol resolution & callers across src/ <-> vendor/
            const computedRes = resolveSymbol(graph, "Flux.computed");
            assert.equal(computedRes[0]?.id, "vendor/flux/src/Graph.luau#computed");

            const asyncRes = resolveSymbol(graph, "Flux.async");
            assert.equal(asyncRes[0]?.id, "vendor/flux/src/Async.luau#new");

            const cliBin = join(process.cwd(), "bin/plexer.js");
            const runCallers = (sym) =>
                execFileSync(process.execPath, [cliBin, "callers", sym, root], {
                    env: { ...process.env, PLEXER_NO_DAEMON: "1" },
                    encoding: "utf8",
                });

            const computedOut = runCallers("Flux.computed");
            assert.ok(
                computedOut.includes("src/Client/Widget.luau"),
                "Widget.luau calling UI.computed via __index delegation must link to vendor/flux/src/Graph.luau#computed",
            );

            const desOut = runCallers("Z.des");
            assert.ok(desOut.includes("src/Server/Main.luau"));

            const hotkeyOut = runCallers("Core.AssignHotkey");
            assert.ok(hotkeyOut.includes("vendor/f3x/Loader/init.lua"));

            assert.ok(
                graph.edges.some(
                    (e) =>
                        e.source.startsWith("src/Server/Main.luau") &&
                        e.target.startsWith("vendor/f3x/") &&
                        e.relation === "references",
                ),
                "Rojo WaitForChild('Building Tools') must wire reference edge into vendor/f3x",
            );

            // Ranking: generic tie prefers first-party src/ over vendor/; explicit Flux query surfaces vendor/flux
            const genericPtrs = pointersFor(root, "renderBadge");
            const firstSrcIdx = genericPtrs.findIndex((p) => p.startsWith("src/Shared/BadgeRenderer.luau"));
            const firstVenIdx = genericPtrs.findIndex((p) => p.startsWith("vendor/flux/src/SharedHelper.luau"));
            assert.ok(firstSrcIdx !== -1 && (firstVenIdx === -1 || firstSrcIdx < firstVenIdx));

            const explicitPtrs = pointersFor(root, "Flux.computed");
            assert.ok(explicitPtrs.some((p) => p.startsWith("vendor/flux/src/Graph.luau")));

            // Health isolation: zero vendor issues, while vendor incoming edge keeps ExposedToVendor.pingFromVendor alive
            const scan = await runHealthScan(root, { stateless: true });
            const allIssues = scan.findings ?? [];
            assert.equal(
                allIssues.some((i) => String(i.file || "").startsWith("vendor/")),
                false,
                "health scan must not emit findings for vendor/ files",
            );
            assert.equal(
                allIssues.some(
                    (i) =>
                        (i.rule === "dead_export" || i.rule === "dead_module") &&
                        i.file === "src/Shared/ExposedToVendor.luau",
                ),
                false,
                "src export called only by vendor/ file must not be flagged as dead_export",
            );
        });

        it("detects edits inside manifest-mounted vendor/ subtrees and default.project.json in probeDrift and dirty-cone rebuilds", async () => {
            const root = makeTmp();
            writeFiles(root, {
                "default.project.json": JSON.stringify({
                    name: "drift-demo",
                    tree: { $path: "src", Flux: { $path: "vendor/flux" } },
                }),
                "vendor/flux/default.project.json": JSON.stringify({ name: "Flux", tree: { $path: "src" } }),
                "vendor/flux/src/init.luau": "local Flux = {} function Flux.ping() return 1 end return Flux\n",
                "src/init.luau": "local Flux = require(script:WaitForChild('Flux'))\nreturn Flux.ping()\n",
            });

            await buildGraph(root);
            const outDir = join(root, "plexer");

            // Clean probe initially
            let drift = probeDrift(root, outDir);
            assert.deepEqual({ c: drift.changed, a: drift.added, r: drift.removed }, { c: [], a: [], r: [] });

            // Edit mounted vendor file
            await new Promise((r) => setTimeout(r, 15));
            writeFileSync(
                join(root, "vendor/flux/src/init.luau"),
                "local Flux = {} function Flux.ping() return 2 end function Flux.pong() return 3 end return Flux\n",
                "utf8",
            );
            drift = probeDrift(root, outDir);
            assert.deepEqual(drift.changed, ["vendor/flux/src/init.luau"]);

            await buildGraph(root);
            const afterEditCheck = await checkGraph(root);
            assert.equal(afterEditCheck.ok, true);
            const updatedGraph = readWiring(root);
            assert.ok(updatedGraph.nodes.some((n) => n.id === "vendor/flux/src/init.luau#pong"));

            // Add new file inside mounted vendor/flux/src
            await new Promise((r) => setTimeout(r, 15));
            writeFileSync(join(root, "vendor/flux/src/NewMod.luau"), "return {}\n", "utf8");
            drift = probeDrift(root, outDir);
            assert.deepEqual(drift.added, ["vendor/flux/src/NewMod.luau"]);
            await buildGraph(root);

            // Modify nested vendor/flux/default.project.json -> detected via fp.configs & config_hash
            await new Promise((r) => setTimeout(r, 15));
            writeFileSync(
                join(root, "vendor/flux/default.project.json"),
                JSON.stringify({ name: "FluxRenamed", tree: { $path: "src" } }),
                "utf8",
            );
            drift = probeDrift(root, outDir);
            assert.ok(drift.changed.includes("vendor/flux/default.project.json"));
            const staleCheck = await checkGraph(root);
            assert.equal(staleCheck.ok, false);
            assert.equal(staleCheck.configStale, true);
        });
    });
});

describe("artifacts: routes and communities", () => {
    test("extracts cross-language HTTP route mount_link edges between TS frontend and Python backend", async (t) => {
        const repo = mkdtempSync(join(tmpdir(), "plexer-http-routes-"));
        t.after(() => rmSync(repo, { recursive: true, force: true }));
        mkdirSync(join(repo, "server"), { recursive: true });
        mkdirSync(join(repo, "web"), { recursive: true });

        writeFileSync(
            join(repo, "server", "billing.py"),
            [
                "from fastapi import APIRouter",
                "router = APIRouter()",
                '@router.post("/api/v1/billing/charge")',
                "def charge_invoice(payload):",
                '    return {"ok": True}',
                "",
            ].join("\n"),
        );
        writeFileSync(
            join(repo, "web", "checkout.ts"),
            [
                "export async function submitCheckout(body: string) {",
                '    return fetch("/api/v1/billing/charge", { method: "POST", body });',
                "}",
                "",
            ].join("\n"),
        );

        await buildGraph(repo);
        const g = loadGraphCached(contextDirFor(repo));
        const routeEdge = g.edges.find(
            (e) => e.relation === "mount_link" && e.source === "web/checkout.ts" && e.target === "server/billing.py",
        );
        assert.ok(routeEdge, "expected cross-language mount_link from web/checkout.ts to server/billing.py");
        assert.equal(routeEdge.refKind, "http_route");
    });

    test("computeSubsystemCommunities produces deterministic clusters and bridges in buildRepoMap", async (t) => {
        const repo = mkdtempSync(join(tmpdir(), "plexer-communities-"));
        t.after(() => rmSync(repo, { recursive: true, force: true }));
        mkdirSync(join(repo, "src", "billing"), { recursive: true });
        mkdirSync(join(repo, "src", "auth"), { recursive: true });

        writeFileSync(join(repo, "src", "auth", "token.js"), "export function verifyToken(t) { return Boolean(t); }\n");
        writeFileSync(
            join(repo, "src", "auth", "session.js"),
            'import { verifyToken } from "./token.js";\nexport function loadSession(t) { return verifyToken(t); }\n',
        );
        writeFileSync(join(repo, "src", "billing", "tax.js"), "export function calcTax(n) { return n * 0.1; }\n");
        writeFileSync(
            join(repo, "src", "billing", "invoice.js"),
            'import { calcTax } from "./tax.js";\nimport { loadSession } from "../auth/session.js";\nexport function createInvoice(t, n) { return loadSession(t) ? calcTax(n) : 0; }\n',
        );

        await buildGraph(repo);
        const graph = loadGraphCached(contextDirFor(repo));
        const c1 = computeSubsystemCommunities(graph);
        const c2 = computeSubsystemCommunities(graph);
        assert.deepEqual(c1, c2, "community clustering must be byte-for-byte deterministic");
        assert.ok(c1.clusters.length >= 2, `expected at least 2 clusters, got ${c1.clusters.length}`);
        assert.ok(c1.bridges.length >= 1, "expected at least 1 cross-cluster bridge");

        const map = buildRepoMap(graph, { includeClusters: true });
        const formatted = formatRepoMap(map);
        assert.match(formatted, /clusters:/);
        assert.match(formatted, /cluster bridges:/);
    });
});

describe("artifacts: repo boundaries", () => {
    function fixture(t) {
        const root = mkdtempSync(join(tmpdir(), "plexer-boundary-"));
        t.after(() => rmSync(root, { recursive: true, force: true }));
        return root;
    }

    test("an outer index cannot take over a nested Git repository or worktree", (t) => {
        const outer = fixture(t);
        mkdirSync(join(outer, ".git"));
        mkdirSync(join(outer, "plexer"));
        writeFileSync(join(outer, "plexer", "wiring.json"), "{}");
        for (const inner of [join(outer, "nested"), join(outer, ".codex", "worktrees", "trial", "app")]) {
            const src = join(inner, "pkg", "src");
            mkdirSync(src, { recursive: true });
            writeFileSync(join(inner, ".git"), "gitdir: ../metadata");
            writeFileSync(join(dirname(src), "package.json"), "{}");
            assert.deepEqual(nearestPlexerRoot(src), { root: inner, levels: 2 });
            assert.equal(findNearestRepoAncestor(join(src, "item.ts")), inner);
        }
        assert.equal(isBoundaryDir(join(outer, ".codex", "sessions")), true);
    });

    test("host and system temporary directories stay boundaries after a temp override", (t) => {
        const outer = fixture(t);
        const key = process.platform === "win32" ? "TEMP" : "TMPDIR";
        const previous = process.env[key];
        t.after(() => {
            if (previous === undefined) delete process.env[key];
            else process.env[key] = previous;
        });
        process.env[key] = outer;
        mkdirSync(join(outer, ".git"));
        const child = join(outer, "scratch");
        mkdirSync(child);
        assert.equal(findRepoRoot(child), null);
        assert.equal(nearestPlexerRoot(child).root, child);
        assert.equal(findNearestRepoAncestor(child), null);
        assert.ok(isBoundaryDir(parse(resolve(child)).root));
        if (process.platform !== "win32") {
            assert.ok(isBoundaryDir("/tmp"));
            assert.ok(isBoundaryDir("/var/tmp"));
        }
    });
});

test("a documentation root and a step's directory decide where a path starts", async (t) => {
    const root = makeTrackedTempDir(t);
    writeFiles(root, {
        "docs/conf.py": "project = 'kit'\n",
        "docs/guide/start.rst": "See :doc:`/guide/next` and :doc:`/gone`.\n",
        "docs/guide/next.rst": "Next.\n",
        "tools/size/scripts/measure.sh": "echo 1\n",
        ".github/workflows/ci.yml":
            "jobs:\n  size:\n    steps:\n      - run: |\n          bash scripts/measure.sh\n        working-directory: tools/size\n      - run: bash scripts/lost.sh\n",
    });
    await buildGraph(root);
    const links = loadGraphCached(join(root, "plexer"))
        .edges.filter((e) => /_link$/.test(e.relation))
        .map((e) => `${e.source} ${e.target}${e.broken ? " broken" : ""}`);
    assert.deepEqual(links.sort(), [
        ".github/workflows/ci.yml scripts/lost.sh broken",
        ".github/workflows/ci.yml tools/size",
        ".github/workflows/ci.yml tools/size/scripts/measure.sh",
        "docs/guide/start.rst docs/gone broken",
        "docs/guide/start.rst docs/guide/next.rst",
    ]);
});
