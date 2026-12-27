/**
 * Right Inspector panel, syntax-highlighted `/api/source` preview, reachability/shortest-path trace,
 * camera fitting/centering, breadcrumbs, URL hash state, and HUD Legend/Edges popovers.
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
    resolveThemeAccentColor,
    normalizeTabName,
    FLOW_DURATION_MS,
    MAX_SOURCE_CACHE,
    getLruMap,
    setLruMap,
    escapeHtml,
    formatInlineCode,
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
const VALID_URL_TABS = new Set(Object.values(VIEWER_TABS));

const SYN_TOKEN_RE =
    /(\/\*[\s\S]*?\*\/|\/\*.*$|\/\/.*$|--\s.*$|#[^!{\[].*$|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|\b(?:import|export|from|default|const|let|var|function|async|await|return|if|else|for|while|switch|case|break|continue|try|catch|finally|throw|new|class|extends|interface|type|enum|struct|impl|fn|pub|mod|use|match|def|elif|pass|local|then|end|elseif|do|repeat|until|true|false|null|nil|undefined|void|in|of)\b|\b\d+(?:\.\d+)?(?:n|px|ms|%)?\b|\b[A-Z][A-Za-z0-9_]{2,}\b)/g;

function highlightCodeLine(text, blockState = null) {
    const raw = String(text ?? "");
    if (!raw || raw.length > 600) return escapeHtml(raw);
    if (blockState?.inComment) {
        const closeIdx = raw.indexOf("*/");
        if (closeIdx < 0) return `<span class="syn-cmt">${escapeHtml(raw)}</span>`;
        blockState.inComment = false;
        return `<span class="syn-cmt">${escapeHtml(raw.slice(0, closeIdx + 2))}</span>${highlightCodeLine(raw.slice(closeIdx + 2), blockState)}`;
    }
    let out = "",
        last = 0,
        m;
    SYN_TOKEN_RE.lastIndex = 0;
    while ((m = SYN_TOKEN_RE.exec(raw)) !== null) {
        if (m.index > last) out += escapeHtml(raw.slice(last, m.index));
        const tok = m[0],
            ch = tok[0];
        if (blockState && tok.startsWith("/*") && !tok.endsWith("*/")) blockState.inComment = true;
        const cls =
            ch === "/" || ch === "#" || (ch === "-" && tok[1] === "-")
                ? "syn-cmt"
                : ch === '"' || ch === "'" || ch === "`"
                  ? "syn-str"
                  : ch >= "0" && ch <= "9"
                    ? "syn-num"
                    : ch >= "A" && ch <= "Z"
                      ? "syn-type"
                      : "syn-kw";
        out += `<span class="${cls}">${escapeHtml(tok)}</span>`;
        last = m.index + tok.length;
    }
    return last < raw.length ? out + escapeHtml(raw.slice(last)) : out;
}

const hideAndClear = (node) => {
    if (node) {
        node.classList.add("hidden");
        node.innerHTML = "";
    }
};
const renderInspSection = (title, body) => `<div><div class="insp-section-title">${title}</div>${body}</div>`;
function renderEdgeCard({ name, rel = "", loc = "", desc = "", jumpId = "", extraCls = "" }) {
    const canJump = Boolean(jumpId);
    const attrs = canJump
        ? `class="insp-edge-item${extraCls}" role="button" tabindex="0" data-jump-id="${escapeHtml(jumpId)}"`
        : `class="insp-edge-item is-unresolved${extraCls}"`;
    const top =
        name !== undefined
            ? `<div class="insp-edge-top"><span class="insp-edge-name">${escapeHtml(name)}</span>${rel ? `<span class="insp-edge-rel">${escapeHtml(rel)}</span>` : ""}</div>`
            : "";
    return `<div ${attrs}>${top}${loc ? `<div class="insp-edge-loc">${escapeHtml(loc)}</div>` : ""}${desc ? `<div class="insp-edge-desc">${escapeHtml(desc)}</div>` : ""}</div>`;
}

let viewActions = { setActiveTab: () => {}, rebuildActiveView: () => {} };
export function registerInspectorViewActions(hooks) {
    viewActions = { ...viewActions, ...hooks };
}

function renderCanvasBreadcrumbs() {
    const bar = el.canvasBreadcrumbs,
        key = state.focusedClusterKey;
    if (!bar) return;
    const container = key && state.activeTab !== VIEWER_TABS.TREEMAP ? state.clusterContainerByKey?.get(key) : null;
    if (!container) {
        hideAndClear(bar);
        return;
    }
    const chain = [];
    for (let cur = container; cur && cur.kind !== "root"; cur = cur.parent) chain.push(cur);
    chain.reverse();
    const parts = [
        `<button type="button" class="crumb-btn" data-crumb-fit="1" title="Zoom out to full graph">${escapeHtml(state.contextGraph?.meta?.repoName || "root")}</button>`,
    ];
    chain.forEach((c, i) => {
        parts.push(
            `<span class="crumb-sep" aria-hidden="true">/</span><button type="button" class="crumb-btn${i === chain.length - 1 ? " active" : ""}" data-crumb-key="${escapeHtml(c.key)}">${escapeHtml(c.label.replace(/\/$/, ""))}</button>`,
        );
    });
    bar.innerHTML = parts.join("");
    bar.classList.remove("hidden");
}

export function clearFocusedCluster() {
    if (!state.focusedClusterKey) return;
    state.focusedClusterKey = null;
    renderCanvasBreadcrumbs();
}

function fitBoundsToScreen(cx, cy, bw, bh, maxZoom, animate, padH = 36, yClearance = 0) {
    const rect = getCanvasRect();
    if (!rect.width || !rect.height) return;
    const bounds = getUnobstructedViewportBounds(rect);
    state.lastViewportBounds = {
        width: rect.width,
        height: rect.height,
        centerX: bounds.centerX,
        centerY: bounds.centerY,
    };
    const availW = Math.max(220, bounds.right - bounds.left - 36),
        availH = Math.max(180, bounds.bottom - bounds.top - padH);
    const scale = Math.min(maxZoom, Math.max(0.03, Math.min(availW / bw, availH / bh)));
    const shiftY = yClearance ? (yClearance / Math.max(0.15, scale)) * 0.45 : 0;
    setCameraTarget(bounds.centerX - cx * scale, bounds.centerY - (cy - shiftY) * scale, scale, animate, 95);
}

function fitNodesToScreen(targetNodes, maxZoom = 2.0, animate = true) {
    const nodes = targetNodes?.length ? targetNodes : state.nodes;
    if (!nodes.length) return;
    let minX = Infinity,
        maxX = -Infinity,
        minY = Infinity,
        maxY = -Infinity;
    for (const n of nodes) {
        const nx = n.targetX ?? n.x,
            ny = n.targetY ?? n.y,
            r = n.radius + 32;
        if (nx - r < minX) minX = nx - r;
        if (nx + r > maxX) maxX = nx + r;
        if (ny - r < minY) minY = ny - r;
        if (ny + r > maxY) maxY = ny + r;
    }
    fitBoundsToScreen(
        (minX + maxX) * 0.5,
        (minY + maxY) * 0.5,
        Math.max(120, maxX - minX),
        Math.max(120, maxY - minY),
        maxZoom,
        animate,
    );
}

function fitRectToScreen(cx, cy, w, h, maxZoom = 2.4, animate = true) {
    if (!Number.isFinite(cx) || !Number.isFinite(cy) || !Number.isFinite(w) || !Number.isFinite(h)) return;
    const padX = Math.max(28, w * 0.06),
        padY = Math.max(28, h * 0.06);
    fitBoundsToScreen(cx, cy, Math.max(140, w + padX * 2), Math.max(120, h + padY * 2), maxZoom, animate, 42, 8);
}

function fitCircleToScreen(cx, cy, r, maxZoom = 2.4, animate = true) {
    if (!Number.isFinite(cx) || !Number.isFinite(cy) || !Number.isFinite(r)) return;
    fitRectToScreen(cx, cy, r * 2, r * 2, maxZoom, animate);
}

export function fitToScreen(animate = true) {
    clearFocusedCluster();
    const root = state.clusterTree;
    if (root?.w > 0 && root.h > 0 && root.children?.length) {
        fitRectToScreen(root.cx, root.cy, root.w, root.h, 2.0, animate);
    } else if (root?.r > 0 && root.children?.length) {
        fitCircleToScreen(root.cx, root.cy, root.r, 2.0, animate);
    } else fitNodesToScreen(state.nodes, 2.0, animate);
}

export function centerOnNode(node, animate = true, tauMs = 92) {
    const bounds = getUnobstructedViewportBounds(getCanvasRect());
    const k = state.camTarget.active ? state.camTarget.k : state.cam.k;
    setCameraTarget(
        bounds.centerX - (node.targetX ?? node.x) * k,
        bounds.centerY - (node.targetY ?? node.y) * k,
        k,
        animate,
        tauMs,
    );
}

export function ensureNodeComfortableInView(node) {
    if (!node) return;
    const bounds = getUnobstructedViewportBounds(getCanvasRect());
    const cam = state.camTarget.active ? state.camTarget : state.cam;
    const sx = (node.targetX ?? node.x) * cam.k + cam.x,
        sy = (node.targetY ?? node.y) * cam.k + cam.y;
    const mx = Math.max(54, (bounds.right - bounds.left) * 0.18),
        my = Math.max(48, (bounds.bottom - bounds.top) * 0.18);
    if (sx < bounds.left + mx || sx > bounds.right - mx || sy < bounds.top + my || sy > bounds.bottom - my)
        centerOnNode(node, true, 105);
}

function kickNodeSoASpring(n, vel, minOffset = 0) {
    const idx = n?._idx;
    if (!state.soa || prefersReducedMotion() || idx === undefined || idx < 0 || idx >= state.soa.count) return;
    state.soa.scaleVel[idx] = Math.max(state.soa.scaleVel[idx], vel);
    if (minOffset > 0) state.soa.scaleOffset[idx] = Math.max(state.soa.scaleOffset[idx], minOffset);
    state.glNodesVisVer++;
}

export function focusClusterByKey(clusterKey) {
    if (!clusterKey) return;
    state.treemapFocusPath = clusterKey === "(root)" ? "" : clusterKey;
    if (state.activeTab === VIEWER_TABS.TREEMAP) syncTreemapFocus();
    const container =
        state.clusterContainerByKey?.get(clusterKey) ??
        state.clusterContainerByKey?.get(`file:${clusterKey}`) ??
        (clusterKey !== "(root)" ? state.clusterContainers?.find((c) => c.key.startsWith(`${clusterKey}/`)) : null);
    if (container) {
        state.focusedClusterKey = container.key;
        renderCanvasBreadcrumbs();
        if (container.w > 0 && container.h > 0)
            fitRectToScreen(container.cx, container.cy, container.w, container.h, 2.4, true);
        else fitCircleToScreen(container.cx, container.cy, container.r, 2.4, true);
        for (const m of container.members) kickNodeSoASpring(m, 1.45);
        state.visualDirty = true;
        requestDraw();
        return;
    }
    const prefix = clusterKey.endsWith("/") ? clusterKey : `${clusterKey}/`;
    const nodes = state.nodes.filter((n) =>
        clusterKey === "(root)"
            ? n.dirGroup === "(root)"
            : n.fileGroup === clusterKey || n.dirGroup === clusterKey || n.path?.startsWith(prefix),
    );
    if (nodes.length > 0) {
        fitNodesToScreen(nodes, 1.85, true);
        for (const n of nodes) kickNodeSoASpring(n, 1.6);
        state.visualDirty = true;
        requestDraw();
    }
}

function kickSelectedNodeAndNeighbors(cn, now, reduce) {
    kickNodeSoASpring(cn, 3.2, 0.08);
    if (!reduce) state.selectionRipples.push({ node: cn, color: cn.color ?? "#5b73e8", startTime: now, duration: 720 });
    let hasEdges = false;
    for (const adj of [state.adjIn.get(cn.id), state.adjOut.get(cn.id)]) {
        if (adj?.size) hasEdges = true;
        for (const nbId of adj ?? []) {
            const nb = state.nodeById.get(nbId);
            if (nb && nb !== cn) kickNodeSoASpring(nb, 1.55);
        }
    }
    return hasEdges;
}

function triggerSelectionAnimation(nodeId) {
    if (!nodeId) return;
    const now = performance.now(),
        reduce = prefersReducedMotion();
    const targetNodes = [...resolveCanvasFocusIds(nodeId)].map((id) => state.nodeById.get(id)).filter(Boolean);
    let hasEdges = false;
    for (const cn of targetNodes) if (kickSelectedNodeAndNeighbors(cn, now, reduce)) hasEdges = true;
    if (state.selectionRipples.length > 16) state.selectionRipples.splice(0, state.selectionRipples.length - 16);
    const animateFlow = !reduce && hasEdges;
    state.flowUntil = animateFlow ? now + FLOW_DURATION_MS : 0;
    state.flowIntensity = animateFlow ? 1 : 0;
    state.edgeRevealStart = animateFlow ? now : 0;
    state.edgeRevealMix = animateFlow ? 0 : 1;
    state.visualDirty = true;
    requestDraw();
}

export function clearShortestPath() {
    state.pathTargetId = null;
    state.pathSteps = [];
    state.pathNodeIds.clear();
    state.pathEdgeKeys.clear();
    state.pathEdgeOrder?.clear();
    state.pathDirection = "";
    state.visualDirty = true;
    hideAndClear(el.inspPathBox);
}

function bfsPath(startId, endId, mode) {
    const queue = [startId],
        prev = new Map([[startId, null]]);
    for (let head = 0; head < queue.length; head++) {
        const curr = queue[head];
        if (curr === endId) {
            const path = [];
            for (let step = endId; step !== null; step = prev.get(step) ?? null) path.push(step);
            return path.reverse();
        }
        const nextIds =
            mode === "out"
                ? (state.adjOut.get(curr) ?? [])
                : mode === "in"
                  ? (state.adjIn.get(curr) ?? [])
                  : [...(state.adjOut.get(curr) ?? []), ...(state.adjIn.get(curr) ?? [])];
        for (const nxt of nextIds)
            if (!prev.has(nxt)) {
                prev.set(nxt, curr);
                queue.push(nxt);
            }
    }
    return null;
}

function findCandidatePath(starts, targets) {
    for (let i = 0; i < Math.min(starts.length, 12); i++) {
        for (let j = 0; j < Math.min(targets.length, 12); j++) {
            if (starts[i] === targets[j]) continue;
            const fwd = bfsPath(starts[i], targets[j], "out");
            if (fwd) return { steps: fwd, direction: "downstream", targetId: targets[j] };
            const rev = bfsPath(targets[j], starts[i], "out");
            if (rev) return { steps: rev, direction: "upstream", targetId: targets[j] };
        }
    }
    const undir = starts[0] !== targets[0] ? bfsPath(starts[0], targets[0], "both") : null;
    return undir
        ? { steps: undir, direction: "undirected", targetId: targets[0] }
        : { steps: null, direction: "none", targetId: targets[0] };
}

export function traceShortestPathTo(targetId) {
    const rawStart = state.selectedId;
    if (!rawStart || !targetId || rawStart === targetId) return;
    const starts = state.nodeById.has(rawStart) ? [rawStart] : [...resolveCanvasFocusIds(rawStart)];
    const targets = state.nodeById.has(targetId) ? [targetId] : [...resolveCanvasFocusIds(targetId)];
    if (!starts.length || !targets.length) return;
    const { steps, direction, targetId: resolvedTargetId } = findCandidatePath(starts, targets);
    el.inspTracePicker?.classList.add("hidden");
    state.pathTargetId = resolvedTargetId;
    state.pathNodeIds.clear();
    state.pathEdgeKeys.clear();
    state.pathEdgeOrder?.clear();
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
        if (i + 1 >= steps.length) continue;
        const a = steps[i],
            b = steps[i + 1];
        if (state.adjOut.get(a)?.has(b)) {
            const k = `${a}→${b}`;
            state.pathEdgeKeys.add(k);
            state.pathEdgeOrder?.set(k, i);
        } else if (state.adjOut.get(b)?.has(a)) {
            const k = `${b}→${a}`;
            state.pathEdgeKeys.add(k);
            state.pathEdgeOrder?.set(k, i);
        }
    }
    const reduce = prefersReducedMotion(),
        now = performance.now();
    state.edgeRevealStart = reduce ? 0 : now;
    state.edgeRevealMix = reduce ? 1 : 0;
    state.pathFlowFastUntil = reduce ? 0 : now + 8000;
    if (!reduce) {
        state.flowUntil = now + FLOW_DURATION_MS;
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
    const q = String(query ?? "")
            .trim()
            .toLowerCase(),
        selId = state.selectedId;
    const hits = state.nodes
        .filter(
            (n) =>
                n.id !== selId &&
                (!q ||
                    String(n.label ?? n.id)
                        .toLowerCase()
                        .includes(q) ||
                    String(n.path ?? "")
                        .toLowerCase()
                        .includes(q)),
        )
        .sort((a, b) => (b.degree ?? 0) - (a.degree ?? 0) || String(a.label).localeCompare(String(b.label)))
        .slice(0, 12);
    container.innerHTML = hits.length
        ? hits
              .map(
                  (n) =>
                      `<button type="button" class="insp-trace-hit" role="option" data-trace-target="${escapeHtml(n.id)}"><span>${escapeHtml(n.label ?? n.id)}</span><span class="quick-filter-hit-path">${escapeHtml(n.path || "")}</span></button>`,
              )
              .join("")
        : `<div class="insp-edge-loc" style="padding:4px 6px">No matching target nodes</div>`;
}

function renderPathBox() {
    if (!el.inspPathBox) return;
    if (!state.pathTargetId) {
        hideAndClear(el.inspPathBox);
        return;
    }
    el.inspPathBox.classList.remove("hidden");
    if (!state.pathSteps.length) {
        const tgtLabel = state.nodeById.get(state.pathTargetId)?.label ?? state.pathTargetId;
        el.inspPathBox.innerHTML = `<div class="insp-path-header"><span>No path to ${escapeHtml(tgtLabel)}</span><button type="button" class="btn-xs" data-clear-path="1">Clear</button></div>`;
        return;
    }
    const hops = state.pathSteps.length - 1;
    const rows = state.pathSteps
        .map((id, idx) => {
            const roleTag = idx === 0 ? "Start" : idx === hops ? "End" : `hop ${idx}`;
            return `<div class="insp-path-step" role="button" tabindex="0" data-jump-id="${escapeHtml(id)}"><span class="insp-edge-name">${escapeHtml(state.nodeById.get(id)?.label ?? id)}</span><span class="insp-edge-rel">${roleTag}</span></div>`;
        })
        .join("");
    el.inspPathBox.innerHTML = `<div class="insp-path-header"><span>Path (${hops} hop${hops === 1 ? "" : "s"} · ${escapeHtml(state.pathDirection)})</span><button type="button" class="btn-xs" data-clear-path="1">Clear</button></div><div class="insp-path-steps">${rows}</div>`;
}

function renderSourceStatus(nodeId, message, showRetry = false) {
    if (!el.inspSourceBox) return;
    el.inspSourceBox.classList.remove("hidden");
    el.inspSourceBox.innerHTML = `<div class="insp-source-status"><span>${escapeHtml(message)}</span>${showRetry ? `<button type="button" class="btn-xs" data-source-retry="${escapeHtml(nodeId)}">Retry</button>` : ""}</div>`;
}

function renderSourceBox(nodeId, srcData) {
    if (!el.inspSourceBox || state.selectedId !== nodeId) return;
    if (!srcData) {
        hideAndClear(el.inspSourceBox);
        return;
    }
    if (!srcData.lines?.length) {
        renderSourceStatus(nodeId, "Empty file (0 lines)", false);
        return;
    }
    el.inspSourceBox.classList.remove("hidden");
    const focusIss = state.focusedIssue?.path === srcData.path ? state.focusedIssue : null;
    const focusRange = focusIss ? parseSpanRange(focusIss.span) : null;
    const isExpanded = state.sourceExpanded.has(nodeId) || Boolean(focusRange);
    const shown = isExpanded ? srcData.lines : srcData.lines.slice(0, PREVIEW_COLLAPSED_LINES);
    const startNum = Number(srcData.startLine ?? 1),
        endNum = Number(srcData.spanEndLine ?? srcData.endLine ?? startNum);
    const severeCls = focusIss && classifyIssueUrgency(focusIss) === "severe" ? " is-severe" : "";
    const blockState = { inComment: false };
    const codeHtml = shown
        .map((l) => {
            const inIssue = focusRange && l.n >= focusRange.start && l.n <= focusRange.end;
            const row = `<div class="${inIssue ? `insp-code-line is-highlighted${severeCls}` : "insp-code-line"}" data-line-num="${escapeHtml(l.n)}"><span class="insp-line-num">${escapeHtml(l.n)}</span><span>${highlightCodeLine(l.text, blockState)}</span></div>`;
            if (inIssue && l.n === focusRange.start) {
                const tag =
                    [focusIss.tier || focusIss.severity || focusIss.category, focusIss.detector || focusIss.rule]
                        .filter(Boolean)
                        .join(" · ") || "issue";
                return `${row}<div class="insp-issue-callout${severeCls}"><strong>[${escapeHtml(tag)}]</strong> ${formatInlineCode(escapeHtml(focusIss.summary || ""))}</div>`;
            }
            return row;
        })
        .join("");
    const bodyHidden = state.sourceCollapsed ? " hidden" : "";
    const canExpand = srcData.lines.length > PREVIEW_COLLAPSED_LINES || srcData.truncated || isExpanded;
    const spanTotal = Math.max(shown.length, endNum - startNum + 1);
    const fileTotal = Number(srcData.totalLines ?? spanTotal);
    const footerMeta =
        fileTotal > spanTotal
            ? `${shown.length} of ${spanTotal} lines (${fileTotal} in file)`
            : `${shown.length} of ${spanTotal} lines`;
    const footer = canExpand
        ? `<div class="insp-source-footer${bodyHidden}"><span>${footerMeta}</span>` +
          `<button type="button" class="btn-xs btn-xs-tonal" data-source-expand="${escapeHtml(nodeId)}">${isExpanded ? "Show fewer" : `Expand (+${Math.max(0, spanTotal - shown.length)})`}</button></div>`
        : "";
    el.inspSourceBox.innerHTML =
        `<div class="insp-source-header"><span class="insp-source-title">Source · L${startNum}–${startNum + shown.length - 1}</span>` +
        `<div class="insp-source-actions"><button type="button" class="btn-xs btn-xs-quiet" data-source-copy="${escapeHtml(nodeId)}">Copy code</button><button type="button" class="btn-xs btn-xs-quiet" data-source-collapse="1">${state.sourceCollapsed ? "Show" : "Hide"}</button></div></div>` +
        `<pre class="insp-source-code${bodyHidden}">${codeHtml}</pre>${footer}`;
    if (focusRange)
        el.inspSourceBox
            .querySelector(".insp-code-line.is-highlighted")
            ?.scrollIntoView({ block: "center", behavior: "smooth" });
}

export async function fetchAndRenderSource(
    wNode,
    overrideSpan = null,
    bypassCache = false,
    selectionId = state.selectedId,
) {
    if (!el.inspSourceBox) return;
    if (!wNode?.path) {
        hideAndClear(el.inspSourceBox);
        return;
    }
    const targetId = selectionId ?? wNode.id;
    if (window.__PLEXER_DATA__) {
        renderSourceStatus(targetId, "Source preview is available in live plexer viz mode.", false);
        return;
    }
    const spanQuery = overrideSpan ?? wNode.span ?? "",
        wantFull = state.sourceExpanded.has(targetId);
    const cacheKey = `${wNode.path}:${spanQuery}:${wantFull ? "full" : "default"}`,
        reqId = ++state.sourceReqSeq;
    if (!bypassCache) {
        const cached = getLruMap(state.sourceCache, cacheKey);
        if (cached !== undefined) {
            renderSourceBox(targetId, cached);
            return;
        }
    }
    try {
        const res = await apiFetch(
            `/api/source?path=${encodeURIComponent(wNode.path)}&span=${encodeURIComponent(spanQuery)}${wantFull ? "&full=1" : ""}`,
        );
        if (!res?.ok) {
            if (reqId !== state.sourceReqSeq || state.selectedId !== targetId) return;
            if (res?.status === 415) {
                renderSourceStatus(targetId, "Binary file — preview not available.", false);
                return;
            }
            const j = await res?.json?.().catch(() => null);
            renderSourceStatus(targetId, `Source unavailable: ${j?.error || `HTTP ${res?.status ?? "?"}`}`, true);
            return;
        }
        const data = await res.json();
        setLruMap(state.sourceCache, cacheKey, data, MAX_SOURCE_CACHE);
        if (reqId === state.sourceReqSeq && state.selectedId === targetId) renderSourceBox(targetId, data);
    } catch {
        if (reqId === state.sourceReqSeq && state.selectedId === targetId)
            renderSourceStatus(targetId, "Unable to load source excerpt.", true);
    }
}

function setInspectorOpenState(isOpen) {
    if (isOpen && typeof window !== "undefined" && window.innerWidth <= 780 && state.outlineOpen)
        toggleOutlineSidebar(false);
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

function formatEdgeSitesLabel(sites) {
    if (!Array.isArray(sites) || !sites.length) return "";
    const lines = [],
        seen = new Set();
    for (const s of sites) {
        if (lines.length >= 4) break;
        const txt =
            typeof s === "number"
                ? `L${s}`
                : typeof s === "string"
                  ? s.startsWith("L")
                      ? s
                      : `L${s}`
                  : s?.line != null
                    ? `L${s.line}`
                    : s?.span
                      ? String(s.span)
                      : "";
        if (txt && !seen.has(txt)) {
            seen.add(txt);
            lines.push(txt);
        }
    }
    return !lines.length
        ? ""
        : sites.length > lines.length
          ? `${lines.join(", ")} (+${sites.length - lines.length})`
          : lines.join(", ");
}

function resolveFileNodeForEdgeId(endpointId) {
    const n = state.wiringById.get(endpointId);
    if (n?.path) return state.wiringFileByPath?.get(n.path) ?? n;
    if (state.wiringFileByPath?.has(endpointId)) return state.wiringFileByPath.get(endpointId);
    if (typeof endpointId === "string" && endpointId.startsWith("file:"))
        return state.wiringFileByPath?.get(endpointId.slice(5)) ?? null;
    return null;
}

function renderEdgeSection(sectionKey, title, edges, endpointKey) {
    if (!edges.length) return renderInspSection(`${escapeHtml(title)} (0)`, `<div class="insp-edge-loc">None</div>`);
    const seen = new Set(),
        dedup = [];
    for (const e of edges) {
        const key = `${e[endpointKey]}:${e.relation}`;
        if (!seen.has(key)) {
            seen.add(key);
            dedup.push({ otherId: e[endpointKey], relation: e.relation });
        }
    }
    const limit = expandedEdgeSections.has(sectionKey) ? dedup.length : Math.min(dedup.length, EDGE_SECTION_PAGE_CAP);
    const items = dedup
        .slice(0, limit)
        .map(({ otherId, relation }) => {
            const n = state.wiringById.get(otherId);
            return renderEdgeCard({
                name: n ? n.name : otherId,
                rel: relation,
                loc: n ? `${n.path}:${n.span}` : "unresolved",
                jumpId: n || state.nodeById.has(otherId) ? otherId : "",
            });
        })
        .join("");
    const more =
        dedup.length > limit
            ? `<button type="button" class="outline-show-more" data-expand-edges="${escapeHtml(sectionKey)}">Show all ${dedup.length} items (${dedup.length - limit} more)…</button>`
            : "";
    return renderInspSection(
        `<span>${escapeHtml(title)} (${dedup.length})</span>`,
        `<div class="insp-edge-list">${items}${more}</div>`,
    );
}

const renderMoreEdgesBtn = (key, total, shown, noun) =>
    total > shown
        ? `<button type="button" class="outline-show-more" data-expand-edges="${escapeHtml(key)}">Show all ${total} ${noun} (${total - shown} more)…</button>`
        : "";

function renderCodeEdgeGroup(gKey, catEdges, endpointKey) {
    const byFile = new Map();
    for (const e of catEdges) {
        const otherId = e[endpointKey],
            fn = resolveFileNodeForEdgeId(otherId),
            key = fn?.path ?? otherId;
        let entry = byFile.get(key);
        if (!entry)
            byFile.set(
                key,
                (entry = {
                    jumpId: fn || state.nodeById.has(otherId) ? (fn?.id ?? otherId) : "",
                    name: fn?.name ?? key,
                    path: fn?.path ?? key,
                    count: 0,
                    rels: new Set(),
                }),
            );
        entry.count++;
        if (e.relation) entry.rels.add(e.relation);
    }
    const list = [...byFile.values()].sort((a, b) => b.count - a.count || a.path.localeCompare(b.path));
    const limit = expandedEdgeSections.has(gKey) ? list.length : Math.min(list.length, EDGE_SECTION_PAGE_CAP);
    const html = list
        .slice(0, limit)
        .map((it) =>
            renderEdgeCard({
                name: it.name,
                rel: `${it.count} ref${it.count === 1 ? "" : "s"} · ${[...it.rels].slice(0, 3).join(", ")}`,
                loc: it.path,
                jumpId: it.jumpId,
            }),
        )
        .join("");
    return { count: list.length, html: html + renderMoreEdgesBtn(gKey, list.length, limit, "files") };
}

function renderLinkEdgeGroup(gKey, catMeta, catEdges, endpointKey) {
    const seen = new Set(),
        dedup = [];
    for (const e of catEdges) {
        const k = `${e[endpointKey]}\0${e.relation ?? ""}\0${e.rawRef ?? ""}\0${e.reason ?? ""}`;
        if (!seen.has(k)) {
            seen.add(k);
            dedup.push(e);
        }
    }
    const limit = expandedEdgeSections.has(gKey) ? dedup.length : Math.min(dedup.length, EDGE_SECTION_PAGE_CAP);
    const html = dedup
        .slice(0, limit)
        .map((e) => {
            const otherId = e[endpointKey],
                fn = resolveFileNodeForEdgeId(otherId);
            const cleanRaw = String(otherId || e.rawRef || "")
                .replace(/^missing:/, "")
                .replace(/^\.\//, "");
            const jId =
                fn?.id ??
                (state.nodeById.has(otherId)
                    ? otherId
                    : state.nodeById.has(`missing:${cleanRaw}`)
                      ? `missing:${cleanRaw}`
                      : "");
            return renderEdgeCard({
                name: fn?.name ?? (cleanRaw.split("/").pop() || cleanRaw || otherId),
                rel: e.refKind ? `${e.relation} (${e.refKind})` : e.relation || catMeta.label,
                loc: [e.rawRef || fn?.path || cleanRaw, formatEdgeSitesLabel(e.sites), e.reason]
                    .filter(Boolean)
                    .join(" · "),
                jumpId: jId && (state.wiringById.has(jId) || state.nodeById.has(jId)) ? jId : "",
                extraCls: catMeta.key === "broken" ? " is-broken" : "",
            });
        })
        .join("");
    return { count: dedup.length, html: html + renderMoreEdgesBtn(gKey, dedup.length, limit, "links") };
}

function renderGroupedFileEdgeSection(sectionKey, title, edges, endpointKey) {
    if (!edges.length) return renderInspSection(`${escapeHtml(title)} (0)`, `<div class="insp-edge-loc">None</div>`);
    const byCategory = new Map(EDGE_CATEGORIES.map((c) => [c.key, []]));
    for (const e of edges) byCategory.get(classifyEdgeCategory(e))?.push(e);
    let totalShown = 0;
    const groups = [];
    for (const catMeta of EDGE_CATEGORIES) {
        const catEdges = byCategory.get(catMeta.key) ?? [];
        if (!catEdges.length) continue;
        const gKey = `${sectionKey}:${catMeta.key}`;
        const res =
            catMeta.key === "code"
                ? renderCodeEdgeGroup(gKey, catEdges, endpointKey)
                : renderLinkEdgeGroup(gKey, catMeta, catEdges, endpointKey);
        totalShown += res.count;
        groups.push(
            `<div class="insp-edge-group"><div class="insp-edge-group-title"><span class="insp-edge-cat-dot" style="background:${escapeHtml(getEdgeCategoryColor(catMeta.key))}"></span><span>${escapeHtml(catMeta.label)} (${catEdges.length})</span></div><div class="insp-edge-list">${res.html}</div></div>`,
        );
    }
    return renderInspSection(`<span>${escapeHtml(title)} (${totalShown})</span>`, groups.join(""));
}

function buildMissingInspectorSections(cNode, id) {
    const refs =
        Array.isArray(cNode?.brokenRefs) && cNode.brokenRefs.length > 0
            ? cNode.brokenRefs
            : (state.edges ?? [])
                  .filter((e) => e.target === id)
                  .map((e) => ({
                      sourceId: e.source,
                      sourceFile: state.nodeById.get(e.source)?.path ?? e.source,
                      rawRef: e.rawRefs?.[0] ?? cNode?.path ?? "",
                      reason: e.reasons?.[0] ?? "target file missing",
                      sites: e.sites ?? [],
                      relation: e.relation || "broken",
                  }));
    const sections = [
        `<div class="insp-missing-banner">Target file missing — ${refs.length} broken reference${refs.length === 1 ? "" : "s"}</div>`,
    ];
    if (refs.length > 0) {
        const rows = refs
            .map((ref) => {
                const src =
                    state.wiringById.get(ref.sourceId) ??
                    (ref.sourceFile ? state.wiringFileByPath?.get(ref.sourceFile) : null);
                const jId = src?.id ?? ref.sourceId;
                return renderEdgeCard({
                    name: src?.name ?? (ref.sourceFile?.split("/").pop() || ref.sourceFile || jId),
                    rel: ref.relation || "broken",
                    loc: [
                        ref.sourceFile,
                        ref.rawRef ? `ref: ${ref.rawRef}` : "",
                        formatEdgeSitesLabel(ref.sites),
                        ref.reason,
                    ]
                        .filter(Boolean)
                        .join(" · "),
                    jumpId: jId && (state.wiringById.has(jId) || state.nodeById.has(jId)) ? jId : "",
                    extraCls: " is-broken",
                });
            })
            .join("");
        sections.push(renderInspSection(`Referenced by (${refs.length})`, `<div class="insp-edge-list">${rows}</div>`));
    }
    return sections;
}

function buildHealthInspectorSection(wNode) {
    const fh =
        wNode.path && state.health?.by_file && Object.hasOwn(state.health.by_file, wNode.path)
            ? state.health.by_file[wNode.path]
            : null;
    if (!fh?.count) return "";
    const range = !isFileNodeKind(wNode.kind) ? parseSpanRange(wNode.span) : null;
    const scoped = range
        ? getIssuesForNode({ path: wNode.path, startLine: range.start, endLine: range.end })
        : (fh.issues ?? []);
    const issues = scoped.length > 0 ? scoped : (fh.issues ?? []);
    const note =
        range && scoped.length > 0 && scoped.length < fh.count
            ? ` (${scoped.length} on symbol · ${fh.count} in file)`
            : fh.count > issues.length
              ? ` (showing ${issues.length} of ${fh.count})`
              : ` (${fh.count})`;
    const canOpen = canOpenSidecarFile(wNode.path);
    const items = issues
        .map((iss) => {
            const det = iss.detector || iss.rule || "issue",
                badge = [iss.tier, iss.severity || iss.category].filter(Boolean).join(" · "),
                summary = iss.summary || iss.message || "";
            return `<div class="insp-edge-item insp-health-item" role="button" tabindex="0" data-issue-path="${escapeHtml(wNode.path)}" data-issue-span="${escapeHtml(iss.span ?? "L1")}" data-issue-det="${escapeHtml(det)}" data-issue-tier="${escapeHtml(iss.tier ?? "")}" data-issue-sev="${escapeHtml(iss.severity ?? "")}" data-issue-summary="${escapeHtml(summary)}"><div class="insp-edge-top"><span class="insp-edge-name">${escapeHtml(det)}</span><div class="insp-health-actions"><span class="insp-edge-rel">${escapeHtml(badge)}</span>${canOpen ? `<button type="button" class="btn-xs btn-xs-quiet" data-open-issue-line="1" title="Open at ${escapeHtml(iss.span ?? "L1")}">Open</button>` : ""}</div></div><div class="insp-edge-loc">${escapeHtml(iss.span ?? "L1")} · ${formatInlineCode(escapeHtml(summary))}</div></div>`;
        })
        .join("");
    return renderInspSection(`Health findings${escapeHtml(note)}`, `<div class="insp-edge-list">${items}</div>`);
}

function buildWiringInspectorSections(wNode) {
    const sections = [];
    const healthHtml = buildHealthInspectorSection(wNode);
    if (healthHtml) sections.push(healthHtml);
    const isFile = isFileNodeKind(wNode.kind),
        targetIds = new Set([wNode.id]);
    if (isFile) {
        if (wNode.path) targetIds.add(wNode.path);
        for (const s of state.fileSymbols.get(wNode.path) ?? []) targetIds.add(s.id);
    }
    const inEdges = [],
        outEdges = [];
    for (const tid of targetIds) {
        for (const e of state.wiringIn.get(tid) ?? []) if (!targetIds.has(e.source)) inEdges.push(e);
        for (const e of state.wiringOut.get(tid) ?? []) if (!targetIds.has(e.target)) outEdges.push(e);
    }
    if (!isFile) {
        sections.push(
            renderEdgeSection("in", "Incoming (callers)", inEdges, "source"),
            renderEdgeSection("out", "Outgoing (callees)", outEdges, "target"),
        );
        return sections;
    }
    sections.push(
        renderGroupedFileEdgeSection("in", "Incoming file edges", inEdges, "source"),
        renderGroupedFileEdgeSection("out", "Outgoing file edges", outEdges, "target"),
    );
    const syms = state.fileSymbols.get(wNode.path) ?? [];
    if (syms.length) {
        const items = syms
            .map((s) =>
                renderEdgeCard({
                    name: s.name,
                    rel: s.kind,
                    loc: `${s.span}${s.signature ? " · " + s.signature.slice(0, 60) : ""}`,
                    jumpId: s.id,
                }),
            )
            .join("");
        sections.push(
            renderInspSection(`Symbols in file (${syms.length})`, `<div class="insp-edge-list">${items}</div>`),
        );
    }
    return sections;
}

function buildContextInspectorSections(cNode, id) {
    const sections = [];
    if (cNode.workers?.length) {
        const chips = cNode.workers
            .map((w) => {
                const pfx = w.isSwarmWorker === false ? "" : "@";
                return `<button type="button" class="worker-chip" data-worker-conv="${escapeHtml(w.conversationId || "")}" title="Open ${escapeHtml(pfx + w.name)} chat">${escapeHtml(pfx + w.name)} · ${escapeHtml(w.action || w.state || "active")}</button>`;
            })
            .join("");
        sections.push(
            renderInspSection(
                `Session / swarm actors (${cNode.workers.length})`,
                `<div class="worker-chips">${chips}</div>`,
            ),
        );
    }
    if (cNode.evidence?.length) {
        const blocks = cNode.evidence
            .map((ev) => {
                const linesHtml = (ev.lines ?? [])
                    .map(
                        (l) =>
                            `<div class="insp-code-line${l.sign === "+" ? " add" : l.sign === "-" ? " del" : ""}"><span class="insp-line-num">${escapeHtml(l.n ?? "")}</span><span class="insp-line-sign">${escapeHtml(l.sign ?? " ")}</span><span>${highlightCodeLine(l.text ?? "")}</span></div>`,
                    )
                    .join("");
                return `<div class="insp-evidence-block"><div class="insp-evidence-header"><span class="insp-evidence-label">${escapeHtml(ev.label ?? "")}</span>${ev.note ? `<span class="insp-evidence-note">${escapeHtml(ev.note)}</span>` : ""}</div><pre class="insp-evidence-code">${linesHtml}</pre>${ev.more ? `<div class="insp-evidence-more">… +${escapeHtml(ev.more)} more lines</div>` : ""}</div>`;
            })
            .join("");
        sections.push(
            renderInspSection(
                `Code evidence (${cNode.evidence.length})`,
                `<div class="insp-edge-list">${blocks}</div>`,
            ),
        );
    }
    if (cNode.owners?.length) {
        const rows = cNode.owners
            .map((o) => {
                const meta = [o.commits ? `${o.commits} commit${o.commits === 1 ? "" : "s"}` : "", o.last ?? ""]
                    .filter(Boolean)
                    .join(" · ");
                return `<div class="insp-owner-row"><span class="insp-owner-name">${escapeHtml(o.name ?? "Owner")}${o.handle ? escapeHtml(` (@${o.handle})`) : ""}</span><span class="insp-owner-meta">${escapeHtml(meta)}</span></div>`;
            })
            .join("");
        sections.push(
            renderInspSection(
                `Suggested reviewers (${cNode.owners.length})`,
                `<div class="insp-edge-list">${rows}</div>`,
            ),
        );
    }
    if (cNode.sources?.length) {
        const items = cNode.sources
            .map((s) => {
                const text = typeof s === "string" ? s : s.path,
                    fp = String(text ?? "")
                        .split(" · ")[0]
                        .split(":")[0];
                return renderEdgeCard({ name: undefined, loc: text, jumpId: state.wiringById.has(fp) ? fp : "" });
            })
            .join("");
        sections.push(
            renderInspSection(`Sources (${cNode.sources.length})`, `<div class="insp-edge-list">${items}</div>`),
        );
    }
    for (const [label, key, matchKey] of [
        ["Incoming", "source", "target"],
        ["Outgoing", "target", "source"],
    ]) {
        const list = (state.contextGraph?.edges ?? []).filter((e) => e[matchKey] === id);
        if (list.length) {
            const items = list
                .map((e) =>
                    renderEdgeCard({
                        name: state.nodeById.get(e[key])?.label ?? e[key],
                        rel: e.relation,
                        desc: e.description,
                        jumpId: e[key],
                    }),
                )
                .join("");
            sections.push(renderInspSection(`${label} (${list.length})`, `<div class="insp-edge-list">${items}</div>`));
        }
    }
    return sections;
}

export function expandInspectorEdgeSection(sectionKey) {
    expandedEdgeSections.add(sectionKey);
    const wNode = state.selectedId ? state.wiringById.get(state.selectedId) : null;
    if (wNode) el.inspSections.innerHTML = buildWiringInspectorSections(wNode).join("");
}

function syncInspectorHeader(id, wNode, cNode, node, isMissing) {
    const kind = isMissing ? "missing" : (node.kind ?? node.type ?? "node");
    el.inspKind.textContent = kind;
    el.inspKind.style.setProperty("--kind-color", KIND_COLORS[kind] ?? "#8fa3ff");
    const dir = isMissing ? node.dirGroup || "(missing)" : node.path ? dirGroupOf(node.path) : "";
    el.inspScope.textContent = dir;
    el.inspScope.classList.toggle("hidden", !dir);
    el.inspTitle.textContent = node.name ?? id;
    const relFile = wNode?.path || cNode?.relFile || cNode?.file || "";
    if (relFile) {
        state.treemapFocusPath = relFile;
        if (state.activeTab === VIEWER_TABS.TREEMAP) syncTreemapFocus();
    }
    const repoUri = state.contextGraph?.meta?.repoUri || "";
    state.selectedRelFile = relFile;
    state.selectedSpan = node.span || "";
    state.selectedFileUri =
        relFile && repoUri
            ? `${repoUri.replace(/\/$/, "")}/${relFile.replace(/^\//, "").split("/").map(encodeURIComponent).join("/")}`
            : "";
    el.inspLoc.textContent = node.path ? (node.span ? `${node.path}:${node.span}` : node.path) : relFile || id;
    el.inspSig.textContent = node.signature || "";
    el.inspSig.classList.toggle("hidden", !node.signature);
    el.inspSummary.textContent = node.summary || "";
    el.inspSummary.classList.toggle("hidden", !node.summary);
    return relFile;
}

function syncInspectorActions(wNode, cNode, relFile, isMissing) {
    const canComment =
        sidecarState.active && Boolean(window.sidecar?.ui?.addArtifactComment) && Boolean(state.selectedFileUri);
    el.inspOpenFile?.classList.toggle("hidden", isMissing || !canOpenSidecarFile(relFile));
    el.inspPinPrompt?.classList.toggle("hidden", isMissing || !canComment);
    if (el.inspPinBundle) {
        el.inspPinBundle.textContent = canComment ? "Pin context" : "Copy context";
        el.inspPinBundle.classList.toggle("hidden", isMissing || (!canComment && !wNode && !cNode));
    }
    const previewNode = isMissing
        ? null
        : (wNode ?? (relFile ? (state.wiringById.get(relFile) ?? state.wiringFileByPath?.get(relFile)) : null));
    const symCount = previewNode
        ? isFileNodeKind(previewNode.kind)
            ? (state.fileSymbols.get(previewNode.path) ?? []).length
            : 1
        : 0;
    el.inspFocusSymbols.classList.toggle("hidden", !previewNode || symCount === 0);
    el.inspControlsRow?.classList.toggle("hidden", state.activeTab === VIEWER_TABS.TREEMAP);
    return previewNode;
}

export function openInspector(id, pushHistory = true, scrollOutline = true) {
    const changed = state.selectedId !== id;
    const wasHidden = el.inspector.classList.contains("hidden");
    if (changed) {
        clearShortestPath();
        expandedEdgeSections.clear();
        el.inspTracePicker?.classList.add("hidden");
        state.focusedIssue = null;
    }
    state.selectedId = id;
    const wNode = state.wiringById.get(id),
        cNode = state.nodeById.get(id)?.raw,
        node = wNode ?? cNode;
    if (!node) {
        setInspectorOpenState(false);
        syncOutlineSelection(null, false);
        requestDraw();
        return;
    }
    setInspectorOpenState(true);
    if (wasHidden && state.activeTab !== VIEWER_TABS.TREEMAP) ensureNodeComfortableInView(state.nodeById.get(id));
    if (changed) {
        if (el.inspector) el.inspector.scrollTop = 0;
        triggerSelectionAnimation(id);
    }
    syncOutlineSelection(id, scrollOutline);

    const isMissing = Boolean(node.isMissing || node.kind === "missing");
    const relFile = syncInspectorHeader(id, wNode, cNode, node, isMissing);
    const previewNode = syncInspectorActions(wNode, cNode, relFile, isMissing);
    renderPathBox();
    if (previewNode) {
        if (changed) renderSourceStatus(id, "Loading source…", false);
        void fetchAndRenderSource(previewNode, null, false, id);
    } else hideAndClear(el.inspSourceBox);
    el.inspSections.innerHTML = (
        isMissing
            ? buildMissingInspectorSections(cNode ?? node, id)
            : wNode
              ? buildWiringInspectorSections(wNode)
              : cNode
                ? buildContextInspectorSections(cNode, id)
                : []
    ).join("");
    syncUrlHash(pushHistory);
    requestDraw();
}

export function focusInSymbolsView(targetId) {
    if (!targetId) return;
    const wNode = state.wiringById.get(targetId);
    if (wNode && !matchesScope(wNode.path)) {
        state.scopeFilter = "";
        if (el.scopeSelect) el.scopeSelect.value = "";
    }
    state.legendFilter = null;
    if (state.activeTab !== VIEWER_TABS.SYMBOLS) viewActions.setActiveTab(VIEWER_TABS.SYMBOLS, false);
    const clusterNodes = isFileNodeKind(wNode?.kind)
        ? (state.fileSymbols.get(wNode.path) ?? []).map((s) => state.nodeById.get(s.id)).filter(Boolean)
        : [targetId, ...(state.adjIn.get(targetId) ?? []), ...(state.adjOut.get(targetId) ?? [])]
              .map((id) => state.nodeById.get(id))
              .filter(Boolean);
    openInspector(targetId, true);
    if (clusterNodes.length === 1) centerOnNode(clusterNodes[0]);
    else if (clusterNodes.length > 1) fitNodesToScreen(clusterNodes, 1.55);
}

function renderEdgesHud() {
    const isFiles = state.activeTab === VIEWER_TABS.FILES,
        brokenCount = state.brokenEdgeCount ?? 0;
    if (el.hudBrokenSlot) {
        el.hudBrokenSlot.innerHTML =
            isFiles && brokenCount > 0
                ? `<button type="button" class="legend-item broken-chip${state.highlightBroken ? " active" : ""}" data-broken-toggle="1" title="Highlight broken file links (${brokenCount})">Broken (${brokenCount})</button>`
                : "";
    }
    if (el.hudEdgesWrap) {
        el.hudEdgesWrap.classList.toggle("hidden", !isFiles);
        if (!isFiles && el.hudEdgesPopover && !el.hudEdgesPopover.classList.contains("hidden")) {
            el.hudEdgesPopover.classList.add("hidden");
            el.hudEdgesToggle?.setAttribute("aria-expanded", "false");
        }
    }
    if (!el.hudEdges || !isFiles) return;
    const counts = state.edgeCategoryCounts ?? {},
        filter = state.edgeKindFilter ?? {};
    const rows = EDGE_CATEGORIES.map((cat) => {
        const enabled = filter[cat.key] !== false;
        return `<button type="button" class="hud-edge-row${enabled ? "" : " is-off"}" data-edge-cat="${escapeHtml(cat.key)}" aria-pressed="${enabled}"><span class="hud-edge-left"><span class="hud-edge-swatch${cat.key === "broken" ? " is-dashed" : ""}" style="border-top-color:var(${cat.cssVar})"></span><span>${escapeHtml(cat.label)}</span></span><span class="hud-edge-count">${(counts[cat.key] ?? 0).toLocaleString()}</span></button>`;
    }).join("");
    const orph = Boolean(state.hideOrphans),
        colorBy = state.fileColorBy === "kind" ? "kind" : "dir";
    el.hudEdges.innerHTML =
        `<div class="hud-edge-list">${rows}</div><div class="hud-edges-divider"></div>` +
        `<button type="button" class="hud-edges-toggle-btn${orph ? " active" : ""}" data-toggle-orphans="1" aria-pressed="${orph}"><span>Hide orphans</span><span>${orph ? "On" : "Off"}</span></button>` +
        `<div class="hud-edges-option"><span>Color by</span><div class="hud-color-segmented" role="group" aria-label="Color files by">` +
        `<button type="button" class="hud-color-seg-btn${colorBy === "dir" ? " active" : ""}" data-color-by="dir" aria-pressed="${colorBy === "dir"}">Directory</button>` +
        `<button type="button" class="hud-color-seg-btn${colorBy === "kind" ? " active" : ""}" data-color-by="kind" aria-pressed="${colorBy === "kind"}">File kind</button></div></div>`;
}

export function renderLegend() {
    renderEdgesHud();
    const cycles = state.cycleEdgeKeys.size,
        hasKinds = state.legend.length > 0;
    if (el.hudCyclesSlot) {
        el.hudCyclesSlot.innerHTML =
            cycles > 0
                ? `<button type="button" class="legend-item cycle-chip${state.highlightCycles ? " active" : ""}" data-cycle-toggle="1" title="Highlight circular dependencies (${cycles} cyclic edge${cycles === 1 ? "" : "s"})">⟳ ${cycles} cycle${cycles === 1 ? "" : "s"}</button>`
                : "";
    }
    if (el.hudActiveFilter) {
        const active = state.legendFilter ? state.legend.find((it) => it.key === state.legendFilter) : null;
        if (active) {
            el.hudActiveFilter.innerHTML = `<span class="legend-dot" style="background:${escapeHtml(resolveThemeAccentColor(active.color))}"></span>${escapeHtml(active.label)} ×`;
            el.hudActiveFilter.title = "Click to clear kind filter";
            el.hudActiveFilter.classList.remove("hidden");
        } else hideAndClear(el.hudActiveFilter);
    }
    el.hudLegendToggle?.closest(".hud-legend-wrap")?.classList.toggle("hidden", !hasKinds);
    if (el.hudLegend) {
        const overflow = Math.max(0, (state.legendTotal ?? state.legend.length) - state.legend.length);
        el.hudLegend.innerHTML = hasKinds
            ? state.legend
                  .map((it) => {
                      const cls = state.legendFilter === it.key ? " active" : state.legendFilter ? " dimmed" : "";
                      return `<button type="button" class="legend-item${cls}" data-legend-key="${escapeHtml(it.key)}" title="Click to filter by ${escapeHtml(it.label)}"><span class="legend-dot" style="background:${escapeHtml(resolveThemeAccentColor(it.color))}"></span>${escapeHtml(it.label)}</button>`;
                  })
                  .join("") +
              (overflow > 0
                  ? `<span class="hud-legend-more" title="Use the directory dropdown to filter all ${state.legendTotal} groups">+${overflow} more</span>`
                  : "")
            : "";
    }
}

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
        history[push ? "pushState" : "replaceState"](null, "", nextHash);
        return true;
    } catch (err) {
        if (err?.name !== "SecurityError") console.warn?.("[plexer-viz] history update skipped:", err?.message || err);
        return false;
    }
}

function resolveValidUrlTargetTab(tab) {
    const norm = tab ? normalizeTabName(tab) : null;
    if (!norm || !VALID_URL_TABS.has(norm)) return null;
    const btn = el.tabs.querySelector(`[data-tab="${norm}"]`);
    return btn && !btn.classList.contains("hidden") ? norm : null;
}

function resetUrlHashState() {
    const had = Boolean(state.scopeFilter || state.search);
    state.scopeFilter = state.search = "";
    if (el.scopeSelect) el.scopeSelect.value = "";
    if (el.searchInput) el.searchInput.value = "";
    closeInspector(false);
    if (had) viewActions.rebuildActiveView(true);
    else updateSearchMatches();
}

export function applyUrlHash(fromPopstate = false, opts = {}) {
    const params = new URLSearchParams(location.search.replace(/^\?/, ""));
    for (const [k, v] of new URLSearchParams(location.hash.replace(/^#/, ""))) params.set(k, v);
    if (!["tab", "node", "scope", "q"].some((k) => params.has(k))) {
        if (!fromPopstate) return false;
        state.suppressHistory = true;
        try {
            resetUrlHashState();
        } finally {
            state.suppressHistory = false;
        }
        return true;
    }
    const tab = params.get("tab"),
        node = params.get("node"),
        scope = params.get("scope") ?? "",
        q = params.get("q") ?? "";
    const prevTab = state.activeTab,
        prevScope = state.scopeFilter,
        prevSearch = state.search;
    state.suppressHistory = true;
    try {
        state.scopeFilter = scope;
        if (el.scopeSelect) el.scopeSelect.value = scope;
        state.search = q;
        if (el.searchInput) el.searchInput.value = q;
        const validTab =
            resolveValidUrlTargetTab(tab) ??
            (!state.hasInitialLoad ? resolveValidUrlTargetTab(opts?.defaultTab) : null);
        if (tab === "outline") toggleOutlineSidebar(true);
        if (validTab && (!state.hasInitialLoad || validTab !== prevTab)) viewActions.setActiveTab(validTab, false);
        else if (!state.hasInitialLoad || prevScope !== scope) viewActions.rebuildActiveView(true);
        if (state.activeTab === VIEWER_TABS.TREEMAP) setTreemapSearchQuery(q);
        else if (q !== prevSearch) updateSearchMatches();
        if (node && (state.wiringById.has(node) || state.nodeById.has(node))) {
            openInspector(node, false);
            if (state.activeTab !== VIEWER_TABS.TREEMAP && state.nodeById.has(node))
                centerOnNode(state.nodeById.get(node), true);
        } else closeInspector(false);
    } finally {
        state.suppressHistory = false;
    }
    return true;
}

function resolveJumpTargetTab(id, target) {
    if (!target) return null;
    const canFiles = !el.tabFiles?.classList.contains("hidden"),
        canSyms = !el.tabSymbols?.classList.contains("hidden");
    const isFile = isFileNodeKind(target.kind);
    if (state.activeTab === VIEWER_TABS.CONTEXT && !state.nodeById.has(id)) {
        return isFile
            ? canFiles
                ? VIEWER_TABS.FILES
                : canSyms
                  ? VIEWER_TABS.SYMBOLS
                  : null
            : canSyms
              ? VIEWER_TABS.SYMBOLS
              : canFiles
                ? VIEWER_TABS.FILES
                : null;
    }
    return state.activeTab === VIEWER_TABS.FILES && !isFile && canSyms ? VIEWER_TABS.SYMBOLS : null;
}

export function jumpToNodeId(id, scrollOutline = true) {
    if (!id || (!state.wiringById.has(id) && !state.nodeById.has(id))) return;
    const target = state.wiringById.get(id);
    let filterReset = false;
    if (target && !matchesScope(target.path)) {
        state.scopeFilter = "";
        if (el.scopeSelect) el.scopeSelect.value = "";
        filterReset = true;
    }
    if (state.legendFilter) {
        state.legendFilter = null;
        filterReset = true;
    }
    const nextTab = resolveJumpTargetTab(id, target);
    if (nextTab) viewActions.setActiveTab(nextTab, false);
    else if (state.activeTab === VIEWER_TABS.SYMBOLS && isFileNodeKind(target?.kind) && !state.nodeById.has(id)) {
        if (filterReset) viewActions.rebuildActiveView(false);
        openInspector(id, true, scrollOutline);
        const syms = (state.fileSymbols.get(target.path) ?? []).map((s) => state.nodeById.get(s.id)).filter(Boolean);
        if (syms.length) fitNodesToScreen(syms, 1.65, true);
        return;
    } else if (filterReset) viewActions.rebuildActiveView(false);
    openInspector(id, true, scrollOutline);
    if (state.activeTab !== VIEWER_TABS.TREEMAP && state.nodeById.has(id)) centerOnNode(state.nodeById.get(id), true);
}
