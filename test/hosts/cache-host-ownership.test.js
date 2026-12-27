import "../helpers/surface-helpers.js";
import assert from "node:assert/strict";
import {
    existsSync,
    linkSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    rmSync,
    symlinkSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { buildGraph } from "../../src/graph/build.js";
import { writeCards, writeIndex } from "../../src/graph/cards.js";
import { mcpTargets, registerMcpConfigs } from "../../src/hosts/mcp-config.js";
import { planRetract, runRetract } from "../../src/hosts/retract.js";
import { splitWorkspace } from "../../src/workspace/workspace.js";

function fixture(t) {
    const base = mkdtempSync(join(tmpdir(), "plexer-ownership-"));
    t.after(() => rmSync(base, { recursive: true, force: true }));
    const root = join(base, "repo"),
        home = join(base, "home");
    mkdirSync(root);
    mkdirSync(home);
    return { root, home, out: join(root, "plexer") };
}

test("workspace preflight rejects a sibling checkout named plexer before any child builds", async (t) => {
    const { root, out } = fixture(t);
    for (const child of ["a", "b", "plexer"]) mkdirSync(join(root, child, ".git"), { recursive: true });
    writeFileSync(join(out, "README.md"), "keep");
    let builds = 0;
    await assert.rejects(
        splitWorkspace(root, undefined, () => builds++),
        /unsafe Plexer cache/,
    );
    await assert.rejects(buildGraph(root), /unsafe Plexer cache/);
    assert.equal(builds, 0);
    assert.equal(readFileSync(join(out, "README.md"), "utf8"), "keep");
    assert.ok(existsSync(join(out, ".git")));
    assert.ok(!existsSync(join(out, ".cache")));
});

test("root and ancestor overrides, mixed directories and shared absolute outputs fail closed", async (t) => {
    const { root, out } = fixture(t);
    for (const child of ["a", "b"]) mkdirSync(join(root, child, ".git"), { recursive: true });
    const previous = process.env.PLEXER_DIR;
    t.after(() => {
        if (previous === undefined) delete process.env.PLEXER_DIR;
        else process.env.PLEXER_DIR = previous;
    });
    for (const path of [".", ".."]) {
        process.env.PLEXER_DIR = path;
        await assert.rejects(buildGraph(root), /unsafe Plexer cache/);
        assert.equal(planRetract(root, { global: false }).find((r) => r.what === "local graph cache").action, "absent");
    }
    process.env.PLEXER_DIR = out;
    await assert.rejects(
        splitWorkspace(root, undefined, () => assert.fail("unexpected child build")),
        /cannot share/,
    );
    mkdirSync(join(out, ".cache"), { recursive: true });
    writeFileSync(join(out, ".cache", "mine"), "keep");
    runRetract(root, { global: false });
    assert.equal(readFileSync(join(out, ".cache", "mine"), "utf8"), "keep");
    writeFileSync(join(out, "INDEX.md"), "personal");
    runRetract(root, { global: false });
    assert.equal(readFileSync(join(out, "INDEX.md"), "utf8"), "personal");
    await assert.rejects(buildGraph(root), /unsafe Plexer cache/);
});

test("workspace metadata must be valid, unlinked and owned before replacement", async (t) => {
    const { root, out } = fixture(t);
    mkdirSync(out);
    const file = join(out, "workspace.json");
    writeFileSync(file, "{");
    await assert.rejects(
        splitWorkspace(root, undefined, () => {}),
        /unsafe Plexer cache/,
    );
    writeFileSync(file, '{"version":1,"children":[]}');
    linkSync(file, join(root, "copy.json"));
    await assert.rejects(
        splitWorkspace(root, undefined, () => {}),
        /unsafe Plexer cache/,
    );
    runRetract(root, { global: false });
    assert.equal(readFileSync(file, "utf8"), '{"version":1,"children":[]}');
});

test("cards and uninstall preserve edited, unrelated and linked files", (t) => {
    const { root, out, home } = fixture(t);
    const graph = (...paths) => ({ nodes: paths.map((path) => ({ path, kind: "file" })) });
    mkdirSync(out);
    writeFileSync(join(out, "personal.md"), "private");
    const link = join(out, "external");
    symlinkSync(home, link, process.platform === "win32" ? "junction" : "dir");
    assert.equal(writeCards(graph("external/a.ts", "personal.ts", "edited.ts", "stale.ts"), out).written, 2);
    assert.ok(!existsSync(join(home, "a.md")));
    rmSync(link);
    writeFileSync(join(out, "edited.md"), "my edits");
    assert.equal(writeCards(graph("edited.ts", "current.ts"), out).pruned, 1);
    writeIndex(out, []);
    writeFileSync(join(out, ".cache", "mine"), "keep");
    runRetract(root, { global: false });
    assert.equal(readFileSync(join(out, "edited.md"), "utf8"), "my edits");
    assert.equal(readFileSync(join(out, "personal.md"), "utf8"), "private");
    assert.equal(readFileSync(join(out, ".cache", "mine"), "utf8"), "keep");
    assert.ok(!existsSync(join(out, "current.md")));
});

test("JSON MCP setup and uninstall preserve disabled, remote and custom entries across hosts", (t) => {
    const { root, home } = fixture(t);
    const ids = ["antigravity", "gemini", "cursor", "kiro", "copilot", "windsurf", "opencode"];
    const targets = mcpTargets(root, ids, { home });
    targets.push({ path: join(root, ".mcp.json"), topKey: "mcpServers", entry: { command: "plexer", args: ["mcp"] } });
    for (const extra of [
        { disabled: true },
        { enabled: false },
        { serverUrl: "https://example.invalid" },
        { command: "custom" },
    ]) {
        const configs = targets.map(({ path, topKey, entry }) => {
            mkdirSync(join(path, ".."), { recursive: true });
            const text = JSON.stringify({ [topKey]: { plexer: { ...entry, ...extra } } });
            writeFileSync(path, text);
            return { path, text };
        });
        registerMcpConfigs(root, ids, { home, legacyTools: true });
        const plan = planRetract(root, { home });
        runRetract(root, { home });
        for (const { path, text } of configs) {
            assert.equal(plan.find((r) => r.path === path)?.action, "absent", path);
            assert.equal(readFileSync(path, "utf8"), text);
        }
    }
});
