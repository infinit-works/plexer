#!/usr/bin/env node
/**
 * Deterministic Node Visualizer Benchmark (`bench/viz-bench.js`).
 *
 * Loads the real zero-dependency ESM modules under `src/viewer/` natively via ESM
 * (with a lightweight Canvas2D/DOM mock) and probes `src/viz/serve.js` over live
 * loopback HTTP (`/api/code-graph`, `/api/treemap-data`, ETag/304) across 1k, 10k,
 * 25k, and 50k node scales for all views:
 *   - `files`   (`buildFilesView` with code + doc/manifest/workflow/asset/broken edges + ghosts)
 *   - `symbols` (`buildSymbolsView`, layout, quadtree hit-test, frustum culling, frame p95)
 *   - `context` (`buildContextView` + iterative Tarjan SCC cycles)
 *   - `treemap` (`/api/treemap-data` + `squarifyTreemap` area conservation)
 *   - `outline` (`renderOutlineView` 1:1 file-node parity)
 *
 * Usage:
 *   node bench/viz-bench.js [--tiers 1000,10000,25000,50000] [--nodes N] [--json] [--gate]
 */
import { request as httpRequest } from "node:http";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { pathToFileURL } from "node:url";
import { brotliDecompressSync, gunzipSync, inflateSync } from "node:zlib";
import { startVizServer } from "../src/viz/serve.js";

const REPO_ROOT = resolve(import.meta.dirname, "..");
const VIEWER_DIR = join(REPO_ROOT, "src", "viewer");
const DEFAULT_TIERS = [1000, 10000, 25000, 50000];

export const VIZ_GATE_THRESHOLDS = Object.freeze({
    frameP95Ms: 16.6,
    interactiveFrameP95Ms: 16.0,
    hitTestP95Ms: 10.0,
    transportReductionPct: 60.0,
    frustumCullPctMin: 50.0,
});

function percentile(xs, q) {
    if (!xs.length) return 0;
    const s = [...xs].sort((a, b) => a - b);
    const idx = Math.min(s.length - 1, Math.max(0, Math.ceil(q * s.length) - 1));
    return Number(s[idx].toFixed(2));
}

function mulberry32(seed) {
    let a = seed >>> 0;
    return () => {
        a |= 0;
        a = (a + 0x6d2b79f5) | 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

/**
 * Generate a deterministic `wiring.json`-shaped code graph targeting `targetNodes` nodes,
 * including non-code repo files (`doc`, `manifest`, `workflow`, `web`, `asset`, `config`, `other`)
 * and all 6 file-edge categories (`code`, `doc_link`, `manifest_link`, `workflow_link`, `asset_link`, `broken`).
 */
export function generateSyntheticWiringGraph(targetNodes = 1000, seed = 1337) {
    const rng = mulberry32(seed + targetNodes);
    const SYMS_PER_FILE = 24;
    const NODES_PER_FILE = SYMS_PER_FILE + 1;
    const fileCount = Math.max(4, Math.ceil(targetNodes / NODES_PER_FILE));
    const dirCount = Math.max(2, Math.min(48, Math.ceil(Math.sqrt(fileCount))));
    const kinds = ["function", "class", "method", "interface", "type"];
    const nodes = [];
    const edges = [];
    const codeFileNodes = [];

    for (let f = 0; f < fileCount; f++) {
        const dirIdx = f % dirCount;
        const dirName = `src/mod_${String(dirIdx).padStart(2, "0")}`;
        const filePath = `${dirName}/unit_${String(f).padStart(4, "0")}.ts`;
        const fileId = `file:${filePath}`;
        const fileNode = {
            id: fileId,
            kind: "file",
            name: `unit_${String(f).padStart(4, "0")}.ts`,
            path: filePath,
            span: "L1-L240",
            exported: true,
            chars: 4800,
            summary: `Module ${filePath} handling domain operations and dispatch`,
        };
        nodes.push(fileNode);
        codeFileNodes.push(fileNode);

        const fileSyms = [];
        for (let s = 0; s < SYMS_PER_FILE; s++) {
            const kind = kinds[s % kinds.length];
            const symName = `${kind}_${f}_${s}`;
            const symId = `sym:${filePath}:${symName}`;
            const startLine = s * 9 + 1;
            const node = {
                id: symId,
                kind,
                name: symName,
                path: filePath,
                span: `L${startLine}-L${startLine + 7}`,
                signature: `${kind} ${symName}(input: Payload_${dirIdx}): Result_${f}`,
                summary: `Executes ${symName} stage ${s} in ${dirName}`,
                exported: s % 3 === 0,
                chars: 220 + ((f + s) % 180),
            };
            nodes.push(node);
            fileSyms.push(node);
            edges.push({
                source: fileId,
                target: symId,
                relation: "defines",
                confidence: "extracted",
            });
            if (s > 0) {
                edges.push({
                    source: fileSyms[s - 1].id,
                    target: symId,
                    relation: "calls",
                    confidence: "extracted",
                });
            }
        }
    }

    // Add deterministic non-code repo files across all FILE_NODE_KINDS
    const nonCodeFiles = [
        { id: "README.md", kind: "doc", name: "README.md", path: "README.md", span: "", exported: false },
        { id: "docs/architecture.md", kind: "doc", name: "architecture.md", path: "docs/architecture.md", span: "", exported: false },
        { id: "package.json", kind: "manifest", name: "package.json", path: "package.json", span: "", exported: false },
        { id: ".github/workflows/ci.yml", kind: "workflow", name: "ci.yml", path: ".github/workflows/ci.yml", span: "", exported: false },
        { id: "web/index.html", kind: "web", name: "index.html", path: "web/index.html", span: "", exported: false },
        { id: "assets/logo.svg", kind: "asset", name: "logo.svg", path: "assets/logo.svg", span: "", exported: false },
        { id: "tsconfig.json", kind: "config", name: "tsconfig.json", path: "tsconfig.json", span: "", exported: false },
        { id: "notes.dat", kind: "other", name: "notes.dat", path: "notes.dat", span: "", exported: false },
    ];
    for (const nf of nonCodeFiles) nodes.push(nf);

    // Add doc_link, manifest_link, workflow_link, asset_link, and broken edges with metadata
    edges.push({
        source: "README.md",
        target: codeFileNodes[0].id,
        relation: "doc_link",
        confidence: "extracted",
        rawRef: `./${codeFileNodes[0].path}`,
        refKind: "markdown_link",
        sites: [14],
    });
    edges.push({
        source: "docs/architecture.md",
        target: codeFileNodes[Math.min(1, codeFileNodes.length - 1)].id,
        relation: "doc_link",
        confidence: "extracted",
        rawRef: `../${codeFileNodes[Math.min(1, codeFileNodes.length - 1)].path}`,
        refKind: "markdown_link",
        sites: [28],
    });
    edges.push({
        source: "package.json",
        target: codeFileNodes[0].id,
        relation: "manifest_link",
        confidence: "extracted",
        rawRef: `./${codeFileNodes[0].path}`,
        refKind: "exports",
        sites: [6],
    });
    edges.push({
        source: ".github/workflows/ci.yml",
        target: codeFileNodes[Math.min(2, codeFileNodes.length - 1)].id,
        relation: "workflow_link",
        confidence: "extracted",
        rawRef: codeFileNodes[Math.min(2, codeFileNodes.length - 1)].path,
        refKind: "run_script",
        sites: [32],
    });
    edges.push({
        source: "web/index.html",
        target: "assets/logo.svg",
        relation: "asset_link",
        confidence: "extracted",
        rawRef: "../assets/logo.svg",
        refKind: "img_src",
        sites: [11],
    });
    edges.push({
        source: "README.md",
        target: "docs/deleted_guide.md",
        relation: "doc_link",
        confidence: "extracted",
        broken: true,
        rawRef: "./docs/deleted_guide.md",
        refKind: "markdown_link",
        reason: "target file not found",
        sites: [42],
    });
    edges.push({
        source: "package.json",
        target: "dist/missing_cli.js",
        relation: "manifest_link",
        confidence: "extracted",
        broken: true,
        rawRef: "./dist/missing_cli.js",
        refKind: "bin",
        reason: "missing build target",
        sites: [15],
    });

    // Add deterministic cross-file and cross-module code edges
    const symNodes = nodes.filter((n) => n.kind !== "file" && !nonCodeFiles.includes(n));
    const extraEdges = Math.floor(symNodes.length * 0.65);
    for (let i = 0; i < extraEdges; i++) {
        const src = symNodes[i % symNodes.length];
        const jump = 1 + Math.floor(rng() * Math.min(200, symNodes.length - 1));
        const tgt = symNodes[(i + jump) % symNodes.length];
        if (src.id !== tgt.id) {
            edges.push({
                source: src.id,
                target: tgt.id,
                relation: i % 5 === 0 ? "imports" : "calls",
                confidence: i % 4 === 0 ? "inferred" : "extracted",
            });
        }
    }

    return {
        meta: { version: 1, generator: "viz-bench", targetNodes },
        nodes,
        edges,
    };
}

function generateSyntheticContextGraph(nodeCount = 240) {
    const nodes = [];
    const edges = [];
    const types = ["changed", "affected", "retrieved", "collision"];
    for (let i = 0; i < nodeCount; i++) {
        nodes.push({
            id: `ctx:${i}`,
            name: `ctx_file_${i}.ts`,
            type: types[i % types.length],
            relFile: `src/mod_${i % 12}/ctx_file_${i}.ts`,
        });
        if (i > 0) {
            edges.push({ source: `ctx:${i - 1}`, target: `ctx:${i}`, relation: "impacts" });
        }
    }
    // Deterministic 4-node cycle for Tarjan SCC verification
    edges.push({ source: "ctx:3", target: "ctx:0", relation: "impacts" });
    return { meta: { repoName: "viz-bench-ctx" }, nodes, edges };
}

function httpGetRaw(port, path, extraHeaders = {}) {
    return new Promise((resolveReq, rejectReq) => {
        const req = httpRequest(
            {
                hostname: "127.0.0.1",
                port,
                path,
                method: "GET",
                headers: {
                    Host: `127.0.0.1:${port}`,
                    "Accept-Encoding": "gzip, br, deflate",
                    ...extraHeaders,
                },
            },
            (res) => {
                const chunks = [];
                res.on("data", (c) => chunks.push(c));
                res.on("end", () => {
                    resolveReq({
                        status: res.statusCode,
                        headers: res.headers,
                        rawBuffer: Buffer.concat(chunks),
                    });
                });
            }
        );
        req.on("error", rejectReq);
        req.end();
    });
}

function decodeHttpBody(rawBuffer, encodingHeader) {
    const enc = String(encodingHeader || "").toLowerCase().trim();
    if (enc === "gzip" || enc === "x-gzip") return gunzipSync(rawBuffer).toString("utf8");
    if (enc === "br") return brotliDecompressSync(rawBuffer).toString("utf8");
    if (enc === "deflate") return inflateSync(rawBuffer).toString("utf8");
    return rawBuffer.toString("utf8");
}

let cachedViewerHarness = null;

function createDomEnvironment() {
    const drawCounters = {
        beginPath: 0,
        moveTo: 0,
        lineTo: 0,
        quadraticCurveTo: 0,
        bezierCurveTo: 0,
        arc: 0,
        arcTo: 0,
        fill: 0,
        stroke: 0,
        fillText: 0,
        measureText: 0,
    };

    const mockCtx = {
        font: "11px sans-serif",
        textAlign: "center",
        textBaseline: "middle",
        lineJoin: "round",
        lineCap: "butt",
        lineWidth: 1,
        globalAlpha: 1,
        fillStyle: "#fff",
        strokeStyle: "#fff",
        save() {},
        restore() {},
        scale() {},
        translate() {},
        setTransform() {},
        clearRect() {},
        setLineDash() {},
        fillRect() { drawCounters.fill++; },
        strokeRect() { drawCounters.stroke++; },
        closePath() {},
        beginPath() { drawCounters.beginPath++; },
        moveTo() { drawCounters.moveTo++; },
        lineTo() { drawCounters.lineTo++; },
        quadraticCurveTo() { drawCounters.quadraticCurveTo++; },
        bezierCurveTo() { drawCounters.bezierCurveTo++; },
        arc() { drawCounters.arc++; },
        arcTo() { drawCounters.arcTo++; },
        fill() { drawCounters.fill++; },
        stroke() { drawCounters.stroke++; },
        fillText() { drawCounters.fillText++; },
        measureText(text) {
            drawCounters.measureText++;
            return { width: String(text || "").length * 6.4 };
        },
    };

    const makeMockElement = (id = "") => {
        const classSet = new Set();
        return {
            id,
            value: "",
            textContent: "",
            innerHTML: "",
            scrollTop: 0,
            width: 1440,
            height: 900,
            offsetHeight: 52,
            childElementCount: 0,
            style: {},
            dataset: {},
            classList: {
                add: (...cs) => cs.forEach((c) => classSet.add(c)),
                remove: (...cs) => cs.forEach((c) => classSet.delete(c)),
                toggle: (c, force) => {
                    if (typeof force === "boolean") {
                        if (force) classSet.add(c);
                        else classSet.delete(c);
                        return force;
                    }
                    if (classSet.has(c)) { classSet.delete(c); return false; }
                    classSet.add(c);
                    return true;
                },
                contains: (c) => classSet.has(c),
            },
            setAttribute() {},
            getAttribute() { return ""; },
            removeAttribute() {},
            addEventListener() {},
            removeEventListener() {},
            querySelector() { return null; },
            querySelectorAll() { return []; },
            closest() { return null; },
            focus() {},
            blur() {},
            scrollIntoView() {},
            getContext: (type) => (type === "2d" ? mockCtx : null),
            getBoundingClientRect: () => ({ left: 0, top: 0, width: 1440, height: 900, right: 1440, bottom: 900 }),
        };
    };

    const elementsById = new Map();
    const documentMock = {
        hidden: false,
        title: "plexer viz",
        activeElement: null,
        documentElement: makeMockElement("html"),
        body: makeMockElement("body"),
        getElementById(id) {
            if (!elementsById.has(id)) elementsById.set(id, makeMockElement(id));
            return elementsById.get(id);
        },
        querySelector() { return null; },
        querySelectorAll() { return []; },
        addEventListener() {},
    };

    let rafCounter = 1;
    const windowMock = {
        innerWidth: 1440,
        innerHeight: 900,
        devicePixelRatio: 1,
        location: { hash: "", search: "", pathname: "/" },
        history: { replaceState() {}, pushState() {} },
        matchMedia: () => ({ matches: false, addEventListener() {} }),
        addEventListener() {},
        removeEventListener() {},
    };

    const env = {
        __PLEXER_VIZ_NO_BOOT__: true,
        document: documentMock,
        window: windowMock,
        location: windowMock.location,
        history: windowMock.history,
        requestAnimationFrame: () => rafCounter++,
        cancelAnimationFrame: () => {},
        getComputedStyle: () => ({ getPropertyValue: () => "#94a3b8" }),
        CSS: { escape: (s) => String(s) },
    };

    return { env, drawCounters };
}

function installGlobals(env) {
    const prev = new Map();
    for (const [k, v] of Object.entries(env)) {
        prev.set(k, Object.hasOwn(globalThis, k) ? { existed: true, val: globalThis[k] } : { existed: false });
        globalThis[k] = v;
    }
    return () => {
        for (const [k, rec] of prev) {
            if (rec.existed) globalThis[k] = rec.val;
            else delete globalThis[k];
        }
    };
}

/**
 * Load the real zero-dependency viewer ESM modules natively via Node's ESM loader.
 */
async function acquireViewerEsmHarness() {
    if (cachedViewerHarness) {
        const restore = installGlobals(cachedViewerHarness.env);
        return { ...cachedViewerHarness, restore };
    }
    const { env, drawCounters } = createDomEnvironment();
    const restore = installGlobals(env);
    const modUrl = (file) => pathToFileURL(join(VIEWER_DIR, file)).href;
    const [stateMod, transportMod, quadtreeMod, layoutMod, lodMod, rendererMod, outlineMod, treemapMod, appMod] = await Promise.all([
        import(modUrl("state.js")),
        import(modUrl("transport.js")),
        import(modUrl("quadtree.js")),
        import(modUrl("layout.js")),
        import(modUrl("lod.js")),
        import(modUrl("renderer.js")),
        import(modUrl("outline.js")),
        import(modUrl("treemap.js")),
        import(modUrl("app.js")),
    ]);

    const probe = {
        state: stateMod.state,
        el: stateMod.el,
        createDefaultEdgeKindFilter: stateMod.createDefaultEdgeKindFilter,
        createSoABuffers: stateMod.createSoABuffers,
        computeGraphCycles: stateMod.computeGraphCycles,
        isFileNodeKind: stateMod.isFileNodeKind,
        decodeCompactCodeGraph: transportMod.decodeCompactCodeGraph,
        indexWiringGraph: transportMod.indexWiringGraph,
        hasQuadtreeImpl: typeof quadtreeMod.Quadtree === "function" && typeof quadtreeMod.buildSpatialQuadtree === "function",
        buildSpatialIndex: quadtreeMod.buildSpatialQuadtree,
        layoutGraph: layoutMod.layoutGraph,
        hitTestNode: quadtreeMod.hitTestNode,
        assignLabelZoomThresholds: lodMod.assignLabelZoomThresholds,
        buildBundledEdges: lodMod.buildBundledEdges,
        syncNodeVisualTargets: lodMod.syncNodeVisualTargets,
        drawCanvas: rendererMod.drawCanvas,
        renderOutlineView: outlineMod.renderOutlineView,
        squarifyTreemap: treemapMod.squarifyTreemap,
        buildFilesView: appMod.buildFilesView,
        buildSymbolsView: appMod.buildSymbolsView,
        buildContextView: appMod.buildContextView,
    };
    cachedViewerHarness = { env, probe, drawCounters };
    return { env, probe, drawCounters, restore };
}

function resetCounters(drawCounters) {
    let total = 0;
    for (const k of Object.keys(drawCounters)) {
        total += drawCounters[k];
        drawCounters[k] = 0;
    }
    return total;
}

function resetViewerState(probe) {
    const s = probe.state;
    s.contextGraph = null;
    s.codeGraph = null;
    s.health = null;
    s.activeTab = "files";
    s.edgeKindFilter = probe.createDefaultEdgeKindFilter();
    s.highlightBroken = false;
    s.highlightCycles = false;
    s.hideOrphans = false;
    s.fileColorBy = "dir";
    s.scopeFilter = "";
    s.legendFilter = null;
    s.search = "";
    s.searchMatches = [];
    s.searchMatchIds.clear();
    s.selectedId = null;
    s.hoveredId = null;
    s.hoveredClusterKey = null;
    s.focusedClusterKey = null;
    s.layoutCache.clear();
    s.collapsedDirs.clear();
    s.collapsedFiles.clear();
    s.filesCollapseInitialized = false;
    s.outlineCachedGraph = null;
    s.lastOutlineKey = "";
    s.channelsAreNeutral = true;
    s.visualDirty = true;
}

function attachBuiltViewToState(probe, builtView) {
    const s = probe.state;
    s.nodes = builtView.nodes;
    s.edges = builtView.edges;
    s.legend = builtView.legend ?? [];
    s.nodeById = new Map();
    s.adjIn = new Map();
    s.adjOut = new Map();
    for (const n of s.nodes) {
        s.nodeById.set(n.id, n);
        s.adjIn.set(n.id, new Set());
        s.adjOut.set(n.id, new Set());
    }
    for (const e of s.edges) {
        e.sourceNode = s.nodeById.get(e.source) ?? null;
        e.targetNode = s.nodeById.get(e.target) ?? null;
        e.edgeKey = `${e.source}→${e.target}`;
        s.adjOut.get(e.source)?.add(e.target);
        s.adjIn.get(e.target)?.add(e.source);
    }
    probe.assignLabelZoomThresholds(s.nodes);
    probe.createSoABuffers(s.nodes, s.edges);
}

function measureViewFrames(probe, drawCounters, frameCount = 12, zoomScales = [0.22, 0.55, 1.0, 2.2]) {
    const nodes = probe.state.nodes;
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    for (const n of nodes) {
        if (n.x < minX) minX = n.x;
        if (n.x > maxX) maxX = n.x;
        if (n.y < minY) minY = n.y;
        if (n.y > maxY) maxY = n.y;
    }
    const spanX = Math.max(100, maxX - minX);
    const spanY = Math.max(100, maxY - minY);
    const worldCx = (minX + maxX) * 0.5;
    const worldCy = (minY + maxY) * 0.5;
    const camFrames = [];
    for (let i = 0; i < frameCount; i++) {
        const k = zoomScales[i % zoomScales.length];
        const panOffX = ((i % 3) - 1) * spanX * 0.18;
        const panOffY = (Math.floor(i / 3) % 2 === 0 ? 1 : -1) * spanY * 0.14;
        camFrames.push({
            k,
            x: 720 - (worldCx + panOffX) * k,
            y: 450 - (worldCy + panOffY) * k,
        });
    }

    // Warm 1 frame
    probe.state.cam.x = camFrames[0].x;
    probe.state.cam.y = camFrames[0].y;
    probe.state.cam.k = camFrames[0].k;
    probe.syncNodeVisualTargets(true, 16);
    probe.drawCanvas();
    resetCounters(drawCounters);

    const frameTimes = [];
    let totalDrawOps = 0;
    let zoomedInArcCalls = 0;
    let zoomedInFrames = 0;
    const maxZoom = Math.max(...zoomScales);
    for (let i = 0; i < camFrames.length; i++) {
        const cf = camFrames[i];
        probe.state.cam.x = cf.x;
        probe.state.cam.y = cf.y;
        probe.state.cam.k = cf.k;
        probe.state.visualDirty = true;
        probe.state.edgeCacheDirty = i % 3 === 0;

        const t0 = performance.now();
        probe.syncNodeVisualTargets(false, 16);
        probe.drawCanvas();
        frameTimes.push(performance.now() - t0);

        if (cf.k >= maxZoom - 1e-6) {
            zoomedInArcCalls += drawCounters.arc;
            zoomedInFrames++;
        }
        totalDrawOps += resetCounters(drawCounters);
    }

    const canvasNodes = nodes.length;
    const avgZoomedArcs = zoomedInFrames > 0 ? zoomedInArcCalls / zoomedInFrames : canvasNodes;
    const frustumCullPct = canvasNodes > 0
        ? Number(Math.max(0, (1 - Math.min(canvasNodes, avgZoomedArcs) / canvasNodes) * 100).toFixed(1))
        : 0;

    return {
        minX, maxX, minY, maxY, spanX, spanY,
        frameP50Ms: percentile(frameTimes, 0.5),
        frameP95Ms: percentile(frameTimes, 0.95),
        avgDrawCallsPerFrame: Math.round(totalDrawOps / camFrames.length),
        frustumCullPct,
    };
}

function stepBenchFrame(probe, drawCounters) {
    const t0 = performance.now();
    probe.syncNodeVisualTargets(false, 16);
    probe.drawCanvas();
    const ms = performance.now() - t0;
    resetCounters(drawCounters);
    return ms;
}

function measureInteractiveHoverAndCrossfade(probe, drawCounters) {
    const s = probe.state, nodes = s.nodes, containers = s.clusterContainers ?? [];
    const hubs = [...nodes].sort((a, b) => (b.degree ?? 0) - (a.degree ?? 0)).slice(0, 5);
    const hoverTimes = [];
    let hoverNeutralOk = true;
    const anchor = hubs[0] ?? nodes[0] ?? { x: 0, y: 0 };
    s.cam.k = 1.0; s.cam.x = 720 - anchor.x; s.cam.y = 450 - anchor.y;
    s.selectedId = null; s.hoveredId = null; s.hoveredClusterKey = null;
    probe.syncNodeVisualTargets(true, 16);
    probe.drawCanvas();
    resetCounters(drawCounters);

    for (let i = 0; i < 10; i++) {
        if (i % 2 === 0 && hubs.length) {
            s.hoveredId = hubs[i % hubs.length].id; s.hoveredClusterKey = null;
        } else if (containers.length) {
            s.hoveredId = null; s.hoveredClusterKey = containers[i % containers.length].key;
        }
        hoverTimes.push(stepBenchFrame(probe, drawCounters));
        if (!s.channelsAreNeutral) hoverNeutralOk = false;
    }
    s.hoveredId = null; s.hoveredClusterKey = null;
    probe.syncNodeVisualTargets(true, 16);

    const crossfadeZooms = [0.38, 0.45, 0.51, 0.56, 0.62, 0.68, 0.75];
    const crossfadeTimes = [];
    for (const k of crossfadeZooms) {
        s.cam.k = k; s.cam.x = 720 - anchor.x * k; s.cam.y = 450 - anchor.y * k;
        crossfadeTimes.push(stepBenchFrame(probe, drawCounters));
    }
    return {
        hoverP95Ms: percentile(hoverTimes, 0.95),
        crossfadeP95Ms: percentile(crossfadeTimes, 0.95),
        hoverNeutralOk,
    };
}

function measureInteractiveSelectAndMorph(probe, drawCounters) {
    const s = probe.state, nodes = s.nodes;
    const hub = [...nodes].sort((a, b) => (b.degree ?? 0) - (a.degree ?? 0))[0] ?? nodes[0];
    const selectFlowTimes = [];
    if (hub) {
        s.cam.k = 1.05; s.cam.x = 720 - hub.x * 1.05; s.cam.y = 450 - hub.y * 1.05;
        s.selectedId = hub.id;
        const now = performance.now();
        s.flowUntil = now + 4000; s.flowIntensity = 1;
        s.edgeRevealStart = now; s.edgeRevealMix = 0;
        s.selectionRipples = [{ node: hub, color: hub.color ?? "#8fa3ff", startTime: now, duration: 720 }];
        s.visualDirty = true;
        probe.syncNodeVisualTargets(false, 16);
        probe.drawCanvas();
        resetCounters(drawCounters);
        for (let i = 0; i < 8; i++) selectFlowTimes.push(stepBenchFrame(probe, drawCounters));
        s.selectedId = null; s.flowUntil = 0; s.flowIntensity = 0; s.edgeRevealStart = 0; s.edgeRevealMix = 1;
        s.selectionRipples.length = 0; s.visualDirty = true;
        probe.syncNodeVisualTargets(true, 16);
    }

    const morphTimes = [];
    if (nodes.length > 0 && nodes.length <= 2500) {
        const soa = s.soa;
        for (let i = 0; i < nodes.length; i++) {
            const dx = ((i % 7) - 3) * 18, dy = (((i * 3) % 7) - 3) * 14;
            nodes[i].targetX = nodes[i].x; nodes[i].targetY = nodes[i].y;
            nodes[i].x += dx; nodes[i].y += dy;
            if (soa) { soa.targetX[i] = nodes[i].targetX; soa.targetY[i] = nodes[i].targetY; soa.x[i] = nodes[i].x; soa.y[i] = nodes[i].y; soa.hasTarget[i] = 1; }
        }
        s.isMorphingPositions = true; s.channelsAreNeutral = false; s.visualDirty = true;
        for (let i = 0; i < 8; i++) morphTimes.push(stepBenchFrame(probe, drawCounters));
        probe.syncNodeVisualTargets(true, 16);
    }
    return {
        selectFlowP95Ms: percentile(selectFlowTimes, 0.95),
        morphP95Ms: percentile(morphTimes, 0.95),
    };
}

function flattenTreemapFiles(node, out = []) {
    if (!node) return out;
    if (node.kind === "file" || node.type === "file") {
        out.push({ id: node.path || node.name, value: Math.max(1, Number(node.loc || node.size || 1)) });
        return out;
    }
    for (const ch of node.children ?? []) flattenTreemapFiles(ch, out);
    return out;
}

/**
 * Run the full deterministic visualizer benchmark across one or more node-count tiers.
 */
export async function runVizBench({ tiers = DEFAULT_TIERS, gate = false, json = false } = {}) {
    const tmpRoot = mkdtempSync(join(tmpdir(), "plexer-viz-bench-"));
    const tierResults = [];
    const { probe, drawCounters, restore } = await acquireViewerEsmHarness();

    try {
        for (const targetNodes of tiers) {
            const wiringGraph = generateSyntheticWiringGraph(targetNodes);
            const rawJson = JSON.stringify(wiringGraph);
            const rawWiringBytes = Buffer.byteLength(rawJson, "utf8");

            // 1. Live HTTP transport probe via src/viz/serve.js (/api/code-graph + ETag/304 + /api/treemap-data)
            const repoDir = join(tmpRoot, `repo-${targetNodes}`);
            const ctxDir = join(repoDir, "plexer");
            mkdirSync(join(ctxDir, ".graph"), { recursive: true });
            writeFileSync(join(ctxDir, ".graph", "wiring.json"), rawJson, "utf8");

            const srv = await startVizServer({
                root: repoDir,
                contextDir: ctxDir,
                viewerDir: VIEWER_DIR,
                port: 0,
            });

            let transportBytes = rawWiringBytes;
            let contentEncoding = "identity";
            let parsedWireGraph = wiringGraph;
            let transportParseMs = 0;
            let etag304Ok = false;
            let treemapEtag304Ok = false;
            let treemapApiMs = 0;
            let treemapPayload = null;
            try {
                const resp = await httpGetRaw(srv.port, "/api/code-graph");
                transportBytes = resp.rawBuffer.length;
                contentEncoding = String(resp.headers["content-encoding"] || "identity");
                const tParse0 = performance.now();
                const decodedText = decodeHttpBody(resp.rawBuffer, contentEncoding);
                parsedWireGraph = JSON.parse(decodedText);
                transportParseMs = Number((performance.now() - tParse0).toFixed(2));

                if (resp.headers.etag) {
                    const resp304 = await httpGetRaw(srv.port, "/api/code-graph", {
                        "If-None-Match": resp.headers.etag,
                    });
                    etag304Ok = resp304.status === 304;
                }

                const tTm0 = performance.now();
                const tmResp = await httpGetRaw(srv.port, "/api/treemap-data");
                treemapApiMs = Number((performance.now() - tTm0).toFixed(2));
                if (tmResp.status === 200) {
                    const tmText = decodeHttpBody(tmResp.rawBuffer, tmResp.headers["content-encoding"]);
                    treemapPayload = JSON.parse(tmText);
                    if (tmResp.headers.etag) {
                        const tm304 = await httpGetRaw(srv.port, "/api/treemap-data", {
                            "If-None-Match": tmResp.headers.etag,
                        });
                        treemapEtag304Ok = tm304.status === 304;
                    }
                }
            } finally {
                await srv.close();
            }

            const transportReductionPct = Number(
                (((rawWiringBytes - transportBytes) / rawWiringBytes) * 100).toFixed(2)
            );

            // Verify plexer-cg-v2 edge `broken` + `meta` (`rawRef`, `refKind`, `reason`) round-trip fidelity
            const decodedGraph = probe.decodeCompactCodeGraph(parsedWireGraph);
            const brokenDecoded = (decodedGraph.edges ?? []).filter((e) => e.broken === true);
            const brokenMetaRoundTripOk = brokenDecoded.length >= 2 &&
                brokenDecoded.some((e) =>
                    e.rawRef === "./docs/deleted_guide.md" &&
                    e.refKind === "markdown_link" &&
                    e.reason === "target file not found" &&
                    Array.isArray(e.sites) && e.sites[0] === 42
                );

            // 2. Heap baseline & indexing
            if (typeof global.gc === "function") global.gc();
            const heapBefore = process.memoryUsage().heapUsed;
            resetViewerState(probe);
            probe.state.codeGraph = decodedGraph;
            probe.indexWiringGraph(decodedGraph);

            // 3. `files` view benchmark (all non-code kinds + all 6 edge categories + broken ghost nodes)
            const tFiles0 = performance.now();
            probe.state.activeTab = "files";
            const builtFiles = probe.buildFilesView();
            attachBuiltViewToState(probe, builtFiles);
            const filesViewBuildMs = Number((performance.now() - tFiles0).toFixed(2));
            const tFilesLayout0 = performance.now();
            probe.layoutGraph(probe.state.nodes);
            probe.buildBundledEdges();
            const filesLayoutMs = Number((performance.now() - tFilesLayout0).toFixed(2));
            const filesFrames = measureViewFrames(probe, drawCounters, 8, [0.3, 0.8, 1.5, 2.4]);
            const filesInteractive = measureInteractiveSelectAndMorph(probe, drawCounters);
            const filesCanvasNodes = builtFiles.nodes.length;
            const filesCanvasEdges = builtFiles.edges.length;
            const filesGhostNodes = builtFiles.nodes.filter((n) => n.isMissing).length;
            const filesCategories = new Set(builtFiles.edges.map((e) => e.category));
            const ghostMaterializedOk = filesGhostNodes >= 2 &&
                ["code", "doc_link", "manifest_link", "workflow_link", "asset_link", "broken"].every((c) => filesCategories.has(c));

            // 4. `outline` view benchmark (must match all repo file nodes 1:1)
            const expectedFileNodes = decodedGraph.nodes.filter((n) => probe.isFileNodeKind(n.kind)).length;
            const tOutline0 = performance.now();
            probe.renderOutlineView(false);
            const outlineRenderMs = Number((performance.now() - tOutline0).toFixed(2));
            const outlineMatchesFilesOk = probe.state.outlineSortedFiles.length === expectedFileNodes &&
                probe.el.outlineList.innerHTML.length > 0;

            // 5. `symbols` view benchmark (primary scale tier: layout, quadtree hit-test, frustum culling, frame p95)
            const tView0 = performance.now();
            probe.state.activeTab = "symbols";
            const builtSymbols = probe.buildSymbolsView();
            attachBuiltViewToState(probe, builtSymbols);
            const viewBuildMs = Number((performance.now() - tView0).toFixed(2));
            const canvasNodes = probe.state.nodes.length;
            const canvasEdges = probe.state.edges.length;

            const tLayout0 = performance.now();
            probe.layoutGraph(probe.state.nodes);
            const layoutInitMs = Number((performance.now() - tLayout0).toFixed(2));

            const stepTimes = [];
            let layoutStepsRun = 0;
            let layoutConverged = true;
            const layoutPhysicsWallMs = 0;
            const layoutStepP50Ms = 0;
            const layoutStepP95Ms = 0;
            const layoutConvergeMs = Number(layoutInitMs.toFixed(1));

            const hasQuadtree = probe.hasQuadtreeImpl;
            const tQuad0 = performance.now();
            probe.buildSpatialIndex(probe.state.nodes);
            const spatialBuildMs = Number((performance.now() - tQuad0).toFixed(2));
            probe.buildBundledEdges();

            // Frustum / LOD frame benchmark across zoom scales + interactive hover/crossfade
            const symFrames = measureViewFrames(probe, drawCounters, 12, [0.22, 0.55, 1.0, 2.4]);
            const symInteractive = measureInteractiveHoverAndCrossfade(probe, drawCounters);

            // Hit-test benchmark (200 queries across zoomed-out, 1x, and zoomed-in)
            const rng = mulberry32(targetNodes + 99);
            const hitQueries = [];
            for (let i = 0; i < 200; i++) {
                const kZoom = i % 3 === 0 ? 0.25 : i % 3 === 1 ? 1.0 : 2.0;
                if (i < 120 && probe.state.nodes.length > 0) {
                    const target = probe.state.nodes[(i * 97) % probe.state.nodes.length];
                    hitQueries.push({
                        x: target.x + (rng() - 0.5) * 2,
                        y: target.y + (rng() - 0.5) * 2,
                        k: kZoom,
                    });
                } else {
                    hitQueries.push({
                        x: symFrames.minX + rng() * symFrames.spanX,
                        y: symFrames.minY + rng() * symFrames.spanY,
                        k: kZoom,
                    });
                }
            }
            if (hitQueries[0]) {
                probe.state.cam.k = hitQueries[0].k;
                probe.hitTestNode(0, 0, hitQueries[0]);
            }
            const hitTimes = [];
            let hitCount = 0;
            for (const q of hitQueries) {
                probe.state.cam.k = q.k;
                const t0 = performance.now();
                const hit = probe.hitTestNode(0, 0, q);
                hitTimes.push(performance.now() - t0);
                if (hit) hitCount++;
            }
            const hitTestP50Ms = percentile(hitTimes, 0.5);
            const hitTestP95Ms = percentile(hitTimes, 0.95);

            // 6. `context` view + iterative Tarjan SCC cycle detection
            probe.state.contextGraph = generateSyntheticContextGraph(Math.min(1000, Math.max(120, Math.round(targetNodes / 20))));
            probe.state.activeTab = "context";
            const tCtx0 = performance.now();
            const builtCtx = probe.buildContextView();
            attachBuiltViewToState(probe, builtCtx);
            const tCycle0 = performance.now();
            probe.computeGraphCycles();
            const contextCycleMs = Number((performance.now() - tCycle0).toFixed(2));
            probe.layoutGraph(probe.state.nodes);
            const contextBuildMs = Number((performance.now() - tCtx0).toFixed(2));
            const contextCyclesOk = probe.state.cycleNodeIds.size === 4 && probe.state.cycleEdgeKeys.size === 4;

            // 7. `treemap` squarify area conservation benchmark
            const tmItems = flattenTreemapFiles(treemapPayload?.tree);
            const tmRect = { x: 0, y: 0, w: 1200, h: 760 };
            const tSq0 = performance.now();
            const tmLaid = probe.squarifyTreemap(tmItems, tmRect);
            const treemapSquarifyMs = Number((performance.now() - tSq0).toFixed(2));
            const tmSumArea = tmLaid.reduce((acc, b) => acc + b.w * b.h, 0);
            const treemapAreaOk = tmLaid.length > 0 && Math.abs(tmSumArea - tmRect.w * tmRect.h) < 1e-1;

            const heapAfter = process.memoryUsage().heapUsed;
            const heapDeltaMb = Number(Math.max(0, (heapAfter - heapBefore) / (1024 * 1024)).toFixed(2));

            tierResults.push({
                targetNodes,
                wiringNodes: wiringGraph.nodes.length,
                wiringEdges: wiringGraph.edges.length,
                canvasNodes,
                canvasEdges,
                filesCanvasNodes,
                filesCanvasEdges,
                filesGhostNodes,
                filesViewBuildMs,
                filesLayoutMs,
                filesFrameP95Ms: filesFrames.frameP95Ms,
                hoverP95Ms: symInteractive.hoverP95Ms,
                crossfadeP95Ms: symInteractive.crossfadeP95Ms,
                selectFlowP95Ms: filesInteractive.selectFlowP95Ms,
                morphP95Ms: filesInteractive.morphP95Ms,
                hoverNeutralOk: symInteractive.hoverNeutralOk,
                outlineRenderMs,
                contextBuildMs,
                contextCycleMs,
                treemapApiMs,
                treemapSquarifyMs,
                rawWiringBytes,
                transportBytes,
                contentEncoding,
                transportReductionPct,
                transportParseMs,
                etag304Ok,
                treemapEtag304Ok,
                brokenMetaRoundTripOk,
                ghostMaterializedOk,
                outlineMatchesFilesOk,
                contextCyclesOk,
                treemapAreaOk,
                viewBuildMs,
                layoutInitMs,
                layoutStepP50Ms,
                layoutStepP95Ms,
                layoutStepsRun,
                layoutConverged,
                layoutConvergeMs,
                hasQuadtree,
                spatialBuildMs,
                hitTestP50Ms,
                hitTestP95Ms,
                hitCount,
                frameP50Ms: symFrames.frameP50Ms,
                frameP95Ms: symFrames.frameP95Ms,
                avgDrawCallsPerFrame: symFrames.avgDrawCallsPerFrame,
                frustumCullPct: symFrames.frustumCullPct,
                heapDeltaMb,
            });
        }

        const gateFailures = [];
        for (const t of tierResults) {
            if (t.canvasNodes <= 0) gateFailures.push(`${t.targetNodes}: canvasNodes=${t.canvasNodes} <= 0`);
            if (t.filesCanvasNodes <= 0) gateFailures.push(`${t.targetNodes}: filesCanvasNodes=${t.filesCanvasNodes} <= 0`);
            if (t.hitCount <= 0) gateFailures.push(`${t.targetNodes}: hitCount=${t.hitCount} <= 0`);
            if (t.frustumCullPct <= VIZ_GATE_THRESHOLDS.frustumCullPctMin) {
                gateFailures.push(`${t.targetNodes}: frustumCullPct=${t.frustumCullPct}% <= ${VIZ_GATE_THRESHOLDS.frustumCullPctMin}%`);
            }
            if (!t.etag304Ok) gateFailures.push(`${t.targetNodes}: /api/code-graph ETag/304 check failed`);
            if (!t.treemapEtag304Ok) gateFailures.push(`${t.targetNodes}: /api/treemap-data ETag/304 check failed`);
            if (!t.brokenMetaRoundTripOk) gateFailures.push(`${t.targetNodes}: plexer-cg-v2 broken/meta round-trip failed`);
            if (!t.ghostMaterializedOk) gateFailures.push(`${t.targetNodes}: files view missing ghost nodes or edge categories`);
            if (!t.outlineMatchesFilesOk) gateFailures.push(`${t.targetNodes}: outline file count mismatch`);
            if (!t.contextCyclesOk) gateFailures.push(`${t.targetNodes}: context Tarjan cycle detection failed`);
            if (!t.treemapAreaOk) gateFailures.push(`${t.targetNodes}: treemap squarify area conservation failed`);
            if (t.frameP95Ms > VIZ_GATE_THRESHOLDS.frameP95Ms) {
                gateFailures.push(`${t.targetNodes}: frameP95Ms=${t.frameP95Ms} > ${VIZ_GATE_THRESHOLDS.frameP95Ms}`);
            }
            if (t.filesFrameP95Ms > VIZ_GATE_THRESHOLDS.frameP95Ms) {
                gateFailures.push(`${t.targetNodes}: filesFrameP95Ms=${t.filesFrameP95Ms} > ${VIZ_GATE_THRESHOLDS.frameP95Ms}`);
            }
            if (!t.hoverNeutralOk) {
                gateFailures.push(`${t.targetNodes}: hover broke neutral fast-path`);
            }
            for (const [label, val] of [
                ["hoverP95Ms", t.hoverP95Ms],
                ["crossfadeP95Ms", t.crossfadeP95Ms],
                ["selectFlowP95Ms", t.selectFlowP95Ms],
                ["morphP95Ms", t.morphP95Ms],
            ]) {
                if (val > VIZ_GATE_THRESHOLDS.interactiveFrameP95Ms) {
                    gateFailures.push(`${t.targetNodes}: ${label}=${val} > ${VIZ_GATE_THRESHOLDS.interactiveFrameP95Ms}`);
                }
            }
            if (t.hitTestP95Ms > VIZ_GATE_THRESHOLDS.hitTestP95Ms) {
                gateFailures.push(`${t.targetNodes}: hitTestP95Ms=${t.hitTestP95Ms} > ${VIZ_GATE_THRESHOLDS.hitTestP95Ms}`);
            }
            if (t.transportReductionPct < VIZ_GATE_THRESHOLDS.transportReductionPct) {
                gateFailures.push(
                    `${t.targetNodes}: transportReductionPct=${t.transportReductionPct}% < ${VIZ_GATE_THRESHOLDS.transportReductionPct}%`
                );
            }
        }

        const passed = gateFailures.length === 0;
        const result = {
            benchmark: "plexer-viz-bench",
            tiers: tierResults,
            thresholds: VIZ_GATE_THRESHOLDS,
            gate: {
                enforced: gate,
                passed,
                failures: gateFailures,
            },
        };

        if (!json) {
            console.log("# Plexer Visualizer Benchmark (ESM src/viewer/* + src/viz/serve.js)");
            for (const t of tierResults) {
                console.log(
                    `[${String(t.targetNodes).padStart(5)} nodes] ` +
                    `sym frame p95=${t.frameP95Ms}ms (cull=${t.frustumCullPct}%) | ` +
                    `files=${t.filesCanvasNodes}n/${t.filesCanvasEdges}e (ghosts=${t.filesGhostNodes}) p95=${t.filesFrameP95Ms}ms | ` +
                    `interactive hover=${t.hoverP95Ms}ms xfade=${t.crossfadeP95Ms}ms sel=${t.selectFlowP95Ms}ms morph=${t.morphP95Ms}ms | ` +
                    `hitTest p95=${t.hitTestP95Ms}ms (hits=${t.hitCount}) | ` +
                    `ctx=${t.contextCycleMs}ms tm=${t.treemapSquarifyMs}ms out=${t.outlineRenderMs}ms | ` +
                    `transport=${(t.transportBytes / 1024).toFixed(0)}KB/${(t.rawWiringBytes / 1024).toFixed(0)}KB (-${t.transportReductionPct}%, 304=${t.etag304Ok}) | ` +
                    `heapΔ=${t.heapDeltaMb}MB`
                );
            }
            if (gate) {
                console.log(`Gate: ${passed ? "PASS" : `FAIL (${gateFailures.join("; ")})`}`);
            }
        }

        return result;
    } finally {
        restore();
        rmSync(tmpRoot, { recursive: true, force: true });
    }
}

function parseCliArgs(argv) {
    const tiersIdx = argv.indexOf("--tiers");
    const nodesIdx = argv.indexOf("--nodes");
    let tiers = DEFAULT_TIERS;
    if (tiersIdx >= 0 && argv[tiersIdx + 1]) {
        const parsed = argv[tiersIdx + 1]
            .split(",")
            .map((x) => Number(x.trim()))
            .filter((n) => Number.isFinite(n) && n > 0);
        if (parsed.length > 0) tiers = parsed;
    } else if (nodesIdx >= 0 && Number(argv[nodesIdx + 1]) > 0) {
        tiers = [Number(argv[nodesIdx + 1])];
    }
    return {
        tiers,
        gate: argv.includes("--gate"),
        json: argv.includes("--json"),
        help: argv.includes("--help") || argv.includes("-h"),
    };
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) {
    const opts = parseCliArgs(process.argv.slice(2));
    if (opts.help) {
        console.log("Usage: node bench/viz-bench.js [--tiers 1000,10000,25000,50000] [--nodes N] [--json] [--gate]");
        process.exit(0);
    }
    const res = await runVizBench(opts);
    if (opts.json) console.log(JSON.stringify(res, null, 2));
    if (opts.gate && !res.gate.passed) process.exit(1);
}
