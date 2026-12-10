import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import test from "node:test";
import { dirLabel, moduleIndex, parentDir, shortLabel } from "../src/blast/modules.js";
import { linkTestsForGraph } from "../src/context/test-links.js";
import { buildGraph } from "../src/graph/build.js";
import { writeCards, writeIndex } from "../src/graph/cards.js";
import { extractFile, warmDepthGrammars } from "../src/graph/extract.js";
import { closeSqliteStores, readGraphFromSqlite, sqliteStorePath } from "../src/storage/sqlite-store.js";
import * as worktreeMod from "../src/storage/worktree.js";
import { contextDirFor } from "../src/util/paths.js";

function makeTempDir(prefix) {
    return mkdtempSync(join(tmpdir(), `plexer-q-${prefix}-`));
}

function writeFiles(root, files) {
    for (const [rel, content] of Object.entries(files)) {
        const abs = join(root, rel);
        mkdirSync(join(abs, ".."), { recursive: true });
        writeFileSync(abs, content, "utf8");
    }
}

test("Q12: unwired worktree-delta overlay API is removed while prepareWorktreeDeltaIndex still bootstraps linked worktrees", async () => {
    assert.equal("worktreeDeltaDbPath" in worktreeMod, false, "worktreeDeltaDbPath must be removed");
    assert.equal("writeWorktreeDeltaOverlay" in worktreeMod, false, "writeWorktreeDeltaOverlay must be removed");
    assert.equal("readWorktreeOverlayGraph" in worktreeMod, false, "readWorktreeOverlayGraph must be removed");
    assert.equal(typeof worktreeMod.resolveWorktreeBase, "function");
    assert.equal(typeof worktreeMod.collectWorktreeGitDelta, "function");
    assert.equal(typeof worktreeMod.prepareWorktreeDeltaIndex, "function");

    const parent = makeTempDir("wt-parent");
    const wtRoot = makeTempDir("wt-linked");
    rmSync(wtRoot, { recursive: true, force: true });
    try {
        const git = (cwd, args) => execFileSync("git", args, {
            cwd,
            stdio: ["ignore", "pipe", "pipe"],
            env: {
                ...process.env,
                GIT_AUTHOR_NAME: "Plexer Test",
                GIT_AUTHOR_EMAIL: "test@example.com",
                GIT_COMMITTER_NAME: "Plexer Test",
                GIT_COMMITTER_EMAIL: "test@example.com",
            },
        });
        writeFiles(parent, {
            ".gitignore": "plexer/\n",
            "src/a.js": "export function alpha() { return 1; }\n",
            "src/b.js": "import { alpha } from './a.js';\nexport function beta() { return alpha() + 1; }\n",
        });
        git(parent, ["init", "-q"]);
        git(parent, ["add", "."]);
        git(parent, ["commit", "-q", "-m", "init"]);

        await buildGraph(parent, { graphOnly: true });
        const parentDb = sqliteStorePath(contextDirFor(parent));
        const parentMtime = statSync(parentDb).mtimeMs;

        git(parent, ["worktree", "add", "-q", "-b", "wt-q12", wtRoot]);
        writeFileSync(join(wtRoot, "src/c.js"), "export function gamma() { return 3; }\n", "utf8");

        const prep = worktreeMod.prepareWorktreeDeltaIndex(wtRoot, { computeDelta: true });
        assert.equal(prep.bootstrapped, true, "prepareWorktreeDeltaIndex bootstraps from parent snapshot");
        assert.equal(prep.isWorktree, true);
        assert.deepEqual(prep.delta.added, ["src/c.js"]);
        assert.equal(statSync(parentDb).mtimeMs, parentMtime, "parent SQLite store must not be mutated");

        const second = worktreeMod.prepareWorktreeDeltaIndex(wtRoot);
        assert.equal(second.bootstrapped, false);
        assert.equal(second.alreadyInitialized, true);
    }
    finally {
        closeSqliteStores(contextDirFor(parent));
        closeSqliteStores(contextDirFor(wtRoot));
        rmSync(wtRoot, { recursive: true, force: true });
        rmSync(parent, { recursive: true, force: true });
    }
});

test("Q13a: modules.js drops dead hasConcepts/labelOf scaffolding and PHP require/include extraction works without unreachable handler", async () => {
    const idx = moduleIndex("/unused");
    assert.equal("hasConcepts" in idx, false, "dead hasConcepts property removed");
    assert.equal("labelOf" in idx, false, "dead labelOf property removed");
    assert.equal(idx.conceptOf("src/a.js"), null);
    assert.equal(dirLabel("src/blast/modules.js"), "src/blast/");
    assert.equal(parentDir("src/blast/"), "src/");
    assert.equal(shortLabel("  src/blast/  "), "src/blast/");

    await warmDepthGrammars(["php"]);
    const phpSrc = [
        "<?php",
        "require_once './boot.php';",
        "include './helpers.php';",
        "function run() { return 1; }",
        "",
    ].join("\n");
    const extracted = extractFile("src/app.php", phpSrc, "php");
    const importSpecs = extracted.rawEdges
        .filter((e) => e.relation === "imports")
        .map((e) => e.specifier);
    assert.ok(importSpecs.includes("./boot.php"), `expected ./boot.php import, got ${JSON.stringify(importSpecs)}`);
    assert.ok(importSpecs.includes("./helpers.php"), `expected ./helpers.php import, got ${JSON.stringify(importSpecs)}`);
});

test("Q15: linkTestsForGraph excludes CHA interface_dispatch edges while retaining extracted call/import test links", () => {
    const graph = {
        nodes: [
            { id: "src/service.ts", path: "src/service.ts", kind: "file", name: "service.ts" },
            { id: "src/service.ts#EmailSender.send", path: "src/service.ts", kind: "method", name: "send" },
            { id: "src/other.ts", path: "src/other.ts", kind: "file", name: "other.ts" },
            { id: "src/other.ts#SmsSender.send", path: "src/other.ts", kind: "method", name: "send" },
            { id: "src/real.ts", path: "src/real.ts", kind: "file", name: "real.ts" },
            { id: "src/real.ts#directFn", path: "src/real.ts", kind: "function", name: "directFn" },
            { id: "test/notifier.test.ts", path: "test/notifier.test.ts", kind: "file", name: "notifier.test.ts" },
            { id: "test/notifier.test.ts#runTest", path: "test/notifier.test.ts", kind: "function", name: "runTest" },
        ],
        edges: [
            { source: "src/service.ts", relation: "contains", target: "src/service.ts#EmailSender.send" },
            { source: "src/other.ts", relation: "contains", target: "src/other.ts#SmsSender.send" },
            { source: "src/real.ts", relation: "contains", target: "src/real.ts#directFn" },
            { source: "test/notifier.test.ts", relation: "contains", target: "test/notifier.test.ts#runTest" },
            // Noisy CHA dispatch edges (both confidence-tagged and relation-tagged forms)
            { source: "test/notifier.test.ts#runTest", relation: "calls", target: "src/service.ts#EmailSender.send", confidence: "interface_dispatch" },
            { source: "test/notifier.test.ts#runTest", relation: "interface_dispatch", target: "src/other.ts#SmsSender.send" },
            // Genuine extracted call edge
            { source: "test/notifier.test.ts#runTest", relation: "calls", target: "src/real.ts#directFn", confidence: "extracted" },
        ],
    };

    const links = linkTestsForGraph(graph);
    assert.deepEqual(links.testsForSymbol("src/service.ts#EmailSender.send"), [], "confidence=interface_dispatch must not link test to symbol");
    assert.deepEqual(links.testsForFile("src/service.ts"), [], "confidence=interface_dispatch must not link test to file");
    assert.deepEqual(links.testsForSymbol("src/other.ts#SmsSender.send"), [], "relation=interface_dispatch must not link test to symbol");
    assert.deepEqual(links.testsForFile("src/other.ts"), [], "relation=interface_dispatch must not link test to file");
    assert.deepEqual(
        links.testsForSymbol("src/real.ts#directFn"),
        [{ testFile: "test/notifier.test.ts", kind: "symbol_call" }],
        "extracted calls edge must still link test to symbol",
    );
});

test("Q16: multiline HTML elements extract mount_link anchors while script/style bodies are ignored", async () => {
    const root = makeTempDir("html-multiline");
    const outDir = contextDirFor(root);
    try {
        writeFiles(root, {
            "public/index.html": [
                "<!doctype html>",
                "<html>",
                "  <head>",
                "    <style>",
                '      #style-fake, [data-style-fake] { color: red; }',
                "    </style>",
                "  </head>",
                "  <body>",
                "    <div",
                '      title="a > b"',
                '      id="app-root"',
                '      data-mount="root"',
                "      data-boot-flag",
                "    ></div>",
                "    <script>",
                '      const snippet = `<div id="script-fake" data-script-fake="1"></div>`;',
                "    </script>",
                "  </body>",
                "</html>",
                "",
            ].join("\n"),
            "src/mount-id.js": 'export function bootId() { return document.getElementById("app-root"); }\n',
            "src/mount-data.js": 'export function bootData() { return document.querySelector("[data-mount]"); }\n',
            "src/mount-flag.js": 'export function bootFlag() { return document.querySelector("[data-boot-flag]"); }\n',
            "src/fake-ref.js": [
                'export function fake() {',
                '  document.getElementById("script-fake");',
                '  document.querySelector("[data-script-fake]");',
                '  document.querySelector("[data-style-fake]");',
                '}',
                "",
            ].join("\n"),
        });

        await buildGraph(root, { graphOnly: true });
        const { graph } = readGraphFromSqlite(outDir);
        const mounts = graph.edges.filter((e) => e.source === "public/index.html" && e.relation === "mount_link");
        const targets = new Set(mounts.map((e) => e.target));

        assert.equal(targets.has("src/mount-id.js"), true, `expected multiline id mount_link, got ${JSON.stringify(mounts)}`);
        assert.equal(targets.has("src/mount-data.js"), true, `expected multiline data-mount mount_link, got ${JSON.stringify(mounts)}`);
        assert.equal(targets.has("src/mount-flag.js"), true, `expected multiline boolean data-boot-flag mount_link, got ${JSON.stringify(mounts)}`);
        assert.equal(targets.has("src/fake-ref.js"), false, `script/style bodies must not emit mount_link, got ${JSON.stringify(mounts)}`);
    }
    finally {
        closeSqliteStores(outDir);
        rmSync(root, { recursive: true, force: true });
    }
});

test("Q21a: writeCards and listExistingCards normalize relative outDir without self-pruning written cards", () => {
    const tmpBase = makeTempDir("cards-rel");
    const absOut = join(tmpBase, "cards-out");
    const relOut = relative(process.cwd(), absOut);
    assert.equal(relOut.startsWith("/"), false, `expected relative path, got ${relOut}`);

    try {
        const graphV1 = {
            nodes: [
                { id: "src/a.js", path: "src/a.js", kind: "file", name: "a.js", span: "L1-L3" },
                { id: "src/a.js#alpha", path: "src/a.js", kind: "function", name: "alpha", span: "L1-L3", signature: "function alpha()" },
                { id: "src/b.js", path: "src/b.js", kind: "file", name: "b.js", span: "L1-L2" },
            ],
            edges: [],
        };

        const first = writeCards(graphV1, relOut);
        assert.equal(first.written, 2, "two cards written");
        assert.equal(first.pruned, 0, "relative outDir must not prune newly written cards");
        assert.equal(existsSync(join(absOut, "src/a.md")), true, "src/a.md exists on disk");
        assert.equal(existsSync(join(absOut, "src/b.md")), true, "src/b.md exists on disk");

        writeIndex(relOut, first.files, graphV1);
        assert.equal(existsSync(join(absOut, "INDEX.md")), true, "INDEX.md written via relative outDir");

        // Second pass drops src/b.js: src/b.md must be pruned while src/a.md and INDEX.md remain
        const graphV2 = {
            nodes: graphV1.nodes.filter((n) => n.path === "src/a.js"),
            edges: [],
        };
        const second = writeCards(graphV2, relOut);
        assert.equal(second.written, 1);
        assert.equal(second.pruned, 1, "stale card pruned via relative outDir");
        assert.equal(existsSync(join(absOut, "src/a.md")), true, "active card preserved");
        assert.equal(existsSync(join(absOut, "src/b.md")), false, "stale card removed");
        assert.equal(existsSync(join(absOut, "INDEX.md")), true, "INDEX.md must never be pruned");
        assert.match(readFileSync(join(absOut, "src/a.md"), "utf8"), /alpha/);
    }
    finally {
        rmSync(tmpBase, { recursive: true, force: true });
    }
});
