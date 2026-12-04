/**
 * Shared viewer state, Typed-Array Structure-of-Arrays (SoA) buffers, theme tokens,
 * health/filter helpers, and iterative Tarjan SCC cycle detection.
 */

export const PALETTE = [
  "#5b73e8", "#38bdf8", "#34d399", "#a78bfa", "#f59e0b",
  "#60a5fa", "#2dd4bf", "#818cf8", "#fb923c", "#94a3b8",
];

export const FILE_NODE_KINDS = new Set([
  "file",
  "doc",
  "manifest",
  "workflow",
  "web",
  "asset",
  "config",
  "other",
]);

export function isFileNodeKind(kind) {
  return FILE_NODE_KINDS.has(kind);
}

export const EDGE_CATEGORIES = Object.freeze([
  { key: "code", label: "Code", index: 0, cssVar: "--edge-code" },
  { key: "doc_link", label: "Docs", index: 1, cssVar: "--edge-doc" },
  { key: "manifest_link", label: "Manifests", index: 2, cssVar: "--edge-manifest" },
  { key: "workflow_link", label: "Workflows", index: 3, cssVar: "--edge-workflow" },
  { key: "asset_link", label: "Assets", index: 4, cssVar: "--edge-asset" },
  { key: "broken", label: "Broken", index: 5, cssVar: "--edge-broken" },
]);

export const EDGE_CATEGORY_INDEX = Object.freeze({
  code: 0,
  doc_link: 1,
  manifest_link: 2,
  workflow_link: 3,
  asset_link: 4,
  broken: 5,
});

export function classifyEdgeCategory(edge) {
  if (edge?.broken) return "broken";
  const rel = String(edge?.relation || "");
  if (rel === "doc_link" || rel === "manifest_link" || rel === "workflow_link" || rel === "asset_link") {
    return rel;
  }
  return "code";
}

export function normalizeTabName(tab) {
  return tab === "modules" ? "files" : tab;
}

export function createDefaultEdgeKindFilter() {
  return {
    code: true,
    doc_link: true,
    manifest_link: true,
    workflow_link: true,
    asset_link: true,
    broken: true,
  };
}

export function createZeroEdgeCategoryCounts() {
  return {
    code: 0,
    doc_link: 0,
    manifest_link: 0,
    workflow_link: 0,
    asset_link: 0,
    broken: 0,
  };
}

export const KIND_COLORS = Object.freeze(
  Object.assign(Object.create(null), {
    file: "#5b73e8",
    doc: "#38bdf8",
    manifest: "#a78bfa",
    workflow: "#f59e0b",
    web: "#22d3ee",
    asset: "#34d399",
    config: "#94a3b8",
    other: "#64748b",
    missing: "#f43f5e",
    module: "#38bdf8",
    class: "#f59e0b",
    struct: "#fb923c",
    interface: "#a78bfa",
    trait: "#c084fc",
    function: "#2dd4bf",
    method: "#34d399",
    type: "#818cf8",
    enum: "#eab308",
    constant: "#94a3b8",
    variable: "#64748b",
    collision: "#f43f5e",
    changed: "#f59e0b",
    affected: "#5b73e8",
    retrieved: "#38bdf8",
  })
);

export const FLOW_DURATION_MS = 4000;
export const MAX_LAYOUT_CACHE = 24;
export const MAX_SOURCE_CACHE = 128;
export const MAX_LABEL_WIDTH_CACHE = 2048;

export const sidecarState = {
  active: typeof window !== "undefined" && Boolean(window.sidecar),
  pinnedWs: "",
  workspaces: [],
  lastRev: "",
  treemapLoadedKey: "",
  revTimer: 0,
  revInFlight: false,
  treemapReqSeq: 0,
};

export const VIEWER_TABS = Object.freeze({
  FILES: "files",
  SYMBOLS: "symbols",
  CONTEXT: "context",
  TREEMAP: "treemap",
});

export const state = {
  contextGraph: null,
  codeGraph: null,
  health: null,
  activeTab: VIEWER_TABS.FILES,
  edgeKindFilter: createDefaultEdgeKindFilter(),
  edgeCategoryCounts: createZeroEdgeCategoryCounts(),
  brokenEdgeCount: 0,
  brokenNodeIds: new Set(),
  highlightBroken: false,
  hideOrphans: false,
  fileColorBy: "dir",
  outlineOpen: typeof window !== "undefined" ? window.innerWidth > 900 : true,
  collapsedDirs: new Set(),
  collapsedFiles: new Set(),
  filesCollapseInitialized: false,
  lastOutlineKey: "",
  search: "",
  searchMatches: [],
  searchMatchIds: new Set(),
  searchMatchIndex: -1,
  scopeFilter: "",
  legendFilter: null,
  selectedId: null,
  hoveredId: null,
  hoveredClusterKey: null,
  focusedClusterKey: null,
  hopDepth: 1,
  hasInitialLoad: false,
  loadError: null,
  sseStatus: "connected",
  selectionRipples: [],
  flowPhase: 0,
  flowUntil: 0,
  flowIntensity: 0,
  visualDirty: true,
  channelsSettled: false,
  channelsAreNeutral: true,
  layoutCache: new Map(),
  isMorphingPositions: false,
  pathTargetId: null,
  pathSteps: [],
  pathNodeIds: new Set(),
  pathEdgeKeys: new Set(),
  pathDirection: "",
  cycleNodeIds: new Set(),
  cycleEdgeKeys: new Set(),
  highlightCycles: false,
  clusterTree: null,
  clusterContainers: [],
  clusterContainerByKey: new Map(),
  placedPillContainers: [],
  hullFocusByKey: new Map(),
  hullsDirty: true,
  sourceCache: new Map(),
  sourceExpanded: new Set(),
  sourceCollapsed: false,
  sourceReqSeq: 0,
  focusedIssue: null,
  treemapFocusPath: "",
  quickFilterHitIndex: -1,
  suppressHistory: false,
  nodes: [],
  edges: [],
  nodeById: new Map(),
  nodeIndexById: new Map(),
  nodeEdgeIndices: [],
  adjIn: new Map(),
  adjOut: new Map(),
  legend: [],
  soa: null,
  quadtree: null,
  bundledEdges: [],
  canvasRect: null,
  glContainersVer: 1,
  glEdgesVer: 1,
  glNodesPosVer: 1,
  glNodesVisVer: 1,
  cam: { x: 0, y: 0, k: 1 },
  camTarget: { x: 0, y: 0, k: 1, active: false, tau: 88 },
  focusMix: 0,
  lastFrameTime: 0,
  alpha: 0,
  rafId: 0,
  draggingNode: null,
  panning: false,
  panStart: { x: 0, y: 0, camX: 0, camY: 0 },
  pointerDownPos: { x: 0, y: 0 },
  wiringById: new Map(),
  wiringFileByPath: new Map(),
  wiringIn: new Map(),
  wiringOut: new Map(),
  fileSymbols: new Map(),
  dirColorMap: new Map(),
  outlineByDir: new Map(),
  outlineSymsByFile: new Map(),
  outlineCachedGraph: null,
  outlineSortedFiles: [],
};

export const el = {
  topbar: document.getElementById("topbar"),
  repoName: document.getElementById("repo-name"),
  repoSubtitle: document.getElementById("repo-subtitle"),
  outlineToggleBtn: document.getElementById("outline-toggle-btn"),
  outlineSidebar: document.getElementById("outline-sidebar"),
  outlineCount: document.getElementById("outline-count"),
  outlineExpandAll: document.getElementById("outline-expand-all"),
  outlineCollapseAll: document.getElementById("outline-collapse-all"),
  outlineClose: document.getElementById("outline-close"),
  outlineList: document.getElementById("outline-list"),
  tabs: document.getElementById("view-tabs"),
  tabFiles: document.getElementById("tab-files"),
  tabSymbols: document.getElementById("tab-symbols"),
  tabContext: document.getElementById("tab-context"),
  tabTreemap: document.getElementById("tab-treemap"),
  workspaceSelect: document.getElementById("workspace-select"),
  searchInput: document.getElementById("search-input"),
  searchCount: document.getElementById("search-count"),
  quickFilterPopover: document.getElementById("quick-filter-popover"),
  scopeSelect: document.getElementById("scope-select"),
  btnFit: document.getElementById("btn-fit"),
  btnRelayout: document.getElementById("btn-relayout"),
  btnTheme: document.getElementById("btn-theme"),
  btnHelp: document.getElementById("btn-help"),
  canvasBreadcrumbs: document.getElementById("canvas-breadcrumbs"),
  canvasStage: document.getElementById("canvas-stage"),
  treemapStage: document.getElementById("treemap-stage"),
  treemapRoot: document.getElementById("treemap-root"),
  canvas: document.getElementById("graph-canvas"),
  glCanvas: document.getElementById("graph-gl-canvas"),
  canvasEmpty: document.getElementById("canvas-empty"),
  canvasHud: document.getElementById("canvas-hud"),
  hudConn: document.getElementById("hud-conn"),
  hudStats: document.getElementById("hud-stats"),
  hudActiveFilter: document.getElementById("hud-active-filter"),
  hudBrokenSlot: document.getElementById("hud-broken-slot"),
  hudCyclesSlot: document.getElementById("hud-cycles-slot"),
  hudEdgesWrap: document.getElementById("hud-edges-wrap"),
  hudEdgesToggle: document.getElementById("hud-edges-toggle"),
  hudEdgesPopover: document.getElementById("hud-edges-popover"),
  hudEdges: document.getElementById("hud-edges"),
  hudLegendToggle: document.getElementById("hud-legend-toggle"),
  hudLegendPopover: document.getElementById("hud-legend-popover"),
  hudLegend: document.getElementById("hud-legend"),
  zoomHud: document.getElementById("zoom-hud"),
  zoomOutBtn: document.getElementById("zoom-out-btn"),
  zoomResetBtn: document.getElementById("zoom-reset-btn"),
  zoomInBtn: document.getElementById("zoom-in-btn"),
  zoomFitBtn: document.getElementById("zoom-fit-btn"),
  inspector: document.getElementById("inspector"),
  inspKind: document.getElementById("insp-kind"),
  inspScope: document.getElementById("insp-scope"),
  inspTitle: document.getElementById("insp-title"),
  inspClose: document.getElementById("insp-close"),
  inspLoc: document.getElementById("insp-loc"),
  inspCopy: document.getElementById("insp-copy"),
  inspFocusSymbols: document.getElementById("insp-focus-symbols"),
  inspOpenFile: document.getElementById("insp-open-file"),
  inspPinPrompt: document.getElementById("insp-pin-prompt"),
  inspPinBundle: document.getElementById("insp-pin-bundle"),
  inspControlsRow: document.getElementById("insp-controls-row"),
  inspHops: document.getElementById("insp-hops"),
  inspTraceBtn: document.getElementById("insp-trace-btn"),
  inspTracePicker: document.getElementById("insp-trace-picker"),
  inspTraceInput: document.getElementById("insp-trace-input"),
  inspTraceResults: document.getElementById("insp-trace-results"),
  inspPathBox: document.getElementById("insp-path-box"),
  inspSig: document.getElementById("insp-sig"),
  inspSummary: document.getElementById("insp-summary"),
  inspSourceBox: document.getElementById("insp-source-box"),
  inspSections: document.getElementById("insp-sections"),
  shortcutsModal: document.getElementById("shortcuts-modal"),
  shortcutsClose: document.getElementById("shortcuts-close"),
};

export const ctx = el.canvas.getContext("2d");

let drawScheduler = () => {};

export function registerDrawScheduler(fn) {
  drawScheduler = typeof fn === "function" ? fn : () => {};
}

export function requestDraw(withSim = false) {
  state.visualDirty = true;
  if (withSim) state.alpha = 1.0;
  drawScheduler(withSim);
}

export function requestOverlayDraw() {
  drawScheduler(false);
}

export function getCanvasRect() {
  if (state.canvasRect && state.canvasRect.width > 0 && state.canvasRect.height > 0) {
    return state.canvasRect;
  }
  const r = el.canvas.getBoundingClientRect();
  if (r && r.width > 0 && r.height > 0) {
    state.canvasRect = { left: r.left, top: r.top, width: r.width, height: r.height };
    return state.canvasRect;
  }
  return r || { left: 0, top: 0, width: 1200, height: 800 };
}

export function refreshCanvasRect() {
  if (!el.canvas || typeof el.canvas.getBoundingClientRect !== "function") return null;
  const r = el.canvas.getBoundingClientRect();
  if (r && r.width > 0 && r.height > 0) {
    state.canvasRect = { left: r.left, top: r.top, width: r.width, height: r.height };
  } else {
    state.canvasRect = null;
  }
  return state.canvasRect;
}

export function getLruMap(map, key) {
  if (!map.has(key)) return undefined;
  const val = map.get(key);
  map.delete(key);
  map.set(key, val);
  return val;
}

export function setLruMap(map, key, value, maxEntries) {
  if (map.has(key)) {
    map.delete(key);
  } else if (map.size >= maxEntries) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

export function escapeHtml(s) {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function toggleSet(set, key) {
  if (set.has(key)) {
    set.delete(key);
    return false;
  }
  set.add(key);
  return true;
}

export const CANVAS_THEME_DARK = {
  isLight: false,
  nodeStroke: "#0a0d13",
  labelText: "#e2e8f0",
  activeLabelText: "#ffffff",
  brightLabelText: "#f8fafc",
  pillBg: "rgba(10, 13, 19, 0.94)",
  hullBg: "rgba(12, 16, 24, 0.88)",
  hullHoverBg: "rgba(22, 29, 44, 0.96)",
  hullHoverText: "#ffffff",
  gridDot: "#64748b",
  edgeBase: "#64748b",
  edgeHeavy: "#94a3b8",
  edgeBroken: "#f43f5e",
  edgePalette: ["#64748b", "#38bdf8", "#a78bfa", "#f59e0b", "#34d399", "#f43f5e"],
  activeRingFocus: "#ffffff",
  flowCore: "#ffffff",
  rippleInner: "#ffffff",
  haloHover: "#e2e8f0",
  specular: "#ffffff",
  healthSevere: "#f87171",
  healthWarn: "#f59e0b",
};

export const CANVAS_THEME_LIGHT = {
  isLight: true,
  nodeStroke: "#f8fafc",
  labelText: "#1e293b",
  activeLabelText: "#0f172a",
  brightLabelText: "#0f172a",
  pillBg: "rgba(255, 255, 255, 0.94)",
  hullBg: "rgba(241, 245, 249, 0.90)",
  hullHoverBg: "rgba(226, 232, 240, 0.98)",
  hullHoverText: "#0f172a",
  gridDot: "#94a3b8",
  edgeBase: "#64748b",
  edgeHeavy: "#475569",
  edgeBroken: "#dc2626",
  edgePalette: ["#64748b", "#0284c7", "#7c3aed", "#d97706", "#059669", "#dc2626"],
  activeRingFocus: "#0f172a",
  flowCore: "#0f172a",
  rippleInner: "#0f172a",
  haloHover: "#475569",
  specular: "#ffffff",
  healthSevere: "#dc2626",
  healthWarn: "#d97706",
};

export function getCanvasTheme() {
  const cl = typeof document !== "undefined" ? document.documentElement?.classList : null;
  const isLight = Boolean(cl && (cl.contains("sidecar-light") || cl.contains("theme-light")));
  return isLight ? CANVAS_THEME_LIGHT : CANVAS_THEME_DARK;
}

export function getEdgeCategoryColor(categoryOrIdx, theme = getCanvasTheme()) {
  const pal = theme.edgePalette ?? CANVAS_THEME_DARK.edgePalette;
  if (typeof categoryOrIdx === "number") {
    return pal[categoryOrIdx] ?? pal[0];
  }
  const idx = EDGE_CATEGORY_INDEX[categoryOrIdx] ?? 0;
  return pal[idx] ?? pal[0];
}

export function prefersReducedMotion() {
  return typeof window !== "undefined" && typeof window.matchMedia === "function"
    ? window.matchMedia("(prefers-reduced-motion: reduce)").matches
    : false;
}

export function shouldUseBundledEdges(edgeCount, k, isNeutral) {
  return isNeutral && ((edgeCount > 2500 && k < 0.25) || (edgeCount > 1200 && k < 0.14));
}

export function parseSpanRange(span) {
  if (!span || typeof span !== "string") return null;
  const m = /^[Ll]?(\d+)(?:[-:][Ll]?(\d+))?/.exec(span.trim());
  if (!m) return null;
  const start = Number(m[1]);
  const end = m[2] ? Number(m[2]) : start;
  if (!Number.isFinite(start) || start < 1) return null;
  return { start, end: Math.max(start, Number.isFinite(end) ? end : start) };
}

export function inferFileZone(relPath, fileHealth) {
  if (fileHealth?.zone) return String(fileHealth.zone).toLowerCase();
  const norm = String(relPath || "").replace(/\\/g, "/");
  if (!norm) return "production";
  if (/(?:^|\/)(?:test|tests|__tests__)\/|(?:\.|_)(?:test|spec)\.[A-Za-z0-9]+$/i.test(norm)) return "test";
  if (/(?:^|\/)(?:scripts|bin|tools)\//i.test(norm)) return "script";
  if (/(?:^|\/)(?:docs?|examples?)\/|\.md$/i.test(norm)) return "docs";
  if (/(?:^|\/)(?:vendor|node_modules|dist|build|generated)\//i.test(norm)) return "vendor";
  return "production";
}

export function getIssuesForNode(n) {
  const fileHealth = n?.path ? state.health?.by_file?.[n.path] : null;
  if (!fileHealth || !fileHealth.count) return [];
  const all = Array.isArray(fileHealth.issues) ? fileHealth.issues : [];
  if (n.startLine != null && n.endLine != null) {
    return all.filter((iss) => {
      const r = parseSpanRange(iss.span);
      return r ? r.end >= n.startLine && r.start <= n.endLine : false;
    });
  }
  return all;
}

export function classifyIssueUrgency(iss) {
  const t = String(iss?.tier || "").toUpperCase();
  if (t === "T1" || t === "T2") return "severe";
  if (t === "T3" || t === "T4") return "warn";
  const sev = String(iss?.severity || "").toLowerCase();
  return sev === "critical" || sev === "high" ? "severe" : "warn";
}

export function resolveNodeHealthTier(n) {
  const fileHealth = n?.path ? state.health?.by_file?.[n.path] : null;
  if (!fileHealth || !fileHealth.count) return null;
  if (n.startLine != null && n.endLine != null) {
    let tier = null;
    for (const iss of getIssuesForNode(n)) {
      const u = classifyIssueUrgency(iss);
      if (u === "severe") return "severe";
      tier = u;
    }
    return tier;
  }
  const maxTier = String(fileHealth.max_tier || "").toUpperCase();
  if (maxTier === "T1" || maxTier === "T2") return "severe";
  if (maxTier === "T3" || maxTier === "T4") return "warn";
  const maxSev = String(fileHealth.max_severity || "").toLowerCase();
  return maxSev === "critical" || maxSev === "high" ? "severe" : "warn";
}

export function fuzzySubseqScore(text, query) {
  if (!query) return 1;
  const hay = String(text || "").toLowerCase();
  const q = query.toLowerCase();
  if (hay === q) return 100;
  if (hay.startsWith(q)) return 80;
  const subIdx = hay.indexOf(q);
  if (subIdx >= 0) return 60 - Math.min(30, subIdx);
  let qi = 0;
  let score = 0;
  let streak = 0;
  for (let i = 0; i < hay.length && qi < q.length; i++) {
    if (hay[i] === q[qi]) {
      qi++;
      streak++;
      score += 1 + streak;
    } else {
      streak = 0;
    }
  }
  return qi === q.length ? Math.min(45, score) : 0;
}

export function parseQuickFilterQuery(raw) {
  const tokens = String(raw || "").trim().split(/\s+/).filter(Boolean);
  const parsed = { issues: [], zones: [], swarms: [], terms: [] };
  for (const tok of tokens) {
    const lower = tok.toLowerCase();
    if (lower.startsWith("@issue")) {
      const val = lower.includes(":") ? lower.slice(lower.indexOf(":") + 1) : "";
      parsed.issues.push(val);
    } else if (lower.startsWith("@zone:")) {
      const val = lower.slice(6);
      if (val) parsed.zones.push(val);
    } else if (lower.startsWith("@swarm:")) {
      const val = lower.slice(7).replace(/^@/, "");
      if (val) parsed.swarms.push(val);
    } else {
      parsed.terms.push(lower);
    }
  }
  return parsed;
}

export function matchesNodeIssueFilter(n, issueFilters) {
  if (issueFilters.length === 0) return true;
  const scopedIssues = getIssuesForNode(n);
  const fallbackAll = n.path ? (state.health?.by_file?.[n.path]?.issues ?? []) : [];
  const list = n.startLine != null ? scopedIssues : fallbackAll;
  const count = n.startLine != null ? scopedIssues.length : (state.health?.by_file?.[n.path]?.count ?? 0);
  if (count === 0) return false;
  for (const det of issueFilters) {
    if (!det) continue;
    const hit = list.some((iss) => String(iss.detector || "").toLowerCase().includes(det) || String(iss.tier || "").toLowerCase() === det);
    if (!hit) return false;
  }
  return true;
}

export function matchesNodeScopeFilters(n, parsed) {
  if (parsed.zones.length > 0) {
    const zone = inferFileZone(n.path, n.path ? state.health?.by_file?.[n.path] : null);
    if (!parsed.zones.some((z) => zone.includes(z))) return false;
  }
  if (parsed.swarms.length > 0) {
    const ctxWorkers = n.raw?.workers ?? state.contextGraph?.nodes?.find((cn) => cn.relFile === n.path)?.workers ?? [];
    const names = ctxWorkers.map((w) => String(w.name || "").toLowerCase());
    if (!parsed.swarms.some((sw) => names.some((wn) => wn.includes(sw)))) return false;
  }
  return true;
}

export function scoreNodeFilterTerms(n, terms) {
  if (terms.length === 0) return 50;
  let total = 0;
  for (const term of terms) {
    const s = Math.max(
      fuzzySubseqScore(n.label, term),
      fuzzySubseqScore(n.path, term) * 0.85,
      fuzzySubseqScore(n.sublabel, term) * 0.6,
      String(n.raw?.summary ?? "").toLowerCase().includes(term) ? 20 : 0,
    );
    if (s <= 0) return 0;
    total += s;
  }
  return total;
}

export function scoreNodeAgainstFilter(n, parsed) {
  if (!matchesNodeIssueFilter(n, parsed.issues)) return 0;
  if (!matchesNodeScopeFilters(n, parsed)) return 0;
  return scoreNodeFilterTerms(n, parsed.terms);
}

const MULTI_PACKAGE_ROOTS = new Set([
  "src",
  "packages",
  "apps",
  "libs",
  "services",
  "crates",
  "modules",
  "plugins",
  "sidecars",
]);

export function dirGroupOf(path) {
  if (!path) return "(root)";
  const norm = String(path).replace(/\\/g, "/").replace(/^\.\//, "");
  const parts = norm.split("/").filter(Boolean);
  if (parts.length <= 1) return "(root)";
  return MULTI_PACKAGE_ROOTS.has(parts[0]) && parts.length > 2 ? `${parts[0]}/${parts[1]}` : parts[0];
}

export function colorForDir(dir) {
  if (!state.dirColorMap.has(dir)) {
    state.dirColorMap.set(dir, PALETTE[state.dirColorMap.size % PALETTE.length]);
  }
  return state.dirColorMap.get(dir);
}

export function matchesScope(path) {
  if (state.scopeFilter) {
    if (dirGroupOf(path) !== state.scopeFilter && !path?.startsWith(state.scopeFilter + "/")) {
      return false;
    }
  }
  return true;
}

export function applyLegendFilter(items, getKey, colorFn, maxLegend = Infinity) {
  const keysSeen = [...new Set(items.map(getKey))];
  const legend = keysSeen.slice(0, maxLegend).map((k) => ({ key: k, label: k, color: colorFn(k) }));
  if (state.legendFilter && !keysSeen.includes(state.legendFilter)) {
    state.legendFilter = null;
  }
  const filtered = state.legendFilter ? items.filter((it) => getKey(it) === state.legendFilter) : items;
  return { legend, filtered };
}

/**
 * Compute Tarjan Strongly Connected Components on the active canvas graph
 * iteratively in O(V + E) to detect circular dependencies without call-stack overflow.
 */
export function computeGraphCycles() {
  state.cycleNodeIds.clear();
  state.cycleEdgeKeys.clear();
  const nodes = state.nodes;
  if (!nodes.length) return;
  let index = 0, sccCount = 0, rootIdx = 0;
  const indices = new Map(), lowlink = new Map(), onStack = new Set(), sccByNode = new Map(), stack = [], callStack = [];
  const pushVisit = (id) => {
    indices.set(id, index); lowlink.set(id, index); index++;
    stack.push(id); onStack.add(id);
    callStack.push({ id, neighbors: Array.from(state.adjOut.get(id) ?? []), edgeIdx: 0 });
  };
  while (callStack.length > 0 || rootIdx < nodes.length) {
    if (callStack.length === 0) {
      const nextId = nodes[rootIdx++].id;
      if (!indices.has(nextId)) pushVisit(nextId);
      continue;
    }
    const frame = callStack[callStack.length - 1];
    const vId = frame.id;
    if (frame.edgeIdx < frame.neighbors.length) {
      const wId = frame.neighbors[frame.edgeIdx++];
      if (!indices.has(wId)) pushVisit(wId);
      else if (onStack.has(wId)) lowlink.set(vId, Math.min(lowlink.get(vId), indices.get(wId)));
      continue;
    }
    callStack.pop();
    const parent = callStack[callStack.length - 1];
    if (parent) lowlink.set(parent.id, Math.min(lowlink.get(parent.id), lowlink.get(vId)));
    if (lowlink.get(vId) !== indices.get(vId)) continue;
    const memberIds = stack.splice(stack.lastIndexOf(vId));
    memberIds.forEach((mId) => onStack.delete(mId));
    if (memberIds.length <= 1) continue;
    const cid = ++sccCount;
    memberIds.forEach((mId) => { state.cycleNodeIds.add(mId); sccByNode.set(mId, cid); });
  }
  state.edges.forEach((e) => {
    const cSrc = sccByNode.get(e.source);
    if (cSrc !== undefined && cSrc === sccByNode.get(e.target)) state.cycleEdgeKeys.add(`${e.source}→${e.target}`);
  });
  if (state.cycleEdgeKeys.size === 0) state.highlightCycles = false;
}

export function smoothstep(edge0, edge1, x) {
  if (edge1 <= edge0) return x >= edge0 ? 1 : 0;
  const t = Math.max(0, Math.min(1, (x - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
}

export function getUnobstructedViewportBounds(rect) {
  const leftPad = state.outlineOpen && rect.width > 780 ? 316 : 24;
  const rightPad = !el.inspector.classList.contains("hidden") && rect.width > 780 ? 380 : 24;
  const topbarH = el.topbar?.offsetHeight ? el.topbar.offsetHeight + 22 : 68;
  const topPad = Math.max(68, topbarH + (el.canvasBreadcrumbs && !el.canvasBreadcrumbs.classList.contains("hidden") ? 30 : 0));
  const bottomPad = 56;
  return {
    left: leftPad,
    right: Math.max(leftPad + 160, rect.width - rightPad),
    top: topPad,
    bottom: Math.max(topPad + 120, rect.height - bottomPad),
    centerX: (leftPad + Math.max(leftPad + 160, rect.width - rightPad)) * 0.5,
    centerY: (topPad + Math.max(topPad + 120, rect.height - bottomPad)) * 0.5,
  };
}

export function updateZoomHudReadout() {
  if (el.zoomResetBtn) {
    el.zoomResetBtn.textContent = `${Math.round(state.cam.k * 100)}%`;
  }
}

export function setCameraTarget(x, y, k, animate = true, tau = 90) {
  const shouldAnimate = animate && !prefersReducedMotion();
  if (!shouldAnimate) {
    state.cam.x = x;
    state.cam.y = y;
    state.cam.k = k;
    state.camTarget.x = x;
    state.camTarget.y = y;
    state.camTarget.k = k;
    state.camTarget.active = false;
    state.camTarget.tau = tau;
    updateZoomHudReadout();
  } else {
    state.camTarget.x = x;
    state.camTarget.y = y;
    state.camTarget.k = k;
    state.camTarget.active = true;
    state.camTarget.tau = tau;
  }
  requestOverlayDraw();
}

/**
 * Allocate typed-array Structure-of-Arrays (SoA) buffers for zero-GC rendering.
 */
function populateSoANodeEntry(soa, n, i, paletteColors, paletteMap) {
  n._idx = i;
  state.nodeIndexById.set(n.id, i);
  soa.x[i] = Number.isFinite(n.x) ? n.x : 0; soa.y[i] = Number.isFinite(n.y) ? n.y : 0;
  if (n.targetX !== undefined && n.targetY !== undefined) {
    soa.targetX[i] = n.targetX; soa.targetY[i] = n.targetY; soa.hasTarget[i] = 1;
  }
  const r = n.radius ?? 6;
  soa.radius[i] = r; soa.drawR[i] = r; soa.outerR[i] = r + 0.65;
  soa.renderAlpha[i] = n.renderAlpha ?? 1.0; soa.labelAlpha[i] = n.labelAlpha ?? 0.0;
  soa.focusMix[i] = n.focusMix ?? 0;
  soa.inMix[i] = n.inMix ?? 0; soa.outMix[i] = n.outMix ?? 0;
  soa.pathMix[i] = n.pathMix ?? 0; soa.cycleMix[i] = n.cycleMix ?? 0;
  soa.minZoomForLabel[i] = n.minZoomForLabel ?? 0; soa.degree[i] = n.degree ?? 0;
  const c = n.color ?? "#5b73e8";
  let ci = paletteMap.get(c);
  if (ci === undefined) { ci = paletteColors.length; paletteColors.push(c); paletteMap.set(c, ci); }
  soa.colorIdx[i] = ci;
  const hTier = resolveNodeHealthTier(n);
  soa.flags[i] = (n.isHub ? 1 : 0) | (hTier === "severe" ? 2 : hTier === "warn" ? 4 : 0) | (n.isMissing ? 8 : 0);
}

function populateSoAEdgeEntries(soa, nodes, edges) {
  const N = nodes.length;
  const nodeEdges = new Array(N);
  for (let i = 0; i < N; i++) nodeEdges[i] = [];
  for (let i = 0; i < edges.length; i++) {
    const e = edges[i];
    const si = e.sourceNode?._idx ?? state.nodeIndexById.get(e.source) ?? -1;
    const ti = e.targetNode?._idx ?? state.nodeIndexById.get(e.target) ?? -1;
    soa.edgeSrcIdx[i] = si; soa.edgeTgtIdx[i] = ti; soa.edgeWeight[i] = e.weight ?? 1;
    const cat = e.category ?? (e.broken ? "broken" : "code");
    const kindCode = EDGE_CATEGORY_INDEX[cat] ?? 0;
    soa.edgeKind[i] = kindCode;
    if (si >= 0) nodeEdges[si].push(i);
    if (ti >= 0 && ti !== si) nodeEdges[ti].push(i);
    let ef = (e.isBidirectional ? 4 : 0) | (e.broken || kindCode === 5 ? 8 : 0);
    if (si >= 0 && ti >= 0) {
      if (nodes[si].fileGroup && nodes[si].fileGroup === nodes[ti].fileGroup) ef |= 1;
      if (nodes[si].dirGroup && nodes[si].dirGroup === nodes[ti].dirGroup) ef |= 2;
    }
    soa.edgeFlags[i] = ef;
  }
  state.nodeEdgeIndices = nodeEdges;
}

export function createSoABuffers(nodes, edges) {
  const N = nodes.length, M = edges.length, paletteColors = [], paletteMap = new Map();
  const soa = {
    count: N, edgeCount: M, nodesRef: nodes, edgesRef: edges, paletteColors,
    x: new Float32Array(N), y: new Float32Array(N),
    targetX: new Float32Array(N), targetY: new Float32Array(N),
    hasTarget: new Uint8Array(N), radius: new Float32Array(N), drawR: new Float32Array(N), outerR: new Float32Array(N),
    scaleOffset: new Float32Array(N), scaleVel: new Float32Array(N),
    renderAlpha: new Float32Array(N), labelAlpha: new Float32Array(N), focusMix: new Float32Array(N),
    inMix: new Float32Array(N), outMix: new Float32Array(N), pathMix: new Float32Array(N), cycleMix: new Float32Array(N),
    minZoomForLabel: new Float32Array(N), degree: new Uint32Array(N), colorIdx: new Uint16Array(N), flags: new Uint8Array(N),
    edgeSrcIdx: new Int32Array(M), edgeTgtIdx: new Int32Array(M), edgeWeight: new Float32Array(M), edgeFlags: new Uint8Array(M),
    edgeKind: new Uint8Array(M),
    edgePathMix: new Float32Array(M), edgeCycleMix: new Float32Array(M), edgeBrokenMix: new Float32Array(M), edgeOutMix: new Float32Array(M), edgeInMix: new Float32Array(M),
  };
  state.nodeIndexById.clear();
  for (let i = 0; i < N; i++) populateSoANodeEntry(soa, nodes[i], i, paletteColors, paletteMap);
  populateSoAEdgeEntries(soa, nodes, edges);
  state.soa = soa;
  state.glNodesPosVer++;
  state.glNodesVisVer++;
  state.glEdgesVer++;
  return soa;
}

export function ensureSoABuffers() {
  const nodes = state.nodes;
  const edges = state.edges;
  if (
    !state.soa ||
    state.soa.nodesRef !== nodes ||
    state.soa.edgesRef !== edges ||
    state.soa.count !== nodes.length ||
    state.soa.edgeCount !== edges.length
  ) {
    return createSoABuffers(nodes, edges);
  }
  return state.soa;
}

export function syncSoAPositionsFromNodes() {
  const soa = ensureSoABuffers();
  const nodes = state.nodes;
  for (let i = 0; i < nodes.length; i++) {
    const n = nodes[i];
    soa.x[i] = n.x ?? 0;
    soa.y[i] = n.y ?? 0;
    if (n.targetX !== undefined && n.targetY !== undefined) {
      soa.targetX[i] = n.targetX;
      soa.targetY[i] = n.targetY;
      soa.hasTarget[i] = 1;
    } else {
      soa.hasTarget[i] = 0;
    }
  }
  state.glNodesPosVer++;
  state.glEdgesVer++;
  return soa;
}

export function syncNodesPositionsFromSoA() {
  const soa = state.soa;
  if (!soa) return;
  const nodes = state.nodes;
  const xs = soa.x;
  const ys = soa.y;
  for (let i = 0; i < nodes.length; i++) {
    nodes[i].x = xs[i];
    nodes[i].y = ys[i];
  }
  state.glNodesPosVer++;
  state.glEdgesVer++;
}
