import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";
import {
    ASK_INDEX_VERSION,
    EMPTY_PACKED_POSTINGS,
    IN_PLACEHOLDERS_BY_SIZE,
    askIndexCache,
    askIndexPath,
    askIndexSqliteCache,
    askQuerySnapshotCache,
    askSourceLinesCache,
    askVocabCache,
    decodeDocTermsBlob,
    decodePostingsBlob,
    fetchAskDocRows,
    graphCacheMatches,
    graphCacheStamp,
    invalidateLocalAskCaches,
    markdownFence,
    padBucketArgs,
    pickPow2InBucket,
    setHiddenProps,
} from "../../src/ask/ask-cache.js";
import { ASK_CHANNELS } from "../../src/ask/worker-encode.js";
import { invalidateGraphCaches } from "../../src/context/graph-store.js";
import { closeSqliteStores, openSqliteStore } from "../../src/storage/sqlite-store.js";

function encodeDocTerms(pairs) {
    const parts = [];
    for (const [channelIdx, text] of pairs) {
        const bytes = Buffer.from(text, "utf8");
        parts.push(Buffer.from([channelIdx, bytes.length >> 8, bytes.length & 0xff]), bytes);
    }
    return Buffer.concat(parts);
}

describe("ask-cache: binary codecs", () => {
    it("decodeDocTermsBlob round-trips channel/term pairs including multi-byte UTF-8", () => {
        const blob = encodeDocTerms([[0, "parseInvoice"], [1, "src/billing/invoice.js"], [5, "prix €"], [7, "parse_invoice"]]);
        assert.deepEqual(decodeDocTermsBlob(blob), [
            ["name", "parseInvoice"],
            ["path", "src/billing/invoice.js"],
            ["body", "prix €"],
            ["exact_ident", "parse_invoice"],
        ]);
        assert.equal(ASK_CHANNELS[7], "exact_ident");
    });

    it("decodeDocTermsBlob accepts Uint8Array views at non-zero offsets", () => {
        const inner = encodeDocTerms([[2, "fn(a, b)"]]);
        const backing = new Uint8Array(inner.length + 5);
        backing.set(inner, 5);
        assert.deepEqual(decodeDocTermsBlob(backing.subarray(5)), [["sig", "fn(a, b)"]]);
    });

    it("decodeDocTermsBlob stops at truncated records and skips unknown channels", () => {
        assert.deepEqual(decodeDocTermsBlob(null), []);
        assert.deepEqual(decodeDocTermsBlob(Buffer.from([0, 0])), [], "shorter than a header");
        const good = encodeDocTerms([[0, "alpha"]]);
        const truncated = Buffer.concat([good, Buffer.from([1, 0, 50]), Buffer.from("short")]);
        assert.deepEqual(decodeDocTermsBlob(truncated), [["name", "alpha"]], "length past end of buffer stops decoding");
        const unknown = encodeDocTerms([[200, "ignored"], [3, "kept summary"]]);
        assert.deepEqual(decodeDocTermsBlob(unknown), [["summary", "kept summary"]]);
    });

    it("decodePostingsBlob returns aligned zero-copy views and copies misaligned input", () => {
        const values = Int32Array.from([7, -1, 42, 1 << 20]);
        const aligned = new Uint8Array(values.buffer);
        const view = decodePostingsBlob(aligned);
        assert.deepEqual([...view], [...values]);
        assert.equal(view.buffer, values.buffer, "aligned blobs are viewed, not copied");

        const backing = new Uint8Array(aligned.length + 1);
        backing.set(aligned, 1);
        const misaligned = backing.subarray(1);
        const copied = decodePostingsBlob(misaligned);
        assert.deepEqual([...copied], [...values]);
        assert.notEqual(copied.buffer, backing.buffer, "misaligned blobs are copied into a fresh buffer");
    });

    it("decodePostingsBlob treats empty or sub-8-byte blobs as no postings and drops a trailing partial int", () => {
        assert.equal(decodePostingsBlob(null), EMPTY_PACKED_POSTINGS);
        assert.equal(decodePostingsBlob(new Uint8Array(4)), EMPTY_PACKED_POSTINGS);
        const nine = new Uint8Array(new Int32Array([3, 4, 0]).buffer).subarray(0, 9);
        assert.deepEqual([...decodePostingsBlob(nine)], [3, 4]);
    });
});

describe("ask-cache: SQL bucket helpers", () => {
    it("pickPow2InBucket rounds up to the next IN-list bucket and caps at 512", () => {
        assert.deepEqual([1, 4, 5, 16, 17, 100, 128, 200, 300, 321, 512, 9000].map(pickPow2InBucket),
            [4, 4, 16, 16, 64, 128, 128, 256, 320, 512, 512, 512]);
    });

    it("IN_PLACEHOLDERS_BY_SIZE holds exactly N comma-separated placeholders per bucket", () => {
        for (const [size, placeholders] of IN_PLACEHOLDERS_BY_SIZE) {
            assert.equal(placeholders.split(",").length, size);
            assert.match(placeholders, /^\?(?:,\?)*$/);
        }
        for (const n of [3, 17, 129, 400]) assert.ok(IN_PLACEHOLDERS_BY_SIZE.has(pickPow2InBucket(n)), `bucket for ${n} exists`);
    });

    it("padBucketArgs repeats the last argument to fill a bucket and returns exact-size input unchanged", () => {
        const exact = ["a", "b", "c", "d"];
        assert.equal(padBucketArgs(exact, 4), exact);
        assert.deepEqual(padBucketArgs(["a", "b"], 4), ["a", "b", "b", "b"]);
    });

    it("fetchAskDocRows runs bound and unbound queries against a real store", (t) => {
        const dir = mkdtempSync(join(tmpdir(), "plexer-ask-cache-"));
        t.after(() => {
            closeSqliteStores(dir);
            rmSync(dir, { recursive: true, force: true });
        });
        const store = openSqliteStore(dir, { create: true });
        store.db.exec("CREATE TABLE t (id INTEGER PRIMARY KEY, name TEXT); INSERT INTO t VALUES (1, 'a'), (2, 'b'), (3, 'c');");
        const placeholders = IN_PLACEHOLDERS_BY_SIZE.get(4);
        const bound = fetchAskDocRows(store, `SELECT id, name FROM t WHERE id IN (${placeholders}) ORDER BY id`, padBucketArgs([1, 3], 4));
        const asTuples = (res) => res.rows.map((r) => (res.isArray ? [r[0], r[1]] : [r.id, r.name]));
        assert.deepEqual(asTuples(bound), [[1, "a"], [3, "c"]]);
        const all = fetchAskDocRows(store, "SELECT id, name FROM t ORDER BY id");
        assert.deepEqual(asTuples(all), [[1, "a"], [2, "b"], [3, "c"]]);
        assert.equal(typeof all.isArray, "boolean");
    });
});

describe("ask-cache: cache registry", () => {
    it("askIndexPath points at the ask-index.json inside the cache dir", () => {
        assert.match(askIndexPath("/repo/plexer").replace(/\\/g, "/"), /^\/repo\/plexer\/\.cache\/ask-index\.json$/);
        assert.equal(ASK_INDEX_VERSION, 3);
    });

    it("invalidateLocalAskCaches(outDir) evicts only that repo's entries", () => {
        const a = resolve("/tmp/plexer-ask-cache-a"), b = resolve("/tmp/plexer-ask-cache-b");
        askIndexCache.set(askIndexPath(a), { v: 1 });
        askIndexCache.set(askIndexPath(b), { v: 2 });
        for (const c of [askIndexSqliteCache, askVocabCache, askQuerySnapshotCache]) { c.set(a, "A"); c.set(b, "B"); }
        askSourceLinesCache.set("src/x.js", ["x"]);
        try {
            invalidateLocalAskCaches(`${a}/`);
            assert.equal(askIndexCache.has(askIndexPath(a)), false);
            assert.equal(askIndexCache.has(askIndexPath(b)), true);
            for (const c of [askIndexSqliteCache, askVocabCache, askQuerySnapshotCache]) {
                assert.equal(c.has(a), false, "trailing-slash outDir is normalized");
                assert.equal(c.get(b), "B");
            }
            assert.equal(askSourceLinesCache.has("src/x.js"), true, "per-repo eviction keeps the shared source-lines cache");
        } finally {
            invalidateLocalAskCaches();
        }
        assert.equal(askIndexCache.size + askIndexSqliteCache.size + askVocabCache.size + askQuerySnapshotCache.size + askSourceLinesCache.size, 0,
            "invalidateLocalAskCaches() with no argument clears everything");
    });

    it("graph cache invalidation also clears ask caches through the registered clearer", () => {
        const dir = resolve("/tmp/plexer-ask-cache-registry");
        askVocabCache.set(dir, "vocab");
        askIndexCache.set(askIndexPath(dir), {});
        invalidateGraphCaches(dir);
        assert.equal(askVocabCache.has(dir), false);
        assert.equal(askIndexCache.has(askIndexPath(dir)), false);
    });
});

describe("ask-cache: graph stamps and helpers", () => {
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
