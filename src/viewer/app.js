/**
 * Zero-dependency ESM entrypoint for `plexer viz`.
 * Coordinates view builders, camera controls, Web Worker physics, and event wiring.
 */
import {
  el,
  state,
  sidecarState,
  KIND_COLORS,
  FLOW_DURATION_MS,
  dirGroupOf,
  colorForDir,
  matchesScope,
  applyLegendFilter,
  parseSpanRange,
  computeGraphCycles,
  getUnobstructedViewportBounds,
  setCameraTarget,
  toggleSet,
  registerDrawScheduler,
  requestDraw,
  createSoABuffers,
  syncSoAPositionsFromNodes,
} from "./state.js";
import {
  indexWiringGraph,
  applyCodeGraphDelta,
  fetchOrReadEmbeddedGraphs,
  connectSseUpdates,
} from "./transport.js";
import {
  buildSpatialQuadtree,
  populateSpatialGrid,
  screenToWorld,
  hitTestNode,
  hitTestClusterHeader,
  rebuildPhysicsClusters,
  stepPhysics,
  rebuildClusterHulls,
  updateClusterHullsFast,
  snapshotLayoutToCache,
  runWarmLayout,
  restoreOrComputeLayout,
} from "./spatial.js";
import { createLayoutWorkerClient } from "./layout-worker.js";
import {
  assignLabelZoomThresholds,
  buildBundledEdges,
  invalidateFocusCache,
  syncNodeVisualTargets,
} from "./lod.js";
import { drawCanvas, initOptionalWebGL2Pass } from "./renderer.js";
import {
  registerOutlineNavigation,
  toggleOutlineSidebar,
  renderOutlineView,
  hydrateOutlineDirEl,
  hydrateOutlineFileEl,
  renderQuickFilterPopover,
  updateSearchMatches,
  cycleSearchMatch,
} from "./outline.js";
import {
  registerInspectorViewActions,
  fitToScreen,
  centerOnNode,
  ensureNodeComfortableInView,
  focusClusterByKey,
  clearShortestPath,
  traceShortestPathTo,
  fetchAndRenderSource,
  closeInspector,
  openInspector,
  focusInSymbolsView,
  renderLegend,
  syncUrlHash,
  applyUrlHash,
  jumpToNodeId,
} from "./inspector.js";
import {
  registerTreemapSelectHandler,
  ensureTreemapLoaded,
  renderNativeTreemap,
} from "./treemap.js";
import {
  registerSidecarLoadGraphsHandler,
  renderWorkspaceSelectOptions,
  initSidecarIntegration,
  openSidecarFileAt,
  buildSidecarContextBundle,
} from "./sidecar.js";

const layoutWorkerClient = typeof Worker !== "undefined" ? createLayoutWorkerClient() : null;

export function buildModulesView() {
  const cg = state.codeGraph;
  if (!cg?.nodes?.length) {
    return { nodes: [], edges: [], legend: [], empty: "No wiring graph found — run `plexer build` first." };
  }
  const allMatchingFiles = cg.nodes.filter((n) => n.kind === "file" && matchesScope(n.path));
  const { legend, filtered: fileNodes } = applyLegendFilter(allMatchingFiles, (f) => dirGroupOf(f.path), colorForDir, 10);
  const allowedFiles = new Set(fileNodes.map((n) => n.path));
  const edgeWeights = new Map();

  for (const e of cg.edges ?? []) {
    const srcNode = state.wiringById.get(e.source);
    const tgtNode = state.wiringById.get(e.target);
    const srcFile = srcNode?.path;
    const tgtFile = tgtNode?.path;
    if (!srcFile || !tgtFile || srcFile === tgtFile) continue;
    if (!allowedFiles.has(srcFile) || !allowedFiles.has(tgtFile)) continue;
    const key = `${srcFile}→${tgtFile}`;
    const prev = edgeWeights.get(key) ?? { source: srcFile, target: tgtFile, weight: 0, relations: new Set() };
    prev.weight++;
    prev.relations.add(e.relation);
    edgeWeights.set(key, prev);
  }

  const deg = new Map();
  for (const e of edgeWeights.values()) {
    deg.set(e.source, (deg.get(e.source) ?? 0) + e.weight);
    deg.set(e.target, (deg.get(e.target) ?? 0) + e.weight);
  }

  const nodes = fileNodes.map((f) => {
    const group = dirGroupOf(f.path);
    const symCount = (state.fileSymbols.get(f.path) ?? []).length;
    const d = deg.get(f.path) ?? 0;
    return {
      id: f.id,
      label: f.name,
      sublabel: group,
      dirGroup: group,
      fileGroup: f.path,
      kind: "file",
      path: f.path,
      span: f.span,
      color: colorForDir(group),
      radius: Math.max(7, Math.min(22, 6 + Math.sqrt(symCount * 1.5 + d * 0.6))),
      degree: d,
      symCount,
      raw: f,
    };
  });

  const edges = [...edgeWeights.values()].map((e) => ({
    source: e.source,
    target: e.target,
    weight: e.weight,
    relation: [...e.relations].join(", "),
  }));

  return { nodes, edges, legend, empty: nodes.length === 0 ? "No files match the current filter." : null };
}

export function buildSymbolsView() {
  const cg = state.codeGraph;
  if (!cg?.nodes?.length) {
    return { nodes: [], edges: [], legend: [], empty: "No wiring graph found — run `plexer build` first." };
  }
  const baseSyms = cg.nodes.filter((n) => n.kind !== "file" && matchesScope(n.path));
  const { legend, filtered: allSyms } = applyLegendFilter(baseSyms, (n) => n.kind, (k) => KIND_COLORS[k] ?? "#546fff");
  const symSet = new Set(allSyms.map((n) => n.id));

  const deg = new Map();
  const edges = [];
  for (const e of cg.edges ?? []) {
    if (!symSet.has(e.source) || !symSet.has(e.target) || e.source === e.target) continue;
    deg.set(e.source, (deg.get(e.source) ?? 0) + 1);
    deg.set(e.target, (deg.get(e.target) ?? 0) + 1);
    edges.push({ source: e.source, target: e.target, weight: 1, relation: e.relation });
  }

  const nodes = allSyms.map((s) => {
    const d = deg.get(s.id) ?? 0;
    const dirGroup = dirGroupOf(s.path);
    const range = parseSpanRange(s.span);
    return {
      id: s.id,
      label: s.name,
      sublabel: s.path.split("/").pop(),
      dirGroup,
      fileGroup: s.path,
      kind: s.kind,
      path: s.path,
      span: s.span,
      startLine: range?.start ?? null,
      endLine: range?.end ?? null,
      color: KIND_COLORS[s.kind] ?? "#546fff",
      radius: Math.max(5.5, Math.min(18, 5 + Math.sqrt(d * 1.4))),
      degree: d,
      raw: s,
    };
  });

  return { nodes, edges, legend, empty: nodes.length === 0 ? "No symbols match the current filter." : null };
}

export function buildContextView() {
  const g = state.contextGraph;
  if (!g?.nodes?.length) {
    return { nodes: [], edges: [], legend: [], empty: g?.meta?.emptyNote ?? "No context / blast nodes to display." };
  }
  const baseNodes = g.nodes;
  const { legend, filtered: rawNodes } = applyLegendFilter(baseNodes, (n) => n.type ?? "concept", (k) => KIND_COLORS[k] ?? "#546fff");
  const ids = new Set(rawNodes.map((n) => n.id ?? n.slug));

  const edges = (g.edges ?? [])
    .filter((e) => ids.has(e.source) && ids.has(e.target))
    .map((e) => ({
      source: e.source,
      target: e.target,
      weight: 1,
      relation: e.relation,
      description: e.description,
    }));

  const deg = new Map();
  for (const e of edges) {
    deg.set(e.source, (deg.get(e.source) ?? 0) + 1);
    deg.set(e.target, (deg.get(e.target) ?? 0) + 1);
  }

  const nodes = rawNodes.map((n) => {
    const id = n.id ?? n.slug;
    const kind = n.type ?? "concept";
    const d = deg.get(id) ?? 0;
    const firstSource = n.sources?.[0]?.path ?? n.sources?.[0] ?? "";
    const cleanPath = n.relFile || n.file || (typeof firstSource === "string" ? firstSource.split(" · ")[0].split(":")[0] : "");
    return {
      id,
      label: n.name ?? id,
      sublabel: kind,
      dirGroup: kind,
      fileGroup: cleanPath || kind,
      kind,
      path: cleanPath,
      span: "",
      color: KIND_COLORS[kind] ?? "#546fff",
      radius: Math.max(9, Math.min(22, 9 + Math.sqrt(d * 2))),
      degree: d,
      raw: n,
    };
  });

  return { nodes, edges, legend, empty: nodes.length === 0 ? "No nodes match filter." : null };
}

function snapshotPreviousNodePositions() {
  const prevPosById = new Map();
  const prevFileAcc = new Map();
  const prevDirAcc = new Map();
  for (let i = 0; i < state.nodes.length; i++) {
    const old = state.nodes[i];
    if (!Number.isFinite(old.x) || !Number.isFinite(old.y)) continue;
    prevPosById.set(old.id, old);
    if (old.fileGroup) {
      const fa = prevFileAcc.get(old.fileGroup) ?? { sx: 0, sy: 0, count: 0 };
      fa.sx += old.x;
      fa.sy += old.y;
      fa.count++;
      prevFileAcc.set(old.fileGroup, fa);
    }
    if (old.dirGroup) {
      const da = prevDirAcc.get(old.dirGroup) ?? { sx: 0, sy: 0, count: 0 };
      da.sx += old.x;
      da.sy += old.y;
      da.count++;
      prevDirAcc.set(old.dirGroup, da);
    }
  }
  return { prevPosById, prevFileAcc, prevDirAcc };
}

function seedAnimatedNodeMorphPositions(prevPosById, prevFileAcc, prevDirAcc) {
  if (state.hullGroups.length <= 250) rebuildClusterHulls();
  for (let i = 0; i < state.nodes.length; i++) {
    const n = state.nodes[i];
    n.targetX = n.x;
    n.targetY = n.y;
    const same = prevPosById.get(n.id);
    const fAcc = n.fileGroup ? prevFileAcc.get(n.fileGroup) : null;
    const dAcc = n.dirGroup ? prevDirAcc.get(n.dirGroup) : null;

    if (same) {
      n.x = same.x;
      n.y = same.y;
      n.renderAlpha = same.renderAlpha ?? 0.9;
      n.labelAlpha = same.labelAlpha ?? 0;
      n.focusMix = same.focusMix ?? 0;
    } else if (fAcc && fAcc.count > 0) {
      const fx = fAcc.sx / fAcc.count;
      const fy = fAcc.sy / fAcc.count;
      n.x = fx + (n.targetX - fx) * 0.14;
      n.y = fy + (n.targetY - fy) * 0.14;
      n.renderAlpha = 0.08;
      n.labelAlpha = 0;
      n.focusMix = 0;
    } else if (dAcc && dAcc.count > 0) {
      const dx = dAcc.sx / dAcc.count;
      const dy = dAcc.sy / dAcc.count;
      n.x = dx * 0.65 + n.targetX * 0.35;
      n.y = dy * 0.65 + n.targetY * 0.35;
      n.renderAlpha = 0.04;
      n.labelAlpha = 0;
      n.focusMix = 0;
    } else {
      n.x = n.targetX * 0.86;
      n.y = n.targetY * 0.86;
      n.renderAlpha = 0.0;
      n.labelAlpha = 0;
      n.focusMix = 0;
    }
  }
  syncSoAPositionsFromNodes();
  if (state.hullGroups.length <= 250) updateClusterHullsFast();
  state.hullsDirty = false;
  state.isMorphingPositions = true;
  state.channelsAreNeutral = false;
  buildSpatialQuadtree(state.nodes);
  fitToScreen(true);
  requestDraw(false);
}

function preservePositionsOnLiveReload(prevPosById) {
  let needsLayout = false;
  for (const n of state.nodes) {
    const prev = prevPosById.get(n.id);
    if (prev) {
      n.x = prev.x;
      n.y = prev.y;
      n.anchorX = prev.anchorX ?? prev.x;
      n.anchorY = prev.anchorY ?? prev.y;
      n.homeOffsetX = prev.homeOffsetX ?? 0;
      n.homeOffsetY = prev.homeOffsetY ?? 0;
      n.clusterRadius = prev.clusterRadius ?? 32;
      n.dirRadius = prev.dirRadius ?? 48;
      n.vx = 0;
      n.vy = 0;
      n.renderAlpha = prev.renderAlpha;
      n.labelAlpha = prev.labelAlpha;
      n.focusMix = prev.focusMix;
    } else {
      needsLayout = true;
    }
  }
  syncSoAPositionsFromNodes();
  if (needsLayout) {
    runWarmLayout(layoutWorkerClient);
  } else {
    rebuildPhysicsClusters();
  }
  state.hullsDirty = true;
  buildSpatialQuadtree(state.nodes);
  syncNodeVisualTargets(false);
  requestDraw(false);
}

export function rebuildActiveView(resetLayout = true, forceRelayout = false) {
  clearShortestPath();
  clearTimeout(state.hoverTimer);
  state.hoveredId = null;
  state.activeHoverId = null;
  state.hoveredClusterKey = null;
  invalidateFocusCache();

  const isTreemap = state.activeTab === "treemap";
  document.body.classList.toggle("treemap-active", isTreemap);
  if (isTreemap) {
    el.canvasStage.classList.add("hidden");
    el.canvasHud?.classList.add("hidden");
    el.zoomHud?.classList.add("hidden");
    el.outlineSidebar?.classList.add("collapsed");
    el.treemapStage?.classList.remove("hidden");
    ensureTreemapLoaded(forceRelayout);
    return;
  }

  el.outlineSidebar?.classList.toggle("collapsed", !state.outlineOpen);
  el.treemapStage?.classList.add("hidden");
  el.canvasStage.classList.remove("hidden");
  el.canvasHud?.classList.remove("hidden");
  el.zoomHud?.classList.remove("hidden");

  const { prevPosById, prevFileAcc, prevDirAcc } = snapshotPreviousNodePositions();

  const built =
    state.activeTab === "modules"
      ? buildModulesView()
      : state.activeTab === "symbols"
        ? buildSymbolsView()
        : buildContextView();

  state.nodes = built.nodes;
  state.edges = built.edges;
  state.legend = built.legend;
  state.nodeById = new Map(built.nodes.map((n) => [n.id, n]));
  state.adjIn = new Map();
  state.adjOut = new Map();
  state.bundledEdges = [];
  state.channelsAreNeutral = true;

  assignLabelZoomThresholds(state.nodes);

  for (const e of built.edges) {
    e.sourceNode = state.nodeById.get(e.source) ?? null;
    e.targetNode = state.nodeById.get(e.target) ?? null;
    e.edgeKey = `${e.source}→${e.target}`;

    const outSet = state.adjOut.get(e.source) ?? new Set();
    outSet.add(e.target);
    state.adjOut.set(e.source, outSet);

    const inSet = state.adjIn.get(e.target) ?? new Set();
    inSet.add(e.source);
    state.adjIn.set(e.target, inSet);
  }
  for (const e of built.edges) {
    e.isBidirectional = Boolean(state.adjOut.get(e.target)?.has(e.source));
  }

  createSoABuffers(state.nodes, state.edges);
  computeGraphCycles();
  updateSearchMatches();

  if (built.empty) {
    el.canvasEmpty.textContent = built.empty;
    el.canvasEmpty.classList.remove("hidden");
  } else {
    el.canvasEmpty.classList.add("hidden");
  }

  el.hudStats.textContent = `${built.nodes.length} nodes · ${built.edges.length} edges`;
  renderLegend();

  if (resetLayout) {
    restoreOrComputeLayout(forceRelayout, layoutWorkerClient);
    buildBundledEdges();
    const shouldAnimate = state.hasInitialLoad && prevPosById.size > 0 && state.nodes.length <= 2500;
    state.hasInitialLoad = true;
    if (shouldAnimate) {
      seedAnimatedNodeMorphPositions(prevPosById, prevFileAcc, prevDirAcc);
    } else {
      state.hullsDirty = true;
      buildSpatialQuadtree(state.nodes);
      fitToScreen(false);
      syncNodeVisualTargets(true);
      requestDraw(false);
    }
  } else {
    buildBundledEdges();
    preservePositionsOnLiveReload(prevPosById);
  }
}

export function setActiveTab(tab, pushHistory = false) {
  if (tab === "outline") {
    toggleOutlineSidebar(true);
    return;
  }
  if (state.activeTab !== tab) {
    state.legendFilter = null;
  }
  state.activeTab = tab;
  for (const btn of el.tabs.querySelectorAll(".tab")) {
    btn.classList.toggle("active", btn.dataset.tab === tab);
  }
  rebuildActiveView(true);
  syncUrlHash(pushHistory);
}

function tick(now = performance.now()) {
  state.rafId = 0;
  const dt = state.lastFrameTime ? Math.min(50, Math.max(4, now - state.lastFrameTime)) : 16;
  state.lastFrameTime = now;

  const movingPhysics = stepPhysics();
  const movingTransitions = syncNodeVisualTargets(false, dt);
  drawCanvas();

  if (movingPhysics || movingTransitions) {
    state.rafId = requestAnimationFrame(tick);
  } else {
    state.lastFrameTime = 0;
  }
}

registerDrawScheduler(() => {
  if (!state.rafId) {
    state.rafId = requestAnimationFrame(tick);
  }
});

registerOutlineNavigation({ openInspector, centerOnNode });
registerInspectorViewActions({ setActiveTab, rebuildActiveView });
registerTreemapSelectHandler((path) => {
  if (path && state.wiringById.has(path)) {
    openInspector(path, false, true);
  }
});

function zoomToScale(nextK) {
  const rect = el.canvas.getBoundingClientRect();
  const bounds = getUnobstructedViewportBounds(rect);
  const mx = bounds.centerX;
  const my = bounds.centerY;
  const baseK = state.camTarget.active ? state.camTarget.k : state.cam.k;
  const baseX = state.camTarget.active ? state.camTarget.x : state.cam.x;
  const baseY = state.camTarget.active ? state.camTarget.y : state.cam.y;
  const clampedK = Math.min(5, Math.max(0.08, nextK));
  const tx = mx - ((mx - baseX) / baseK) * clampedK;
  const ty = my - ((my - baseY) / baseK) * clampedK;
  setCameraTarget(tx, ty, clampedK, true);
}

function zoomByFactor(factor) {
  const baseK = state.camTarget.active ? state.camTarget.k : state.cam.k;
  zoomToScale(baseK * factor);
}

function resetZoomTo100() {
  zoomToScale(1.0);
}

function handleCollapseAllOutlineFiles() {
  const files = (state.codeGraph?.nodes ?? []).filter((n) => n.kind === "file");
  let anyExpandedFile = false;
  for (const f of files) {
    const hasSyms = (state.fileSymbols.get(f.path) ?? []).length > 0;
    if (hasSyms && !state.collapsedDirs.has(dirGroupOf(f.path)) && !state.collapsedFiles.has(f.id)) {
      anyExpandedFile = true;
      break;
    }
  }
  for (const f of files) {
    state.collapsedFiles.add(f.id);
    if (!anyExpandedFile) state.collapsedDirs.add(dirGroupOf(f.path));
  }
  renderOutlineView(true);
}

function handleQuickFilterPopoverMouseDown(ev) {
  const chip = ev.target.closest("[data-qf-token]");
  if (chip) {
    ev.preventDefault();
    const tok = chip.dataset.qfToken;
    const prefix = tok.split(":")[0].toLowerCase() + ":";
    const next = el.searchInput.value.trim().split(/\s+/).filter((p) => p && !p.toLowerCase().startsWith(prefix));
    next.push(tok);
    el.searchInput.value = next.join(" ") + " ";
    state.search = el.searchInput.value.trim();
    updateSearchMatches();
    syncUrlHash(false);
    el.searchInput.focus();
    return;
  }
  const hit = ev.target.closest("[data-qf-jump]");
  if (!hit) return;
  ev.preventDefault();
  el.quickFilterPopover.classList.add("hidden");
  el.searchInput.blur();
  jumpToNodeId(hit.dataset.qfJump, true);
}

function handleSearchInputKeyDown(ev) {
  if (ev.key === "Enter") {
    ev.preventDefault();
    if (state.quickFilterHitIndex >= 0 && state.searchMatches[state.quickFilterHitIndex]) {
      const hit = state.searchMatches[state.quickFilterHitIndex];
      el.quickFilterPopover?.classList.add("hidden");
      el.searchInput.blur();
      jumpToNodeId(hit.id, true);
      return;
    }
    cycleSearchMatch(ev.shiftKey ? -1 : 1);
    return;
  }
  if (ev.key === "ArrowDown" || ev.key === "ArrowUp") {
    ev.preventDefault();
    const step = ev.key === "ArrowDown" ? 1 : -1;
    if (state.searchMatches.length > 0 && !el.quickFilterPopover?.classList.contains("hidden")) {
      const maxHits = Math.min(8, state.searchMatches.length);
      state.quickFilterHitIndex = (state.quickFilterHitIndex + step + maxHits) % maxHits;
      renderQuickFilterPopover();
    } else {
      cycleSearchMatch(step);
    }
    return;
  }
  if (ev.key !== "Escape") return;
  if (el.searchInput.value) {
    el.searchInput.value = "";
    state.search = "";
    updateSearchMatches();
    syncUrlHash(false);
  }
  el.quickFilterPopover?.classList.add("hidden");
  el.searchInput.blur();
}

function wireOutlineAndSearchEvents() {
  el.tabs.addEventListener("click", (ev) => {
    const btn = ev.target.closest(".tab");
    if (btn) setActiveTab(btn.dataset.tab, true);
  });
  el.outlineToggleBtn?.addEventListener("click", () => toggleOutlineSidebar());
  el.outlineClose?.addEventListener("click", () => toggleOutlineSidebar(false));
  el.outlineExpandAll?.addEventListener("click", () => {
    state.collapsedDirs.clear();
    state.collapsedFiles.clear();
    renderOutlineView(true);
  });
  el.outlineCollapseAll?.addEventListener("click", handleCollapseAllOutlineFiles);

  let searchTimer = 0;
  el.searchInput.addEventListener("input", () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      state.search = el.searchInput.value.trim();
      updateSearchMatches();
      syncUrlHash(false);
    }, 45);
  });
  el.searchInput.addEventListener("focus", () => renderQuickFilterPopover());
  el.searchInput.addEventListener("blur", () => {
    setTimeout(() => { if (document.activeElement !== el.searchInput) el.quickFilterPopover?.classList.add("hidden"); }, 150);
  });
  el.quickFilterPopover?.addEventListener("mousedown", handleQuickFilterPopoverMouseDown);
  el.searchInput.addEventListener("keydown", handleSearchInputKeyDown);
}

function wireToolbarAndInspectorEvents() {
  el.workspaceSelect?.addEventListener("change", () => {
    sidecarState.pinnedWs = el.workspaceSelect.value;
    sidecarState.treemapLoadedKey = "";
    sidecarState.lastRev = "";
    state.scopeFilter = "";
    state.legendFilter = null;
    state.sourceCache.clear();
    state.layoutCache.clear();
    state.lastOutlineKey = "";
    loadGraphs(false);
  });

  el.scopeSelect.addEventListener("change", () => {
    state.scopeFilter = el.scopeSelect.value;
    rebuildActiveView(true);
    syncUrlHash(false);
  });

  el.hudLegend.addEventListener("click", (ev) => {
    const cycleBtn = ev.target.closest("[data-cycle-toggle]");
    if (cycleBtn) {
      state.highlightCycles = !state.highlightCycles;
      renderLegend();
      requestDraw();
      return;
    }
    const btn = ev.target.closest("[data-legend-key]");
    if (!btn) return;
    const key = btn.dataset.legendKey;
    state.legendFilter = state.legendFilter === key ? null : key;
    rebuildActiveView(true);
  });

  el.btnFit.addEventListener("click", () => fitToScreen(true));
  el.btnRelayout.addEventListener("click", () => rebuildActiveView(true, true));
  el.zoomInBtn?.addEventListener("click", () => zoomByFactor(1.25));
  el.zoomOutBtn?.addEventListener("click", () => zoomByFactor(0.8));
  el.zoomResetBtn?.addEventListener("click", () => resetZoomTo100());
  el.zoomFitBtn?.addEventListener("click", () => fitToScreen(true));

  el.inspClose.addEventListener("click", () => {
    clearShortestPath();
    closeInspector(true);
  });

  el.inspCopy.addEventListener("click", () => {
    navigator.clipboard?.writeText(el.inspLoc.textContent ?? "");
    el.inspCopy.textContent = "Copied!";
    setTimeout(() => (el.inspCopy.textContent = "Copy"), 1200);
  });

  el.inspFocusSymbols.addEventListener("click", () => {
    if (!state.selectedId) return;
    const wTarget = state.wiringById.has(state.selectedId)
      ? state.selectedId
      : (state.selectedRelFile && state.wiringById.has(state.selectedRelFile) ? state.selectedRelFile : null);
    if (wTarget) focusInSymbolsView(wTarget);
  });

  el.inspOpenFile?.addEventListener("click", () => {
    openSidecarFileAt(state.selectedRelFile, state.selectedSpan);
  });

  el.inspPinPrompt?.addEventListener("click", () => {
    if (!state.selectedFileUri || !window.sidecar?.ui?.addArtifactComment) return;
    const loc = el.inspLoc.textContent || state.selectedRelFile;
    const repoLabel = state.contextGraph?.meta?.repoName || "plexer";
    window.sidecar.ui.addArtifactComment({
      uri: state.selectedFileUri,
      pageTitle: `${repoLabel}:${state.selectedRelFile}`,
      selection: loc,
      comment: `Inspect \`${loc}\``,
    });
    el.inspPinPrompt.textContent = "Pinned";
    setTimeout(() => {
      if (el.inspPinPrompt) el.inspPinPrompt.textContent = "Pin";
    }, 1200);
  });

  el.inspPinBundle?.addEventListener("click", () => {
    const bundle = buildSidecarContextBundle();
    const loc = el.inspLoc.textContent || state.selectedRelFile;
    const repoLabel = state.contextGraph?.meta?.repoName || "plexer";
    if (state.selectedFileUri && window.sidecar?.ui?.addArtifactComment) {
      window.sidecar.ui.addArtifactComment({
        uri: state.selectedFileUri,
        pageTitle: `${repoLabel}:${state.selectedRelFile}`,
        selection: loc,
        comment: bundle,
      });
    } else {
      navigator.clipboard?.writeText(bundle);
    }
    el.inspPinBundle.textContent = "Context pinned";
    setTimeout(() => {
      if (el.inspPinBundle) el.inspPinBundle.textContent = "Pin context";
    }, 1400);
  });

  el.inspHops?.addEventListener("click", (ev) => {
    const btn = ev.target.closest("[data-hop]");
    if (!btn) return;
    const raw = btn.dataset.hop;
    state.hopDepth = raw === "all" ? Infinity : Number(raw) || 1;
    for (const pill of el.inspHops.querySelectorAll(".hop-pill")) {
      pill.classList.toggle("active", pill === btn);
    }
    state.flowUntil = performance.now() + FLOW_DURATION_MS;
    state.flowIntensity = 1;
    requestDraw();
  });

  el.inspPathBox?.addEventListener("click", (ev) => {
    if (ev.target.closest("[data-clear-path]")) {
      clearShortestPath();
      requestDraw();
      return;
    }
    const step = ev.target.closest("[data-jump-id]");
    if (step) jumpToNodeId(step.dataset.jumpId);
  });
}

function handleInspectorSourceClick(ev) {
  const expandBtn = ev.target.closest("[data-source-expand]");
  if (expandBtn) {
    const nodeId = expandBtn.dataset.sourceExpand;
    toggleSet(state.sourceExpanded, nodeId);
    const wNode = state.wiringById.get(nodeId);
    if (wNode) fetchAndRenderSource(wNode);
    return;
  }
  if (ev.target.closest("[data-source-collapse]")) {
    state.sourceCollapsed = !state.sourceCollapsed;
    const wNode = state.wiringById.get(state.selectedId);
    if (wNode) fetchAndRenderSource(wNode);
    return;
  }
  const copyBtn = ev.target.closest("[data-source-copy]");
  if (!copyBtn) return;
  const codeEl = el.inspSourceBox.querySelector(".insp-source-code");
  const lines = [...(codeEl?.querySelectorAll(".insp-code-line") ?? [])].map((row) => row.lastElementChild?.textContent ?? "");
  navigator.clipboard?.writeText(lines.join("\n"));
  copyBtn.textContent = "Copied!";
  setTimeout(() => (copyBtn.textContent = "Copy Code"), 1200);
}

function handleInspectorSectionsClick(ev) {
  const convBtn = ev.target.closest("[data-worker-conv]");
  if (convBtn) {
    const convId = convBtn.dataset.workerConv;
    if (convId && window.sidecar?.ui?.toggleConversation) window.sidecar.ui.toggleConversation(convId);
    return;
  }
  const issueRow = ev.target.closest("[data-issue-span]");
  if (issueRow) {
    const path = issueRow.dataset.issuePath || state.selectedRelFile;
    const span = issueRow.dataset.issueSpan || "L1";
    if (ev.target.closest("[data-open-issue-line]")) { openSidecarFileAt(path, span); return; }
    state.focusedIssue = {
      path, span,
      detector: issueRow.dataset.issueDet || "", tier: issueRow.dataset.issueTier || "",
      severity: issueRow.dataset.issueSev || "", summary: issueRow.dataset.issueSummary || "",
    };
    const r = parseSpanRange(span);
    const contextSpan = r ? `L${Math.max(1, r.start - 5)}-L${r.end + 12}` : span;
    const wNode = state.wiringById.get(state.selectedId) ?? (path ? state.wiringById.get(path) : null);
    if (wNode) fetchAndRenderSource(wNode, contextSpan);
    return;
  }
  const item = ev.target.closest("[data-jump-id]");
  if (item) jumpToNodeId(item.dataset.jumpId);
}

function handleOutlineListClick(ev) {
  const focusBtn = ev.target.closest("[data-focus-cluster]");
  if (focusBtn) { ev.stopPropagation(); focusClusterByKey(focusBtn.dataset.focusCluster); return; }
  const fileChevron = ev.target.closest("[data-toggle-file]");
  if (fileChevron) {
    ev.stopPropagation();
    const fid = fileChevron.dataset.toggleFile;
    const collapsed = toggleSet(state.collapsedFiles, fid);
    const fileWrap = fileChevron.closest(".outline-file");
    fileWrap?.classList.toggle("collapsed", collapsed);
    if (!collapsed) hydrateOutlineFileEl(fileWrap, fid);
    return;
  }
  const dirHeader = ev.target.closest("[data-toggle-dir]");
  if (dirHeader) {
    const dir = dirHeader.dataset.toggleDir;
    const collapsed = toggleSet(state.collapsedDirs, dir);
    const dirWrap = dirHeader.closest(".outline-dir");
    dirWrap?.classList.toggle("collapsed", collapsed);
    if (!collapsed) hydrateOutlineDirEl(dirWrap, dir);
    return;
  }
  const row = ev.target.closest("[data-node-id]");
  if (!row) return;
  const nodeId = row.dataset.nodeId;
  if (row.classList.contains("outline-file-row")) {
    const fileWrap = row.closest(".outline-file");
    if (fileWrap && (state.fileSymbols.get(row.dataset.filePath) ?? []).length > 0) {
      const collapsed = toggleSet(state.collapsedFiles, nodeId);
      fileWrap.classList.toggle("collapsed", collapsed);
      if (!collapsed) hydrateOutlineFileEl(fileWrap, nodeId);
    }
  }
  jumpToNodeId(nodeId, false);
}

function handleOutlineListPointerOver(ev) {
  const row = ev.target.closest("[data-node-id]");
  if (row) {
    const nid = row.dataset.nodeId;
    const canvasId = state.nodeById.has(nid) ? nid : (row.dataset.filePath && state.nodeById.has(row.dataset.filePath) ? row.dataset.filePath : null);
    const clusterKey = row.dataset.filePath ?? null;
    if (state.hoveredId !== canvasId || state.hoveredClusterKey !== clusterKey) {
      state.hoveredId = canvasId;
      state.activeHoverId = canvasId;
      state.hoveredClusterKey = clusterKey;
      requestDraw();
    }
    return;
  }
  const dirHeader = ev.target.closest("[data-toggle-dir]");
  if (dirHeader && state.hoveredClusterKey !== dirHeader.dataset.toggleDir) {
    state.hoveredId = null;
    state.activeHoverId = null;
    state.hoveredClusterKey = dirHeader.dataset.toggleDir;
    requestDraw();
  }
}

function wireInspectorSourceAndOutlineEvents() {
  el.inspSourceBox?.addEventListener("click", handleInspectorSourceClick);
  el.inspSections.addEventListener("click", handleInspectorSectionsClick);
  el.outlineList.addEventListener("click", handleOutlineListClick);
  el.outlineList.addEventListener("pointerover", handleOutlineListPointerOver);
  el.outlineList.addEventListener("pointerleave", () => {
    if (state.hoveredId || state.activeHoverId || state.hoveredClusterKey) {
      state.hoveredId = null;
      state.activeHoverId = null;
      state.hoveredClusterKey = null;
      requestDraw();
    }
  });
}

function handleCanvasPointerDragMove(ev) {
  const moved = Math.hypot(ev.clientX - state.pointerDownPos.x, ev.clientY - state.pointerDownPos.y);
  if (!state.dragMoved && moved < 4) return;
  if (!state.dragMoved) {
    state.dragMoved = true;
    state.camTarget.active = false;
    for (const n of state.nodes) {
      if (n.targetX === undefined) continue;
      n.x = n.targetX; n.y = n.targetY; n.targetX = undefined; n.targetY = undefined;
    }
    syncSoAPositionsFromNodes();
  }
  const pos = screenToWorld(ev.clientX, ev.clientY);
  const nx = pos.x + (state.dragOffset?.x ?? 0);
  const ny = pos.y + (state.dragOffset?.y ?? 0);
  state.draggingNode.x = nx;
  state.draggingNode.y = ny;
  if (state.soa && state.draggingNode._idx !== undefined) {
    state.soa.x[state.draggingNode._idx] = nx;
    state.soa.y[state.draggingNode._idx] = ny;
  }
  state.hullsDirty = true;
  populateSpatialGrid();
  state.alpha = Math.max(state.alpha, 0.25);
  requestDraw();
}

function handleCanvasPointerHover(ev) {
  const worldPos = screenToWorld(ev.clientX, ev.clientY);
  const hit = hitTestNode(ev.clientX, ev.clientY, worldPos);
  const nextHover = hit ? hit.id : null;
  const hullHit = !hit ? hitTestClusterHeader(ev.clientX, ev.clientY, worldPos) : null;
  const nextHullHover = hullHit ? hullHit.key : null;
  if (nextHover === state.hoveredId && nextHullHover === state.hoveredClusterKey) return;
  state.hoveredId = nextHover;
  state.hoveredClusterKey = nextHullHover;
  el.canvas.style.cursor = nextHover || nextHullHover ? "pointer" : "grab";
  clearTimeout(state.hoverTimer);
  if (nextHover) {
    state.hoverTimer = setTimeout(() => {
      if (state.hoveredId === nextHover && state.activeHoverId !== nextHover) { state.activeHoverId = nextHover; requestDraw(); }
    }, 65);
  } else {
    state.activeHoverId = null;
  }
  requestDraw();
}

function handleCanvasPointerUp(ev) {
  const wasDragged = state.dragMoved;
  state.dragMoved = false;
  if (state.draggingNode) {
    const clicked = state.draggingNode;
    state.draggingNode = null;
    if (wasDragged) snapshotLayoutToCache();
    else if (ev.shiftKey && state.selectedId && state.selectedId !== clicked.id) traceShortestPathTo(clicked.id);
    else { openInspector(clicked.id, true); ensureNodeComfortableInView(clicked); }
    return;
  }
  if (!state.panning) return;
  state.panning = false;
  const clickedHull = state.clickedHullHeader;
  state.clickedHullHeader = null;
  if (wasDragged) return;
  if (clickedHull) {
    focusClusterByKey(clickedHull.key);
    if (state.wiringById.has(clickedHull.key)) openInspector(clickedHull.key, true);
    return;
  }
  if (state.pathTargetId) { clearShortestPath(); requestDraw(); }
  else closeInspector(true);
}

function wireCanvasPointerEvents() {
  el.canvas.addEventListener("pointerdown", (ev) => {
    state.pointerDownPos = { x: ev.clientX, y: ev.clientY };
    state.dragMoved = false;
    state.clickedHullHeader = null;
    const worldPos = screenToWorld(ev.clientX, ev.clientY);
    const hit = hitTestNode(ev.clientX, ev.clientY, worldPos);
    if (hit) {
      state.draggingNode = hit;
      state.dragOffset = { x: hit.x - worldPos.x, y: hit.y - worldPos.y };
    } else {
      const hullHit = hitTestClusterHeader(ev.clientX, ev.clientY, worldPos);
      if (hullHit) state.clickedHullHeader = hullHit;
      state.panning = true;
      state.panStart = { x: ev.clientX, y: ev.clientY, camX: state.cam.x, camY: state.cam.y };
    }
    el.canvas.setPointerCapture(ev.pointerId);
  });
  el.canvas.addEventListener("pointermove", (ev) => {
    if (state.draggingNode) { handleCanvasPointerDragMove(ev); return; }
    if (state.panning) {
      if (!state.dragMoved && Math.hypot(ev.clientX - state.pointerDownPos.x, ev.clientY - state.pointerDownPos.y) < 3) return;
      state.dragMoved = true; state.clickedHullHeader = null; state.camTarget.active = false;
      state.cam.x = state.panStart.camX + (ev.clientX - state.panStart.x);
      state.cam.y = state.panStart.camY + (ev.clientY - state.panStart.y);
      state.camTarget.x = state.cam.x; state.camTarget.y = state.cam.y;
      requestDraw();
      return;
    }
    handleCanvasPointerHover(ev);
  });
  el.canvas.addEventListener("pointerleave", () => {
    clearTimeout(state.hoverTimer);
    if (state.hoveredId || state.activeHoverId || state.hoveredClusterKey) {
      state.hoveredId = null; state.activeHoverId = null; state.hoveredClusterKey = null;
      el.canvas.style.cursor = "grab"; requestDraw();
    }
  });
  el.canvas.addEventListener("pointerup", handleCanvasPointerUp);
  el.canvas.addEventListener("dblclick", (ev) => {
    const hit = hitTestNode(ev.clientX, ev.clientY);
    if (!hit) return;
    if (state.activeTab === "modules" || state.activeTab === "symbols") focusInSymbolsView(hit.id);
    else { openInspector(hit.id, true); centerOnNode(hit, true); }
  });
  el.canvas.addEventListener("wheel", (ev) => {
    ev.preventDefault();
    const rect = el.canvas.getBoundingClientRect();
    const mx = ev.clientX - rect.left;
    const my = ev.clientY - rect.top;
    const baseK = state.camTarget.active ? state.camTarget.k : state.cam.k;
    const baseX = state.camTarget.active ? state.camTarget.x : state.cam.x;
    const baseY = state.camTarget.active ? state.camTarget.y : state.cam.y;
    const nextK = Math.min(5, Math.max(0.08, baseK * Math.exp(-ev.deltaY * 0.0014)));
    setCameraTarget(mx - ((mx - baseX) / baseK) * nextK, my - ((my - baseY) / baseK) * nextK, nextK, true, 38);
  }, { passive: false });
}

function handleViewerEscapeShortcut() {
  if (state.pathTargetId) { clearShortestPath(); requestDraw(); }
  else if (state.selectedId) closeInspector(true);
  else if (state.search) { state.search = ""; el.searchInput.value = ""; updateSearchMatches(); syncUrlHash(false); }
  else if (state.highlightCycles) { state.highlightCycles = false; renderLegend(); requestDraw(); }
  else if (state.legendFilter) { state.legendFilter = null; rebuildActiveView(true); }
}

function wireGlobalWindowAndKeyboardEvents() {
  window.addEventListener("resize", () => (state.activeTab === "treemap" ? renderNativeTreemap() : requestDraw()));
  window.addEventListener("popstate", () => applyUrlHash());
  window.addEventListener("keydown", (ev) => {
    if ((ev.metaKey || ev.ctrlKey) && ev.key.toLowerCase() === "k") {
      ev.preventDefault(); el.searchInput.focus(); el.searchInput.select(); renderQuickFilterPopover(); return;
    }
    if (ev.target === el.searchInput || ev.target === el.scopeSelect || ev.target === el.workspaceSelect) return;
    if (ev.key === "/") { ev.preventDefault(); el.searchInput.focus(); el.searchInput.select(); renderQuickFilterPopover(); }
    else if (ev.key === "[" || ev.key === "o" || ev.key === "O") { ev.preventDefault(); toggleOutlineSidebar(); }
    else if (ev.key === "Escape") handleViewerEscapeShortcut();
    else if (ev.key === "f" || ev.key === "F") fitToScreen(true);
    else if (ev.key === "r" || ev.key === "R") rebuildActiveView(true, true);
    else if (ev.key === "0") resetZoomTo100();
    else if (ev.key === "=" || ev.key === "+") zoomByFactor(1.25);
    else if (ev.key === "-" || ev.key === "_") zoomByFactor(0.8);
    else if (ev.key >= "1" && ev.key <= "4") {
      const targetTab = ["modules", "symbols", "context", "treemap"][Number(ev.key) - 1];
      const btn = el.tabs.querySelector(`[data-tab="${targetTab}"]`);
      if (btn && !btn.classList.contains("hidden")) setActiveTab(targetTab, true);
    }
  });
}

export function wireEvents() {
  initOptionalWebGL2Pass();
  wireOutlineAndSearchEvents();
  wireToolbarAndInspectorEvents();
  wireInspectorSourceAndOutlineEvents();
  wireCanvasPointerEvents();
  wireGlobalWindowAndKeyboardEvents();
}

function syncLoadedGraphTabVisibility(meta) {
  const hasContextNodes = (state.contextGraph?.nodes?.length ?? 0) > 0 || meta.defaultTab === "context";
  const hasCodeNodes = (state.codeGraph?.nodes?.length ?? 0) > 0;
  const allowedTabs = Array.isArray(meta.tabs) ? new Set(meta.tabs) : null;

  const showModulesTab = hasCodeNodes && (!allowedTabs || allowedTabs.has("code") || allowedTabs.has("modules"));
  const showSymbolsTab = hasCodeNodes && (!allowedTabs || allowedTabs.has("code") || allowedTabs.has("symbols"));
  const showOutline = hasCodeNodes && (!allowedTabs || allowedTabs.has("outline") || allowedTabs.has("code"));
  const showContextTab = (hasContextNodes || !hasCodeNodes || sidecarState.active) && (!allowedTabs || allowedTabs.has("context"));
  const isEmbeddedExport = Boolean(window.__PLEXER_DATA__);
  const hasEmbeddedTreemap = Boolean(window.__PLEXER_DATA__?.treemapData);
  const showTreemapTab = hasCodeNodes && (isEmbeddedExport ? hasEmbeddedTreemap : (!allowedTabs || allowedTabs.has("treemap") || allowedTabs.has("code")));

  el.tabModules?.classList.toggle("hidden", !showModulesTab);
  el.tabSymbols?.classList.toggle("hidden", !showSymbolsTab);
  el.tabContext?.classList.toggle("hidden", !showContextTab);
  el.tabTreemap?.classList.toggle("hidden", !showTreemapTab);
  el.outlineToggleBtn?.classList.toggle("hidden", !showOutline);
  toggleOutlineSidebar(showOutline ? state.outlineOpen : false);
  return { showModulesTab, showSymbolsTab, showContextTab, showCodeTabs: showModulesTab || showSymbolsTab, showOutline };
}

function applyInitialGraphTab(meta, flags) {
  if (applyUrlHash()) return;
  const { showModulesTab, showSymbolsTab, showContextTab, showCodeTabs, showOutline } = flags;
  if ((!showCodeTabs || meta.defaultTab === "context") && showContextTab) {
    setActiveTab("context", false);
  } else if (showModulesTab) {
    setActiveTab("modules", false);
  } else if (showSymbolsTab) {
    setActiveTab("symbols", false);
  } else if (showOutline) {
    renderOutlineView(false);
    rebuildActiveView(true);
  }
}

export async function loadGraphs(isReload = false) {
  await fetchOrReadEmbeddedGraphs();
  const meta = state.contextGraph?.meta ?? {};
  el.repoName.textContent = meta.repoName ?? "repository";
  el.repoSubtitle.textContent = meta.subtitle ?? "";
  if (meta.repoName) document.title = `${meta.repoName} — plexer viz`;
  if (sidecarState.active && sidecarState.workspaces.length >= 2) {
    renderWorkspaceSelectOptions(sidecarState.workspaces);
  }
  indexWiringGraph(state.codeGraph);
  const tabFlags = syncLoadedGraphTabVisibility(meta);

  if (isReload) {
    state.sourceCache.clear();
    state.layoutCache.clear();
    state.lastOutlineKey = "";
    sidecarState.treemapLoadedKey = "";
    rebuildActiveView(false);
    if (state.selectedId) openInspector(state.selectedId, false, false);
    return;
  }
  applyInitialGraphTab(meta, tabFlags);
}

registerSidecarLoadGraphsHandler(loadGraphs);

wireEvents();
if (sidecarState.active) {
  initSidecarIntegration().then(() => loadGraphs(false));
} else {
  loadGraphs(false);
}

connectSseUpdates(
  async (delta) => {
    if (delta?.healthChanged) {
      try {
        const res = await fetch("/api/health");
        if (res.ok) state.health = await res.json();
      } catch { /* ignore */ }
    }
    if (applyCodeGraphDelta(delta)) {
      state.sourceCache.clear();
      state.layoutCache.clear();
      state.outlineCachedGraph = null;
      state.outlineCachedNodes = null;
      state.lastOutlineKey = "";
      sidecarState.treemapLoadedKey = "";
      rebuildActiveView(false);
      if (state.activeTab === "treemap") ensureTreemapLoaded(true);
      if (state.selectedId) openInspector(state.selectedId, false, false);
    } else {
      loadGraphs(true);
    }
  },
  () => loadGraphs(true)
);
