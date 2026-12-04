import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { runAutofix } from "../src/health/autofix.js";
import { runGraphChecks } from "../src/health/graph-checks.js";
import { buildGraphCheckTopology } from "../src/health/graph-topology.js";
import { runRepoIntegrityChecks } from "../src/health/repo-integrity.js";
import { runSourceChecks } from "../src/health/source-checks.js";
import { loadIgnoreRules } from "../src/health/zones.js";

function withTempRepo(fn) {
    const dir = mkdtempSync(join(tmpdir(), "plexer-v34-"));
    try {
        return fn(dir);
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
}

function writeRepoFiles(rootDir, files) {
    for (const [rel, content] of Object.entries(files)) {
        const abs = join(rootDir, rel);
        mkdirSync(dirname(abs), { recursive: true });
        writeFileSync(abs, content, "utf8");
    }
}

function createReader(rootDir) {
    return (relPath) => {
        try {
            return readFileSync(join(rootDir, relPath), "utf8").split(/\r?\n/);
        } catch {
            return [];
        }
    };
}

describe("plexer-health v34 detector precision & M1 hardening", () => {
    it("FP #1: skips fixture/test drift paths by default and inspects them when explicitly --in scoped", () => {
        withTempRepo((repo) => {
            writeRepoFiles(repo, {
                "README.md": "# Root\nSee [valid](docs/ok.md).\n",
                "docs/ok.md": "# Ok\n",
                "bench/fixtures/extract-gt/_artifacts/README.md": "# Fixture\nSee [broken](docs/missing.md).\n",
                "bench/fixtures/extract-gt/_artifacts/web/index.html": '<link rel="stylesheet" href="../src/styles/missing.css">\n',
                "test/README.md": "# Test Doc\nSee [broken](./missing-test.md).\n",
                "src/app.js": "export function main() { return 1; }\n",
            });

            const graphWithArtifactEdges = {
                nodes: [
                    { id: "src/app.js", kind: "file", path: "src/app.js", lineCount: 1 },
                    { id: "bench/fixtures/extract-gt/_artifacts/README.md", kind: "doc", path: "bench/fixtures/extract-gt/_artifacts/README.md", artifact: true },
                    { id: "bench/fixtures/extract-gt/_artifacts/web/index.html", kind: "web", path: "bench/fixtures/extract-gt/_artifacts/web/index.html", artifact: true },
                    { id: "test/README.md", kind: "doc", path: "test/README.md", artifact: true },
                ],
                edges: [
                    {
                        source: "bench/fixtures/extract-gt/_artifacts/README.md",
                        target: "bench/fixtures/extract-gt/_artifacts/docs/missing.md",
                        relation: "doc_link",
                        sites: [2],
                        meta: { rawRef: "docs/missing.md", refKind: "md_link", broken: true, reason: "missing_target" },
                    },
                    {
                        source: "bench/fixtures/extract-gt/_artifacts/web/index.html",
                        target: "bench/fixtures/extract-gt/_artifacts/src/styles/missing.css",
                        relation: "asset_link",
                        sites: [1],
                        meta: { rawRef: "../src/styles/missing.css", refKind: "href", broken: true, reason: "missing_target" },
                    },
                    {
                        source: "test/README.md",
                        target: "test/missing-test.md",
                        relation: "doc_link",
                        sites: [2],
                        meta: { rawRef: "./missing-test.md", refKind: "md_link", broken: true, reason: "missing_target" },
                    },
                ],
            };

            const ctx = buildGraphCheckTopology(graphWithArtifactEdges);
            const zoneMap = new Map([
                ["src/app.js", "production"],
                ["test/README.md", "test"],
            ]);
            const ignoreRules = loadIgnoreRules(repo, []);
            const readLines = createReader(repo);

            // Default unscoped scan must suppress fixture & test drift
            const unscoped = runRepoIntegrityChecks(ctx, readLines, zoneMap, ignoreRules, { rootDir: repo, inScoped: false });
            assert.equal(unscoped.issues.filter((i) => i.detector === "doc_drift").length, 0);
            assert.equal(unscoped.issues.filter((i) => i.detector === "manifest_drift").length, 0);

            // Standalone doc_drift fallback (no doc_link edges) must also skip fixture & test docs
            const ctxMinimal = buildGraphCheckTopology({
                nodes: [{ id: "src/app.js", kind: "file", path: "src/app.js", lineCount: 1 }],
                edges: [],
            });
            const standaloneUnscoped = runRepoIntegrityChecks(ctxMinimal, readLines, zoneMap, ignoreRules, { rootDir: repo, inScoped: false });
            assert.equal(standaloneUnscoped.issues.filter((i) => i.detector === "doc_drift").length, 0);

            // Explicit --in scope targeting bench/fixtures must inspect fixture drift
            const scopedFilter = (p) => p.startsWith("bench/fixtures/");
            const scoped = runRepoIntegrityChecks(ctx, readLines, zoneMap, ignoreRules, {
                rootDir: repo,
                fileFilter: scopedFilter,
                inScoped: true,
            });
            assert.ok(scoped.issues.some((i) => i.detector === "doc_drift" && i.file === "bench/fixtures/extract-gt/_artifacts/README.md"));
            assert.ok(scoped.issues.some((i) => i.detector === "manifest_drift" && i.file === "bench/fixtures/extract-gt/_artifacts/web/index.html"));
        });
    });

    it("FP #3: does not double-count nested inner function lines/complexity inside an enclosing outer function", () => {
        const lines = [
            "export function outerRunner(tree) {",
            "    const visited = [];",
            "    function walk(node, depth) {",
            "        if (!node) return;",
            "        if (depth > 10) {",
            "            if (node.a && node.b || node.c) {",
            "                for (const child of node.children || []) {",
            "                    if (child.kind === 'x' && child.ok) {",
            "                        while (child.next) {",
            "                            if (child.flag || child.alt) {",
            "                                if (child.deep && child.extra) {",
            "                                    visited.push(child);",
            "                                }",
            "                            }",
            "                            child = child.next;",
            "                        }",
            "                    } else if (child.kind === 'y') {",
            "                        walk(child, depth + 1);",
            "                    }",
            "                }",
            "            }",
            "        }",
            "    }",
            "    walk(tree, 0);",
            "    return visited;",
            "}",
        ];

        const graph = {
            nodes: [
                { id: "src/tree.js", kind: "file", path: "src/tree.js", lineCount: lines.length },
                { id: "src/tree.js::outerRunner", kind: "function", name: "outerRunner", path: "src/tree.js", span: `L1-L${lines.length}`, exported: true },
                { id: "src/tree.js::walk", kind: "function", name: "walk", path: "src/tree.js", span: "L3-L23", exported: false },
            ],
            edges: [],
        };
        const zoneMap = new Map([["src/tree.js", "production"]]);
        const ignoreRules = { isIgnored: () => false };
        const readLines = (p) => (p === "src/tree.js" ? lines : []);

        const res = runGraphChecks(graph, readLines, zoneMap, ignoreRules, new Set(["cohesion"]));
        const monsters = res.issues.filter((i) => i.detector === "monster_functions");

        assert.equal(monsters.length, 1, `expected only nested walk() to be flagged, got: ${monsters.map((m) => m.identifier).join(", ")}`);
        assert.equal(monsters[0].identifier, "walk");
    });

    it("FP #4: clusters enum_bypasses on bare variable names by >=2 shared literals per file pair", () => {
        const files = {
            // Unrelated domain A: git subcommands (`sub`)
            "src/git-a.js": 'export function g1(sub) { if (sub === "status" || sub === "diff" || sub === "rebase") return 1; return 0; }\n',
            "src/git-b.js": 'export function g2(sub) { if (sub === "status" || sub === "diff" || sub === "cherry") return 2; return 0; }\n',
            // Unrelated domain B: health subcommands (`sub`) sharing only 1 coincidental literal ("status")
            "src/health-a.js": 'export function h1(sub) { if (sub === "status" || sub === "scan" || sub === "next") return 3; return 0; }\n',
            "src/health-b.js": 'export function h2(sub) { if (sub === "status" || sub === "scan" || sub === "next") return 4; return 0; }\n',
            // True 3-file bare-variable enum cluster (`stage`) sharing >=2 identical literals per pair
            "src/pipe-1.js": 'export function p1(stage) { if (stage === "queued" || stage === "running") return 1; return 0; }\n',
            "src/pipe-2.js": 'export function p2(stage) { if (stage === "queued" || stage === "running") return 2; return 0; }\n',
            "src/pipe-3.js": 'export function p3(stage) { if (stage === "queued" || stage === "running" || stage === "done") return 3; return 0; }\n',
        };
        const graph = {
            nodes: Object.keys(files).map((p) => ({ id: p, kind: "file", path: p, lineCount: 1 })),
            edges: [],
        };
        const zoneMap = new Map(Object.keys(files).map((p) => [p, "production"]));
        const ignoreRules = { isIgnored: () => false };
        const readLines = (p) => (files[p] ? files[p].split("\n") : []);

        const res = runSourceChecks(graph, readLines, zoneMap, ignoreRules, new Set(["types"]));
        const enumIssues = res.issues.filter((i) => i.detector === "enum_bypasses");

        assert.equal(
            enumIssues.some((i) => i.identifier === "sub"),
            false,
            "disjoint 2-file sub clusters sharing <=1 literal must not merge into an enum_bypasses finding",
        );
        const stageIssue = enumIssues.find((i) => i.identifier === "stage");
        assert.ok(stageIssue, "3-file cluster sharing >=2 identical literals on `stage` should still be detected");
        assert.equal(stageIssue.detail.files.length, 3);
    });

    it("M1 JS dependency_health: ignores block-comment/string/template imports, resolves nearest package.json, and distinguishes try/catch vs try/finally", () => {
        withTempRepo((repo) => {
            const filler = "const pad = 1;\n".repeat(60); // > 800 chars, beyond old 600-char lookback
            writeRepoFiles(repo, {
                "package.json": JSON.stringify({
                    name: "root-app",
                    dependencies: { "root-used": "^1.0.0" },
                }),
                "src/index.js": [
                    'import ok from "root-used";',
                    "/*",
                    'import ghostBlock from "phantom-in-block-comment";',
                    "*/",
                    "const fakeStr = 'import ghostStr from \"phantom-in-string\";';",
                    "const fakeTpl = `",
                    'import ghostTpl from "phantom-in-template";',
                    "`;",
                    "export async function run() {",
                    "    try {",
                    filler,
                    '        await import("optional-far-try-catch");',
                    "    } catch {",
                    "        return ok;",
                    "    }",
                    "    try {",
                    '        await import("unhandled-try-finally");',
                    "    } finally {",
                    "        void fakeStr; void fakeTpl;",
                    "    }",
                    "}",
                ].join("\n"),
                "sidecars/worker/package.json": JSON.stringify({
                    name: "sidecar-worker",
                    dependencies: { "sidecar-only-pkg": "^2.0.0" },
                }),
                "sidecars/worker/index.js": [
                    'import tool from "sidecar-only-pkg";',
                    'import missing from "sidecar-missing-pkg";',
                    "export const out = [tool, missing];",
                ].join("\n"),
            });

            const ctx = buildGraphCheckTopology({
                nodes: [
                    { id: "src/index.js", kind: "file", path: "src/index.js", lineCount: 80 },
                    { id: "sidecars/worker/index.js", kind: "file", path: "sidecars/worker/index.js", lineCount: 3 },
                ],
                edges: [],
            });
            const zoneMap = new Map([
                ["src/index.js", "production"],
                ["sidecars/worker/index.js", "production"],
            ]);
            const ignoreRules = loadIgnoreRules(repo, []);
            const res = runRepoIntegrityChecks(ctx, createReader(repo), zoneMap, ignoreRules, { rootDir: repo });
            const depIds = res.issues.filter((i) => i.detector === "dependency_health").map((i) => i.identifier);

            assert.equal(depIds.includes("phantom-in-block-comment"), false);
            assert.equal(depIds.includes("phantom-in-string"), false);
            assert.equal(depIds.includes("phantom-in-template"), false);
            assert.equal(depIds.includes("optional-far-try-catch"), false, "try/catch beyond 600 chars must remain exempt");
            assert.equal(depIds.includes("sidecar-only-pkg"), false, "nearest ancestor sidecars/worker/package.json must satisfy sidecar-only-pkg");
            assert.ok(depIds.includes("unhandled-try-finally"), "try/finally without catch must not exempt phantom import");
            assert.ok(depIds.includes("sidecar-missing-pkg"), "undeclared import in sidecar must still be reported");
        });
    });

    it("M1 pyproject.toml: anchors [project] dependencies (ignores dev-dependencies) and resolves PyPI module aliases", () => {
        withTempRepo((repo) => {
            writeRepoFiles(repo, {
                "pyproject.toml": [
                    "[tool.custom]",
                    'dev-dependencies = ["only-in-dev>=1.0"]',
                    "",
                    "[project]",
                    'name = "demo"',
                    "dependencies = [",
                    '    "PyYAML>=6.0",',
                    '    "Pillow>=10.0",',
                    '    "scikit-learn>=1.4",',
                    '    "beautifulsoup4>=4.12",',
                    '    "python-dotenv>=1.0",',
                    '    "opencv-python-headless>=4.9",',
                    '    "python-dateutil>=2.8",',
                    '    "pycryptodome>=3.19",',
                    '    "psycopg2-binary>=2.9",',
                    '    "attrs>=23.0",',
                    '    "PyJWT>=2.8",',
                    '    "ruamel.yaml>=0.18",',
                    '    "google-protobuf>=4.25",',
                    "]",
                ].join("\n"),
                "src/app.py": [
                    "import yaml",
                    "from PIL import Image",
                    "import sklearn",
                    "import bs4",
                    "import dotenv",
                    "import cv2",
                    "import dateutil",
                    "from Crypto.Cipher import AES",
                    "import psycopg2",
                    "import attr",
                    "import jwt",
                    "import ruamel",
                    "from google.protobuf import descriptor",
                    "import only_in_dev",
                ].join("\n"),
            });

            const ctx = buildGraphCheckTopology({
                nodes: [{ id: "src/app.py", kind: "file", path: "src/app.py", lineCount: 15 }],
                edges: [],
            });
            const zoneMap = new Map([["src/app.py", "production"]]);
            const ignoreRules = loadIgnoreRules(repo, []);
            const res = runRepoIntegrityChecks(ctx, createReader(repo), zoneMap, ignoreRules, { rootDir: repo });
            const depIds = res.issues.filter((i) => i.detector === "dependency_health").map((i) => i.identifier);

            assert.deepEqual(depIds, ["only_in_dev"], "all PyPI aliases must resolve cleanly and dev-dependencies must not match [project].dependencies");
        });
    });

    it("M1 go.mod: ignores replace/exclude/retract directives while flagging unused direct requires", () => {
        withTempRepo((repo) => {
            writeRepoFiles(repo, {
                "go.mod": [
                    "module example.com/app",
                    "",
                    "go 1.22",
                    "",
                    "require (",
                    "    github.com/used/pkg v1.0.0",
                    "    github.com/unused/pkg v1.2.3",
                    "    github.com/indirect/dep v0.4.0 // indirect",
                    ")",
                    "",
                    "replace (",
                    "    github.com/replaced/orig v1.0.0 => github.com/replaced/fork v1.0.1",
                    ")",
                    "replace github.com/single/replaced v0.1.0 => ../local",
                    "exclude github.com/excluded/bad v0.2.0",
                    "retract (",
                    "    v0.0.1",
                    ")",
                ].join("\n"),
                "main.go": [
                    "package main",
                    'import "github.com/used/pkg/sub"',
                    "func main() { sub.Run() }",
                ].join("\n"),
            });

            const ctx = buildGraphCheckTopology({
                nodes: [{ id: "main.go", kind: "file", path: "main.go", lineCount: 3 }],
                edges: [],
            });
            const zoneMap = new Map([["main.go", "production"]]);
            const ignoreRules = loadIgnoreRules(repo, []);
            const res = runRepoIntegrityChecks(ctx, createReader(repo), zoneMap, ignoreRules, { rootDir: repo });
            const depIds = res.issues.filter((i) => i.detector === "dependency_health").map((i) => i.identifier);

            assert.deepEqual(depIds, ["github.com/unused/pkg"]);
        });
    });

    it("M1 manifest & doc paths: traverses 3-level package.json exports and decodes percent-encoded markdown links", () => {
        withTempRepo((repo) => {
            writeRepoFiles(repo, {
                "package.json": JSON.stringify({
                    name: "deep-exports",
                    exports: {
                        ".": {
                            node: {
                                import: "./src/missing-esm.js",
                                require: "./src/present.cjs",
                            },
                        },
                    },
                }),
                "src/present.cjs": "module.exports = {};\n",
                "docs/My Guide.md": "# Guide with spaces\n",
                "README.md": [
                    "# Demo",
                    "Valid encoded link: [My Guide](docs/My%20Guide.md).",
                    "Broken encoded link: [Missing](docs/Not%20Here.md).",
                ].join("\n"),
            });

            const ctx = buildGraphCheckTopology({
                nodes: [{ id: "src/present.cjs", kind: "file", path: "src/present.cjs", lineCount: 1 }],
                edges: [],
            });
            const zoneMap = new Map([["src/present.cjs", "production"]]);
            const ignoreRules = loadIgnoreRules(repo, []);
            const res = runRepoIntegrityChecks(ctx, createReader(repo), zoneMap, ignoreRules, { rootDir: repo });

            const manifestIds = res.issues.filter((i) => i.detector === "manifest_drift").map((i) => i.identifier);
            const docIds = res.issues.filter((i) => i.detector === "doc_drift").map((i) => i.identifier);

            assert.deepEqual(manifestIds, ["./src/missing-esm.js"]);
            assert.deepEqual(docIds, ["docs/Not%20Here.md"]);
        });
    });

    it("H1 autofix: excludes doc_link artifact edges and non-code file nodes when finding unreferenced exports", () => {
        withTempRepo((repo) => {
            writeRepoFiles(repo, {
                "README.md": "# Docs mentioning deadExport\n",
                "src/helper.js": "export function deadExport() {\n    return 42;\n}\n",
            });

            const graph = {
                nodes: [
                    { id: "README.md", kind: "doc", path: "README.md", artifact: true, exported: true, span: "L1-L1", name: "README.md" },
                    { id: "src/helper.js", kind: "file", path: "src/helper.js", lineCount: 3 },
                    { id: "src/helper.js::deadExport", kind: "function", name: "deadExport", path: "src/helper.js", span: "L1-L3", exported: true },
                ],
                edges: [
                    { source: "README.md", target: "src/helper.js::deadExport", relation: "doc_link", sites: [1] },
                ],
            };
            const zoneMap = new Map([["src/helper.js", "production"]]);
            const ignoreRules = loadIgnoreRules(repo, []);

            const fixRes = runAutofix(repo, graph, zoneMap, ignoreRules, "unreferenced-exports", { dryRun: true });
            assert.equal(fixRes.changes.length, 1);
            assert.equal(fixRes.changes[0].file, "src/helper.js");
            assert.equal(fixRes.changes[0].edits[0].fixer, "unreferenced-exports");
            assert.equal(fixRes.changes[0].edits[0].after, "function deadExport() {");
        });
    });
});
