/**
 * Right Inspector panel, syntax-highlighted `/api/source` excerpt preview,
 * reachability & shortest-path trace, camera fitting/centering, contextual
 * folder breadcrumbs, URL hash state, and Legend popover controls.
 */
import {
  el,
  state,
  sidecarState,
  VIEWER_TABS,
  KIND_COLORS,
  EDGE_CATEGORIES,
  isFileNodeKind,
  classifyEdgeCategory,
  getEdgeCategoryColor,
  normalizeTabName,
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
  if (!key || state.activeTab === VIEWER_TABS.TREEMAP) {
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
  if (state.activeTab === VIEWER_TABS.TREEMAP) syncTreemapFocus();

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

function kickIncidentNeighborSprings(cn) {
  const inNbs = state.adjIn.get(cn.id);
  const outNbs = state.adjOut.get(cn.id);
  for (const nbId of inNbs ?? []) {
    const nb = state.nodeById.get(nbId);
    if (nb && nb !== cn) kickNodeSoASpring(nb, 1.55);
  }
  for (const nbId of outNbs ?? []) {
    const nb = state.nodeById.get(nbId);
    if (nb && nb !== cn) kickNodeSoASpring(nb, 1.55);
  }
  return Boolean((inNbs && inNbs.size > 0) || (outNbs && outNbs.size > 0));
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
      state.selectionRipples.push({ node: cn, color: cn.color ?? "#5b73e8", startTime: now, duration: 720 });
    }
    if (kickIncidentNeighborSprings(cn)) hasIncidentEdges = true;
  }
  if (state.selectionRipples.length > 16) {
    state.selectionRipples.splice(0, state.selectionRipples.length - 16);
  }
  state.flowUntil = !reduceMotion && hasIncidentEdges ? now + FLOW_DURATION_MS : 0;
  state.flowIntensity = !reduceMotion && hasIncidentEdges ? 1 : 0;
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

function findBestCandidatePath(startCandidates, targetCandidates) {
  const sLimit = Math.min(startCandidates.length, 12);
  const tLimit = Math.min(targetCandidates.length, 12);
  for (let i = 0; i < sLimit; i++) {
    const sId = startCandidates[i];
    for (let j = 0; j < tLimit; j++) {
      const tId = targetCandidates[j];
      if (sId === tId) continue;
      const fwd = bfsPath(sId, tId, "out");
      if (fwd) return { steps: fwd, direction: "downstream", resolvedTargetId: tId };
      const rev = bfsPath(tId, sId, "out");
      if (rev) return { steps: rev, direction: "upstream", resolvedTargetId: tId };
    }
  }
  const s0 = startCandidates[0], t0 = targetCandidates[0];
  if (s0 !== t0) {
    const undir = bfsPath(s0, t0, "both");
    if (undir) return { steps: undir, direction: "undirected", resolvedTargetId: t0 };
  }
  return { steps: null, direction: "none", resolvedTargetId: t0 };
}

function recordPathStepsAndEdges(steps) {
  for (let i = 0; i < steps.length; i++) {
    state.pathNodeIds.add(steps[i]);
    if (i + 1 >= steps.length) continue;
    const a = steps[i], b = steps[i + 1];
    if (state.adjOut.get(a)?.has(b)) state.pathEdgeKeys.add(`${a}→${b}`);
    else if (state.adjOut.get(b)?.has(a)) state.pathEdgeKeys.add(`${b}→${a}`);
  }
}

export function traceShortestPathTo(targetId) {
  const rawStartId = state.selectedId;
  if (!rawStartId || !targetId || rawStartId === targetId) return;
  const startCandidates = state.nodeById.has(rawStartId) ? [rawStartId] : [...resolveCanvasFocusIds(rawStartId)];
  const targetCandidates = state.nodeById.has(targetId) ? [targetId] : [...resolveCanvasFocusIds(targetId)];
  if (!startCandidates.length || !targetCandidates.length) return;

  const { steps, direction, resolvedTargetId } = findBestCandidatePath(startCandidates, targetCandidates);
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
  recordPathStepsAndEdges(steps);
  if (!prefersReducedMotion()) {
    state.flowUntil = performance.now() + FLOW_DURATION_MS;
    state.flowIntensity = 1;
  }
  renderPathBox();
  const pathNodes = steps.map((id) => state.nodeById.get(id)).filter(Boolean);
  if (pathNodes.length > 1) fitNodesToScreen(pathNodes, 1.85, true);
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

async function readSourceErrorDetail(res) {
  const fallback = `HTTP ${res?.status ?? "?"}`;
  try {
    const j = await res.json();
    return j?.error || fallback;
  } catch {
    return fallback;
  }
}

async function renderFailedSourceResponse(res, reqId, nodeId) {
  if (reqId !== state.sourceReqSeq || state.selectedId !== nodeId) return;
  if (res?.status === 415) {
    renderSourceStatus(nodeId, "Binary file — preview not available.", false);
    return;
  }
  const detail = await readSourceErrorDetail(res);
  renderSourceStatus(nodeId, `Source unavailable: ${detail}`, true);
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
      await renderFailedSourceResponse(res, reqId, nodeId);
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

function formatEdgeSitesLabel(sites) {
  if (!Array.isArray(sites) || sites.length === 0) return "";
  const lines = [];
  const seen = new Set();
  for (let i = 0; i < sites.length && lines.length < 4; i++) {
    const s = sites[i];
    let txt = "";
    if (typeof s === "number") txt = `L${s}`;
    else if (typeof s === "string") txt = s.startsWith("L") ? s : `L${s}`;
    else if (s && typeof s === "object") {
      if (s.line != null) txt = `L${s.line}`;
      else if (s.span) txt = String(s.span);
    }
    if (txt && !seen.has(txt)) {
      seen.add(txt);
      lines.push(txt);
    }
  }
  if (lines.length === 0) return "";
  return sites.length > lines.length ? `${lines.join(", ")} (+${sites.length - lines.length})` : lines.join(", ");
}

function resolveFileNodeForEdgeId(endpointId) {
  const n = state.wiringById.get(endpointId);
  if (n?.path) return state.wiringFileByPath?.get(n.path) ?? n;
  if (state.wiringFileByPath?.has(endpointId)) return state.wiringFileByPath.get(endpointId);
  if (typeof endpointId === "string" && endpointId.startsWith("file:")) {
    const stripped = endpointId.slice(5);
    if (state.wiringFileByPath?.has(stripped)) return state.wiringFileByPath.get(stripped);
  }
  return null;
}

function renderGroupedCodeCategoryItems(catEdges, endpointKey, gKey) {
  const byFile = new Map();
  for (const e of catEdges) {
    const otherId = e[endpointKey];
    const fileNode = resolveFileNodeForEdgeId(otherId);
    const key = fileNode?.path ?? otherId;
    let entry = byFile.get(key);
    if (!entry) {
      entry = {
        jumpId: fileNode?.id ?? otherId,
        name: fileNode?.name ?? key,
        path: fileNode?.path ?? key,
        canJump: Boolean(fileNode || state.nodeById.has(otherId)),
        count: 0,
        relations: new Set(),
      };
      byFile.set(key, entry);
    }
    entry.count++;
    if (e.relation) entry.relations.add(e.relation);
  }
  const list = [...byFile.values()].sort((a, b) => b.count - a.count || a.path.localeCompare(b.path));
  const limit = expandedEdgeSections.has(gKey) ? list.length : Math.min(list.length, EDGE_SECTION_PAGE_CAP);
  const items = [];
  for (let i = 0; i < limit; i++) {
    const it = list[i];
    const attrs = it.canJump
      ? `class="insp-edge-item" role="button" tabindex="0" data-jump-id="${escapeHtml(it.jumpId)}"`
      : `class="insp-edge-item is-unresolved"`;
    const relText = `${it.count} ref${it.count === 1 ? "" : "s"} · ${[...it.relations].slice(0, 3).join(", ")}`;
    items.push(
      `<div ${attrs}>` +
        `<div class="insp-edge-top"><span class="insp-edge-name">${escapeHtml(it.name)}</span><span class="insp-edge-rel">${escapeHtml(relText)}</span></div>` +
        `<div class="insp-edge-loc">${escapeHtml(it.path)}</div>` +
      `</div>`
    );
  }
  if (list.length > limit) {
    items.push(`<button type="button" class="outline-show-more" data-expand-edges="${escapeHtml(gKey)}">Show all ${list.length} files (${list.length - limit} more)…</button>`);
  }
  return { count: list.length, items };
}

function formatArtifactEdgeItemHtml(e, endpointKey, catMeta) {
  const otherId = e[endpointKey];
  const fileNode = resolveFileNodeForEdgeId(otherId);
  const cleanRawTarget = String(otherId || e.rawRef || "").replace(/^missing:/, "").replace(/^\.\//, "");
  const ghostId = `missing:${cleanRawTarget}`;
  const jumpId = fileNode?.id ?? (state.nodeById.has(otherId) ? otherId : (state.nodeById.has(ghostId) ? ghostId : ""));
  const canJump = Boolean(jumpId && (state.wiringById.has(jumpId) || state.nodeById.has(jumpId)));
  const name = fileNode?.name ?? (cleanRawTarget.split("/").pop() || cleanRawTarget || otherId);
  const relLabel = e.refKind ? `${e.relation} (${e.refKind})` : (e.relation || catMeta.label);
  const detailParts = [e.rawRef || fileNode?.path || cleanRawTarget, formatEdgeSitesLabel(e.sites), e.reason].filter(Boolean);
  const brokenCls = catMeta.key === "broken" ? " is-broken" : "";
  const attrs = canJump
    ? `class="insp-edge-item${brokenCls}" role="button" tabindex="0" data-jump-id="${escapeHtml(jumpId)}"`
    : `class="insp-edge-item is-unresolved${brokenCls}"`;
  return (
    `<div ${attrs}>` +
      `<div class="insp-edge-top"><span class="insp-edge-name">${escapeHtml(name)}</span><span class="insp-edge-rel">${escapeHtml(relLabel)}</span></div>` +
      `<div class="insp-edge-loc">${escapeHtml(detailParts.join(" · "))}</div>` +
    `</div>`
  );
}

function renderGroupedArtifactCategoryItems(catEdges, endpointKey, gKey, catMeta) {
  const seen = new Set();
  const dedup = [];
  for (const e of catEdges) {
    const key = `${e[endpointKey]}\0${e.relation ?? ""}\0${e.rawRef ?? ""}\0${e.reason ?? ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    dedup.push(e);
  }
  const limit = expandedEdgeSections.has(gKey) ? dedup.length : Math.min(dedup.length, EDGE_SECTION_PAGE_CAP);
  const items = [];
  for (let i = 0; i < limit; i++) {
    items.push(formatArtifactEdgeItemHtml(dedup[i], endpointKey, catMeta));
  }
  if (dedup.length > limit) {
    items.push(`<button type="button" class="outline-show-more" data-expand-edges="${escapeHtml(gKey)}">Show all ${dedup.length} links (${dedup.length - limit} more)…</button>`);
  }
  return { count: dedup.length, items };
}

function renderGroupedFileEdgeSection(sectionKey, title, edges, endpointKey) {
  if (edges.length === 0) {
    return `<div><div class="insp-section-title">${escapeHtml(title)} (0)</div><div class="insp-edge-loc">None</div></div>`;
  }
  const byCategory = new Map();
  for (const cat of EDGE_CATEGORIES) byCategory.set(cat.key, []);
  for (const e of edges) byCategory.get(classifyEdgeCategory(e))?.push(e);

  let totalShownEntries = 0;
  const groupHtml = [];
  for (const catMeta of EDGE_CATEGORIES) {
    const catEdges = byCategory.get(catMeta.key) ?? [];
    if (catEdges.length === 0) continue;
    const gKey = `${sectionKey}:${catMeta.key}`;
    const rendered = catMeta.key === "code"
      ? renderGroupedCodeCategoryItems(catEdges, endpointKey, gKey)
      : renderGroupedArtifactCategoryItems(catEdges, endpointKey, gKey, catMeta);
    totalShownEntries += rendered.count;
    const catColor = getEdgeCategoryColor(catMeta.key);
    groupHtml.push(
      `<div class="insp-edge-group">` +
        `<div class="insp-edge-group-title">` +
          `<span class="insp-edge-cat-dot" style="background:${escapeHtml(catColor)}"></span>` +
          `<span>${escapeHtml(catMeta.label)} (${catEdges.length})</span>` +
        `</div>` +
        `<div class="insp-edge-list">${rendered.items.join("")}</div>` +
      `</div>`
    );
  }
  return `<div><div class="insp-section-title"><span>${escapeHtml(title)} (${totalShownEntries})</span></div>${groupHtml.join("")}</div>`;
}

function buildMissingInspectorSections(cNode, id) {
  const refs = Array.isArray(cNode?.brokenRefs) ? cNode.brokenRefs : [];
  const fallbackRefs = refs.length > 0 ? refs : (state.edges ?? [])
    .filter((e) => e.target === id)
    .map((e) => ({
      sourceId: e.source,
      sourceFile: state.nodeById.get(e.source)?.path ?? e.source,
      rawRef: e.rawRefs?.[0] ?? cNode?.path ?? "",
      reason: e.reasons?.[0] ?? "target file missing",
      sites: e.sites ?? [],
      relation: e.relation || "broken",
    }));
  const refCount = fallbackRefs.length;
  const sections = [
    `<div class="insp-missing-banner">Target file missing — ${refCount} broken reference${refCount === 1 ? "" : "s"}</div>`,
  ];
  if (fallbackRefs.length > 0) {
    const rows = fallbackRefs.map((ref) => {
      const srcNode = state.wiringById.get(ref.sourceId) ?? (ref.sourceFile ? state.wiringFileByPath?.get(ref.sourceFile) : null);
      const jumpId = srcNode?.id ?? ref.sourceId;
      const canJump = Boolean(jumpId && (state.wiringById.has(jumpId) || state.nodeById.has(jumpId)));
      const name = srcNode?.name ?? (ref.sourceFile?.split("/").pop() || ref.sourceFile || jumpId);
      const siteText = formatEdgeSitesLabel(ref.sites);
      const meta = [ref.sourceFile, ref.rawRef ? `ref: ${ref.rawRef}` : "", siteText, ref.reason].filter(Boolean).join(" · ");
      const attrs = canJump
        ? `class="insp-edge-item is-broken" role="button" tabindex="0" data-jump-id="${escapeHtml(jumpId)}"`
        : `class="insp-edge-item is-unresolved is-broken"`;
      return (
        `<div ${attrs}>` +
          `<div class="insp-edge-top"><span class="insp-edge-name">${escapeHtml(name)}</span><span class="insp-edge-rel">${escapeHtml(ref.relation || "broken")}</span></div>` +
          `<div class="insp-edge-loc">${escapeHtml(meta)}</div>` +
        `</div>`
      );
    }).join("");
    sections.push(`<div><div class="insp-section-title">Referenced by (${fallbackRefs.length})</div><div class="insp-edge-list">${rows}</div></div>`);
  }
  return sections;
}

function renderWiringFileHealthSection(wNode) {
  const byFile = state.health?.by_file;
  const fileHealth = wNode.path && byFile && Object.hasOwn(byFile, wNode.path) ? byFile[wNode.path] : null;
  if (!fileHealth || fileHealth.count <= 0) return null;
  const range = !isFileNodeKind(wNode.kind) ? parseSpanRange(wNode.span) : null;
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
  const isFile = isFileNodeKind(wNode.kind);
  const targetIds = new Set([wNode.id]);
  if (isFile) {
    if (wNode.path) targetIds.add(wNode.path);
    for (const s of state.fileSymbols.get(wNode.path) ?? []) targetIds.add(s.id);
  }
  const inEdges = [], outEdges = [];
  for (const tid of targetIds) {
    for (const e of state.wiringIn.get(tid) ?? []) if (!targetIds.has(e.source)) inEdges.push(e);
    for (const e of state.wiringOut.get(tid) ?? []) if (!targetIds.has(e.target)) outEdges.push(e);
  }
  if (isFile) {
    sections.push(renderGroupedFileEdgeSection("in", "Incoming file edges", inEdges, "source"));
    sections.push(renderGroupedFileEdgeSection("out", "Outgoing file edges", outEdges, "target"));
    const syms = state.fileSymbols.get(wNode.path) ?? [];
    if (syms.length > 0) {
      const items = syms.map((s) =>
        `<div class="insp-edge-item" role="button" tabindex="0" data-jump-id="${escapeHtml(s.id)}"><div class="insp-edge-top"><span class="insp-edge-name">${escapeHtml(s.name)}</span><span class="insp-edge-rel">${escapeHtml(s.kind)}</span></div>` +
        `<div class="insp-edge-loc">${escapeHtml(s.span)}${s.signature ? " · " + escapeHtml(s.signature.slice(0, 60)) : ""}</div></div>`
      ).join("");
      sections.push(`<div><div class="insp-section-title">Symbols in file (${syms.length})</div><div class="insp-edge-list">${items}</div></div>`);
    }
  } else {
    sections.push(renderEdgeSection("in", "Incoming (callers)", inEdges, "source"));
    sections.push(renderEdgeSection("out", "Outgoing (callees)", outEdges, "target"));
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
    if (state.activeTab === VIEWER_TABS.TREEMAP) syncTreemapFocus();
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
  const isMissingNode = Boolean(node?.isMissing || node?.kind === "missing");
  const kind = isMissingNode ? "missing" : (node.kind ?? node.type ?? "node");
  el.inspKind.textContent = kind;
  el.inspKind.style.color = KIND_COLORS[kind] ?? "#93a8ff";

  const dir = isMissingNode ? (node.dirGroup || "(missing)") : (node.path ? dirGroupOf(node.path) : "");
  el.inspScope.textContent = dir || "";
  el.inspScope.classList.toggle("hidden", !dir);
  el.inspTitle.textContent = node.name ?? id;

  const relFile = updateInspectorLocationAndActions(id, node, wNode, cNode);
  const previewNode = isMissingNode ? null : (wNode ?? (relFile ? (state.wiringById.get(relFile) ?? state.wiringFileByPath?.get(relFile)) : null));
  const symCount = previewNode && isFileNodeKind(previewNode.kind)
    ? (state.fileSymbols.get(previewNode.path) ?? []).length
    : (previewNode ? 1 : 0);
  el.inspFocusSymbols.classList.toggle("hidden", !previewNode || symCount === 0);
  if (isMissingNode) {
    el.inspOpenFile?.classList.add("hidden");
    el.inspPinPrompt?.classList.add("hidden");
    el.inspPinBundle?.classList.add("hidden");
  }
  el.inspControlsRow?.classList.toggle("hidden", state.activeTab === VIEWER_TABS.TREEMAP);
  renderPathBox();

  el.inspSig.textContent = node.signature || "";
  el.inspSig.classList.toggle("hidden", !node.signature);
  el.inspSummary.textContent = node.summary || "";
  el.inspSummary.classList.toggle("hidden", !node.summary);

  if (previewNode) fetchAndRenderSource(previewNode);
  else {
    el.inspSourceBox?.classList.add("hidden");
    if (el.inspSourceBox) el.inspSourceBox.innerHTML = "";
  }

  const sections = isMissingNode
    ? buildMissingInspectorSections(cNode ?? node, id)
    : wNode
      ? buildWiringInspectorSections(wNode)
      : cNode
        ? buildContextInspectorSections(cNode, id)
        : [];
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
  if (state.activeTab !== VIEWER_TABS.SYMBOLS) {
    viewActions.setActiveTab(VIEWER_TABS.SYMBOLS, false);
  }
  let clusterNodes;
  if (isFileNodeKind(wNode?.kind)) {
    clusterNodes = (state.fileSymbols.get(wNode.path) ?? []).map((s) => state.nodeById.get(s.id)).filter(Boolean);
  } else {
    clusterNodes = collectSymbolClusterNeighbors(targetId);
  }
  openInspector(targetId, true);
  if (clusterNodes.length === 1) centerOnNode(clusterNodes[0]);
  else if (clusterNodes.length > 1) fitNodesToScreen(clusterNodes, 1.55);
}

export function renderEdgesHud() {
  const isFiles = state.activeTab === VIEWER_TABS.FILES;
  const brokenCount = state.brokenEdgeCount ?? 0;

  if (el.hudBrokenSlot) {
    if (isFiles && brokenCount > 0) {
      const activeCls = state.highlightBroken ? " active" : "";
      el.hudBrokenSlot.innerHTML =
        `<button type="button" class="legend-item broken-chip${activeCls}" data-broken-toggle="1" title="Highlight broken file links (${brokenCount})">` +
          `Broken (${brokenCount})` +
        `</button>`;
    } else {
      el.hudBrokenSlot.innerHTML = "";
    }
  }

  if (el.hudEdgesWrap) {
    el.hudEdgesWrap.classList.toggle("hidden", !isFiles);
    if (!isFiles && el.hudEdgesPopover && !el.hudEdgesPopover.classList.contains("hidden")) {
      el.hudEdgesPopover.classList.add("hidden");
      el.hudEdgesToggle?.setAttribute("aria-expanded", "false");
    }
  }

  if (!el.hudEdges || !isFiles) return;
  const counts = state.edgeCategoryCounts ?? {};
  const filter = state.edgeKindFilter ?? {};
  const catRows = EDGE_CATEGORIES.map((cat) => {
    const enabled = filter[cat.key] !== false;
    const count = counts[cat.key] ?? 0;
    const swatchCls = cat.key === "broken" ? "hud-edge-swatch is-dashed" : "hud-edge-swatch";
    const rowCls = enabled ? "hud-edge-row" : "hud-edge-row is-off";
    return (
      `<button type="button" class="${rowCls}" data-edge-cat="${escapeHtml(cat.key)}" aria-pressed="${enabled}">` +
        `<span class="hud-edge-left">` +
          `<span class="${swatchCls}" style="border-top-color:var(${cat.cssVar})"></span>` +
          `<span>${escapeHtml(cat.label)}</span>` +
        `</span>` +
        `<span class="hud-edge-count">${count.toLocaleString()}</span>` +
      `</button>`
    );
  }).join("");

  const orphanActive = Boolean(state.hideOrphans);
  const colorBy = state.fileColorBy === "kind" ? "kind" : "dir";
  el.hudEdges.innerHTML =
    `<div class="hud-edge-list">${catRows}</div>` +
    `<div class="hud-edges-divider"></div>` +
    `<button type="button" class="hud-edges-toggle-btn${orphanActive ? " active" : ""}" data-toggle-orphans="1" aria-pressed="${orphanActive}">` +
      `<span>Hide orphans</span>` +
      `<span>${orphanActive ? "On" : "Off"}</span>` +
    `</button>` +
    `<div class="hud-edges-option">` +
      `<span>Color by</span>` +
      `<div class="hud-color-segmented" role="group" aria-label="Color files by">` +
        `<button type="button" class="hud-color-seg-btn${colorBy === "dir" ? " active" : ""}" data-color-by="dir" aria-pressed="${colorBy === "dir"}">Directory</button>` +
        `<button type="button" class="hud-color-seg-btn${colorBy === "kind" ? " active" : ""}" data-color-by="kind" aria-pressed="${colorBy === "kind"}">File kind</button>` +
      `</div>` +
    `</div>`;
}

export function renderLegend() {
  renderEdgesHud();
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

const VALID_URL_TABS = new Set(Object.values(VIEWER_TABS));

export function syncUrlHash(push = false) {
  if (state.suppressHistory || typeof history === "undefined") return false;
  const params = new URLSearchParams();
  if (state.activeTab) params.set("tab", state.activeTab);
  if (state.selectedId) params.set("node", state.selectedId);
  if (state.scopeFilter) params.set("scope", state.scopeFilter);
  if (state.search) params.set("q", state.search);
  const nextHash = `#${params.toString()}`;
  if (location.hash === nextHash) return true;
  try {
    if (push) history.pushState(null, "", nextHash);
    else history.replaceState(null, "", nextHash);
    return true;
  } catch {
    return false;
  }
}

function resetFiltersOnEmptyPopstate() {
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
}

function resolveValidUrlTargetTab(tab) {
  const normalizedTab = tab ? normalizeTabName(tab) : null;
  if (!normalizedTab || !VALID_URL_TABS.has(normalizedTab)) return null;
  const tabBtn = el.tabs.querySelector(`[data-tab="${normalizedTab}"]`);
  return tabBtn && !tabBtn.classList.contains("hidden") ? normalizedTab : null;
}

function applyUrlTabAndSelection({ tab, node, scope, q, prevTab, prevScope, prevSearch }) {
  state.scopeFilter = scope;
  if (el.scopeSelect) el.scopeSelect.value = scope;
  state.search = q;
  if (el.searchInput) el.searchInput.value = q;

  const validTargetTab = resolveValidUrlTargetTab(tab);
  if (tab === "outline") {
    toggleOutlineSidebar(true);
    if (!state.hasInitialLoad || prevScope !== scope) viewActions.rebuildActiveView(true);
  } else if (validTargetTab && (!state.hasInitialLoad || validTargetTab !== prevTab)) {
    viewActions.setActiveTab(validTargetTab, false);
  } else if (!state.hasInitialLoad || prevScope !== scope) {
    viewActions.rebuildActiveView(true);
  }

  if (state.activeTab === VIEWER_TABS.TREEMAP) setTreemapSearchQuery(q);
  else if (q !== prevSearch) updateSearchMatches();

  if (node && (state.wiringById.has(node) || state.nodeById.has(node))) {
    openInspector(node, false);
    if (state.activeTab !== VIEWER_TABS.TREEMAP) {
      const cn = state.nodeById.get(node);
      if (cn) centerOnNode(cn, true);
    }
  } else {
    closeInspector(false);
  }
}

export function applyUrlHash(fromPopstate = false) {
  const rawSearch = location.search.startsWith("?") ? location.search.slice(1) : "";
  const rawHash = location.hash.startsWith("#") ? location.hash.slice(1) : "";
  if (!rawSearch && !rawHash) {
    if (!fromPopstate) return false;
    resetFiltersOnEmptyPopstate();
    return true;
  }
  const params = new URLSearchParams(rawSearch);
  if (rawHash) {
    for (const [k, v] of new URLSearchParams(rawHash)) params.set(k, v);
  }
  const urlSpec = {
    tab: params.get("tab"),
    node: params.get("node"),
    scope: params.get("scope") ?? "",
    q: params.get("q") ?? "",
    prevTab: state.activeTab,
    prevScope: state.scopeFilter,
    prevSearch: state.search,
  };
  state.suppressHistory = true;
  try {
    applyUrlTabAndSelection(urlSpec);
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
  const canFiles = !el.tabFiles || !el.tabFiles.classList.contains("hidden");
  const canSymbols = !el.tabSymbols || !el.tabSymbols.classList.contains("hidden");
  const targetIsFile = isFileNodeKind(targetNode?.kind);
  if (state.activeTab === VIEWER_TABS.CONTEXT && !state.nodeById.has(id) && targetNode) {
    const wantTab = targetIsFile
      ? (canFiles ? VIEWER_TABS.FILES : canSymbols ? VIEWER_TABS.SYMBOLS : null)
      : (canSymbols ? VIEWER_TABS.SYMBOLS : canFiles ? VIEWER_TABS.FILES : null);
    if (wantTab) {
      viewActions.setActiveTab(wantTab, false);
      return { switchedTab: true, handled: false };
    }
  } else if (state.activeTab === VIEWER_TABS.FILES && targetNode && !targetIsFile && canSymbols) {
    viewActions.setActiveTab(VIEWER_TABS.SYMBOLS, false);
    return { switchedTab: true, handled: false };
  } else if (state.activeTab === VIEWER_TABS.SYMBOLS && targetIsFile && !state.nodeById.has(id)) {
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
  if (state.activeTab !== VIEWER_TABS.TREEMAP) {
    const canvasNode = state.nodeById.get(id);
    if (canvasNode) centerOnNode(canvasNode, true);
  }
}
