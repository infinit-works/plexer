/**
 * Native in-app squarified health treemap renderer (`treemap.js`).
 * Consumes compact `/api/treemap-data` JSON (or embedded `window.__PLEXER_DATA__.treemapData`)
 * directly in `#treemap-root` with zero iframe rebuilds.
 */
import { el, state, sidecarState, escapeHtml } from "./state.js";
import { apiFetch } from "./transport.js";

const tmState = {
  payload: null,
  currentNode: null,
  navStack: [],
  colorMode: "cruft",
  searchQuery: "",
  selectedZone: "all",
  domBuilt: false,
  els: null,
};

let onSelectFileCallback = () => {};

export function registerTreemapSelectHandler(fn) {
  onSelectFileCallback = typeof fn === "function" ? fn : () => {};
}

function worstRatioFromStats(sum, maxA, minA, sideLength) {
  if (sum <= 0 || minA <= 0 || sideLength <= 0) return Infinity;
  const s2 = sum * sum;
  const w2 = sideLength * sideLength;
  return Math.max((w2 * maxA) / s2, s2 / (w2 * minA));
}

export function squarifyTreemap(items, rect) {
  const results = [];
  let { x, y, w, h } = rect;
  const valid = items.filter((it) => it.value > 0).sort((a, b) => b.value - a.value);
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
    if (w >= h) {
      const rowW = rArea / Math.max(1, h);
      let curY = y;
      for (const it of r) {
        const itemH = it.area / Math.max(1, rowW);
        results.push({ ...it, x, y: curY, w: rowW, h: itemH });
        curY += itemH;
      }
      x += rowW;
      w = Math.max(0, w - rowW);
    } else {
      const rowH = rArea / Math.max(1, w);
      let curX = x;
      for (const it of r) {
        const itemW = it.area / Math.max(1, rowH);
        results.push({ ...it, x: curX, y, w: itemW, h: rowH });
        curX += itemW;
      }
      y += rowH;
      h = Math.max(0, h - rowH);
    }
  }

  while (idx < scaled.length) {
    const next = scaled[idx];
    const shortSide = Math.max(1, Math.min(w, h));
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

function computeTreemapNodeColor(node, mode) {
  if (mode === "cruft") return pickColorStep(node.open_issues || 0, [0, 2, 5], ["#065f46", "#b45309", "#c2410c", "#b91c1c"]);
  if (mode === "coupling") return pickColorStep((node.fan_in || 0) + (node.fan_out || 0), [2, 8, 18], ["#1e3a8a", "#0284c7", "#7c3aed", "#be185d"]);
  if (mode === "churn") {
    const ch = (node.total_churn ?? node.churn ?? 0) * Math.max(1, Math.log10((node.loc || 10) + 1));
    return pickColorStep(ch, [1, 6, 15], ["#1f2937", "#0f766e", "#d97706", "#dc2626"]);
  }
  return pickColorStep(node.loc || 0, [99, 299, 599], ["#1e293b", "#1d4ed8", "#4338ca", "#6d28d9"]);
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
        `<button type="button" id="ntm-zoom-out" class="btn-xs" title="Zoom out">← Back</button>` +
        `<div id="ntm-breadcrumbs" class="ntm-breadcrumbs"></div>` +
      `</div>` +
      `<div class="ntm-controls">` +
        `<span class="ntm-label">Color:</span>` +
        `<button type="button" class="btn-xs ntm-color-btn active" data-mode="cruft">cruft</button>` +
        `<button type="button" class="btn-xs ntm-color-btn" data-mode="coupling">coupling</button>` +
        `<button type="button" class="btn-xs ntm-color-btn" data-mode="churn">churn</button>` +
        `<button type="button" class="btn-xs ntm-color-btn" data-mode="loc">loc</button>` +
        `<select id="ntm-zone-filter" class="control-select ntm-select" title="Filter by zone">` +
          `<option value="all">All zones</option>` +
          `<option value="production">production</option>` +
          `<option value="script">script</option>` +
          `<option value="test">test</option>` +
        `</select>` +
        `<input id="ntm-search" class="ntm-search" type="search" placeholder="Filter treemap..." autocomplete="off" spellcheck="false" />` +
      `</div>` +
    `</div>` +
    `<div id="ntm-viewport" class="ntm-viewport"></div>` +
    `<div id="ntm-tooltip" class="ntm-tooltip hidden"></div>`;

  const els = {
    summary: root.querySelector("#ntm-summary"),
    badges: root.querySelector("#ntm-badges"),
    zoomOut: root.querySelector("#ntm-zoom-out"),
    breadcrumbs: root.querySelector("#ntm-breadcrumbs"),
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
      root.querySelectorAll(".ntm-color-btn").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      tmState.colorMode = btn.dataset.mode;
      renderNativeTreemap();
    });
  });

  tmState.domBuilt = true;
  tmState.els = els;
  return els;
}

function showTreemapTooltip(els, ev, node) {
  const tt = els.tooltip;
  const churnVal = node.total_churn ?? node.churn ?? 0;
  let html = `<div class="ntm-tt-title">${escapeHtml(node.path)}</div>`;
  html += `<div class="ntm-tt-meta">${Number(node.loc || 0)} LOC · ←${Number(node.fan_in || 0)} →${Number(node.fan_out || 0)} · churn ${Number(churnVal)} · ${Number(node.open_issues || 0)} open</div>`;
  if (Array.isArray(node.issues) && node.issues.length > 0) {
    for (const iss of node.issues.slice(0, 6)) {
      html += `<div class="ntm-tt-issue">• [${escapeHtml(iss.tier)} · ${escapeHtml(iss.detector)}] ${escapeHtml(iss.span)}: ${escapeHtml(iss.summary)}</div>`;
    }
  }
  tt.innerHTML = html;
  tt.classList.remove("hidden");
  const x = Math.min(window.innerWidth - 420, ev.clientX + 14);
  const y = Math.min(window.innerHeight - 170, ev.clientY + 14);
  tt.style.left = `${Math.max(8, x)}px`;
  tt.style.top = `${Math.max(8, y)}px`;
}

function renderTreemapBreadcrumbs(els) {
  els.breadcrumbs.innerHTML = "";
  tmState.navStack.forEach((n, idx) => {
    const span = document.createElement("span");
    span.className = "ntm-crumb";
    span.textContent = idx === 0 ? "root" : n.name;
    span.addEventListener("click", () => {
      tmState.navStack = tmState.navStack.slice(0, idx + 1);
      tmState.currentNode = tmState.navStack[tmState.navStack.length - 1];
      renderNativeTreemap();
    });
    els.breadcrumbs.appendChild(span);
    if (idx < tmState.navStack.length - 1) {
      const sep = document.createElement("span");
      sep.className = "ntm-crumb-sep";
      sep.textContent = "/";
      els.breadcrumbs.appendChild(sep);
    }
  });
}

function createTreemapBoxEl(box, focusedPath, els) {
  const n = box.node;
  const div = document.createElement("div");
  const isFocused = focusedPath && (n.path === focusedPath || (n.kind === "dir" && (focusedPath === n.path || focusedPath.startsWith(n.path + "/"))));
  div.className = isFocused ? "ntm-node is-focused" : "ntm-node";
  div.style.left = `${Math.round(box.x)}px`;
  div.style.top = `${Math.round(box.y)}px`;
  div.style.width = `${Math.max(1, Math.round(box.w))}px`;
  div.style.height = `${Math.max(1, Math.round(box.h))}px`;
  div.style.background = computeTreemapNodeColor(n, tmState.colorMode);
  if (box.w > 48 && box.h > 22) {
    const lbl = document.createElement("div");
    lbl.className = "ntm-node-label";
    lbl.textContent = n.kind === "dir" ? `${n.name}/` : n.name;
    div.appendChild(lbl);
    if (box.h > 38) {
      const sub = document.createElement("div");
      sub.className = "ntm-node-sub";
      sub.textContent = `${n.loc} LOC · ${n.open_issues || 0} open`;
      div.appendChild(sub);
    }
  }
  div.addEventListener("click", () => {
    if (n.kind === "dir" && (n.children || []).length > 0) {
      tmState.navStack.push(n);
      tmState.currentNode = n;
      renderNativeTreemap();
    } else if (n.path) {
      onSelectFileCallback(n.path);
    }
  });
  div.addEventListener("mousemove", (ev) => showTreemapTooltip(els, ev, n));
  div.addEventListener("mouseleave", () => els.tooltip.classList.add("hidden"));
  return div;
}

export function renderNativeTreemap() {
  const els = ensureTreemapDom();
  if (!els) return;
  if (!tmState.payload?.tree) {
    els.viewport.innerHTML = `<div class="empty-state">Treemap unavailable — run <code>plexer build</code> and <code>plexer health scan</code> first.</div>`;
    return;
  }
  const { tree, scores } = tmState.payload;
  els.summary.textContent = `${tree.file_count} files · ${tree.loc} LOC · ${tree.open_issues} open · ${tree.total_churn || 0} churn`;
  els.badges.innerHTML =
    `<span class="ntm-badge">Strict <strong>${Number(scores?.strict ?? 100)}%</strong></span>` +
    `<span class="ntm-badge">Overall ${Number(scores?.overall ?? 100)}%</span>` +
    `<span class="ntm-badge">Objective ${Number(scores?.objective ?? 100)}%</span>`;
  renderTreemapBreadcrumbs(els);
  const vp = els.viewport;
  vp.innerHTML = "";
  const children = (tmState.currentNode?.children || []).filter(matchesTreemapFilters).map((c) => ({ node: c, value: Math.max(1, c.loc || 1) }));
  const boxes = squarifyTreemap(children, { x: 0, y: 0, w: vp.clientWidth || 960, h: vp.clientHeight || 600 });
  const focusedPath = state.treemapFocusPath || "";
  const frag = document.createDocumentFragment();
  for (const box of boxes) frag.appendChild(createTreemapBoxEl(box, focusedPath, els));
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

  sidecarState.treemapLoadedKey = key;
  const reqId = ++sidecarState.treemapReqSeq;
  try {
    const res = await apiFetch("/api/treemap-data");
    if (reqId !== sidecarState.treemapReqSeq) return;
    if (res?.ok) {
      tmState.payload = await res.json();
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
