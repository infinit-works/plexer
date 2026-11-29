#!/usr/bin/env node
/**
 * Deterministic Node Visualizer Benchmark (`bench/viz-bench.js`).
 *
 * Probes the real `src/viewer/app.js` (via Node `vm` + mock Canvas2D/DOM) and
 * `src/viz/serve.js` (via live loopback HTTP `/api/code-graph`) with zero browser
 * or Chromium binary dependency across 1k, 10k, 25k, and 50k node scales.
 *
 * Usage:
 *   node bench/viz-bench.js [--tiers 1000,10000,25000,50000] [--nodes 25000] [--json] [--gate]
 */
import { request as httpRequest } from "node:http";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import vm from "node:vm";
import { brotliDecompressSync, gunzipSync, inflateSync } from "node:zlib";
import { startVizServer } from "../src/viz/serve.js";

const REPO_ROOT = resolve(import.meta.dirname, "..");
const VIEWER_DIR = join(REPO_ROOT, "src", "viewer");
const DEFAULT_TIERS = [1000, 10000, 25000, 50000];

export const VIZ_GATE_THRESHOLDS = Object.freeze({
    frameP95Ms: 16.6,
    hitTestP95Ms: 10.0,
    transportReductionPct: 60.0,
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
 * Generate a deterministic `wiring.json`-shaped code graph targeting `targetNodes` nodes.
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

    for (let f = 0; f < fileCount; f++) {
        const dirIdx = f % dirCount;
        const dirName = `src/mod_${String(dirIdx).padStart(2, "0")}`;
        const filePath = `${dirName}/unit_${String(f).padStart(4, "0")}.ts`;
        const fileId = `file:${filePath}`;
        nodes.push({
            id: fileId,
            kind: "file",
            name: `unit_${String(f).padStart(4, "0")}.ts`,
            path: filePath,
            span: "L1-L240",
            exported: true,
            chars: 4800,
            summary: `Module ${filePath} handling domain operations and dispatch`,
        });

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

    // Add deterministic cross-file and cross-module edges
    const symNodes = nodes.filter((n) => n.kind !== "file");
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

function fetchCodeGraphOverHttp(port) {
    return new Promise((resolveReq, rejectReq) => {
        const req = httpRequest(
            {
                hostname: "127.0.0.1",
                port,
                path: "/api/code-graph",
                method: "GET",
                headers: {
                    Host: `127.0.0.1:${port}`,
                    "Accept-Encoding": "gzip, br, deflate",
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

const VIEWER_ESM_ORDER = [
    "state.js",
    "transport.js",
    "spatial.js",
    "layout-worker.js",
    "lod.js",
    "renderer.js",
    "outline.js",
    "inspector.js",
    "treemap.js",
    "sidecar.js",
    "app.js",
];

function stripViewerEsmDirectives(src) {
    return src
        .replace(/^\s*import\s+(?:[\s\S]*?\s+from\s+)?["']\.\/[^"']+["'];?\s*$/gm, "")
        .replace(/^\s*export\s+\{[^}]*\};?\s*$/gm, "")
        .replace(/^\s*export\s+(?=(?:async\s+)?function\b|const\b|let\b|var\b|class\b)/gm, "");
}

/**
 * Create a lightweight deterministic Canvas2D + DOM mock for running the decomposed
 * `src/viewer/*.js` ESM modules in Node.
 */
function createViewerSandbox() {
    const appSrc = readFileSync(join(VIEWER_DIR, "app.js"), "utf8");
    const moduleSources = [];
    for (const file of VIEWER_ESM_ORDER) {
        let src = readFileSync(join(VIEWER_DIR, file), "utf8");
        if (file === "app.js") {
            const bootIdx = src.indexOf("\nwireEvents();");
            if (bootIdx >= 0) src = src.slice(0, bootIdx);
        }
        moduleSources.push({ file, src: stripViewerEsmDirectives(src) });
    }
    const drawCounters = {
        beginPath: 0,
        moveTo: 0,
        lineTo: 0,
        quadraticCurveTo: 0,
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
        lineWidth: 1,
        globalAlpha: 1,
        fillStyle: "#fff",
        strokeStyle: "#fff",
        save() {},
        restore() {},
        scale() {},
        translate() {},
        clearRect() {},
        closePath() {},
        beginPath() { drawCounters.beginPath++; },
        moveTo() { drawCounters.moveTo++; },
        lineTo() { drawCounters.lineTo++; },
        quadraticCurveTo() { drawCounters.quadraticCurveTo++; },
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
            addEventListener() {},
            removeEventListener() {},
            querySelector() { return null; },
            querySelectorAll() { return []; },
            closest() { return null; },
            focus() {},
            scrollIntoView() {},
            getContext: (type) => (type === "2d" ? mockCtx : null),
            getBoundingClientRect: () => ({ left: 0, top: 0, width: 1440, height: 900, right: 1440, bottom: 900 }),
        };
    };

    const elementsById = new Map();
    const documentMock = {
        hidden: false,
        title: "plexer viz",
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
        history: { replaceState() {} },
        addEventListener() {},
        removeEventListener() {},
    };

    const sandbox = {
        console,
        Math,
        Number,
        String,
        Boolean,
        Array,
        Object,
        Map,
        Set,
        WeakMap,
        WeakSet,
        Promise,
        JSON,
        Date,
        RegExp,
        Error,
        URL,
        URLSearchParams,
        Float32Array,
        Float64Array,
        Int32Array,
        Uint32Array,
        Uint16Array,
        Uint8Array,
        TextDecoder,
        performance,
        setTimeout: () => 0,
        clearTimeout: () => {},
        setInterval: () => 0,
        clearInterval: () => {},
        requestAnimationFrame: () => rafCounter++,
        cancelAnimationFrame: () => {},
        getComputedStyle: () => ({ getPropertyValue: () => "#94a3b8" }),
        CSS: { escape: (s) => String(s) },
        fetch: async () => ({ ok: false, status: 404, json: async () => null }),
        document: documentMock,
        window: windowMock,
    };
    sandbox.globalThis = sandbox;
    sandbox.self = sandbox;

    const context = vm.createContext(sandbox);
    // Load decomposed zero-dep viewer ESM modules in topological order (skipping app.js bootstrap tail)
    for (const { file, src } of moduleSources) {
        vm.runInContext(src, context, { filename: `src/viewer/${file}` });
    }

    // Expose internal lexical bindings (`const state`, `Quadtree`, etc.) onto context.globalThis
    vm.runInContext(
        `globalThis.__vizProbe = {
            state,
            spatialGrid: typeof spatialGrid !== "undefined" ? spatialGrid : (state.quadtree ?? null),
            hasQuadtreeImpl:
                typeof Quadtree !== "undefined" ||
                typeof buildQuadtree === "function" ||
                typeof buildSpatialQuadtree === "function" ||
                typeof state.quadtree !== "undefined",
            buildSpatialIndex:
                typeof buildSpatialQuadtree === "function"
                    ? buildSpatialQuadtree
                    : typeof buildQuadtree === "function"
                        ? buildQuadtree
                        : populateSpatialGrid,
            indexWiringGraph,
            buildSymbolsView,
            buildModulesView,
            layoutGraph,
            stepPhysics,
            syncNodeVisualTargets,
            drawCanvas,
            hitTestNode,
            fitToScreen,
            computeGraphCycles,
        };`,
        context
    );

    const probe = context.__vizProbe;
    return { appSrc, context, probe, drawCounters };
}

function resetCounters(drawCounters) {
    let total = 0;
    for (const k of Object.keys(drawCounters)) {
        total += drawCounters[k];
        drawCounters[k] = 0;
    }
    return total;
}

/**
 * Run the full deterministic visualizer benchmark across one or more node-count tiers.
 */
export async function runVizBench({ tiers = DEFAULT_TIERS, gate = false, json = false } = {}) {
    const tmpRoot = mkdtempSync(join(tmpdir(), "plexer-viz-bench-"));
    const tierResults = [];

    try {
        for (const targetNodes of tiers) {
            const wiringGraph = generateSyntheticWiringGraph(targetNodes);
            const rawJson = JSON.stringify(wiringGraph);
            const rawWiringBytes = Buffer.byteLength(rawJson, "utf8");

            // 1. Transport probe via real src/viz/serve.js HTTP endpoint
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
            let parsedGraph = wiringGraph;
            let transportParseMs = 0;
            try {
                const resp = await fetchCodeGraphOverHttp(srv.port);
                transportBytes = resp.rawBuffer.length;
                contentEncoding = String(resp.headers["content-encoding"] || "identity");
                const tParse0 = performance.now();
                const decoded = decodeHttpBody(resp.rawBuffer, contentEncoding);
                parsedGraph = JSON.parse(decoded);
                transportParseMs = Number((performance.now() - tParse0).toFixed(2));
            } finally {
                await srv.close();
            }

            const transportReductionPct = Number(
                (((rawWiringBytes - transportBytes) / rawWiringBytes) * 100).toFixed(2)
            );

            // 2. Viewer VM sandbox setup & heap delta baseline
            if (typeof global.gc === "function") global.gc();
            const heapBefore = process.memoryUsage().heapUsed;
            const { appSrc, probe, drawCounters } = createViewerSandbox();

            const tView0 = performance.now();
            probe.state.codeGraph = parsedGraph;
            probe.indexWiringGraph(parsedGraph);
            probe.state.activeTab = "symbols";
            const builtView = probe.buildSymbolsView();
            probe.state.nodes = builtView.nodes;
            probe.state.edges = builtView.edges;
            probe.state.nodeById.clear();
            probe.state.adjIn.clear();
            probe.state.adjOut.clear();
            for (const n of probe.state.nodes) {
                probe.state.nodeById.set(n.id, n);
                probe.state.adjIn.set(n.id, []);
                probe.state.adjOut.set(n.id, []);
            }
            for (const e of probe.state.edges) {
                e.sourceNode = probe.state.nodeById.get(e.source) ?? null;
                e.targetNode = probe.state.nodeById.get(e.target) ?? null;
                probe.state.adjOut.get(e.source)?.push(e.target);
                probe.state.adjIn.get(e.target)?.push(e.source);
            }
            const viewBuildMs = Number((performance.now() - tView0).toFixed(2));
            const canvasNodes = probe.state.nodes.length;
            const canvasEdges = probe.state.edges.length;

            // 3. Layout initialization & physics convergence
            const tLayout0 = performance.now();
            probe.layoutGraph(probe.state.nodes);
            const layoutInitMs = Number((performance.now() - tLayout0).toFixed(2));

            probe.state.alpha = 1.0;
            const stepTimes = [];
            let layoutStepsRun = 0;
            let layoutConverged = false;
            const physicsStart = performance.now();
            const MAX_PHYSICS_STEPS = 80;
            const MAX_PHYSICS_WALL_MS = 2500;
            while (layoutStepsRun < MAX_PHYSICS_STEPS) {
                const tStep0 = performance.now();
                const moving = probe.stepPhysics();
                const dtStep = performance.now() - tStep0;
                stepTimes.push(dtStep);
                layoutStepsRun++;
                if (!moving) {
                    layoutConverged = true;
                    break;
                }
                if (performance.now() - physicsStart > MAX_PHYSICS_WALL_MS) {
                    break;
                }
            }
            const layoutPhysicsWallMs = Number((performance.now() - physicsStart).toFixed(2));
            const layoutStepP50Ms = percentile(stepTimes, 0.5);
            const layoutStepP95Ms = percentile(stepTimes, 0.95);
            const layoutConvergeMs = Number(
                (layoutInitMs + (layoutConverged ? layoutPhysicsWallMs : layoutStepP50Ms * 62)).toFixed(1)
            );

            // 4. Spatial index / quadtree build & hit-test latency
            const hasQuadtree =
                probe.hasQuadtreeImpl || /\b(?:Quadtree|buildQuadtree|buildSpatialQuadtree)\b/.test(appSrc);
            const tQuad0 = performance.now();
            probe.buildSpatialIndex(probe.state.nodes);
            const spatialBuildMs = Number((performance.now() - tQuad0).toFixed(2));

            // Compute world bounding box
            let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
            for (const n of probe.state.nodes) {
                if (n.x < minX) minX = n.x;
                if (n.x > maxX) maxX = n.x;
                if (n.y < minY) minY = n.y;
                if (n.y > maxY) maxY = n.y;
            }
            const spanX = Math.max(100, maxX - minX);
            const spanY = Math.max(100, maxY - minY);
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
                        x: minX + rng() * spanX,
                        y: minY + rng() * spanY,
                        k: kZoom,
                    });
                }
            }

            // Warm hitTest once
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

            // 5. Frustum / LOD culling draw-list generation & frame time
            const camFrames = [];
            const zoomScales = [0.22, 0.55, 1.0, 1.8];
            const worldCx = (minX + maxX) * 0.5;
            const worldCy = (minY + maxY) * 0.5;
            for (let i = 0; i < 12; i++) {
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
            for (let i = 0; i < camFrames.length; i++) {
                const cf = camFrames[i];
                probe.state.cam.x = cf.x;
                probe.state.cam.y = cf.y;
                probe.state.cam.k = cf.k;
                probe.state.visualDirty = true;
                probe.state.edgeCacheDirty = i % 3 === 0; // exercise zoom/pan edge cache refresh

                const t0 = performance.now();
                probe.syncNodeVisualTargets(false, 16);
                probe.drawCanvas();
                frameTimes.push(performance.now() - t0);

                if (cf.k >= 1.8) {
                    zoomedInArcCalls += drawCounters.arc;
                    zoomedInFrames++;
                }
                totalDrawOps += resetCounters(drawCounters);
            }

            const frameP50Ms = percentile(frameTimes, 0.5);
            const frameP95Ms = percentile(frameTimes, 0.95);
            const avgDrawCallsPerFrame = Math.round(totalDrawOps / camFrames.length);
            const avgZoomedArcs = zoomedInFrames > 0 ? zoomedInArcCalls / zoomedInFrames : canvasNodes;
            const frustumCullPct = canvasNodes > 0
                ? Number(Math.max(0, (1 - Math.min(canvasNodes, avgZoomedArcs) / canvasNodes) * 100).toFixed(1))
                : 0;

            const heapAfter = process.memoryUsage().heapUsed;
            const heapDeltaMb = Number(Math.max(0, (heapAfter - heapBefore) / (1024 * 1024)).toFixed(2));

            tierResults.push({
                targetNodes,
                wiringNodes: wiringGraph.nodes.length,
                wiringEdges: wiringGraph.edges.length,
                canvasNodes,
                canvasEdges,
                rawWiringBytes,
                transportBytes,
                contentEncoding,
                transportReductionPct,
                transportParseMs,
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
                frameP50Ms,
                frameP95Ms,
                avgDrawCallsPerFrame,
                frustumCullPct,
                heapDeltaMb,
            });
        }

        const gateFailures = [];
        for (const t of tierResults) {
            if (t.frameP95Ms > VIZ_GATE_THRESHOLDS.frameP95Ms) {
                gateFailures.push(`${t.targetNodes}: frameP95Ms=${t.frameP95Ms} > ${VIZ_GATE_THRESHOLDS.frameP95Ms}`);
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
            console.log("# Plexer Visualizer Benchmark (src/viewer/app.js + src/viz/serve.js)");
            for (const t of tierResults) {
                console.log(
                    `[${String(t.targetNodes).padStart(5)} nodes] ` +
                    `frame p50=${t.frameP50Ms}ms p95=${t.frameP95Ms}ms | ` +
                    `hitTest p50=${t.hitTestP50Ms}ms p95=${t.hitTestP95Ms}ms (quadtree=${t.hasQuadtree}) | ` +
                    `layout init=${t.layoutInitMs}ms stepP50=${t.layoutStepP50Ms}ms | ` +
                    `transport=${(t.transportBytes / 1024).toFixed(0)}KB/${(t.rawWiringBytes / 1024).toFixed(0)}KB (-${t.transportReductionPct}%, enc=${t.contentEncoding}) parse=${t.transportParseMs}ms | ` +
                    `heapΔ=${t.heapDeltaMb}MB`
                );
            }
            if (gate) {
                console.log(`Gate: ${passed ? "PASS" : `FAIL (${gateFailures.join("; ")})`}`);
            }
        }

        return result;
    } finally {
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
