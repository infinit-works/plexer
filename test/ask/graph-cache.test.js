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

    it("a stamp no longer matches once nodes or edges change", () => {
        const graph = { nodes: [{ id: "a" }, { id: "b" }], edges: [{ source: "a", target: "b" }] },
            stamp = graphCacheStamp(graph);
        assert.equal(graphCacheMatches(stamp, graph), true);
        assert.equal(graphCacheMatches(stamp, { ...graph, edges: [...graph.edges] }), false, "edges array replaced");
        assert.equal(
            graphCacheMatches(stamp, { ...graph, nodes: [{ id: "z" }, { id: "b" }] }),
            false,
            "first id changed",
        );
        assert.equal(graphCacheMatches(stamp, { ...graph, nodes: [{ id: "a" }] }), false, "node count changed");
        assert.equal(graphCacheMatches(null, graph), false);
        graph.edges.push({ source: "b", target: "a" });
        assert.equal(graphCacheMatches(stamp, graph), false, "edge added in place");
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
