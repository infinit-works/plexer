/**
 * Native in-app squarified health treemap renderer (`treemap.js`).
 * Consumes compact `/api/treemap-data` JSON (or embedded `window.__PLEXER_DATA__.treemapData`)
 * directly in `#treemap-root` with exact area conservation, normalized directory coloring,
 * size metric switching, color legend, and delegated events.
 */
import { el, state, sidecarState, VIEWER_TABS, escapeHtml } from "./state.js";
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
  selectedTier: "all",
  selectedFileNode: null,
  domBuilt: false,
  keydownBound: false,
  els: null,
  renderedNodesByPath: new Map(),
  resizeObserver: null,
};

const TREEMAP_LEGENDS = {
  cruft: [
    { color: "#065f46", label: "0" },
    { color: "#b45309", label: "≤2/f" },
    { color: "#c2410c", label: "≤5/f" },
    { color: "#b91c1c", label: ">5/f" },
  ],
  coupling: [
    { color: "#1e3a8a", label: "≤2" },
    { color: "#0284c7", label: "≤8" },
    { color: "#7c3aed", label: "≤18" },
    { color: "#be185d", label: ">18" },
  ],
  churn: [
    { color: "#1f2937", label: "low" },
    { color: "#0f766e", label: "mod" },
    { color: "#d97706", label: "high" },
    { color: "#dc2626", label: "hot" },
  ],
  loc: [
    { color: "#1e293b", label: "<100" },
    { color: "#1d4ed8", label: "<300" },
    { color: "#4338ca", label: "<600" },
    { color: "#6d28d9", label: "600+" },
  ],
};

let onSelectFileCallback = () => {};

export function registerTreemapSelectHandler(fn) {
  onSelectFileCallback = typeof fn === "function" ? fn : () => {};
}

export function resetTreemapCache() {
  tmState.payload = null;
  tmState.currentNode = null;
  tmState.navStack = [];
  tmState.selectedFileNode = null;
  tmState.renderedNodesByPath.clear();
}

export function setTreemapSearchQuery(q) {
  tmState.searchQuery = String(q ?? "").trim();
  if (tmState.els?.searchInput) {
    tmState.els.searchInput.value = tmState.searchQuery;
  }
  if (state.activeTab === VIEWER_TABS.TREEMAP && tmState.payload?.tree) {
    renderNativeTreemap();
  }
}

function worstRatioFromStats(sum, maxA, minA, sideLength) {
  if (sum <= 0 || minA <= 0 || sideLength <= 0) return Infinity;
  const s2 = sum * sum;
  const w2 = sideLength * sideLength;
  return Math.max((w2 * maxA) / s2, s2 / (w2 * minA));
}

function layoutSquarifyRow(r, rArea, box, results) {
  if (rArea <= 0 || box.w <= 1e-6 || box.h <= 1e-6) return;
  if (box.w >= box.h) {
    const rowW = Math.min(box.w, rArea / box.h);
    let curY = box.y;
    for (let i = 0; i < r.length; i++) {
      const it = r[i];
      const itemH = i === r.length - 1 ? Math.max(0, box.y + box.h - curY) : (rowW > 1e-6 ? it.area / rowW : 0);
      results.push({ ...it, x: box.x, y: curY, w: rowW, h: itemH });
      curY += itemH;
    }
    box.x += rowW;
    box.w = Math.max(0, box.w - rowW);
    return;
  }
  const rowH = Math.min(box.h, rArea / box.w);
  let curX = box.x;
  for (let i = 0; i < r.length; i++) {
    const it = r[i];
    const itemW = i === r.length - 1 ? Math.max(0, box.x + box.w - curX) : (rowH > 1e-6 ? it.area / rowH : 0);
    results.push({ ...it, x: curX, y: box.y, w: itemW, h: rowH });
    curX += itemW;
  }
  box.y += rowH;
  box.h = Math.max(0, box.h - rowH);
}

export function squarifyTreemap(items, rect) {
  const results = [];
  if (!rect || !Number.isFinite(rect.w) || !Number.isFinite(rect.h)) return results;
  const box = { x: Number.isFinite(rect.x) ? rect.x : 0, y: Number.isFinite(rect.y) ? rect.y : 0, w: rect.w, h: rect.h };
  const valid = items.filter((it) => Number.isFinite(it.value) && it.value > 0).sort((a, b) => b.value - a.value);
  const totalValue = valid.reduce((acc, it) => acc + it.value, 0);
  if (totalValue <= 0 || box.w <= 0 || box.h <= 0) return results;

  const totalArea = box.w * box.h;
  const scaled = valid.map((it) => ({ ...it, area: (it.value / totalValue) * totalArea }));

  let row = [], rowSum = 0, rowMax = 0, rowMin = Infinity, idx = 0;
  while (idx < scaled.length) {
    const next = scaled[idx];
    const shortSide = Math.max(1e-3, Math.min(box.w, box.h));
    const nextSum = rowSum + next.area, nextMax = Math.max(rowMax, next.area), nextMin = Math.min(rowMin, next.area);
    if (row.length === 0 || worstRatioFromStats(nextSum, nextMax, nextMin, shortSide) <= worstRatioFromStats(rowSum, rowMax, rowMin, shortSide)) {
      row.push(next); rowSum = nextSum; rowMax = nextMax; rowMin = nextMin; idx += 1;
    } else {
      layoutSquarifyRow(row, rowSum, box, results);
      row = []; rowSum = 0; rowMax = 0; rowMin = Infinity;
    }
  }
  if (row.length > 0) layoutSquarifyRow(row, rowSum, box, results);
  return results;
}

function activeTreemapFilters() {
  return {
    zone: tmState.selectedZone || "all",
    detector: tmState.selectedDetector || "all",
    tier: tmState.selectedTier || "all",
    query: (tmState.searchQuery || "").trim().toLowerCase(),
  };
}

function hasActiveTreemapFilter(f) {
  return f.zone !== "all" || f.detector !== "all" || f.tier !== "all" || Boolean(f.query);
}

/**
 * Collect distinct detectors (with open counts) and tiers from a treemap tree.
 */
export function collectTreemapIssueFacets(node) {
  const detectors = new Map();
  const tiers = new Set();
  const walk = (n) => {
    if (!n) return;
    if (n.kind === "file") {
      for (const iss of n.issues || []) {
        if (iss.detector) detectors.set(iss.detector, (detectors.get(iss.detector) || 0) + 1);
        if (iss.tier) tiers.add(iss.tier);
      }
      return;
    }
    for (const ch of n.children || []) walk(ch);
  };
  walk(node);
  return {
    detectors: [...detectors.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])),
    tiers: ["T1", "T2", "T3", "T4"].filter((t) => tiers.has(t)),
  };
}

function filterTreemapFileNode(node, { zone, detector, tier, query }) {
  if (zone !== "all" && node.zone !== zone) return null;
  const allIssues = Array.isArray(node.issues) ? node.issues : [];
  const pathMatches = query ? (node.path || "").toLowerCase().includes(query) : false;
  const matchedIssues = allIssues.filter((iss) => {
    if (detector !== "all" && iss.detector !== detector) return false;
    if (tier !== "all" && iss.tier !== tier) return false;
    if (!query || pathMatches) return true;
    return (iss.summary || "").toLowerCase().includes(query) || (iss.detector || "").toLowerCase().includes(query);
  });
  if ((detector !== "all" || tier !== "all") && matchedIssues.length === 0) return null;
  if (query && !pathMatches && matchedIssues.length === 0) return null;
  return { ...node, issues: matchedIssues, open_issues: matchedIssues.length };
}

/**
 * Build a filtered view of `node` where every surviving directory's aggregate metrics
 * (`loc`, `file_count`, `open_issues`, `fan_in`, `fan_out`, `total_churn`) are recomputed
 * solely from its surviving filtered descendants.
 */
export function buildFilteredTreemapView(node, filters = activeTreemapFilters()) {
  if (!node) return null;
  if (!hasActiveTreemapFilter(filters)) return node;
  if (node.kind === "file") return filterTreemapFileNode(node, filters);

  const nextChildren = [];
  let loc = 0, fileCount = 0, openIssues = 0, fanIn = 0, fanOut = 0, totalChurn = 0;
  for (const ch of node.children || []) {
    const filteredChild = buildFilteredTreemapView(ch, filters);
    if (!filteredChild) continue;
    nextChildren.push(filteredChild);
    loc += Number(filteredChild.loc || 0);
    fileCount += Number(filteredChild.file_count || (filteredChild.kind === "file" ? 1 : 0));
    openIssues += Number(filteredChild.open_issues || 0);
    fanIn += Number(filteredChild.fan_in || 0);
    fanOut += Number(filteredChild.fan_out || 0);
    totalChurn += Number(filteredChild.total_churn ?? filteredChild.churn ?? 0);
  }
  if (nextChildren.length === 0) return null;
  return { ...node, children: nextChildren, loc, file_count: fileCount, open_issues: openIssues, fan_in: fanIn, fan_out: fanOut, total_churn: totalChurn };
}

function findRawNodeByPath(root, targetPath) {
  if (!root || !targetPath) return null;
  if (root.path === targetPath) return root;
  for (const ch of root.children || []) {
    if (ch.path === targetPath) return ch;
    if (ch.kind === "dir" && targetPath.startsWith(`${ch.path}/`)) {
      const hit = findRawNodeByPath(ch, targetPath);
      if (hit) return hit;
    }
  }
  return null;
}

function buildResolveCommand(iss) {
  const id = String(iss?.id || "").replace(/"/g, '\\"');
  return `plexer health resolve "${id}" --note "<fix summary>" --confirm`;
}

function renderTreemapIssueDrawer(els) {
  const drawer = els?.issueDrawer;
  if (!drawer) return;
  const fileNode = tmState.selectedFileNode;
  if (!fileNode || !Array.isArray(fileNode.issues) || fileNode.issues.length === 0) {
    drawer.classList.add("hidden");
    drawer.innerHTML = "";
    return;
  }
  const rows = fileNode.issues.map((iss) => {
    const cmd = buildResolveCommand(iss);
    const hold = iss.suspect_hold
      ? `<span style="color:#f59e0b;font-weight:600;margin-right:4px;">[SUSPECT-HOLD]</span>`
      : "";
    return (
      `<div class="ntm-issue-row" data-ntm-issue-file="${escapeHtml(fileNode.path)}" data-ntm-issue-span="${escapeHtml(iss.span || "")}" ` +
        `style="display:flex;align-items:center;justify-content:space-between;gap:8px;padding:4px 8px;border-top:1px solid var(--border);cursor:pointer;">` +
        `<div style="min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-family:var(--font-mono);font-size:11px;">` +
          `${hold}<span style="color:var(--text-muted);">[${escapeHtml(iss.tier)} · ${escapeHtml(iss.detector)}]</span> ` +
          `<code style="color:var(--accent, #60a5fa);">${escapeHtml(iss.span || "L1")}</code> ` +
          `<span>${escapeHtml(iss.summary || "")}</span>` +
        `</div>` +
        `<button type="button" class="btn-xs" data-ntm-copy-resolve="${escapeHtml(cmd)}" title="Copy resolve command" style="flex-shrink:0;">Copy resolve</button>` +
      `</div>`
    );
  }).join("");
  drawer.innerHTML =
    `<div style="display:flex;align-items:center;justify-content:space-between;padding:5px 8px;background:var(--bg-panel);font-family:var(--font-mono);font-size:11px;">` +
      `<strong>${escapeHtml(fileNode.path)} · ${fileNode.issues.length} issue(s)</strong>` +
      `<button type="button" class="btn-xs" data-ntm-close-drawer="1" aria-label="Close issue list">✕</button>` +
    `</div>` +
    `<div style="max-height:140px;overflow-y:auto;">${rows}</div>`;
  drawer.classList.remove("hidden");
}

function populateTreemapFilterDropdowns(els, tree) {
  if (!els || !tree) return;
  const { detectors, tiers } = collectTreemapIssueFacets(tree);
  if (els.detectorSelect) {
    const prev = tmState.selectedDetector || "all";
    const opts = [`<option value="all">All detectors</option>`];
    for (const [det, cnt] of detectors) {
      opts.push(`<option value="${escapeHtml(det)}">${escapeHtml(det)} (${cnt})</option>`);
    }
    els.detectorSelect.innerHTML = opts.join("");
    const valid = prev === "all" || detectors.some(([d]) => d === prev);
    tmState.selectedDetector = valid ? prev : "all";
    els.detectorSelect.value = tmState.selectedDetector;
  }
  if (els.tierSelect) {
    const prev = tmState.selectedTier || "all";
    const opts = [`<option value="all">All tiers</option>`];
    for (const t of tiers) {
      opts.push(`<option value="${escapeHtml(t)}">${escapeHtml(t)}</option>`);
    }
    els.tierSelect.innerHTML = opts.join("");
    const valid = prev === "all" || tiers.includes(prev);
    tmState.selectedTier = valid ? prev : "all";
    els.tierSelect.value = tmState.selectedTier;
  }
}

function zoomOutOneFolder() {
  if (tmState.navStack.length > 1) {
    tmState.navStack.pop();
    tmState.currentNode = tmState.navStack[tmState.navStack.length - 1];
    tmState.selectedFileNode = null;
    renderNativeTreemap();
    return true;
  }
  return false;
}

function pickColorStep(value, thresholds, colors) {
  for (let i = 0; i < thresholds.length; i++) {
    if (value <= thresholds[i]) return colors[i];
  }
  return colors[colors.length - 1];
}

function treemapNodeSymbolCount(node) {
  if (node.kind === "file") {
    return (state.fileSymbols.get(node.path) ?? []).length || 1;
  }
  let sum = 0;
  for (const ch of node.children || []) sum += treemapNodeSymbolCount(ch);
  return Math.max(1, sum);
}

function computeTreemapNodeSize(node, mode) {
  if (mode === "issues") return Math.max(1, (node.open_issues || 0) * 10 + 1);
  if (mode === "coupling") return Math.max(1, (node.fan_in || 0) + (node.fan_out || 0) + 1);
  if (mode === "symbols") return treemapNodeSymbolCount(node);
  return Math.max(1, node.loc || 1);
}

function computeTreemapNodeColor(node, mode) {
  const denom = node.kind === "dir" ? Math.max(1, node.file_count || 1) : 1;
  if (mode === "cruft") {
    const avgIssues = (node.open_issues || 0) / denom;
    return pickColorStep(avgIssues, [0, 2, 5], ["#065f46", "#b45309", "#c2410c", "#b91c1c"]);
  }
  if (mode === "coupling") {
    const avgCoupling = ((node.fan_in || 0) + (node.fan_out || 0)) / denom;
    return pickColorStep(avgCoupling, [2, 8, 18], ["#1e3a8a", "#0284c7", "#7c3aed", "#be185d"]);
  }
  if (mode === "churn") {
    const rawChurn = (node.total_churn ?? node.churn ?? 0) / denom;
    const avgLoc = (node.loc || 10) / denom;
    const ch = rawChurn * Math.max(1, Math.log10(avgLoc + 1));
    return pickColorStep(ch, [1, 6, 15], ["#1f2937", "#0f766e", "#d97706", "#dc2626"]);
  }
  const avgLoc = (node.loc || 0) / denom;
  return pickColorStep(avgLoc, [99, 299, 599], ["#1e293b", "#1d4ed8", "#4338ca", "#6d28d9"]);
}

function renderTreemapLegend(els) {
  if (!els.legend) return;
  const stops = TREEMAP_LEGENDS[tmState.colorMode] || TREEMAP_LEGENDS.cruft;
  els.legend.innerHTML = stops
    .map((s) => `<span class="ntm-legend-swatch"><span class="ntm-legend-box" style="background:${s.color}"></span>${escapeHtml(s.label)}</span>`)
    .join("");
}

function activateTreemapNode(n) {
  if (!n) return;
  if (n.kind === "dir" && (n.children || []).length > 0) {
    const rawTarget = findRawNodeByPath(tmState.payload?.tree, n.path) || n;
    tmState.navStack.push(rawTarget);
    tmState.currentNode = rawTarget;
    tmState.selectedFileNode = null;
    renderNativeTreemap();
  } else if (n.path) {
    state.treemapFocusPath = n.path;
    tmState.selectedFileNode = n;
    updateTreemapFocusHighlight();
    if (tmState.els) renderTreemapIssueDrawer(tmState.els);
    onSelectFileCallback(n.path);
  }
}

const TREEMAP_ROOT_MARKUP =
  `<div class="ntm-header"><div class="ntm-title-wrap"><strong>Health Treemap</strong><span id="ntm-summary" class="ntm-summary"></span></div><div id="ntm-badges" class="ntm-badges"></div></div>` +
  `<div class="ntm-toolbar"><div class="ntm-breadcrumbs-wrap"><button type="button" id="ntm-zoom-out" class="btn-xs" title="Zoom out one folder (Esc)">Back</button><div id="ntm-breadcrumbs" class="ntm-breadcrumbs"></div></div>` +
  `<div class="ntm-controls"><span class="ntm-label">Size</span><select id="ntm-size-metric" class="control-select ntm-select" aria-label="Tile size metric"><option value="loc">LOC</option><option value="symbols">Symbols</option><option value="issues">Issues</option><option value="coupling">Coupling</option></select>` +
  `<span class="ntm-label">Color</span><button type="button" class="btn-xs ntm-color-btn active" data-mode="cruft" aria-pressed="true">cruft</button><button type="button" class="btn-xs ntm-color-btn" data-mode="coupling" aria-pressed="false">coupling</button><button type="button" class="btn-xs ntm-color-btn" data-mode="churn" aria-pressed="false">churn</button><button type="button" class="btn-xs ntm-color-btn" data-mode="loc" aria-pressed="false">loc</button>` +
  `<div id="ntm-legend" class="ntm-legend" aria-label="Color scale legend"></div>` +
  `<select id="ntm-zone-filter" class="control-select ntm-select" aria-label="Filter by zone"><option value="all">All zones</option><option value="production">production</option><option value="script">script</option><option value="test">test</option></select>` +
  `<select id="ntm-detector-filter" class="control-select ntm-select" aria-label="Filter by detector"><option value="all">All detectors</option></select>` +
  `<select id="ntm-tier-filter" class="control-select ntm-select" aria-label="Filter by tier"><option value="all">All tiers</option></select>` +
  `<input id="ntm-search" class="ntm-search" type="search" placeholder="Filter treemap…" autocomplete="off" spellcheck="false" aria-label="Filter treemap files" /></div></div>` +
  `<div id="ntm-viewport" class="ntm-viewport"></div>` +
  `<div id="ntm-issue-drawer" class="ntm-issue-drawer hidden" style="border-top:1px solid var(--border);background:var(--bg-elev, var(--bg-panel));flex-shrink:0;"></div>` +
  `<div id="ntm-tooltip" class="ntm-tooltip hidden"></div>`;

function wireTreemapToolbarControls(root, els) {
  els.zoomOut.addEventListener("click", () => { zoomOutOneFolder(); });
  els.sizeSelect.addEventListener("change", (ev) => { tmState.sizeMode = ev.target.value; renderNativeTreemap(); });
  els.zoneSelect.addEventListener("change", (ev) => { tmState.selectedZone = ev.target.value; renderNativeTreemap(); });
  els.detectorSelect.addEventListener("change", (ev) => { tmState.selectedDetector = ev.target.value; renderNativeTreemap(); });
  els.tierSelect.addEventListener("change", (ev) => { tmState.selectedTier = ev.target.value; renderNativeTreemap(); });
  els.searchInput.addEventListener("input", (ev) => { tmState.searchQuery = ev.target.value.trim(); renderNativeTreemap(); });
  root.querySelectorAll(".ntm-color-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      root.querySelectorAll(".ntm-color-btn").forEach((b) => {
        const active = b === btn;
        b.classList.toggle("active", active);
        b.setAttribute("aria-pressed", String(active));
      });
      tmState.colorMode = btn.dataset.mode;
      renderNativeTreemap();
    });
  });
}

function wireTreemapViewportEvents(els) {
  els.viewport.addEventListener("click", (ev) => {
    if (ev.target.closest("[data-ntm-clear]")) {
      tmState.searchQuery = ""; tmState.selectedZone = "all"; tmState.selectedDetector = "all"; tmState.selectedTier = "all";
      els.searchInput.value = ""; els.zoneSelect.value = "all"; els.detectorSelect.value = "all"; els.tierSelect.value = "all";
      renderNativeTreemap();
      return;
    }
    const tile = ev.target.closest(".ntm-node");
    if (tile) activateTreemapNode(tmState.renderedNodesByPath.get(tile.dataset.path));
  });
  els.viewport.addEventListener("keydown", (ev) => {
    if (ev.key !== "Enter" && ev.key !== " ") return;
    const tile = ev.target.closest(".ntm-node");
    if (!tile) return;
    ev.preventDefault();
    activateTreemapNode(tmState.renderedNodesByPath.get(tile.dataset.path));
  });
  els.viewport.addEventListener("mousemove", (ev) => {
    const tile = ev.target.closest(".ntm-node");
    if (!tile) { els.tooltip.classList.add("hidden"); return; }
    const node = tmState.renderedNodesByPath.get(tile.dataset.path);
    if (node) showTreemapTooltip(els, ev, node);
  });
  els.viewport.addEventListener("mouseleave", () => { els.tooltip.classList.add("hidden"); });
}

function wireTreemapIssueDrawerEvents(els) {
  els.issueDrawer.addEventListener("click", (ev) => {
    if (ev.target.closest("[data-ntm-close-drawer]")) {
      tmState.selectedFileNode = null;
      renderTreemapIssueDrawer(els);
      return;
    }
    const copyBtn = ev.target.closest("[data-ntm-copy-resolve]");
    if (copyBtn) {
      ev.stopPropagation();
      const cmd = copyBtn.getAttribute("data-ntm-copy-resolve") || "";
      if (cmd && typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
        navigator.clipboard.writeText(cmd).then(() => {
          const prev = copyBtn.textContent;
          copyBtn.textContent = "Copied";
          setTimeout(() => { copyBtn.textContent = prev || "Copy resolve"; }, 1400);
        }).catch(() => {
          copyBtn.textContent = "Copy failed";
          setTimeout(() => { copyBtn.textContent = "Copy resolve"; }, 1400);
        });
      }
      return;
    }
    const row = ev.target.closest("[data-ntm-issue-file]");
    const fPath = row?.getAttribute("data-ntm-issue-file") || "";
    if (fPath) {
      state.treemapFocusPath = fPath;
      updateTreemapFocusHighlight();
      onSelectFileCallback(fPath, row.getAttribute("data-ntm-issue-span") || "");
    }
  });
}

function wireTreemapGlobalHooks(els) {
  if (!tmState.keydownBound && typeof window !== "undefined") {
    tmState.keydownBound = true;
    window.addEventListener("keydown", (ev) => {
      if (ev.key !== "Escape" || state.activeTab !== VIEWER_TABS.TREEMAP) return;
      const modal = typeof document !== "undefined" ? document.getElementById("shortcuts-modal") : null;
      if (modal && !modal.classList.contains("hidden")) return;
      if (typeof document !== "undefined" && document.activeElement === els.searchInput && els.searchInput.value) return;
      if (tmState.selectedFileNode) {
        tmState.selectedFileNode = null;
        renderTreemapIssueDrawer(els);
        ev.preventDefault();
        return;
      }
      if (zoomOutOneFolder()) ev.preventDefault();
    });
  }
  if (typeof ResizeObserver !== "undefined") {
    tmState.resizeObserver = new ResizeObserver(() => {
      if (state.activeTab === VIEWER_TABS.TREEMAP && tmState.payload?.tree) renderNativeTreemap();
    });
    tmState.resizeObserver.observe(els.viewport);
  }
}

function ensureTreemapDom() {
  const root = el.treemapRoot;
  if (!root) return null;
  if (tmState.domBuilt && tmState.els) return tmState.els;
  root.innerHTML = TREEMAP_ROOT_MARKUP;
  const els = {
    summary: root.querySelector("#ntm-summary"),
    badges: root.querySelector("#ntm-badges"),
    zoomOut: root.querySelector("#ntm-zoom-out"),
    breadcrumbs: root.querySelector("#ntm-breadcrumbs"),
    sizeSelect: root.querySelector("#ntm-size-metric"),
    legend: root.querySelector("#ntm-legend"),
    zoneSelect: root.querySelector("#ntm-zone-filter"),
    detectorSelect: root.querySelector("#ntm-detector-filter"),
    tierSelect: root.querySelector("#ntm-tier-filter"),
    searchInput: root.querySelector("#ntm-search"),
    viewport: root.querySelector("#ntm-viewport"),
    issueDrawer: root.querySelector("#ntm-issue-drawer"),
    tooltip: root.querySelector("#ntm-tooltip"),
  };
  wireTreemapToolbarControls(root, els);
  wireTreemapViewportEvents(els);
  wireTreemapIssueDrawerEvents(els);
  wireTreemapGlobalHooks(els);
  tmState.domBuilt = true;
  tmState.els = els;
  return els;
}

function showTreemapTooltip(els, ev, node) {
  const tt = els.tooltip;
  const churnVal = node.total_churn ?? node.churn ?? 0;
  const loc = Number(node.loc ?? 0);
  let html = `<div class="ntm-tt-title">${escapeHtml(node.path)}</div>`;
  const dirInfo = node.kind === "dir" ? `${Number(node.file_count || 0)} files · ` : "";
  html += `<div class="ntm-tt-meta">${dirInfo}${loc} LOC · ←${Number(node.fan_in || 0)} →${Number(node.fan_out || 0)} · churn ${Number(churnVal)} · ${Number(node.open_issues || 0)} open</div>`;
  if (Array.isArray(node.issues) && node.issues.length > 0) {
    for (const iss of node.issues.slice(0, 6)) {
      const hold = iss.suspect_hold ? " [SUSPECT-HOLD]" : "";
      html += `<div class="ntm-tt-issue">• [${escapeHtml(iss.tier)} · ${escapeHtml(iss.detector)}]${hold} ${escapeHtml(iss.span)}: ${escapeHtml(iss.summary)}</div>`;
    }
  }
  tt.innerHTML = html;
  tt.classList.remove("hidden");
  const rect = tt.getBoundingClientRect();
  const ttW = rect.width || 320;
  const ttH = rect.height || 120;
  const margin = 10;
  let x = ev.clientX + 14;
  let y = ev.clientY + 14;
  if (x + ttW + margin > window.innerWidth) x = Math.max(margin, ev.clientX - ttW - 14);
  if (y + ttH + margin > window.innerHeight) y = Math.max(margin, ev.clientY - ttH - 14);
  tt.style.left = `${x}px`;
  tt.style.top = `${y}px`;
}

function renderTreemapBreadcrumbs(els) {
  els.breadcrumbs.innerHTML = "";
  els.zoomOut.disabled = tmState.navStack.length <= 1;
  tmState.navStack.forEach((n, idx) => {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "ntm-crumb";
    btn.textContent = idx === 0 ? "root" : n.name;
    btn.addEventListener("click", () => {
      tmState.navStack = tmState.navStack.slice(0, idx + 1);
      tmState.currentNode = tmState.navStack[tmState.navStack.length - 1];
      tmState.selectedFileNode = null;
      renderNativeTreemap();
    });
    els.breadcrumbs.appendChild(btn);
    if (idx < tmState.navStack.length - 1) {
      const sep = document.createElement("span");
      sep.className = "ntm-crumb-sep";
      sep.textContent = "/";
      els.breadcrumbs.appendChild(sep);
    }
  });
}

function createTreemapBoxEl(box, focusedPath) {
  const n = box.node;
  const div = document.createElement("div");
  const isFocused = focusedPath && (n.path === focusedPath || (n.kind === "dir" && (focusedPath === n.path || focusedPath.startsWith(n.path + "/"))));
  div.className = isFocused ? "ntm-node is-focused" : "ntm-node";
  div.dataset.path = n.path || "";
  div.dataset.kind = n.kind || "file";
  div.setAttribute("role", "button");
  div.setAttribute("tabindex", "0");
  div.setAttribute("aria-label", `${n.path || n.name} (${Number(n.loc ?? 0)} LOC, ${Number(n.open_issues || 0)} open issues)`);

  const x0 = Math.round(box.x);
  const y0 = Math.round(box.y);
  const x1 = Math.round(box.x + box.w);
  const y1 = Math.round(box.y + box.h);
  const wPx = Math.max(1, x1 - x0);
  const hPx = Math.max(1, y1 - y0);
  div.style.left = `${x0}px`;
  div.style.top = `${y0}px`;
  div.style.width = `${wPx}px`;
  div.style.height = `${hPx}px`;
  div.style.background = computeTreemapNodeColor(n, tmState.colorMode);
  if (wPx > 48 && hPx > 22) {
    const lbl = document.createElement("div");
    lbl.className = "ntm-node-label";
    lbl.textContent = n.kind === "dir" ? `${n.name}/` : n.name;
    div.appendChild(lbl);
    if (hPx > 38) {
      const sub = document.createElement("div");
      sub.className = "ntm-node-sub";
      sub.textContent = `${Number(n.loc ?? 0)} LOC · ${Number(n.open_issues || 0)} open`;
      div.appendChild(sub);
    }
  }
  return div;
}

export function updateTreemapFocusHighlight() {
  const vp = tmState.els?.viewport;
  if (!vp) return;
  const focusedPath = state.treemapFocusPath || "";
  for (const tile of vp.querySelectorAll(".ntm-node")) {
    const p = tile.dataset.path || "";
    const isDir = tile.dataset.kind === "dir";
    const isFocused = Boolean(focusedPath && (p === focusedPath || (isDir && (focusedPath === p || focusedPath.startsWith(p + "/")))));
    tile.classList.toggle("is-focused", isFocused);
  }
}

export function renderNativeTreemap() {
  const els = ensureTreemapDom();
  if (!els) return;
  if (!tmState.payload?.tree) {
    els.viewport.innerHTML = `<div class="ntm-empty">Treemap unavailable — run <code>plexer build</code> and <code>plexer health scan</code> first.</div>`;
    renderTreemapIssueDrawer(els);
    return;
  }
  const { tree, scores, meta } = tmState.payload;
  const isUnscanned =
    meta?.scanned === false ||
    scores?.scanned === false ||
    (meta?.scan_count === 0 && (meta?.open_issues || tree.open_issues || 0) === 0);

  if (isUnscanned) {
    els.summary.textContent = `${tree.file_count} files · ${tree.loc} LOC · unscanned`;
    els.badges.innerHTML = `<span class="ntm-badge" style="border-color:rgba(245,158,11,0.55);color:#f59e0b;">Unscanned</span>`;
    renderTreemapBreadcrumbs(els);
    renderTreemapLegend(els);
    els.viewport.innerHTML = `<div class="ntm-empty">Repository has not been scanned yet — run <code>plexer health scan</code> first.</div>`;
    tmState.selectedFileNode = null;
    renderTreemapIssueDrawer(els);
    return;
  }

  const filters = activeTreemapFilters();
  const filterActive = hasActiveTreemapFilter(filters);
  const viewRoot = buildFilteredTreemapView(tmState.currentNode || tree, filters);
  const summaryNode = filterActive && viewRoot ? viewRoot : tree;
  const filterSuffix = filterActive ? " (filtered)" : "";
  els.summary.textContent = `${summaryNode.file_count} files · ${summaryNode.loc} LOC · ${summaryNode.open_issues} open · ${summaryNode.total_churn || 0} churn${filterSuffix}`;

  const wontfixGap = Number(scores?.wontfix_gap ?? 0);
  const wontfixCount = Number(scores?.wontfix_count ?? 0);
  els.badges.innerHTML =
    `<span class="ntm-badge">Strict <strong>${Number(scores?.strict ?? 100)}%</strong></span>` +
    `<span class="ntm-badge">Overall ${Number(scores?.overall ?? 100)}%</span>` +
    `<span class="ntm-badge">Objective ${Number(scores?.objective ?? 100)}%</span>` +
    `<span class="ntm-badge">Verified ${Number(scores?.verified ?? 100)}%</span>` +
    (wontfixGap > 0
      ? `<span class="ntm-badge" style="border-color:rgba(245,158,11,0.55);color:#f59e0b;" title="Strict gap attributable to wontfix issues">Wontfix -${wontfixGap.toFixed(1)}% (${wontfixCount})</span>`
      : "");

  renderTreemapBreadcrumbs(els);
  renderTreemapLegend(els);

  const vp = els.viewport;
  vp.innerHTML = "";
  tmState.renderedNodesByPath.clear();
  const filtered = viewRoot?.children || [];
  if (filtered.length === 0) {
    vp.innerHTML =
      `<div class="ntm-empty">` +
        `<span>No files match the current filter.</span>` +
        `<button type="button" class="btn-xs" data-ntm-clear="1">Clear filter</button>` +
      `</div>`;
    renderTreemapIssueDrawer(els);
    return;
  }
  const children = filtered.map((c) => ({ node: c, value: computeTreemapNodeSize(c, tmState.sizeMode) }));
  const boxes = squarifyTreemap(children, { x: 0, y: 0, w: vp.clientWidth || 960, h: vp.clientHeight || 600 });
  const focusedPath = state.treemapFocusPath || "";
  const frag = document.createDocumentFragment();
  for (const box of boxes) {
    tmState.renderedNodesByPath.set(box.node.path || "", box.node);
    frag.appendChild(createTreemapBoxEl(box, focusedPath));
  }
  vp.appendChild(frag);
  renderTreemapIssueDrawer(els);
}

function findAncestorChain(node, targetPath, trail) {
  const nextTrail = trail.concat([node]);
  if (node.path === targetPath) return nextTrail;
  for (const child of node.children || []) {
    if (child.path === targetPath || (child.kind === "dir" && targetPath.startsWith(child.path + "/"))) {
      const hit = findAncestorChain(child, targetPath, nextTrail);
      if (hit) return hit;
    }
  }
  return null;
}

export function syncTreemapFocus() {
  if (!tmState.payload?.tree) return;
  const rawPath = state.treemapFocusPath || "";
  let norm = String(rawPath).replace(/\\/g, "/");
  while (norm.startsWith("./")) norm = norm.slice(2);
  while (norm.length > 1 && norm.endsWith("/")) norm = norm.slice(0, -1);

  if (!norm) {
    tmState.navStack = [tmState.payload.tree];
    tmState.currentNode = tmState.payload.tree;
  } else {
    const chain = findAncestorChain(tmState.payload.tree, norm, []);
    if (chain && chain.length > 0) {
      const last = chain[chain.length - 1];
      const dirChain = last.kind === "dir" && (last.children || []).length > 0 ? chain : chain.slice(0, Math.max(1, chain.length - 1));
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
      tmState.payload = await res.json();
      sidecarState.treemapLoadedKey = key;
      if (els) populateTreemapFilterDropdowns(els, tmState.payload?.tree);
      tmState.navStack = [tmState.payload.tree];
      tmState.currentNode = tmState.payload.tree;
      tmState.selectedFileNode = null;
      syncTreemapFocus();
      return;
    }
  } catch {
    tmState.payload = null;
  }
  if (reqId === sidecarState.treemapReqSeq) {
    tmState.payload = null;
    renderNativeTreemap();
  }
}
