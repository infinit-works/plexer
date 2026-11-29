/**
 * Network transport, compact columnar `plexer-cg-v2` decoder, graph indexing,
 * and live SSE incremental delta client.
 */
import { el, sidecarState, state, dirGroupOf, colorForDir, escapeHtml } from "./state.js";

export function buildApiUrl(path) {
  if (!sidecarState.active) return path;
  const sep = path.includes("?") ? "&" : "?";
  const params = new URLSearchParams();
  if (sidecarState.pinnedWs) params.set("ws", sidecarState.pinnedWs);
  else if (sidecarState.workspaces[0]) params.set("fallback_ws", sidecarState.workspaces[0]);
  if (window.sidecar?.conversationId) params.set("sid", window.sidecar.conversationId);
  const qs = params.toString();
  return qs ? `${path}${sep}${qs}` : path;
}

export function apiFetch(path) {
  const url = buildApiUrl(path);
  return sidecarState.active && window.sidecar?.fetch ? window.sidecar.fetch(url) : fetch(url);
}

/**
 * Decode compact columnar `plexer-cg-v2` payload into standard `{ meta, nodes, edges }` shape.
 * Passes through legacy `{ nodes: [...], edges: [...] }` graphs untouched.
 */
function decodeCompactNodesColumnar(nc, paths, kinds) {
  const n = Number(nc.n ?? 0);
  const ids = nc.id ?? [], pathIdx = nc.pathIdx ?? [], kindIdx = nc.kindIdx ?? [], names = nc.name ?? [], spans = nc.span ?? [];
  const sigs = nc.sig ?? null, sums = nc.sum ?? null, exps = nc.exp ?? null, chars = nc.chars ?? null, extras = nc.extra ?? null;
  const nodes = new Array(n);
  for (let i = 0; i < n; i++) {
    const pIdx = pathIdx[i];
    const node = {
      id: ids[i] ?? "", kind: kinds[kindIdx[i]] ?? "symbol", name: names[i] ?? "",
      path: pIdx >= 0 ? paths[pIdx] : "", span: spans[i] ?? "", exported: exps ? Boolean(exps[i]) : false,
    };
    if (sigs?.[i]) node.signature = sigs[i];
    if (sums?.[i]) node.summary = sums[i];
    if (chars?.[i]) node.chars = chars[i];
    const ex = extras?.[i];
    if (ex) for (const k in ex) if (Object.hasOwn(ex, k)) node[k] = ex[k];
    nodes[i] = node;
  }
  return nodes;
}

function decodeCompactEdgesColumnar(ec, ids, rels, confs) {
  const m = Number(ec.m ?? 0);
  const srcArr = ec.src ?? [], tgtArr = ec.tgt ?? [], relIdx = ec.relIdx ?? [], confIdx = ec.confIdx ?? [];
  const extSrc = ec.extSrc ?? null, extTgt = ec.extTgt ?? null, typeOnly = ec.typeOnly ?? null, sites = ec.sites ?? null;
  const edges = new Array(m);
  for (let i = 0; i < m; i++) {
    const sIdx = srcArr[i], tIdx = tgtArr[i];
    const edge = {
      source: sIdx >= 0 ? ids[sIdx] : (extSrc?.[i] ?? ""),
      target: tIdx >= 0 ? ids[tIdx] : (extTgt?.[i] ?? ""),
      relation: rels[relIdx[i]] ?? "calls",
      confidence: confs[confIdx[i]] ?? "extracted",
    };
    if (typeOnly?.[i]) edge.typeOnly = true;
    if (sites?.[i]) edge.sites = sites[i];
    edges[i] = edge;
  }
  return edges;
}

export function decodeCompactCodeGraph(raw) {
  if (!raw || raw.format !== "plexer-cg-v2" || Array.isArray(raw.nodes)) return raw;
  const nc = raw.nodes ?? {};
  const ec = raw.edges ?? {};
  return {
    meta: raw.meta ?? {},
    nodes: decodeCompactNodesColumnar(nc, raw.paths ?? [], raw.kinds ?? []),
    edges: decodeCompactEdgesColumnar(ec, nc.id ?? [], raw.rels ?? [], raw.confs ?? []),
  };
}

export function indexWiringGraph(rawCodeGraph) {
  const codeGraph = decodeCompactCodeGraph(rawCodeGraph);
  if (codeGraph && codeGraph !== rawCodeGraph && state.codeGraph === rawCodeGraph) {
    state.codeGraph = codeGraph;
  }
  state.wiringById.clear();
  state.wiringIn.clear();
  state.wiringOut.clear();
  state.fileSymbols.clear();
  state.dirColorMap.clear();
  if (!codeGraph?.nodes) return;

  const dirs = new Set();
  for (const n of codeGraph.nodes) {
    state.wiringById.set(n.id, n);
    dirs.add(dirGroupOf(n.path));
    if (n.kind !== "file") {
      const list = state.fileSymbols.get(n.path) ?? [];
      list.push(n);
      state.fileSymbols.set(n.path, list);
    }
  }
  for (const d of [...dirs].sort()) colorForDir(d);

  for (const e of codeGraph.edges ?? []) {
    const outList = state.wiringOut.get(e.source) ?? [];
    outList.push(e);
    state.wiringOut.set(e.source, outList);

    const inList = state.wiringIn.get(e.target) ?? [];
    inList.push(e);
    state.wiringIn.set(e.target, inList);
  }

  const sortedDirs = [...dirs].filter((d) => d !== "(root)").sort();
  if (sortedDirs.length > 1) {
    const prevScope = state.scopeFilter;
    el.scopeSelect.innerHTML =
      `<option value="">All directories (${sortedDirs.length})</option>` +
      sortedDirs.map((d) => `<option value="${escapeHtml(d)}">${escapeHtml(d)}/</option>`).join("");
    if (prevScope && sortedDirs.includes(prevScope)) {
      el.scopeSelect.value = prevScope;
    } else {
      state.scopeFilter = "";
      el.scopeSelect.value = "";
    }
    el.scopeSelect.classList.remove("hidden");
  } else {
    state.scopeFilter = "";
    el.scopeSelect.classList.add("hidden");
  }
}

/**
 * Patch `state.codeGraph` in place from an SSE incremental delta event without re-fetching.
 */
function applyCodeGraphEdgeDelta(cg, delta, removedIds) {
  const removedEdgeKeys = new Set((delta.removedEdges ?? []).map((e) => `${e.source}\0${e.relation ?? ""}\0${e.target}`));
  if (removedEdgeKeys.size > 0 || removedIds.size > 0) {
    const nextEdges = [];
    for (const e of cg.edges ?? []) {
      if (removedIds.has(e.source) || removedIds.has(e.target)) continue;
      if (removedEdgeKeys.has(`${e.source}\0${e.relation ?? ""}\0${e.target}`)) continue;
      nextEdges.push(e);
    }
    for (const e of delta.addedEdges ?? []) nextEdges.push(e);
    cg.edges = nextEdges;
  } else if (Array.isArray(delta.addedEdges) && delta.addedEdges.length > 0) {
    cg.edges = [...(cg.edges ?? []), ...delta.addedEdges];
  }
}

export function applyCodeGraphDelta(delta) {
  if (!delta || !state.codeGraph) return false;
  const cg = state.codeGraph;
  const removedIds = new Set(delta.removedNodeIds ?? []);
  const updatedById = new Map((delta.updatedNodes ?? []).map((n) => [n.id, n]));
  if (removedIds.size > 0 || updatedById.size > 0) {
    const nextNodes = [];
    for (const n of cg.nodes ?? []) {
      if (!removedIds.has(n.id)) nextNodes.push(updatedById.get(n.id) ?? n);
    }
    for (const n of delta.addedNodes ?? []) if (!updatedById.has(n.id)) nextNodes.push(n);
    cg.nodes = nextNodes;
  } else if (Array.isArray(delta.addedNodes) && delta.addedNodes.length > 0) {
    cg.nodes = [...(cg.nodes ?? []), ...delta.addedNodes];
  }
  applyCodeGraphEdgeDelta(cg, delta, removedIds);
  indexWiringGraph(cg);
  state.outlineCachedGraph = null;
  state.outlineCachedNodes = null;
  state.lastOutlineKey = "";
  return true;
}

export async function fetchOrReadEmbeddedGraphs() {
  if (window.__PLEXER_DATA__) {
    state.contextGraph = window.__PLEXER_DATA__.contextGraph ?? null;
    state.codeGraph = decodeCompactCodeGraph(window.__PLEXER_DATA__.codeGraph ?? null);
    state.health = window.__PLEXER_DATA__.health ?? null;
    state.treemapData = window.__PLEXER_DATA__.treemapData ?? null;
    return;
  }
  const [ctxRes, codeRes, healthRes] = await Promise.all([
    apiFetch("/api/context-graph").then((r) => (r.ok ? r.json() : null)).catch(() => null),
    apiFetch("/api/code-graph").then((r) => (r.ok ? r.json() : null)).catch(() => null),
    apiFetch("/api/health").then((r) => (r.ok ? r.json() : null)).catch(() => null),
  ]);
  state.contextGraph = ctxRes;
  state.codeGraph = decodeCompactCodeGraph(codeRes);
  state.health = healthRes;
}

export function connectSseUpdates(onDelta, onFullReload) {
  if (window.__PLEXER_DATA__ || sidecarState.active || typeof EventSource === "undefined") {
    return null;
  }
  const es = new EventSource("/events");
  es.addEventListener("delta", (ev) => {
    try {
      const payload = JSON.parse(ev.data);
      onDelta(payload);
    } catch {
      onFullReload();
    }
  });
  es.addEventListener("message", () => onFullReload());
  const closeEs = () => {
    try { es.close(); } catch { /* ignore */ }
  };
  window.addEventListener("beforeunload", closeEs);
  window.addEventListener("pagehide", closeEs);
  return es;
}
