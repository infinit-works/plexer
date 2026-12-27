/**
 * Shared viewer state, Typed-Array SoA buffers, theme tokens, filters, and iterative Tarjan SCC.
 */
const PALETTE = [
    "#8fa3ff",
    "#7cd4ff",
    "#6ee7b7",
    "#d0bcff",
    "#ffba52",
    "#9ccaff",
    "#5eead4",
    "#b4befe",
    "#ffa97a",
    "#a8adbf",
];
const FILE_NODE_KINDS = new Set(["file", "doc", "manifest", "workflow", "web", "asset", "config", "other"]);
export const isFileNodeKind = FILE_NODE_KINDS.has.bind(FILE_NODE_KINDS);

export const EDGE_CATEGORIES = Object.freeze([
    { key: "code", label: "Code", index: 0, cssVar: "--edge-code" },
    { key: "doc_link", label: "Docs", index: 1, cssVar: "--edge-doc" },
    { key: "manifest_link", label: "Manifests", index: 2, cssVar: "--edge-manifest" },
    { key: "workflow_link", label: "Workflows", index: 3, cssVar: "--edge-workflow" },
    { key: "asset_link", label: "Assets", index: 4, cssVar: "--edge-asset" },
    { key: "broken", label: "Broken", index: 5, cssVar: "--edge-broken" },
]);
const EDGE_CATEGORY_INDEX = Object.freeze(Object.fromEntries(EDGE_CATEGORIES.map((c) => [c.key, c.index])));
const EDGE_LINK_KEYS = new Set(["doc_link", "manifest_link", "workflow_link", "asset_link"]);
export const classifyEdgeCategory = (edge) =>
    edge?.broken ? "broken" : EDGE_LINK_KEYS.has(String(edge?.relation || "")) ? String(edge.relation) : "code";
export const normalizeTabName = (tab) => (tab === "modules" ? "files" : tab);
export const createDefaultEdgeKindFilter = () => Object.fromEntries(EDGE_CATEGORIES.map((c) => [c.key, true]));
export const createZeroEdgeCategoryCounts = () => Object.fromEntries(EDGE_CATEGORIES.map((c) => [c.key, 0]));

export const KIND_COLORS = Object.freeze(
    Object.assign(Object.create(null), {
        file: "#8fa3ff",
        doc: "#7cd4ff",
        manifest: "#d0bcff",
        workflow: "#ffba52",
        web: "#5eead4",
        asset: "#6ee7b7",
        config: "#a8adbf",
        other: "#a8adbf",
        missing: "#ffb4ab",
        module: "#7cd4ff",
        class: "#ffba52",
        struct: "#ffa97a",
        interface: "#d0bcff",
        trait: "#e6b9e8",
        function: "#5eead4",
        method: "#6ee7b7",
        type: "#bac3ff",
        enum: "#f3c969",
        constant: "#a8adbf",
        variable: "#9498aa",
        collision: "#ffb4ab",
        changed: "#ffba52",
        affected: "#8fa3ff",
        retrieved: "#7cd4ff",
    }),
);

export const FLOW_DURATION_MS = 4000;
export const MAX_LAYOUT_CACHE = 24;
export const MAX_SOURCE_CACHE = 128;

export const VIEWER_TABS = Object.freeze({
    FILES: "files",
    SYMBOLS: "symbols",
    CONTEXT: "context",
    TREEMAP: "treemap",
});
export const sidecarState = {
    active: typeof window !== "undefined" && Boolean(window.sidecar),
    pinnedWs: "",
    workspaces: [],
    lastRev: "",
    treemapLoadedKey: "",
    revTimer: 0,
    revInFlight: false,
    treemapReqSeq: 0,
    themeOverride: null,
    lastHostLight: null,
};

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
    lastHoveredId: null,
    lastHoveredClusterKey: null,
    hoverNodeMix: 0,
    hoverClusterMix: 0,
    edgeRevealStart: 0,
    edgeRevealMix: 1,
    hasInitialLoad: false,
    loadError: null,
    sseStatus: "connected",
    selectionRipples: [],
    flowPhase: 0,
    flowUntil: 0,
    flowIntensity: 0,
    pathFlowFastUntil: 0,
    ambientFlowOnly: false,
    visualDirty: true,
    channelsSettled: false,
    channelsAreNeutral: true,
    layoutCache: new Map(),
    isMorphingPositions: false,
    pathTargetId: null,
    pathSteps: [],
    pathNodeIds: new Set(),
    pathEdgeKeys: new Set(),
    pathEdgeOrder: new Map(),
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
    lastViewportBounds: null,
    topbarHeight: 58,
    glContainersVer: 1,
    glEdgesVer: 1,
    glNodesPosVer: 1,
    glNodesVisVer: 1,
    cam: { x: 0, y: 0, k: 1 },
    camTarget: { x: 0, y: 0, k: 1, vx: 0, vy: 0, vk: 0, active: false, tau: 88 },
    focusMix: 0,
    lastFrameTime: 0,
    rafId: 0,
    themeTransition: null,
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

const DOM_IDS = [
    "topbar",
    "repo-name",
    "repo-subtitle",
    "outline-toggle-btn",
    "outline-sidebar",
    "outline-count",
    "outline-expand-all",
    "outline-collapse-all",
    "outline-close",
    "outline-list",
    "tab-files",
    "tab-symbols",
    "tab-context",
    "tab-treemap",
    "workspace-select",
    "search-input",
    "search-count",
    "quick-filter-popover",
    "scope-select",
    "btn-theme",
    "btn-help",
    "stage-progress",
    "canvas-breadcrumbs",
    "canvas-stage",
    "treemap-stage",
    "treemap-root",
    "canvas-empty",
    "canvas-hud",
    "hud-conn",
    "hud-stats",
    "hud-active-filter",
    "hud-broken-slot",
    "hud-cycles-slot",
    "hud-edges-wrap",
    "hud-edges-toggle",
    "hud-edges-popover",
    "hud-edges",
    "hud-legend-toggle",
    "hud-legend-popover",
    "hud-legend",
    "zoom-hud",
    "zoom-out-btn",
    "zoom-reset-btn",
    "zoom-in-btn",
    "zoom-fit-btn",
    "inspector",
    "insp-kind",
    "insp-scope",
    "insp-title",
    "insp-close",
    "insp-loc",
    "insp-copy",
    "insp-focus-symbols",
    "insp-open-file",
    "insp-pin-prompt",
    "insp-pin-bundle",
    "insp-controls-row",
    "insp-hops",
    "insp-trace-btn",
    "insp-trace-picker",
    "insp-trace-input",
    "insp-trace-results",
    "insp-path-box",
    "insp-sig",
    "insp-summary",
    "insp-source-box",
    "insp-sections",
    "shortcuts-modal",
    "shortcuts-close",
];
export const el = Object.assign(
    Object.fromEntries(
        DOM_IDS.map((id) => [id.replace(/-([a-z])/g, (_, c) => c.toUpperCase()), document.getElementById(id)]),
    ),
    {
        tabs: document.getElementById("view-tabs"),
        canvas: document.getElementById("graph-canvas"),
        glCanvas: document.getElementById("graph-gl-canvas"),
    },
);
export const ctx = el.canvas.getContext("2d");

let drawScheduler = () => {};
export const registerDrawScheduler = (fn) => {
    drawScheduler = typeof fn === "function" ? fn : () => {};
};
export function requestDraw() {
    state.visualDirty = true;
    drawScheduler();
}
export const requestOverlayDraw = () => drawScheduler();

export function refreshCanvasRect() {
    const r = typeof el.canvas?.getBoundingClientRect === "function" ? el.canvas.getBoundingClientRect() : null;
    return (state.canvasRect =
        r?.width > 0 && r.height > 0 ? { left: r.left, top: r.top, width: r.width, height: r.height } : null);
}
export const getCanvasRect = () =>
    state.canvasRect?.width > 0 && state.canvasRect.height > 0
        ? state.canvasRect
        : (refreshCanvasRect() ?? { left: 0, top: 0, width: 1200, height: 800 });

export function getLruMap(map, key) {
    if (!map.has(key)) return undefined;
    const val = map.get(key);
    map.delete(key);
    map.set(key, val);
    return val;
}
export function setLruMap(map, key, value, maxEntries) {
    map.delete(key);
    map.set(key, value);
    while (map.size > maxEntries) map.delete(map.keys().next().value);
}

const HTML_ESC = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
export const escapeHtml = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => HTML_ESC[c]);
export const formatInlineCode = (escaped) =>
    String(escaped ?? "").replace(/`([^`\n]+)`/g, '<code class="inline-code">$1</code>');
export const toggleSet = (set, key) => (set.has(key) ? (set.delete(key), false) : (set.add(key), true));

const LIGHT_ACCENT_MAP = Object.freeze(
    Object.assign(Object.create(null), {
        "#8fa3ff": "#3b50b2",
        "#7cd4ff": "#00658a",
        "#6ee7b7": "#006c4b",
        "#d0bcff": "#6750a4",
        "#ffba52": "#9a5600",
        "#9ccaff": "#1d5fa7",
        "#5eead4": "#006a60",
        "#b4befe": "#4958b8",
        "#ffa97a": "#a84718",
        "#a8adbf": "#55596e",
        "#ffb4ab": "#ba1a1a",
        "#bac3ff": "#4154b3",
        "#e6b9e8": "#7b3f82",
        "#f3c969": "#855d00",
        "#9498aa": "#5e6070",
        "#5b73e8": "#3b50b2",
        "#546fff": "#3b50b2",
        "#f43f5e": "#ba1a1a",
        "#93a8ff": "#3b50b2",
        "#8d90a0": "#5e6070",
    }),
);

export function resolveThemeAccentColor(hex, isLight = getCanvasTheme().isLight) {
    if (!isLight || typeof hex !== "string") return hex;
    return LIGHT_ACCENT_MAP[hex.toLowerCase()] ?? hex;
}

const CANVAS_THEME_DARK = {
    isLight: false,
    nodeStroke: "#11131a",
    labelText: "#e3e4ee",
    subLabelText: "#a4a8bc",
    activeLabelText: "#ffffff",
    brightLabelText: "#f3f4fc",
    pillBg: "#272b36",
    hullBg: "#191c24",
    hullHoverBg: "#323644",
    hullHoverText: "#e3e4ee",
    surfaceLevels: ["#191c24", "#1d2029", "#242834"],
    surfacePeripheral: "#141720",
    borderSubtle: "#2e313e",
    borderMuted: "#434654",
    cardBg: "#272b36",
    cardPeripheralBg: "#1b1e28",
    cardBorder: "#3e4252",
    highwayColor: "#828aa8",
    gridDot: "#434654",
    edgeBase: "#6d7080",
    edgeHeavy: "#a8adbf",
    edgeBroken: "#ffb4ab",
    edgeIn: "#7cd4ff",
    edgeOut: "#ffba52",
    edgePath: "#6ee7b7",
    edgePalette: ["#6d7080", "#7cd4ff", "#d0bcff", "#ffba52", "#6ee7b7", "#ffb4ab"],
    activeRingFocus: "#bac3ff",
    flowCore: "#dee1ff",
    rippleInner: "#bac3ff",
    haloHover: "#c2c5de",
    healthSevere: "#ffb4ab",
    healthWarn: "#ffba52",
};
const CANVAS_THEME_LIGHT = {
    isLight: true,
    nodeStroke: "#faf8ff",
    labelText: "#191b23",
    subLabelText: "#454653",
    activeLabelText: "#00105c",
    brightLabelText: "#191b23",
    pillBg: "#e7e6f1",
    hullBg: "#f3f2fc",
    hullHoverBg: "#dfe1fb",
    hullHoverText: "#161b2e",
    surfaceLevels: ["#f0eff9", "#e8e7f3", "#dfdeec"],
    surfacePeripheral: "#f4f3fb",
    borderSubtle: "#c5c6d4",
    borderMuted: "#9ea1b5",
    cardBg: "#ffffff",
    cardPeripheralBg: "#f5f4fc",
    cardBorder: "#b7b9cc",
    highwayColor: "#576084",
    gridDot: "#b8bac9",
    edgeBase: "#65687a",
    edgeHeavy: "#3d4054",
    edgeBroken: "#ba1a1a",
    edgeIn: "#00668a",
    edgeOut: "#9c5700",
    edgePath: "#006c4b",
    edgePalette: ["#65687a", "#00668a", "#6750a4", "#9c5700", "#006c4b", "#ba1a1a"],
    activeRingFocus: "#4154b3",
    flowCore: "#00105c",
    rippleInner: "#4154b3",
    haloHover: "#595d74",
    healthSevere: "#ba1a1a",
    healthWarn: "#9c5700",
};

function hexToRgbTuple(hex) {
    if (typeof hex !== "string" || !hex.startsWith("#")) return [91, 115, 232];
    const h = hex.length === 4 ? hex.slice(1).replace(/./g, "$&$&") : hex.slice(1, 7);
    const n = parseInt(h, 16);
    return Number.isNaN(n) ? [91, 115, 232] : [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}
function lerpHex(a, b, t) {
    if (t <= 0) return a;
    if (t >= 1 || a === b) return b;
    const c0 = hexToRgbTuple(a),
        c1 = hexToRgbTuple(b);
    const r = Math.round(c0[0] + (c1[0] - c0[0]) * t),
        g = Math.round(c0[1] + (c1[1] - c0[1]) * t),
        bl = Math.round(c0[2] + (c1[2] - c0[2]) * t);
    return `#${((1 << 24) | (r << 16) | (g << 8) | bl).toString(16).slice(1)}`;
}
function parseCssColorToHex(raw) {
    const s = String(raw ?? "").trim();
    if (/^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i.test(s))
        return s.length === 4 ? `#${s.slice(1).replace(/./g, "$&$&")}` : s.toLowerCase();
    const m = /^rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)/i.exec(s);
    if (!m) return null;
    const cl = (v) => Math.max(0, Math.min(255, Math.round(Number(v) || 0)));
    return `#${((1 << 24) | (cl(m[1]) << 16) | (cl(m[2]) << 8) | cl(m[3])).toString(16).slice(1)}`;
}

let hostThemeCacheKey = "",
    hostThemeCacheVal = null;
export function invalidateCanvasThemeCache() {
    hostThemeCacheKey = "";
    hostThemeCacheVal = null;
}

export function getBaseCanvasTheme() {
    const root = typeof document !== "undefined" ? document.documentElement : null;
    const cl = root?.classList;
    const isLight = Boolean(cl && (cl.contains("sidecar-light") || cl.contains("theme-light")));
    const base = isLight ? CANVAS_THEME_LIGHT : CANVAS_THEME_DARK;
    if (
        !cl?.contains("sidecar-host") ||
        cl.contains("sidecar-theme-override") ||
        typeof getComputedStyle !== "function"
    )
        return base;
    const cs = getComputedStyle(root);
    const bg = parseCssColorToHex(cs.getPropertyValue("--m3-s"));
    const s1 = parseCssColorToHex(cs.getPropertyValue("--m3-s1"));
    const s2 = parseCssColorToHex(cs.getPropertyValue("--m3-s2"));
    const s3 = parseCssColorToHex(cs.getPropertyValue("--m3-s3"));
    const fg = parseCssColorToHex(cs.getPropertyValue("--m3-fg"));
    const fg2 = parseCssColorToHex(cs.getPropertyValue("--m3-fg2"));
    const olv = parseCssColorToHex(cs.getPropertyValue("--m3-olv"));
    if (!bg || !s1 || !s2 || !s3) return base;
    const key = `${isLight ? 1 : 0}:${bg}:${s1}:${s2}:${s3}:${fg}:${olv}`;
    if (key === hostThemeCacheKey && hostThemeCacheVal) return hostThemeCacheVal;
    hostThemeCacheKey = key;
    hostThemeCacheVal = {
        ...base,
        nodeStroke: bg,
        labelText: fg || base.labelText,
        subLabelText: fg2 || base.subLabelText,
        pillBg: s3,
        hullBg: s1,
        surfaceLevels: [s1, s2, s3],
        surfacePeripheral: lerpHex(bg, s1, 0.55),
        cardBg: isLight ? "#ffffff" : s3,
        cardPeripheralBg: s1,
        borderSubtle: olv || base.borderSubtle,
        cardBorder: olv || base.cardBorder,
    };
    return hostThemeCacheVal;
}

const THEME_COLOR_KEYS = [
    "nodeStroke",
    "labelText",
    "subLabelText",
    "activeLabelText",
    "brightLabelText",
    "pillBg",
    "hullBg",
    "hullHoverBg",
    "hullHoverText",
    "surfacePeripheral",
    "borderSubtle",
    "borderMuted",
    "cardBg",
    "cardPeripheralBg",
    "cardBorder",
    "highwayColor",
    "gridDot",
    "edgeBase",
    "edgeHeavy",
    "edgeBroken",
    "edgeIn",
    "edgeOut",
    "edgePath",
    "activeRingFocus",
    "flowCore",
    "rippleInner",
    "haloHover",
    "healthSevere",
    "healthWarn",
];

function interpolateCanvasThemes(from, to, t) {
    const out = { isLight: t >= 0.5 ? to.isLight : from.isLight, _blendT: t };
    for (const k of THEME_COLOR_KEYS) out[k] = lerpHex(from[k], to[k], t);
    out.surfaceLevels = to.surfaceLevels.map((c, idx) => lerpHex(from.surfaceLevels[idx] ?? from.hullBg, c, t));
    out.edgePalette = to.edgePalette.map((c, idx) => lerpHex(from.edgePalette[idx] ?? from.edgeBase, c, t));
    return out;
}

export function startCanvasThemeTransition(fromTheme, toTheme, durationMs = 280) {
    state.glContainersVer++;
    state.glNodesPosVer++;
    if (!fromTheme || !toTheme || prefersReducedMotion()) {
        state.themeTransition = null;
        return;
    }
    state.themeTransition = {
        from: fromTheme,
        to: toTheme,
        startTime: performance.now(),
        duration: durationMs,
        progress: 0,
    };
}

export function getCanvasTheme() {
    const tt = state.themeTransition;
    if (tt && tt.progress < 1) {
        const t = tt.progress;
        return interpolateCanvasThemes(tt.from, tt.to, 1 - (1 - t) ** 3);
    }
    return getBaseCanvasTheme();
}

export function getEdgeCategoryColor(categoryOrIdx, theme = getCanvasTheme()) {
    const pal = theme.edgePalette ?? CANVAS_THEME_DARK.edgePalette;
    const idx = typeof categoryOrIdx === "number" ? categoryOrIdx : (EDGE_CATEGORY_INDEX[categoryOrIdx] ?? 0);
    return pal[idx] ?? pal[0];
}

export const prefersReducedMotion = () =>
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches;

export function computeHighwayMix(edgeCount, k, isNeutral) {
    if (edgeCount <= 0) return { highwayAlpha: 0, detailAlpha: 0 };
    const zoomBand = 1 - smoothstep(0.42, 0.68, k);
    if (zoomBand <= 0.004) return { highwayAlpha: 0, detailAlpha: 1 };
    const activeMode =
        !isNeutral &&
        (Boolean(state.selectedId) ||
            state.isMorphingPositions ||
            Boolean(state.search) ||
            state.pathNodeIds.size > 0 ||
            (state.highlightCycles && state.cycleNodeIds.size > 0) ||
            (state.activeTab === VIEWER_TABS.FILES && state.highlightBroken && state.brokenEdgeCount > 0));
    const focusFade = activeMode
        ? Math.min(1, Math.max(state.focusMix * 1.25, state.isMorphingPositions ? 1 : 0))
        : state.focusMix;
    const highwayAlpha = zoomBand * Math.max(0, 1 - focusFade);
    const detailAlpha = activeMode ? Math.max(1 - highwayAlpha, 0.25) : Math.max(0, 1 - highwayAlpha);
    return { highwayAlpha, detailAlpha };
}

export function parseSpanRange(span) {
    if (!span || typeof span !== "string") return null;
    const m = /^[Ll]?(\d+)(?:[-:][Ll]?(\d+))?/.exec(span.trim());
    if (!m) return null;
    const start = Number(m[1]),
        end = m[2] ? Number(m[2]) : start;
    return Number.isFinite(start) && start >= 1
        ? { start, end: Math.max(start, Number.isFinite(end) ? end : start) }
        : null;
}

const ZONE_RULES = [
    [/(?:^|\/)(?:test|tests|__tests__)\/|(?:\.|_)(?:test|spec)\.[A-Za-z0-9]+$/i, "test"],
    [/(?:^|\/)(?:scripts|bin|tools)\//i, "script"],
    [/(?:^|\/)(?:docs?|examples?)\/|\.md$/i, "docs"],
    [/(?:^|\/)(?:vendor|node_modules|dist|build|generated)\//i, "vendor"],
];
export function inferFileZone(relPath, fileHealth) {
    if (fileHealth?.zone) return String(fileHealth.zone).toLowerCase();
    const norm = String(relPath || "").replace(/\\/g, "/");
    return norm ? (ZONE_RULES.find(([re]) => re.test(norm))?.[1] ?? "production") : "production";
}

export function getIssuesForNode(n) {
    const fileHealth = n?.path ? state.health?.by_file?.[n.path] : null;
    if (!fileHealth?.count) return [];
    const all = Array.isArray(fileHealth.issues) ? fileHealth.issues : [];
    if (n.startLine == null || n.endLine == null) return all;
    return all.filter((iss) => {
        const r = parseSpanRange(iss.span);
        return r ? r.end >= n.startLine && r.start <= n.endLine : false;
    });
}

export function classifyIssueUrgency(iss) {
    const t = String(iss?.tier || "").toUpperCase();
    if (t === "T1" || t === "T2") return "severe";
    if (t === "T3" || t === "T4") return "warn";
    const sev = String(iss?.severity || "").toLowerCase();
    return sev === "critical" || sev === "high" ? "severe" : "warn";
}

export function resolveNodeHealthTier(n) {
    const fh = n?.path ? state.health?.by_file?.[n.path] : null;
    if (!fh?.count) return null;
    if (n.startLine != null && n.endLine != null) {
        const issues = getIssuesForNode(n);
        return !issues.length ? null : issues.some((iss) => classifyIssueUrgency(iss) === "severe") ? "severe" : "warn";
    }
    const mt = String(fh.max_tier || "").toUpperCase();
    if (mt === "T1" || mt === "T2" || /^(critical|high)$/i.test(fh.max_severity || "")) return "severe";
    if (mt === "T3" || mt === "T4") return "warn";
    return Array.isArray(fh.issues) && fh.issues.some((iss) => classifyIssueUrgency(iss) === "severe")
        ? "severe"
        : "warn";
}

function fuzzySubseqScore(text, query) {
    if (!query) return 1;
    const hay = String(text || "").toLowerCase(),
        q = query.toLowerCase();
    if (hay === q) return 100;
    if (hay.startsWith(q)) return 80;
    const subIdx = hay.indexOf(q);
    if (subIdx >= 0) return 60 - Math.min(30, subIdx);
    let qi = 0,
        score = 0,
        streak = 0;
    for (let i = 0; i < hay.length && qi < q.length; i++) {
        if (hay[i] === q[qi]) {
            qi++;
            score += 1 + ++streak;
        } else streak = 0;
    }
    return qi === q.length ? Math.min(45, score) : 0;
}

export function parseQuickFilterQuery(raw) {
    const parsed = { issues: [], zones: [], swarms: [], terms: [] };
    for (const tok of String(raw || "")
        .trim()
        .split(/\s+/)
        .filter(Boolean)) {
        const lower = tok.toLowerCase();
        if (lower.startsWith("@issue"))
            parsed.issues.push(lower.includes(":") ? lower.slice(lower.indexOf(":") + 1) : "");
        else if (lower.startsWith("@zone:")) {
            const v = lower.slice(6);
            if (v) parsed.zones.push(v);
        } else if (lower.startsWith("@swarm:")) {
            const v = lower.slice(7).replace(/^@/, "");
            if (v) parsed.swarms.push(v);
        } else parsed.terms.push(lower);
    }
    return parsed;
}

export function matchesNodeIssueFilter(n, issueFilters) {
    if (issueFilters.length === 0) return true;
    const fh = n.path ? state.health?.by_file?.[n.path] : null;
    const scoped = n.startLine != null ? getIssuesForNode(n) : null;
    const list = scoped ?? fh?.issues ?? [];
    if ((scoped ? scoped.length : (fh?.count ?? 0)) === 0) return false;
    return issueFilters.every(
        (det) =>
            !det ||
            list.some(
                (iss) =>
                    String(iss.detector || "")
                        .toLowerCase()
                        .includes(det) ||
                    String(iss.rule || "")
                        .toLowerCase()
                        .includes(det) ||
                    String(iss.tier || "").toLowerCase() === det ||
                    String(iss.severity || "").toLowerCase() === det ||
                    String(iss.category || "")
                        .toLowerCase()
                        .includes(det),
            ),
    );
}

function matchesNodeScopeFilters(n, parsed) {
    if (parsed.zones.length > 0) {
        const zone = inferFileZone(n.path, n.path ? state.health?.by_file?.[n.path] : null);
        if (!parsed.zones.some((z) => zone.includes(z))) return false;
    }
    if (parsed.swarms.length > 0) {
        const workers = n.raw?.workers ?? state.contextGraph?.nodes?.find((cn) => cn.relFile === n.path)?.workers ?? [];
        const names = workers.map((w) => String(w.name || "").toLowerCase());
        if (!parsed.swarms.some((sw) => names.some((wn) => wn.includes(sw)))) return false;
    }
    return true;
}

function scoreNodeFilterTerms(n, terms) {
    if (terms.length === 0) return 50;
    let total = 0;
    for (const term of terms) {
        const s = Math.max(
            fuzzySubseqScore(n.label, term),
            fuzzySubseqScore(n.path, term) * 0.85,
            fuzzySubseqScore(n.sublabel, term) * 0.6,
            String(n.raw?.summary ?? "")
                .toLowerCase()
                .includes(term)
                ? 20
                : 0,
        );
        if (s <= 0) return 0;
        total += s;
    }
    return total;
}

export const scoreNodeAgainstFilter = (n, parsed) =>
    matchesNodeIssueFilter(n, parsed.issues) && matchesNodeScopeFilters(n, parsed)
        ? scoreNodeFilterTerms(n, parsed.terms)
        : 0;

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
    const parts = String(path).replace(/\\/g, "/").replace(/^\.\//, "").split("/").filter(Boolean);
    if (parts.length <= 1) return "(root)";
    return MULTI_PACKAGE_ROOTS.has(parts[0]) && parts.length > 2 ? `${parts[0]}/${parts[1]}` : parts[0];
}

export function colorForDir(dir) {
    if (!state.dirColorMap.has(dir)) state.dirColorMap.set(dir, PALETTE[state.dirColorMap.size % PALETTE.length]);
    return state.dirColorMap.get(dir);
}

export const matchesScope = (path) =>
    !state.scopeFilter || dirGroupOf(path) === state.scopeFilter || Boolean(path?.startsWith(state.scopeFilter + "/"));

export function applyLegendFilter(items, getKey, colorFn, maxLegend = Infinity) {
    const keysSeen = [...new Set(items.map(getKey))];
    const legend = keysSeen.slice(0, maxLegend).map((k) => ({ key: k, label: k, color: colorFn(k) }));
    if (state.legendFilter && !keysSeen.includes(state.legendFilter)) state.legendFilter = null;
    return {
        legend,
        legendTotal: keysSeen.length,
        filtered: state.legendFilter ? items.filter((it) => getKey(it) === state.legendFilter) : items,
    };
}

/** Iterative Tarjan SCC in O(V + E) to detect circular dependencies without call-stack overflow. */
export function computeGraphCycles() {
    state.cycleNodeIds.clear();
    state.cycleEdgeKeys.clear();
    const nodes = state.nodes;
    if (!nodes.length) return;
    let index = 0,
        sccCount = 0,
        rootIdx = 0;
    const indices = new Map(),
        lowlink = new Map(),
        onStack = new Set(),
        sccByNode = new Map(),
        stack = [],
        callStack = [];
    const pushVisit = (id) => {
        indices.set(id, index);
        lowlink.set(id, index);
        index++;
        stack.push(id);
        onStack.add(id);
        callStack.push({ id, neighbors: Array.from(state.adjOut.get(id) ?? []), edgeIdx: 0 });
    };
    while (callStack.length > 0 || rootIdx < nodes.length) {
        if (callStack.length === 0) {
            const nextId = nodes[rootIdx++].id;
            if (!indices.has(nextId)) pushVisit(nextId);
            continue;
        }
        const frame = callStack[callStack.length - 1],
            vId = frame.id;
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
        memberIds.forEach((mId) => {
            state.cycleNodeIds.add(mId);
            sccByNode.set(mId, cid);
        });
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
    const left = state.outlineOpen && rect.width > 780 ? 328 : 24;
    const rightPad = !el.inspector.classList.contains("hidden") && rect.width > 780 ? 384 : 24;
    const topbarH = state.topbarHeight > 0 ? state.topbarHeight + 14 : 72;
    const top = Math.max(
        68,
        topbarH + (el.canvasBreadcrumbs && !el.canvasBreadcrumbs.classList.contains("hidden") ? 30 : 0),
    );
    const right = Math.max(left + 160, rect.width - rightPad);
    const bottom = Math.max(top + 120, rect.height - 56);
    return { left, right, top, bottom, centerX: (left + right) * 0.5, centerY: (top + bottom) * 0.5 };
}

export function updateZoomHudReadout() {
    if (el.zoomResetBtn) el.zoomResetBtn.textContent = `${Math.round(state.cam.k * 100)}%`;
}

export function setCameraTarget(x, y, k, animate = true, tau = 90) {
    const shouldAnimate = animate && !prefersReducedMotion();
    Object.assign(state.camTarget, { x, y, k, active: shouldAnimate, tau });
    if (!shouldAnimate) {
        Object.assign(state.cam, { x, y, k });
        state.camTarget.vx = state.camTarget.vy = state.camTarget.vk = 0;
        updateZoomHudReadout();
    }
    requestOverlayDraw();
}

function populateSoANodeEntry(soa, n, i, paletteColors, paletteMap) {
    n._idx = i;
    state.nodeIndexById.set(n.id, i);
    soa.x[i] = Number.isFinite(n.x) ? n.x : 0;
    soa.y[i] = Number.isFinite(n.y) ? n.y : 0;
    if (n.targetX !== undefined && n.targetY !== undefined) {
        soa.targetX[i] = n.targetX;
        soa.targetY[i] = n.targetY;
        soa.hasTarget[i] = 1;
    }
    const r = n.radius ?? 6;
    soa.radius[i] = r;
    soa.drawR[i] = r;
    soa.outerR[i] = r + 0.65;
    soa.hw[i] = n.hw ?? r;
    soa.hh[i] = n.hh ?? r;
    soa.renderAlpha[i] = n.renderAlpha ?? 1.0;
    soa.labelAlpha[i] = n.labelAlpha ?? 0.0;
    soa.focusMix[i] = n.focusMix ?? 0;
    soa.inMix[i] = n.inMix ?? 0;
    soa.outMix[i] = n.outMix ?? 0;
    soa.pathMix[i] = n.pathMix ?? 0;
    soa.cycleMix[i] = n.cycleMix ?? 0;
    soa.minZoomForLabel[i] = n.minZoomForLabel ?? 0;
    soa.degree[i] = n.degree ?? 0;
    const c = n.color ?? "#5b73e8";
    let ci = paletteMap.get(c);
    if (ci === undefined) {
        ci = paletteColors.length;
        paletteColors.push(c);
        paletteMap.set(c, ci);
    }
    soa.colorIdx[i] = ci;
    const hTier = resolveNodeHealthTier(n);
    soa.flags[i] =
        (n.isHub ? 1 : 0) |
        (hTier === "severe" ? 2 : hTier === "warn" ? 4 : 0) |
        (n.isMissing ? 8 : 0) |
        (n.isPeripheral ? 16 : 0);
}

function populateSoAEdgeEntries(soa, nodes, edges) {
    const nodeEdges = Array.from({ length: nodes.length }, () => []);
    for (let i = 0; i < edges.length; i++) {
        const e = edges[i];
        const si = e.sourceNode?._idx ?? state.nodeIndexById.get(e.source) ?? -1;
        const ti = e.targetNode?._idx ?? state.nodeIndexById.get(e.target) ?? -1;
        soa.edgeSrcIdx[i] = si;
        soa.edgeTgtIdx[i] = ti;
        soa.edgeWeight[i] = e.weight ?? 1;
        const kindCode = EDGE_CATEGORY_INDEX[e.category ?? (e.broken ? "broken" : "code")] ?? 0;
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
    const N = nodes.length,
        M = edges.length,
        paletteColors = [],
        paletteMap = new Map();
    const f32 = (len) => new Float32Array(len);
    const soa = {
        count: N,
        edgeCount: M,
        nodesRef: nodes,
        edgesRef: edges,
        paletteColors,
        x: f32(N),
        y: f32(N),
        targetX: f32(N),
        targetY: f32(N),
        velX: f32(N),
        velY: f32(N),
        hasTarget: new Uint8Array(N),
        radius: f32(N),
        drawR: f32(N),
        outerR: f32(N),
        hw: f32(N),
        hh: f32(N),
        scaleOffset: f32(N),
        scaleVel: f32(N),
        renderAlpha: f32(N),
        labelAlpha: f32(N),
        focusMix: f32(N),
        inMix: f32(N),
        outMix: f32(N),
        pathMix: f32(N),
        cycleMix: f32(N),
        minZoomForLabel: f32(N),
        degree: new Uint32Array(N),
        colorIdx: new Uint16Array(N),
        flags: new Uint8Array(N),
        edgeSrcIdx: new Int32Array(M),
        edgeTgtIdx: new Int32Array(M),
        edgeWeight: f32(M),
        edgeFlags: new Uint8Array(M),
        edgeKind: new Uint8Array(M),
        edgePathMix: f32(M),
        edgeCycleMix: f32(M),
        edgeBrokenMix: f32(M),
        edgeOutMix: f32(M),
        edgeInMix: f32(M),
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
    const s = state.soa;
    if (
        !s ||
        s.nodesRef !== state.nodes ||
        s.edgesRef !== state.edges ||
        s.count !== state.nodes.length ||
        s.edgeCount !== state.edges.length
    ) {
        return createSoABuffers(state.nodes, state.edges);
    }
    return s;
}

export function syncSoAPositionsFromNodes() {
    const soa = ensureSoABuffers();
    for (let i = 0; i < state.nodes.length; i++) {
        const n = state.nodes[i],
            r = n.radius ?? 6;
        soa.x[i] = n.x ?? 0;
        soa.y[i] = n.y ?? 0;
        soa.radius[i] = r;
        soa.drawR[i] = r;
        if (soa.hw) soa.hw[i] = n.hw ?? r;
        if (soa.hh) soa.hh[i] = n.hh ?? r;
        if (n.isPeripheral) soa.flags[i] |= 16;
        else soa.flags[i] &= ~16;
        const hasT = n.targetX !== undefined && n.targetY !== undefined;
        soa.hasTarget[i] = hasT ? 1 : 0;
        if (hasT) {
            soa.targetX[i] = n.targetX;
            soa.targetY[i] = n.targetY;
        }
        if (soa.velX) soa.velX[i] = 0;
        if (soa.velY) soa.velY[i] = 0;
    }
    state.glNodesPosVer++;
    state.glEdgesVer++;
    return soa;
}

export function syncNodesPositionsFromSoA() {
    const soa = state.soa;
    if (!soa) return;
    for (let i = 0; i < state.nodes.length; i++) {
        state.nodes[i].x = soa.x[i];
        state.nodes[i].y = soa.y[i];
    }
    state.glNodesPosVer++;
    state.glEdgesVer++;
}
