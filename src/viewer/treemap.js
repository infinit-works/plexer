/**
 * Native in-app squarified health treemap renderer (`#treemap-root`).
 */
import { el, state, sidecarState, VIEWER_TABS, escapeHtml, formatInlineCode, getCanvasTheme } from "./state.js";
import { fitAdaptiveTextPretext, fitSingleLinePretext } from "./text-layout.js";
import { apiFetch } from "./transport.js";

const tmState = {
    payload: null,
    currentNode: null,
    navStack: [],
    colorMode: "cruft",
    sizeMode: "loc",
    searchQuery: "",
    selectedZone: "all",
    selectedDetector: "all",
    selectedSeverity: "all",
    selectedFileNode: null,
    domBuilt: false,
    keydownBound: false,
    els: null,
    renderedNodesByPath: new Map(),
    resizeObserver: null,
    resizeRafId: 0,
};

const TREEMAP_SCALES_DARK = {
    cruft: {
        th: [0, 1, 2.5, 5],
        colors: ["#145c44", "#3d5e24", "#7d5610", "#9c3e1c", "#8c1d28"],
        labels: ["0", "≤1/f", "≤2.5/f", "≤5/f", ">5/f"],
    },
    coupling: {
        th: [2, 8, 18],
        colors: ["#2d3b7d", "#0f5c78", "#5b4494", "#7d3061"],
        labels: ["≤2", "≤8", "≤18", ">18"],
    },
    churn: {
        th: [1, 6, 15],
        colors: ["#2b2f43", "#145c44", "#7d5110", "#8c1d28"],
        labels: ["low", "mod", "high", "hot"],
    },
    loc: {
        th: [99, 299, 599],
        colors: ["#2b2f43", "#334499", "#4f378b", "#6e4871"],
        labels: ["<100", "<300", "<600", "600+"],
    },
};
const TREEMAP_SCALES_LIGHT = {
    cruft: {
        th: [0, 1, 2.5, 5],
        colors: ["#b5f0d6", "#d8efb8", "#fde2a8", "#fbc4a8", "#f7b4b8"],
        labels: ["0", "≤1/f", "≤2.5/f", "≤5/f", ">5/f"],
    },
    coupling: {
        th: [2, 8, 18],
        colors: ["#d9dfff", "#bde8f9", "#e4d6ff", "#f6cde6"],
        labels: ["≤2", "≤8", "≤18", ">18"],
    },
    churn: {
        th: [1, 6, 15],
        colors: ["#dfe1ee", "#b5f0d6", "#fde2a8", "#f7b4b8"],
        labels: ["low", "mod", "high", "hot"],
    },
    loc: {
        th: [99, 299, 599],
        colors: ["#dfe1ee", "#d9dfff", "#e4d6ff", "#f3d1f4"],
        labels: ["<100", "<300", "<600", "600+"],
    },
};
const activeTreemapScales = () => (getCanvasTheme().isLight ? TREEMAP_SCALES_LIGHT : TREEMAP_SCALES_DARK);
const TREEMAP_BADGE_DIMS = [
    ["Arch", "architecture"],
    ["Dead", "dead_code"],
    ["Dup", "duplication"],
    ["Slop", "slop_correctness"],
    ["Integ", "integrity_tests"],
];

let onSelectFileCallback = () => {};
export const registerTreemapSelectHandler = (fn) => {
    onSelectFileCallback = typeof fn === "function" ? fn : () => {};
};

export function resetTreemapCache() {
    Object.assign(tmState, { payload: null, currentNode: null, navStack: [], selectedFileNode: null });
    tmState.renderedNodesByPath.clear();
}

export function setTreemapSearchQuery(q) {
    tmState.searchQuery = String(q ?? "").trim();
    if (state.activeTab === VIEWER_TABS.TREEMAP && tmState.payload?.tree) renderNativeTreemap();
}

const worstRatio = (sum, maxA, minA, side) =>
    sum <= 0 || minA <= 0 || side <= 0
        ? Infinity
        : Math.max((side * side * maxA) / (sum * sum), (sum * sum) / (side * side * minA));

function layoutSquarifyRow(r, rArea, box, results) {
    if (rArea <= 0 || box.w <= 1e-6 || box.h <= 1e-6) return;
    const horiz = box.w >= box.h;
    const thick = Math.min(horiz ? box.w : box.h, rArea / (horiz ? box.h : box.w));
    let cur = horiz ? box.y : box.x;
    const limit = horiz ? box.y + box.h : box.x + box.w;
    for (let i = 0; i < r.length; i++) {
        const len = i === r.length - 1 ? Math.max(0, limit - cur) : thick > 1e-6 ? r[i].area / thick : 0;
        results.push(
            horiz ? { ...r[i], x: box.x, y: cur, w: thick, h: len } : { ...r[i], x: cur, y: box.y, w: len, h: thick },
        );
        cur += len;
    }
    if (horiz) {
        box.x += thick;
        box.w = Math.max(0, box.w - thick);
    } else {
        box.y += thick;
        box.h = Math.max(0, box.h - thick);
    }
}

export function squarifyTreemap(items, rect) {
    const results = [];
    if (!rect || !Number.isFinite(rect.w) || !Number.isFinite(rect.h)) return results;
    const box = {
        x: Number.isFinite(rect.x) ? rect.x : 0,
        y: Number.isFinite(rect.y) ? rect.y : 0,
        w: rect.w,
        h: rect.h,
    };
    const valid = items.filter((it) => Number.isFinite(it.value) && it.value > 0).sort((a, b) => b.value - a.value);
    const totalValue = valid.reduce((a, it) => a + it.value, 0);
    if (totalValue <= 0 || box.w <= 0 || box.h <= 0) return results;
    const scaled = valid.map((it) => ({ ...it, area: (it.value / totalValue) * box.w * box.h }));
    let row = [],
        sum = 0,
        maxA = 0,
        minA = Infinity,
        idx = 0;
    while (idx < scaled.length) {
        const next = scaled[idx],
            side = Math.max(1e-3, Math.min(box.w, box.h));
        const nSum = sum + next.area,
            nMax = Math.max(maxA, next.area),
            nMin = Math.min(minA, next.area);
        if (row.length === 0 || worstRatio(nSum, nMax, nMin, side) <= worstRatio(sum, maxA, minA, side)) {
            row.push(next);
            sum = nSum;
            maxA = nMax;
            minA = nMin;
            idx++;
        } else {
            layoutSquarifyRow(row, sum, box, results);
            row = [];
            sum = 0;
            maxA = 0;
            minA = Infinity;
        }
    }
    if (row.length > 0) layoutSquarifyRow(row, sum, box, results);
    return results;
}

const activeTreemapFilters = () => ({
    zone: tmState.selectedZone || "all",
    detector: tmState.selectedDetector || "all",
    severity: tmState.selectedSeverity || "all",
    query: (tmState.searchQuery || "").trim().toLowerCase(),
});
const hasActiveFilter = (f) => f.zone !== "all" || f.detector !== "all" || f.severity !== "all" || Boolean(f.query);

function collectTreemapIssueFacets(node) {
    const detectors = new Map(),
        severities = new Set();
    const walk = (n) => {
        if (!n) return;
        if (n.kind === "file") {
            for (const iss of n.issues || []) {
                const rule = iss.rule || iss.detector;
                if (rule) detectors.set(rule, (detectors.get(rule) || 0) + 1);
                if (iss.severity) severities.add(iss.severity);
            }
            return;
        }
        for (const ch of n.children || []) walk(ch);
    };
    walk(node);
    return {
        detectors: [...detectors.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])),
        severities: ["critical", "high", "medium", "low", "info"].filter((s) => severities.has(s)),
    };
}

function filterFileTreemapNode(node, { zone, detector, severity, query }) {
    if (zone !== "all" && node.zone !== zone) return null;
    const pathMatch = query ? (node.path || "").toLowerCase().includes(query) : false;
    const matched = (Array.isArray(node.issues) ? node.issues : []).filter((iss) => {
        const rule = iss.rule || iss.detector || "",
            msg = iss.message || iss.summary || "";
        if ((detector !== "all" && rule !== detector) || (severity !== "all" && iss.severity !== severity))
            return false;
        return !query || pathMatch || msg.toLowerCase().includes(query) || rule.toLowerCase().includes(query);
    });
    if (((detector !== "all" || severity !== "all") && !matched.length) || (query && !pathMatch && !matched.length))
        return null;
    return { ...node, issues: matched, open_issues: matched.length };
}

function buildFilteredTreemapView(node, filters = activeTreemapFilters()) {
    if (!node || !hasActiveFilter(filters)) return node ?? null;
    if (node.kind === "file") return filterFileTreemapNode(node, filters);
    const nextChildren = [];
    let loc = 0,
        file_count = 0,
        open_issues = 0,
        fan_in = 0,
        fan_out = 0,
        total_churn = 0;
    for (const ch of node.children || []) {
        const fc = buildFilteredTreemapView(ch, filters);
        if (!fc) continue;
        nextChildren.push(fc);
        loc += Number(fc.loc || 0);
        file_count += Number(fc.file_count || (fc.kind === "file" ? 1 : 0));
        open_issues += Number(fc.open_issues || 0);
        fan_in += Number(fc.fan_in || 0);
        fan_out += Number(fc.fan_out || 0);
        total_churn += Number(fc.total_churn ?? fc.churn ?? 0);
    }
    return nextChildren.length
        ? { ...node, children: nextChildren, loc, file_count, open_issues, fan_in, fan_out, total_churn }
        : null;
}

function findAncestorChain(node, targetPath, trail = []) {
    if (!node || !targetPath) return null;
    const next = trail.concat([node]);
    if (node.path === targetPath) return next;
    for (const ch of node.children || []) {
        if (ch.path === targetPath || (ch.kind === "dir" && targetPath.startsWith(`${ch.path}/`))) {
            const hit = findAncestorChain(ch, targetPath, next);
            if (hit) return hit;
        }
    }
    return null;
}

function syncSelectList(selectEl, allLabel, items, prevVal) {
    if (!selectEl) return prevVal;
    selectEl.innerHTML = [
        `<option value="all">${allLabel}</option>`,
        ...items.map(([v, lbl]) => `<option value="${escapeHtml(v)}">${escapeHtml(lbl)}</option>`),
    ].join("");
    const next = prevVal === "all" || items.some(([v]) => v === prevVal) ? prevVal : "all";
    selectEl.value = next;
    return next;
}

function populateTreemapFilterDropdowns(els, tree) {
    if (!els || !tree) return;
    const { detectors, severities } = collectTreemapIssueFacets(tree);
    tmState.selectedDetector = syncSelectList(
        els.detectorSelect,
        "All rules",
        detectors.map(([d, c]) => [d, `${d} (${c})`]),
        tmState.selectedDetector,
    );
    tmState.selectedSeverity = syncSelectList(
        els.severitySelect,
        "All severities",
        severities.map((s) => [s, s]),
        tmState.selectedSeverity,
    );
}

function zoomOutOneFolder() {
    if (tmState.navStack.length <= 1) return false;
    tmState.els?.tooltip?.classList.add("hidden");
    tmState.navStack.pop();
    tmState.currentNode = tmState.navStack[tmState.navStack.length - 1];
    tmState.selectedFileNode = null;
    renderNativeTreemap();
    return true;
}

function treemapNodeSymbolCount(node) {
    if (node.kind === "file") return (state.fileSymbols.get(node.path) ?? []).length || 1;
    let sum = 0;
    for (const ch of node.children || []) sum += treemapNodeSymbolCount(ch);
    return Math.max(1, sum);
}

function computeTreemapNodeSize(node, mode) {
    if (mode === "issues") return Math.max(1, (node.open_issues || 0) * 10 + 1);
    if (mode === "coupling") return Math.max(1, (node.fan_in || 0) + (node.fan_out || 0) + 1);
    return mode === "symbols" ? treemapNodeSymbolCount(node) : Math.max(1, node.loc || 1);
}

function computeTreemapNodeColor(node, mode) {
    const denom = node.kind === "dir" ? Math.max(1, node.file_count || 1) : 1;
    const scales = activeTreemapScales(),
        scale = scales[mode] || scales.loc;
    const val =
        mode === "cruft"
            ? (node.open_issues || 0) / denom
            : mode === "coupling"
              ? ((node.fan_in || 0) + (node.fan_out || 0)) / denom
              : mode === "churn"
                ? ((node.total_churn ?? node.churn ?? 0) / denom) *
                  Math.max(1, Math.log10((node.loc || 10) / denom + 1))
                : (node.loc || 0) / denom;
    const idx = scale.th.findIndex((t) => val <= t);
    return scale.colors[idx >= 0 ? idx : scale.colors.length - 1];
}

function activateTreemapNode(n) {
    if (!n) return;
    tmState.els?.tooltip?.classList.add("hidden");
    if (n.kind === "dir" && (n.children || []).length > 0) {
        const raw = findAncestorChain(tmState.payload?.tree, n.path)?.at(-1) || n;
        tmState.navStack.push(raw);
        tmState.currentNode = raw;
        tmState.selectedFileNode = null;
        renderNativeTreemap();
    } else if (n.path) {
        state.treemapFocusPath = n.path;
        tmState.selectedFileNode = n;
        updateTreemapFocusHighlight();
        onSelectFileCallback(n.path);
    }
}

const TREEMAP_MODE_LABELS = Object.freeze({ cruft: "Cruft", coupling: "Coupling", churn: "Churn", loc: "LOC" });
const TREEMAP_ROOT_MARKUP =
    `<div class="ntm-header"><div class="ntm-title-wrap"><span class="ntm-title">Health Treemap</span><span id="ntm-summary" class="ntm-summary"></span></div><div id="ntm-badges" class="ntm-badges"></div></div>` +
    `<div class="ntm-toolbar"><div class="ntm-breadcrumbs-wrap"><button type="button" id="ntm-zoom-out" class="btn-xs" title="Zoom out one folder (Esc)">Back</button><div id="ntm-breadcrumbs" class="ntm-breadcrumbs"></div></div>` +
    `<div class="ntm-controls"><span class="ntm-label">Size</span><select id="ntm-size-metric" class="control-select ntm-select" aria-label="Tile size metric"><option value="loc">LOC</option><option value="symbols">Symbols</option><option value="issues">Issues</option><option value="coupling">Coupling</option></select>` +
    `<span class="ntm-label">Color</span><span class="hud-color-segmented" role="group" aria-label="Color scale">${Object.keys(
        TREEMAP_SCALES_DARK,
    )
        .map(
            (m, i) =>
                `<button type="button" class="hud-color-seg-btn ntm-color-btn${i === 0 ? " active" : ""}" data-mode="${m}" aria-pressed="${i === 0}">${TREEMAP_MODE_LABELS[m] ?? m}</button>`,
        )
        .join("")}</span>` +
    `<div id="ntm-legend" class="ntm-legend" aria-label="Color scale legend"></div>` +
    `<select id="ntm-zone-filter" class="control-select ntm-select" aria-label="Filter by zone"><option value="all">All zones</option><option value="production">Production</option><option value="script">Scripts</option><option value="test">Tests</option></select>` +
    `<select id="ntm-detector-filter" class="control-select ntm-select" aria-label="Filter by rule"><option value="all">All rules</option></select>` +
    `<select id="ntm-severity-filter" class="control-select ntm-select" aria-label="Filter by severity"><option value="all">All severities</option></select></div></div>` +
    `<div id="ntm-viewport" class="ntm-viewport"></div>` +
    `<div id="ntm-tooltip" class="ntm-tooltip hidden"></div>`;

function wireTreemapEvents(root, els) {
    els.breadcrumbs.addEventListener("click", (ev) => {
        const b = ev.target.closest("[data-crumb-idx]");
        if (!b) return;
        els.tooltip.classList.add("hidden");
        tmState.navStack = tmState.navStack.slice(0, Number(b.dataset.crumbIdx) + 1);
        tmState.currentNode = tmState.navStack.at(-1);
        tmState.selectedFileNode = null;
        renderNativeTreemap();
    });
    els.zoomOut.addEventListener("click", zoomOutOneFolder);
    for (const [elKey, stateKey] of [
        ["sizeSelect", "sizeMode"],
        ["zoneSelect", "selectedZone"],
        ["detectorSelect", "selectedDetector"],
        ["severitySelect", "selectedSeverity"],
    ]) {
        els[elKey].addEventListener("change", (ev) => {
            tmState[stateKey] = ev.target.value;
            renderNativeTreemap();
        });
    }
    root.querySelectorAll(".ntm-color-btn").forEach((btn) =>
        btn.addEventListener("click", () => {
            root.querySelectorAll(".ntm-color-btn").forEach((b) => {
                b.classList.toggle("active", b === btn);
                b.setAttribute("aria-pressed", String(b === btn));
            });
            tmState.colorMode = btn.dataset.mode;
            renderNativeTreemap();
        }),
    );
    els.viewport.addEventListener("click", (ev) => {
        if (ev.target.closest("[data-ntm-clear]")) {
            tmState.searchQuery = "";
            tmState.selectedZone = tmState.selectedDetector = tmState.selectedSeverity = "all";
            if (el.searchInput) el.searchInput.value = "";
            state.search = "";
            els.zoneSelect.value = els.detectorSelect.value = els.severitySelect.value = "all";
            renderNativeTreemap();
            return;
        }
        const tile = ev.target.closest(".ntm-node");
        if (tile) activateTreemapNode(tmState.renderedNodesByPath.get(tile.dataset.path));
    });
    els.viewport.addEventListener("keydown", (ev) => {
        if (ev.key !== "Enter" && ev.key !== " ") return;
        const tile = ev.target.closest(".ntm-node");
        if (tile) {
            ev.preventDefault();
            activateTreemapNode(tmState.renderedNodesByPath.get(tile.dataset.path));
        }
    });
    els.viewport.addEventListener("mousemove", (ev) => {
        const tile = ev.target.closest(".ntm-node");
        const node = tile ? tmState.renderedNodesByPath.get(tile.dataset.path) : null;
        if (!node) {
            els.tooltip.classList.add("hidden");
            return;
        }
        showTreemapTooltip(els, ev, node);
    });
    els.viewport.addEventListener("mouseleave", () => els.tooltip.classList.add("hidden"));
    if (!tmState.keydownBound && typeof window !== "undefined") {
        tmState.keydownBound = true;
        window.addEventListener("keydown", (ev) => {
            if (ev.key !== "Escape" || state.activeTab !== VIEWER_TABS.TREEMAP) return;
            if (
                document.getElementById("shortcuts-modal") &&
                !document.getElementById("shortcuts-modal").classList.contains("hidden")
            )
                return;
            if (state.selectedId) return;
            if (document.activeElement === el.searchInput && el.searchInput?.value) return;
            if (zoomOutOneFolder()) ev.preventDefault();
        });
    }
    if (typeof ResizeObserver !== "undefined") {
        tmState.resizeObserver = new ResizeObserver(() => {
            if (state.activeTab !== VIEWER_TABS.TREEMAP || !tmState.payload?.tree || tmState.resizeRafId) return;
            const run = () => {
                tmState.resizeRafId = 0;
                if (state.activeTab === VIEWER_TABS.TREEMAP && tmState.payload?.tree) renderNativeTreemap();
            };
            tmState.resizeRafId = typeof requestAnimationFrame === "function" ? requestAnimationFrame(run) : (run(), 0);
        });
        tmState.resizeObserver.observe(els.viewport);
    }
}

const TREEMAP_EL_MAP = [
    ["summary", "#ntm-summary"],
    ["badges", "#ntm-badges"],
    ["zoomOut", "#ntm-zoom-out"],
    ["breadcrumbs", "#ntm-breadcrumbs"],
    ["sizeSelect", "#ntm-size-metric"],
    ["legend", "#ntm-legend"],
    ["zoneSelect", "#ntm-zone-filter"],
    ["detectorSelect", "#ntm-detector-filter"],
    ["severitySelect", "#ntm-severity-filter"],
    ["viewport", "#ntm-viewport"],
    ["tooltip", "#ntm-tooltip"],
];

function ensureTreemapDom() {
    const root = el.treemapRoot;
    if (!root) return null;
    if (tmState.domBuilt && tmState.els) return tmState.els;
    root.innerHTML = TREEMAP_ROOT_MARKUP;
    const els = Object.fromEntries(TREEMAP_EL_MAP.map(([k, sel]) => [k, root.querySelector(sel)]));
    wireTreemapEvents(root, els);
    tmState.domBuilt = true;
    tmState.els = els;
    return els;
}

function showTreemapTooltip(els, ev, node) {
    const tt = els.tooltip,
        dirInfo = node.kind === "dir" ? `${Number(node.file_count || 0).toLocaleString()} files · ` : "";
    let html =
        `<div class="ntm-tt-title">${escapeHtml(node.path)}</div>` +
        `<div class="ntm-tt-meta">${dirInfo}${Number(node.loc ?? 0).toLocaleString()} LOC · ←${Number(node.fan_in || 0)} →${Number(node.fan_out || 0)} · churn ${Number(node.total_churn ?? node.churn ?? 0).toLocaleString()} · ${Number(node.open_issues || 0).toLocaleString()} open</div>`;
    for (const iss of (node.issues || []).slice(0, 6)) {
        const rule = iss.rule || iss.detector || "finding",
            sev = iss.severity || "medium",
            msg = iss.message || iss.summary || "";
        html += `<div class="ntm-tt-issue">• [${escapeHtml(sev)} · ${escapeHtml(rule)}] ${escapeHtml(iss.span || "L1")}: ${formatInlineCode(escapeHtml(msg))}</div>`;
    }
    tt.innerHTML = html;
    tt.classList.remove("hidden");
    const rect = tt.getBoundingClientRect(),
        ttW = rect.width || 320,
        ttH = rect.height || 120;
    let x = ev.clientX + 14,
        y = ev.clientY + 14;
    if (x + ttW + 10 > window.innerWidth) x = Math.max(10, ev.clientX - ttW - 14);
    if (y + ttH + 10 > window.innerHeight) y = Math.max(10, ev.clientY - ttH - 14);
    tt.style.left = `${x}px`;
    tt.style.top = `${y}px`;
}

function renderTreemapChrome(els) {
    els.zoomOut.disabled = tmState.navStack.length <= 1;
    els.breadcrumbs.innerHTML = tmState.navStack
        .map(
            (n, idx) =>
                `<button type="button" class="ntm-crumb" data-crumb-idx="${idx}">${escapeHtml(idx === 0 ? "root" : n.name)}</button>`,
        )
        .join(`<span class="ntm-crumb-sep">/</span>`);
    if (els.legend) {
        const scales = activeTreemapScales(),
            sc = scales[tmState.colorMode] || scales.cruft;
        els.legend.innerHTML = sc.colors
            .map(
                (c, i) =>
                    `<span class="ntm-legend-swatch"><span class="ntm-legend-box" style="background:${c}"></span>${escapeHtml(sc.labels[i])}</span>`,
            )
            .join("");
    }
}

function updateTreemapFocusHighlight() {
    const vp = tmState.els?.viewport,
        fp = state.treemapFocusPath || "";
    if (!vp) return;
    for (const tile of vp.querySelectorAll(".ntm-node")) {
        const p = tile.dataset.path || "";
        tile.classList.toggle(
            "is-focused",
            Boolean(fp && (p === fp || (tile.dataset.kind === "dir" && fp.startsWith(p + "/")))),
        );
    }
}

function renderTreemapHeader(els, scores, meta, sum, filterActive) {
    els.summary.textContent = `${Number(sum.file_count || 0).toLocaleString()} files · ${Number(sum.loc || 0).toLocaleString()} LOC · ${Number(sum.open_issues || 0).toLocaleString()} open · ${Number(sum.total_churn || 0).toLocaleString()} churn${filterActive ? " (filtered)" : ""}`;
    const dims = scores?.dimensions || {},
        waived = Number(scores?.waived_count ?? meta?.waived_issues ?? 0);
    els.badges.innerHTML =
        `<span class="ntm-badge">Objective <strong>${Number(scores?.objective ?? 100).toFixed(1)}</strong>${scores?.grade ? ` (${escapeHtml(scores.grade)})` : ""}</span>` +
        TREEMAP_BADGE_DIMS.map(
            ([lbl, key]) => `<span class="ntm-badge">${lbl} ${Number(dims[key] ?? 100).toFixed(0)}</span>`,
        ).join("") +
        (waived > 0
            ? `<span class="ntm-badge ntm-badge-warn" title="Waived findings (never inflate Objective Score)">Waived ${waived}</span>`
            : "");
}

function buildTreemapTileLabelHtml(rawTitle, locNum, openNum, wPx, hPx) {
    if (wPx < 24 || hPx < 14) return "";
    const innerW = Math.max(14, wPx - (wPx < 44 ? 6 : 12));
    const maxLines = hPx >= 64 ? 3 : hPx >= 30 ? 2 : 1;
    const fontSizes = wPx >= 72 && hPx >= 36 ? [11, 9.5, 8.5] : [10, 8.8, 7.8];
    const fit = fitAdaptiveTextPretext(rawTitle, innerW, Math.max(10, hPx - 8), fontSizes, maxLines, 600, "mono", 1.18);
    const fsStyle = fit.fontSize < 10.9 ? ` style="font-size:${fit.fontSize}px"` : "";
    const titleHtml = fit.lines.map((ln) => `<div class="ntm-node-label"${fsStyle}>${escapeHtml(ln)}</div>`).join("");
    if (wPx < 50 || hPx < fit.lines.length * (fit.fontSize * 1.2) + 22) return titleHtml;
    const subText = `${locNum.toLocaleString()} LOC  ${openNum.toLocaleString()} open`;
    return `${titleHtml}<div class="ntm-node-sub">${escapeHtml(fitSingleLinePretext(subText, innerW, 10, 500, "mono").text || subText)}</div>`;
}

function renderTreemapTiles(vp, filtered) {
    const boxes = squarifyTreemap(
        filtered.map((c) => ({ node: c, value: computeTreemapNodeSize(c, tmState.sizeMode) })),
        { x: 0, y: 0, w: vp.clientWidth || 960, h: vp.clientHeight || 600 },
    );
    const fp = state.treemapFocusPath || "",
        html = [];
    for (const box of boxes) {
        const n = box.node,
            x0 = Math.round(box.x),
            y0 = Math.round(box.y);
        const wPx = Math.max(1, Math.round(box.x + box.w) - x0),
            hPx = Math.max(1, Math.round(box.y + box.h) - y0);
        tmState.renderedNodesByPath.set(n.path || "", n);
        const focused = fp && (n.path === fp || (n.kind === "dir" && fp.startsWith(n.path + "/")));
        const locNum = Number(n.loc ?? 0),
            openNum = Number(n.open_issues || 0);
        const label = buildTreemapTileLabelHtml(n.kind === "dir" ? `${n.name}/` : n.name, locNum, openNum, wPx, hPx);
        const aria = `${n.path || n.name} (${locNum.toLocaleString()} LOC, ${openNum.toLocaleString()} open ${openNum === 1 ? "issue" : "issues"})`;
        html.push(
            `<div class="${focused ? "ntm-node is-focused" : "ntm-node"}" data-path="${escapeHtml(n.path || "")}" data-kind="${escapeHtml(n.kind || "file")}" role="button" tabindex="0" aria-label="${escapeHtml(aria)}" style="left:${x0}px;top:${y0}px;width:${wPx}px;height:${hPx}px;background:${computeTreemapNodeColor(n, tmState.colorMode)}">${label}</div>`,
        );
    }
    vp.innerHTML = html.join("");
}

export function renderNativeTreemap() {
    const els = ensureTreemapDom();
    if (!els) return;
    els.tooltip?.classList.add("hidden");
    if (!tmState.payload?.tree) {
        els.viewport.innerHTML = `<div class="ntm-empty">Treemap unavailable — run <code class="inline-code">plexer build</code> and <code class="inline-code">plexer health scan</code> first.</div>`;
        return;
    }
    const { tree, scores, meta } = tmState.payload;
    if (
        meta?.scanned === false ||
        scores?.scanned === false ||
        (meta?.scan_count === 0 && (meta?.open_issues || tree.open_issues || 0) === 0)
    ) {
        els.summary.textContent = `${Number(tree.file_count || 0).toLocaleString()} files · ${Number(tree.loc || 0).toLocaleString()} LOC · unscanned`;
        els.badges.innerHTML = `<span class="ntm-badge ntm-badge-warn">Unscanned</span>`;
        renderTreemapChrome(els);
        els.viewport.innerHTML = `<div class="ntm-empty">Repository has not been scanned yet — run <code class="inline-code">plexer health scan</code> first.</div>`;
        tmState.selectedFileNode = null;
        return;
    }
    const filters = activeTreemapFilters(),
        filterActive = hasActiveFilter(filters);
    const viewRoot = buildFilteredTreemapView(tmState.currentNode || tree, filters);
    renderTreemapHeader(els, scores, meta, filterActive && viewRoot ? viewRoot : tree, filterActive);
    renderTreemapChrome(els);
    tmState.renderedNodesByPath.clear();
    const filtered = viewRoot?.children || [];
    if (!filtered.length) {
        els.viewport.innerHTML = `<div class="ntm-empty"><span>No files match the current filter.</span><button type="button" class="btn-xs" data-ntm-clear="1">Clear filter</button></div>`;
    } else renderTreemapTiles(els.viewport, filtered);
}

export function syncTreemapFocus() {
    if (!tmState.payload?.tree) return;
    const norm = String(state.treemapFocusPath || "")
        .replace(/\\/g, "/")
        .replace(/^(?:\.\/)+/, "")
        .replace(/\/+$/, "");
    if (!norm) {
        tmState.navStack = [tmState.payload.tree];
        tmState.currentNode = tmState.payload.tree;
    } else {
        const chain = findAncestorChain(tmState.payload.tree, norm);
        if (chain?.length) {
            const last = chain[chain.length - 1];
            const dirChain =
                last.kind === "dir" && last.children?.length ? chain : chain.slice(0, Math.max(1, chain.length - 1));
            if (tmState.currentNode === dirChain[dirChain.length - 1]) {
                updateTreemapFocusHighlight();
                return;
            }
            tmState.navStack = dirChain;
            tmState.currentNode = dirChain[dirChain.length - 1];
        }
    }
    if (state.activeTab === VIEWER_TABS.TREEMAP) renderNativeTreemap();
}

export async function ensureTreemapLoaded(force = false) {
    if (!el.treemapRoot) return;
    const els = ensureTreemapDom();
    if (window.__PLEXER_DATA__?.treemapData) {
        tmState.payload = window.__PLEXER_DATA__.treemapData;
        if (els) populateTreemapFilterDropdowns(els, tmState.payload?.tree);
        if (!tmState.currentNode) {
            tmState.navStack = [tmState.payload.tree];
            tmState.currentNode = tmState.payload.tree;
        }
        syncTreemapFocus();
        return;
    }
    const key = `${sidecarState.pinnedWs}:${sidecarState.lastRev}:${state.contextGraph?.meta?.repoRoot || ""}`;
    if (!force && sidecarState.treemapLoadedKey === key && tmState.payload) {
        syncTreemapFocus();
        return;
    }
    const reqId = ++sidecarState.treemapReqSeq;
    try {
        const res = await apiFetch("/api/treemap-data");
        if (reqId !== sidecarState.treemapReqSeq) return;
        if (res?.ok) {
            const payload = await res.json();
            if (reqId !== sidecarState.treemapReqSeq) return;
            tmState.payload = payload;
            sidecarState.treemapLoadedKey = key;
            if (els) populateTreemapFilterDropdowns(els, tmState.payload?.tree);
            tmState.navStack = [tmState.payload.tree];
            tmState.currentNode = tmState.payload.tree;
            tmState.selectedFileNode = null;
            syncTreemapFocus();
            return;
        }
    } catch {
        if (reqId !== sidecarState.treemapReqSeq) return;
        tmState.payload = null;
    }
    if (reqId === sidecarState.treemapReqSeq) {
        tmState.payload = null;
        renderNativeTreemap();
    }
}
