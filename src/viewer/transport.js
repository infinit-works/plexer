/**
 * Network transport, compact columnar `plexer-cg-v2` decoder, graph indexing,
 * and resilient live SSE incremental delta client.
 */
import { el, sidecarState, state, isFileNodeKind, dirGroupOf, colorForDir, escapeHtml } from "./state.js";

let activeFetchController = null;
let graphFetchSeq = 0;

export function buildApiUrl(path) {
  if (!sidecarState.active) return path;
  const [base, existingQs = ""] = String(path).split("?");
  const params = new URLSearchParams(existingQs);
  if (!params.has("ws") && !params.has("fallback_ws")) {
    if (sidecarState.pinnedWs) params.set("ws", sidecarState.pinnedWs);
    else if (sidecarState.workspaces[0]) params.set("fallback_ws", sidecarState.workspaces[0]);
  }
  if (!params.has("sid") && window.sidecar?.conversationId) {
    params.set("sid", window.sidecar.conversationId);
  }
  const qs = params.toString();
  return qs ? `${base}?${qs}` : base;
}

export function apiFetch(path, init) {
  const url = buildApiUrl(path);
  return sidecarState.active && window.sidecar?.fetch ? window.sidecar.fetch(url, init) : fetch(url, init);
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
      id: ids[i] ?? "",
      kind: kinds[kindIdx[i]] ?? "symbol",
      name: names[i] ?? "",
      path: pIdx >= 0 && pIdx < paths.length ? paths[pIdx] : "",
      span: spans[i] ?? "",
      exported: exps ? Boolean(exps[i]) : false,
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

function attachCompactEdgeOptionalFields(edge, i, ec) {
  if (ec.typeOnly?.[i]) edge.typeOnly = true;
  if (ec.sites?.[i]) edge.sites = ec.sites[i];
  if (ec.broken?.[i]) edge.broken = true;
  const em = ec.meta?.[i];
  if (!em) return;
  if (em.rawRef !== undefined) edge.rawRef = em.rawRef;
  if (em.refKind !== undefined) edge.refKind = em.refKind;
  if (em.reason !== undefined) edge.reason = em.reason;
}

function decodeCompactEdgesColumnar(ec, ids, rels, confs) {
  const m = Number(ec.m ?? 0);
  const srcArr = ec.src ?? [], tgtArr = ec.tgt ?? [], relIdx = ec.relIdx ?? [], confIdx = ec.confIdx ?? [];
  const extSrc = ec.extSrc ?? null, extTgt = ec.extTgt ?? null;
  const edges = new Array(m);
  for (let i = 0; i < m; i++) {
    const sIdx = srcArr[i], tIdx = tgtArr[i];
    const edge = {
      source: sIdx >= 0 && sIdx < ids.length ? ids[sIdx] : (extSrc?.[i] ?? ""),
      target: tIdx >= 0 && tIdx < ids.length ? ids[tIdx] : (extTgt?.[i] ?? ""),
      relation: rels[relIdx[i]] ?? "calls",
      confidence: confs[confIdx[i]] ?? "extracted",
    };
    attachCompactEdgeOptionalFields(edge, i, ec);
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

function syncScopeSelectOptions(dirs) {
  if (!el.scopeSelect) return;
  const hasRoot = dirs.has("(root)");
  const sortedDirs = [...dirs].filter((d) => d !== "(root)").sort();
  const totalScopes = sortedDirs.length + (hasRoot ? 1 : 0);
  if (totalScopes <= 1) {
    state.scopeFilter = "";
    el.scopeSelect.classList.add("hidden");
    return;
  }
  const prevScope = state.scopeFilter;
  const optList = [`<option value="">All directories (${totalScopes})</option>`];
  if (hasRoot) optList.push(`<option value="(root)">(root)</option>`);
  for (const d of sortedDirs) optList.push(`<option value="${escapeHtml(d)}">${escapeHtml(d)}/</option>`);
  el.scopeSelect.innerHTML = optList.join("");
  if (prevScope && (prevScope === "(root)" ? hasRoot : sortedDirs.includes(prevScope))) {
    el.scopeSelect.value = prevScope;
  } else {
    state.scopeFilter = "";
    el.scopeSelect.value = "";
  }
  el.scopeSelect.classList.remove("hidden");
}

export function indexWiringGraph(rawCodeGraph, preserveColors = false) {
  const codeGraph = decodeCompactCodeGraph(rawCodeGraph);
  if (codeGraph && codeGraph !== rawCodeGraph && state.codeGraph === rawCodeGraph) {
    state.codeGraph = codeGraph;
  }
  state.wiringById.clear();
  state.wiringFileByPath.clear();
  state.wiringIn.clear();
  state.wiringOut.clear();
  state.fileSymbols.clear();
  if (!preserveColors) state.dirColorMap.clear();
  if (!codeGraph?.nodes) {
    if (el.scopeSelect) el.scopeSelect.classList.add("hidden");
    return;
  }

  const dirs = new Set();
  for (const n of codeGraph.nodes) {
    state.wiringById.set(n.id, n);
    dirs.add(dirGroupOf(n.path));
    if (isFileNodeKind(n.kind)) {
      if (n.path && !state.wiringFileByPath.has(n.path)) state.wiringFileByPath.set(n.path, n);
    } else {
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
  syncScopeSelectOptions(dirs);
}

/**
 * Patch `state.codeGraph` in place from an SSE incremental delta event without re-fetching.
 */
function deltaEdgeIdentity(e) {
  return `${e.source}\0${e.relation ?? ""}\0${e.target}\0${e.broken ? 1 : 0}\0${e.rawRef ?? ""}`;
}

function applyCodeGraphEdgeDelta(cg, delta, removedIds) {
  const removedEdgeKeys = new Set((delta.removedEdges ?? []).map(deltaEdgeIdentity));
  const seenKeys = new Set();
  const nextEdges = [];
  for (const e of cg.edges ?? []) {
    if (removedIds.has(e.source) || removedIds.has(e.target)) continue;
    const key = deltaEdgeIdentity(e);
    if (removedEdgeKeys.has(key)) continue;
    seenKeys.add(key);
    nextEdges.push(e);
  }
  for (const e of delta.addedEdges ?? []) {
    const key = deltaEdgeIdentity(e);
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    nextEdges.push(e);
  }
  cg.edges = nextEdges;
}

export function applyCodeGraphDelta(delta) {
  if (!delta || !state.codeGraph) return false;
  const cg = state.codeGraph;
  const removedIds = new Set(delta.removedNodeIds ?? []);
  const updatedById = new Map((delta.updatedNodes ?? []).map((n) => [n.id, n]));
  const seenIds = new Set();
  const nextNodes = [];
  for (const n of cg.nodes ?? []) {
    if (removedIds.has(n.id)) continue;
    seenIds.add(n.id);
    nextNodes.push(updatedById.get(n.id) ?? n);
  }
  for (const n of delta.addedNodes ?? []) {
    if (seenIds.has(n.id)) continue;
    seenIds.add(n.id);
    nextNodes.push(n);
  }
  cg.nodes = nextNodes;
  applyCodeGraphEdgeDelta(cg, delta, removedIds);
  indexWiringGraph(cg, true);
  state.outlineCachedGraph = null;
  state.lastOutlineKey = "";
  return true;
}

function abortControllerSafe(controller) {
  if (!controller) return false;
  try {
    controller.abort();
    return true;
  } catch {
    return false;
  }
}

async function readResponseErrorMessage(res) {
  const fallback = `HTTP ${res.status}`;
  try {
    const j = await res.json();
    return j?.error ? `${j.error} (HTTP ${res.status})` : fallback;
  } catch {
    return fallback;
  }
}

export async function fetchOrReadEmbeddedGraphs() {
  if (window.__PLEXER_DATA__) {
    state.loadError = null;
    state.contextGraph = window.__PLEXER_DATA__.contextGraph ?? null;
    state.codeGraph = decodeCompactCodeGraph(window.__PLEXER_DATA__.codeGraph ?? null);
    state.health = window.__PLEXER_DATA__.health ?? null;
    return true;
  }
  const reqId = ++graphFetchSeq;
  abortControllerSafe(activeFetchController);
  const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
  activeFetchController = controller;
  const fetchInit = controller ? { signal: controller.signal } : undefined;

  let codeError = null;
  const fetchJsonSafe = async (path, trackCodeError = false) => {
    try {
      const r = await apiFetch(path, fetchInit);
      if (r?.ok) return await r.json();
      if (trackCodeError && r && r.status !== 404) {
        codeError = await readResponseErrorMessage(r);
      }
      return null;
    } catch (err) {
      if (err?.name === "AbortError") throw err;
      if (trackCodeError) codeError = "Unable to reach plexer viz server";
      return null;
    }
  };

  try {
    const [ctxRes, codeRes, healthRes] = await Promise.all([
      fetchJsonSafe("/api/context-graph"),
      fetchJsonSafe("/api/code-graph", true),
      fetchJsonSafe("/api/health"),
    ]);
    if (reqId !== graphFetchSeq) return false;
    state.loadError = codeError;
    state.contextGraph = ctxRes;
    state.codeGraph = decodeCompactCodeGraph(codeRes);
    state.health = healthRes;
    return true;
  } catch (err) {
    if (err?.name === "AbortError" || reqId !== graphFetchSeq) return false;
    state.loadError = "Unable to reach plexer viz server";
    return true;
  }
}

export function connectSseUpdates(onDelta, onFullReload, onStatus = () => {}) {
  if (window.__PLEXER_DATA__ || sidecarState.active || typeof EventSource === "undefined") {
    return null;
  }
  let es = null;
  let retryTimer = 0;
  let retryDelay = 1000;
  let hadDisconnect = false;
  let closed = false;

  const disconnectEs = () => {
    if (!es) return;
    const prev = es;
    es = null;
    if (typeof prev.close === "function") prev.close();
  };

  const openEs = () => {
    if (closed) return;
    disconnectEs();
    es = new EventSource("/events");
    es.addEventListener("open", () => {
      retryDelay = 1000;
      state.sseStatus = "connected";
      onStatus("connected");
      if (hadDisconnect) {
        hadDisconnect = false;
        onFullReload();
      }
    });
    es.addEventListener("delta", (ev) => {
      try {
        const payload = JSON.parse(ev.data);
        onDelta(payload);
      } catch {
        onFullReload();
      }
    });
    es.addEventListener("message", () => onFullReload());
    es.addEventListener("error", () => {
      if (closed) return;
      hadDisconnect = true;
      state.sseStatus = "reconnecting";
      onStatus("reconnecting");
      disconnectEs();
      clearTimeout(retryTimer);
      retryTimer = setTimeout(openEs, retryDelay);
      retryDelay = Math.min(15000, Math.round(retryDelay * 1.8));
    });
  };

  const closeEs = () => {
    closed = true;
    clearTimeout(retryTimer);
    disconnectEs();
  };

  openEs();
  window.addEventListener("beforeunload", closeEs);
  window.addEventListener("pagehide", closeEs);
  window.addEventListener("pageshow", (ev) => {
    if (ev.persisted && closed) {
      closed = false;
      retryDelay = 1000;
      openEs();
    }
  });
  return { close: closeEs };
}
