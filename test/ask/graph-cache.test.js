import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { askSourceLinesCache, graphCacheMatches, graphCacheStamp, setHiddenProps } from "../../src/ask/graph-cache.js";
import { markdownFence } from "../../src/ask/text-helpers.js";
import { invalidateGraphCaches } from "../../src/context/graph-store.js";

describe("graph-cache: graph stamps and helpers", () => {
    it("clearing one repository keeps the shared source lines, clearing all drops them", () => {
        askSourceLinesCache.set("src/x.js", ["x"]);
        invalidateGraphCaches("/tmp/plexer-graph-cache-a");
        assert.equal(askSourceLinesCache.has("src/x.js"), true);
        invalidateGraphCaches();
        assert.equal(askSourceLinesCache.size, 0);
    });

    it("graphCacheMatches tracks node count, first id, edges identity, and edge length", () => {
        const graph = { nodes: [{ id: "a" }, { id: "b" }], edges: [{ source: "a", target: "b" }] };
        const stamp = graphCacheStamp(graph, 1);
        assert.deepEqual(stamp, { nodeLen: 2, firstId: "a", edges: graph.edges, edgeLen: 1 });
        assert.equal(graphCacheMatches(stamp, graph, 1), true);
        assert.equal(graphCacheMatches(stamp, graph, 2), false, "edge length change");
        assert.equal(graphCacheMatches(stamp, { ...graph, edges: [...graph.edges] }, 1), false, "edges array replaced");
        assert.equal(graphCacheMatches(stamp, { ...graph, nodes: [{ id: "z" }, { id: "b" }] }, 1), false, "first id changed");
        assert.equal(graphCacheMatches(stamp, { ...graph, nodes: [{ id: "a" }] }, 1), false, "node count changed");
        assert.equal(graphCacheMatches(null, graph), false);
        assert.equal(graphCacheMatches(stamp, null), false);
    });

    it("graphCacheStamp ignores lazy edge getters so stamping never hydrates edges", () => {
        let hydrated = 0;
        const lazy = { nodes: [{ id: "a" }] };
        Object.defineProperty(lazy, "edges", { get() { hydrated++; return []; }, enumerable: true });
        const stamp = graphCacheStamp(lazy, 0);
        assert.equal(stamp.edges, undefined);
        assert.equal(graphCacheMatches(stamp, lazy, 0), true);
        assert.equal(hydrated, 0, "lazy edges getter must not run");
        assert.deepEqual(graphCacheStamp(undefined), { nodeLen: 0, firstId: null, edges: undefined, edgeLen: 0 });
    });

    it("setHiddenProps defines writable, non-enumerable properties", () => {
        const obj = { visible: 1 };
        setHiddenProps(obj, { _cache: new Map(), _stamp: 3 });
        assert.deepEqual(Object.keys(obj), ["visible"]);
        assert.equal(JSON.stringify(obj), '{"visible":1}');
        assert.equal(obj._stamp, 3);
        obj._stamp = 4;
        assert.equal(obj._stamp, 4);
        setHiddenProps(obj, { _stamp: 5 });
        assert.equal(obj._stamp, 5, "properties stay configurable");
    });

    it("markdownFence always outruns backtick runs inside the code", () => {
        assert.equal(markdownFence("plain"), "```");
        assert.equal(markdownFence(null), "```");
        assert.equal(markdownFence("```js\nx\n```"), "````");
        assert.equal(markdownFence("a ````` b ``` c"), "``````");
        assert.equal(markdownFence("inline `code` and ``two``"), "```");
    });
});
