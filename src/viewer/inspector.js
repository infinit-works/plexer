/**
 * Right Inspector panel, syntax-highlighted `/api/source` excerpt preview,
 * reachability & shortest-path trace, camera fitting/centering, contextual
 * folder breadcrumbs, URL hash state, and Legend popover controls.
 */
import {
  el,
  state,
  sidecarState,
  KIND_COLORS,
  FLOW_DURATION_MS,
  MAX_SOURCE_CACHE,
  getLruMap,
  setLruMap,
  escapeHtml,
  dirGroupOf,
  matchesScope,
  parseSpanRange,
  getIssuesForNode,
  classifyIssueUrgency,
  getCanvasRect,
  getUnobstructedViewportBounds,
  setCameraTarget,
  requestDraw,
  prefersReducedMotion,
} from "./state.js";
import { apiFetch } from "./transport.js";
import { resolveCanvasFocusIds } from "./lod.js";
import { syncOutlineSelection, toggleOutlineSidebar, updateSearchMatches } from "./outline.js";
import { syncTreemapFocus, setTreemapSearchQuery } from "./treemap.js";
import { canOpenSidecarFile } from "./sidecar.js";

const PREVIEW_COLLAPSED_LINES = 35;
const EDGE_SECTION_PAGE_CAP = 60;
const expandedEdgeSections = new Set();

const SYN_TOKEN_RE = /(\/\/.*$|--\s.*$|#[^!{\[].*$|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|\b(?:import|export|from|default|const|let|var|function|async|await|return|if|else|for|while|switch|case|break|continue|try|catch|finally|throw|new|class|extends|interface|type|enum|struct|impl|fn|pub|mod|use|match|def|elif|pass|local|then|end|elseif|do|repeat|until|true|false|null|nil|undefined|void|in|of)\b|\b\d+(?:\.\d+)?(?:n|px|ms|%)?\b|\b[A-Z][A-Za-z0-9_]{2,}\b)/g;

function highlightCodeLine(text) {
  const raw = String(text ?? "");
  if (!raw || raw.length > 600) return escapeHtml(raw);
  let out = "";
  let last = 0;
  SYN_TOKEN_RE.lastIndex = 0;
  let m;
  while ((m = SYN_TOKEN_RE.exec(raw)) !== null) {
    if (m.index > last) out += escapeHtml(raw.slice(last, m.index));
    const tok = m[0];
    const ch = tok[0];
    let cls = "syn-kw";
    if (ch === "/" || ch === "#" || (ch === "-" && tok[1] === "-")) cls = "syn-cmt";
    else if (ch === '"' || ch === "'" || ch === "`") cls = "syn-str";
    else if (ch >= "0" && ch <= "9") cls = "syn-num";
    else if (ch >= "A" && ch <= "Z") cls = "syn-type";
    out += `<span class="${cls}">${escapeHtml(tok)}</span>`;
    last = m.index + tok.length;
  }
  if (last < raw.length) out += escapeHtml(raw.slice(last));
  return out;
}

let viewActions = {
  setActiveTab: () => {},
  rebuildActiveView: () => {},
};

export function registerInspectorViewActions(hooks) {
  viewActions = { ...viewActions, ...hooks };
}

export function renderCanvasBreadcrumbs() {
  const bar = el.canvasBreadcrumbs;
  if (!bar) return;
  const key = state.focusedClusterKey;
  if (!key || state.activeTab === "treemap") {
    bar.classList.add("hidden");
    bar.innerHTML = "";
    return;
  }
  const container = state.clusterContainerByKey?.get(key) ?? null;
  if (!container) {
    bar.classList.add("hidden");
    bar.innerHTML = "";
    return;
  }
  const chain = [];
  let cur = container;
  while (cur && cur.kind !== "root") {
    chain.push(cur);
    cur = cur.parent;
  }
  chain.reverse();
  const repoLabel = state.contextGraph?.meta?.repoName || "root";
  const parts = [
    `<button type="button" class="crumb-btn" data-crumb-fit="1" title="Zoom out to full graph">${escapeHtml(repoLabel)}</button>`,
  ];
  for (let i = 0; i < chain.length; i++) {
    const c = chain[i];
    const isLast = i === chain.length - 1;
    parts.push(`<span class="crumb-sep" aria-hidden="true">/</span>`);
    parts.push(
      `<button type="button" class="crumb-btn${isLast ? " active" : ""}" data-crumb-key="${escapeHtml(c.key)}">${escapeHtml(c.label.replace(/\/$/, ""))}</button>`
    );
  }
  bar.innerHTML = parts.join("");
  bar.classList.remove("hidden");
}

export function clearFocusedCluster() {
  if (!state.focusedClusterKey) return;
  state.focusedClusterKey = null;
  renderCanvasBreadcrumbs();
}

export function fitNodesToScreen(targetNodes, maxZoom = 2.0, animate = true) {
  const nodes = targetNodes?.length ? targetNodes : state.nodes;
  const rect = getCanvasRect();
  if (!nodes.length || rect.width === 0 || rect.height === 0) return;

  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (const n of nodes) {
    const nx = n.targetX ?? n.x;
    const ny = n.targetY ?? n.y;
    minX = Math.min(minX, nx - n.radius - 32);
    maxX = Math.max(maxX, nx + n.radius + 32);
    minY = Math.min(minY, ny - n.radius - 32);
    maxY = Math.max(maxY, ny + n.radius + 32);
  }
  const bw = Math.max(120, maxX - minX);
  const bh = Math.max(120, maxY - minY);
  const bounds = getUnobstructedViewportBounds(rect);
  const availW = Math.max(220, bounds.right - bounds.left - 36);
  const availH = Math.max(180, bounds.bottom - bounds.top - 36);
  const scale = Math.min(maxZoom, Math.max(0.03, Math.min(availW / bw, availH / bh)));
  const tx = bounds.centerX - ((minX + maxX) / 2) * scale;
  const ty = bounds.centerY - ((minY + maxY) / 2) * scale;
  setCameraTarget(tx, ty, scale, animate, 95);
}

export function fitCircleToScreen(cx, cy, r, maxZoom = 2.4, animate = true) {
  const rect = getCanvasRect();
  if (!Number.isFinite(cx) || !Number.isFinite(cy) || !Number.isFinite(r) || rect.width === 0 || rect.height === 0) return;
  const pad = Math.max(26, r * 0.15);
  const bw = Math.max(120, (r + pad) * 2);
  const bh = Math.max(130, (r + pad) * 2 + 24);
  const bounds = getUnobstructedViewportBounds(rect);
  const availW = Math.max(220, bounds.right - bounds.left - 36);
  const availH = Math.max(180, bounds.bottom - bounds.top - 48);
  const scale = Math.min(maxZoom, Math.max(0.03, Math.min(availW / bw, availH / bh)));
  const pillClearanceWorld = 12 / Math.max(0.15, scale);
  const tx = bounds.centerX - cx * scale;
  const ty = bounds.centerY - (cy - pillClearanceWorld * 0.45) * scale;
  setCameraTarget(tx, ty, scale, animate, 95);
}

export function fitToScreen(animate = true) {
  clearFocusedCluster();
  if (state.clusterTree && state.clusterTree.r > 0 && state.clusterTree.children?.length) {
    fitCircleToScreen(state.clusterTree.cx, state.clusterTree.cy, state.clusterTree.r, 2.0, animate);
    return;
  }
  fitNodesToScreen(state.nodes, 2.0, animate);
}

export function centerOnNode(node, animate = true, tauMs = 92) {
  const rect = getCanvasRect();
  const bounds = getUnobstructedViewportBounds(rect);
  const k = state.camTarget.active ? state.camTarget.k : state.cam.k;
  const nx = node.targetX ?? node.x;
  const ny = node.targetY ?? node.y;
  const tx = bounds.centerX - nx * k;
  const ty = bounds.centerY - ny * k;
  setCameraTarget(tx, ty, k, animate, tauMs);
}

export function ensureNodeComfortableInView(node) {
  if (!node) return;
  const rect = getCanvasRect();
  const bounds = getUnobstructedViewportBounds(rect);
  const k = state.camTarget.active ? state.camTarget.k : state.cam.k;
  const baseX = state.camTarget.active ? state.camTarget.x : state.cam.x;
  const baseY = state.camTarget.active ? state.camTarget.y : state.cam.y;
  const nx = node.targetX ?? node.x;
  const ny = node.targetY ?? node.y;
  const sx = nx * k + baseX;
  const sy = ny * k + baseY;

  const marginX = Math.max(54, (bounds.right - bounds.left) * 0.18);
  const marginY = Math.max(48, (bounds.bottom - bounds.top) * 0.18);
  const safeLeft = bounds.left + marginX;
  const safeRight = bounds.right - marginX;
  const safeTop = bounds.top + marginY;
  const safeBottom = bounds.bottom - marginY;

  if (sx < safeLeft || sx > safeRight || sy < safeTop || sy > safeBottom) {
    centerOnNode(node, true, 105);
  }
}

function kickNodeSoASpring(n, vel, minOffset = 0) {
  if (!n || !state.soa || prefersReducedMotion()) return;
  const idx = n._idx;
  if (idx === undefined || idx < 0 || idx >= state.soa.count) return;
  state.soa.scaleVel[idx] = Math.max(state.soa.scaleVel[idx], vel);
  if (minOffset > 0) state.soa.scaleOffset[idx] = Math.max(state.soa.scaleOffset[idx], minOffset);
  state.glNodesVisVer++;
}

function resolveContainerByKeyOrPrefix(clusterKey) {
  const exact = state.clusterContainerByKey?.get(clusterKey) ?? state.clusterContainerByKey?.get(`file:${clusterKey}`);
  if (exact) return exact;
  if (!clusterKey || clusterKey === "(root)") return null;
  const prefix = `${clusterKey}/`;
  for (const c of state.clusterContainers ?? []) {
    if (c.key.startsWith(prefix)) return c;
  }
  return null;
}

export function focusClusterByKey(clusterKey) {
  if (!clusterKey) return;
  state.treemapFocusPath = clusterKey === "(root)" ? "" : clusterKey;
  if (state.activeTab === "treemap") syncTreemapFocus();

  const container = resolveContainerByKeyOrPrefix(clusterKey);
  if (container) {
    state.focusedClusterKey = container.key;
    renderCanvasBreadcrumbs();
    fitCircleToScreen(container.cx, container.cy, container.r, 2.4, true);
    for (let i = 0; i < container.members.length; i++) {
      kickNodeSoASpring(container.members[i], 1.45);
    }
    state.visualDirty = true;
    requestDraw();
    return;
  }

  const isRootKey = clusterKey === "(root)";
  const prefix = clusterKey.endsWith("/") ? clusterKey : `${clusterKey}/`;
  const clusterNodes = state.nodes.filter((n) =>
    isRootKey
      ? n.dirGroup === "(root)"
      : (n.fileGroup === clusterKey || n.dirGroup === clusterKey || (n.path && n.path.startsWith(prefix)))
  );
  if (clusterNodes.length > 0) {
    fitNodesToScreen(clusterNodes, 1.85, true);
    for (const n of clusterNodes) kickNodeSoASpring(n, 1.6);
    state.visualDirty = true;
    requestDraw();
  }
}

export function triggerSelectionAnimation(nodeId) {
  if (!nodeId) return;
  const now = performance.now();
  const targetNodes = [...resolveCanvasFocusIds(nodeId)].map((id) => state.nodeById.get(id)).filter(Boolean);
  const reduceMotion = prefersReducedMotion();
  let hasIncidentEdges = false;

  for (const cn of targetNodes) {
    kickNodeSoASpring(cn, 3.2, 0.08);
    if (!reduceMotion) {
      state.selectionRipples.push({
        node: cn,
        color: cn.color ?? "#5b73e8",
        startTime: now,
        duration: 720,
      });
    }
    const inNbs = state.adjIn.get(cn.id);
    const outNbs = state.adjOut.get(cn.id);
    if ((inNbs && inNbs.size > 0) || (outNbs && outNbs.size > 0)) hasIncidentEdges = true;
    for (const nbId of inNbs ?? []) {
      const nb = state.nodeById.get(nbId);
      if (nb && nb !== cn) kickNodeSoASpring(nb, 1.55);
    }
    for (const nbId of outNbs ?? []) {
      const nb = state.nodeById.get(nbId);
      if (nb && nb !== cn) kickNodeSoASpring(nb, 1.55);
    }
  }
  if (state.selectionRipples.length > 16) {
    state.selectionRipples.splice(0, state.selectionRipples.length - 16);
  }
  if (!reduceMotion && hasIncidentEdges) {
    state.flowUntil = now + FLOW_DURATION_MS;
    state.flowIntensity = 1;
  } else {
    state.flowUntil = 0;
    state.flowIntensity = 0;
  }
  state.visualDirty = true;
  requestDraw();
}

export function clearShortestPath() {
  state.pathTargetId = null;
  state.pathSteps = [];
  state.pathNodeIds.clear();
  state.pathEdgeKeys.clear();
  state.pathDirection = "";
  state.visualDirty = true;
  if (el.inspPathBox) {
    el.inspPathBox.classList.add("hidden");
    el.inspPathBox.innerHTML = "";
  }
}

function bfsPath(startId, endId, mode) {
  const queue = [startId];
  const prev = new Map([[startId, null]]);
  let head = 0;
  while (head < queue.length) {
    const curr = queue[head++];
    if (curr === endId) {
      const path = [];
      let step = endId;
      while (step !== null) {
        path.push(step);
        step = prev.get(step) ?? null;
      }
      return path.reverse();
    }
    const nextIds =
      mode === "out"
        ? state.adjOut.get(curr) ?? []
        : mode === "in"
          ? state.adjIn.get(curr) ?? []
          : [...(state.adjOut.get(curr) ?? []), ...(state.adjIn.get(curr) ?? [])];
    for (const nxt of nextIds) {
      if (!prev.has(nxt)) {
        prev.set(nxt, curr);
        queue.push(nxt);
      }
    }
  }
  return null;
}

export function traceShortestPathTo(targetId) {
  const rawStartId = state.selectedId;
  if (!rawStartId || !targetId || rawStartId === targetId) return;
  const startCandidates = state.nodeById.has(rawStartId)
    ? [rawStartId]
    : [...resolveCanvasFocusIds(rawStartId)];
  const targetCandidates = state.nodeById.has(targetId)
    ? [targetId]
    : [...resolveCanvasFocusIds(targetId)];
  if (!startCandidates.length || !targetCandidates.length) return;

  // Try best start/target pair (so file-level picks in Symbols view find real call paths)
  let steps = null;
  let direction = "downstream";
  let resolvedTargetId = targetCandidates[0];
  outer: for (const sId of startCandidates.slice(0, 12)) {
    for (const tId of targetCandidates.slice(0, 12)) {
      if (sId === tId) continue;
      const fwd = bfsPath(sId, tId, "out");
      if (fwd) { steps = fwd; direction = "downstream"; resolvedTargetId = tId; break outer; }
      const rev = bfsPath(tId, sId, "out");
      if (rev) { steps = rev; direction = "upstream"; resolvedTargetId = tId; break outer; }
    }
  }
  if (!steps) {
    const s0 = startCandidates[0], t0 = targetCandidates[0];
    if (s0 !== t0) {
      steps = bfsPath(s0, t0, "both");
      if (steps) { direction = "undirected"; resolvedTargetId = t0; }
    }
  }

  el.inspTracePicker?.classList.add("hidden");
  state.pathTargetId = resolvedTargetId;
  state.pathNodeIds.clear();
  state.pathEdgeKeys.clear();
  state.visualDirty = true;

  if (!steps || steps.length < 2) {
    state.pathSteps = [];
    state.pathDirection = "none";
    renderPathBox();
    requestDraw();
    return;
  }

  state.pathSteps = steps;
  state.pathDirection = direction;
  for (let i = 0; i < steps.length; i++) {
    state.pathNodeIds.add(steps[i]);
    if (i + 1 < steps.length) {
      const a = steps[i];
      const b = steps[i + 1];
      if (state.adjOut.get(a)?.has(b)) {
        state.pathEdgeKeys.add(`${a}→${b}`);
      } else if (state.adjOut.get(b)?.has(a)) {
        state.pathEdgeKeys.add(`${b}→${a}`);
      }
    }
  }

  if (!prefersReducedMotion()) {
    state.flowUntil = performance.now() + FLOW_DURATION_MS;
    state.flowIntensity = 1;
  }
  renderPathBox();
  const pathNodes = steps.map((id) => state.nodeById.get(id)).filter(Boolean);
  if (pathNodes.length > 1) {
    fitNodesToScreen(pathNodes, 1.85, true);
  }
  requestDraw();
}

export function renderTracePickerResults(query = "") {
  const container = el.inspTraceResults;
  if (!container) return;
  const q = String(query ?? "").trim().toLowerCase();
  const selId = state.selectedId;
  const hits = [];
  for (let i = 0; i < state.nodes.length; i++) {
    const n = state.nodes[i];
    if (n.id === selId) continue;
    const label = String(n.label ?? n.id);
    const path = String(n.path ?? "");
    if (!q || label.toLowerCase().includes(q) || path.toLowerCase().includes(q)) {
      hits.push(n);
    }
  }
  hits.sort((a, b) => (b.degree ?? 0) - (a.degree ?? 0) || String(a.label).localeCompare(String(b.label)));
  const slice = hits.slice(0, 12);
  if (slice.length === 0) {
    container.innerHTML = `<div class="insp-edge-loc" style="padding:4px 6px">No matching target nodes</div>`;
    return;
  }
  container.innerHTML = slice
    .map((n) => (
      `<button type="button" class="insp-trace-hit" role="option" data-trace-target="${escapeHtml(n.id)}">` +
        `<span>${escapeHtml(n.label ?? n.id)}</span>` +
        `<span class="quick-filter-hit-path">${escapeHtml(n.path || "")}</span>` +
      `</button>`
    ))
    .join("");
}

function renderPathBox() {
  if (!el.inspPathBox) return;
  if (!state.pathTargetId) {
    el.inspPathBox.classList.add("hidden");
    el.inspPathBox.innerHTML = "";
    return;
  }
  el.inspPathBox.classList.remove("hidden");
  if (!state.pathSteps.length) {
    const tgtLabel = state.nodeById.get(state.pathTargetId)?.label ?? state.pathTargetId;
    el.inspPathBox.innerHTML =
      `<div class="insp-path-header">` +
        `<span>No path to ${escapeHtml(tgtLabel)}</span>` +
        `<button type="button" class="btn-xs" data-clear-path="1">Clear</button>` +
      `</div>`;
    return;
  }
  const hops = state.pathSteps.length - 1;
  const rows = state.pathSteps
    .map((id, idx) => {
      const n = state.nodeById.get(id);
      const label = n?.label ?? id;
      const roleTag = idx === 0 ? "Start" : idx === state.pathSteps.length - 1 ? "End" : `hop ${idx}`;
      return (
        `<div class="insp-path-step" role="button" tabindex="0" data-jump-id="${escapeHtml(id)}">` +
          `<span class="insp-edge-name">${escapeHtml(label)}</span>` +
          `<span class="insp-edge-rel">${escapeHtml(roleTag)}</span>` +
        `</div>`
      );
    })
    .join("");
  el.inspPathBox.innerHTML =
    `<div class="insp-path-header">` +
      `<span>Path (${hops} hop${hops === 1 ? "" : "s"} · ${escapeHtml(state.pathDirection)})</span>` +
      `<button type="button" class="btn-xs" data-clear-path="1">Clear</button>` +
    `</div>` +
    `<div class="insp-path-steps">${rows}</div>`;
}

function renderEvidenceSection(evidence) {
  if (!evidence?.length) return "";
  const blocks = evidence
    .map((ev) => {
      const linesHtml = (ev.lines ?? [])
        .map((l) => {
          const cls = l.sign === "+" ? " add" : l.sign === "-" ? " del" : "";
          return (
            `<div class="insp-code-line${cls}">` +
              `<span class="insp-line-num">${escapeHtml(l.n ?? "")}</span>` +
              `<span class="insp-line-sign">${escapeHtml(l.sign ?? " ")}</span>` +
              `<span>${highlightCodeLine(l.text ?? "")}</span>` +
            `</div>`
          );
        })
        .join("");
      const moreHtml = ev.more ? `<div class="insp-evidence-more">… +${escapeHtml(ev.more)} more line(s)</div>` : "";
      return (
        `<div class="insp-evidence-block">` +
          `<div class="insp-evidence-header">` +
            `<span class="insp-evidence-label">${escapeHtml(ev.label ?? "")}</span>` +
            (ev.note ? `<span class="insp-evidence-note">${escapeHtml(ev.note)}</span>` : "") +
          `</div>` +
          `<pre class="insp-evidence-code">${linesHtml}</pre>` +
          moreHtml +
        `</div>`
      );
    })
    .join("");
  return `<div><div class="insp-section-title">Code evidence (${evidence.length})</div><div class="insp-edge-list">${blocks}</div></div>`;
}

function renderOwnersSection(owners) {
  if (!owners?.length) return "";
  const rows = owners
    .map((o) => {
      const handle = o.handle ? ` (@${o.handle})` : "";
      const meta = [o.commits ? `${o.commits} commit${o.commits === 1 ? "" : "s"}` : "", o.last ?? ""].filter(Boolean).join(" · ");
      return (
        `<div class="insp-owner-row">` +
          `<span class="insp-owner-name">${escapeHtml(o.name ?? "Owner")}${escapeHtml(handle)}</span>` +
          `<span class="insp-owner-meta">${escapeHtml(meta)}</span>` +
        `</div>`
      );
    })
    .join("");
  return `<div><div class="insp-section-title">Suggested reviewers (${owners.length})</div><div class="insp-edge-list">${rows}</div></div>`;
}

function renderSourceStatus(nodeId, message, showRetry = false) {
  if (!el.inspSourceBox) return;
  el.inspSourceBox.classList.remove("hidden");
  el.inspSourceBox.innerHTML =
    `<div class="insp-source-status">` +
      `<span>${escapeHtml(message)}</span>` +
      (showRetry ? `<button type="button" class="btn-xs" data-source-retry="${escapeHtml(nodeId)}">Retry</button>` : "") +
    `</div>`;
}

function renderSourceBox(nodeId, srcData) {
  if (!el.inspSourceBox || state.selectedId !== nodeId) return;
  if (!srcData) {
    el.inspSourceBox.classList.add("hidden");
    el.inspSourceBox.innerHTML = "";
    return;
  }
  if (!srcData.lines?.length) {
    renderSourceStatus(nodeId, "Empty file (0 lines)", false);
    return;
  }
  el.inspSourceBox.classList.remove("hidden");
  const focusIss = state.focusedIssue && state.focusedIssue.path === srcData.path ? state.focusedIssue : null;
  const focusRange = focusIss ? parseSpanRange(focusIss.span) : null;
  const isExpanded = state.sourceExpanded.has(nodeId) || Boolean(focusRange);
  const allLines = srcData.lines;
  const shownLines = isExpanded ? allLines : allLines.slice(0, PREVIEW_COLLAPSED_LINES);
  const startNum = Number(srcData.startLine ?? 1);
  const endNum = Number(srcData.spanEndLine ?? srcData.endLine ?? startNum);
  const totalLinesNum = Number(srcData.totalLines ?? shownLines.length);
  const hiddenCount = Math.max(0, endNum - startNum + 1 - shownLines.length);

  const severeCls = focusIss && classifyIssueUrgency(focusIss) === "severe" ? " is-severe" : "";
  const codeHtml = shownLines
    .map((l) => {
      const inIssue = focusRange && l.n >= focusRange.start && l.n <= focusRange.end;
      const lineCls = inIssue ? `insp-code-line is-highlighted${severeCls}` : "insp-code-line";
      const row =
        `<div class="${lineCls}" data-line-num="${escapeHtml(l.n)}">` +
          `<span class="insp-line-num">${escapeHtml(l.n)}</span>` +
          `<span>${highlightCodeLine(l.text)}</span>` +
        `</div>`;
      if (inIssue && l.n === focusRange.start) {
        return (
          row +
          `<div class="insp-issue-callout${severeCls}">` +
            `<strong>[${escapeHtml(focusIss.tier || "T2")} · ${escapeHtml(focusIss.detector || "issue")}]</strong> ` +
            `${escapeHtml(focusIss.summary || "")}` +
          `</div>`
        );
      }
      return row;
    })
    .join("");

  const toggleCollapseTxt = state.sourceCollapsed ? "Show" : "Hide";
  const bodyHidden = state.sourceCollapsed ? " hidden" : "";
  const canExpand = allLines.length > PREVIEW_COLLAPSED_LINES || srcData.truncated || isExpanded;
  const footerHtml = canExpand
    ? `<div class="insp-source-footer${bodyHidden}">` +
        `<span>${shownLines.length} of ${Math.max(shownLines.length, endNum - startNum + 1)} lines (${totalLinesNum} in file)</span>` +
        `<button type="button" class="btn-xs" data-source-expand="${escapeHtml(nodeId)}">` +
          (isExpanded ? "Show fewer lines" : `Expand (+${hiddenCount} lines)`) +
        `</button>` +
      `</div>`
    : "";

  el.inspSourceBox.innerHTML =
    `<div class="insp-source-header">` +
      `<span class="insp-source-title">Source · L${startNum}–${startNum + shownLines.length - 1}</span>` +
      `<div class="insp-source-actions">` +
        `<button type="button" class="btn-xs" data-source-copy="${escapeHtml(nodeId)}">Copy code</button>` +
        `<button type="button" class="btn-xs" data-source-collapse="1">${toggleCollapseTxt}</button>` +
      `</div>` +
    `</div>` +
    `<pre class="insp-source-code${bodyHidden}">${codeHtml}</pre>` +
    footerHtml;

  if (focusRange) {
    const firstHighlighted = el.inspSourceBox.querySelector(".insp-code-line.is-highlighted");
    firstHighlighted?.scrollIntoView({ block: "center", behavior: "smooth" });
  }
}

export async function fetchAndRenderSource(wNode, overrideSpan = null, bypassCache = false) {
  if (!el.inspSourceBox) return;
  if (!wNode?.path) {
    el.inspSourceBox.classList.add("hidden");
    el.inspSourceBox.innerHTML = "";
    return;
  }
  const nodeId = wNode.id;
  if (window.__PLEXER_DATA__) {
    renderSourceStatus(nodeId, "Source preview is available in live plexer viz mode.", false);
    return;
  }
  const spanQuery = overrideSpan ?? wNode.span ?? "";
  const wantFull = state.sourceExpanded.has(nodeId);
  const cacheKey = `${wNode.path}:${spanQuery}:${wantFull ? "full" : "default"}`;
  const reqId = ++state.sourceReqSeq;
  if (!bypassCache) {
    const cachedSource = getLruMap(state.sourceCache, cacheKey);
    if (cachedSource !== undefined) {
      renderSourceBox(nodeId, cachedSource);
      return;
    }
  }

  try {
    const url = `/api/source?path=${encodeURIComponent(wNode.path)}&span=${encodeURIComponent(spanQuery)}${wantFull ? "&full=1" : ""}`;
    const res = await apiFetch(url);
    if (!res?.ok) {
      if (reqId === state.sourceReqSeq && state.selectedId === nodeId) {
        let detail = `HTTP ${res?.status ?? "?"}`;
        try {
          const j = await res.json();
          if (j?.error) detail = j.error;
        } catch { /* ignore */ }
        renderSourceStatus(nodeId, `Source unavailable: ${detail}`, true);
      }
      return;
    }
    const data = await res.json();
    setLruMap(state.sourceCache, cacheKey, data, MAX_SOURCE_CACHE);
    if (reqId === state.sourceReqSeq && state.selectedId === nodeId) {
      renderSourceBox(nodeId, data);
    }
  } catch {
    if (reqId === state.sourceReqSeq && state.selectedId === nodeId) {
      renderSourceStatus(nodeId, "Unable to load source excerpt.", true);
    }
  }
}

function setInspectorOpenState(isOpen) {
  if (isOpen && typeof window !== "undefined" && window.innerWidth <= 780 && state.outlineOpen) {
    toggleOutlineSidebar(false);
  }
  el.inspector.classList.toggle("hidden", !isOpen);
  document.body.classList.toggle("inspector-open", isOpen);
}

export function closeInspector(syncHash = false) {
  state.selectedId = null;
  expandedEdgeSections.clear();
  el.inspTracePicker?.classList.add("hidden");
  setInspectorOpenState(false);
  syncOutlineSelection(null, false);
  if (syncHash) syncUrlHash(false);
  requestDraw();
}

function renderContextEdgeSection(title, edges, endpointKey) {
  if (!edges.length) return "";
  const items = edges
    .map((e) => {
      const otherId = e[endpointKey];
      const other = state.nodeById.get(otherId)?.label ?? otherId;
      const desc = e.description ? `<div class="insp-edge-desc">${escapeHtml(e.description)}</div>` : "";
      return `<div class="insp-edge-item" role="button" tabindex="0" data-jump-id="${escapeHtml(otherId)}"><div class="insp-edge-top"><span class="insp-edge-name">${escapeHtml(other)}</span><span class="insp-edge-rel">${escapeHtml(e.relation)}</span></div>${desc}</div>`;
    })
    .join("");
  return `<div><div class="insp-section-title">${escapeHtml(title)} (${edges.length})</div><div class="insp-edge-list">${items}</div></div>`;
}

function renderEdgeSection(sectionKey, title, edges, endpointKey) {
  if (edges.length === 0) {
    return `<div><div class="insp-section-title">${escapeHtml(title)} (0)</div><div class="insp-edge-loc">None</div></div>`;
  }
  const seen = new Set();
  const dedup = [];
  for (const e of edges) {
    const otherId = e[endpointKey];
    const key = `${otherId}:${e.relation}`;
    if (seen.has(key)) continue;
    seen.add(key);
    dedup.push({ otherId, relation: e.relation });
  }
  const isExpanded = expandedEdgeSections.has(sectionKey);
  const limit = isExpanded ? dedup.length : Math.min(dedup.length, EDGE_SECTION_PAGE_CAP);
  const items = dedup
    .slice(0, limit)
    .map(({ otherId, relation }) => {
      const n = state.wiringById.get(otherId);
      const canJump = Boolean(n || state.nodeById.has(otherId));
      const name = n ? n.name : otherId;
      const loc = n ? `${n.path}:${n.span}` : "unresolved";
      const attrs = canJump
        ? `class="insp-edge-item" role="button" tabindex="0" data-jump-id="${escapeHtml(otherId)}"`
        : `class="insp-edge-item is-unresolved"`;
      return (
        `<div ${attrs}>` +
          `<div class="insp-edge-top"><span class="insp-edge-name">${escapeHtml(name)}</span><span class="insp-edge-rel">${escapeHtml(relation)}</span></div>` +
          `<div class="insp-edge-loc">${escapeHtml(loc)}</div>` +
        `</div>`
      );
    })
    .join("");
  const moreBtn = dedup.length > limit
    ? `<button type="button" class="outline-show-more" data-expand-edges="${escapeHtml(sectionKey)}">Show all ${dedup.length} items (${dedup.length - limit} more)…</button>`
    : "";
  return `<div><div class="insp-section-title"><span>${escapeHtml(title)} (${dedup.length})</span></div><div class="insp-edge-list">${items}${moreBtn}</div></div>`;
}

function renderWiringFileHealthSection(wNode) {
  const byFile = state.health?.by_file;
  const fileHealth = wNode.path && byFile && Object.hasOwn(byFile, wNode.path) ? byFile[wNode.path] : null;
  if (!fileHealth || fileHealth.count <= 0) return null;
  const range = wNode.kind !== "file" ? parseSpanRange(wNode.span) : null;
  const scoped = range
    ? getIssuesForNode({ path: wNode.path, startLine: range.start, endLine: range.end })
    : (fileHealth.issues ?? []);
  const issues = scoped.length > 0 ? scoped : (fileHealth.issues ?? []);
  const scopeNote = range && scoped.length > 0 && scoped.length < fileHealth.count
    ? ` (${scoped.length} on symbol · ${fileHealth.count} in file)`
    : (fileHealth.count > issues.length ? ` (showing ${issues.length} of ${fileHealth.count})` : ` (${fileHealth.count})`);
  const canOpen = canOpenSidecarFile(wNode.path);
  const hItems = issues.map((iss) =>
    `<div class="insp-edge-item insp-health-item" role="button" tabindex="0" data-issue-path="${escapeHtml(wNode.path)}" data-issue-span="${escapeHtml(iss.span ?? "L1")}" data-issue-det="${escapeHtml(iss.detector)}" data-issue-tier="${escapeHtml(iss.tier)}" data-issue-sev="${escapeHtml(iss.severity)}" data-issue-summary="${escapeHtml(iss.summary)}">` +
      `<div class="insp-edge-top"><span class="insp-edge-name">${escapeHtml(iss.detector)}</span><div class="insp-health-actions"><span class="insp-edge-rel">${escapeHtml(iss.tier)} · ${escapeHtml(iss.severity)}</span>` +
      (canOpen ? `<button type="button" class="btn-xs" data-open-issue-line="1" title="Open at ${escapeHtml(iss.span ?? "L1")}">Open</button>` : "") +
      `</div></div><div class="insp-edge-loc">${escapeHtml(iss.span ?? "L1")} · ${escapeHtml(iss.summary)}</div></div>`
  ).join("");
  return `<div><div class="insp-section-title">Health findings${escapeHtml(scopeNote)}</div><div class="insp-edge-list">${hItems}</div></div>`;
}

function buildWiringInspectorSections(wNode) {
  const sections = [];
  const healthSec = renderWiringFileHealthSection(wNode);
  if (healthSec) sections.push(healthSec);
  const targetIds = new Set([wNode.id]);
  if (wNode.kind === "file") for (const s of state.fileSymbols.get(wNode.path) ?? []) targetIds.add(s.id);
  const inEdges = [], outEdges = [];
  for (const tid of targetIds) {
    for (const e of state.wiringIn.get(tid) ?? []) if (!targetIds.has(e.source)) inEdges.push(e);
    for (const e of state.wiringOut.get(tid) ?? []) if (!targetIds.has(e.target)) outEdges.push(e);
  }
  sections.push(renderEdgeSection("in", "Incoming (callers)", inEdges, "source"));
  sections.push(renderEdgeSection("out", "Outgoing (callees)", outEdges, "target"));
  if (wNode.kind === "file") {
    const syms = state.fileSymbols.get(wNode.path) ?? [];
    if (syms.length > 0) {
      const items = syms.map((s) =>
        `<div class="insp-edge-item" role="button" tabindex="0" data-jump-id="${escapeHtml(s.id)}"><div class="insp-edge-top"><span class="insp-edge-name">${escapeHtml(s.name)}</span><span class="insp-edge-rel">${escapeHtml(s.kind)}</span></div>` +
        `<div class="insp-edge-loc">${escapeHtml(s.span)}${s.signature ? " · " + escapeHtml(s.signature.slice(0, 60)) : ""}</div></div>`
      ).join("");
      sections.push(`<div><div class="insp-section-title">Symbols in file (${syms.length})</div><div class="insp-edge-list">${items}</div></div>`);
    }
  }
  return sections;
}

function buildContextInspectorSections(cNode, id) {
  const sections = [];
  if (Array.isArray(cNode.workers) && cNode.workers.length > 0) {
    const chips = cNode.workers
      .map((w) => {
        const prefix = w.isSwarmWorker === false ? "" : "@";
        const meta = w.action || w.state || "active";
        return `<button type="button" class="worker-chip" data-worker-conv="${escapeHtml(w.conversationId || "")}" title="Open ${escapeHtml(prefix + w.name)} chat">${escapeHtml(prefix + w.name)} · ${escapeHtml(meta)}</button>`;
      })
      .join("");
    sections.push(`<div><div class="insp-section-title">Session / swarm actors (${cNode.workers.length})</div><div class="worker-chips">${chips}</div></div>`);
  }
  if (cNode.evidence?.length) sections.push(renderEvidenceSection(cNode.evidence));
  if (cNode.owners?.length) sections.push(renderOwnersSection(cNode.owners));
  const inEdges = (state.contextGraph?.edges ?? []).filter((e) => e.target === id);
  const outEdges = (state.contextGraph?.edges ?? []).filter((e) => e.source === id);
  if (cNode.sources?.length) {
    const srcItems = cNode.sources
      .map((s) => {
        const text = typeof s === "string" ? s : s.path;
        const filePart = String(text ?? "").split(" · ")[0].split(":")[0];
        const canJump = state.wiringById.has(filePart);
        const attrs = canJump
          ? `class="insp-edge-item" role="button" tabindex="0" data-jump-id="${escapeHtml(filePart)}"`
          : `class="insp-edge-item is-unresolved"`;
        return `<div ${attrs}><div class="insp-edge-loc">${escapeHtml(text)}</div></div>`;
      })
      .join("");
    sections.push(`<div><div class="insp-section-title">Sources (${cNode.sources.length})</div><div class="insp-edge-list">${srcItems}</div></div>`);
  }
  if (inEdges.length) sections.push(renderContextEdgeSection("Incoming", inEdges, "source"));
  if (outEdges.length) sections.push(renderContextEdgeSection("Outgoing", outEdges, "target"));
  return sections;
}

function updateInspectorLocationAndActions(id, node, wNode, cNode) {
  const relFile = wNode?.path || cNode?.relFile || cNode?.file || "";
  if (relFile) {
    state.treemapFocusPath = relFile;
    if (state.activeTab === "treemap") syncTreemapFocus();
  }
  const repoUri = state.contextGraph?.meta?.repoUri || "";
  state.selectedRelFile = relFile;
  state.selectedSpan = node.span || "";
  state.selectedFileUri = (relFile && repoUri)
    ? `${repoUri.replace(/\/$/, "")}/${relFile.replace(/^\//, "").split("/").map(encodeURIComponent).join("/")}`
    : "";
  el.inspLoc.textContent = node.path ? (node.span ? `${node.path}:${node.span}` : node.path) : (relFile || id);

  const canSidecarOpen = canOpenSidecarFile(relFile);
  const canSidecarComment = sidecarState.active && Boolean(window.sidecar?.ui?.addArtifactComment) && Boolean(state.selectedFileUri);
  el.inspOpenFile?.classList.toggle("hidden", !canSidecarOpen);
  el.inspPinPrompt?.classList.toggle("hidden", !canSidecarComment);
  if (el.inspPinBundle) {
    el.inspPinBundle.textContent = canSidecarComment ? "Pin context" : "Copy context";
    el.inspPinBundle.classList.toggle("hidden", !canSidecarComment && !wNode && !cNode);
  }
  return relFile;
}

function populateInspectorHeaderAndBody(id, node, wNode, cNode) {
  const kind = node.kind ?? node.type ?? "node";
  el.inspKind.textContent = kind;
  el.inspKind.style.color = KIND_COLORS[kind] ?? "#93a8ff";

  const dir = node.path ? dirGroupOf(node.path) : "";
  el.inspScope.textContent = dir || "";
  el.inspScope.classList.toggle("hidden", !dir);
  el.inspTitle.textContent = node.name ?? id;

  const relFile = updateInspectorLocationAndActions(id, node, wNode, cNode);
  const previewNode = wNode ?? (relFile ? state.wiringById.get(relFile) : null);
  el.inspFocusSymbols.classList.toggle("hidden", !previewNode);
  el.inspControlsRow?.classList.toggle("hidden", state.activeTab === "treemap");
  renderPathBox();

  el.inspSig.textContent = node.signature || "";
  el.inspSig.classList.toggle("hidden", !node.signature);
  el.inspSummary.textContent = node.summary || "";
  el.inspSummary.classList.toggle("hidden", !node.summary);

  if (previewNode) fetchAndRenderSource(previewNode);
  else el.inspSourceBox?.classList.add("hidden");

  const sections = wNode ? buildWiringInspectorSections(wNode) : cNode ? buildContextInspectorSections(cNode, id) : [];
  el.inspSections.innerHTML = sections.join("");
}

export function expandInspectorEdgeSection(sectionKey) {
  expandedEdgeSections.add(sectionKey);
  if (!state.selectedId) return;
  const wNode = state.wiringById.get(state.selectedId);
  if (wNode) {
    el.inspSections.innerHTML = buildWiringInspectorSections(wNode).join("");
  }
}

export function openInspector(id, pushHistory = true, scrollOutline = true) {
  const selectionChanged = state.selectedId !== id;
  if (selectionChanged) {
    clearShortestPath();
    expandedEdgeSections.clear();
    el.inspTracePicker?.classList.add("hidden");
    state.focusedIssue = null;
  }
  state.selectedId = id;
  const wNode = state.wiringById.get(id);
  const cNode = state.nodeById.get(id)?.raw;
  const node = wNode ?? cNode;
  if (!node) {
    setInspectorOpenState(false);
    syncOutlineSelection(null, false);
    requestDraw();
    return;
  }

  setInspectorOpenState(true);
  if (selectionChanged) {
    if (el.inspector) el.inspector.scrollTop = 0;
    triggerSelectionAnimation(id);
  }
  syncOutlineSelection(id, scrollOutline);
  populateInspectorHeaderAndBody(id, node, wNode, cNode);
  syncUrlHash(pushHistory);
  requestDraw();
}

function collectSymbolClusterNeighbors(targetId) {
  const clusterNodes = [];
  const pushId = (id) => { const nb = state.nodeById.get(id); if (nb) clusterNodes.push(nb); };
  pushId(targetId);
  for (const nId of state.adjIn.get(targetId) ?? []) pushId(nId);
  for (const nId of state.adjOut.get(targetId) ?? []) pushId(nId);
  return clusterNodes;
}

export function focusInSymbolsView(targetId) {
  if (!targetId) return;
  const wNode = state.wiringById.get(targetId);
  if (wNode && !matchesScope(wNode.path)) {
    state.scopeFilter = "";
    if (el.scopeSelect) el.scopeSelect.value = "";
  }
  if (state.legendFilter) state.legendFilter = null;
  if (state.activeTab !== "symbols") {
    viewActions.setActiveTab("symbols", false);
  }
  let clusterNodes;
  if (wNode?.kind === "file") {
    clusterNodes = (state.fileSymbols.get(wNode.path) ?? []).map((s) => state.nodeById.get(s.id)).filter(Boolean);
  } else {
    clusterNodes = collectSymbolClusterNeighbors(targetId);
  }
  openInspector(targetId, true);
  if (clusterNodes.length === 1) centerOnNode(clusterNodes[0]);
  else if (clusterNodes.length > 1) fitNodesToScreen(clusterNodes, 1.55);
}

export function renderLegend() {
  const hasCycles = state.cycleEdgeKeys.size > 0;
  const hasKinds = state.legend.length > 0;

  if (el.hudCyclesSlot) {
    if (hasCycles) {
      const activeCls = state.highlightCycles ? " active" : "";
      const count = state.cycleEdgeKeys.size;
      el.hudCyclesSlot.innerHTML =
        `<button type="button" class="legend-item cycle-chip${activeCls}" data-cycle-toggle="1" title="Highlight circular dependencies (${count} cyclic edge${count === 1 ? "" : "s"})">` +
          `⟳ ${count} cycle${count === 1 ? "" : "s"}` +
        `</button>`;
    } else {
      el.hudCyclesSlot.innerHTML = "";
    }
  }

  if (el.hudActiveFilter) {
    const activeItem = state.legendFilter ? state.legend.find((it) => it.key === state.legendFilter) : null;
    if (activeItem) {
      el.hudActiveFilter.innerHTML = `<span class="legend-dot" style="background:${escapeHtml(activeItem.color)}"></span>${escapeHtml(activeItem.label)} ×`;
      el.hudActiveFilter.title = "Click to clear kind filter";
      el.hudActiveFilter.classList.remove("hidden");
    } else {
      el.hudActiveFilter.classList.add("hidden");
      el.hudActiveFilter.innerHTML = "";
    }
  }

  if (el.hudLegendToggle) {
    el.hudLegendToggle.closest(".hud-legend-wrap")?.classList.toggle("hidden", !hasKinds);
  }

  if (!el.hudLegend) return;
  if (!hasKinds) {
    el.hudLegend.innerHTML = "";
    return;
  }
  const chips = state.legend.map((item) => {
    const isActive = state.legendFilter === item.key;
    const isDimmed = state.legendFilter && !isActive;
    const cls = isActive ? " active" : isDimmed ? " dimmed" : "";
    return (
      `<button type="button" class="legend-item${cls}" data-legend-key="${escapeHtml(item.key)}" title="Click to filter by ${escapeHtml(item.label)}">` +
        `<span class="legend-dot" style="background:${escapeHtml(item.color)}"></span>${escapeHtml(item.label)}` +
      `</button>`
    );
  });
  el.hudLegend.innerHTML = chips.join("");
}

export function syncUrlHash(push = false) {
  if (state.suppressHistory || typeof history === "undefined") return;
  const params = new URLSearchParams();
  if (state.activeTab) params.set("tab", state.activeTab);
  if (state.selectedId) params.set("node", state.selectedId);
  if (state.scopeFilter) params.set("scope", state.scopeFilter);
  if (state.search) params.set("q", state.search);
  const nextHash = `#${params.toString()}`;
  if (location.hash === nextHash) return;
  try {
    if (push) history.pushState(null, "", nextHash);
    else history.replaceState(null, "", nextHash);
  } catch {
    // Ignore history security errors on restricted file:// origins
  }
}

export function applyUrlHash(fromPopstate = false) {
  const rawSearch = location.search.startsWith("?") ? location.search.slice(1) : "";
  const rawHash = location.hash.startsWith("#") ? location.hash.slice(1) : "";
  if (!rawSearch && !rawHash) {
    if (!fromPopstate) return false;
    state.suppressHistory = true;
    try {
      const hadFilters = Boolean(state.scopeFilter || state.search);
      state.scopeFilter = "";
      if (el.scopeSelect) el.scopeSelect.value = "";
      state.search = "";
      if (el.searchInput) el.searchInput.value = "";
      closeInspector(false);
      if (hadFilters) viewActions.rebuildActiveView(true);
      else updateSearchMatches();
    } finally {
      state.suppressHistory = false;
    }
    return true;
  }
  const params = new URLSearchParams(rawSearch);
  if (rawHash) {
    for (const [k, v] of new URLSearchParams(rawHash)) {
      params.set(k, v);
    }
  }
  const tab = params.get("tab");
  const node = params.get("node");
  const scope = params.get("scope") ?? "";
  const q = params.get("q") ?? "";

  const prevTab = state.activeTab;
  const prevScope = state.scopeFilter;
  const prevSearch = state.search;

  state.suppressHistory = true;
  try {
    state.scopeFilter = scope;
    if (el.scopeSelect) el.scopeSelect.value = scope;
    state.search = q;
    if (el.searchInput) el.searchInput.value = q;

    const targetTab = tab && ["modules", "symbols", "context", "treemap"].includes(tab) ? tab : null;
    const tabBtn = targetTab ? el.tabs.querySelector(`[data-tab="${targetTab}"]`) : null;
    const validTargetTab = tabBtn && !tabBtn.classList.contains("hidden") ? targetTab : null;

    if (tab === "outline") {
      toggleOutlineSidebar(true);
      if (!state.hasInitialLoad || prevScope !== scope) viewActions.rebuildActiveView(true);
    } else if (validTargetTab && (!state.hasInitialLoad || validTargetTab !== prevTab)) {
      viewActions.setActiveTab(validTargetTab, false);
    } else if (!state.hasInitialLoad || prevScope !== scope) {
      viewActions.rebuildActiveView(true);
    }

    if (state.activeTab === "treemap") {
      setTreemapSearchQuery(q);
    } else if (q !== prevSearch) {
      updateSearchMatches();
    }

    if (node && (state.wiringById.has(node) || state.nodeById.has(node))) {
      openInspector(node, false);
      if (state.activeTab !== "treemap") {
        const cn = state.nodeById.get(node);
        if (cn) centerOnNode(cn, true);
      }
    } else {
      closeInspector(false);
    }
  } finally {
    state.suppressHistory = false;
  }
  return true;
}

function resetJumpTargetFilters(targetNode) {
  let filterReset = false;
  if (targetNode && !matchesScope(targetNode.path)) {
    state.scopeFilter = "";
    if (el.scopeSelect) el.scopeSelect.value = "";
    filterReset = true;
  }
  if (state.legendFilter) {
    state.legendFilter = null;
    filterReset = true;
  }
  return filterReset;
}

function switchTabOrZoomFileSymbols(id, targetNode, filterReset, scrollOutline) {
  const canModules = !el.tabModules || !el.tabModules.classList.contains("hidden");
  const canSymbols = !el.tabSymbols || !el.tabSymbols.classList.contains("hidden");
  if (state.activeTab === "context" && !state.nodeById.has(id) && targetNode) {
    const wantTab = targetNode.kind === "file"
      ? (canModules ? "modules" : canSymbols ? "symbols" : null)
      : (canSymbols ? "symbols" : canModules ? "modules" : null);
    if (wantTab) {
      viewActions.setActiveTab(wantTab, false);
      return { switchedTab: true, handled: false };
    }
  } else if (state.activeTab === "modules" && targetNode && targetNode.kind !== "file" && canSymbols) {
    viewActions.setActiveTab("symbols", false);
    return { switchedTab: true, handled: false };
  } else if (state.activeTab === "symbols" && targetNode?.kind === "file" && !state.nodeById.has(id)) {
    if (filterReset) viewActions.rebuildActiveView(false);
    openInspector(id, true, scrollOutline);
    const syms = (state.fileSymbols.get(targetNode.path) ?? []).map((s) => state.nodeById.get(s.id)).filter(Boolean);
    if (syms.length > 0) fitNodesToScreen(syms, 1.65, true);
    return { switchedTab: false, handled: true };
  }
  return { switchedTab: false, handled: false };
}

export function jumpToNodeId(id, scrollOutline = true) {
  if (!id || (!state.wiringById.has(id) && !state.nodeById.has(id))) return;
  const targetNode = state.wiringById.get(id);
  const filterReset = resetJumpTargetFilters(targetNode);
  const { switchedTab, handled } = switchTabOrZoomFileSymbols(id, targetNode, filterReset, scrollOutline);
  if (handled) return;
  if (filterReset && !switchedTab) viewActions.rebuildActiveView(false);
  openInspector(id, true, scrollOutline);
  if (state.activeTab !== "treemap") {
    const canvasNode = state.nodeById.get(id);
    if (canvasNode) centerOnNode(canvasNode, true);
  }
}
