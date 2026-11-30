/**
 * Native in-app squarified health treemap renderer (`treemap.js`).
 * Consumes compact `/api/treemap-data` JSON (or embedded `window.__PLEXER_DATA__.treemapData`)
 * directly in `#treemap-root` with exact area conservation, normalized directory coloring,
 * size metric switching, color legend, and delegated events.
 */
import { el, state, sidecarState, escapeHtml } from "./state.js";
import { apiFetch } from "./transport.js";

const tmState = {
  payload: null,
  currentNode: null,
  navStack: [],
  colorMode: "cruft",
  sizeMode: "loc",
  searchQuery: "",
  selectedZone: "all",
  domBuilt: false,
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
  tmState.renderedNodesByPath.clear();
}

export function setTreemapSearchQuery(q) {
  tmState.searchQuery = String(q ?? "").trim();
  if (tmState.els?.searchInput) {
    tmState.els.searchInput.value = tmState.searchQuery;
  }
  if (state.activeTab === "treemap" && tmState.payload?.tree) {
    renderNativeTreemap();
  }
}

function worstRatioFromStats(sum, maxA, minA, sideLength) {
  if (sum <= 0 || minA <= 0 || sideLength <= 0) return Infinity;
  const s2 = sum * sum;
  const w2 = sideLength * sideLength;
  return Math.max((w2 * maxA) / s2, s2 / (w2 * minA));
}

export function squarifyTreemap(items, rect) {
  const results = [];
  if (!rect || !Number.isFinite(rect.w) || !Number.isFinite(rect.h)) return results;
  let x = Number.isFinite(rect.x) ? rect.x : 0;
  let y = Number.isFinite(rect.y) ? rect.y : 0;
  let w = rect.w;
  let h = rect.h;
  const valid = items.filter((it) => Number.isFinite(it.value) && it.value > 0).sort((a, b) => b.value - a.value);
  const totalValue = valid.reduce((acc, it) => acc + it.value, 0);
  if (totalValue <= 0 || w <= 0 || h <= 0) return results;

  const totalArea = w * h;
  const scaled = valid.map((it) => ({ ...it, area: (it.value / totalValue) * totalArea }));

  let row = [];
  let rowSum = 0;
  let rowMax = 0;
  let rowMin = Infinity;
  let idx = 0;

  function layoutRow(r, rArea) {
    if (rArea <= 0 || w <= 1e-6 || h <= 1e-6) return;
    if (w >= h) {
      const rowW = Math.min(w, rArea / h);
      let curY = y;
      for (let i = 0; i < r.length; i++) {
        const it = r[i];
        const itemH = i === r.length - 1 ? Math.max(0, y + h - curY) : (rowW > 1e-6 ? it.area / rowW : 0);
        results.push({ ...it, x, y: curY, w: rowW, h: itemH });
        curY += itemH;
      }
      x += rowW;
      w = Math.max(0, w - rowW);
    } else {
      const rowH = Math.min(h, rArea / w);
      let curX = x;
      for (let i = 0; i < r.length; i++) {
        const it = r[i];
        const itemW = i === r.length - 1 ? Math.max(0, x + w - curX) : (rowH > 1e-6 ? it.area / rowH : 0);
        results.push({ ...it, x: curX, y, w: itemW, h: rowH });
        curX += itemW;
      }
      y += rowH;
      h = Math.max(0, h - rowH);
    }
  }

  while (idx < scaled.length) {
    const next = scaled[idx];
    const shortSide = Math.max(1e-3, Math.min(w, h));
    const nextSum = rowSum + next.area;
    const nextMax = Math.max(rowMax, next.area);
    const nextMin = Math.min(rowMin, next.area);
    if (
      row.length === 0 ||
      worstRatioFromStats(nextSum, nextMax, nextMin, shortSide) <= worstRatioFromStats(rowSum, rowMax, rowMin, shortSide)
    ) {
      row.push(next);
      rowSum = nextSum;
      rowMax = nextMax;
      rowMin = nextMin;
      idx += 1;
    } else {
      layoutRow(row, rowSum);
      row = [];
      rowSum = 0;
      rowMax = 0;
      rowMin = Infinity;
    }
  }
  if (row.length > 0) layoutRow(row, rowSum);
  return results;
}

function matchesTreemapFilters(node) {
  if (node.kind === "file") {
    if (tmState.selectedZone !== "all" && node.zone !== tmState.selectedZone) return false;
    if (tmState.searchQuery) {
      const q = tmState.searchQuery.toLowerCase();
      const pathMatch = (node.path || "").toLowerCase().includes(q);
      const issueMatch = (node.issues || []).some(
        (i) => (i.summary || "").toLowerCase().includes(q) || (i.detector || "").toLowerCase().includes(q)
      );
      return pathMatch || issueMatch;
    }
    return true;
  }
  return (node.children || []).some(matchesTreemapFilters);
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
    tmState.navStack.push(n);
    tmState.currentNode = n;
    renderNativeTreemap();
  } else if (n.path) {
    state.treemapFocusPath = n.path;
    updateTreemapFocusHighlight();
    onSelectFileCallback(n.path);
  }
}

function ensureTreemapDom() {
  const root = el.treemapRoot;
  if (!root) return null;
  if (tmState.domBuilt && tmState.els) return tmState.els;

  root.innerHTML =
    `<div class="ntm-header">` +
      `<div class="ntm-title-wrap">` +
        `<strong>Health Treemap</strong>` +
        `<span id="ntm-summary" class="ntm-summary"></span>` +
      `</div>` +
      `<div id="ntm-badges" class="ntm-badges"></div>` +
    `</div>` +
    `<div class="ntm-toolbar">` +
      `<div class="ntm-breadcrumbs-wrap">` +
        `<button type="button" id="ntm-zoom-out" class="btn-xs" title="Zoom out one folder">Back</button>` +
        `<div id="ntm-breadcrumbs" class="ntm-breadcrumbs"></div>` +
      `</div>` +
      `<div class="ntm-controls">` +
        `<span class="ntm-label">Size</span>` +
        `<select id="ntm-size-metric" class="control-select ntm-select" aria-label="Tile size metric">` +
          `<option value="loc">LOC</option>` +
          `<option value="symbols">Symbols</option>` +
          `<option value="issues">Issues</option>` +
          `<option value="coupling">Coupling</option>` +
        `</select>` +
        `<span class="ntm-label">Color</span>` +
        `<button type="button" class="btn-xs ntm-color-btn active" data-mode="cruft" aria-pressed="true">cruft</button>` +
        `<button type="button" class="btn-xs ntm-color-btn" data-mode="coupling" aria-pressed="false">coupling</button>` +
        `<button type="button" class="btn-xs ntm-color-btn" data-mode="churn" aria-pressed="false">churn</button>` +
        `<button type="button" class="btn-xs ntm-color-btn" data-mode="loc" aria-pressed="false">loc</button>` +
        `<div id="ntm-legend" class="ntm-legend" aria-label="Color scale legend"></div>` +
        `<select id="ntm-zone-filter" class="control-select ntm-select" aria-label="Filter by zone">` +
          `<option value="all">All zones</option>` +
          `<option value="production">production</option>` +
          `<option value="script">script</option>` +
          `<option value="test">test</option>` +
        `</select>` +
        `<input id="ntm-search" class="ntm-search" type="search" placeholder="Filter treemap…" autocomplete="off" spellcheck="false" aria-label="Filter treemap files" />` +
      `</div>` +
    `</div>` +
    `<div id="ntm-viewport" class="ntm-viewport"></div>` +
    `<div id="ntm-tooltip" class="ntm-tooltip hidden"></div>`;

  const els = {
    summary: root.querySelector("#ntm-summary"),
    badges: root.querySelector("#ntm-badges"),
    zoomOut: root.querySelector("#ntm-zoom-out"),
    breadcrumbs: root.querySelector("#ntm-breadcrumbs"),
    sizeSelect: root.querySelector("#ntm-size-metric"),
    legend: root.querySelector("#ntm-legend"),
    zoneSelect: root.querySelector("#ntm-zone-filter"),
    searchInput: root.querySelector("#ntm-search"),
    viewport: root.querySelector("#ntm-viewport"),
    tooltip: root.querySelector("#ntm-tooltip"),
  };

  els.zoomOut.addEventListener("click", () => {
    if (tmState.navStack.length > 1) {
      tmState.navStack.pop();
      tmState.currentNode = tmState.navStack[tmState.navStack.length - 1];
      renderNativeTreemap();
    }
  });
  els.sizeSelect.addEventListener("change", (ev) => {
    tmState.sizeMode = ev.target.value;
    renderNativeTreemap();
  });
  els.zoneSelect.addEventListener("change", (ev) => {
    tmState.selectedZone = ev.target.value;
    renderNativeTreemap();
  });
  els.searchInput.addEventListener("input", (ev) => {
    tmState.searchQuery = ev.target.value.trim();
    renderNativeTreemap();
  });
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

  // Delegated viewport events (zero per-tile closures)
  els.viewport.addEventListener("click", (ev) => {
    const clearBtn = ev.target.closest("[data-ntm-clear]");
    if (clearBtn) {
      tmState.searchQuery = "";
      tmState.selectedZone = "all";
      els.searchInput.value = "";
      els.zoneSelect.value = "all";
      renderNativeTreemap();
      return;
    }
    const tile = ev.target.closest(".ntm-node");
    if (!tile) return;
    const node = tmState.renderedNodesByPath.get(tile.dataset.path);
    activateTreemapNode(node);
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
    if (!tile) {
      els.tooltip.classList.add("hidden");
      return;
    }
    const node = tmState.renderedNodesByPath.get(tile.dataset.path);
    if (node) showTreemapTooltip(els, ev, node);
  });
  els.viewport.addEventListener("mouseleave", () => {
    els.tooltip.classList.add("hidden");
  });

  if (typeof ResizeObserver !== "undefined") {
    tmState.resizeObserver = new ResizeObserver(() => {
      if (state.activeTab === "treemap" && tmState.payload?.tree) {
        renderNativeTreemap();
      }
    });
    tmState.resizeObserver.observe(els.viewport);
  }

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
      html += `<div class="ntm-tt-issue">• [${escapeHtml(iss.tier)} · ${escapeHtml(iss.detector)}] ${escapeHtml(iss.span)}: ${escapeHtml(iss.summary)}</div>`;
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
    return;
  }
  const { tree, scores } = tmState.payload;
  els.summary.textContent = `${tree.file_count} files · ${tree.loc} LOC · ${tree.open_issues} open · ${tree.total_churn || 0} churn`;
  els.badges.innerHTML =
    `<span class="ntm-badge">Strict <strong>${Number(scores?.strict ?? 100)}%</strong></span>` +
    `<span class="ntm-badge">Overall ${Number(scores?.overall ?? 100)}%</span>` +
    `<span class="ntm-badge">Objective ${Number(scores?.objective ?? 100)}%</span>`;
  renderTreemapBreadcrumbs(els);
  renderTreemapLegend(els);

  const vp = els.viewport;
  vp.innerHTML = "";
  tmState.renderedNodesByPath.clear();
  const filtered = (tmState.currentNode?.children || []).filter(matchesTreemapFilters);
  if (filtered.length === 0) {
    vp.innerHTML =
      `<div class="ntm-empty">` +
        `<span>No files match the current filter.</span>` +
        `<button type="button" class="btn-xs" data-ntm-clear="1">Clear filter</button>` +
      `</div>`;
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
  if (state.activeTab === "treemap") renderNativeTreemap();
}

export async function ensureTreemapLoaded(force = false) {
  if (!el.treemapRoot) return;
  if (window.__PLEXER_DATA__?.treemapData) {
    tmState.payload = window.__PLEXER_DATA__.treemapData;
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
      tmState.navStack = [tmState.payload.tree];
      tmState.currentNode = tmState.payload.tree;
      syncTreemapFocus();
      return;
    }
  } catch { /* fall through */ }
  if (reqId === sidecarState.treemapReqSeq) {
    tmState.payload = null;
    renderNativeTreemap();
  }
}
