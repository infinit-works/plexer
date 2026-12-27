/**
 * Zero-dependency ESM entrypoint for `plexer viz`.
 * Coordinates view builders, camera & input controls, theme & HUD wiring, and live reload.
 */
import {
    el,
    state,
    sidecarState,
    VIEWER_TABS,
    KIND_COLORS,
    isFileNodeKind,
    classifyEdgeCategory,
    normalizeTabName,
    createZeroEdgeCategoryCounts,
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
    getBaseCanvasTheme,
    invalidateCanvasThemeCache,
    startCanvasThemeTransition,
} from "./state.js";
import { indexWiringGraph, applyCodeGraphDelta, fetchOrReadEmbeddedGraphs, connectSseUpdates } from "./transport.js";
import {
    buildSpatialQuadtree,
    screenToWorld,
    hitTestNode,
    hitTestClusterHeader,
    hitTestClusterContainer,
} from "./quadtree.js";
import {
    rebuildClusterHulls,
    updateClusterHullsFast,
    runWarmLayout,
    restoreOrComputeLayout,
    rebindContainerMembers,
} from "./layout.js";
import { assignLabelZoomThresholds, buildBundledEdges, invalidateFocusCache, syncNodeVisualTargets } from "./lod.js";
import { drawCanvas, initOptionalWebGL2Pass } from "./renderer.js";
import { isPerfHudEnabled, recordVizPerfSample } from "./gl-renderer.js";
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
    setTreemapSearchQuery,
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
let themeAnimTimer = 0;

function setLoadingProgress(active) {
    el.stageProgress?.classList.toggle("hidden", !active);
}

function runInstantThemeChange(fn) {
    const root = document.documentElement;
    root.classList.add("theme-switching");
    try {
        fn();
        void root.offsetHeight;
    } finally {
        root.classList.remove("theme-switching");
    }
}

function updateThemeButtonLabel(isLight) {
    if (!el.btnTheme) return;
    const lbl = isLight ? "Switch to dark theme" : "Switch to light theme";
    el.btnTheme.title = lbl;
    el.btnTheme.setAttribute("aria-label", lbl);
}

function refreshThemeDependentUi(isImmediateCanvas = false) {
    invalidateCanvasThemeCache();
    state.glContainersVer++;
    state.glNodesPosVer++;
    if (state.hasInitialLoad) {
        renderLegend();
        renderOutlineView(true);
    }
    if (state.activeTab === VIEWER_TABS.TREEMAP) renderNativeTreemap();
    else if (isImmediateCanvas) drawCanvas();
    else requestDraw();
}

function applyStandaloneTheme(mode) {
    const isLight = mode === "light";
    runInstantThemeChange(() => {
        document.documentElement.classList.toggle("theme-light", isLight);
        document.body?.classList.toggle("theme-light", isLight);
        document.documentElement.dataset.theme = isLight ? "light" : "dark";
        updateThemeButtonLabel(isLight);
    });
    refreshThemeDependentUi(false);
}

function runAnimatedThemeSwitch(applyDom) {
    const root = document.documentElement;
    if (prefersReducedMotion()) {
        runInstantThemeChange(applyDom);
        refreshThemeDependentUi(false);
        return;
    }
    if (typeof document.startViewTransition === "function" && typeof root.animate === "function") {
        const rect = el.btnTheme?.getBoundingClientRect?.();
        const cx = rect && rect.width > 0 ? rect.left + rect.width * 0.5 : window.innerWidth - 44;
        const cy = rect && rect.height > 0 ? rect.top + rect.height * 0.5 : 28;
        const maxR = Math.hypot(Math.max(cx, window.innerWidth - cx), Math.max(cy, window.innerHeight - cy));
        try {
            const vt = document.startViewTransition(() => {
                applyDom();
                state.themeTransition = null;
                refreshThemeDependentUi(true);
            });
            vt.ready
                .then(() => {
                    root.animate(
                        { clipPath: [`circle(0px at ${cx}px ${cy}px)`, `circle(${maxR}px at ${cx}px ${cy}px)`] },
                        {
                            duration: 460,
                            easing: "cubic-bezier(0.2, 0, 0, 1)",
                            pseudoElement: "::view-transition-new(root)",
                        },
                    );
                })
                .catch(() => {});
            return;
        } catch {
            /* fall through to critically damped color crossfade */
        }
    }
    const prevTheme = getBaseCanvasTheme();
    root.classList.add("theme-animating");
    clearTimeout(themeAnimTimer);
    themeAnimTimer = setTimeout(() => root.classList.remove("theme-animating"), 320);
    applyDom();
    invalidateCanvasThemeCache();
    startCanvasThemeTransition(prevTheme, getBaseCanvasTheme(), 280);
    if (state.hasInitialLoad) {
        renderLegend();
        renderOutlineView(true);
    }
    if (state.activeTab === VIEWER_TABS.TREEMAP) renderNativeTreemap();
    else requestDraw();
}

function toggleColorTheme() {
    const root = document.documentElement;
    const nextLight = !(root.classList.contains("theme-light") || root.classList.contains("sidecar-light"));
    if (sidecarState.active) {
        runAnimatedThemeSwitch(() => {
            sidecarState.themeOverride = nextLight ? "light" : "dark";
            root.classList.add("sidecar-theme-override");
            root.classList.toggle("sidecar-light", nextLight);
            updateThemeButtonLabel(nextLight);
        });
        return;
    }
    const mode = nextLight ? "light" : "dark";
    try {
        localStorage.setItem(THEME_STORAGE_KEY, mode);
    } catch {
        /* ignore */
    }
    runAnimatedThemeSwitch(() => {
        root.classList.toggle("theme-light", nextLight);
        document.body?.classList.toggle("theme-light", nextLight);
        root.dataset.theme = mode;
        updateThemeButtonLabel(nextLight);
    });
}

function syncSearchPlaceholder() {
    if (!el.searchInput) return;
    const compact = typeof window !== "undefined" && window.innerWidth <= 520;
    el.searchInput.placeholder =
        state.activeTab === VIEWER_TABS.TREEMAP
            ? compact
                ? "Filter files…"
                : "Filter treemap (/ or ⌘K)"
            : compact
              ? "Search…"
              : "Filter or jump (/ or ⌘K)";
}

function syncTopbarHeightVar() {
    syncSearchPlaceholder();
    const rect = el.topbar?.getBoundingClientRect();
    if (rect?.height > 0) {
        state.topbarHeight = Math.ceil(rect.bottom);
        document.documentElement.style.setProperty("--topbar-h", `${state.topbarHeight}px`);
    }
}

let treemapResizeRafId = 0;
function isGraphMostlyOffScreen(bounds) {
    const soa = state.soa;
    if (!soa || soa.count === 0) return false;
    let minX = Infinity,
        maxX = -Infinity,
        minY = Infinity,
        maxY = -Infinity;
    for (let i = 0; i < soa.count; i++) {
        const x = soa.x[i],
            y = soa.y[i],
            r = soa.radius[i] || 6;
        if (x - r < minX) minX = x - r;
        if (x + r > maxX) maxX = x + r;
        if (y - r < minY) minY = y - r;
        if (y + r > maxY) maxY = y + r;
    }
    const { x: cx, y: cy, k } = state.cam;
    const sx0 = minX * k + cx,
        sx1 = maxX * k + cx,
        sy0 = minY * k + cy,
        sy1 = maxY * k + cy;
    const ovW = Math.max(0, Math.min(sx1, bounds.right) - Math.max(sx0, bounds.left));
    const ovH = Math.max(0, Math.min(sy1, bounds.bottom) - Math.max(sy0, bounds.top));
    const gArea = Math.max(1, (sx1 - sx0) * (sy1 - sy0));
    const vArea = Math.max(1, (bounds.right - bounds.left) * (bounds.bottom - bounds.top));
    return ovW * ovH < 0.2 * Math.min(gArea, vArea);
}

function scheduleViewportResize() {
    syncTopbarHeightVar();
    if (state.activeTab === VIEWER_TABS.TREEMAP) {
        if (!treemapResizeRafId) {
            const runTm = () => {
                treemapResizeRafId = 0;
                if (state.activeTab === VIEWER_TABS.TREEMAP) renderNativeTreemap();
            };
            treemapResizeRafId =
                typeof requestAnimationFrame === "function" ? requestAnimationFrame(runTm) : (runTm(), 0);
        }
        return;
    }
    const prev = state.lastViewportBounds;
    const nextRect = refreshCanvasRect();
    if (!nextRect) return;
    if (nextRect.width <= 780 && state.outlineOpen && ((prev && prev.width > 780) || state.selectedId))
        toggleOutlineSidebar(false);
    const nextBounds = getUnobstructedViewportBounds(nextRect);
    if (prev && (Math.abs(prev.width - nextRect.width) > 0.5 || Math.abs(prev.height - nextRect.height) > 0.5)) {
        const dx = nextBounds.centerX - prev.centerX;
        const dy = nextBounds.centerY - prev.centerY;
        state.cam.x += dx;
        state.cam.y += dy;
        if (state.camTarget.active) {
            state.camTarget.x += dx;
            state.camTarget.y += dy;
        }
        state.lastViewportBounds = {
            width: nextRect.width,
            height: nextRect.height,
            centerX: nextBounds.centerX,
            centerY: nextBounds.centerY,
        };
        if (isGraphMostlyOffScreen(nextBounds)) {
            fitToScreen(false);
            drawCanvas();
            return;
        }
        drawCanvas();
        return;
    }
    state.lastViewportBounds = {
        width: nextRect.width,
        height: nextRect.height,
        centerX: nextBounds.centerX,
        centerY: nextBounds.centerY,
    };
    requestOverlayDraw();
}

function updateSseConnectionBadge(status) {
    if (!el.hudConn) return;
    const ok = status === "connected";
    el.hudConn.classList.toggle("hidden", ok);
    el.hudConn.classList.toggle("is-error", !ok && status !== "reconnecting");
    el.hudConn.textContent = ok ? "" : status === "reconnecting" ? "Reconnecting…" : "Disconnected";
}

function resolveFilePathForEndpoint(endpointId, fileIdByPath) {
    if (!endpointId) return null;
    const node = state.wiringById.get(endpointId);
    if (node?.path) return node.path;
    if (state.wiringFileByPath?.has(endpointId) || fileIdByPath?.has(endpointId)) return endpointId;
    if (typeof endpointId === "string" && endpointId.startsWith("file:")) {
        const stripped = endpointId.slice(5);
        if (state.wiringFileByPath?.has(stripped) || fileIdByPath?.has(stripped)) return stripped;
    }
    return null;
}

function recordBrokenGhost(ghosts, srcId, srcFile, e) {
    const rawTarget =
        String(e?.target || e?.rawRef || "unknown")
            .trim()
            .replace(/^missing:/, "")
            .replace(/\\/g, "/")
            .replace(/^\.\//, "") || "unknown";
    const tgtId = `missing:${rawTarget}`;
    let ghost = ghosts.get(tgtId);
    if (!ghost) {
        const parts = rawTarget.split("/").filter(Boolean);
        ghost = {
            id: tgtId,
            name: parts.at(-1) || rawTarget,
            path: rawTarget,
            kind: "missing",
            isMissing: true,
            dirGroup: parts.length > 1 ? dirGroupOf(rawTarget) : "(missing)",
            brokenRefs: [],
        };
        ghosts.set(tgtId, ghost);
    }
    ghost.brokenRefs.push({
        sourceId: srcId,
        sourceFile: srcFile,
        rawRef: e.rawRef ?? rawTarget,
        refKind: e.refKind ?? "",
        reason: e.reason ?? "target file missing",
        sites: Array.isArray(e.sites) ? e.sites : [],
        relation: e.relation || "broken",
    });
    return tgtId;
}

function appendAggEdgeMeta(agg, e) {
    agg.weight++;
    const rel = e.relation || "calls";
    agg.relations[rel] = (agg.relations[rel] ?? 0) + 1;
    if (Array.isArray(e.sites))
        for (let s = 0; s < e.sites.length && agg.sites.length < 40; s++) agg.sites.push(e.sites[s]);
    if (e.rawRef && !agg.rawRefs.includes(e.rawRef) && agg.rawRefs.length < 20) agg.rawRefs.push(e.rawRef);
    if (e.reason && !agg.reasons.includes(e.reason) && agg.reasons.length < 10) agg.reasons.push(e.reason);
}

function aggregateFilesViewEdges(rawEdges, allowedFiles, fileIdByPath) {
    const aggregated = new Map(),
        ghosts = new Map();
    for (const e of rawEdges ?? []) {
        const srcFile = resolveFilePathForEndpoint(e.source, fileIdByPath);
        if (!srcFile || !allowedFiles.has(srcFile)) continue;
        const srcId = fileIdByPath.get(srcFile) ?? srcFile,
            tgtFile = resolveFilePathForEndpoint(e.target, fileIdByPath);
        let tgtId = null,
            isVirtualGhost = false;
        if (tgtFile && allowedFiles.has(tgtFile)) {
            if (srcFile === tgtFile || e.relation === "defines" || e.relation === "contains") continue;
            tgtId = fileIdByPath.get(tgtFile) ?? tgtFile;
        } else if (e.broken) {
            tgtId = recordBrokenGhost(ghosts, srcId, srcFile, e);
            isVirtualGhost = true;
        } else continue;
        const cat = classifyEdgeCategory(e),
            key = `${srcId}\0${tgtId}\0${cat}`;
        let agg = aggregated.get(key);
        if (!agg)
            aggregated.set(
                key,
                (agg = {
                    source: srcId,
                    target: tgtId,
                    category: cat,
                    broken: cat === "broken" || Boolean(e.broken),
                    weight: 0,
                    relations: Object.create(null),
                    sites: [],
                    rawRefs: [],
                    reasons: [],
                    isVirtualGhost,
                }),
            );
        appendAggEdgeMeta(agg, e);
    }
    return { aggregated, ghosts };
}

function filterFilesViewEdges(aggregated, ghosts) {
    const filter = state.edgeKindFilter ?? {},
        edges = [],
        activeGhosts = new Set(),
        deg = new Map();
    for (const agg of aggregated.values()) {
        if (filter[agg.category] === false) continue;
        edges.push({
            source: agg.source,
            target: agg.target,
            weight: agg.weight,
            category: agg.category,
            broken: agg.broken,
            relations: agg.relations,
            relation: Object.keys(agg.relations).join(", "),
            sites: agg.sites,
            rawRefs: agg.rawRefs,
            reasons: agg.reasons,
        });
        deg.set(agg.source, (deg.get(agg.source) ?? 0) + agg.weight);
        deg.set(agg.target, (deg.get(agg.target) ?? 0) + agg.weight);
        if (agg.broken) {
            state.brokenNodeIds.add(agg.source);
            state.brokenNodeIds.add(agg.target);
        }
        if (ghosts.has(agg.target)) activeGhosts.add(agg.target);
    }
    return { edges, activeGhosts, deg };
}

export function buildFilesView() {
    const cg = state.codeGraph,
        counts = createZeroEdgeCategoryCounts();
    state.edgeCategoryCounts = counts;
    state.brokenEdgeCount = 0;
    state.brokenNodeIds.clear();
    if (!cg?.nodes?.length) {
        return {
            nodes: [],
            edges: [],
            legend: [],
            empty: state.loadError
                ? `${state.loadError}. Check the plexer viz server and reload.`
                : "No wiring graph found — run `plexer build` first.",
        };
    }
    const allFiles = cg.nodes.filter((n) => isFileNodeKind(n.kind) && matchesScope(n.path));
    const colorByKind = state.fileColorBy === "kind";
    const {
        legend,
        legendTotal,
        filtered: fileNodes,
    } = colorByKind
        ? applyLegendFilter(
              allFiles,
              (f) => f.kind || "file",
              (k) => KIND_COLORS[k] ?? "#5b73e8",
              12,
          )
        : applyLegendFilter(allFiles, (f) => dirGroupOf(f.path), colorForDir, 12);
    const allowedFiles = new Set(fileNodes.map((n) => n.path)),
        fileIdByPath = new Map(fileNodes.map((n) => [n.path, n.id]));
    const { aggregated, ghosts } = aggregateFilesViewEdges(cg.edges, allowedFiles, fileIdByPath);
    for (const agg of aggregated.values()) counts[agg.category] = (counts[agg.category] ?? 0) + 1;
    state.edgeCategoryCounts = counts;
    state.brokenEdgeCount = counts.broken ?? 0;
    if (state.brokenEdgeCount === 0) state.highlightBroken = false;

    const { edges, activeGhosts, deg } = filterFilesViewEdges(aggregated, ghosts);
    const hideOrphans = Boolean(state.hideOrphans),
        nodes = [];
    for (const f of fileNodes) {
        const d = deg.get(f.id) ?? 0;
        if (hideOrphans && d === 0) continue;
        const group = dirGroupOf(f.path),
            fKind = f.kind || "file",
            symCount = (state.fileSymbols.get(f.path) ?? []).length;
        nodes.push({
            id: f.id,
            label: f.name || f.path.split("/").pop() || f.id,
            sublabel: colorByKind ? fKind : group,
            dirGroup: group,
            fileGroup: f.path,
            kind: fKind,
            path: f.path,
            span: f.span,
            color: colorByKind ? (KIND_COLORS[fKind] ?? "#5b73e8") : colorForDir(group),
            radius: Math.max(7, Math.min(22, 6 + Math.sqrt(symCount * 1.5 + d * 0.6))),
            degree: d,
            symCount,
            isMissing: false,
            raw: f,
        });
    }
    for (const gid of activeGhosts) {
        const g = ghosts.get(gid),
            d = deg.get(gid) ?? 0;
        if (hideOrphans && d === 0) continue;
        nodes.push({
            id: g.id,
            label: g.name,
            sublabel: "missing",
            dirGroup: g.dirGroup,
            fileGroup: g.path,
            kind: "missing",
            path: g.path,
            span: "",
            color: KIND_COLORS.missing ?? "#f43f5e",
            radius: Math.max(7.5, Math.min(18, 6.5 + Math.sqrt(d * 1.4))),
            degree: d,
            symCount: 0,
            isMissing: true,
            brokenRefCount: g.brokenRefs.length,
            raw: g,
        });
    }
    return {
        nodes,
        edges,
        legend,
        legendTotal,
        empty: nodes.length
            ? null
            : hideOrphans
              ? "No files have visible links — turn off Hide orphans or enable more edge categories."
              : "No files match the current filter.",
    };
}

export function buildSymbolsView() {
    const cg = state.codeGraph;
    if (!cg?.nodes?.length) {
        return {
            nodes: [],
            edges: [],
            legend: [],
            empty: state.loadError
                ? `${state.loadError}. Check the plexer viz server and reload.`
                : "No wiring graph found — run `plexer build` first.",
        };
    }
    const {
        legend,
        legendTotal,
        filtered: allSyms,
    } = applyLegendFilter(
        cg.nodes.filter((n) => !isFileNodeKind(n.kind) && matchesScope(n.path)),
        (n) => n.kind,
        (k) => KIND_COLORS[k] ?? "#546fff",
    );
    const symSet = new Set(allSyms.map((n) => n.id)),
        deg = new Map(),
        edges = [];
    for (const e of cg.edges ?? []) {
        if (!symSet.has(e.source) || !symSet.has(e.target) || e.source === e.target) continue;
        deg.set(e.source, (deg.get(e.source) ?? 0) + 1);
        deg.set(e.target, (deg.get(e.target) ?? 0) + 1);
        edges.push({ source: e.source, target: e.target, weight: 1, relation: e.relation });
    }
    const nodes = allSyms.map((s) => {
        const d = deg.get(s.id) ?? 0,
            r = parseSpanRange(s.span);
        return {
            id: s.id,
            label: s.name,
            sublabel: s.path.split("/").pop(),
            dirGroup: dirGroupOf(s.path),
            fileGroup: s.path,
            kind: s.kind,
            path: s.path,
            span: s.span,
            startLine: r?.start ?? null,
            endLine: r?.end ?? null,
            color: KIND_COLORS[s.kind] ?? "#546fff",
            radius: Math.max(5.5, Math.min(18, 5 + Math.sqrt(d * 1.4))),
            degree: d,
            raw: s,
        };
    });
    return { nodes, edges, legend, legendTotal, empty: nodes.length ? null : "No symbols match the current filter." };
}

export function buildContextView() {
    const g = state.contextGraph;
    if (!g?.nodes?.length)
        return {
            nodes: [],
            edges: [],
            legend: [],
            empty: g?.meta?.emptyNote ?? "No context / blast nodes to display.",
        };
    const { legend, filtered: rawNodes } = applyLegendFilter(
        g.nodes,
        (n) => n.type ?? "concept",
        (k) => KIND_COLORS[k] ?? "#546fff",
    );
    const ids = new Set(rawNodes.map((n) => n.id ?? n.slug)),
        deg = new Map();
    const edges = (g.edges ?? [])
        .filter((e) => ids.has(e.source) && ids.has(e.target))
        .map((e) => {
            deg.set(e.source, (deg.get(e.source) ?? 0) + 1);
            deg.set(e.target, (deg.get(e.target) ?? 0) + 1);
            return { source: e.source, target: e.target, weight: 1, relation: e.relation, description: e.description };
        });
    const nodes = rawNodes.map((n) => {
        const id = n.id ?? n.slug,
            kind = n.type ?? "concept",
            d = deg.get(id) ?? 0;
        const fs = n.sources?.[0]?.path ?? n.sources?.[0] ?? "";
        const path = n.relFile || n.file || (typeof fs === "string" ? fs.split(" · ")[0].split(":")[0] : "");
        return {
            id,
            label: n.name ?? id,
            sublabel: kind,
            dirGroup: kind,
            fileGroup: path || kind,
            kind,
            path,
            span: "",
            color: KIND_COLORS[kind] ?? "#546fff",
            radius: Math.max(9, Math.min(22, 9 + Math.sqrt(d * 2))),
            degree: d,
            raw: n,
        };
    });
    return { nodes, edges, legend, empty: nodes.length ? null : "No nodes match filter." };
}

function addCentroidAcc(map, key, x, y) {
    if (!key) return;
    let a = map.get(key);
    if (!a) map.set(key, (a = { sx: 0, sy: 0, count: 0 }));
    a.sx += x;
    a.sy += y;
    a.count++;
}

function seedAnimatedNodeMorphPositions(prevPosById, prevFileAcc, prevDirAcc) {
    rebuildClusterHulls();
    for (const n of state.nodes) {
        n.targetX = n.x;
        n.targetY = n.y;
        const same = prevPosById.get(n.id),
            fa = prevFileAcc.get(n.fileGroup),
            da = prevDirAcc.get(n.dirGroup);
        if (same) {
            n.x = same.x;
            n.y = same.y;
            n.renderAlpha = same.renderAlpha ?? 0.9;
            n.labelAlpha = same.labelAlpha ?? 0;
            n.focusMix = same.focusMix ?? 0;
        } else if (fa?.count) {
            const fx = fa.sx / fa.count,
                fy = fa.sy / fa.count;
            n.x = fx + (n.targetX - fx) * 0.14;
            n.y = fy + (n.targetY - fy) * 0.14;
            n.renderAlpha = 0.08;
            n.labelAlpha = 0;
            n.focusMix = 0;
        } else if (da?.count) {
            n.x = (da.sx / da.count) * 0.65 + n.targetX * 0.35;
            n.y = (da.sy / da.count) * 0.65 + n.targetY * 0.35;
            n.renderAlpha = 0.04;
            n.labelAlpha = 0;
            n.focusMix = 0;
        } else {
            n.x = n.targetX * 0.86;
            n.y = n.targetY * 0.86;
            n.renderAlpha = 0;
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

function indexActiveViewEdges(edges) {
    for (const e of edges) {
        e.sourceNode = state.nodeById.get(e.source) ?? null;
        e.targetNode = state.nodeById.get(e.target) ?? null;
        e.edgeKey = `${e.source}→${e.target}`;
        let o = state.adjOut.get(e.source);
        if (!o) state.adjOut.set(e.source, (o = new Set()));
        o.add(e.target);
        let i = state.adjIn.get(e.target);
        if (!i) state.adjIn.set(e.target, (i = new Set()));
        i.add(e.source);
    }
    for (const e of edges) e.isBidirectional = Boolean(state.adjOut.get(e.target)?.has(e.source));
}

function applyPreservedNodeLayout(prevPosById) {
    let needsLayout = !state.clusterTree || !state.clusterContainers.length;
    for (const n of state.nodes) {
        const prev = prevPosById.get(n.id);
        if (prev && prev.hw > 0 && prev.hh > 0)
            Object.assign(n, {
                x: prev.x,
                y: prev.y,
                w: prev.w,
                h: prev.h,
                hw: prev.hw,
                hh: prev.hh,
                radius: prev.radius ?? Math.max(prev.hw, prev.hh),
                isPeripheral: prev.isPeripheral ?? n.isPeripheral,
                containerKey: prev.containerKey ?? null,
                _containers: prev._containers ?? [],
                renderAlpha: prev.renderAlpha,
                labelAlpha: prev.labelAlpha,
                focusMix: prev.focusMix,
            });
        else needsLayout = true;
    }
    if (needsLayout) runWarmLayout();
    else {
        rebindContainerMembers(state.nodes);
        syncSoAPositionsFromNodes();
    }
    buildBundledEdges();
    state.hullsDirty = true;
    buildSpatialQuadtree(state.nodes);
    syncNodeVisualTargets(false);
    requestDraw();
}

function rebuildActiveView(resetLayout = true) {
    clearShortestPath();
    clearFocusedCluster();
    state.hoveredId = state.lastHoveredId = null;
    state.hoveredClusterKey = state.lastHoveredClusterKey = null;
    state.hoverNodeMix = state.hoverClusterMix = 0;
    state.edgeRevealStart = 0;
    state.edgeRevealMix = 1;
    invalidateFocusCache();
    const isTreemap = state.activeTab === VIEWER_TABS.TREEMAP;
    document.body.classList.toggle("treemap-active", isTreemap);
    el.inspControlsRow?.classList.toggle("hidden", isTreemap);
    syncSearchPlaceholder();
    if (isTreemap) {
        el.quickFilterPopover?.classList.add("hidden");
        el.canvasStage.classList.add("hidden");
        el.canvasHud?.classList.add("hidden");
        el.zoomHud?.classList.add("hidden");
        el.outlineSidebar?.classList.add("collapsed");
        el.treemapStage?.classList.remove("hidden");
        setTreemapSearchQuery(el.searchInput?.value ?? state.search);
        void ensureTreemapLoaded().catch(() => {});
        return;
    }
    el.outlineSidebar?.classList.toggle("collapsed", !state.outlineOpen);
    document.body.classList.toggle("outline-open", state.outlineOpen);
    el.treemapStage?.classList.add("hidden");
    el.canvasStage.classList.remove("hidden");
    el.canvasHud?.classList.remove("hidden");
    el.zoomHud?.classList.remove("hidden");
    refreshCanvasRect();

    const prevPosById = new Map(),
        prevFileAcc = new Map(),
        prevDirAcc = new Map();
    for (const old of state.nodes) {
        if (!Number.isFinite(old.x) || !Number.isFinite(old.y)) continue;
        prevPosById.set(old.id, old);
        addCentroidAcc(prevFileAcc, old.fileGroup, old.x, old.y);
        addCentroidAcc(prevDirAcc, old.dirGroup, old.x, old.y);
    }
    const built =
        state.activeTab === VIEWER_TABS.FILES
            ? buildFilesView()
            : state.activeTab === VIEWER_TABS.SYMBOLS
              ? buildSymbolsView()
              : buildContextView();
    state.nodes = built.nodes;
    state.edges = built.edges;
    state.legend = built.legend;
    state.legendTotal = built.legendTotal ?? built.legend.length;
    state.nodeById = new Map(built.nodes.map((n) => [n.id, n]));
    state.adjIn = new Map();
    state.adjOut = new Map();
    state.bundledEdges = [];
    state.channelsAreNeutral = true;
    if (state.activeTab === VIEWER_TABS.CONTEXT && state.selectedId && !state.nodeById.has(state.selectedId))
        closeInspector(false);
    assignLabelZoomThresholds(state.nodes);
    indexActiveViewEdges(built.edges);
    createSoABuffers(state.nodes, state.edges);
    computeGraphCycles();
    updateSearchMatches();
    el.canvasEmpty.textContent = built.empty || "";
    el.canvasEmpty.classList.toggle("hidden", !built.empty);
    el.hudStats.textContent = `${built.nodes.length.toLocaleString()} nodes · ${built.edges.length.toLocaleString()} edges`;
    renderLegend();

    if (!resetLayout) {
        applyPreservedNodeLayout(prevPosById);
        return;
    }
    restoreOrComputeLayout();
    buildBundledEdges();
    const shouldAnimate =
        state.hasInitialLoad && prevPosById.size > 0 && state.nodes.length <= 2500 && !prefersReducedMotion();
    state.hasInitialLoad = true;
    if (shouldAnimate) seedAnimatedNodeMorphPositions(prevPosById, prevFileAcc, prevDirAcc);
    else {
        state.hullsDirty = true;
        buildSpatialQuadtree(state.nodes);
        fitToScreen(false);
        syncNodeVisualTargets(true);
        requestDraw();
    }
}

function setActiveTab(rawTab, pushHistory = false) {
    const tab = normalizeTabName(rawTab);
    if (tab === "outline") {
        toggleOutlineSidebar(true);
        if (!state.hasInitialLoad) setActiveTab(VIEWER_TABS.FILES, pushHistory);
        else syncUrlHash(pushHistory);
        return;
    }
    if (state.activeTab !== tab) state.legendFilter = null;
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
    if (typeof document !== "undefined" && document.hidden) {
        state.lastFrameTime = 0;
        return;
    }
    if (state.ambientFlowOnly && !state.visualDirty && state.lastFrameTime && now - state.lastFrameTime < 44) {
        state.rafId = requestAnimationFrame(tick);
        return;
    }
    const dt = state.lastFrameTime ? Math.min(64, Math.max(4, now - state.lastFrameTime)) : 16;
    state.lastFrameTime = now;
    const t0 = isPerfHudEnabled() ? performance.now() : 0;
    const moving = syncNodeVisualTargets(false, dt);
    drawCanvas();
    if (t0) recordVizPerfSample(dt, performance.now() - t0, moving, now);
    if (moving) state.rafId = requestAnimationFrame(tick);
    else state.lastFrameTime = 0;
}
if (typeof document !== "undefined")
    document.addEventListener?.("visibilitychange", () => {
        if (!document.hidden && (state.pathNodeIds.size > 0 || state.camTarget.active || !state.channelsSettled))
            requestOverlayDraw();
    });

registerDrawScheduler(() => {
    if (!state.rafId) state.rafId = requestAnimationFrame(tick);
});
registerOutlineNavigation({ openInspector, centerOnNode, closeInspector });
registerInspectorViewActions({ setActiveTab, rebuildActiveView });
registerTreemapSelectHandler((path) => {
    const t = path ? (state.wiringById.get(path) ?? state.wiringFileByPath?.get(path)) : null;
    if (t) openInspector(t.id, false, true);
});

function zoomToScale(nextK) {
    const bounds = getUnobstructedViewportBounds(getCanvasRect());
    const cam = state.camTarget.active ? state.camTarget : state.cam;
    const k = Math.min(5, Math.max(0.03, nextK));
    setCameraTarget(
        bounds.centerX - ((bounds.centerX - cam.x) / cam.k) * k,
        bounds.centerY - ((bounds.centerY - cam.y) / cam.k) * k,
        k,
        true,
    );
}
const zoomByFactor = (f) => zoomToScale((state.camTarget.active ? state.camTarget.k : state.cam.k) * f);

const flashBtnTimers = new WeakMap();

function flashBtnText(btn, doneLabel, idleLabel, ms = 1200) {
    if (!btn) return;
    const prev = flashBtnTimers.get(btn);
    if (prev) clearTimeout(prev);
    btn.textContent = doneLabel;
    flashBtnTimers.set(
        btn,
        setTimeout(() => {
            flashBtnTimers.delete(btn);
            btn.textContent = idleLabel;
        }, ms),
    );
}

function copyTextWithFeedback(text, btn, idleLabel, doneLabel = "Copied") {
    if (!btn || !navigator.clipboard?.writeText) return;
    navigator.clipboard
        .writeText(text)
        .then(() => flashBtnText(btn, doneLabel, idleLabel))
        .catch(() => {
            btn.textContent = idleLabel;
        });
}

function toggleHudPopover(which, forceOpen) {
    const pairs = { legend: [el.hudLegendPopover, el.hudLegendToggle], edges: [el.hudEdgesPopover, el.hudEdgesToggle] };
    const [pop, btn] = pairs[which],
        [otherPop, otherBtn] = pairs[which === "legend" ? "edges" : "legend"];
    if (!pop || !btn) return;
    const open = typeof forceOpen === "boolean" ? forceOpen : pop.classList.contains("hidden");
    if (open && otherPop && !otherPop.classList.contains("hidden")) {
        otherPop.classList.add("hidden");
        otherBtn?.setAttribute("aria-expanded", "false");
    }
    if (open) {
        pop.classList.remove("align-right");
        const btnRect = btn.getBoundingClientRect?.();
        const estW = Math.max(256, pop.offsetWidth || 280);
        if (btnRect && btnRect.left + estW > window.innerWidth - 12 && btnRect.right - estW >= 8) {
            pop.classList.add("align-right");
        }
    }
    pop.classList.toggle("hidden", !open);
    btn.setAttribute("aria-expanded", String(open));
}

function toggleShortcutsModal(forceOpen) {
    if (!el.shortcutsModal) return;
    const open = typeof forceOpen === "boolean" ? forceOpen : el.shortcutsModal.classList.contains("hidden");
    if (open) {
        toggleHudPopover("legend", false);
        toggleHudPopover("edges", false);
    }
    el.shortcutsModal.classList.toggle("hidden", !open);
}

function pinSidecarComment(btn, comment, idleLabel, delay = 1200) {
    const loc = el.inspLoc.textContent || state.selectedRelFile;
    const repoLabel = state.contextGraph?.meta?.repoName || "plexer";
    window.sidecar.ui.addArtifactComment({
        uri: state.selectedFileUri,
        pageTitle: `${repoLabel}:${state.selectedRelFile}`,
        selection: loc,
        comment,
    });
    flashBtnText(btn, "Pinned", idleLabel, delay);
}

function resolveCurrentPreviewNode(nodeId) {
    const t = nodeId || state.selectedId;
    return (
        state.wiringById.get(t) ??
        state.wiringFileByPath?.get(t) ??
        (state.selectedRelFile
            ? (state.wiringById.get(state.selectedRelFile) ?? state.wiringFileByPath?.get(state.selectedRelFile))
            : null)
    );
}

function handleOutlineListClick(ev) {
    const moreDir = ev.target.closest("[data-outline-more-dir]");
    if (moreDir) {
        expandOutlineDirCap(moreDir.dataset.outlineMoreDir);
        return;
    }
    const moreFile = ev.target.closest("[data-outline-more-file]");
    if (moreFile) {
        expandOutlineFileCap(moreFile.dataset.outlineMoreFile);
        return;
    }
    const focusBtn = ev.target.closest("[data-focus-cluster]");
    if (focusBtn) {
        ev.stopPropagation();
        focusClusterByKey(focusBtn.dataset.focusCluster);
        return;
    }
    const fileChev = ev.target.closest("[data-toggle-file]");
    if (fileChev) {
        ev.stopPropagation();
        const fid = fileChev.dataset.toggleFile,
            collapsed = toggleSet(state.collapsedFiles, fid),
            wrap = fileChev.closest(".outline-file");
        wrap?.classList.toggle("collapsed", collapsed);
        wrap?.setAttribute("aria-expanded", String(!collapsed));
        if (!collapsed) hydrateOutlineFileEl(wrap, fid);
        return;
    }
    const dirHdr = ev.target.closest("[data-toggle-dir]");
    if (dirHdr) {
        const dir = dirHdr.dataset.toggleDir,
            collapsed = toggleSet(state.collapsedDirs, dir),
            wrap = dirHdr.closest(".outline-dir");
        wrap?.classList.toggle("collapsed", collapsed);
        wrap?.setAttribute("aria-expanded", String(!collapsed));
        if (!collapsed) hydrateOutlineDirEl(wrap, dir);
        return;
    }
    const row = ev.target.closest("[data-node-id]");
    if (row) jumpToNodeId(row.dataset.nodeId, false);
}

function handleInspectorClick(ev) {
    const more = ev.target.closest("[data-expand-edges]");
    if (more) {
        expandInspectorEdgeSection(more.dataset.expandEdges);
        return;
    }
    const conv = ev.target.closest("[data-worker-conv]");
    if (conv) {
        if (conv.dataset.workerConv) window.sidecar?.ui?.toggleConversation?.(conv.dataset.workerConv);
        return;
    }
    const issueRow = ev.target.closest("[data-issue-span]");
    if (issueRow) {
        const path = issueRow.dataset.issuePath || state.selectedRelFile,
            span = issueRow.dataset.issueSpan || "L1";
        if (ev.target.closest("[data-open-issue-line]")) {
            openSidecarFileAt(path, span);
            return;
        }
        state.focusedIssue = {
            path,
            span,
            detector: issueRow.dataset.issueDet || "",
            tier: issueRow.dataset.issueTier || "",
            severity: issueRow.dataset.issueSev || "",
            summary: issueRow.dataset.issueSummary || "",
        };
        const r = parseSpanRange(span),
            wNode = state.wiringById.get(state.selectedId) ?? (path ? state.wiringById.get(path) : null);
        if (wNode) fetchAndRenderSource(wNode, r ? `L${Math.max(1, r.start - 5)}-L${r.end + 12}` : span);
        return;
    }
    const item = ev.target.closest("[data-jump-id]");
    if (item) jumpToNodeId(item.dataset.jumpId);
}

function handleInspectorSourceClick(ev) {
    const retry = ev.target.closest("[data-source-retry]");
    if (retry) {
        const w = resolveCurrentPreviewNode(retry.dataset.sourceRetry);
        if (w) fetchAndRenderSource(w, null, true);
        return;
    }
    const expand = ev.target.closest("[data-source-expand]");
    if (expand) {
        const nid = expand.dataset.sourceExpand;
        if (state.sourceExpanded.has(nid) || state.focusedIssue) {
            state.sourceExpanded.delete(nid);
            state.focusedIssue = null;
        } else state.sourceExpanded.add(nid);
        const w = resolveCurrentPreviewNode(nid);
        if (w) fetchAndRenderSource(w);
        return;
    }
    if (ev.target.closest("[data-source-collapse]")) {
        state.sourceCollapsed = !state.sourceCollapsed;
        const w = resolveCurrentPreviewNode(state.selectedId);
        if (w) fetchAndRenderSource(w);
        return;
    }
    const copy = ev.target.closest("[data-source-copy]");
    if (!copy) return;
    const lines = [
        ...(el.inspSourceBox.querySelector(".insp-source-code")?.querySelectorAll(".insp-code-line") ?? []),
    ].map((r) => r.lastElementChild?.textContent ?? "");
    copyTextWithFeedback(lines.join("\n"), copy, "Copy code", "Copied");
}

function activateOnEnterOrSpace(ev) {
    if (ev.key !== "Enter" && ev.key !== " ") return;
    const target = ev.target.closest("[data-jump-id], [data-issue-span], [data-node-id], [data-toggle-dir]");
    if (target && target.tagName !== "BUTTON") {
        ev.preventDefault();
        target.click();
    }
}

let pendingHoverX = 0,
    pendingHoverY = 0,
    hoverRafId = 0,
    lastCursor = "grab",
    activePointerId = null;
const setCanvasCursor = (next) => {
    if (next !== lastCursor) {
        lastCursor = next;
        el.canvas.style.cursor = next;
    }
};

function wireCanvasPointerEvents() {
    let clickedNode = null,
        clickedHullHeader = null,
        pointerMoved = false;
    const processHover = () => {
        hoverRafId = 0;
        if (state.panning) return;
        const wp = screenToWorld(pendingHoverX, pendingHoverY);
        const hit = hitTestNode(pendingHoverX, pendingHoverY, wp);
        const hdr = !hit ? hitTestClusterHeader(pendingHoverX, pendingHoverY, wp) : null;
        const ctr = !hit && !hdr ? hitTestClusterContainer(pendingHoverX, pendingHoverY, wp) : null;
        const nextHover = hit?.id ?? null,
            nextHull = hdr?.key ?? ctr?.key ?? null;
        setCanvasCursor(nextHover || hdr ? "pointer" : "grab");
        if (nextHover !== state.hoveredId || nextHull !== state.hoveredClusterKey) {
            state.hoveredId = nextHover;
            state.hoveredClusterKey = nextHull;
            requestOverlayDraw();
        }
    };
    el.canvas.addEventListener("pointerdown", (ev) => {
        if (activePointerId !== null || ev.button !== 0) return;
        activePointerId = ev.pointerId;
        state.pointerDownPos = { x: ev.clientX, y: ev.clientY };
        pointerMoved = false;
        const wp = screenToWorld(ev.clientX, ev.clientY);
        clickedNode = hitTestNode(ev.clientX, ev.clientY, wp);
        clickedHullHeader = clickedNode ? null : hitTestClusterHeader(ev.clientX, ev.clientY, wp);
        state.panning = true;
        state.panStart = { x: ev.clientX, y: ev.clientY, camX: state.cam.x, camY: state.cam.y };
        try {
            el.canvas.setPointerCapture(ev.pointerId);
        } catch {
            /* ignore */
        }
    });
    el.canvas.addEventListener("pointermove", (ev) => {
        if (activePointerId !== null && ev.pointerId !== activePointerId) return;
        if (state.panning) {
            if (
                !pointerMoved &&
                Math.hypot(ev.clientX - state.pointerDownPos.x, ev.clientY - state.pointerDownPos.y) < 3
            )
                return;
            pointerMoved = true;
            clickedNode = null;
            clickedHullHeader = null;
            state.camTarget.active = false;
            state.camTarget.vx = state.camTarget.vy = state.camTarget.vk = 0;
            setCanvasCursor("grabbing");
            state.cam.x = state.camTarget.x = state.panStart.camX + (ev.clientX - state.panStart.x);
            state.cam.y = state.camTarget.y = state.panStart.camY + (ev.clientY - state.panStart.y);
            requestOverlayDraw();
            return;
        }
        if (state.pathNodeIds.size > 0) {
            state.pathFlowFastUntil = performance.now() + 8000;
            state.ambientFlowOnly = false;
        }
        pendingHoverX = ev.clientX;
        pendingHoverY = ev.clientY;
        if (!hoverRafId) hoverRafId = requestAnimationFrame(processHover);
    });
    el.canvas.addEventListener("pointerleave", () => {
        if (hoverRafId) {
            cancelAnimationFrame(hoverRafId);
            hoverRafId = 0;
        }
        if (state.hoveredId || state.hoveredClusterKey) {
            state.hoveredId = state.hoveredClusterKey = null;
            setCanvasCursor("grab");
            requestOverlayDraw();
        }
    });
    el.canvas.addEventListener("pointerup", (ev) => {
        if (activePointerId !== null && ev.pointerId !== activePointerId) return;
        activePointerId = null;
        const wasMoved = pointerMoved,
            node = clickedNode,
            hull = clickedHullHeader;
        pointerMoved = false;
        clickedNode = null;
        clickedHullHeader = null;
        if (!state.panning) return;
        state.panning = false;
        setCanvasCursor(node || hull ? "pointer" : "grab");
        if (wasMoved) return;
        if (node) {
            if (ev.shiftKey && state.selectedId && state.selectedId !== node.id) traceShortestPathTo(node.id);
            else {
                openInspector(node.id, true);
                ensureNodeComfortableInView(node);
            }
            return;
        }
        if (hull) {
            focusClusterByKey(hull.key);
            if (state.wiringById.has(hull.key)) openInspector(hull.key, true);
            return;
        }
        if (state.pathTargetId) {
            clearShortestPath();
            requestDraw();
        } else closeInspector(true);
    });
    el.canvas.addEventListener("pointercancel", () => {
        activePointerId = null;
        pointerMoved = false;
        clickedNode = null;
        clickedHullHeader = null;
        state.panning = false;
        setCanvasCursor("grab");
    });
    el.canvas.addEventListener("dblclick", (ev) => {
        const wp = screenToWorld(ev.clientX, ev.clientY),
            hit = hitTestNode(ev.clientX, ev.clientY, wp);
        if (hit) {
            if (
                (state.activeTab === VIEWER_TABS.FILES && !hit.isMissing && (hit.symCount ?? 0) > 0) ||
                state.activeTab === VIEWER_TABS.SYMBOLS
            )
                focusInSymbolsView(hit.id);
            else {
                openInspector(hit.id, true);
                centerOnNode(hit, true);
            }
            return;
        }
        const c =
            hitTestClusterHeader(ev.clientX, ev.clientY, wp) ?? hitTestClusterContainer(ev.clientX, ev.clientY, wp);
        if (c) {
            focusClusterByKey(c.key);
            if (state.wiringById.has(c.key)) openInspector(c.key, true);
        }
    });
    el.canvas.addEventListener(
        "wheel",
        (ev) => {
            ev.preventDefault();
            const ms = ev.deltaMode === 1 ? 16 : ev.deltaMode === 2 ? 400 : 1,
                dx = ev.deltaX * ms,
                dy = ev.deltaY * ms;
            if (!ev.ctrlKey && Math.abs(dx) > 0.5) {
                state.camTarget.active = false;
                state.camTarget.vx = state.camTarget.vy = state.camTarget.vk = 0;
                state.cam.x = state.camTarget.x = state.cam.x - dx;
                state.cam.y = state.camTarget.y = state.cam.y - dy;
                requestOverlayDraw();
                return;
            }
            const rect = getCanvasRect(),
                mx = ev.clientX - rect.left,
                my = ev.clientY - rect.top;
            const cam = state.camTarget.active ? state.camTarget : state.cam;
            const nextK = Math.min(5, Math.max(0.03, cam.k * Math.exp(-dy * (ev.ctrlKey ? 0.0085 : 0.0014))));
            setCameraTarget(mx - ((mx - cam.x) / cam.k) * nextK, my - ((my - cam.y) / cam.k) * nextK, nextK, true, 38);
        },
        { passive: false },
    );
}

function clearSearchInput() {
    state.search = "";
    el.searchInput.value = "";
    if (state.activeTab === VIEWER_TABS.TREEMAP) setTreemapSearchQuery("");
    else updateSearchMatches();
    syncUrlHash(false);
}

function handleEscapeKey() {
    if (el.shortcutsModal && !el.shortcutsModal.classList.contains("hidden")) toggleShortcutsModal(false);
    else if (el.quickFilterPopover && !el.quickFilterPopover.classList.contains("hidden")) {
        el.quickFilterPopover.classList.add("hidden");
        el.searchInput?.setAttribute("aria-expanded", "false");
        el.searchInput?.blur();
    } else if (el.hudEdgesPopover && !el.hudEdgesPopover.classList.contains("hidden")) toggleHudPopover("edges", false);
    else if (el.hudLegendPopover && !el.hudLegendPopover.classList.contains("hidden"))
        toggleHudPopover("legend", false);
    else if (el.inspTracePicker && !el.inspTracePicker.classList.contains("hidden"))
        el.inspTracePicker.classList.add("hidden");
    else if (state.pathTargetId) {
        clearShortestPath();
        requestDraw();
    } else if (state.selectedId) closeInspector(true);
    else if (state.search) clearSearchInput();
    else if (state.highlightBroken) {
        state.highlightBroken = false;
        renderLegend();
        requestDraw();
    } else if (state.highlightCycles) {
        state.highlightCycles = false;
        renderLegend();
        requestDraw();
    } else if (state.legendFilter) {
        state.legendFilter = null;
        rebuildActiveView(true);
    } else if (state.focusedClusterKey) fitToScreen(true);
}

const CANVAS_NAV_KEYS = {
    f: () => fitToScreen(true),
    F: () => fitToScreen(true),
    0: () => zoomToScale(1),
    "=": () => zoomByFactor(1.25),
    "+": () => zoomByFactor(1.25),
    "-": () => zoomByFactor(0.8),
    _: () => zoomByFactor(0.8),
};

function handleGlobalKeydown(ev) {
    if ((ev.metaKey || ev.ctrlKey) && ev.key.toLowerCase() === "k") {
        ev.preventDefault();
        el.searchInput.focus();
        el.searchInput.select();
        renderQuickFilterPopover();
        return;
    }
    if (ev.key === "Escape") {
        handleEscapeKey();
        return;
    }
    if (
        ev.ctrlKey ||
        ev.metaKey ||
        ev.altKey ||
        ev.target?.closest?.("input, textarea, select, [contenteditable='true']")
    )
        return;
    if (ev.key === "?") {
        ev.preventDefault();
        toggleShortcutsModal();
        return;
    }
    if (ev.key === "/") {
        ev.preventDefault();
        el.searchInput.focus();
        el.searchInput.select();
        renderQuickFilterPopover();
        return;
    }
    if (ev.key === "[" || ev.key === "o" || ev.key === "O") {
        ev.preventDefault();
        toggleOutlineSidebar();
        return;
    }
    if (ev.key >= "1" && ev.key <= "4") {
        const visibleTabs = [...(el.tabs?.querySelectorAll(".tab:not(.hidden)") ?? [])];
        const btn = visibleTabs[Number(ev.key) - 1];
        if (btn?.dataset?.tab) setActiveTab(btn.dataset.tab, true);
        return;
    }
    if (state.activeTab !== VIEWER_TABS.TREEMAP) CANVAS_NAV_KEYS[ev.key]?.();
}

function wireEvents() {
    if (!sidecarState.active) {
        let saved = "";
        try {
            saved = localStorage.getItem(THEME_STORAGE_KEY) || "";
        } catch {
            /* ignore */
        }
        applyStandaloneTheme(saved === "light" ? "light" : "dark");
    }
    initOptionalWebGL2Pass();

    const clickMap = [
        [el.outlineToggleBtn, () => toggleOutlineSidebar()],
        [el.outlineClose, () => toggleOutlineSidebar(false)],
        [
            el.outlineExpandAll,
            () => {
                state.collapsedDirs.clear();
                renderOutlineView(true);
            },
        ],
        [
            el.outlineCollapseAll,
            () => {
                const files = state.outlineSortedFiles.length
                    ? state.outlineSortedFiles
                    : (state.codeGraph?.nodes ?? []).filter((n) => isFileNodeKind(n.kind));
                const anyExp = files.some(
                    (f) => (state.fileSymbols.get(f.path) ?? []).length > 0 && !state.collapsedFiles.has(f.id),
                );
                for (const f of files) state.collapsedFiles.add(f.id);
                if (!anyExp) for (const d of state.outlineByDir?.keys() ?? []) state.collapsedDirs.add(d);
                renderOutlineView(true);
            },
        ],
        [el.btnTheme, toggleColorTheme],
        [el.btnHelp, () => toggleShortcutsModal()],
        [el.shortcutsClose, () => toggleShortcutsModal(false)],
        [el.zoomInBtn, () => zoomByFactor(1.25)],
        [el.zoomOutBtn, () => zoomByFactor(0.8)],
        [el.zoomResetBtn, () => zoomToScale(1)],
        [el.zoomFitBtn, () => fitToScreen(true)],
        [
            el.hudActiveFilter,
            () => {
                state.legendFilter = null;
                rebuildActiveView(true);
            },
        ],
        [
            el.inspClose,
            () => {
                clearShortestPath();
                closeInspector(true);
            },
        ],
        [el.inspCopy, () => copyTextWithFeedback(el.inspLoc.textContent ?? "", el.inspCopy, "Copy", "Copied")],
        [el.inspOpenFile, () => openSidecarFileAt(state.selectedRelFile, state.selectedSpan)],
        [
            el.inspFocusSymbols,
            () => {
                if (!state.selectedId) return;
                const t = state.wiringById.has(state.selectedId)
                    ? state.selectedId
                    : state.selectedRelFile && state.wiringById.has(state.selectedRelFile)
                      ? state.selectedRelFile
                      : null;
                if (t) focusInSymbolsView(t);
            },
        ],
        [
            el.inspPinPrompt,
            () => {
                if (state.selectedFileUri && window.sidecar?.ui?.addArtifactComment)
                    pinSidecarComment(
                        el.inspPinPrompt,
                        `Inspect \`${el.inspLoc.textContent || state.selectedRelFile}\``,
                        "Pin",
                    );
            },
        ],
        [
            el.inspPinBundle,
            () => {
                const bundle = buildSidecarContextBundle();
                if (sidecarState.active && state.selectedFileUri && window.sidecar?.ui?.addArtifactComment)
                    pinSidecarComment(el.inspPinBundle, bundle, "Pin context", 1400);
                else copyTextWithFeedback(bundle, el.inspPinBundle, "Copy context", "Copied");
            },
        ],
        [
            el.inspTraceBtn,
            () => {
                if (!el.inspTracePicker) return;
                const opening = el.inspTracePicker.classList.contains("hidden");
                el.inspTracePicker.classList.toggle("hidden", !opening);
                if (opening) {
                    if (el.inspTraceInput) el.inspTraceInput.value = "";
                    renderTracePickerResults("");
                    el.inspTraceInput?.focus();
                }
            },
        ],
    ];
    for (const [node, fn] of clickMap) node?.addEventListener("click", fn);

    el.tabs.addEventListener("click", (ev) => {
        const b = ev.target.closest(".tab");
        if (b) setActiveTab(b.dataset.tab, true);
    });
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
    el.shortcutsModal?.addEventListener("click", (ev) => {
        if (ev.target === el.shortcutsModal) toggleShortcutsModal(false);
    });
    document.addEventListener("click", (ev) => {
        if (
            el.hudLegendPopover &&
            !el.hudLegendPopover.classList.contains("hidden") &&
            !ev.target.closest("#hud-legend-popover") &&
            !ev.target.closest("#hud-legend-toggle")
        )
            toggleHudPopover("legend", false);
        if (
            el.hudEdgesPopover &&
            !el.hudEdgesPopover.classList.contains("hidden") &&
            !ev.target.closest("#hud-edges-wrap")
        )
            toggleHudPopover("edges", false);
    });
    el.canvasHud?.addEventListener("click", (ev) => {
        const t = ev.target;
        if (t.closest("#hud-legend-toggle")) {
            ev.stopPropagation();
            toggleHudPopover("legend");
            return;
        }
        if (t.closest("#hud-edges-toggle")) {
            ev.stopPropagation();
            toggleHudPopover("edges");
            return;
        }
        if (t.closest("[data-broken-toggle]")) {
            state.highlightBroken = !state.highlightBroken;
            if (state.highlightBroken && state.edgeKindFilter.broken === false) {
                state.edgeKindFilter.broken = true;
                rebuildActiveView(true);
                return;
            }
            renderLegend();
            requestDraw();
            return;
        }
        if (t.closest("[data-cycle-toggle]")) {
            state.highlightCycles = !state.highlightCycles;
            renderLegend();
            requestDraw();
            return;
        }
        const leg = t.closest("[data-legend-key]");
        if (leg) {
            state.legendFilter = state.legendFilter === leg.dataset.legendKey ? null : leg.dataset.legendKey;
            toggleHudPopover("legend", false);
            rebuildActiveView(true);
            return;
        }
        if (t.closest("#hud-edges")) ev.stopPropagation();
        const cat = t.closest("[data-edge-cat]")?.dataset.edgeCat;
        if (cat && Object.hasOwn(state.edgeKindFilter, cat)) {
            state.edgeKindFilter[cat] = !state.edgeKindFilter[cat];
            if (cat === "broken" && !state.edgeKindFilter.broken) state.highlightBroken = false;
            rebuildActiveView(cat === "broken" || state.hideOrphans);
            return;
        }
        if (t.closest("[data-toggle-orphans]")) {
            state.hideOrphans = !state.hideOrphans;
            rebuildActiveView(true);
            return;
        }
        const col = t.closest("[data-color-by]")?.dataset.colorBy;
        if (col) {
            const m = col === "kind" ? "kind" : "dir";
            if (state.fileColorBy !== m) {
                state.fileColorBy = m;
                state.legendFilter = null;
                rebuildActiveView(false);
            }
        }
    });
    el.canvasBreadcrumbs?.addEventListener("click", (ev) => {
        if (ev.target.closest("[data-crumb-fit]")) fitToScreen(true);
        else {
            const b = ev.target.closest("[data-crumb-key]");
            if (b) focusClusterByKey(b.dataset.crumbKey);
        }
    });

    let searchTimer = 0;
    el.searchInput.addEventListener("input", () => {
        clearTimeout(searchTimer);
        searchTimer = setTimeout(() => {
            state.search = el.searchInput.value.trim();
            if (state.activeTab === VIEWER_TABS.TREEMAP) {
                setTreemapSearchQuery(state.search);
                if (el.searchCount) el.searchCount.textContent = "";
            } else updateSearchMatches();
            syncUrlHash(false);
        }, 45);
    });
    el.searchInput.addEventListener("focus", () => {
        if (state.activeTab !== VIEWER_TABS.TREEMAP) renderQuickFilterPopover();
    });
    el.searchInput.addEventListener("blur", () =>
        setTimeout(() => {
            if (document.activeElement !== el.searchInput) {
                el.quickFilterPopover?.classList.add("hidden");
                el.searchInput?.setAttribute("aria-expanded", "false");
            }
        }, 150),
    );
    el.quickFilterPopover?.addEventListener("mousedown", (ev) => {
        const chip = ev.target.closest("[data-qf-token]");
        if (chip) {
            ev.preventDefault();
            const tok = chip.dataset.qfToken,
                pfx = tok.split(":")[0].toLowerCase() + ":";
            const next = el.searchInput.value
                .trim()
                .split(/\s+/)
                .filter((p) => p && !p.toLowerCase().startsWith(pfx));
            next.push(tok);
            el.searchInput.value = next.join(" ") + " ";
            state.search = el.searchInput.value.trim();
            updateSearchMatches();
            syncUrlHash(false);
            el.searchInput.focus();
            return;
        }
        const hit = ev.target.closest("[data-qf-jump]");
        if (hit) {
            ev.preventDefault();
            el.quickFilterPopover.classList.add("hidden");
            el.searchInput.blur();
            jumpToNodeId(hit.dataset.qfJump, true);
        }
    });
    el.searchInput.addEventListener("keydown", (ev) => {
        if (ev.key === "Enter") {
            ev.preventDefault();
            if (state.quickFilterHitIndex >= 0 && state.searchMatches[state.quickFilterHitIndex]) {
                el.quickFilterPopover?.classList.add("hidden");
                el.searchInput.blur();
                jumpToNodeId(state.searchMatches[state.quickFilterHitIndex].id, true);
            } else cycleSearchMatch(ev.shiftKey ? -1 : 1);
        } else if (ev.key === "ArrowDown" || ev.key === "ArrowUp") {
            ev.preventDefault();
            const step = ev.key === "ArrowDown" ? 1 : -1;
            if (state.searchMatches.length > 0 && !el.quickFilterPopover?.classList.contains("hidden")) {
                const max = Math.min(8, state.searchMatches.length);
                state.quickFilterHitIndex = (state.quickFilterHitIndex + step + max) % max;
                renderQuickFilterPopover();
            } else cycleSearchMatch(step);
        } else if (ev.key === "Escape") {
            ev.stopPropagation();
            if (el.quickFilterPopover && !el.quickFilterPopover.classList.contains("hidden")) {
                el.quickFilterPopover.classList.add("hidden");
                el.searchInput?.setAttribute("aria-expanded", "false");
            } else if (el.searchInput.value) clearSearchInput();
            el.searchInput.blur();
        }
    });

    el.inspHops?.addEventListener("click", (ev) => {
        const b = ev.target.closest("[data-hop]");
        if (!b) return;
        state.hopDepth = b.dataset.hop === "all" ? Infinity : Number(b.dataset.hop) || 1;
        for (const p of el.inspHops.querySelectorAll(".hop-pill")) p.classList.toggle("active", p === b);
        if (!prefersReducedMotion()) {
            state.flowUntil = performance.now() + FLOW_DURATION_MS;
            state.flowIntensity = 1;
        }
        requestDraw();
    });
    el.inspTraceInput?.addEventListener("input", () => renderTracePickerResults(el.inspTraceInput.value));
    el.inspTraceInput?.addEventListener("keydown", (ev) => {
        if (ev.key === "Escape") {
            ev.stopPropagation();
            el.inspTracePicker?.classList.add("hidden");
        } else if (ev.key === "Enter") {
            const f = el.inspTraceResults?.querySelector("[data-trace-target]");
            if (f) traceShortestPathTo(f.dataset.traceTarget);
        }
    });
    el.inspTraceResults?.addEventListener("click", (ev) => {
        const h = ev.target.closest("[data-trace-target]");
        if (h) traceShortestPathTo(h.dataset.traceTarget);
    });
    el.inspPathBox?.addEventListener("click", (ev) => {
        if (ev.target.closest("[data-clear-path]")) {
            clearShortestPath();
            requestDraw();
        } else {
            const s = ev.target.closest("[data-jump-id]");
            if (s) jumpToNodeId(s.dataset.jumpId);
        }
    });
    el.inspSourceBox?.addEventListener("click", handleInspectorSourceClick);
    el.inspSections.addEventListener("click", handleInspectorClick);
    el.inspSections.addEventListener("keydown", activateOnEnterOrSpace);
    el.inspPathBox?.addEventListener("keydown", activateOnEnterOrSpace);
    el.outlineList.addEventListener("click", handleOutlineListClick);
    el.outlineList.addEventListener("keydown", activateOnEnterOrSpace);
    el.outlineList.addEventListener("pointerover", (ev) => {
        const row = ev.target.closest("[data-node-id]");
        if (row) {
            const nid = row.dataset.nodeId,
                cid = state.nodeById.has(nid)
                    ? nid
                    : row.dataset.filePath && state.nodeById.has(row.dataset.filePath)
                      ? row.dataset.filePath
                      : null;
            const ck = row.dataset.filePath ?? null;
            if (state.hoveredId !== cid || state.hoveredClusterKey !== ck) {
                state.hoveredId = cid;
                state.hoveredClusterKey = ck;
                requestOverlayDraw();
            }
            return;
        }
        const dh = ev.target.closest("[data-toggle-dir]");
        if (dh && state.hoveredClusterKey !== dh.dataset.toggleDir) {
            state.hoveredId = null;
            state.hoveredClusterKey = dh.dataset.toggleDir;
            requestOverlayDraw();
        }
    });
    el.outlineList.addEventListener("pointerleave", () => {
        if (state.hoveredId || state.hoveredClusterKey) {
            state.hoveredId = state.hoveredClusterKey = null;
            requestOverlayDraw();
        }
    });

    wireCanvasPointerEvents();
    if (typeof ResizeObserver !== "undefined") {
        if (el.canvas) new ResizeObserver(scheduleViewportResize).observe(el.canvas);
        if (el.topbar) {
            new ResizeObserver(scheduleViewportResize).observe(el.topbar);
            syncTopbarHeightVar();
        }
    }
    window.addEventListener("resize", scheduleViewportResize);
    window.addEventListener("popstate", () => applyUrlHash(true));
    window.addEventListener("keydown", handleGlobalKeydown);
}

function clearReloadCaches() {
    state.sourceCache.clear();
    state.layoutCache.clear();
    state.outlineCachedGraph = null;
    state.lastOutlineKey = "";
    sidecarState.treemapLoadedKey = "";
}

function syncShortcutsViewsDesc(entries) {
    const desc = document.getElementById("shortcuts-views-desc");
    const keysEl = document.getElementById("shortcuts-views-keys");
    const active = entries.filter(([, on]) => on);
    const names = active.map(([n]) => n);
    if (desc && names.length) desc.textContent = `Switch view (${names.join(", ")})`;
    if (keysEl && names.length) {
        keysEl.innerHTML = names.length > 1 ? `<kbd>1</kbd>–<kbd>${names.length}</kbd>` : `<kbd>1</kbd>`;
    }
    active.forEach(([, , btn], idx) => {
        if (btn?.title) btn.title = btn.title.replace(/\(\d+\)$/, `(${idx + 1})`);
    });
}

function syncAvailableTabs(meta) {
    const cgNodes = state.codeGraph?.nodes ?? [],
        hasCode = cgNodes.length > 0;
    const allowed = Array.isArray(meta.tabs) ? new Set(meta.tabs.map(normalizeTabName)) : null;
    const allow = (...keys) => !allowed || keys.some((k) => allowed.has(k));
    const hasFileNodes = cgNodes.some((n) => isFileNodeKind(n.kind)) || hasCode;
    const showFiles = hasFileNodes && allow("code", "files");
    const showSyms = cgNodes.some((n) => !isFileNodeKind(n.kind)) && allow("code", "symbols");
    const showOutline = hasFileNodes && allow("outline", "code", "files");
    const showCtx =
        ((state.contextGraph?.nodes?.length ?? 0) > 0 ||
            meta.defaultTab === "context" ||
            (!hasCode && !window.__PLEXER_DATA__?.treemapData) ||
            sidecarState.active) &&
        allow("context");
    const showTm =
        (window.__PLEXER_DATA__ ? Boolean(window.__PLEXER_DATA__.treemapData) : hasCode) && allow("treemap", "code");
    el.tabFiles?.classList.toggle("hidden", !showFiles);
    el.tabSymbols?.classList.toggle("hidden", !showSyms);
    el.tabContext?.classList.toggle("hidden", !showCtx);
    el.tabTreemap?.classList.toggle("hidden", !showTm);
    syncShortcutsViewsDesc([
        ["Files", showFiles, el.tabFiles],
        ["Symbols", showSyms, el.tabSymbols],
        ["Blast", showCtx, el.tabContext],
        ["Treemap", showTm, el.tabTreemap],
    ]);
    el.outlineToggleBtn?.classList.toggle("hidden", !showOutline);
    const syncOutline = () => toggleOutlineSidebar(showOutline ? state.outlineOpen : false);
    if (!state.hasInitialLoad) runInstantThemeChange(syncOutline);
    else syncOutline();
    const nd = normalizeTabName(meta.defaultTab);
    const defaultTab =
        nd === "treemap" && showTm
            ? "treemap"
            : (!(showFiles || showSyms) || nd === "context") && showCtx
              ? "context"
              : showFiles
                ? "files"
                : showSyms
                  ? "symbols"
                  : showTm
                    ? "treemap"
                    : null;
    return { hasCode, showFiles, showOutline, defaultTab };
}

async function loadGraphs(isReload = false) {
    const prevHadCode = (state.codeGraph?.nodes?.length ?? 0) > 0;
    setLoadingProgress(true);
    try {
        if (!(await fetchOrReadEmbeddedGraphs())) return;
        const meta = state.contextGraph?.meta ?? {};
        el.repoName.textContent = meta.repoName ?? "repository";
        el.repoSubtitle.textContent = meta.subtitle ?? "";
        el.repoSubtitle.classList.toggle("hidden", !meta.subtitle);
        if (meta.repoName) document.title = `${meta.repoName} — plexer viz`;
        if (sidecarState.active && sidecarState.workspaces.length >= 2)
            renderWorkspaceSelectOptions(sidecarState.workspaces);
        indexWiringGraph(state.codeGraph);

        const { hasCode, showFiles, showOutline, defaultTab } = syncAvailableTabs(meta);
        if (isReload) {
            clearReloadCaches();
            if (
                !prevHadCode &&
                hasCode &&
                state.activeTab === VIEWER_TABS.CONTEXT &&
                !state.contextGraph?.nodes?.length &&
                showFiles
            ) {
                setActiveTab(VIEWER_TABS.FILES, false);
                return;
            }
            rebuildActiveView(false);
            if (state.selectedId) openInspector(state.selectedId, false, false);
            return;
        }
        if (applyUrlHash(false, { defaultTab })) return;
        if (defaultTab) setActiveTab(defaultTab, false);
        else if (showOutline) {
            renderOutlineView(false);
            rebuildActiveView(true);
        }
    } finally {
        setLoadingProgress(false);
    }
}

registerSidecarLoadGraphsHandler(loadGraphs);

let sseDeltaQueue = Promise.resolve();
const logSseErr = (err) => console.warn?.("[plexer viz] live update error:", err?.message || err);

if (!globalThis.__PLEXER_VIZ_NO_BOOT__) {
    wireEvents();
    if (sidecarState.active) initSidecarIntegration().then(() => loadGraphs(false));
    else loadGraphs(false);
    connectSseUpdates(
        (delta) => {
            sseDeltaQueue = sseDeltaQueue
                .then(async () => {
                    if (delta?.healthChanged) {
                        try {
                            const r = await fetch("/api/health");
                            if (r.ok) state.health = await r.json();
                        } catch {
                            /* ignore */
                        }
                    }
                    if (applyCodeGraphDelta(delta)) {
                        clearReloadCaches();
                        rebuildActiveView(false);
                        if (state.selectedId) openInspector(state.selectedId, false, false);
                    } else await loadGraphs(true);
                })
                .catch(logSseErr);
        },
        () => {
            sseDeltaQueue = sseDeltaQueue.then(() => loadGraphs(true)).catch(logSseErr);
        },
        updateSseConnectionBadge,
    );
}
