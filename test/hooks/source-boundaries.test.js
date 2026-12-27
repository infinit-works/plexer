import "../helpers/surface-helpers.js";
import assert from "node:assert/strict";
import test from "node:test";
import { incomingEdges } from "../../src/hooks/format.js";
import { fitAgyEphemeral } from "../../src/hooks/agy-context.js";

test("indexed caller lookup probes exact and longest suffix paths without enumerating files", () => {
    const nodes = ["tax.js", "src/tax.js", "app/src/tax.js", "caller.js"].map((path, id) => ({ id, path }));
    const paths = new Map(nodes.map((n) => [n.path, [n]]));
    paths.entries = paths[Symbol.iterator] = () => assert.fail("enumerated paths");
    const edges = nodes.slice(0, 3).map(({ id }) => ({ source: 3, target: id }));
    for (const graph of [
        { nodes, edges },
        { nodes, edges, _nodesByPath: paths },
    ]) {
        assert.deepEqual(incomingEdges(graph, "C:\\project\\src\\tax.js", "C:\\project"), [edges[1]]);
        assert.deepEqual(incomingEdges(graph, "/other/app/src/tax.js"), [edges[2]]);
        assert.deepEqual(incomingEdges(graph, "pretax.js"), []);
    }
});

test("fitting a turn keeps coupled files and checks after a clipped secondary result", () => {
    const first = "src/tax.js:L1-L5",
        second = "src/store.js:L2-L3";
    const body = "[plexer] targets:\n1. tax: " + first + " (complete)\n```\n// note\n2. source data\n```";
    const secondary = " 2. save: " + second + "\n```\n2: " + "x".repeat(600) + "\n```";
    const checks = "coupled (check if contract changed): api/types.yaml:L21 (schema)\n\n[plexer] Verify the callers";
    const message = [body, secondary, checks].join("\n");
    assert.equal(fitAgyEphemeral(message, 250), body + "\n" + checks);
    for (const max of [0, 5, 18, 50, 80, 120, 400]) {
        const out = fitAgyEphemeral(message, max);
        assert.ok(out.length <= max);
        assert.equal((out.match(/^```/gm) ?? []).length % 2, 0);
    }
});
