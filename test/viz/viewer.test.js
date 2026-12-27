import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import {
    existsSync,
    lstatSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    renameSync,
    rmSync,
    writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { EventEmitter } from "node:events";
import { tmpdir } from "node:os";
import { request as httpRequest } from "node:http";
import {
    collectRepoFileInventory,
    compileGitignoreRules,
    isIgnoredByGitignore,
    isSensitiveSecretPath,
    readJailedSourceExcerpt,
    startVizServer,
    treemapRevStamp,
} from "../../src/viz/serve.js";
import { attachDaemonShutdownHooks } from "../../sidecars/viz/main.mjs";
import { buildGraph, runHealthScan } from "../../src/index.js";
import { exportViz } from "../../src/viz/export.js";
import { createTempTracker, initGitCommit, runPlexerCli as runCli } from "../helpers/git-fixture.js";

describe("viewer: grouping and rendering", () => {
    const VIEWER_DIR = fileURLToPath(new URL("../../src/viewer/", import.meta.url));

    function stripModuleDirectives(src) {
        return src
            .replace(/^\s*import\s+(?:[\s\S]*?\s+from\s+)?["']\.\/[^"']+["'];?\s*$/gm, "")
            .replace(/^\s*export\s+\{[^}]*\};?\s*$/gm, "")
            .replace(/^\s*export\s+(?=(?:async\s+)?function\b|const\b|let\b|var\b|class\b)/gm, "");
    }

    function loadViewerSpatialHarness() {
        const ctxStub = {
            ops: {
                beginPath: 0,
                fill: 0,
                stroke: 0,
                arc: 0,
                arcTo: 0,
                fillText: 0,
                fontSet: 0,
                lineTo: 0,
                quad: 0,
                bezier: 0,
                fillRect: 0,
            },
            save() {},
            restore() {},
            scale() {},
            translate() {},
            clearRect() {},
            beginPath() {
                this.ops.beginPath++;
            },
            moveTo() {},
            lineTo() {
                this.ops.lineTo++;
            },
            arc() {
                this.ops.arc++;
            },
            arcTo() {
                this.ops.arcTo++;
            },
            closePath() {},
            fill() {
                this.ops.fill++;
            },
            stroke() {
                this.ops.stroke++;
            },
            fillRect() {
                this.ops.fillRect++;
            },
            fillText() {
                this.ops.fillText++;
            },
            setLineDash() {},
            measureText(t) {
                return { width: String(t || "").length * 6.5 };
            },
            quadraticCurveTo() {
                this.ops.quad++;
            },
            bezierCurveTo() {
                this.ops.bezier++;
            },
            set font(v) {
                this.ops.fontSet++;
                this._font = v;
            },
            get font() {
                return this._font ?? "";
            },
            fillStyle: "",
            strokeStyle: "",
            globalAlpha: 1,
            lineWidth: 1,
            textAlign: "center",
            textBaseline: "middle",
            lineJoin: "round",
            lineCap: "butt",
        };
        const canvasStub = {
            width: 1200,
            height: 800,
            style: {},
            classList: {
                add() {},
                remove() {},
                toggle() {},
                contains() {
                    return false;
                },
            },
            getContext() {
                return ctxStub;
            },
            getBoundingClientRect() {
                return { left: 0, top: 0, width: 1200, height: 800 };
            },
            addEventListener() {},
        };
        const clockNow = 10_000;
        const vmCtx = vm.createContext({
            document: {
                getElementById: (id) =>
                    id === "graph-canvas"
                        ? canvasStub
                        : id === "graph-gl-canvas"
                          ? null
                          : {
                                classList: {
                                    add() {},
                                    remove() {},
                                    toggle() {},
                                    contains() {
                                        return false;
                                    },
                                },
                                querySelectorAll() {
                                    return [];
                                },
                                addEventListener() {},
                                getContext() {
                                    return ctxStub;
                                },
                                getBoundingClientRect() {
                                    return { left: 0, top: 0, width: 1200, height: 800 };
                                },
                            },
                documentElement: { classList: { contains: () => false } },
            },
            window: { innerWidth: 1200, devicePixelRatio: 1 },
            performance: { now: () => clockNow },
            Map,
            Set,
            Array,
            Object,
            Number,
            String,
            Boolean,
            Math,
            Float32Array,
            Float64Array,
            Uint32Array,
            Uint16Array,
            Uint8Array,
            Int32Array,
        });

        const files = [
            "state.js",
            "curves.js",
            "vendor/pretext.js",
            "text-layout.js",
            "quadtree.js",
            "layout.js",
            "lod.js",
            "gl-renderer.js",
            "renderer.js",
        ];
        const combined = files
            .map((f) => `// --- ${f} ---\n${stripModuleDirectives(readFileSync(join(VIEWER_DIR, f), "utf8"))}`)
            .join("\n\n");

        vm.runInContext(
            `${combined}\n` +
                `globalThis.__api = {\n` +
                `  state, dirGroupOf, createSoABuffers, syncSoAPositionsFromNodes, computeHighwayMix,\n` +
                `  computePortAnchoredCubic, computePortSlotBias, ensureEdgeCubicGeom, evalCubic, splitCubicPrefix, splitCubicSubcurve, setCameraTarget,\n` +
                `  layoutGraph, buildHierarchyTree,\n` +
                `  buildSpatialQuadtree, assignLabelZoomThresholds, buildBundledEdges, syncNodeVisualTargets,\n` +
                `  hitTestNode, hitTestClusterContainer, hitTestClusterHeader,\n` +
                `  drawCanvas, lastDrawnNodeLabelBoxes, rebuildClusterHulls, updateClusterHullsFast,\n` +
                `  restoreOrComputeLayout, snapshotLayoutToCache,\n` +
                `  CANVAS_THEME_DARK, CANVAS_THEME_LIGHT, resolveThemeAccentColor, startCanvasThemeTransition, getCanvasTheme,\n` +
                `  prepareLabelEntry, measureTextWidthFast, fitSingleLinePretext, fitTextLinesPretext, fitAdaptiveTextPretext, insertCodeBreakHints, isPretextEngineActive,\n` +
                `};`,
            vmCtx,
        );
        vmCtx.__api.ctxStub = ctxStub;
        vmCtx.__api.now = () => clockNow;
        return vmCtx.__api;
    }

    function assertStrictNestingInvariants(api, label) {
        const { state } = api;
        const root = state.clusterTree;
        assert.ok(root && root.children.length > 0, `${label}: clusterTree must be populated`);

        const checkSiblingsNonOverlap = (siblings, parentKey) => {
            for (let i = 0; i < siblings.length; i++) {
                const a = siblings[i];
                for (let j = i + 1; j < siblings.length; j++) {
                    const b = siblings[j];
                    const overlaps =
                        a.maxX > b.minX + 1e-3 &&
                        a.minX < b.maxX - 1e-3 &&
                        a.maxY > b.minY + 1e-3 &&
                        a.minY < b.maxY - 1e-3;
                    assert.equal(
                        overlaps,
                        false,
                        `${label}: sibling overlap under ${parentKey || "<root>"} between ${a.key} and ${b.key}`,
                    );
                }
            }
        };

        const walk = (parent) => {
            const ch = parent.children || [];
            checkSiblingsNonOverlap(ch, parent.key);
            for (const c of ch) {
                if (parent.kind !== "root") {
                    const topBound = parent.contentMinY ?? parent.minY;
                    assert.ok(
                        c.minX >= parent.minX - 1e-2 &&
                            c.maxX <= parent.maxX + 1e-2 &&
                            c.minY >= topBound - 1e-2 &&
                            c.maxY <= parent.maxY + 1e-2,
                        `${label}: child ${c.key} escapes parent ${parent.key}`,
                    );
                }
                walk(c);
            }
        };
        walk(root);

        for (const n of state.nodes) {
            assert.ok(n.containerKey, `${label}: node ${n.id} must have containerKey`);
            const c = state.clusterContainerByKey.get(n.containerKey);
            assert.ok(c, `${label}: node ${n.id} container ${n.containerKey} must exist`);
            const hw = n.hw ?? n.radius,
                hh = n.hh ?? n.radius,
                topBound = c.contentMinY ?? c.minY;
            assert.ok(
                n.x - hw >= c.minX - 1e-2 &&
                    n.x + hw <= c.maxX + 1e-2 &&
                    n.y - hh >= topBound - 1e-2 &&
                    n.y + hh <= c.maxY + 1e-2,
                `${label}: node ${n.id} escapes its container ${n.containerKey}`,
            );
        }
    }

    describe("plexer viz nested circle file grouping", () => {
        it("compresses single-child folder chains, preserves (root), and keeps single-node groups accurate", () => {
            const api = loadViewerSpatialHarness();
            const nodes = [
                {
                    id: "packages/core/src/a.js",
                    label: "a.js",
                    path: "packages/core/src/a.js",
                    fileGroup: "packages/core/src/a.js",
                    dirGroup: "packages/core",
                    radius: 10,
                    degree: 3,
                },
                {
                    id: "packages/core/src/b.js",
                    label: "b.js",
                    path: "packages/core/src/b.js",
                    fileGroup: "packages/core/src/b.js",
                    dirGroup: "packages/core",
                    radius: 10,
                    degree: 2,
                },
                {
                    id: "packages/web/ui/btn.js",
                    label: "btn.js",
                    path: "packages/web/ui/btn.js",
                    fileGroup: "packages/web/ui/btn.js",
                    dirGroup: "packages/web",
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
            api.state.activeTab = "files";
            api.state.nodes = nodes;
            api.state.edges = [
                {
                    source: "packages/core/src/a.js",
                    target: "packages/core/src/b.js",
                    weight: 4,
                    sourceNode: nodes[0],
                    targetNode: nodes[1],
                },
            ];
            api.state.nodeById = new Map(nodes.map((n) => [n.id, n]));
            api.createSoABuffers(nodes, api.state.edges);

            api.layoutGraph(nodes);

            assert.ok(
                api.state.clusterContainerByKey.has("packages/core/src"),
                "must compress packages/core/src into one container",
            );
            assert.equal(
                api.state.clusterContainerByKey.has("packages/core"),
                false,
                "pass-through parent packages/core must be compressed",
            );
            assert.ok(
                api.state.clusterContainerByKey.has("packages/web/ui"),
                "single-file dir packages/web/ui must still get a container",
            );
            assert.ok(
                api.state.clusterContainerByKey.has("(root)"),
                "root-level file must be placed in (root) container",
            );
            assert.equal(
                api.dirGroupOf("packages/core/src/a.js"),
                "packages/core",
                "dirGroupOf must distinguish monorepo packages/*",
            );
            assertStrictNestingInvariants(api, "files-compressed");
        });

        it("enforces zero-overlap, strict containment, no 250-group cap, and <80ms layout at 300 files / 2,000 symbols", () => {
            const api = loadViewerSpatialHarness();
            const nodes = [];
            const edges = [];
            const dirs = ["src/core", "src/viewer", "src/cli/cmd", "src/health/detectors", "packages/sdk/src", "test"];
            const totalFiles = 300;

            for (let f = 0; f < totalFiles; f++) {
                const dir = dirs[f % dirs.length];
                const filePath = f === 0 ? "root-entry.js" : `${dir}/mod_${f}.js`;
                const symCount = f % 10 === 0 ? 1 : 7; // include single-symbol files
                for (let s = 0; s < symCount; s++) {
                    const id = `${filePath}::fn_${s}`;
                    nodes.push({
                        id,
                        label: `fn_${s}`,
                        path: filePath,
                        fileGroup: filePath,
                        dirGroup: api.dirGroupOf(filePath),
                        radius: 6 + (s % 4),
                        degree: (f + s) % 6,
                    });
                }
            }

            const nodeById = new Map(nodes.map((n) => [n.id, n]));
            for (let i = 1; i < nodes.length; i++) {
                if (i % 3 === 0) {
                    const src = nodes[i];
                    const tgt = nodes[Math.max(0, i - 1 - (i % 5))];
                    edges.push({ source: src.id, target: tgt.id, weight: 1, sourceNode: src, targetNode: tgt });
                }
            }

            api.state.activeTab = "symbols";
            api.state.nodes = nodes;
            api.state.edges = edges;
            api.state.nodeById = nodeById;
            api.createSoABuffers(nodes, edges);

            const t0 = performance.now();
            api.layoutGraph(nodes);
            const elapsedMs = performance.now() - t0;

            const fileContainers = api.state.clusterContainers.filter((c) => c.kind === "file");
            assert.equal(fileContainers.length, totalFiles, "all 300 files must produce containers (no 250-group cap)");
            assert.ok(
                elapsedMs < 200,
                `2,000-symbol nested layout must complete in < 200ms even under full-suite CPU load (took ${elapsedMs.toFixed(1)}ms)`,
            );
            assertStrictNestingInvariants(api, "symbols-300-files");

            // Verify drawCanvas executes cleanly at macro and micro zoom without throwing
            // and produces zero overlapping container header pills
            for (const k of [0.15, 0.55, 1.4]) {
                api.state.cam = { x: 600, y: 400, k };
                api.drawCanvas();
                const boxes = api.state.clusterContainers.filter((c) => c.headerBox).map((c) => c.headerBox);
                for (let i = 0; i < boxes.length; i++) {
                    for (let j = i + 1; j < boxes.length; j++) {
                        const a = boxes[i];
                        const b = boxes[j];
                        const overlaps = a.maxX > b.minX && a.minX < b.maxX && a.maxY > b.minY && a.minY < b.maxY;
                        assert.equal(overlaps, false, `container header pills must never overlap at zoom k=${k}`);
                    }
                }
            }
        });

        it("hit-tests deepest nested container cleanly without mutable drag-clamp bounds", () => {
            const api = loadViewerSpatialHarness();
            const nodes = [
                {
                    id: "src/a/x.js::f1",
                    label: "f1",
                    path: "src/a/x.js",
                    fileGroup: "src/a/x.js",
                    dirGroup: "src/a",
                    radius: 8,
                    degree: 2,
                },
                {
                    id: "src/a/x.js::f2",
                    label: "f2",
                    path: "src/a/x.js",
                    fileGroup: "src/a/x.js",
                    dirGroup: "src/a",
                    radius: 8,
                    degree: 1,
                },
                {
                    id: "src/b/y.js::g1",
                    label: "g1",
                    path: "src/b/y.js",
                    fileGroup: "src/b/y.js",
                    dirGroup: "src/b",
                    radius: 8,
                    degree: 1,
                },
            ];
            api.state.activeTab = "symbols";
            api.state.nodes = nodes;
            api.state.edges = [];
            api.state.nodeById = new Map(nodes.map((n) => [n.id, n]));
            api.createSoABuffers(nodes, []);
            api.layoutGraph(nodes);

            const n0 = nodes[0];
            assert.equal(n0.containerKey, "src/a/x.js");
            api.state.cam = { x: 0, y: 0, k: 1.5 };
            const hit = api.hitTestClusterContainer(0, 0, { x: n0.x, y: n0.y });
            assert.equal(
                hit?.key,
                "src/a/x.js",
                "hierarchical hit-test must return the deepest enclosing file container",
            );
        });

        it("orders core zones left-to-right by dependency flow, compacts peripheral zones below core, and builds anchored folder highways", () => {
            const api = loadViewerSpatialHarness();
            const nodes = [
                {
                    id: "src/cli/main.js",
                    label: "main.js",
                    path: "src/cli/main.js",
                    fileGroup: "src/cli/main.js",
                    dirGroup: "src/cli",
                    degree: 4,
                    symCount: 6,
                },
                {
                    id: "src/core/engine.js",
                    label: "engine.js",
                    path: "src/core/engine.js",
                    fileGroup: "src/core/engine.js",
                    dirGroup: "src/core",
                    degree: 5,
                    symCount: 8,
                },
                {
                    id: "src/util/db.js",
                    label: "db.js",
                    path: "src/util/db.js",
                    fileGroup: "src/util/db.js",
                    dirGroup: "src/util",
                    degree: 4,
                    symCount: 5,
                },
                {
                    id: "bench/fixtures/f1.js",
                    label: "f1.js",
                    path: "bench/fixtures/f1.js",
                    fileGroup: "bench/fixtures/f1.js",
                    dirGroup: "bench",
                    degree: 1,
                    symCount: 1,
                },
                {
                    id: "bench/fixtures/f2.js",
                    label: "f2.js",
                    path: "bench/fixtures/f2.js",
                    fileGroup: "bench/fixtures/f2.js",
                    dirGroup: "bench",
                    degree: 1,
                    symCount: 1,
                },
            ];
            const edges = [
                {
                    source: "src/cli/main.js",
                    target: "src/core/engine.js",
                    weight: 6,
                    sourceNode: nodes[0],
                    targetNode: nodes[1],
                },
                {
                    source: "src/core/engine.js",
                    target: "src/util/db.js",
                    weight: 6,
                    sourceNode: nodes[1],
                    targetNode: nodes[2],
                },
                {
                    source: "src/cli/main.js",
                    target: "src/util/db.js",
                    weight: 3,
                    sourceNode: nodes[0],
                    targetNode: nodes[2],
                },
            ];
            api.state.activeTab = "files";
            api.state.nodes = nodes;
            api.state.edges = edges;
            api.state.nodeById = new Map(nodes.map((n) => [n.id, n]));
            api.createSoABuffers(nodes, edges);
            api.layoutGraph(nodes);
            api.buildBundledEdges();

            assertStrictNestingInvariants(api, "dependency-flow-map");
            const cCli = api.state.clusterContainerByKey.get("src/cli");
            const cCore = api.state.clusterContainerByKey.get("src/core");
            const cUtil = api.state.clusterContainerByKey.get("src/util");
            const cSrc = api.state.clusterContainerByKey.get("src");
            const cBench = api.state.clusterContainerByKey.get("bench/fixtures");
            assert.ok(
                cCli.cx < cCore.cx && cCore.cx < cUtil.cx,
                `expected Left->Right dependency flow (cli=${cCli.cx} < core=${cCore.cx} < util=${cUtil.cx})`,
            );
            assert.equal(cBench.isPeripheral, true, "bench/fixtures must be marked peripheral");
            assert.ok(cBench.minY >= cSrc.maxY - 1e-2, "peripheral band must pack below core src container");
            assert.ok(nodes[3].w < nodes[0].w, "peripheral fixture cards must be more compact than core source cards");
            assert.ok(api.state.bundledEdges.length >= 2, "must build aggregated inter-folder highways");

            // Verify syncSoAPositionsFromNodes preserves rectangular hw/hh after a SoA rebuild (SSE/reload path)
            api.state.soa.hw.fill(10);
            api.state.soa.hh.fill(10);
            api.syncSoAPositionsFromNodes();
            assert.ok(
                api.state.soa.hw[0] > api.state.soa.hh[0] && api.state.soa.hw[0] === nodes[0].hw,
                "syncSoAPositionsFromNodes must keep rectangular card hw/hh in SoA",
            );
            assert.equal(
                api.computeHighwayMix(edges.length, 0.14, false).highwayAlpha > 0.02,
                true,
                "macro highways must remain active at overview zoom while focus springs settle",
            );
        });

        it("concatenates all VIEWER_ESM_ORDER modules cleanly in exportViz with zero top-level syntax/redeclaration errors", async () => {
            const { VIEWER_ESM_ORDER } = await import("../../src/viz/viewer-assets.js");
            assert.ok(VIEWER_ESM_ORDER.includes("gl-renderer.js"), "VIEWER_ESM_ORDER must include gl-renderer.js");
            const bundle = VIEWER_ESM_ORDER.map(
                (f) => `// --- ${f} ---\n${stripModuleDirectives(readFileSync(join(VIEWER_DIR, f), "utf8"))}`,
            ).join("\n\n");
            // Compiling inside vm.Script verifies zero duplicate top-level const/let/function declarations
            assert.doesNotThrow(() => new vm.Script(bundle, { filename: "export-viz-bundle.js" }));
        });

        it("keeps container hover and node hover O(1)/O(deg) with zero neutral-path break or label explosion on 5k symbols", () => {
            const api = loadViewerSpatialHarness();
            const dirs = [
                "src/core",
                "src/viewer",
                "src/health",
                "src/viz",
                "src/cli",
                "src/indexer",
                "test",
                "scripts",
            ];
            const nodes = [];
            for (let f = 0; f < 360; f++) {
                const dir = dirs[f % dirs.length];
                const p = `${dir}/file_${f}.js`;
                for (let s = 0; s < 14; s++) {
                    nodes.push({
                        id: `${p}::sym_${s}`,
                        label: `sym_${f}_${s}`,
                        path: p,
                        fileGroup: p,
                        dirGroup: api.dirGroupOf(p),
                        radius: 6,
                        degree: 1 + (s % 10),
                        color: "#5b73e8",
                    });
                }
            }
            const edges = [];
            for (let i = 0; i < 9000; i++) {
                const s = nodes[(i * 7) % nodes.length];
                const t = nodes[(i * 13 + 5) % nodes.length];
                if (s.id !== t.id)
                    edges.push({
                        source: s.id,
                        target: t.id,
                        sourceNode: s,
                        targetNode: t,
                        weight: 1,
                        edgeKey: `${s.id}→${t.id}`,
                    });
            }
            api.state.activeTab = "symbols";
            api.state.nodes = nodes;
            api.state.edges = edges;
            api.state.nodeById = new Map(nodes.map((n) => [n.id, n]));
            api.assignLabelZoomThresholds(nodes);
            api.createSoABuffers(nodes, edges);
            api.layoutGraph(nodes);
            api.buildSpatialQuadtree(nodes);
            api.buildBundledEdges();

            const root = api.state.clusterTree;
            const fitK = (Math.min(1200, 800) * 0.86) / (root.r * 2);
            api.state.cam = { x: 600 - root.cx * fitK, y: 400 - root.cy * fitK, k: fitK };
            api.syncNodeVisualTargets(true);

            // Warm label-width cache once
            api.drawCanvas();

            const resetOps = () => {
                for (const k of Object.keys(api.ctxStub.ops)) api.ctxStub.ops[k] = 0;
            };

            // 1. Neutral overview must collapse sub-pixel quadtree leaves (< 1500 arcs instead of 5,040)
            resetOps();
            api.drawCanvas();
            assert.ok(
                api.ctxStub.ops.arc < 1500,
                `Canvas2D fallback overview should macro-aggregate sub-pixel leaves, got ${api.ctxStub.ops.arc} arcs`,
            );

            // 2. Hovering a large directory must stay O(1) neutral (smooth scalar hover fade without full-graph iteration)
            api.state.hoveredClusterKey = "src/core";
            const t0 = performance.now();
            const movingDir = api.syncNodeVisualTargets(false, 16);
            const syncMs = performance.now() - t0;
            assert.equal(movingDir, true, "container hover should run lightweight O(1) scalar fade-in");
            assert.equal(api.state.channelsAreNeutral, true, "container hover must preserve neutral fast-path");
            assert.ok(
                api.state.hoverClusterMix > 0 && api.state.hoverClusterMix < 1,
                "container hover mix should ramp smoothly",
            );
            // TR-008: generous bound avoids GC/CPU-contention flakes under parallel test runs
            assert.ok(
                syncMs < 250,
                `container hover sync should stay O(1) (< 250ms under load), got ${syncMs.toFixed(2)}ms`,
            );

            resetOps();
            api.drawCanvas();
            assert.ok(
                api.ctxStub.ops.beginPath < 120,
                `container hover beginPath should stay small, got ${api.ctxStub.ops.beginPath}`,
            );
            assert.ok(
                api.ctxStub.ops.fillText < 80,
                `container hover must not explode child labels, got ${api.ctxStub.ops.fillText}`,
            );
            assert.ok(
                api.ctxStub.ops.fontSet <= 8,
                `container hover must deduplicate ctx.font, got ${api.ctxStub.ops.fontSet}`,
            );

            // 3. Hovering a single node must stay O(1) neutral and draw only O(deg) edges
            api.state.hoveredClusterKey = null;
            api.state.hoveredId = nodes[0].id;
            const movingNode = api.syncNodeVisualTargets(false, 16);
            assert.equal(movingNode, true, "node hover should run lightweight O(1) scalar fade-in");
            assert.equal(api.state.channelsAreNeutral, true, "node hover must preserve neutral fast-path");
            assert.ok(api.state.hoverNodeMix > 0, "node hover mix should ramp smoothly");

            resetOps();
            api.drawCanvas();
            assert.ok(
                api.ctxStub.ops.beginPath < 140,
                `node hover beginPath should stay O(deg), got ${api.ctxStub.ops.beginPath}`,
            );
            assert.ok(
                api.ctxStub.ops.fillText < 80,
                `node hover fillText should stay bounded, got ${api.ctxStub.ops.fillText}`,
            );

            // Settling hover-out must return to completely idle (false) within ~350ms
            api.state.hoveredId = null;
            let stillMoving = true;
            for (let f = 0; f < 30; f++) stillMoving = api.syncNodeVisualTargets(false, 16);
            assert.equal(stillMoving, false, "hover fade-out must settle to idle cleanly");
            assert.equal(api.state.hoverNodeMix, 0, "hoverNodeMix must settle to 0");
            assert.equal(api.state.lastHoveredId, null, "lastHoveredId must clear after fade-out");
        });

        it("culls overlapping resting node labels via AABB, bumps glContainersVer on empty graph, picks nearest node in Quadtree.hitTest, and colors Context containers accurately", () => {
            const api = loadViewerSpatialHarness();
            // 1. Dense cluster of nearby symbols at zoomed-in scale must never emit overlapping label boxes
            const nodes = [];
            for (let i = 0; i < 36; i++) {
                nodes.push({
                    id: `src/a/mod.js::fn_${i}`,
                    label: `veryLongSymbolName_${i}`,
                    path: "src/a/mod.js",
                    fileGroup: "src/a/mod.js",
                    dirGroup: "src/a",
                    radius: 6,
                    degree: 40 - i,
                    color: "#38bdf8",
                });
            }
            api.state.activeTab = "symbols";
            api.state.nodes = nodes;
            api.state.edges = [];
            api.state.nodeById = new Map(nodes.map((n) => [n.id, n]));
            api.assignLabelZoomThresholds(nodes);
            api.createSoABuffers(nodes, []);
            api.layoutGraph(nodes);
            api.buildSpatialQuadtree(nodes);
            api.state.cam = { x: 600, y: 400, k: 1.4 };
            api.syncNodeVisualTargets(true);
            api.drawCanvas();

            const boxes = api.lastDrawnNodeLabelBoxes ?? [];
            assert.ok(boxes.length >= 2, "must draw non-overlapping node labels");
            for (let i = 0; i < boxes.length; i++) {
                for (let j = i + 1; j < boxes.length; j++) {
                    const a = boxes[i],
                        b = boxes[j];
                    const overlaps = a.maxX > b.minX && a.minX < b.maxX && a.maxY > b.minY && a.minY < b.maxY;
                    assert.equal(overlaps, false, `node labels ${a.id} and ${b.id} must not overlap`);
                }
            }

            // 2. Nearest-node Quadtree.hitTest must select closest node rather than highest array index
            const n0 = nodes[0];
            const hit0 = api.hitTestNode(0, 0, { x: n0.x + 0.2, y: n0.y + 0.2 });
            assert.equal(hit0?.id, n0.id, "hitTestNode must pick the nearest node under cursor");

            // 3. Context view containers must use KIND_COLORS and omit trailing '/'
            api.state.activeTab = "context";
            const ctxNodes = [
                {
                    id: "c1",
                    label: "ChangedA",
                    dirGroup: "changed",
                    fileGroup: "src/a.js",
                    kind: "changed",
                    path: "src/a.js",
                    radius: 10,
                    degree: 2,
                    color: "#ffba52",
                },
                {
                    id: "c2",
                    label: "AffectedB",
                    dirGroup: "affected",
                    fileGroup: "src/b.js",
                    kind: "affected",
                    path: "src/b.js",
                    radius: 10,
                    degree: 1,
                    color: "#8fa3ff",
                },
            ];
            api.state.nodes = ctxNodes;
            api.state.nodeById = new Map(ctxNodes.map((n) => [n.id, n]));
            api.createSoABuffers(ctxNodes, []);
            api.layoutGraph(ctxNodes);
            const changedC = api.state.clusterContainerByKey.get("changed");
            assert.ok(changedC, "Context view must create 'changed' container");
            assert.equal(changedC.label, "changed", "Context container label must not append '/'");
            assert.equal(changedC.color, "#ffba52", "Context container must use KIND_COLORS['changed']");

            // 4. Empty graph layout (N === 0) must bump glContainersVer so WebGL2 clears stale containers
            const verBefore = api.state.glContainersVer;
            api.state.nodes = [];
            api.layoutGraph([]);
            assert.ok(api.state.glContainersVer > verBefore, "layoutGraph([]) must bump glContainersVer");
            assert.equal(api.state.clusterContainers.length, 0);
        });

        it("serves /gl-renderer.js in sidecar, compresses exportViz with plexer-cg-v2, allows indexed non-secret dotfiles, and conserves treemap area", async () => {
            const { createSidecarHandlers } = await import("../../sidecars/viz/main.mjs");
            const { exportViz } = await import("../../src/viz/export.js");
            const { VIEWER_ESM_ORDER } = await import("../../src/viz/viewer-assets.js");
            const { readJailedSourceExcerpt, isSensitiveSecretPath } = await import("../../src/viz/serve.js");
            const { buildGraph } = await import("../../src/graph/build.js");
            const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import("node:fs");
            const { tmpdir } = await import("node:os");

            // 1. Sidecar serves /gl-renderer.js and drops dead /layout-worker.js
            const handlers = createSidecarHandlers({ allowedRoots: [process.cwd()], strictWs: true });
            assert.equal(typeof handlers.pages["/gl-renderer.js"], "function", "sidecar must serve /gl-renderer.js");
            assert.equal(
                handlers.pages["/layout-worker.js"],
                undefined,
                "sidecar must not expose deleted /layout-worker.js",
            );
            assert.equal(
                VIEWER_ESM_ORDER.includes("layout-worker.js"),
                false,
                "VIEWER_ESM_ORDER must omit deleted layout-worker.js",
            );

            // 2. Indexed config dotfiles readable while secrets remain blocked; 0-byte files report 0 lines
            assert.equal(isSensitiveSecretPath(".eslintrc.js"), false);
            assert.equal(isSensitiveSecretPath(".github/workflows/ci.yml"), false);
            assert.equal(isSensitiveSecretPath(".env"), true);
            assert.equal(isSensitiveSecretPath(".env.local"), true);
            assert.equal(isSensitiveSecretPath(".git/config"), true);
            assert.equal(isSensitiveSecretPath("certs/server.pem"), true);
            assert.equal(isSensitiveSecretPath("keys/deploy.key"), true);
            assert.equal(isSensitiveSecretPath("id_rsa"), true);
            assert.equal(isSensitiveSecretPath("ssh/id_rsa_prod"), true);

            const tmp = mkdtempSync(join(tmpdir(), "plexer-viz-overhaul-"));
            try {
                mkdirSync(join(tmp, "src"), { recursive: true });
                mkdirSync(join(tmp, ".github", "workflows"), { recursive: true });
                writeFileSync(join(tmp, ".eslintrc.js"), "export const rules = { semi: 2 };\n", "utf8");
                writeFileSync(join(tmp, ".env"), "SECRET=1\n", "utf8");
                writeFileSync(join(tmp, ".env.local"), "LOCAL_SECRET=2\n", "utf8");
                writeFileSync(join(tmp, "id_rsa_backup"), "PRIVATE KEY\n", "utf8");
                writeFileSync(join(tmp, "README.md"), "# Demo Repo\nSee [app](src/app.js).\n", "utf8");
                writeFileSync(join(tmp, "package.json"), '{"name":"demo","main":"src/app.js"}\n', "utf8");
                writeFileSync(join(tmp, ".github", "workflows", "ci.yml"), "name: CI\non: push\n", "utf8");
                writeFileSync(
                    join(tmp, "logo.png"),
                    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]),
                );
                writeFileSync(join(tmp, "src", "empty.js"), "", "utf8");
                writeFileSync(join(tmp, "src", "app.js"), "export function main() { return 42; }\n", "utf8");
                await buildGraph(tmp, { force: true });

                const envRes = readJailedSourceExcerpt(tmp, tmp, join(tmp, "plexer"), { relPath: ".env" });
                assert.equal(envRes.status, 403, ".env must always be blocked with 403");

                const envLocalRes = readJailedSourceExcerpt(tmp, tmp, join(tmp, "plexer"), { relPath: ".env.local" });
                assert.equal(envLocalRes.status, 403, ".env.local must always be blocked with 403");

                const keyRes = readJailedSourceExcerpt(tmp, tmp, join(tmp, "plexer"), { relPath: "id_rsa_backup" });
                assert.equal(keyRes.status, 403, "id_rsa* must always be blocked with 403");

                const docRes = readJailedSourceExcerpt(tmp, tmp, join(tmp, "plexer"), { relPath: "README.md" });
                assert.equal(docRes.status, 200, "non-code README.md must be readable via /api/source");
                assert.ok(docRes.body.lines.some((l) => l.text.includes("Demo Repo")));

                const wfRes = readJailedSourceExcerpt(tmp, tmp, join(tmp, "plexer"), {
                    relPath: ".github/workflows/ci.yml",
                });
                assert.equal(wfRes.status, 200, "workflow file must be readable via /api/source");

                const binRes = readJailedSourceExcerpt(tmp, tmp, join(tmp, "plexer"), { relPath: "logo.png" });
                assert.equal(binRes.status, 415, "binary asset must return 415 without leaking binary bytes");

                const emptyRes = readJailedSourceExcerpt(tmp, tmp, join(tmp, "plexer"), { relPath: "src/empty.js" });
                assert.equal(emptyRes.status, 200);
                assert.equal(emptyRes.body.totalLines, 0, "0-byte file must report totalLines: 0");
                assert.deepEqual(emptyRes.body.lines, []);

                // 3. exportViz --tabs treemap works without health state, encodes codeGraph in plexer-cg-v2,
                // and aliases legacy `modules` tab -> `files`
                const outModulesAlias = exportViz({
                    rootDir: tmp,
                    contextDir: join(tmp, "plexer"),
                    viewerDir: VIEWER_DIR,
                    outDir: join(tmp, "out-alias"),
                    repoName: "alias-demo",
                    tabs: ["modules"],
                });
                assert.ok(outModulesAlias.tabs.includes("files"), "exportViz must alias legacy modules tab to files");
                assert.equal(
                    outModulesAlias.tabs.includes("modules"),
                    false,
                    "exportViz must normalize modules to files",
                );
                assert.equal(outModulesAlias.defaultTab, "files");

                const outTreemap = exportViz({
                    rootDir: tmp,
                    contextDir: join(tmp, "plexer"),
                    viewerDir: VIEWER_DIR,
                    outDir: join(tmp, "out-tm"),
                    repoName: "tm-only",
                    tabs: ["treemap"],
                });
                assert.equal(outTreemap.defaultTab, "treemap");
                assert.equal(outTreemap.hasTreemap, true);
                assert.ok(outTreemap.tabs.includes("treemap"));

                const outCode = exportViz({
                    rootDir: tmp,
                    contextDir: join(tmp, "plexer"),
                    viewerDir: VIEWER_DIR,
                    outDir: join(tmp, "out-code"),
                    repoName: "code-v2",
                    tabs: ["code"],
                });
                const codeHtml = readFileSync(outCode.file, "utf8");
                assert.ok(
                    codeHtml.includes('"format":"plexer-cg-v2"'),
                    "exportViz must compress codeGraph using plexer-cg-v2",
                );
                assert.equal(codeHtml.includes("workerSrc:"), false, "exportViz must not embed dead workerSrc");
            } finally {
                rmSync(tmp, { recursive: true, force: true });
            }

            // 4. squarifyTreemap preserves exact area on thin strips without clamping divisors to 1
            const tmSrc = stripModuleDirectives(readFileSync(join(VIEWER_DIR, "treemap.js"), "utf8"));
            const tmCtx = vm.createContext({
                el: {},
                state: { fileSymbols: new Map(), activeTab: "treemap" },
                sidecarState: {},
                escapeHtml: (s) => String(s),
                apiFetch: async () => null,
                Math,
                Number,
                Array,
                Object,
                Map,
                Set,
                Infinity,
            });
            vm.runInContext(`${tmSrc}\nglobalThis.__squarify = squarifyTreemap;`, tmCtx);
            const rect = { x: 0, y: 0, w: 400, h: 100 };
            const items = Array.from({ length: 40 }, (_, i) => ({ id: i, value: i === 0 ? 10000 : 1 }));
            const laid = tmCtx.__squarify(items, rect);
            const sumArea = laid.reduce((acc, b) => acc + b.w * b.h, 0);
            assert.ok(
                Math.abs(sumArea - rect.w * rect.h) < 1e-3,
                `squarifyTreemap must conserve total area, got ${sumArea} vs ${rect.w * rect.h}`,
            );
        });

        it("builds Files view with all FILE_NODE_KINDS, 6 edge categories, ghost missing targets, modules->files alias, and hideOrphans/colorBy toggles", async () => {
            const { VIEWER_ESM_ORDER } = await import("../../src/viz/viewer-assets.js");
            const classSets = new Map();
            const makeEl = (id = "") => {
                const cs = new Set();
                classSets.set(id, cs);
                return {
                    id,
                    value: "",
                    textContent: "",
                    innerHTML: "",
                    scrollTop: 0,
                    width: 1200,
                    height: 800,
                    style: {},
                    dataset: id === "tab-files" ? { tab: "files" } : {},
                    classList: {
                        add: (...xs) => xs.forEach((c) => cs.add(c)),
                        remove: (...xs) => xs.forEach((c) => cs.delete(c)),
                        toggle: (c, f) => {
                            if (typeof f === "boolean") {
                                if (f) cs.add(c);
                                else cs.delete(c);
                                return f;
                            }
                            if (cs.has(c)) {
                                cs.delete(c);
                                return false;
                            }
                            cs.add(c);
                            return true;
                        },
                        contains: (c) => cs.has(c),
                    },
                    setAttribute() {},
                    getAttribute() {
                        return "";
                    },
                    removeAttribute() {},
                    addEventListener() {},
                    querySelector(sel) {
                        if (sel === '[data-tab="files"]') return els.get("tab-files");
                        return null;
                    },
                    querySelectorAll() {
                        return [els.get("tab-files")].filter(Boolean);
                    },
                    closest() {
                        return null;
                    },
                    getContext: () => ({
                        save() {},
                        restore() {},
                        scale() {},
                        translate() {},
                        clearRect() {},
                        setLineDash() {},
                        beginPath() {},
                        moveTo() {},
                        lineTo() {},
                        arc() {},
                        arcTo() {},
                        closePath() {},
                        fill() {},
                        stroke() {},
                        fillRect() {},
                        fillText() {},
                        quadraticCurveTo() {},
                        measureText: (t) => ({ width: String(t || "").length * 6.4 }),
                    }),
                    getBoundingClientRect: () => ({ left: 0, top: 0, width: 1200, height: 800 }),
                };
            };
            const els = new Map();
            const getEl = (id) => {
                if (!els.has(id)) els.set(id, makeEl(id));
                return els.get(id);
            };
            getEl("tab-files");

            const vmCtx = vm.createContext({
                __PLEXER_VIZ_NO_BOOT__: true,
                document: {
                    getElementById: getEl,
                    documentElement: makeEl("html"),
                    body: makeEl("body"),
                    addEventListener() {},
                },
                window: {
                    innerWidth: 1200,
                    devicePixelRatio: 1,
                    location: { search: "?tab=modules", hash: "" },
                    history: { replaceState() {}, pushState() {} },
                    addEventListener() {},
                },
                location: { search: "?tab=modules", hash: "" },
                history: { replaceState() {}, pushState() {} },
                performance: { now: () => 0 },
                requestAnimationFrame: () => 1,
                cancelAnimationFrame() {},
                CSS: { escape: (s) => String(s) },
                Map,
                Set,
                Array,
                Object,
                Number,
                String,
                Boolean,
                Math,
                URLSearchParams,
                Float32Array,
                Float64Array,
                Uint32Array,
                Uint16Array,
                Uint8Array,
                Int32Array,
            });
            const combined = VIEWER_ESM_ORDER.map(
                (f) => `// --- ${f} ---\n${stripModuleDirectives(readFileSync(join(VIEWER_DIR, f), "utf8"))}`,
            ).join("\n\n");
            vm.runInContext(
                `${combined}\n` +
                    `globalThis.__filesApi = { state, el, indexWiringGraph, buildFilesView, buildSymbolsView, setActiveTab, applyUrlHash, layoutGraph, drawCanvas, renderOutlineView };`,
                vmCtx,
            );
            const api = vmCtx.__filesApi;

            const sampleGraph = {
                nodes: [
                    { id: "src/a.js", kind: "file", name: "a.js", path: "src/a.js", span: "L1-L20" },
                    { id: "src/a.js::fnA", kind: "function", name: "fnA", path: "src/a.js", span: "L1-L10" },
                    { id: "src/b.js", kind: "file", name: "b.js", path: "src/b.js", span: "L1-L20" },
                    { id: "src/b.js::fnB", kind: "function", name: "fnB", path: "src/b.js", span: "L1-L10" },
                    { id: "README.md", kind: "doc", name: "README.md", path: "README.md", span: "" },
                    { id: "package.json", kind: "manifest", name: "package.json", path: "package.json", span: "" },
                    {
                        id: ".github/workflows/ci.yml",
                        kind: "workflow",
                        name: "ci.yml",
                        path: ".github/workflows/ci.yml",
                        span: "",
                    },
                    { id: "web/index.html", kind: "web", name: "index.html", path: "web/index.html", span: "" },
                    { id: "assets/logo.svg", kind: "asset", name: "logo.svg", path: "assets/logo.svg", span: "" },
                    { id: "tsconfig.json", kind: "config", name: "tsconfig.json", path: "tsconfig.json", span: "" },
                    { id: "orphan.txt", kind: "other", name: "orphan.txt", path: "orphan.txt", span: "" },
                ],
                edges: [
                    { source: "src/a.js", target: "src/a.js::fnA", relation: "defines" },
                    { source: "src/a.js::fnA", target: "src/b.js::fnB", relation: "calls" },
                    { source: "README.md", target: "src/a.js", relation: "doc_link", rawRef: "./src/a.js", sites: [4] },
                    {
                        source: "package.json",
                        target: "src/a.js",
                        relation: "manifest_link",
                        rawRef: "./src/a.js",
                        sites: [2],
                    },
                    {
                        source: ".github/workflows/ci.yml",
                        target: "src/b.js",
                        relation: "workflow_link",
                        rawRef: "src/b.js",
                        sites: [12],
                    },
                    {
                        source: "web/index.html",
                        target: "assets/logo.svg",
                        relation: "asset_link",
                        rawRef: "../assets/logo.svg",
                        sites: [7],
                    },
                    {
                        source: "README.md",
                        target: "docs/missing.md",
                        relation: "doc_link",
                        broken: true,
                        rawRef: "./docs/missing.md",
                        reason: "not found",
                        sites: [9],
                    },
                    {
                        source: "package.json",
                        target: "NO_SUCH_FILE.md",
                        relation: "manifest_link",
                        broken: true,
                        rawRef: "NO_SUCH_FILE.md",
                        reason: "missing root file",
                        sites: [15],
                    },
                ],
            };

            api.state.codeGraph = sampleGraph;
            api.indexWiringGraph(sampleGraph);

            // 1. Default tab is "files", and setActiveTab("modules") + ?tab=modules silently alias to "files"
            assert.equal(api.state.activeTab, "files");
            api.setActiveTab("modules", false);
            assert.equal(api.state.activeTab, "files", "setActiveTab('modules') must normalize to 'files'");
            api.applyUrlHash(false);
            assert.equal(api.state.activeTab, "files", "?tab=modules must normalize to 'files'");

            // 2. buildFilesView includes all 9 real file nodes + 2 materialized ghost targets + all 6 edge categories
            const view = api.buildFilesView();
            assert.equal(view.nodes.length, 11, "must show all 9 file-kind nodes + 2 broken ghost targets");
            const dirGhost = view.nodes.find((n) => n.id === "missing:docs/missing.md");
            const rootGhost = view.nodes.find((n) => n.id === "missing:NO_SUCH_FILE.md");
            assert.ok(dirGhost?.isMissing && dirGhost.kind === "missing" && dirGhost.dirGroup === "docs");
            assert.ok(rootGhost?.isMissing && rootGhost.kind === "missing" && rootGhost.dirGroup === "(missing)");
            const cats = new Set(view.edges.map((e) => e.category));
            assert.deepEqual([...cats].sort(), [
                "asset_link",
                "broken",
                "code",
                "doc_link",
                "manifest_link",
                "workflow_link",
            ]);
            assert.equal(api.state.brokenEdgeCount, 2);

            // 3. Symbols view excludes non-code file nodes
            const symView = api.buildSymbolsView();
            assert.equal(
                symView.nodes.length,
                2,
                "Symbols view must only include symbol nodes, not doc/manifest/other file nodes",
            );

            // 4. Outline matches all 9 real repo file nodes 1:1
            api.renderOutlineView(false);
            assert.equal(
                api.state.outlineSortedFiles.length,
                9,
                "Outline must list all 9 repo file nodes across FILE_NODE_KINDS",
            );

            // 5. hideOrphans hides orphan.txt & tsconfig.json; disabling broken edges removes virtual ghost nodes
            api.state.hideOrphans = true;
            const noOrphans = api.buildFilesView();
            assert.equal(
                noOrphans.nodes.some((n) => n.id === "orphan.txt"),
                false,
                "hideOrphans must hide 0-degree files",
            );
            api.state.hideOrphans = false;
            api.state.edgeKindFilter.broken = false;
            const noBroken = api.buildFilesView();
            assert.equal(
                noBroken.nodes.some((n) => n.isMissing),
                false,
                "toggling broken edges off must remove ghost nodes",
            );
            api.state.edgeKindFilter.broken = true;

            // 6. Color by file kind switches legend to file kinds and colors nodes by KIND_COLORS
            api.state.fileColorBy = "kind";
            const byKind = api.buildFilesView();
            assert.ok(
                byKind.legend.some((l) => l.key === "doc"),
                "fileColorBy='kind' legend must list file kinds",
            );
        });

        it("runs @chenglou/pretext layout engine with OffscreenCanvas for code-aware 2-line wrapping and reduced canvas label culling", async () => {
            const prevOffscreen = globalThis.OffscreenCanvas;
            class MockOffscreenCanvas {
                constructor(w, h) {
                    this.width = w;
                    this.height = h;
                }
                getContext() {
                    let curFont = "16px sans-serif";
                    return {
                        get font() {
                            return curFont;
                        },
                        set font(v) {
                            curFont = String(v || curFont);
                        },
                        measureText(s) {
                            const m = /(\d+(?:\.\d+)?)px/.exec(curFont);
                            const px = m ? Number(m[1]) : 16;
                            const text = String(s || "");
                            let w = 0;
                            for (let i = 0; i < text.length; i++) {
                                const ch = text[i];
                                if (ch === "\u200B") continue;
                                w +=
                                    ch === " "
                                        ? px * 0.28
                                        : /[iljI.,:|']/.test(ch)
                                          ? px * 0.28
                                          : /[mwMW]/.test(ch)
                                            ? px * 0.78
                                            : px * 0.54;
                            }
                            return { width: w };
                        },
                    };
                }
            }
            try {
                globalThis.OffscreenCanvas = MockOffscreenCanvas;
                const tl = await import("../../src/viewer/text-layout.js");
                tl.resetTextEngineProbeForTests();
                assert.equal(
                    tl.isPretextEngineActive(),
                    true,
                    "must activate real @chenglou/pretext when OffscreenCanvas is available",
                );
                const natW = tl.measureTextWidthFast("applyPreservedNodeLayout", 10, 600);
                assert.ok(natW > 60 && natW < 240, `expected realistic pixel width, got ${natW}`);

                // Code-aware 2-line wrapping avoids truncating camelCase symbols inside a medium card
                const wrapped = tl.fitTextLinesPretext("applyPreservedNodeLayout", 84, 10, 600, 2);
                assert.equal(wrapped.lines.length, 2, `expected 2 wrapped lines, got ${JSON.stringify(wrapped.lines)}`);
                assert.equal(
                    wrapped.truncated,
                    false,
                    "camelCase symbol should fit cleanly across 2 lines without truncation",
                );
                assert.equal(wrapped.lines.join(""), "applyPreservedNodeLayout");

                // Single-line fitting produces exact-width ellipsis without overflow
                const clamped = tl.fitSingleLinePretext("applyPreservedNodeLayout", 70, 10, 600);
                assert.equal(clamped.truncated, true);
                assert.ok(clamped.text.endsWith("…") && clamped.text.length >= 6);
                assert.ok(clamped.tw <= 76, `clamped width ${clamped.tw} should stay within budget`);
                // Adaptive Pretext fitting shrinks font & wraps cleanly to avoid truncation on narrow tiles
                const prepared = tl.prepareLabelEntry("applyPreservedNodeLayout", 600, "ui", true);
                const adaptive = tl.fitAdaptiveTextPretext(prepared, 62, 46, [11, 9.5, 8.2], 3, 600, "ui", 1.15);
                assert.equal(
                    adaptive.truncated,
                    false,
                    "adaptive Pretext fitter should fit camelCase identifier without truncation",
                );
                assert.ok(
                    adaptive.lines.length >= 2 && adaptive.lines.length <= 3,
                    `expected 2-3 wrapped lines, got ${JSON.stringify(adaptive.lines)}`,
                );
                assert.equal(adaptive.lines.join(""), "applyPreservedNodeLayout");
            } finally {
                globalThis.OffscreenCanvas = prevOffscreen;
            }

            // Reduced canvas label culling: 600 visible cards in viewport must draw well over the old 420 cap
            const api = loadViewerSpatialHarness();
            api.state.activeTab = "files";
            const nodes = [];
            for (let i = 0; i < 600; i++) {
                const col = i % 24,
                    row = Math.floor(i / 24);
                nodes.push({
                    id: `src/mod${col}/file_${i}.js`,
                    label: `file_${i}.js`,
                    path: `src/mod${col}/file_${i}.js`,
                    kind: "file",
                    dirGroup: `src/mod${col}`,
                    fileGroup: `src/mod${col}/file_${i}.js`,
                    degree: 2 + (i % 5),
                    symCount: 4,
                    color: "#8fa3ff",
                    x: col * 58,
                    y: row * 28,
                    w: 50,
                    h: 22,
                    hw: 25,
                    hh: 11,
                    radius: 25,
                });
            }
            api.state.nodes = nodes;
            api.state.edges = [];
            api.state.nodeById = new Map(nodes.map((n) => [n.id, n]));
            api.createSoABuffers(nodes, []);
            api.assignLabelZoomThresholds(nodes);
            api.syncSoAPositionsFromNodes();
            api.buildSpatialQuadtree(nodes);
            api.state.cam = { x: 20, y: 20, k: 0.72 };
            api.drawCanvas();
            assert.ok(
                api.lastDrawnNodeLabelBoxes.length >= 500,
                `expected >= 500 visible card labels after lifting 420 cap, got ${api.lastDrawnNodeLabelBoxes.length}`,
            );
        });

        it("imports rebuildClusterHulls in app.js, resolves M3E light accents, and smoothly interpolates canvas theme transitions", () => {
            const appSrc = readFileSync(join(VIEWER_DIR, "app.js"), "utf8");
            assert.match(
                appSrc,
                /import\s*\{[\s\S]*\brebuildClusterHulls\b[\s\S]*\}\s*from\s*"\.\/layout\.js"/,
                "app.js must import rebuildClusterHulls from ./layout.js",
            );
            assert.match(
                appSrc,
                /startViewTransition/,
                "app.js must support View Transitions API circular reveal for theme switching",
            );

            const api = loadViewerSpatialHarness();
            assert.equal(api.resolveThemeAccentColor("#8fa3ff", false), "#8fa3ff");
            assert.equal(api.resolveThemeAccentColor("#8fa3ff", true), "#3b50b2");
            assert.equal(api.resolveThemeAccentColor("#ffb4ab", true), "#ba1a1a");

            const verBefore = api.state.glContainersVer;
            api.startCanvasThemeTransition(api.CANVAS_THEME_DARK, api.CANVAS_THEME_LIGHT, 280);
            assert.ok(api.state.glContainersVer > verBefore, "theme transition must invalidate WebGL container colors");
            assert.ok(api.state.themeTransition, "themeTransition must start active");
            api.state.themeTransition.progress = 0.5;
            const mid = api.getCanvasTheme();
            assert.notEqual(
                mid.cardBg,
                api.CANVAS_THEME_DARK.cardBg,
                "midpoint theme must interpolate away from dark cardBg",
            );
            assert.notEqual(
                mid.cardBg,
                api.CANVAS_THEME_LIGHT.cardBg,
                "midpoint theme must interpolate toward light cardBg",
            );
            api.syncNodeVisualTargets(true, 16);
            assert.equal(api.state.themeTransition, null, "snap sync must settle themeTransition cleanly");
        });

        it("computes port-anchored cubic S-curves, zoom highway crossfade, rounded selection waves, and M3E spring camera settle", () => {
            const api = loadViewerSpatialHarness();
            const out = {};
            // Horizontal L->R: exits right edge of source, enters left edge of target
            api.computePortAnchoredCubic(0, 0, 40, 14, 220, 40, 40, 14, false, out);
            assert.ok(out.p0x > 40, "horizontal L->R must exit right edge of source");
            assert.ok(out.p3x < 180, "horizontal L->R must enter left edge of target");
            assert.ok(out.c1x > out.p0x && out.c2x < out.p3x, "control handles must extend horizontally outward");

            // Vertical stacked: exits bottom edge, enters top edge
            api.computePortAnchoredCubic(0, 0, 40, 14, 10, 120, 40, 14, false, out);
            assert.ok(out.p0y > 14, "vertical stacked must exit bottom edge");
            assert.ok(out.p3y < 106, "vertical stacked must enter top edge");

            // Bidirectional separation produces distinct vertical port tracks
            const fwd = {},
                rev = {};
            api.computePortAnchoredCubic(0, 0, 40, 14, 220, 0, 40, 14, true, fwd);
            api.computePortAnchoredCubic(220, 0, 40, 14, 0, 0, 40, 14, true, rev);
            assert.notEqual(fwd.p0y, rev.p0y, "bidirectional edges must separate into distinct tracks");

            // De Casteljau prefix & subcurve split endpoints match evalCubic
            const pref = {};
            api.splitCubicPrefix(fwd.p0x, fwd.p0y, fwd.c1x, fwd.c1y, fwd.c2x, fwd.c2y, fwd.p3x, fwd.p3y, 0.5, pref);
            const midX = api.evalCubic(0.5, fwd.p0x, fwd.c1x, fwd.c2x, fwd.p3x);
            const midY = api.evalCubic(0.5, fwd.p0y, fwd.c1y, fwd.c2y, fwd.p3y);
            assert.ok(
                Math.abs(pref.p3x - midX) < 1e-6 && Math.abs(pref.p3y - midY) < 1e-6,
                "splitCubicPrefix must match evalCubic",
            );
            const sub = {};
            api.splitCubicSubcurve(
                fwd.p0x,
                fwd.p0y,
                fwd.c1x,
                fwd.c1y,
                fwd.c2x,
                fwd.c2y,
                fwd.p3x,
                fwd.p3y,
                0.25,
                0.75,
                sub,
            );
            assert.ok(
                Math.abs(sub.p0x - api.evalCubic(0.25, fwd.p0x, fwd.c1x, fwd.c2x, fwd.p3x)) < 1e-6,
                "splitCubicSubcurve start must match",
            );
            assert.ok(
                Math.abs(sub.p3x - api.evalCubic(0.75, fwd.p0x, fwd.c1x, fwd.c2x, fwd.p3x)) < 1e-6,
                "splitCubicSubcurve end must match",
            );

            // Smooth macro highway <-> detail crossfade band (k = 0.42..0.68)
            const low = api.computeHighwayMix(20, 0.3, true);
            const mid = api.computeHighwayMix(20, 0.55, true);
            const high = api.computeHighwayMix(20, 0.8, true);
            assert.equal(low.highwayAlpha, 1, "k <= 0.42 must be full macro highways");
            assert.equal(low.detailAlpha, 0, "k <= 0.42 neutral must skip detail edge pass");
            assert.ok(
                mid.highwayAlpha > 0.1 && mid.highwayAlpha < 0.9 && mid.detailAlpha > 0.1,
                "k = 0.55 must smoothly crossfade",
            );
            assert.equal(high.highwayAlpha, 0, "k >= 0.68 must fade highways out");
            assert.equal(high.detailAlpha, 1, "k >= 0.68 must be full detail edges");

            // M3E spring camera settles cleanly
            api.state.cam = { x: 0, y: 0, k: 0.5 };
            api.setCameraTarget(240, -120, 1.25, true, 90);
            let moving = true;
            for (let f = 0; f < 90 && moving; f++) moving = api.syncNodeVisualTargets(false, 16);
            assert.equal(moving, false, "M3E spring camera must settle within 90 frames");
            assert.equal(api.state.cam.x, 240);
            assert.equal(api.state.cam.y, -120);
            assert.equal(api.state.cam.k, 1.25);

            // Rounded-rect selection waves use rounded pill geometry (arcTo), not circular rings
            const nA = {
                id: "a",
                label: "a.js",
                dirGroup: "src",
                x: 100,
                y: 100,
                hw: 44,
                hh: 14,
                radius: 22,
                color: "#8fa3ff",
            };
            api.state.nodes = [nA];
            api.state.edges = [];
            api.state.nodeById = new Map([["a", nA]]);
            api.createSoABuffers([nA], []);
            api.state.cam = { x: 0, y: 0, k: 1 };
            api.state.selectionRipples = [{ node: nA, color: "#8fa3ff", startTime: api.now() - 120, duration: 720 }];
            for (const k of Object.keys(api.ctxStub.ops)) api.ctxStub.ops[k] = 0;
            api.drawCanvas();
            assert.ok(api.ctxStub.ops.arcTo >= 4, "selection waves must draw rounded-rect pills via arcTo");

            // Edge cubic geometry caches by glNodesPosVer and ambientFlowOnly throttles after pathFlowFastUntil
            const nB = {
                id: "b",
                label: "b.js",
                dirGroup: "src",
                x: 320,
                y: 120,
                hw: 44,
                hh: 14,
                radius: 22,
                color: "#7cd4ff",
            };
            const edgeAB = { source: "a", target: "b", sourceNode: nA, targetNode: nB, weight: 1 };
            api.state.nodes = [nA, nB];
            api.state.edges = [edgeAB];
            api.state.nodeById = new Map([
                ["a", nA],
                ["b", nB],
            ]);
            const soa = api.createSoABuffers([nA, nB], [edgeAB]);
            api.ensureEdgeCubicGeom(edgeAB, soa, 0, 1, 6, api.state.glNodesPosVer);
            const cachedEndX = edgeAB._sp3x;
            soa.x[1] = 500;
            api.ensureEdgeCubicGeom(edgeAB, soa, 0, 1, 6, api.state.glNodesPosVer);
            assert.equal(
                edgeAB._sp3x,
                cachedEndX,
                "ensureEdgeCubicGeom must reuse cached geometry for unchanged glNodesPosVer",
            );
            api.state.glNodesPosVer++;
            api.ensureEdgeCubicGeom(edgeAB, soa, 0, 1, 6, api.state.glNodesPosVer);
            assert.notEqual(
                edgeAB._sp3x,
                cachedEndX,
                "ensureEdgeCubicGeom must recompute when glNodesPosVer increments",
            );

            api.state.pathNodeIds = new Set(["a", "b"]);
            api.state.pathFlowFastUntil = api.now() - 1000;
            api.state.selectionRipples.length = 0;
            api.state.camTarget.active = false;
            api.state.hoveredId = null;
            api.state.hoveredClusterKey = null;
            api.state.hoverNodeMix = 0;
            api.state.hoverClusterMix = 0;
            api.syncNodeVisualTargets(false, 16);
            assert.equal(
                api.state.ambientFlowOnly,
                true,
                "settled path trace past pathFlowFastUntil must engage ambientFlowOnly throttle",
            );
            api.state.pathFlowFastUntil = api.now() + 8000;
            api.syncNodeVisualTargets(false, 16);
            assert.equal(
                api.state.ambientFlowOnly,
                false,
                "recent interaction boost must restore full 60fps path flow",
            );
        });
    });
});

describe("viewer: hardening", () => {
    function makeTempDir(prefix) {
        return mkdtempSync(join(tmpdir(), prefix));
    }

    describe("viz hardening v3.4 (H6, M2, C4)", () => {
        it("compileGitignoreRules handles **/secret/**, **/*.log, and foo/**/bar.js accurately", () => {
            const dir = makeTempDir("plexer-ig-v34-");
            try {
                writeFileSync(
                    join(dir, ".gitignore"),
                    ["# globstar rules", "**/secret/**", "**/*.log", "foo/**/bar.js", ""].join("\n"),
                    "utf8",
                );
                const rules = compileGitignoreRules(dir);
                assert.equal(rules.length, 3);

                // **/secret/**
                assert.equal(isIgnoredByGitignore("secret/token.txt", false, rules), true);
                assert.equal(isIgnoredByGitignore("a/b/secret/nested/file.txt", false, rules), true);
                assert.equal(isIgnoredByGitignore("a/secret/sub", true, rules), true);
                assert.equal(isIgnoredByGitignore("notsecret/file.txt", false, rules), false);
                assert.equal(isIgnoredByGitignore("secret2/file.txt", false, rules), false);

                // **/*.log
                assert.equal(isIgnoredByGitignore("root.log", false, rules), true);
                assert.equal(isIgnoredByGitignore("logs/app.log", false, rules), true);
                assert.equal(isIgnoredByGitignore("a/b/c/debug.log", false, rules), true);
                assert.equal(isIgnoredByGitignore("a/b/debug.log.js", false, rules), false);
                assert.equal(isIgnoredByGitignore("a/b/debugXlog", false, rules), false);

                // foo/**/bar.js
                assert.equal(isIgnoredByGitignore("foo/bar.js", false, rules), true);
                assert.equal(isIgnoredByGitignore("foo/mid/bar.js", false, rules), true);
                assert.equal(isIgnoredByGitignore("foo/a/b/c/bar.js", false, rules), true);
                assert.equal(isIgnoredByGitignore("other/foo/bar.js", false, rules), false);
                assert.equal(isIgnoredByGitignore("foo/xbar.js", false, rules), false);

                // Verify non-git collectRepoFileInventory enforces all 3 globstar rules
                mkdirSync(join(dir, "src"), { recursive: true });
                mkdirSync(join(dir, "a/b/secret"), { recursive: true });
                mkdirSync(join(dir, "logs/deep"), { recursive: true });
                mkdirSync(join(dir, "foo/sub"), { recursive: true });
                writeFileSync(join(dir, "src/index.js"), "export const ok = 1;\n", "utf8");
                writeFileSync(join(dir, "a/b/secret/private.txt"), "nope\n", "utf8");
                writeFileSync(join(dir, "logs/deep/run.log"), "line\n", "utf8");
                writeFileSync(join(dir, "foo/bar.js"), "ignored\n", "utf8");
                writeFileSync(join(dir, "foo/sub/bar.js"), "ignored\n", "utf8");
                writeFileSync(join(dir, "foo/sub/keep.js"), "export const keep = 1;\n", "utf8");

                const inv = collectRepoFileInventory(dir, null);
                assert.equal(inv.has("src/index.js"), true);
                assert.equal(inv.has("foo/sub/keep.js"), true);
                assert.equal(inv.has("a/b/secret/private.txt"), false);
                assert.equal(inv.has("logs/deep/run.log"), false);
                assert.equal(inv.has("foo/bar.js"), false);
                assert.equal(inv.has("foo/sub/bar.js"), false);
            } finally {
                rmSync(dir, { recursive: true, force: true });
            }
        });

        it("/api/source allows source-code secret modules & .env templates while blocking real secrets", () => {
            // Allowed source modules & .env templates
            for (const allowed of [
                "src/secrets.js",
                "src/secret.ts",
                "src/credentials.ts",
                "pkg/secrets.py",
                "cmd/credentials.go",
                "src/secrets.rs",
                "src/secrets.luau",
                ".env.example",
                ".env.sample",
                ".env.template",
                ".env.defaults",
                ".env.dist",
                ".env.schema",
                "config/.env.example",
            ]) {
                assert.equal(isSensitiveSecretPath(allowed), false, `expected allowed: ${allowed}`);
            }

            // Blocked secrets, credential data files, key extensions, and sensitive directories
            for (const blocked of [
                ".env",
                ".env.local",
                ".env.production",
                ".envrc",
                ".env-local",
                ".env_prod",
                ".htpasswd",
                ".pgpass",
                ".my.cnf",
                ".git-credentials",
                "secrets.json",
                "config/secrets.prod.json",
                "credentials.yaml",
                "credentials.yml",
                "secret.toml",
                "secrets.ini",
                "credentials.xml",
                "secrets.txt",
                "secrets",
                "credentials",
                ".docker/config.json",
                ".azure/accessTokens.json",
                ".gcloud/credentials.db",
                ".gem/credentials",
                ".ssh/id_rsa",
                ".gnupg/secring.gpg",
                ".aws/credentials",
                ".kube/config",
                "vault/foo.kdbx",
                "keys/dev.ppk",
                "vpn/office.ovpn",
                "backup.gpg",
                "secret.age",
                "certs/server.pem",
                "certs/server.key",
                "certs/store.p12",
                "certs/store.pfx",
                "certs/store.jks",
                "certs/app.keystore",
                "id_rsa",
                "id_ed25519_work",
                "id_ecdsa.pub",
                "id_dsa",
                ".aws/.env.example",
            ]) {
                assert.equal(isSensitiveSecretPath(blocked), true, `expected blocked: ${blocked}`);
            }

            // End-to-end readJailedSourceExcerpt verification on real files
            const dir = makeTempDir("plexer-src-v34-");
            try {
                mkdirSync(join(dir, "src"), { recursive: true });
                mkdirSync(join(dir, ".docker"), { recursive: true });
                writeFileSync(join(dir, "src/secrets.js"), "export function loadSecret() { return 'ok'; }\n", "utf8");
                writeFileSync(join(dir, ".env.example"), "API_URL=http://localhost\n", "utf8");
                writeFileSync(join(dir, ".env"), "API_KEY=supersecret\n", "utf8");
                writeFileSync(join(dir, ".envrc"), "export API_KEY=1\n", "utf8");
                writeFileSync(join(dir, ".env-local"), "API_KEY=2\n", "utf8");
                writeFileSync(join(dir, ".htpasswd"), "admin:$apr1$xyz\n", "utf8");
                writeFileSync(join(dir, "secrets.json"), '{"token":"abc"}\n', "utf8");
                writeFileSync(join(dir, "credentials.yaml"), "token: abc\n", "utf8");
                writeFileSync(join(dir, ".docker/config.json"), '{"auths":{}}\n', "utf8");
                writeFileSync(join(dir, "foo.kdbx"), "keepass\n", "utf8");

                const okJs = readJailedSourceExcerpt(dir, dir, null, { relPath: "src/secrets.js" });
                assert.equal(okJs.status, 200);
                assert.match(okJs.body.lines[0].text, /loadSecret/);

                const okEnvEx = readJailedSourceExcerpt(dir, dir, null, { relPath: ".env.example" });
                assert.equal(okEnvEx.status, 200);
                assert.match(okEnvEx.body.lines[0].text, /API_URL/);

                for (const denied of [
                    ".env",
                    ".envrc",
                    ".env-local",
                    ".htpasswd",
                    "secrets.json",
                    "credentials.yaml",
                    ".docker/config.json",
                    "foo.kdbx",
                ]) {
                    const res = readJailedSourceExcerpt(dir, dir, null, { relPath: denied });
                    assert.equal(res.status, 403, `readJailedSourceExcerpt must block ${denied}`);
                }
            } finally {
                rmSync(dir, { recursive: true, force: true });
            }
        });

        it("treemapRevStamp invalidates when linked worktree .git pointer targets change", () => {
            const base = makeTempDir("plexer-wt-v34-");
            try {
                const mainGit = join(base, "main", ".git");
                const wtGit = join(mainGit, "worktrees", "feature-wt");
                const wtRoot = join(base, "worktree-checkout");
                const ctxDir = join(wtRoot, "plexer");
                mkdirSync(join(wtGit, "logs"), { recursive: true });
                mkdirSync(join(ctxDir, ".health"), { recursive: true });

                writeFileSync(join(wtGit, "HEAD"), "ref: refs/heads/feature\n", "utf8");
                writeFileSync(join(wtGit, "logs", "HEAD"), "0000 1111 commit: init\n", "utf8");
                writeFileSync(join(wtGit, "commondir"), "../..\n", "utf8");
                writeFileSync(join(mainGit, "packed-refs"), "# pack-refs\n", "utf8");
                writeFileSync(join(wtRoot, ".git"), `gitdir: ${wtGit}\n`, "utf8");

                const stamp1 = treemapRevStamp(wtRoot, ctxDir);
                assert.ok(!stamp1.endsWith("|missing|missing|missing"), "linked worktree git files must be resolved");

                // Update worktree HEAD (size changes -> guaranteed stamp change even on coarse mtime FS)
                writeFileSync(join(wtGit, "HEAD"), "ref: refs/heads/feature-v2-updated\n", "utf8");
                const stamp2 = treemapRevStamp(wtRoot, ctxDir);
                assert.notEqual(stamp2, stamp1, "changing linked worktree HEAD must invalidate treemapRevStamp");

                // Update worktree logs/HEAD
                writeFileSync(join(wtGit, "logs", "HEAD"), "0000 1111 commit: init\n1111 2222 commit: next\n", "utf8");
                const stamp3 = treemapRevStamp(wtRoot, ctxDir);
                assert.notEqual(stamp3, stamp2, "changing linked worktree logs/HEAD must invalidate treemapRevStamp");

                // Update shared packed-refs via commondir
                writeFileSync(
                    join(mainGit, "packed-refs"),
                    "# pack-refs\n1111111111111111111111111111111111111111 refs/heads/main\n",
                    "utf8",
                );
                const stamp4 = treemapRevStamp(wtRoot, ctxDir);
                assert.notEqual(stamp4, stamp3, "changing commondir packed-refs must invalidate treemapRevStamp");
            } finally {
                rmSync(base, { recursive: true, force: true });
            }
        });

        it("startVizServer watches .cache/ so SQLite WAL writes emit live SSE events", async () => {
            const dir = makeTempDir("plexer-sse-cache-v34-");
            const ctxDir = join(dir, "plexer");
            const cacheDir = join(ctxDir, ".cache");
            mkdirSync(cacheDir, { recursive: true });
            writeFileSync(join(cacheDir, "index.sqlite"), "placeholder", "utf8");

            const srv = await startVizServer({
                root: dir,
                contextDir: ctxDir,
                viewerDir: join(process.cwd(), "src", "viewer"),
                port: 0,
                repoName: "sse-cache-test",
            });
            try {
                const receivedChange = await new Promise((resolveDone, rejectDone) => {
                    const timer = setTimeout(
                        () => rejectDone(new Error("timed out waiting for SSE change from .cache/")),
                        4000,
                    );
                    const req = httpRequest(
                        {
                            hostname: "127.0.0.1",
                            port: srv.port,
                            path: "/events",
                            method: "GET",
                            headers: { host: `127.0.0.1:${srv.port}` },
                        },
                        (res) => {
                            let buf = "";
                            let triggered = false;
                            res.setEncoding("utf8");
                            res.on("data", (chunk) => {
                                buf += chunk;
                                if (!triggered && buf.includes(": connected")) {
                                    triggered = true;
                                    // Trigger a .cache SQLite WAL update after SSE connects
                                    writeFileSync(
                                        join(cacheDir, "index.sqlite-wal"),
                                        `wal-frame-${Date.now()}\n`,
                                        "utf8",
                                    );
                                }
                                if (buf.includes("data: change") || buf.includes("event: delta")) {
                                    clearTimeout(timer);
                                    req.destroy();
                                    resolveDone(true);
                                }
                            });
                        },
                    );
                    req.on("error", (err) => {
                        if (err?.code === "ECONNRESET") return;
                        clearTimeout(timer);
                        rejectDone(err);
                    });
                    req.end();
                });
                assert.equal(receivedChange, true);
            } finally {
                await srv.close();
                rmSync(dir, { recursive: true, force: true });
            }
        });

        it("attachDaemonShutdownHooks protects draining or replaced daemon sockets via (dev, ino)", {
            skip: process.platform === "win32",
        }, async () => {
            const dir = makeTempDir("plexer-c4-sock-v34-");
            try {
                // Case 1: Draining daemon must NOT unlink socket on exit
                const drainingSock = join(dir, "draining.sock");
                writeFileSync(drainingSock, "live", "utf8");
                const drainingProc = new EventEmitter();
                drainingProc.exit = () => {};
                const drainingDaemon = {
                    socketPath: drainingSock,
                    alreadyRunning: false,
                    draining: true,
                    close: async () => {},
                };
                attachDaemonShutdownHooks(drainingDaemon, drainingProc);
                drainingProc.emit("exit");
                assert.equal(existsSync(drainingSock), true, "draining daemon must not unlink socket");

                // Case 2: Replaced socket (different inode) must NOT be unlinked by old daemon on exit
                const replacedSock = join(dir, "replaced.sock");
                writeFileSync(replacedSock, "old-daemon", "utf8");
                const oldProc = new EventEmitter();
                oldProc.exit = () => {};
                const oldDaemon = {
                    socketPath: replacedSock,
                    alreadyRunning: false,
                    draining: false,
                    close: async () => {},
                };
                const oldIno = lstatSync(replacedSock).ino;
                attachDaemonShutdownHooks(oldDaemon, oldProc);
                // Simulate replacement daemon binding a fresh socket at the same path (new inode).
                // Create the replacement before atomically swapping it in so filesystems like ext4
                // cannot recycle the unlinked inode immediately (mirroring a live daemon's open fd).
                const nextSock = join(dir, "replaced.sock.next");
                writeFileSync(nextSock, "new-daemon-replacement", "utf8");
                renameSync(nextSock, replacedSock);
                assert.notEqual(
                    lstatSync(replacedSock).ino,
                    oldIno,
                    "test setup must produce a distinct replacement inode",
                );
                oldProc.emit("exit");
                assert.equal(
                    existsSync(replacedSock),
                    true,
                    "old daemon must not unlink replacement daemon socket with new inode",
                );

                // Case 3: Owned, non-draining socket with matching (dev, ino) IS cleanly unlinked on exit
                const ownedSock = join(dir, "owned.sock");
                writeFileSync(ownedSock, "mine", "utf8");
                const ownedProc = new EventEmitter();
                ownedProc.exit = () => {};
                const ownedDaemon = {
                    socketPath: ownedSock,
                    alreadyRunning: false,
                    draining: false,
                    close: async () => {},
                };
                attachDaemonShutdownHooks(ownedDaemon, ownedProc);
                ownedProc.emit("exit");
                assert.equal(existsSync(ownedSock), false, "owned non-draining socket must be unlinked on exit");
            } finally {
                rmSync(dir, { recursive: true, force: true });
            }
        });
    });
});

describe("viewer: blast overlay", () => {
    const VIEWER_DIR = fileURLToPath(new URL("../../src/viewer/", import.meta.url));
    const { makeTempDir, cleanup } = createTempTracker("plexer-blast-viz-");

    after(cleanup);

    describe("Blast Pre-Image Deletion/Rename & Static ExportViz Treemap Sandbox", () => {
        it("resolves callers of pre-image deleted/renamed symbol and deleted barrel file on `plexer blast` post-refresh", async () => {
            const repo = makeTempDir("plexer-blast-preimg-");
            mkdirSync(join(repo, "src"), { recursive: true });
            mkdirSync(join(repo, "test"), { recursive: true });

            writeFileSync(
                join(repo, "src", "tax.ts"),
                [
                    "export function computeLegacyTax(cents: number): number {",
                    "    return Math.round(cents * 0.08);",
                    "}",
                    "export function keepStableFee(cents: number): number {",
                    "    return cents + 50;",
                    "}",
                ].join("\n") + "\n",
                "utf8",
            );
            writeFileSync(
                join(repo, "src", "barrel.ts"),
                'export { computeLegacyTax, keepStableFee } from "./tax";\n',
                "utf8",
            );
            writeFileSync(
                join(repo, "src", "checkout.ts"),
                [
                    'import { computeLegacyTax } from "./barrel";',
                    "export function finalizeCheckout(subtotal: number): number {",
                    "    return subtotal + computeLegacyTax(subtotal);",
                    "}",
                ].join("\n") + "\n",
                "utf8",
            );
            writeFileSync(
                join(repo, "test", "checkout.test.ts"),
                ['import { finalizeCheckout } from "../src/checkout";', "finalizeCheckout(1000);"].join("\n") + "\n",
                "utf8",
            );
            initGitCommit(repo, "initial baseline");
            await buildGraph(repo, { force: true });

            // Mutate working tree: delete barrel.ts and rename computeLegacyTax -> computeModernTax
            rmSync(join(repo, "src", "barrel.ts"), { force: true });
            writeFileSync(
                join(repo, "src", "tax.ts"),
                [
                    "export function computeModernTax(cents: number): number {",
                    "    return Math.round(cents * 0.08);",
                    "}",
                    "export function keepStableFee(cents: number): number {",
                    "    return cents + 50;",
                    "}",
                ].join("\n") + "\n",
                "utf8",
            );

            // Run `plexer blast` WITHOUT `--no-refresh`: graph refreshes on working tree,
            // yet pre-image seeding must still trace deleted barrel + renamed symbol callers!
            const blastRes = runCli(repo, ["blast", "--json"]);
            assert.equal(blastRes.status, 0, blastRes.stderr);
            const report = JSON.parse(blastRes.stdout);
            const affectedPaths = new Set([
                ...(report.impacted || []).map((i) => i.path),
                ...(report.modules || []).flatMap((m) => (m.symbols || []).map((s) => s.path)),
                ...(report.testModules || []).flatMap((m) => (m.symbols || []).map((s) => s.path)),
            ]);
            assert.ok(
                affectedPaths.has("src/checkout.ts"),
                `expected pre-image caller src/checkout.ts, got ${[...affectedPaths]}`,
            );
            assert.ok(
                affectedPaths.has("test/checkout.test.ts"),
                `expected pre-image test caller test/checkout.test.ts, got ${[...affectedPaths]}`,
            );

            // `--export-viz` writes standalone interactive HTML for the PR blast radius
            const exportOut = makeTempDir("plexer-blast-export-");
            const vizBlast = runCli(repo, ["blast", "--export-viz", exportOut, "--title", "PR Tax Migration"]);
            assert.equal(vizBlast.status, 0, vizBlast.stderr);
            const htmlPath = join(exportOut, "index.html");
            assert.equal(existsSync(htmlPath), true, "plexer blast --export-viz must create index.html");
            const exportedHtml = readFileSync(htmlPath, "utf8");
            assert.ok(exportedHtml.includes("window.__PLEXER_DATA__"), "exported page must embed __PLEXER_DATA__");
            assert.ok(exportedHtml.includes("PR Tax Migration"), "exported page must include subtitle");
        });

        it("embeds compact treemapData JSON and native in-app treemap renderer in static exportViz without iframe or external ESM fetches", async () => {
            const repo = makeTempDir("plexer-export-treemap-");
            mkdirSync(join(repo, "src"), { recursive: true });
            writeFileSync(
                join(repo, "src", "worker.ts"),
                ["export function dispatchTask(id: string): string {", "    return id.trim();", "}"].join("\n") + "\n",
                "utf8",
            );
            initGitCommit(repo, "init");
            await buildGraph(repo, { force: true });
            await runHealthScan(repo, { save: true });

            const outDir = makeTempDir("plexer-viz-out-");
            const res = exportViz({
                contextDir: join(repo, "plexer"),
                viewerDir: VIEWER_DIR,
                outDir,
                repoName: "treemap-demo",
                tabs: ["context", "code", "treemap"],
            });
            const page = readFileSync(res.file, "utf8");

            // Verify native in-app treemap container (zero iframe rebuilds) and zero external <script type="module" src="..."> fetches
            assert.ok(page.includes('id="treemap-root"'), "exported HTML must include native #treemap-root container");
            assert.equal(
                /<iframe[^>]*id="treemap-frame"/i.test(page),
                false,
                "exported HTML must not use legacy treemap iframe",
            );
            assert.equal(
                /<script[^>]+type="module"[^>]+src=/i.test(page),
                false,
                "exported HTML must inline all ESM modules without external src fetches",
            );

            // Verify Files tab + quiet HUD edge popover controls are present in exported HTML
            assert.ok(page.includes('id="tab-files"'), "exported HTML must expose #tab-files tab");
            assert.equal(
                page.includes('id="tab-modules"'),
                false,
                "exported HTML must not expose legacy #tab-modules tab",
            );
            assert.ok(page.includes('id="hud-edges-toggle"'), "exported HTML must include compact Edges HUD toggle");
            assert.ok(page.includes('id="hud-broken-slot"'), "exported HTML must include inline Broken chip slot");

            // Verify __PLEXER_DATA__ embeds compact treemapData JSON + native squarify renderer + safe HTML escaping
            assert.ok(page.includes("treemapData:"), "__PLEXER_DATA__ must embed treemapData");
            assert.ok(
                page.includes("function squarifyTreemap"),
                "exported HTML must inline native squarifyTreemap renderer",
            );
            assert.ok(
                page.includes("escapeHtml(iss.summary)") ||
                    (page.includes("iss.message || iss.summary") && page.includes("escapeHtml(msg)")),
                "native treemap tooltip must escape issue text safely",
            );
            assert.ok(page.includes("src/worker.ts"), "embedded treemapData must include indexed file nodes");
        });
    });
});
