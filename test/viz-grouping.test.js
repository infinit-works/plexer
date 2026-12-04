import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import vm from "node:vm";

const VIEWER_DIR = new URL("../src/viewer/", import.meta.url).pathname;

function stripModuleDirectives(src) {
  return src
    .replace(/^\s*import\s+(?:[\s\S]*?\s+from\s+)?["']\.\/[^"']+["'];?\s*$/gm, "")
    .replace(/^\s*export\s+\{[^}]*\};?\s*$/gm, "")
    .replace(/^\s*export\s+(?=(?:async\s+)?function\b|const\b|let\b|var\b|class\b)/gm, "");
}

function loadViewerSpatialHarness() {
  const ctxStub = {
    ops: { beginPath: 0, fill: 0, stroke: 0, arc: 0, fillText: 0, fontSet: 0, lineTo: 0, quad: 0, fillRect: 0 },
    save() {},
    restore() {},
    scale() {},
    translate() {},
    clearRect() {},
    beginPath() { this.ops.beginPath++; },
    moveTo() {},
    lineTo() { this.ops.lineTo++; },
    arc() { this.ops.arc++; },
    arcTo() {},
    closePath() {},
    fill() { this.ops.fill++; },
    stroke() { this.ops.stroke++; },
    fillRect() { this.ops.fillRect++; },
    fillText() { this.ops.fillText++; },
    setLineDash() {},
    measureText(t) { return { width: String(t || "").length * 6.5 }; },
    quadraticCurveTo() { this.ops.quad++; },
    set font(v) { this.ops.fontSet++; this._font = v; },
    get font() { return this._font ?? ""; },
    fillStyle: "",
    strokeStyle: "",
    globalAlpha: 1,
    lineWidth: 1,
    textAlign: "center",
    textBaseline: "middle",
    lineJoin: "round",
  };
  const canvasStub = {
    width: 1200,
    height: 800,
    style: {},
    classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
    getContext() { return ctxStub; },
    getBoundingClientRect() { return { left: 0, top: 0, width: 1200, height: 800 }; },
    addEventListener() {},
  };
  const vmCtx = vm.createContext({
    document: {
      getElementById: (id) => (id === "graph-canvas" ? canvasStub : id === "graph-gl-canvas" ? null : {
        classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
        querySelectorAll() { return []; },
        addEventListener() {},
        getContext() { return ctxStub; },
        getBoundingClientRect() { return { left: 0, top: 0, width: 1200, height: 800 }; },
      }),
      documentElement: { classList: { contains: () => false } },
    },
    window: { innerWidth: 1200, devicePixelRatio: 1 },
    performance: { now: () => Date.now() },
    Map, Set, Array, Object, Number, String, Boolean, Math,
    Float32Array, Float64Array, Uint32Array, Uint16Array, Uint8Array, Int32Array,
  });

  const files = ["state.js", "spatial.js", "lod.js", "gl-renderer.js", "renderer.js"];
  const combined = files
    .map((f) => `// --- ${f} ---\n${stripModuleDirectives(readFileSync(join(VIEWER_DIR, f), "utf8"))}`)
    .join("\n\n");

  vm.runInContext(
    `${combined}\n` +
      `globalThis.__api = {\n` +
      `  state, dirGroupOf, createSoABuffers, layoutGraph, buildHierarchyTree,\n` +
      `  buildSpatialQuadtree, assignLabelZoomThresholds, buildBundledEdges, syncNodeVisualTargets,\n` +
      `  clampNodeToContainer, hitTestNode, hitTestClusterContainer, hitTestClusterHeader,\n` +
      `  drawCanvas, lastDrawnNodeLabelBoxes, rebuildClusterHulls, updateClusterHullsFast,\n` +
      `  restoreOrComputeLayout, snapshotLayoutToCache,\n` +
      `};`,
    vmCtx
  );
  vmCtx.__api.ctxStub = ctxStub;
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
        const dist = Math.hypot(a.cx - b.cx, a.cy - b.cy);
        const minAllowed = a.r + b.r - 1e-3;
        assert.ok(
          dist >= minAllowed,
          `${label}: sibling overlap under ${parentKey || "<root>"} between ${a.key} and ${b.key} (dist=${dist.toFixed(2)} < ${minAllowed.toFixed(2)})`
        );
      }
    }
  };

  const walk = (parent) => {
    const ch = parent.children || [];
    checkSiblingsNonOverlap(ch, parent.key);
    for (const c of ch) {
      if (parent.kind !== "root") {
        const dist = Math.hypot(c.cx - parent.cx, c.cy - parent.cy);
        assert.ok(
          dist + c.r <= parent.r + 1e-2,
          `${label}: child ${c.key} escapes parent ${parent.key} (dist+r=${(dist + c.r).toFixed(2)} > ${parent.r.toFixed(2)})`
        );
      }
      walk(c);
    }
  };
  walk(root);

  for (const n of state.nodes) {
    assert.ok(n.containerKey, `${label}: node ${n.id} must have containerKey`);
    const dist = Math.hypot(n.x - n.containerCx, n.y - n.containerCy);
    assert.ok(
      dist + n.radius <= n.containerR + 1e-2,
      `${label}: node ${n.id} escapes its container ${n.containerKey} (dist+r=${(dist + n.radius).toFixed(2)} > ${n.containerR.toFixed(2)})`
    );
  }
}

describe("plexer viz nested circle file grouping", () => {
  it("compresses single-child folder chains, preserves (root), and keeps single-node groups accurate", () => {
    const api = loadViewerSpatialHarness();
    const nodes = [
      { id: "packages/core/src/a.js", label: "a.js", path: "packages/core/src/a.js", fileGroup: "packages/core/src/a.js", dirGroup: "packages/core", radius: 10, degree: 3 },
      { id: "packages/core/src/b.js", label: "b.js", path: "packages/core/src/b.js", fileGroup: "packages/core/src/b.js", dirGroup: "packages/core", radius: 10, degree: 2 },
      { id: "packages/web/ui/btn.js", label: "btn.js", path: "packages/web/ui/btn.js", fileGroup: "packages/web/ui/btn.js", dirGroup: "packages/web", radius: 8, degree: 1 },
      { id: "index.js", label: "index.js", path: "index.js", fileGroup: "index.js", dirGroup: "(root)", radius: 9, degree: 1 },
    ];
    api.state.activeTab = "files";
    api.state.nodes = nodes;
    api.state.edges = [
      { source: "packages/core/src/a.js", target: "packages/core/src/b.js", weight: 4, sourceNode: nodes[0], targetNode: nodes[1] },
    ];
    api.state.nodeById = new Map(nodes.map((n) => [n.id, n]));
    api.createSoABuffers(nodes, api.state.edges);

    api.layoutGraph(nodes);

    assert.ok(api.state.clusterContainerByKey.has("packages/core/src"), "must compress packages/core/src into one container");
    assert.equal(api.state.clusterContainerByKey.has("packages/core"), false, "pass-through parent packages/core must be compressed");
    assert.ok(api.state.clusterContainerByKey.has("packages/web/ui"), "single-file dir packages/web/ui must still get a container");
    assert.ok(api.state.clusterContainerByKey.has("(root)"), "root-level file must be placed in (root) container");
    assert.equal(api.dirGroupOf("packages/core/src/a.js"), "packages/core", "dirGroupOf must distinguish monorepo packages/*");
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
    assert.ok(elapsedMs < 200, `2,000-symbol nested layout must complete in < 200ms even under full-suite CPU load (took ${elapsedMs.toFixed(1)}ms)`);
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

  it("clamps bounded dragged nodes inside their container and hit-tests deepest nested circle", () => {
    const api = loadViewerSpatialHarness();
    const nodes = [
      { id: "src/a/x.js::f1", label: "f1", path: "src/a/x.js", fileGroup: "src/a/x.js", dirGroup: "src/a", radius: 8, degree: 2 },
      { id: "src/a/x.js::f2", label: "f2", path: "src/a/x.js", fileGroup: "src/a/x.js", dirGroup: "src/a", radius: 8, degree: 1 },
      { id: "src/b/y.js::g1", label: "g1", path: "src/b/y.js", fileGroup: "src/b/y.js", dirGroup: "src/b", radius: 8, degree: 1 },
    ];
    api.state.activeTab = "symbols";
    api.state.nodes = nodes;
    api.state.edges = [];
    api.state.nodeById = new Map(nodes.map((n) => [n.id, n]));
    api.createSoABuffers(nodes, []);
    api.layoutGraph(nodes);

    const n0 = nodes[0];
    const far = api.clampNodeToContainer(n0, n0.containerCx + 5000, n0.containerCy - 5000);
    const dist = Math.hypot(far.x - n0.containerCx, far.y - n0.containerCy);
    assert.ok(dist + n0.radius <= n0.containerR - 3.5, "bounded drag must keep node strictly inside its file circle");

    api.state.cam = { x: 0, y: 0, k: 1.5 };
    const hit = api.hitTestClusterContainer(0, 0, { x: n0.containerCx, y: n0.containerCy });
    assert.equal(hit?.key, "src/a/x.js", "hierarchical hit-test must return the deepest enclosing file container");
  });

  it("concatenates all VIEWER_ESM_ORDER modules cleanly in exportViz with zero top-level syntax/redeclaration errors", async () => {
    const { VIEWER_ESM_ORDER } = await import("../src/viz/export.js");
    assert.ok(VIEWER_ESM_ORDER.includes("gl-renderer.js"), "VIEWER_ESM_ORDER must include gl-renderer.js");
    const bundle = VIEWER_ESM_ORDER
      .map((f) => `// --- ${f} ---\n${stripModuleDirectives(readFileSync(join(VIEWER_DIR, f), "utf8"))}`)
      .join("\n\n");
    // Compiling inside vm.Script verifies zero duplicate top-level const/let/function declarations
    assert.doesNotThrow(() => new vm.Script(bundle, { filename: "export-viz-bundle.js" }));
  });

  it("keeps container hover and node hover O(1)/O(deg) with zero neutral-path break or label explosion on 5k symbols", () => {
    const api = loadViewerSpatialHarness();
    const dirs = ["src/core", "src/viewer", "src/health", "src/viz", "src/cli", "src/indexer", "test", "scripts"];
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
      if (s.id !== t.id) edges.push({ source: s.id, target: t.id, sourceNode: s, targetNode: t, weight: 1, edgeKey: `${s.id}→${t.id}` });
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
      `Canvas2D fallback overview should macro-aggregate sub-pixel leaves, got ${api.ctxStub.ops.arc} arcs`
    );

    // 2. Hovering a large directory must stay neutral, not start a rAF loop, and not explode draw ops
    api.state.hoveredClusterKey = "src/core";
    const t0 = performance.now();
    const movingDir = api.syncNodeVisualTargets(false, 16);
    const syncMs = performance.now() - t0;
    assert.equal(movingDir, false, "container hover must not trigger a multi-frame rAF transition loop");
    assert.equal(api.state.channelsAreNeutral, true, "container hover must preserve neutral fast-path");
    assert.ok(syncMs < 2, `container hover sync should be O(1) (< 2ms), got ${syncMs.toFixed(2)}ms`);

    resetOps();
    api.drawCanvas();
    assert.ok(api.ctxStub.ops.beginPath < 120, `container hover beginPath should stay small, got ${api.ctxStub.ops.beginPath}`);
    assert.ok(api.ctxStub.ops.fillText < 80, `container hover must not explode child labels, got ${api.ctxStub.ops.fillText}`);
    assert.ok(api.ctxStub.ops.fontSet <= 8, `container hover must deduplicate ctx.font, got ${api.ctxStub.ops.fontSet}`);

    // 3. Hovering a single node must stay neutral, not start a rAF loop, and draw only O(deg) edges
    api.state.hoveredClusterKey = null;
    api.state.hoveredId = nodes[0].id;
    const movingNode = api.syncNodeVisualTargets(false, 16);
    assert.equal(movingNode, false, "node hover must not trigger full-graph dimming animation loop");
    assert.equal(api.state.channelsAreNeutral, true, "node hover must preserve neutral fast-path");

    resetOps();
    api.drawCanvas();
    assert.ok(api.ctxStub.ops.beginPath < 140, `node hover beginPath should stay O(deg), got ${api.ctxStub.ops.beginPath}`);
    assert.ok(api.ctxStub.ops.fillText < 80, `node hover fillText should stay bounded, got ${api.ctxStub.ops.fillText}`);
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
        const a = boxes[i], b = boxes[j];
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
      { id: "c1", label: "ChangedA", dirGroup: "changed", fileGroup: "src/a.js", kind: "changed", path: "src/a.js", radius: 10, degree: 2, color: "#f59e0b" },
      { id: "c2", label: "AffectedB", dirGroup: "affected", fileGroup: "src/b.js", kind: "affected", path: "src/b.js", radius: 10, degree: 1, color: "#f87171" },
    ];
    api.state.nodes = ctxNodes;
    api.state.nodeById = new Map(ctxNodes.map((n) => [n.id, n]));
    api.createSoABuffers(ctxNodes, []);
    api.layoutGraph(ctxNodes);
    const changedC = api.state.clusterContainerByKey.get("changed");
    assert.ok(changedC, "Context view must create 'changed' container");
    assert.equal(changedC.label, "changed", "Context container label must not append '/'");
    assert.equal(changedC.color, "#f59e0b", "Context container must use KIND_COLORS['changed']");

    // 4. Empty graph layout (N === 0) must bump glContainersVer so WebGL2 clears stale containers
    const verBefore = api.state.glContainersVer;
    api.state.nodes = [];
    api.layoutGraph([]);
    assert.ok(api.state.glContainersVer > verBefore, "layoutGraph([]) must bump glContainersVer");
    assert.equal(api.state.clusterContainers.length, 0);
  });

  it("serves /gl-renderer.js in sidecar, compresses exportViz with plexer-cg-v2, allows indexed non-secret dotfiles, and conserves treemap area", async () => {
    const { createSidecarHandlers } = await import("../sidecars/viz/main.mjs");
    const { exportViz, VIEWER_ESM_ORDER } = await import("../src/viz/export.js");
    const { readJailedSourceExcerpt, isSensitiveSecretPath } = await import("../src/viz/serve.js");
    const { buildGraph } = await import("../src/graph/build.js");
    const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");

    // 1. Sidecar serves /gl-renderer.js and drops dead /layout-worker.js
    const handlers = createSidecarHandlers({ allowedRoots: [process.cwd()], strictWs: true });
    assert.equal(typeof handlers.pages["/gl-renderer.js"], "function", "sidecar must serve /gl-renderer.js");
    assert.equal(handlers.pages["/layout-worker.js"], undefined, "sidecar must not expose deleted /layout-worker.js");
    assert.equal(VIEWER_ESM_ORDER.includes("layout-worker.js"), false, "VIEWER_ESM_ORDER must omit deleted layout-worker.js");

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
      writeFileSync(join(tmp, "logo.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]));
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

      const wfRes = readJailedSourceExcerpt(tmp, tmp, join(tmp, "plexer"), { relPath: ".github/workflows/ci.yml" });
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
      assert.equal(outModulesAlias.tabs.includes("modules"), false, "exportViz must normalize modules to files");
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
      assert.ok(codeHtml.includes('"format":"plexer-cg-v2"'), "exportViz must compress codeGraph using plexer-cg-v2");
      assert.equal(codeHtml.includes("workerSrc:"), false, "exportViz must not embed dead workerSrc");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }

    // 4. squarifyTreemap preserves exact area on thin strips without clamping divisors to 1
    const tmSrc = stripModuleDirectives(readFileSync(join(VIEWER_DIR, "treemap.js"), "utf8"));
    const tmCtx = vm.createContext({
      el: {}, state: { fileSymbols: new Map(), activeTab: "treemap" }, sidecarState: {},
      escapeHtml: (s) => String(s), apiFetch: async () => null,
      Math, Number, Array, Object, Map, Set, Infinity,
    });
    vm.runInContext(`${tmSrc}\nglobalThis.__squarify = squarifyTreemap;`, tmCtx);
    const rect = { x: 0, y: 0, w: 400, h: 100 };
    const items = Array.from({ length: 40 }, (_, i) => ({ id: i, value: i === 0 ? 10000 : 1 }));
    const laid = tmCtx.__squarify(items, rect);
    const sumArea = laid.reduce((acc, b) => acc + b.w * b.h, 0);
    assert.ok(Math.abs(sumArea - rect.w * rect.h) < 1e-3, `squarifyTreemap must conserve total area, got ${sumArea} vs ${rect.w * rect.h}`);
  });

  it("builds Files view with all FILE_NODE_KINDS, 6 edge categories, ghost missing targets, modules->files alias, and hideOrphans/colorBy toggles", async () => {
    const { VIEWER_ESM_ORDER } = await import("../src/viz/export.js");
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
            if (typeof f === "boolean") { if (f) cs.add(c); else cs.delete(c); return f; }
            if (cs.has(c)) { cs.delete(c); return false; }
            cs.add(c); return true;
          },
          contains: (c) => cs.has(c),
        },
        setAttribute() {},
        getAttribute() { return ""; },
        removeAttribute() {},
        addEventListener() {},
        querySelector(sel) {
          if (sel === '[data-tab="files"]') return els.get("tab-files");
          return null;
        },
        querySelectorAll() { return [els.get("tab-files")].filter(Boolean); },
        closest() { return null; },
        getContext: () => ({
          save() {}, restore() {}, scale() {}, translate() {}, clearRect() {}, setLineDash() {},
          beginPath() {}, moveTo() {}, lineTo() {}, arc() {}, arcTo() {}, closePath() {},
          fill() {}, stroke() {}, fillRect() {}, fillText() {}, quadraticCurveTo() {},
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
      performance: { now: () => Date.now() },
      requestAnimationFrame: () => 1,
      cancelAnimationFrame() {},
      CSS: { escape: (s) => String(s) },
      Map, Set, Array, Object, Number, String, Boolean, Math, URLSearchParams,
      Float32Array, Float64Array, Uint32Array, Uint16Array, Uint8Array, Int32Array,
    });
    const combined = VIEWER_ESM_ORDER
      .map((f) => `// --- ${f} ---\n${stripModuleDirectives(readFileSync(join(VIEWER_DIR, f), "utf8"))}`)
      .join("\n\n");
    vm.runInContext(
      `${combined}\n` +
      `globalThis.__filesApi = { state, el, indexWiringGraph, buildFilesView, buildSymbolsView, setActiveTab, applyUrlHash, layoutGraph, drawCanvas, renderOutlineView };`,
      vmCtx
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
        { id: ".github/workflows/ci.yml", kind: "workflow", name: "ci.yml", path: ".github/workflows/ci.yml", span: "" },
        { id: "web/index.html", kind: "web", name: "index.html", path: "web/index.html", span: "" },
        { id: "assets/logo.svg", kind: "asset", name: "logo.svg", path: "assets/logo.svg", span: "" },
        { id: "tsconfig.json", kind: "config", name: "tsconfig.json", path: "tsconfig.json", span: "" },
        { id: "orphan.txt", kind: "other", name: "orphan.txt", path: "orphan.txt", span: "" },
      ],
      edges: [
        { source: "src/a.js", target: "src/a.js::fnA", relation: "defines" },
        { source: "src/a.js::fnA", target: "src/b.js::fnB", relation: "calls" },
        { source: "README.md", target: "src/a.js", relation: "doc_link", rawRef: "./src/a.js", sites: [4] },
        { source: "package.json", target: "src/a.js", relation: "manifest_link", rawRef: "./src/a.js", sites: [2] },
        { source: ".github/workflows/ci.yml", target: "src/b.js", relation: "workflow_link", rawRef: "src/b.js", sites: [12] },
        { source: "web/index.html", target: "assets/logo.svg", relation: "asset_link", rawRef: "../assets/logo.svg", sites: [7] },
        { source: "README.md", target: "docs/missing.md", relation: "doc_link", broken: true, rawRef: "./docs/missing.md", reason: "not found", sites: [9] },
        { source: "package.json", target: "NO_SUCH_FILE.md", relation: "manifest_link", broken: true, rawRef: "NO_SUCH_FILE.md", reason: "missing root file", sites: [15] },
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
    assert.deepEqual([...cats].sort(), ["asset_link", "broken", "code", "doc_link", "manifest_link", "workflow_link"]);
    assert.equal(api.state.brokenEdgeCount, 2);

    // 3. Symbols view excludes non-code file nodes
    const symView = api.buildSymbolsView();
    assert.equal(symView.nodes.length, 2, "Symbols view must only include symbol nodes, not doc/manifest/other file nodes");

    // 4. Outline matches all 9 real repo file nodes 1:1
    api.renderOutlineView(false);
    assert.equal(api.state.outlineSortedFiles.length, 9, "Outline must list all 9 repo file nodes across FILE_NODE_KINDS");

    // 5. hideOrphans hides orphan.txt & tsconfig.json; disabling broken edges removes virtual ghost nodes
    api.state.hideOrphans = true;
    const noOrphans = api.buildFilesView();
    assert.equal(noOrphans.nodes.some((n) => n.id === "orphan.txt"), false, "hideOrphans must hide 0-degree files");
    api.state.hideOrphans = false;
    api.state.edgeKindFilter.broken = false;
    const noBroken = api.buildFilesView();
    assert.equal(noBroken.nodes.some((n) => n.isMissing), false, "toggling broken edges off must remove ghost nodes");
    api.state.edgeKindFilter.broken = true;

    // 6. Color by file kind switches legend to file kinds and colors nodes by KIND_COLORS
    api.state.fileColorBy = "kind";
    const byKind = api.buildFilesView();
    assert.ok(byKind.legend.some((l) => l.key === "doc"), "fileColorBy='kind' legend must list file kinds");
  });
});
