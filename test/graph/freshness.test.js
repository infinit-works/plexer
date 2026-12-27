import "../helpers/surface-helpers.js";
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Plexer, buildGraph } from "../../src/index.js";
import { callTool } from "../../src/mcp/tools.js";
import { loadGraphCached } from "../../src/context/graph-store.js";
import { ensureFreshChildren, ensureFreshGraph } from "../../src/graph/refresh.js";

function fixture(t) {
    const root = mkdtempSync(join(tmpdir(), "plexer-fresh-"));
    t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
    writeFileSync(join(root, "a.js"), "export function oldName(){return 1}");
    return root;
}

test("ordinary builds in one process cannot borrow a live graph lock", async (t) => {
    const root = fixture(t);
    const first = buildGraph(root);
    await Promise.all([first, assert.rejects(buildGraph(root, { lockTimeoutMs: 0 }), /waiting for graph build lock/)]);
    await buildGraph(root, { lockTimeoutMs: 0 });
});

test("failed builds release the lock for subsequent requests", async (t) => {
    const root = fixture(t);
    await assert.rejects(
        buildGraph(root, {
            get dirMtimes() {
                throw new Error("probe");
            },
        }),
        /probe/,
    );
    await buildGraph(root, { lockTimeoutMs: 0 });
});

test("per-call directory takes precedence for graph and queries", async (t) => {
    const root = fixture(t);
    const p = new Plexer({ contextDir: "constructor-index" });
    const opts = { contextDir: "alternate" };
    const graph = await p.graph(root, opts);
    assert.equal(graph.contextDir, join(root, opts.contextDir));
    assert.equal(existsSync(join(root, "constructor-index")), false);
    assert.ok((await p.check(root, opts)).ok);
    assert.ok(p.explore(root, "oldName", opts).ok);
    assert.match(JSON.stringify(p.skeleton(root, "a.js", opts)), /oldName/);
    assert.match(JSON.stringify(p.read(root, ["a.js:oldName"], opts)), /return 1/);
});

test("MCP batch explore revalidates a completed request after external rename", async (t) => {
    const root = fixture(t);
    await buildGraph(root);
    const about = (query) => callTool(root, "plexer_batch", { ops: [{ op: "explore", query }] });
    assert.match((await about("oldName")).text, /function oldName\(\)/);
    writeFileSync(join(root, "a.js"), "export function renamedNow(){return 1}");
    assert.match((await about("oldName")).text, /Nothing in the index matches/);
    assert.match((await about("renamedNow")).text, /function renamedNow\(\)/);
});

test("workspace refresh honors relative child index and reports failed probes", async (t) => {
    const root = fixture(t);
    await buildGraph(root, { contextDir: "alternate" });
    const result = await ensureFreshChildren(root, ["."], {
        contextDir: "alternate",
        autoBuild: false,
        probeDrift() {
            throw new Error("probe failed");
        },
    });
    assert.equal(result.refreshed, false);
    assert.match(result.note, /probe failed/);
});

test("changing ignore rules alone keeps every node and edge", async (t) => {
    const root = fixture(t);
    execFileSync("git", ["init", "-q"], { cwd: root });
    writeFileSync(join(root, "b.js"), 'import { oldName } from "./a.js";\nexport function useOld(){return oldName()}');
    writeFileSync(join(root, ".gitignore"), "node_modules/\n");
    await buildGraph(root);
    const names = () => {
        const { nodes, edges } = loadGraphCached(join(root, "plexer"));
        return {
            nodes: nodes.map((n) => n.id).sort(),
            edges: edges.map((e) => `${e.source} ${e.relation} ${e.target}`).sort(),
        };
    };
    const before = names();
    assert.ok(
        before.edges.some((edge) => /useOld calls .*oldName/.test(edge)),
        before.edges.join("\n"),
    );

    writeFileSync(join(root, ".git", "info", "exclude"), "plexer/\n*.tmp\n");
    writeFileSync(join(root, ".gitignore"), "node_modules/\ndist/\n");
    await ensureFreshGraph(root, { force: false });
    assert.deepEqual(names(), before);
});
