/**
 * Right Inspector panel, live `/api/source` excerpt preview, reachability & shortest-path
 * trace, camera fitting/centering, URL hash state, and legend controls.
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
  classifyIssueUrgency,
  getUnobstructedViewportBounds,
  setCameraTarget,
  requestDraw,
} from "./state.js";
import { apiFetch } from "./transport.js";
import { resolveCanvasFocusIds } from "./lod.js";
import { syncOutlineSelection, toggleOutlineSidebar } from "./outline.js";
import { syncTreemapFocus } from "./treemap.js";

const PREVIEW_COLLAPSED_LINES = 35;

let viewActions = {
  setActiveTab: () => {},
  rebuildActiveView: () => {},
};

export function registerInspectorViewActions(hooks) {
  viewActions = { ...viewActions, ...hooks };
}

export function fitNodesToScreen(targetNodes, maxZoom = 2.0, animate = true) {
  const nodes = targetNodes?.length ? targetNodes : state.nodes;
  const rect = el.canvas.getBoundingClientRect();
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
  const scale = Math.min(maxZoom, Math.max(0.12, Math.min(availW / bw, availH / bh)));
  const tx = bounds.centerX - ((minX + maxX) / 2) * scale;
  const ty = bounds.centerY - ((minY + maxY) / 2) * scale;
  setCameraTarget(tx, ty, scale, animate, 95);
}

export function fitToScreen(animate = true) {
  fitNodesToScreen(state.nodes, 2.0, animate);
}

export function centerOnNode(node, animate = true, tauMs = 92) {
  const rect = el.canvas.getBoundingClientRect();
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
  const rect = el.canvas.getBoundingClientRect();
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

export function focusClusterByKey(clusterKey) {
  if (!clusterKey) return;
  state.treemapFocusPath = clusterKey;
  if (state.activeTab === "treemap") syncTreemapFocus();
  const clusterNodes = state.nodes.filter(
    (n) => n.fileGroup === clusterKey || n.dirGroup === clusterKey
  );
  if (clusterNodes.length > 0) {
    fitNodesToScreen(clusterNodes, 1.85, true);
    for (const n of clusterNodes) {
      n.scaleVel = Math.max(n.scaleVel ?? 0, 1.6);
    }
    requestDraw();
  }
}

export function triggerSelectionAnimation(nodeId) {
  if (!nodeId) return;
  const now = performance.now();
  const targetNodes = [...resolveCanvasFocusIds(nodeId)].map((id) => state.nodeById.get(id)).filter(Boolean);

  for (const cn of targetNodes) {
    cn.scaleVel = 3.2;
    cn.scaleOffset = Math.max(cn.scaleOffset ?? 0, 0.08);
    state.selectionRipples.push({
      node: cn,
      color: cn.color ?? "#5b73e8",
      startTime: now,
      duration: 720,
    });
    for (const nbId of state.adjIn.get(cn.id) ?? []) {
      const nb = state.nodeById.get(nbId);
      if (nb && nb !== cn) nb.scaleVel = Math.max(nb.scaleVel ?? 0, 1.55);
    }
    for (const nbId of state.adjOut.get(cn.id) ?? []) {
      const nb = state.nodeById.get(nbId);
      if (nb && nb !== cn) nb.scaleVel = Math.max(nb.scaleVel ?? 0, 1.55);
    }
  }
  if (state.selectionRipples.length > 16) {
    state.selectionRipples.splice(0, state.selectionRipples.length - 16);
  }
  state.flowUntil = now + FLOW_DURATION_MS;
  state.flowIntensity = 1;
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
  const startId = startCandidates[0];
  const resolvedTargetId = targetCandidates[0];
  if (!startId || !resolvedTargetId || startId === resolvedTargetId) return;
  if (!state.nodeById.has(startId) || !state.nodeById.has(resolvedTargetId)) return;

  let steps = bfsPath(startId, resolvedTargetId, "out");
  let direction = "downstream";
  if (!steps) {
    const rev = bfsPath(resolvedTargetId, startId, "out");
    if (rev) {
      steps = rev;
      direction = "upstream";
    }
  }
  if (!steps) {
    steps = bfsPath(startId, resolvedTargetId, "both");
    direction = "undirected";
  }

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

  state.flowUntil = performance.now() + FLOW_DURATION_MS;
  state.flowIntensity = 1;
  renderPathBox();
  const pathNodes = steps.map((id) => state.nodeById.get(id)).filter(Boolean);
  if (pathNodes.length > 1) {
    fitNodesToScreen(pathNodes, 1.85, true);
  }
  requestDraw();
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
      const prefix = idx === 0 ? "●" : idx === state.pathSteps.length - 1 ? "◎" : `↳ hop ${idx}`;
      return (
        `<div class="insp-path-step" data-jump-id="${escapeHtml(id)}">` +
          `<span class="insp-edge-name">${escapeHtml(label)}</span>` +
          `<span class="insp-edge-rel">${escapeHtml(prefix)}</span>` +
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
              `<span>${escapeHtml(l.text ?? "")}</span>` +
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
  return `<div><div class="insp-section-title">Code Evidence (${evidence.length})</div><div class="insp-edge-list">${blocks}</div></div>`;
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
  return `<div><div class="insp-section-title">Suggested Reviewers / Owners (${owners.length})</div><div class="insp-edge-list">${rows}</div></div>`;
}

function renderSourceBox(nodeId, srcData) {
  if (!el.inspSourceBox || state.selectedId !== nodeId) return;
  if (!srcData?.lines?.length) {
    el.inspSourceBox.classList.add("hidden");
    el.inspSourceBox.innerHTML = "";
    return;
  }
  el.inspSourceBox.classList.remove("hidden");
  const focusIss = state.focusedIssue && state.focusedIssue.path === srcData.path ? state.focusedIssue : null;
  const focusRange = focusIss ? parseSpanRange(focusIss.span) : null;
  const isExpanded = state.sourceExpanded.has(nodeId) || Boolean(focusRange);
  const allLines = srcData.lines;
  const shownLines = isExpanded ? allLines : allLines.slice(0, PREVIEW_COLLAPSED_LINES);
  const hiddenCount = Math.max(0, (srcData.spanEndLine ?? srcData.endLine) - srcData.startLine + 1 - shownLines.length);

  const severeCls = focusIss && classifyIssueUrgency(focusIss) === "severe" ? " is-severe" : "";
  const codeHtml = shownLines
    .map((l) => {
      const inIssue = focusRange && l.n >= focusRange.start && l.n <= focusRange.end;
      const lineCls = inIssue ? `insp-code-line is-highlighted${severeCls}` : "insp-code-line";
      const row =
        `<div class="${lineCls}" data-line-num="${escapeHtml(l.n)}">` +
          `<span class="insp-line-num">${escapeHtml(l.n)}</span>` +
          `<span>${escapeHtml(l.text)}</span>` +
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
        `<span>${shownLines.length} of ${(srcData.spanEndLine ?? srcData.endLine) - srcData.startLine + 1} lines (${srcData.totalLines} in file)</span>` +
        `<button type="button" class="btn-xs" data-source-expand="${escapeHtml(nodeId)}">` +
          (isExpanded ? "Show fewer lines" : `Expand (+${hiddenCount} lines)`) +
        `</button>` +
      `</div>`
    : "";

  el.inspSourceBox.innerHTML =
    `<div class="insp-source-header">` +
      `<span class="insp-source-title">Source · L${srcData.startLine}–${srcData.startLine + shownLines.length - 1}</span>` +
      `<div class="insp-source-actions">` +
        `<button type="button" class="btn-xs" data-source-copy="${escapeHtml(nodeId)}">Copy Code</button>` +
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

export async function fetchAndRenderSource(wNode, overrideSpan = null) {
  if (!el.inspSourceBox) return;
  if (window.__PLEXER_DATA__ || !wNode?.path) {
    el.inspSourceBox.classList.add("hidden");
    el.inspSourceBox.innerHTML = "";
    return;
  }
  const nodeId = wNode.id;
  const spanQuery = overrideSpan ?? wNode.span ?? "";
  const wantFull = state.sourceExpanded.has(nodeId);
  const cacheKey = `${wNode.path}:${spanQuery}:${wantFull ? "full" : "default"}`;
  const cachedSource = getLruMap(state.sourceCache, cacheKey);
  if (cachedSource !== undefined) {
    renderSourceBox(nodeId, cachedSource);
    return;
  }

  const reqId = ++state.sourceReqSeq;
  try {
    const url = `/api/source?path=${encodeURIComponent(wNode.path)}&span=${encodeURIComponent(spanQuery)}${wantFull ? "&full=1" : ""}`;
    const res = await apiFetch(url);
    if (!res.ok) {
      if (reqId === state.sourceReqSeq) el.inspSourceBox.classList.add("hidden");
      return;
    }
    const data = await res.json();
    setLruMap(state.sourceCache, cacheKey, data, MAX_SOURCE_CACHE);
    if (reqId === state.sourceReqSeq && state.selectedId === nodeId) {
      renderSourceBox(nodeId, data);
    }
  } catch {
    if (reqId === state.sourceReqSeq) {
      el.inspSourceBox.classList.add("hidden");
    }
  }
}

function setInspectorOpenState(isOpen) {
  el.inspector.classList.toggle("hidden", !isOpen);
  document.body.classList.toggle("inspector-open", isOpen);
}

export function closeInspector(syncHash = false) {
  state.selectedId = null;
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
      return `<div class="insp-edge-item" data-jump-id="${escapeHtml(otherId)}"><div class="insp-edge-top"><span class="insp-edge-name">${escapeHtml(other)}</span><span class="insp-edge-rel">${escapeHtml(e.relation)}</span></div>${desc}</div>`;
    })
    .join("");
  return `<div><div class="insp-section-title">${escapeHtml(title)} (${edges.length})</div><div class="insp-edge-list">${items}</div></div>`;
}

function renderEdgeSection(title, edges, endpointKey) {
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
  const items = dedup
    .slice(0, 60)
    .map(({ otherId, relation }) => {
      const n = state.wiringById.get(otherId);
      const name = n ? n.name : otherId;
      const loc = n ? `${n.path}:${n.span}` : "unresolved";
      return (
        `<div class="insp-edge-item" data-jump-id="${escapeHtml(otherId)}">` +
          `<div class="insp-edge-top"><span class="insp-edge-name">${escapeHtml(name)}</span><span class="insp-edge-rel">${escapeHtml(relation)}</span></div>` +
          `<div class="insp-edge-loc">${escapeHtml(loc)}</div>` +
        `</div>`
      );
    })
    .join("");
  return `<div><div class="insp-section-title">${escapeHtml(title)} (${dedup.length})</div><div class="insp-edge-list">${items}</div></div>`;
}

function renderWiringFileHealthSection(wNode) {
  const byFile = state.health?.by_file;
  const fileHealth = wNode.path && byFile && Object.hasOwn(byFile, wNode.path) ? byFile[wNode.path] : null;
  if (!fileHealth || fileHealth.count <= 0) return null;
  const hItems = (fileHealth.issues ?? []).map((iss) =>
    `<div class="insp-edge-item insp-health-item" data-issue-path="${escapeHtml(wNode.path)}" data-issue-span="${escapeHtml(iss.span ?? "L1")}" data-issue-det="${escapeHtml(iss.detector)}" data-issue-tier="${escapeHtml(iss.tier)}" data-issue-sev="${escapeHtml(iss.severity)}" data-issue-summary="${escapeHtml(iss.summary)}">` +
      `<div class="insp-edge-top"><span class="insp-edge-name">${escapeHtml(iss.detector)}</span><div class="insp-health-actions"><span class="insp-edge-rel">${escapeHtml(iss.tier)} · ${escapeHtml(iss.severity)}</span>` +
      (sidecarState.active ? `<button type="button" class="btn-xs" data-open-issue-line="1" title="Open at ${escapeHtml(iss.span ?? "L1")}">Open</button>` : "") +
      `</div></div><div class="insp-edge-loc">${escapeHtml(iss.span ?? "L1")} · ${escapeHtml(iss.summary)}</div></div>`
  ).join("");
  return `<div><div class="insp-section-title">Health Findings (${fileHealth.count})</div><div class="insp-edge-list">${hItems}</div></div>`;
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
  sections.push(renderEdgeSection("← Incoming (Callers / Dependents)", inEdges, "source"));
  sections.push(renderEdgeSection("→ Outgoing (Callees / Dependencies)", outEdges, "target"));
  if (wNode.kind === "file") {
    const syms = state.fileSymbols.get(wNode.path) ?? [];
    if (syms.length > 0) {
      const items = syms.map((s) =>
        `<div class="insp-edge-item" data-jump-id="${escapeHtml(s.id)}"><div class="insp-edge-top"><span class="insp-edge-name">${escapeHtml(s.name)}</span><span class="insp-edge-rel">${escapeHtml(s.kind)}</span></div>` +
        `<div class="insp-edge-loc">${escapeHtml(s.span)}${s.signature ? " · " + escapeHtml(s.signature.slice(0, 60)) : ""}</div></div>`
      ).join("");
      sections.push(`<div><div class="insp-section-title">Symbols in File (${syms.length})</div><div class="insp-edge-list">${items}</div></div>`);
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
    sections.push(`<div><div class="insp-section-title">Session / Swarm Actors (${cNode.workers.length})</div><div class="worker-chips">${chips}</div></div>`);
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
        const jumpAttr = state.wiringById.has(filePart) ? ` data-jump-id="${escapeHtml(filePart)}"` : "";
        return `<div class="insp-edge-item"${jumpAttr}><div class="insp-edge-loc">${escapeHtml(text)}</div></div>`;
      })
      .join("");
    sections.push(`<div><div class="insp-section-title">Sources (${cNode.sources.length})</div><div class="insp-edge-list">${srcItems}</div></div>`);
  }
  if (inEdges.length) sections.push(renderContextEdgeSection("← Incoming", inEdges, "source"));
  if (outEdges.length) sections.push(renderContextEdgeSection("→ Outgoing", outEdges, "target"));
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

  const canSidecarOpen = sidecarState.active && Boolean(window.sidecar?.openFile || window.sidecar?.ui) && Boolean(state.selectedFileUri);
  const canSidecarComment = sidecarState.active && Boolean(window.sidecar?.ui?.addArtifactComment) && Boolean(state.selectedFileUri);
  el.inspOpenFile?.classList.toggle("hidden", !canSidecarOpen);
  el.inspPinPrompt?.classList.toggle("hidden", !canSidecarComment);
  el.inspPinBundle?.classList.toggle("hidden", !canSidecarComment && !wNode && !cNode);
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
  el.inspControlsRow?.classList.remove("hidden");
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

export function openInspector(id, pushHistory = true, scrollOutline = true) {
  const selectionChanged = state.selectedId !== id;
  if (selectionChanged) {
    clearShortestPath();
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
  state.selectedId = targetId;
  if (state.activeTab !== "symbols") viewActions.setActiveTab("symbols");
  const wNode = state.wiringById.get(targetId);
  let clusterNodes;
  if (wNode?.kind === "file") {
    clusterNodes = (state.fileSymbols.get(wNode.path) ?? []).map((s) => state.nodeById.get(s.id)).filter(Boolean);
  } else {
    clusterNodes = collectSymbolClusterNeighbors(targetId);
  }
  openInspector(targetId);
  if (clusterNodes.length === 1) centerOnNode(clusterNodes[0]);
  else if (clusterNodes.length > 1) fitNodesToScreen(clusterNodes, 1.55);
}

export function renderLegend() {
  const hasCycles = state.cycleEdgeKeys.size > 0;
  if (!state.legend.length && !hasCycles) {
    el.hudLegend.classList.add("hidden");
    el.hudLegend.innerHTML = "";
    return;
  }
  el.hudLegend.classList.remove("hidden");
  const chips = state.legend.map((item) => {
    const isActive = state.legendFilter === item.key;
    const isDimmed = state.legendFilter && !isActive;
    const cls = isActive ? " active" : isDimmed ? " dimmed" : "";
    return (
      `<button type="button" class="legend-item${cls}" data-legend-key="${escapeHtml(item.key)}" title="Click to filter by ${escapeHtml(item.label)}">` +
        `<span class="legend-dot" style="background:${item.color}"></span>${escapeHtml(item.label)}` +
      `</button>`
    );
  });
  if (hasCycles) {
    const activeCls = state.highlightCycles ? " active" : "";
    const count = state.cycleEdgeKeys.size;
    chips.push(
      `<button type="button" class="legend-item cycle-chip${activeCls}" data-cycle-toggle="1" title="Highlight circular dependencies (${count} cyclic edge${count === 1 ? "" : "s"})">` +
        `⟳ ${count} cycle${count === 1 ? "" : "s"}` +
      `</button>`
    );
  }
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

export function applyUrlHash() {
  const rawSearch = location.search.startsWith("?") ? location.search.slice(1) : "";
  const rawHash = location.hash.startsWith("#") ? location.hash.slice(1) : "";
  if (!rawSearch && !rawHash) return false;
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

  state.suppressHistory = true;
  try {
    state.scopeFilter = scope;
    if (el.scopeSelect) el.scopeSelect.value = scope;
    state.search = q;
    if (el.searchInput) el.searchInput.value = q;

    if (tab === "outline") {
      toggleOutlineSidebar(true);
      viewActions.rebuildActiveView(true);
    } else if (tab && ["modules", "symbols", "context", "treemap"].includes(tab)) {
      const btn = el.tabs.querySelector(`[data-tab="${tab}"]`);
      if (btn && !btn.classList.contains("hidden")) {
        viewActions.setActiveTab(tab, false);
      } else {
        viewActions.rebuildActiveView(true);
      }
    } else {
      viewActions.rebuildActiveView(true);
    }

    if (node && (state.wiringById.has(node) || state.nodeById.has(node))) {
      openInspector(node, false);
      const cn = state.nodeById.get(node);
      if (cn) centerOnNode(cn, true);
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
  const canvasNode = state.nodeById.get(id);
  if (canvasNode) centerOnNode(canvasNode, true);
}
