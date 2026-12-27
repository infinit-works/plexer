/**
 * Network transport, compact columnar `plexer-cg-v2` decoder, graph indexing, and live SSE delta client.
 */
import { el, sidecarState, state, isFileNodeKind, dirGroupOf, colorForDir, escapeHtml } from "./state.js";

let activeFetchController = null;
let graphFetchSeq = 0;

function buildApiUrl(path) {
    if (!sidecarState.active) return path;
    const [base, existingQs = ""] = String(path).split("?");
    const params = new URLSearchParams(existingQs);
    if (!params.has("ws") && !params.has("fallback_ws")) {
        if (sidecarState.pinnedWs) params.set("ws", sidecarState.pinnedWs);
        else if (sidecarState.workspaces[0]) params.set("fallback_ws", sidecarState.workspaces[0]);
    }
    if (!params.has("sid") && window.sidecar?.conversationId) params.set("sid", window.sidecar.conversationId);
    const qs = params.toString();
    return qs ? `${base}?${qs}` : base;
}

export function apiFetch(path, init) {
    const url = buildApiUrl(path);
    return sidecarState.active && window.sidecar?.fetch ? window.sidecar.fetch(url, init) : fetch(url, init);
}

function decodeCompactNodesColumnar(nc, paths, kinds) {
    const n = Number(nc.n ?? 0);
    const { id: ids = [], pathIdx = [], kindIdx = [], name: names = [], span: spans = [] } = nc;
    const { sig: sigs = null, sum: sums = null, exp: exps = null, chars = null, extra: extras = null } = nc;
    const nodes = new Array(n);
    for (let i = 0; i < n; i++) {
        const pIdx = pathIdx[i];
        const node = {
            id: ids[i] ?? "",
            kind: kinds[kindIdx[i]] ?? "symbol",
            name: names[i] ?? "",
            path: pIdx >= 0 && pIdx < paths.length ? paths[pIdx] : "",
            span: spans[i] ?? "",
            exported: Boolean(exps?.[i]),
        };
        if (sigs?.[i]) node.signature = sigs[i];
        if (sums?.[i]) node.summary = sums[i];
        if (chars?.[i]) node.chars = chars[i];
        if (extras?.[i]) Object.assign(node, extras[i]);
        nodes[i] = node;
    }
    return nodes;
}

function decodeCompactEdgesColumnar(ec, ids, rels, confs) {
    const m = Number(ec.m ?? 0);
    const { src: srcArr = [], tgt: tgtArr = [], relIdx = [], confIdx = [], extSrc = null, extTgt = null } = ec;
    const edges = new Array(m);
    for (let i = 0; i < m; i++) {
        const sIdx = srcArr[i],
            tIdx = tgtArr[i];
        const edge = {
            source: sIdx >= 0 && sIdx < ids.length ? ids[sIdx] : (extSrc?.[i] ?? ""),
            target: tIdx >= 0 && tIdx < ids.length ? ids[tIdx] : (extTgt?.[i] ?? ""),
            relation: rels[relIdx[i]] ?? "calls",
            confidence: confs[confIdx[i]] ?? "extracted",
        };
        if (ec.typeOnly?.[i]) edge.typeOnly = true;
        if (ec.sites?.[i]) edge.sites = ec.sites[i];
        if (ec.broken?.[i]) edge.broken = true;
        if (ec.meta?.[i]) Object.assign(edge, ec.meta[i]);
        edges[i] = edge;
    }
    return edges;
}

export function decodeCompactCodeGraph(raw) {
    if (!raw || raw.format !== "plexer-cg-v2" || Array.isArray(raw.nodes)) return raw;
    const nc = raw.nodes ?? {},
        ec = raw.edges ?? {};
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
    const prev = state.scopeFilter;
    const opts = [`<option value="">All directories (${totalScopes})</option>`];
    if (hasRoot) opts.push(`<option value="(root)">(root)</option>`);
    for (const d of sortedDirs) opts.push(`<option value="${escapeHtml(d)}">${escapeHtml(d)}/</option>`);
    el.scopeSelect.innerHTML = opts.join("");
    const valid = prev && (prev === "(root)" ? hasRoot : sortedDirs.includes(prev));
    state.scopeFilter = valid ? prev : "";
    el.scopeSelect.value = state.scopeFilter;
    el.scopeSelect.classList.remove("hidden");
}

function pushMapList(map, key, val) {
    let list = map.get(key);
    if (!list) {
        list = [];
        map.set(key, list);
    }
    list.push(val);
}

export function indexWiringGraph(rawCodeGraph, preserveColors = false) {
    const codeGraph = decodeCompactCodeGraph(rawCodeGraph);
    if (codeGraph && codeGraph !== rawCodeGraph && state.codeGraph === rawCodeGraph) state.codeGraph = codeGraph;
    state.wiringById.clear();
    state.wiringFileByPath.clear();
    state.wiringIn.clear();
    state.wiringOut.clear();
    state.fileSymbols.clear();
    if (!preserveColors) state.dirColorMap.clear();
    if (!codeGraph?.nodes) {
        el.scopeSelect?.classList.add("hidden");
        return;
    }

    const dirs = new Set();
    for (const n of codeGraph.nodes) {
        state.wiringById.set(n.id, n);
        dirs.add(dirGroupOf(n.path));
        if (isFileNodeKind(n.kind)) {
            if (n.path && !state.wiringFileByPath.has(n.path)) state.wiringFileByPath.set(n.path, n);
        } else pushMapList(state.fileSymbols, n.path, n);
    }
    for (const d of [...dirs].sort()) colorForDir(d);
    for (const e of codeGraph.edges ?? []) {
        pushMapList(state.wiringOut, e.source, e);
        pushMapList(state.wiringIn, e.target, e);
    }
    syncScopeSelectOptions(dirs);
}

const deltaEdgeKey = (e) => `${e.source}\0${e.relation ?? ""}\0${e.target}\0${e.broken ? 1 : 0}\0${e.rawRef ?? ""}`;

export function applyCodeGraphDelta(delta) {
    if (!delta || !state.codeGraph) return false;
    const cg = state.codeGraph;
    const removedIds = new Set(delta.removedNodeIds ?? []);
    const updatedById = new Map((delta.updatedNodes ?? []).map((n) => [n.id, n]));
    const seenIds = new Set(),
        nextNodes = [];
    for (const n of cg.nodes ?? []) {
        if (!removedIds.has(n.id)) {
            seenIds.add(n.id);
            nextNodes.push(updatedById.get(n.id) ?? n);
        }
    }
    for (const n of delta.addedNodes ?? []) {
        if (!seenIds.has(n.id)) {
            seenIds.add(n.id);
            nextNodes.push(n);
        }
    }
    cg.nodes = nextNodes;

    const removedEdgeKeys = new Set((delta.removedEdges ?? []).map(deltaEdgeKey));
    const seenEdges = new Set(),
        nextEdges = [];
    for (const e of cg.edges ?? []) {
        if (removedIds.has(e.source) || removedIds.has(e.target)) continue;
        const key = deltaEdgeKey(e);
        if (!removedEdgeKeys.has(key)) {
            seenEdges.add(key);
            nextEdges.push(e);
        }
    }
    for (const e of delta.addedEdges ?? []) {
        const key = deltaEdgeKey(e);
        if (!seenEdges.has(key)) {
            seenEdges.add(key);
            nextEdges.push(e);
        }
    }
    cg.edges = nextEdges;
    indexWiringGraph(cg, true);
    state.outlineCachedGraph = null;
    state.lastOutlineKey = "";
    return true;
}

export async function fetchOrReadEmbeddedGraphs() {
    if (window.__PLEXER_DATA__) {
        state.loadError = null;
        state.contextGraph = window.__PLEXER_DATA__.contextGraph ?? null;
        state.codeGraph = decodeCompactCodeGraph(window.__PLEXER_DATA__.codeGraph ?? null);
        state.health = window.__PLEXER_DATA__.health ?? null;
        const tmTree = window.__PLEXER_DATA__.treemapData?.tree;
        const byFile = state.health?.by_file;
        if (tmTree && byFile) {
            const hydrate = (node) => {
                if (!node || typeof node !== "object") return;
                if (
                    node.kind === "file" &&
                    node.issuesRef &&
                    !node.issues &&
                    node.path &&
                    Object.hasOwn(byFile, node.path)
                ) {
                    node.issues = byFile[node.path]?.issues ?? [];
                    delete node.issuesRef;
                } else if (Array.isArray(node.children)) {
                    for (const ch of node.children) hydrate(ch);
                }
            };
            hydrate(tmTree);
        }
        return true;
    }
    const reqId = ++graphFetchSeq;
    try {
        activeFetchController?.abort();
    } catch {
        /* ignore */
    }
    const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
    activeFetchController = controller;
    const init = controller ? { signal: controller.signal } : undefined;

    let codeError = null;
    const fetchJsonSafe = async (path, trackErr = false) => {
        try {
            const r = await apiFetch(path, init);
            if (r?.ok) return await r.json();
            if (trackErr && r && r.status !== 404) {
                const j = await r.json().catch(() => null);
                codeError = j?.error ? `${j.error} (HTTP ${r.status})` : `HTTP ${r.status}`;
            }
            return null;
        } catch (err) {
            if (err?.name === "AbortError") throw err;
            if (trackErr) codeError = "Unable to reach plexer viz server";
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
    if (window.__PLEXER_DATA__ || sidecarState.active || typeof EventSource === "undefined") return null;
    let es = null,
        retryTimer = 0,
        retryDelay = 1000,
        hadDisconnect = false,
        closed = false;
    const disconnectEs = () => {
        const prev = es;
        es = null;
        prev?.close?.();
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
                onDelta(JSON.parse(ev.data));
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
