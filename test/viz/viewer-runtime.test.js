/**
 * Runtime unit tests that import the browser viewer ES modules directly (TR-011).
 * A minimal DOM stub is installed before the dynamic imports because state.js
 * resolves its canvas/elements at module load.
 */
import assert from "node:assert/strict";
import { join } from "node:path";
import { describe, it } from "node:test";
import { buildGraph } from "../../src/graph/build.js";
import { startVizServer } from "../../src/viz/serve.js";
import { writeFiles } from "../helpers/fixture.js";
import { makeTrackedTempDir } from "../helpers/git-fixture.js";

function installViewerDomStub() {
    const noop = () => {};
    const classList = { add: noop, remove: noop, toggle: noop, contains: () => false };
    const ctx2d = new Proxy(
        { measureText: (s) => ({ width: String(s).length * 7 }), font: "12px sans-serif" },
        {
            get: (target, key) => (key in target ? target[key] : noop),
            set: (target, key, value) => {
                target[key] = value;
                return true;
            },
        },
    );
    const makeEl = () => ({
        classList,
        style: {},
        dataset: {},
        textContent: "",
        innerHTML: "",
        value: "",
        width: 1200,
        height: 800,
        addEventListener: noop,
        removeEventListener: noop,
        appendChild: noop,
        querySelector: () => null,
        querySelectorAll: () => [],
        setAttribute: noop,
        getAttribute: () => null,
        getContext: () => ctx2d,
        getBoundingClientRect: () => ({ left: 0, top: 0, width: 1200, height: 800 }),
    });
    const els = new Map();
    globalThis.document ??= {
        getElementById: (id) => (id === "graph-gl-canvas" ? null : (els.get(id) ?? els.set(id, makeEl()).get(id))),
        documentElement: { classList, style: {}, dataset: {} },
        body: makeEl(),
        createElement: makeEl,
        addEventListener: noop,
        querySelector: () => null,
        querySelectorAll: () => [],
    };
    globalThis.window ??= {
        innerWidth: 1200,
        innerHeight: 800,
        devicePixelRatio: 1,
        addEventListener: noop,
        matchMedia: () => ({ matches: false, addEventListener: noop }),
    };
    globalThis.__PLEXER_VIZ_NO_BOOT__ = true;
    globalThis.getComputedStyle ??= () => ({ getPropertyValue: () => "" });
    globalThis.requestAnimationFrame ??= (fn) => setTimeout(fn, 0);
}

installViewerDomStub();
const viewerState = await import("../../src/viewer/state.js");
const curves = await import("../../src/viewer/curves.js");
const quadtree = await import("../../src/viewer/quadtree.js");
const treemap = await import("../../src/viewer/treemap.js");
const layout = await import("../../src/viewer/layout.js");
const lod = await import("../../src/viewer/lod.js");
const transport = await import("../../src/viewer/transport.js");
const outline = await import("../../src/viewer/outline.js");
const app = await import("../../src/viewer/app.js");
const { state } = viewerState;

const close = (a, b, eps = 1e-6) => Math.abs(a - b) <= eps;

function resetGraphState(nodes, edges = [], tab = "files") {
    state.activeTab = tab;
    state.nodes = nodes;
    state.edges = edges;
    state.nodeById = new Map(nodes.map((n) => [n.id, n]));
    state.adjOut = new Map();
    for (const e of edges) {
        if (!state.adjOut.has(e.source)) state.adjOut.set(e.source, new Set());
        state.adjOut.get(e.source).add(e.target);
    }
    state.quadtree = null;
    state.soa = null;
}

describe("viewer runtime: curves", () => {
    it("evalCubic interpolates endpoints and the analytic midpoint", () => {
        assert.equal(curves.evalCubic(0, 1, 2, 3, 4), 1);
        assert.equal(curves.evalCubic(1, 1, 2, 3, 4), 4);
        assert.ok(close(curves.evalCubic(0.5, 0, 0, 10, 10), 5), "symmetric S-curve passes through its center");
    });

    it("splitCubicPrefix and splitCubicSubcurve preserve points on the original curve", () => {
        const P = [0, 0, 10, 40, 30, -20, 50, 10];
        const at = (t) => [curves.evalCubic(t, P[0], P[2], P[4], P[6]), curves.evalCubic(t, P[1], P[3], P[5], P[7])];
        const pre = curves.splitCubicPrefix(...P, 0.4, {});
        assert.deepEqual([pre.p0x, pre.p0y], [0, 0]);
        const [ex, ey] = at(0.4);
        assert.ok(close(pre.p3x, ex) && close(pre.p3y, ey), "prefix ends at B(t)");
        // The prefix curve at s maps to the original at t*s
        assert.ok(close(curves.evalCubic(0.5, pre.p0x, pre.c1x, pre.c2x, pre.p3x), at(0.2)[0]));

        const sub = curves.splitCubicSubcurve(...P, 0.25, 0.75, {});
        assert.ok(close(sub.p0x, at(0.25)[0]) && close(sub.p0y, at(0.25)[1]));
        assert.ok(close(sub.p3x, at(0.75)[0]) && close(sub.p3y, at(0.75)[1]));
        assert.ok(close(curves.evalCubic(0.5, sub.p0x, sub.c1x, sub.c2x, sub.p3x), at(0.5)[0]));

        const clamped = curves.splitCubicPrefix(...P, 3, {});
        assert.deepEqual([clamped.p3x, clamped.p3y], [50, 10], "t is clamped to [0, 1]");
        const degenerate = curves.splitCubicSubcurve(...P, 0.6, 0.6, {});
        assert.ok(
            degenerate.p0x === degenerate.p3x && close(degenerate.p0x, at(0.6)[0]),
            "empty range collapses to a point",
        );
    });

    it("computePortSlotBias is deterministic and bounded to [-1, 1] in 0.2 steps", () => {
        const seen = new Set();
        for (let s = 0; s < 40; s++) {
            for (let t = 0; t < 40; t++) {
                const b = curves.computePortSlotBias(s, t);
                assert.ok(b >= -1 && b <= 1);
                assert.ok(Number.isInteger(Math.round(b * 5)) && close(b * 5, Math.round(b * 5)));
                seen.add(b);
            }
        }
        assert.equal(curves.computePortSlotBias(3, 7), curves.computePortSlotBias(3, 7));
        assert.ok(seen.size > 5, "bias spreads across slots");
    });

    it("computePortAnchoredCubic anchors on card borders facing each other", () => {
        const out = curves.computePortAnchoredCubic(0, 0, 20, 10, 200, 0, 20, 10, false, {});
        assert.ok(close(out.p0x, 21.4, 1e-3), "exits just outside the right edge of the source card (padS=1.4)");
        assert.ok(close(out.p3x, 178, 1e-3), "enters just outside the left edge of the target card (padT=2.0)");
        assert.ok(out.c1x > out.p0x && out.c2x < out.p3x, "control points pull toward each other horizontally");
        const vertical = curves.computePortAnchoredCubic(0, 0, 20, 10, 0, 300, 20, 10, false, {});
        assert.ok(close(vertical.p0y, 11.4, 1e-3), "vertically stacked cards use bottom->top ports (padS=1.4)");
        assert.ok(close(vertical.p3y, 288, 1e-3), "enters just above the top edge of the target card (padT=2.0)");
    });
});

describe("viewer runtime: quadtree", () => {
    const grid = (n) => {
        const xs = new Float32Array(n),
            ys = new Float32Array(n),
            radii = new Float32Array(n).fill(4),
            degrees = new Uint32Array(n);
        for (let i = 0; i < n; i++) {
            xs[i] = (i % 10) * 50;
            ys[i] = Math.floor(i / 10) * 50;
            degrees[i] = i === 37 ? 99 : i % 3;
        }
        return { xs, ys, radii, degrees };
    };

    it("builds a subdivided tree whose leaves partition every node exactly once", () => {
        const { xs, ys, radii, degrees } = grid(100);
        const qt = new quadtree.Quadtree(100);
        qt.build(xs, ys, radii, degrees, 100);
        assert.ok(qt.cellCount > 1, "100 nodes exceed the 16-node leaf cap");
        assert.equal(qt.count[0], 100);
        assert.equal(qt.repIdx[0], 37, "root representative is the highest-degree node");
        assert.deepEqual(
            [...qt.order].sort((a, b) => a - b),
            Array.from({ length: 100 }, (_, i) => i),
        );
    });

    it("queryViewport returns exactly the nodes inside the viewport and collapses tiny cells into macros", () => {
        const { xs, ys, radii, degrees } = grid(100);
        const qt = new quadtree.Quadtree(100);
        qt.build(xs, ys, radii, degrees, 100);
        const nodesOut = [],
            macroOut = [];
        qt.queryViewport(-1, 101, -1, 101, 1, xs, ys, radii, 0, nodesOut, macroOut);
        const expected = [];
        for (let i = 0; i < 100; i++)
            if (xs[i] + 4 >= -1 && xs[i] - 4 <= 101 && ys[i] + 4 >= -1 && ys[i] - 4 <= 101) expected.push(i);
        assert.deepEqual(
            nodesOut.sort((a, b) => a - b),
            expected,
        );
        assert.equal(macroOut.length, 0);
        qt.queryViewport(-1000, 1000, -1000, 1000, 0.001, xs, ys, radii, 40, nodesOut, macroOut);
        assert.ok(
            macroOut.length >= 1 && nodesOut.length === 0,
            "zoomed far out, the populated root collapses to a representative",
        );
    });

    it("hitTest finds the nearest node within padding and ignores misses", () => {
        const { xs, ys, radii, degrees } = grid(100);
        const qt = new quadtree.Quadtree(100);
        qt.build(xs, ys, radii, degrees, 100);
        assert.equal(qt.hitTest(151, 99, 1, xs, ys, radii), 23);
        assert.equal(qt.hitTest(125, 125, 1, xs, ys, radii), -1);
        const empty = new quadtree.Quadtree(0);
        empty.build(new Float32Array(0), new Float32Array(0), new Float32Array(0), new Uint32Array(0), 0);
        assert.equal(empty.hitTest(0, 0, 10, xs, ys, radii), -1);
    });

    it("buildSpatialQuadtree + hitTestNode/screenToWorld work against shared viewer state", () => {
        const nodes = [
            { id: "a", x: 0, y: 0, radius: 8, degree: 1 },
            { id: "b", x: 100, y: 40, radius: 8, degree: 2 },
        ];
        resetGraphState(nodes);
        state.cam = { x: 0, y: 0, k: 1 };
        state.canvasRect = { left: 0, top: 0, width: 1200, height: 800 };
        const tree = quadtree.buildSpatialQuadtree(nodes);
        assert.equal(tree, state.quadtree);
        assert.deepEqual(quadtree.screenToWorld(100, 40), { x: 100, y: 40 });
        assert.equal(quadtree.hitTestNode(101, 41)?.id, "b");
        assert.equal(quadtree.hitTestNode(50, 300), null);
        state.cam = { x: 10, y: 20, k: 2 };
        assert.deepEqual(quadtree.screenToWorld(210, 100), { x: 100, y: 40 }, "camera pan and zoom are inverted");
    });
});

describe("viewer runtime: treemap", () => {
    it("squarifyTreemap tiles the rect proportionally without overlap", () => {
        const items = [
            { id: "a", value: 6 },
            { id: "b", value: 6 },
            { id: "c", value: 4 },
            { id: "d", value: 3 },
            { id: "e", value: 2 },
            { id: "f", value: 2 },
            { id: "g", value: 1 },
        ];
        const rect = { x: 10, y: 20, w: 600, h: 400 };
        const tiles = treemap.squarifyTreemap(items, rect);
        assert.equal(tiles.length, items.length);
        const total = items.reduce((s, it) => s + it.value, 0);
        let area = 0;
        for (const t of tiles) {
            const a = t.w * t.h;
            area += a;
            assert.ok(
                close(a, (t.value / total) * rect.w * rect.h, 1e-6 * rect.w * rect.h),
                `${t.id} area is proportional`,
            );
            assert.ok(
                t.x >= rect.x - 1e-6 &&
                    t.y >= rect.y - 1e-6 &&
                    t.x + t.w <= rect.x + rect.w + 1e-6 &&
                    t.y + t.h <= rect.y + rect.h + 1e-6,
                `${t.id} stays inside`,
            );
        }
        assert.ok(close(area, rect.w * rect.h, 1e-3));
        for (let i = 0; i < tiles.length; i++) {
            for (let j = i + 1; j < tiles.length; j++) {
                const a = tiles[i],
                    b = tiles[j];
                const overlap =
                    Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x)) *
                    Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));
                assert.ok(overlap < 1e-6, `${a.id} and ${b.id} must not overlap`);
            }
        }
    });

    it("squarifyTreemap drops non-positive values and rejects degenerate rects", () => {
        assert.deepEqual(
            treemap.squarifyTreemap(
                [
                    { id: "z", value: 0 },
                    { id: "n", value: -3 },
                    { id: "x", value: Number.NaN },
                ],
                { w: 10, h: 10 },
            ),
            [],
        );
        assert.deepEqual(treemap.squarifyTreemap([{ id: "a", value: 1 }], { w: 0, h: 10 }), []);
        assert.deepEqual(treemap.squarifyTreemap([{ id: "a", value: 1 }], null), []);
        const [only] = treemap.squarifyTreemap(
            [
                { id: "a", value: 5 },
                { id: "z", value: 0 },
            ],
            { w: 30, h: 20 },
        );
        assert.deepEqual([only.id, only.x, only.y, only.w, only.h], ["a", 0, 0, 30, 20]);
    });
});

describe("viewer runtime: state helpers", () => {
    it("parses spans, directory groups, and file zones", () => {
        assert.deepEqual(viewerState.parseSpanRange("L10-L20"), { start: 10, end: 20 });
        assert.deepEqual(viewerState.parseSpanRange("7"), { start: 7, end: 7 });
        assert.deepEqual(viewerState.parseSpanRange("L9-L3"), { start: 9, end: 9 }, "end never precedes start");
        assert.equal(viewerState.parseSpanRange("L0"), null);
        assert.equal(viewerState.parseSpanRange(null), null);
        assert.equal(viewerState.dirGroupOf("index.js"), "(root)");
        assert.equal(viewerState.dirGroupOf("lib/util.js"), "lib");
        assert.equal(
            viewerState.dirGroupOf("packages/web/src/app.ts"),
            "packages/web",
            "multi-package roots group two levels",
        );
        assert.equal(viewerState.dirGroupOf("src/app.ts"), "src");
        assert.equal(viewerState.inferFileZone("test/a.test.js"), "test");
        assert.equal(viewerState.inferFileZone("scripts/build.sh"), "script");
        assert.equal(viewerState.inferFileZone("docs/guide.md"), "docs");
        assert.equal(viewerState.inferFileZone("src/app.ts"), "production");
        assert.equal(viewerState.inferFileZone("src/app.ts", { zone: "Vendor" }), "vendor");
    });

    it("escapes HTML before formatting inline code", () => {
        assert.equal(
            viewerState.escapeHtml(`<a href="x">'&'</a>`),
            "&lt;a href=&quot;x&quot;&gt;&#39;&amp;&#39;&lt;/a&gt;",
        );
        assert.equal(
            viewerState.formatInlineCode(viewerState.escapeHtml("use `a<b>` now")),
            'use <code class="inline-code">a&lt;b&gt;</code> now',
        );
        assert.equal(viewerState.escapeHtml(null), "");
    });

    it("LRU map helpers refresh recency and evict the oldest entry", () => {
        const m = new Map();
        viewerState.setLruMap(m, "a", 1, 2);
        viewerState.setLruMap(m, "b", 2, 2);
        assert.equal(viewerState.getLruMap(m, "a"), 1);
        viewerState.setLruMap(m, "c", 3, 2);
        assert.deepEqual([...m.keys()], ["a", "c"], "b was least recently used");
        assert.equal(viewerState.getLruMap(m, "missing"), undefined);
        const s = new Set();
        assert.equal(viewerState.toggleSet(s, "x"), true);
        assert.equal(viewerState.toggleSet(s, "x"), false);
        assert.equal(s.size, 0);
    });

    it("smoothstep, quick-filter parsing, and edge classification", () => {
        assert.equal(viewerState.smoothstep(0, 1, -1), 0);
        assert.equal(viewerState.smoothstep(0, 1, 2), 1);
        assert.equal(viewerState.smoothstep(0, 1, 0.5), 0.5);
        assert.equal(viewerState.smoothstep(1, 1, 1), 1, "degenerate edges act as a step");
        assert.deepEqual(
            viewerState.parseQuickFilterQuery("  Auth @issue:Empty_Catch @zone:test @swarm:@worker-1 @issue "),
            {
                issues: ["empty_catch", ""],
                zones: ["test"],
                swarms: ["worker-1"],
                terms: ["auth"],
            },
        );
        assert.equal(viewerState.classifyEdgeCategory({ relation: "calls", broken: true }), "broken");
        assert.equal(viewerState.classifyEdgeCategory({ relation: "calls" }), "code");
        assert.equal(viewerState.classifyEdgeCategory(null), "code");
        const filter = viewerState.createDefaultEdgeKindFilter();
        assert.ok(Object.values(filter).every((v) => v === true));
        assert.deepEqual(Object.keys(viewerState.createZeroEdgeCategoryCounts()), Object.keys(filter));
    });

    it("computeGraphCycles marks only strongly-connected members and their internal edges", () => {
        const nodes = ["a", "b", "c", "d", "e"].map((id) => ({ id }));
        const edges = [
            ["a", "b"],
            ["b", "c"],
            ["c", "a"],
            ["c", "d"],
            ["d", "e"],
            ["e", "e"],
        ].map(([source, target]) => ({ source, target }));
        resetGraphState(nodes, edges);
        state.highlightCycles = true;
        viewerState.computeGraphCycles();
        assert.deepEqual([...state.cycleNodeIds].sort(), ["a", "b", "c"], "self-loops are not multi-node cycles");
        assert.deepEqual([...state.cycleEdgeKeys].sort(), ["a→b", "b→c", "c→a"]);
        assert.equal(state.highlightCycles, true);

        resetGraphState(nodes, [{ source: "a", target: "b" }]);
        viewerState.computeGraphCycles();
        assert.equal(state.cycleNodeIds.size, 0);
        assert.equal(state.highlightCycles, false, "highlight auto-disables when no cycle exists");
    });

    it("createSoABuffers indexes nodes, palette colors, and edge endpoints", () => {
        const nodes = [
            { id: "a", x: 1, y: 2, radius: 5, color: "#111111", degree: 3, isHub: true, dirGroup: "src" },
            { id: "b", x: 3, y: 4, color: "#111111", dirGroup: "src" },
            { id: "c", color: "#222222", isPeripheral: true },
        ];
        const edges = [
            { source: "a", target: "b", weight: 2 },
            { source: "b", target: "missing", broken: true },
        ];
        resetGraphState(nodes, edges);
        const soa = viewerState.createSoABuffers(nodes, edges);
        assert.equal(state.soa, soa);
        assert.deepEqual([...soa.x], [1, 3, 0]);
        assert.deepEqual([soa.radius[0], soa.radius[1]], [5, 6], "default radius is 6");
        assert.deepEqual(soa.paletteColors, ["#111111", "#222222"]);
        assert.deepEqual([...soa.colorIdx], [0, 0, 1]);
        assert.deepEqual([...soa.edgeSrcIdx], [0, 1]);
        assert.deepEqual([...soa.edgeTgtIdx], [1, -1], "unknown endpoints map to -1");
        assert.equal(soa.edgeFlags[0] & 2, 2, "same dirGroup flag");
        assert.equal(soa.edgeFlags[1] & 8, 8, "broken flag");
        assert.equal(soa.flags[0] & 1, 1, "hub flag");
        assert.equal(soa.flags[2] & 16, 16, "peripheral flag");
        assert.deepEqual(state.nodeEdgeIndices, [[0], [0, 1], []]);
        assert.equal(viewerState.ensureSoABuffers(), soa, "unchanged graph reuses buffers");
    });

    it("setCameraTarget snaps immediately when animation is disabled", () => {
        viewerState.setCameraTarget(12, -8, 1.5, false);
        assert.deepEqual([state.cam.x, state.cam.y, state.cam.k], [12, -8, 1.5]);
        assert.equal(state.camTarget.active, false);
        viewerState.setCameraTarget(40, 40, 2, true);
        assert.equal(state.camTarget.active, true, "animated moves set a target instead of jumping");
        assert.deepEqual([state.cam.x, state.cam.k], [12, 1.5]);
    });

    it("computeHighwayMix fades highways in at low zoom and out when zoomed in", () => {
        resetGraphState([{ id: "a" }]);
        state.selectedId = null;
        state.search = "";
        state.pathNodeIds = new Set();
        state.focusMix = 0;
        state.isMorphingPositions = false;
        assert.deepEqual(viewerState.computeHighwayMix(0, 0.1, true), { highwayAlpha: 0, detailAlpha: 0 });
        assert.deepEqual(viewerState.computeHighwayMix(10, 2, true), { highwayAlpha: 0, detailAlpha: 1 });
        const far = viewerState.computeHighwayMix(10, 0.2, true);
        assert.equal(far.highwayAlpha, 1);
        assert.equal(far.detailAlpha, 0);
    });
});

describe("viewer runtime: layout and level of detail", () => {
    const fileNodes = () => [
        {
            id: "src/a.js",
            label: "a.js",
            path: "src/a.js",
            fileGroup: "src/a.js",
            dirGroup: "src",
            radius: 10,
            degree: 3,
        },
        {
            id: "src/b.js",
            label: "b.js",
            path: "src/b.js",
            fileGroup: "src/b.js",
            dirGroup: "src",
            radius: 10,
            degree: 2,
        },
        {
            id: "lib/c.js",
            label: "c.js",
            path: "lib/c.js",
            fileGroup: "lib/c.js",
            dirGroup: "lib",
            radius: 8,
            degree: 1,
        },
        {
            id: "index.js",
            label: "index.js",
            path: "index.js",
            fileGroup: "index.js",
            dirGroup: "(root)",
            radius: 9,
            degree: 1,
        },
    ];

    it("layoutGraph packs file nodes inside non-overlapping folder containers and builds the quadtree", () => {
        const nodes = fileNodes();
        const edges = [
            { source: "src/a.js", target: "src/b.js", weight: 3, sourceNode: nodes[0], targetNode: nodes[1] },
        ];
        resetGraphState(nodes, edges, "files");
        viewerState.createSoABuffers(nodes, edges);
        layout.layoutGraph(nodes);
        assert.ok(state.clusterTree?.children.length > 0);
        for (const n of nodes) {
            assert.ok(Number.isFinite(n.x) && Number.isFinite(n.y), `${n.id} placed`);
            if (!n.containerKey) continue;
            const c = state.clusterContainerByKey.get(n.containerKey);
            const hw = n.hw ?? n.radius,
                hh = n.hh ?? n.radius,
                top = c.contentMinY ?? c.minY;
            assert.ok(
                n.x - hw >= c.minX - 1e-2 &&
                    n.x + hw <= c.maxX + 1e-2 &&
                    n.y - hh >= top - 1e-2 &&
                    n.y + hh <= c.maxY + 1e-2,
                `${n.id} inside ${n.containerKey}`,
            );
        }
        const top = state.clusterTree.children;
        for (let i = 0; i < top.length; i++) {
            for (let j = i + 1; j < top.length; j++) {
                const a = top[i],
                    b = top[j];
                assert.ok(
                    a.maxX <= b.minX + 1e-2 ||
                        b.maxX <= a.minX + 1e-2 ||
                        a.maxY <= b.minY + 1e-2 ||
                        b.maxY <= a.minY + 1e-2,
                    `${a.key} and ${b.key} overlap`,
                );
            }
        }
        assert.ok(state.quadtree?.cellCount > 0, "layout rebuilds the spatial index");
        assert.deepEqual(
            [...state.soa.x],
            nodes.map((n) => Math.fround(n.x)),
            "SoA positions synced from layout",
        );

        layout.layoutGraph([]);
        assert.equal(state.clusterTree, null, "empty graphs clear the cluster tree");
        assert.deepEqual(state.clusterContainers, []);
    });

    it("assignLabelZoomThresholds always labels small graphs and tiers large graphs by degree", () => {
        const small = Array.from({ length: 10 }, (_, i) => ({ id: `s${i}`, degree: i }));
        state.activeTab = "files";
        lod.assignLabelZoomThresholds(small);
        assert.ok(small.every((n) => n.minZoomForLabel === 0));
        assert.equal(small.find((n) => n.id === "s9").isHub, true);
        assert.equal(small.find((n) => n.id === "s0").isHub, false);

        const big = Array.from({ length: 120 }, (_, i) => ({
            id: `n${String(i).padStart(3, "0")}`,
            degree: i < 5 ? 50 - i : i % 2,
        }));
        lod.assignLabelZoomThresholds(big);
        const byId = new Map(big.map((n) => [n.id, n]));
        assert.equal(byId.get("n000").minZoomForLabel, 0, "top-ranked nodes are always labelled");
        assert.ok(big.filter((n) => n.isHub).length <= 10, "hub count is capped");
        const ranked = [...big].sort((a, b) => (b.degree ?? 0) - (a.degree ?? 0) || a.id.localeCompare(b.id));
        const tail = ranked.slice(65).map((n) => n.minZoomForLabel);
        assert.ok(
            tail.every((z) => z >= 0.95 && z <= 1.4 + 1e-9),
            `tail past midTier needs zoom in [0.95, 1.4], got min=${Math.min(...tail)} max=${Math.max(...tail)}`,
        );
        assert.ok(
            ranked.slice(18, 65).every((n) => n.minZoomForLabel === 0.62),
            "mid-tier ranks use 0.62",
        );
    });

    it("resolveCanvasFocusIds maps wiring ids to visible file or symbol nodes", () => {
        const nodes = [
            { id: "src/a.js", path: "src/a.js" },
            { id: "src/a.js#run", path: "src/a.js" },
        ];
        resetGraphState(nodes, [], "files");
        state.wiringById = new Map([
            ["src/a.js#hidden", { id: "src/a.js#hidden", kind: "function", path: "src/a.js" }],
            ["src/a.js", { id: "src/a.js", kind: "file", path: "src/a.js" }],
        ]);
        state.wiringFileByPath = new Map([["src/a.js", { id: "src/a.js", path: "src/a.js" }]]);
        state.fileSymbols = new Map([["src/a.js", [{ id: "src/a.js#run" }, { id: "src/a.js#gone" }]]]);
        assert.deepEqual(
            [...lod.resolveCanvasFocusIds("src/a.js#run")],
            ["src/a.js#run"],
            "visible ids resolve to themselves",
        );
        assert.deepEqual(
            [...lod.resolveCanvasFocusIds("src/a.js#hidden")],
            ["src/a.js"],
            "files tab focuses the owning file",
        );
        state.activeTab = "symbols";
        state.nodeById = new Map([["src/a.js#run", nodes[1]]]);
        assert.deepEqual(
            [...lod.resolveCanvasFocusIds("src/a.js")],
            ["src/a.js#run"],
            "symbols tab expands a file to its visible symbols",
        );
        assert.deepEqual([...lod.resolveCanvasFocusIds("nope")], []);
        assert.deepEqual([...lod.resolveCanvasFocusIds("")], []);
    });
});

describe("viewer runtime: context, treemap and outline views", () => {
    it("the context view keeps every node and finds the cycle among them", () => {
        const ids = Array.from({ length: 12 }, (_, i) => `file${i}`);
        const edges = ids.slice(1).map((target, i) => ({ source: ids[i], target, relation: "impacts" }));
        state.contextGraph = {
            nodes: ids.map((id, i) => ({
                id,
                name: `${id}.ts`,
                type: ["changed", "affected"][i % 2],
                relFile: `src/${id}.ts`,
            })),
            edges: [...edges, { source: "file3", target: "file0", relation: "impacts" }],
        };
        state.legendFilter = null;
        const view = app.buildContextView();
        assert.deepEqual(
            view.nodes.map((n) => [n.id, n.path]),
            ids.map((id) => [id, `src/${id}.ts`]),
        );
        assert.equal(view.edges.length, ids.length);
        resetGraphState(view.nodes, view.edges, "context");
        viewerState.computeGraphCycles();
        assert.deepEqual([...state.cycleNodeIds].sort(), ["file0", "file1", "file2", "file3"]);
        assert.equal(state.cycleEdgeKeys.size, 4);
    });

    it("the files of a served treemap fill the whole rectangle", async (t) => {
        const root = makeTrackedTempDir(t, "plexer-treemap-");
        const paths = ["index.js", "src/a.js", "src/b.js", "src/deep/c.js", "lib/d.js"];
        writeFiles(root, Object.fromEntries(paths.map((path, i) => [path, "export const x = 1;\n".repeat(i * 7 + 1)])));
        await buildGraph(root);
        const server = await startVizServer({ root, contextDir: join(root, "plexer"), port: 0 });
        t.after(() => server.close());
        const { tree } = await (await fetch(`${server.url}/api/treemap-data`)).json();
        const filesOf = (node) => (node.children?.length ? node.children.flatMap(filesOf) : [node]);
        const files = filesOf(tree);
        assert.deepEqual(files.map((f) => f.path).sort(), [...paths].sort());
        const tiles = treemap.squarifyTreemap(
            files.map((f) => ({ id: f.path, value: f.loc })),
            { x: 0, y: 0, w: 1200, h: 760 },
        );
        assert.equal(tiles.length, paths.length);
        assert.ok(
            close(
                tiles.reduce((sum, tile) => sum + tile.w * tile.h, 0),
                1200 * 760,
                0.1,
            ),
        );
    });

    it("the outline counts and shows every file, code or not", () => {
        const files = [
            ["README.md", "doc"],
            ["package.json", "manifest"],
            ["ci.yml", "workflow"],
            ["index.html", "web"],
            ["logo.svg", "asset"],
            ["tsconfig.json", "config"],
            ["notes.dat", "other"],
            ["a.js", "file"],
            ["b.js", "file"],
        ];
        state.codeGraph = {
            nodes: [
                ...files.map(([path, kind]) => ({ id: path, kind, name: path, path })),
                { id: "a.js#run", kind: "function", name: "run", path: "a.js", span: "L1-L2" },
            ],
            edges: [],
        };
        Object.assign(state, { search: "", scopeFilter: "", legendFilter: null });
        transport.indexWiringGraph(state.codeGraph);
        outline.renderOutlineView(false);
        assert.deepEqual(
            state.outlineSortedFiles.map((f) => f.path),
            files.map(([path]) => path).sort(),
        );
        assert.equal(viewerState.el.outlineCount.textContent, "9f / 1s");
        const html = viewerState.el.outlineList.innerHTML;
        for (const [path] of files) assert.ok(html.includes(path), `${path} in ${html}`);
    });
});
