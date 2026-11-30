/**
 * Zero-dependency ESM entrypoint for `plexer viz`.
 * Coordinates view builders, camera & input controls, theme & HUD wiring,
 * and resilient live reload updates.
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
  requestOverlayDraw,
  getCanvasRect,
  refreshCanvasRect,
  createSoABuffers,
  syncSoAPositionsFromNodes,
  prefersReducedMotion,
} from "./state.js";
import {
  indexWiringGraph,
  applyCodeGraphDelta,
  fetchOrReadEmbeddedGraphs,
  connectSseUpdates,
} from "./transport.js";
import {
  buildSpatialQuadtree,
  screenToWorld,
  hitTestNode,
  hitTestClusterHeader,
  hitTestClusterContainer,
  clampNodeToContainer,
  stepPhysics,
  rebuildClusterHulls,
  updateClusterHullsFast,
  snapshotLayoutToCache,
  runWarmLayout,
  restoreOrComputeLayout,
} from "./spatial.js";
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
  expandOutlineDirCap,
  expandOutlineFileCap,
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
  clearFocusedCluster,
  renderCanvasBreadcrumbs,
  clearShortestPath,
  traceShortestPathTo,
  renderTracePickerResults,
  fetchAndRenderSource,
  closeInspector,
  openInspector,
  focusInSymbolsView,
  expandInspectorEdgeSection,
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
  resetWorkspaceScopedState,
  initSidecarIntegration,
  openSidecarFileAt,
  buildSidecarContextBundle,
} from "./sidecar.js";

const THEME_STORAGE_KEY = "plexer-viz-theme";

function applyStandaloneTheme(mode) {
  const isLight = mode === "light";
  document.documentElement.classList.toggle("theme-light", isLight);
  if (el.btnTheme) {
    el.btnTheme.textContent = isLight ? "☾" : "☀";
    el.btnTheme.title = isLight ? "Switch to dark theme" : "Switch to light theme";
  }
  requestDraw();
}

function initStandaloneTheme() {
  if (sidecarState.active) return;
  let saved = "";
  try { saved = localStorage.getItem(THEME_STORAGE_KEY) || ""; } catch { /* ignore */ }
  applyStandaloneTheme(saved === "light" ? "light" : "dark");
}

function toggleColorTheme() {
  const root = document.documentElement;
  const currentlyLight = root.classList.contains("theme-light") || root.classList.contains("sidecar-light");
  const nextLight = !currentlyLight;
  if (sidecarState.active) {
    root.classList.toggle("sidecar-light", nextLight);
    if (el.btnTheme) el.btnTheme.textContent = nextLight ? "☾" : "☀";
    requestDraw();
    return;
  }
  try { localStorage.setItem(THEME_STORAGE_KEY, nextLight ? "light" : "dark"); } catch { /* ignore */ }
  applyStandaloneTheme(nextLight ? "light" : "dark");
}

function syncTopbarHeightVar() {
  if (!el.topbar) return;
  const rect = el.topbar.getBoundingClientRect();
  if (rect.height > 0) {
    document.documentElement.style.setProperty("--topbar-h", `${Math.ceil(rect.bottom)}px`);
  }
}

function updateSseConnectionBadge(status) {
  if (!el.hudConn) return;
  if (status === "connected") {
    el.hudConn.classList.add("hidden");
    el.hudConn.classList.remove("is-error");
    el.hudConn.textContent = "";
    return;
  }
  el.hudConn.textContent = status === "reconnecting" ? "Reconnecting…" : "Disconnected";
  el.hudConn.classList.toggle("is-error", status !== "reconnecting");
  el.hudConn.classList.remove("hidden");
}

export function buildModulesView() {
  const cg = state.codeGraph;
  if (!cg?.nodes?.length) {
    const emptyMsg = state.loadError
      ? `${state.loadError}. Check the plexer viz server and reload.`
      : "No wiring graph found — run `plexer build` first.";
    return { nodes: [], edges: [], legend: [], empty: emptyMsg };
  }
  const allMatchingFiles = cg.nodes.filter((n) => n.kind === "file" && matchesScope(n.path));
  const { legend, filtered: fileNodes } = applyLegendFilter(allMatchingFiles, (f) => dirGroupOf(f.path), colorForDir, 12);
  const allowedFiles = new Set(fileNodes.map((n) => n.path));
  const fileIdByPath = new Map(fileNodes.map((n) => [n.path, n.id]));
  const edgeWeights = new Map();

  for (const e of cg.edges ?? []) {
    const srcNode = state.wiringById.get(e.source);
    const tgtNode = state.wiringById.get(e.target);
    const srcFile = srcNode?.path;
    const tgtFile = tgtNode?.path;
    if (!srcFile || !tgtFile || srcFile === tgtFile) continue;
    if (!allowedFiles.has(srcFile) || !allowedFiles.has(tgtFile)) continue;
    const srcId = fileIdByPath.get(srcFile) ?? srcFile;
    const tgtId = fileIdByPath.get(tgtFile) ?? tgtFile;
    const key = `${srcId}→${tgtId}`;
    const prev = edgeWeights.get(key) ?? { source: srcId, target: tgtId, weight: 0, relations: new Set() };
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
    const d = deg.get(f.id) ?? 0;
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
    const emptyMsg = state.loadError
      ? `${state.loadError}. Check the plexer viz server and reload.`
      : "No wiring graph found — run `plexer build` first.";
    return { nodes: [], edges: [], legend: [], empty: emptyMsg };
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
  rebuildClusterHulls();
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
  updateClusterHullsFast();
  state.hullsDirty = false;
  state.isMorphingPositions = true;
  state.channelsAreNeutral = false;
  buildSpatialQuadtree(state.nodes);
  fitToScreen(true);
  requestDraw(false);
}

function preservePositionsOnLiveReload(prevPosById) {
  let needsLayout = !state.clusterTree || state.clusterContainers.length === 0;
  for (const n of state.nodes) {
    const prev = prevPosById.get(n.id);
    if (prev) {
      n.x = prev.x;
      n.y = prev.y;
      n.containerKey = prev.containerKey ?? null;
      n.containerCx = prev.containerCx;
      n.containerCy = prev.containerCy;
      n.containerR = prev.containerR;
      n._containers = prev._containers ?? [];
      n.renderAlpha = prev.renderAlpha;
      n.labelAlpha = prev.labelAlpha;
      n.focusMix = prev.focusMix;
    } else {
      needsLayout = true;
    }
  }
  syncSoAPositionsFromNodes();
  if (needsLayout) {
    runWarmLayout();
  } else {
    for (let i = 0; i < state.clusterContainers.length; i++) {
      state.clusterContainers[i].members = [];
      state.clusterContainers[i].memberIds = new Set();
    }
    for (let i = 0; i < state.nodes.length; i++) {
      const n = state.nodes[i];
      const c = n.containerKey ? state.clusterContainerByKey.get(n.containerKey) : null;
      const ancestors = [];
      let anc = c;
      while (anc) {
        ancestors.push(anc);
        anc.members.push(n);
        anc.memberIds.add(n.id);
        anc.memberCount = anc.members.length;
        anc = anc.parent;
      }
      n._containers = ancestors;
    }
  }
  state.hullsDirty = true;
  buildSpatialQuadtree(state.nodes);
  syncNodeVisualTargets(false);
  requestDraw(false);
}

export function rebuildActiveView(resetLayout = true, forceRelayout = false) {
  clearShortestPath();
  clearFocusedCluster();
  state.hoveredId = null;
  state.hoveredClusterKey = null;
  invalidateFocusCache();

  const isTreemap = state.activeTab === "treemap";
  document.body.classList.toggle("treemap-active", isTreemap);
  el.inspControlsRow?.classList.toggle("hidden", isTreemap);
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
  document.body.classList.toggle("outline-open", state.outlineOpen);
  el.treemapStage?.classList.add("hidden");
  el.canvasStage.classList.remove("hidden");
  el.canvasHud?.classList.remove("hidden");
  el.zoomHud?.classList.remove("hidden");
  refreshCanvasRect();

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

  if (state.activeTab === "context" && state.selectedId && !state.nodeById.has(state.selectedId)) {
    closeInspector(false);
  }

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

  el.hudStats.textContent = `${built.nodes.length.toLocaleString()} nodes · ${built.edges.length.toLocaleString()} edges`;
  renderLegend();

  if (resetLayout) {
    restoreOrComputeLayout(forceRelayout);
    buildBundledEdges();
    const shouldAnimate = state.hasInitialLoad && prevPosById.size > 0 && state.nodes.length <= 2500 && !prefersReducedMotion();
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
    const active = btn.dataset.tab === tab;
    btn.classList.toggle("active", active);
    btn.setAttribute("aria-selected", String(active));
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

registerOutlineNavigation({ openInspector, centerOnNode, closeInspector });
registerInspectorViewActions({ setActiveTab, rebuildActiveView });
registerTreemapSelectHandler((path) => {
  if (path && state.wiringById.has(path)) {
    openInspector(path, false, true);
  }
});

function zoomToScale(nextK) {
  const rect = getCanvasRect();
  const bounds = getUnobstructedViewportBounds(rect);
  const mx = bounds.centerX;
  const my = bounds.centerY;
  const baseK = state.camTarget.active ? state.camTarget.k : state.cam.k;
  const baseX = state.camTarget.active ? state.camTarget.x : state.cam.x;
  const baseY = state.camTarget.active ? state.camTarget.y : state.cam.y;
  const clampedK = Math.min(5, Math.max(0.03, nextK));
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

function copyTextWithFeedback(text, btn, idleLabel, doneLabel = "Copied") {
  if (!btn) return;
  const finish = () => {
    btn.textContent = doneLabel;
    setTimeout(() => { btn.textContent = idleLabel; }, 1200);
  };
  if (!navigator.clipboard?.writeText) return;
  navigator.clipboard.writeText(text).then(finish).catch(() => {});
}

function handleCollapseAllOutlineFiles() {
  const files = (state.codeGraph?.nodes ?? []).filter((n) => n.kind === "file");
  let anyExpandedFile = false;
  for (const f of files) {
    const hasSyms = (state.fileSymbols.get(f.path) ?? []).length > 0;
    if (hasSyms && !state.collapsedFiles.has(f.id)) {
      anyExpandedFile = true;
      break;
    }
  }
  for (const f of files) state.collapsedFiles.add(f.id);
  if (!anyExpandedFile) {
    for (const dirKey of state.outlineByDir?.keys() ?? []) {
      state.collapsedDirs.add(dirKey);
    }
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

function toggleLegendPopover(forceOpen) {
  if (!el.hudLegendPopover || !el.hudLegendToggle) return;
  const open = typeof forceOpen === "boolean" ? forceOpen : el.hudLegendPopover.classList.contains("hidden");
  el.hudLegendPopover.classList.toggle("hidden", !open);
  el.hudLegendToggle.setAttribute("aria-expanded", String(open));
}

function toggleShortcutsModal(forceOpen) {
  if (!el.shortcutsModal) return;
  const open = typeof forceOpen === "boolean" ? forceOpen : el.shortcutsModal.classList.contains("hidden");
  el.shortcutsModal.classList.toggle("hidden", !open);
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
    setTimeout(() => {
      if (document.activeElement !== el.searchInput) {
        el.quickFilterPopover?.classList.add("hidden");
        el.searchInput?.setAttribute("aria-expanded", "false");
      }
    }, 150);
  });
  el.quickFilterPopover?.addEventListener("mousedown", handleQuickFilterPopoverMouseDown);
  el.searchInput.addEventListener("keydown", handleSearchInputKeyDown);
}

function wireToolbarAndInspectorEvents() {
  el.workspaceSelect?.addEventListener("change", () => {
    sidecarState.pinnedWs = el.workspaceSelect.value;
    resetWorkspaceScopedState();
    loadGraphs(true);
  });

  el.scopeSelect.addEventListener("change", () => {
    state.scopeFilter = el.scopeSelect.value;
    rebuildActiveView(true);
    syncUrlHash(false);
  });

  el.hudLegendToggle?.addEventListener("click", (ev) => {
    ev.stopPropagation();
    toggleLegendPopover();
  });

  el.hudActiveFilter?.addEventListener("click", () => {
    state.legendFilter = null;
    rebuildActiveView(true);
  });

  el.hudCyclesSlot?.addEventListener("click", (ev) => {
    if (!ev.target.closest("[data-cycle-toggle]")) return;
    state.highlightCycles = !state.highlightCycles;
    renderLegend();
    requestDraw();
  });

  el.hudLegend?.addEventListener("click", (ev) => {
    const btn = ev.target.closest("[data-legend-key]");
    if (!btn) return;
    const key = btn.dataset.legendKey;
    state.legendFilter = state.legendFilter === key ? null : key;
    toggleLegendPopover(false);
    rebuildActiveView(true);
  });

  el.canvasBreadcrumbs?.addEventListener("click", (ev) => {
    if (ev.target.closest("[data-crumb-fit]")) {
      fitToScreen(true);
      return;
    }
    const btn = ev.target.closest("[data-crumb-key]");
    if (btn) focusClusterByKey(btn.dataset.crumbKey);
  });

  document.addEventListener("click", (ev) => {
    if (el.hudLegendPopover && !el.hudLegendPopover.classList.contains("hidden")) {
      if (!ev.target.closest(".hud-legend-wrap")) toggleLegendPopover(false);
    }
  });

  el.btnFit?.addEventListener("click", () => fitToScreen(true));
  el.btnRelayout?.addEventListener("click", () => rebuildActiveView(true, true));
  el.btnTheme?.addEventListener("click", () => toggleColorTheme());
  el.btnHelp?.addEventListener("click", () => toggleShortcutsModal());
  el.shortcutsClose?.addEventListener("click", () => toggleShortcutsModal(false));
  el.shortcutsModal?.addEventListener("click", (ev) => {
    if (ev.target === el.shortcutsModal) toggleShortcutsModal(false);
  });

  el.zoomInBtn?.addEventListener("click", () => zoomByFactor(1.25));
  el.zoomOutBtn?.addEventListener("click", () => zoomByFactor(0.8));
  el.zoomResetBtn?.addEventListener("click", () => resetZoomTo100());
  el.zoomFitBtn?.addEventListener("click", () => fitToScreen(true));

  el.inspClose.addEventListener("click", () => {
    clearShortestPath();
    closeInspector(true);
  });

  el.inspCopy.addEventListener("click", () => {
    copyTextWithFeedback(el.inspLoc.textContent ?? "", el.inspCopy, "Copy", "Copied");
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
    if (sidecarState.active && state.selectedFileUri && window.sidecar?.ui?.addArtifactComment) {
      window.sidecar.ui.addArtifactComment({
        uri: state.selectedFileUri,
        pageTitle: `${repoLabel}:${state.selectedRelFile}`,
        selection: loc,
        comment: bundle,
      });
      el.inspPinBundle.textContent = "Pinned";
      setTimeout(() => {
        if (el.inspPinBundle) el.inspPinBundle.textContent = "Pin context";
      }, 1400);
    } else {
      copyTextWithFeedback(bundle, el.inspPinBundle, "Copy context", "Copied");
    }
  });

  el.inspHops?.addEventListener("click", (ev) => {
    const btn = ev.target.closest("[data-hop]");
    if (!btn) return;
    const raw = btn.dataset.hop;
    state.hopDepth = raw === "all" ? Infinity : Number(raw) || 1;
    for (const pill of el.inspHops.querySelectorAll(".hop-pill")) {
      pill.classList.toggle("active", pill === btn);
    }
    if (!prefersReducedMotion()) {
      state.flowUntil = performance.now() + FLOW_DURATION_MS;
      state.flowIntensity = 1;
    }
    requestDraw();
  });

  el.inspTraceBtn?.addEventListener("click", () => {
    if (!el.inspTracePicker) return;
    const opening = el.inspTracePicker.classList.contains("hidden");
    el.inspTracePicker.classList.toggle("hidden", !opening);
    if (opening) {
      if (el.inspTraceInput) el.inspTraceInput.value = "";
      renderTracePickerResults("");
      el.inspTraceInput?.focus();
    }
  });

  el.inspTraceInput?.addEventListener("input", () => {
    renderTracePickerResults(el.inspTraceInput.value);
  });

  el.inspTraceInput?.addEventListener("keydown", (ev) => {
    if (ev.key === "Escape") {
      el.inspTracePicker?.classList.add("hidden");
    } else if (ev.key === "Enter") {
      const first = el.inspTraceResults?.querySelector("[data-trace-target]");
      if (first) traceShortestPathTo(first.dataset.traceTarget);
    }
  });

  el.inspTraceResults?.addEventListener("click", (ev) => {
    const hit = ev.target.closest("[data-trace-target]");
    if (hit) traceShortestPathTo(hit.dataset.traceTarget);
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

function resolveCurrentPreviewNode(nodeId) {
  const target = nodeId || state.selectedId;
  return state.wiringById.get(target) ?? (state.selectedRelFile ? state.wiringById.get(state.selectedRelFile) : null);
}

function handleInspectorSourceClick(ev) {
  const retryBtn = ev.target.closest("[data-source-retry]");
  if (retryBtn) {
    const wNode = resolveCurrentPreviewNode(retryBtn.dataset.sourceRetry);
    if (wNode) fetchAndRenderSource(wNode, null, true);
    return;
  }
  const expandBtn = ev.target.closest("[data-source-expand]");
  if (expandBtn) {
    const nodeId = expandBtn.dataset.sourceExpand;
    const isCurrentlyExpanded = state.sourceExpanded.has(nodeId) || Boolean(state.focusedIssue);
    if (isCurrentlyExpanded) {
      state.sourceExpanded.delete(nodeId);
      state.focusedIssue = null;
    } else {
      state.sourceExpanded.add(nodeId);
    }
    const wNode = resolveCurrentPreviewNode(nodeId);
    if (wNode) fetchAndRenderSource(wNode);
    return;
  }
  if (ev.target.closest("[data-source-collapse]")) {
    state.sourceCollapsed = !state.sourceCollapsed;
    const wNode = resolveCurrentPreviewNode(state.selectedId);
    if (wNode) fetchAndRenderSource(wNode);
    return;
  }
  const copyBtn = ev.target.closest("[data-source-copy]");
  if (!copyBtn) return;
  const codeEl = el.inspSourceBox.querySelector(".insp-source-code");
  const lines = [...(codeEl?.querySelectorAll(".insp-code-line") ?? [])].map((row) => row.lastElementChild?.textContent ?? "");
  copyTextWithFeedback(lines.join("\n"), copyBtn, "Copy code", "Copied");
}

function handleInspectorSectionsClick(ev) {
  const moreEdgesBtn = ev.target.closest("[data-expand-edges]");
  if (moreEdgesBtn) {
    expandInspectorEdgeSection(moreEdgesBtn.dataset.expandEdges);
    return;
  }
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
  const moreDir = ev.target.closest("[data-outline-more-dir]");
  if (moreDir) { expandOutlineDirCap(moreDir.dataset.outlineMoreDir); return; }
  const moreFile = ev.target.closest("[data-outline-more-file]");
  if (moreFile) { expandOutlineFileCap(moreFile.dataset.outlineMoreFile); return; }
  const focusBtn = ev.target.closest("[data-focus-cluster]");
  if (focusBtn) { ev.stopPropagation(); focusClusterByKey(focusBtn.dataset.focusCluster); return; }
  const fileChevron = ev.target.closest("[data-toggle-file]");
  if (fileChevron) {
    ev.stopPropagation();
    const fid = fileChevron.dataset.toggleFile;
    const collapsed = toggleSet(state.collapsedFiles, fid);
    const fileWrap = fileChevron.closest(".outline-file");
    fileWrap?.classList.toggle("collapsed", collapsed);
    fileWrap?.setAttribute("aria-expanded", String(!collapsed));
    if (!collapsed) hydrateOutlineFileEl(fileWrap, fid);
    return;
  }
  const dirHeader = ev.target.closest("[data-toggle-dir]");
  if (dirHeader) {
    const dir = dirHeader.dataset.toggleDir;
    const collapsed = toggleSet(state.collapsedDirs, dir);
    const dirWrap = dirHeader.closest(".outline-dir");
    dirWrap?.classList.toggle("collapsed", collapsed);
    dirWrap?.setAttribute("aria-expanded", String(!collapsed));
    if (!collapsed) hydrateOutlineDirEl(dirWrap, dir);
    return;
  }
  const row = ev.target.closest("[data-node-id]");
  if (!row) return;
  jumpToNodeId(row.dataset.nodeId, false);
}

function handleOutlineListPointerOver(ev) {
  const row = ev.target.closest("[data-node-id]");
  if (row) {
    const nid = row.dataset.nodeId;
    const canvasId = state.nodeById.has(nid) ? nid : (row.dataset.filePath && state.nodeById.has(row.dataset.filePath) ? row.dataset.filePath : null);
    const clusterKey = row.dataset.filePath ?? null;
    if (state.hoveredId !== canvasId || state.hoveredClusterKey !== clusterKey) {
      state.hoveredId = canvasId;
      state.hoveredClusterKey = clusterKey;
      requestOverlayDraw();
    }
    return;
  }
  const dirHeader = ev.target.closest("[data-toggle-dir]");
  if (dirHeader && state.hoveredClusterKey !== dirHeader.dataset.toggleDir) {
    state.hoveredId = null;
    state.hoveredClusterKey = dirHeader.dataset.toggleDir;
    requestOverlayDraw();
  }
}

function activateOnEnterOrSpace(ev) {
  if (ev.key !== "Enter" && ev.key !== " ") return;
  const target = ev.target.closest("[data-jump-id], [data-issue-span], [data-node-id], [data-toggle-dir]");
  if (!target || target.tagName === "BUTTON") return;
  ev.preventDefault();
  target.click();
}

function wireInspectorSourceAndOutlineEvents() {
  el.inspSourceBox?.addEventListener("click", handleInspectorSourceClick);
  el.inspSections.addEventListener("click", handleInspectorSectionsClick);
  el.inspSections.addEventListener("keydown", activateOnEnterOrSpace);
  el.inspPathBox?.addEventListener("keydown", activateOnEnterOrSpace);
  el.outlineList.addEventListener("click", handleOutlineListClick);
  el.outlineList.addEventListener("keydown", activateOnEnterOrSpace);
  el.outlineList.addEventListener("pointerover", handleOutlineListPointerOver);
  el.outlineList.addEventListener("pointerleave", () => {
    if (state.hoveredId || state.hoveredClusterKey) {
      state.hoveredId = null;
      state.hoveredClusterKey = null;
      requestOverlayDraw();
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
  const rawX = pos.x + (state.dragOffset?.x ?? 0);
  const rawY = pos.y + (state.dragOffset?.y ?? 0);
  const clamped = clampNodeToContainer(state.draggingNode, rawX, rawY);
  state.draggingNode.x = clamped.x;
  state.draggingNode.y = clamped.y;
  if (state.soa && state.draggingNode._idx !== undefined) {
    state.soa.x[state.draggingNode._idx] = clamped.x;
    state.soa.y[state.draggingNode._idx] = clamped.y;
  }
  // Only bump lightweight node position VBO during drag; incident edges render in Canvas2D overlay
  state.glNodesPosVer++;
  requestOverlayDraw();
}

let pendingHoverClientX = 0;
let pendingHoverClientY = 0;
let hoverRafId = 0;
let lastCanvasCursor = "grab";
let activePointerId = null;

function setCanvasCursor(next) {
  if (next !== lastCanvasCursor) {
    lastCanvasCursor = next;
    el.canvas.style.cursor = next;
  }
}

function processPendingCanvasHover() {
  hoverRafId = 0;
  if (state.draggingNode || state.panning) return;
  const worldPos = screenToWorld(pendingHoverClientX, pendingHoverClientY);
  const hit = hitTestNode(pendingHoverClientX, pendingHoverClientY, worldPos);
  const nextHover = hit ? hit.id : null;
  const headerHit = !hit ? hitTestClusterHeader(pendingHoverClientX, pendingHoverClientY, worldPos) : null;
  const containerHit = !hit && !headerHit ? hitTestClusterContainer(pendingHoverClientX, pendingHoverClientY, worldPos) : null;
  const nextHullHover = headerHit ? headerHit.key : containerHit ? containerHit.key : null;
  setCanvasCursor(nextHover || headerHit ? "pointer" : "grab");
  if (nextHover === state.hoveredId && nextHullHover === state.hoveredClusterKey) return;
  state.hoveredId = nextHover;
  state.hoveredClusterKey = nextHullHover;
  requestOverlayDraw();
}

function handleCanvasPointerHover(ev) {
  pendingHoverClientX = ev.clientX;
  pendingHoverClientY = ev.clientY;
  if (!hoverRafId) {
    hoverRafId = requestAnimationFrame(processPendingCanvasHover);
  }
}

function cancelActiveCanvasPointer() {
  const wasDragging = Boolean(state.draggingNode && state.dragMoved);
  activePointerId = null;
  state.dragMoved = false;
  state.draggingNode = null;
  state.panning = false;
  state.clickedHullHeader = null;
  if (wasDragging) {
    buildSpatialQuadtree(state.nodes);
    buildBundledEdges();
    state.glEdgesVer++;
    snapshotLayoutToCache();
    requestOverlayDraw();
  }
}

function handleCanvasPointerUp(ev) {
  if (activePointerId !== null && ev.pointerId !== activePointerId) return;
  activePointerId = null;
  const wasDragged = state.dragMoved;
  state.dragMoved = false;
  if (state.draggingNode) {
    const clicked = state.draggingNode;
    state.draggingNode = null;
    if (wasDragged) {
      buildSpatialQuadtree(state.nodes);
      buildBundledEdges();
      state.glEdgesVer++;
      snapshotLayoutToCache();
      requestOverlayDraw();
    } else if (ev.shiftKey && state.selectedId && state.selectedId !== clicked.id) traceShortestPathTo(clicked.id);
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
    if (activePointerId !== null) return;
    if (ev.button !== 0) return;
    activePointerId = ev.pointerId;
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
    try { el.canvas.setPointerCapture(ev.pointerId); } catch { /* ignore */ }
  });
  el.canvas.addEventListener("pointermove", (ev) => {
    if (activePointerId !== null && ev.pointerId !== activePointerId) return;
    if (state.draggingNode) { handleCanvasPointerDragMove(ev); return; }
    if (state.panning) {
      if (!state.dragMoved && Math.hypot(ev.clientX - state.pointerDownPos.x, ev.clientY - state.pointerDownPos.y) < 3) return;
      state.dragMoved = true; state.clickedHullHeader = null; state.camTarget.active = false;
      state.cam.x = state.panStart.camX + (ev.clientX - state.panStart.x);
      state.cam.y = state.panStart.camY + (ev.clientY - state.panStart.y);
      state.camTarget.x = state.cam.x; state.camTarget.y = state.cam.y;
      requestOverlayDraw();
      return;
    }
    handleCanvasPointerHover(ev);
  });
  el.canvas.addEventListener("pointerleave", () => {
    if (hoverRafId) {
      cancelAnimationFrame(hoverRafId);
      hoverRafId = 0;
    }
    if (state.hoveredId || state.hoveredClusterKey) {
      state.hoveredId = null; state.hoveredClusterKey = null;
      setCanvasCursor("grab");
      requestOverlayDraw();
    }
  });
  el.canvas.addEventListener("pointerup", handleCanvasPointerUp);
  el.canvas.addEventListener("pointercancel", cancelActiveCanvasPointer);
  el.canvas.addEventListener("dblclick", (ev) => {
    const worldPos = screenToWorld(ev.clientX, ev.clientY);
    const hit = hitTestNode(ev.clientX, ev.clientY, worldPos);
    if (hit) {
      if (state.activeTab === "modules" || state.activeTab === "symbols") focusInSymbolsView(hit.id);
      else { openInspector(hit.id, true); centerOnNode(hit, true); }
      return;
    }
    const containerHit =
      hitTestClusterHeader(ev.clientX, ev.clientY, worldPos) ??
      hitTestClusterContainer(ev.clientX, ev.clientY, worldPos);
    if (containerHit) {
      focusClusterByKey(containerHit.key);
      if (state.wiringById.has(containerHit.key)) openInspector(containerHit.key, true);
    }
  });
  el.canvas.addEventListener("wheel", (ev) => {
    ev.preventDefault();
    const modeScale = ev.deltaMode === 1 ? 16 : ev.deltaMode === 2 ? 400 : 1;
    const dx = ev.deltaX * modeScale;
    const dy = ev.deltaY * modeScale;

    // Two-finger trackpad pan when horizontal delta is present without pinch modifier
    if (!ev.ctrlKey && Math.abs(dx) > 0.5) {
      state.camTarget.active = false;
      state.cam.x -= dx;
      state.cam.y -= dy;
      state.camTarget.x = state.cam.x;
      state.camTarget.y = state.cam.y;
      requestOverlayDraw();
      return;
    }

    const rect = getCanvasRect();
    const mx = ev.clientX - rect.left;
    const my = ev.clientY - rect.top;
    const baseK = state.camTarget.active ? state.camTarget.k : state.cam.k;
    const baseX = state.camTarget.active ? state.camTarget.x : state.cam.x;
    const baseY = state.camTarget.active ? state.camTarget.y : state.cam.y;
    const zoomRate = ev.ctrlKey ? 0.0085 : 0.0014;
    const nextK = Math.min(5, Math.max(0.03, baseK * Math.exp(-dy * zoomRate)));
    setCameraTarget(mx - ((mx - baseX) / baseK) * nextK, my - ((my - baseY) / baseK) * nextK, nextK, true, 38);
  }, { passive: false });
}

function handleViewerEscapeShortcut() {
  if (el.shortcutsModal && !el.shortcutsModal.classList.contains("hidden")) {
    toggleShortcutsModal(false);
  } else if (el.hudLegendPopover && !el.hudLegendPopover.classList.contains("hidden")) {
    toggleLegendPopover(false);
  } else if (el.inspTracePicker && !el.inspTracePicker.classList.contains("hidden")) {
    el.inspTracePicker.classList.add("hidden");
  } else if (state.pathTargetId) { clearShortestPath(); requestDraw(); }
  else if (state.selectedId) closeInspector(true);
  else if (state.search) { state.search = ""; el.searchInput.value = ""; updateSearchMatches(); syncUrlHash(false); }
  else if (state.highlightCycles) { state.highlightCycles = false; renderLegend(); requestDraw(); }
  else if (state.legendFilter) { state.legendFilter = null; rebuildActiveView(true); }
  else if (state.focusedClusterKey) { fitToScreen(true); }
}

function wireGlobalWindowAndKeyboardEvents() {
  if (typeof ResizeObserver !== "undefined") {
    if (el.canvas) {
      const ro = new ResizeObserver(() => {
        refreshCanvasRect();
        if (state.activeTab !== "treemap") requestOverlayDraw();
      });
      ro.observe(el.canvas);
    }
    if (el.topbar) {
      const topbarRo = new ResizeObserver(() => syncTopbarHeightVar());
      topbarRo.observe(el.topbar);
      syncTopbarHeightVar();
    }
  }
  window.addEventListener("resize", () => {
    refreshCanvasRect();
    syncTopbarHeightVar();
    if (state.activeTab === "treemap") renderNativeTreemap();
    else requestOverlayDraw();
  });
  window.addEventListener("popstate", () => applyUrlHash(true));
  window.addEventListener("keydown", (ev) => {
    if ((ev.metaKey || ev.ctrlKey) && ev.key.toLowerCase() === "k") {
      ev.preventDefault(); el.searchInput.focus(); el.searchInput.select(); renderQuickFilterPopover(); return;
    }
    if (ev.key === "Escape") { handleViewerEscapeShortcut(); return; }
    // Never hijack browser shortcuts (Ctrl+F, Ctrl+R, Ctrl+0, Cmd++, etc.)
    if (ev.ctrlKey || ev.metaKey || ev.altKey) return;
    if (ev.target?.closest?.("input, textarea, select, [contenteditable='true']")) return;

    if (ev.key === "?") { ev.preventDefault(); toggleShortcutsModal(); }
    else if (ev.key === "/") { ev.preventDefault(); el.searchInput.focus(); el.searchInput.select(); renderQuickFilterPopover(); }
    else if (ev.key === "[" || ev.key === "o" || ev.key === "O") { ev.preventDefault(); toggleOutlineSidebar(); }
    else if (ev.key >= "1" && ev.key <= "4") {
      const targetTab = ["modules", "symbols", "context", "treemap"][Number(ev.key) - 1];
      const btn = el.tabs.querySelector(`[data-tab="${targetTab}"]`);
      if (btn && !btn.classList.contains("hidden")) setActiveTab(targetTab, true);
    } else if (state.activeTab !== "treemap") {
      if (ev.key === "f" || ev.key === "F") fitToScreen(true);
      else if (ev.key === "r" || ev.key === "R") rebuildActiveView(true, true);
      else if (ev.key === "0") resetZoomTo100();
      else if (ev.key === "=" || ev.key === "+") zoomByFactor(1.25);
      else if (ev.key === "-" || ev.key === "_") zoomByFactor(0.8);
    }
  });
}

export function wireEvents() {
  initStandaloneTheme();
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
  const showContextTab = (hasContextNodes || (!hasCodeNodes && !window.__PLEXER_DATA__?.treemapData) || sidecarState.active) && (!allowedTabs || allowedTabs.has("context"));
  const isEmbeddedExport = Boolean(window.__PLEXER_DATA__);
  const hasEmbeddedTreemap = Boolean(window.__PLEXER_DATA__?.treemapData);
  const showTreemapTab = isEmbeddedExport
    ? hasEmbeddedTreemap && (!allowedTabs || allowedTabs.has("treemap") || allowedTabs.has("code"))
    : hasCodeNodes && (!allowedTabs || allowedTabs.has("treemap") || allowedTabs.has("code"));

  el.tabModules?.classList.toggle("hidden", !showModulesTab);
  el.tabSymbols?.classList.toggle("hidden", !showSymbolsTab);
  el.tabContext?.classList.toggle("hidden", !showContextTab);
  el.tabTreemap?.classList.toggle("hidden", !showTreemapTab);
  el.outlineToggleBtn?.classList.toggle("hidden", !showOutline);
  toggleOutlineSidebar(showOutline ? state.outlineOpen : false);
  return { showModulesTab, showSymbolsTab, showContextTab, showTreemapTab, showCodeTabs: showModulesTab || showSymbolsTab, showOutline };
}

function applyInitialGraphTab(meta, flags) {
  if (applyUrlHash(false)) return;
  const { showModulesTab, showSymbolsTab, showContextTab, showTreemapTab, showCodeTabs, showOutline } = flags;
  if (meta.defaultTab === "treemap" && showTreemapTab) {
    setActiveTab("treemap", false);
  } else if ((!showCodeTabs || meta.defaultTab === "context") && showContextTab) {
    setActiveTab("context", false);
  } else if (showModulesTab) {
    setActiveTab("modules", false);
  } else if (showSymbolsTab) {
    setActiveTab("symbols", false);
  } else if (showTreemapTab) {
    setActiveTab("treemap", false);
  } else if (showOutline) {
    renderOutlineView(false);
    rebuildActiveView(true);
  }
}

export async function loadGraphs(isReload = false) {
  const prevHadCode = (state.codeGraph?.nodes?.length ?? 0) > 0;
  const completed = await fetchOrReadEmbeddedGraphs();
  if (!completed) return;
  const meta = state.contextGraph?.meta ?? {};
  el.repoName.textContent = meta.repoName ?? "repository";
  el.repoSubtitle.textContent = meta.subtitle ?? "";
  el.repoSubtitle.classList.toggle("hidden", !meta.subtitle);
  if (meta.repoName) document.title = `${meta.repoName} — plexer viz`;
  if (sidecarState.active && sidecarState.workspaces.length >= 2) {
    renderWorkspaceSelectOptions(sidecarState.workspaces);
  }
  indexWiringGraph(state.codeGraph);
  const tabFlags = syncLoadedGraphTabVisibility(meta);
  const nowHasCode = (state.codeGraph?.nodes?.length ?? 0) > 0;

  if (isReload) {
    state.sourceCache.clear();
    state.layoutCache.clear();
    state.lastOutlineKey = "";
    sidecarState.treemapLoadedKey = "";
    // Auto-switch off an empty fallback Blast tab when an unindexed repo finishes `plexer build`
    if (!prevHadCode && nowHasCode && state.activeTab === "context" && (state.contextGraph?.nodes?.length ?? 0) === 0 && tabFlags.showModulesTab) {
      setActiveTab("modules", false);
      return;
    }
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

// Serialize SSE delta updates so async /api/health fetches never apply out of order
let sseDeltaQueue = Promise.resolve();

connectSseUpdates(
  (delta) => {
    sseDeltaQueue = sseDeltaQueue.then(async () => {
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
        state.lastOutlineKey = "";
        sidecarState.treemapLoadedKey = "";
        rebuildActiveView(false);
        if (state.activeTab === "treemap") ensureTreemapLoaded(true);
        if (state.selectedId) openInspector(state.selectedId, false, false);
      } else {
        await loadGraphs(true);
      }
    }).catch(() => {});
  },
  () => {
    sseDeltaQueue = sseDeltaQueue.then(() => loadGraphs(true)).catch(() => {});
  },
  (status) => updateSseConnectionBadge(status)
);
