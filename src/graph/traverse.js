import { ARTIFACT_LINK_RELATIONS, WALK_RELATIONS, isArtifactNode } from "../context/symbol-query.js";
import { stripNodeOrdinals, stripOrdinals } from "../util/id.js";
import { pushMap } from "../util/paths.js";

export { stripNodeOrdinals, stripOrdinals };

export const MAX_CLOSURE_NODES = 100;

const ARTIFACT_AND_SCHEMA_RELATIONS = new Set([...ARTIFACT_LINK_RELATIONS, "schema_link"]);
const UPSTREAM_CODE_HOP_RELATIONS = new Set(["reexports", "imports"]);
const ARTIFACT_RELATION_PRIORITY = { manifest_link: 0, workflow_link: 1, schema_link: 2, asset_link: 3, doc_link: 4 };
const RELATION_PRIORITY = {
    calls: 0, interface_dispatch: 1, reexports: 2, extends: 3,
    implements: 4, references: 5, imports: 6, types: 7,
};

const toNodeIdSet = (ids) => (typeof ids === "string"
    ? new Set([ids])
    : ids && typeof ids[Symbol.iterator] === "function" ? new Set(ids) : new Set());

function collectEdgesByDirection(graph, idSet, dir, relationSet) {
    const edgeMap = dir === "in" ? graph._inEdges : graph._outEdges;
    const matched = [];
    if (edgeMap) {
        for (const id of idSet) {
            for (const e of edgeMap.get(id) ?? []) {
                if (relationSet.has(e.relation)) matched.push(e);
            }
        }
        return matched;
    }
    for (const e of graph.edges ?? []) {
        if (relationSet.has(e.relation) && idSet.has(dir === "in" ? e.target : e.source))
            matched.push(e);
    }
    return matched;
}

function collectUpstreamImporterPaths(graph, idSet, byId) {
    const seedIds = new Set(idSet);
    for (const id of idSet) {
        const p = byId.get(id)?.path;
        if (p) seedIds.add(p);
    }
    const viaPaths = new Set();
    for (const e of collectEdgesByDirection(graph, seedIds, "in", UPSTREAM_CODE_HOP_RELATIONS)) {
        const viaPath = byId.get(e.source)?.path ?? e.source;
        if (viaPath && !seedIds.has(viaPath) && !isArtifactNode(byId.get(viaPath)))
            viaPaths.add(viaPath);
    }
    return { seedIds, viaPaths: [...viaPaths].sort() };
}

function appendArtifactRecords(out, seen, edges, byId, opts, hop, via = null, excludeSources = null) {
    const includeBroken = opts.includeBroken !== false;
    for (const e of edges) {
        if ((!includeBroken && e.broken) || excludeSources?.has(e.source))
            continue;
        const key = `${e.source}\0${e.relation}\0${e.target}`;
        if (seen.has(key))
            continue;
        seen.add(key);
        out.push({
            source: e.source, target: e.target, relation: e.relation,
            sites: Array.isArray(e.sites) ? e.sites : undefined,
            rawRef: e.rawRef, refKind: e.refKind, broken: Boolean(e.broken),
            ...(e.reason ? { reason: e.reason } : {}),
            hop, ...(via ? { via } : {}),
            sourceNode: byId.get(e.source) ?? null,
            targetNode: byId.get(e.target) ?? null,
        });
    }
}

function compareArtifactLinks(a, b) {
    return (a.hop ?? 1) - (b.hop ?? 1)
        || (ARTIFACT_RELATION_PRIORITY[a.relation] ?? 9) - (ARTIFACT_RELATION_PRIORITY[b.relation] ?? 9)
        || (a.source < b.source ? -1 : a.source > b.source ? 1 : 0)
        || (a.target < b.target ? -1 : a.target > b.target ? 1 : 0)
        || (a.sites?.[0] ?? 0) - (b.sites?.[0] ?? 0);
}

export function artifactLinksForTarget(graph, nodeIds, opts = {}) {
    if (!graph)
        return [];
    const direction = opts.direction === "out" ? "out" : opts.direction === "both" ? "both" : "in";
    const idSet = toNodeIdSet(nodeIds);
    if (!idSet.size)
        return [];
    const byId = graph._byId ?? new Map((graph.nodes ?? []).map((n) => [n.id, n]));
    const relationSet = opts.includeSchema === true ? ARTIFACT_AND_SCHEMA_RELATIONS : ARTIFACT_LINK_RELATIONS;
    const seen = new Set();
    const out = [];
    const directEdges = direction === "both"
        ? [...collectEdgesByDirection(graph, idSet, "in", relationSet), ...collectEdgesByDirection(graph, idSet, "out", relationSet)]
        : collectEdgesByDirection(graph, idSet, direction, relationSet);
    appendArtifactRecords(out, seen, directEdges, byId, opts, 1);

    if (opts.transitive === true && direction !== "out") {
        const { seedIds, viaPaths } = collectUpstreamImporterPaths(graph, idSet, byId);
        for (const viaPath of viaPaths) {
            const viaTargets = new Set([viaPath]);
            for (const n of graph._nodesByPath?.get(viaPath) ?? (graph.nodes ?? []).filter((x) => x.path === viaPath))
                viaTargets.add(n.id);
            appendArtifactRecords(out, seen, collectEdgesByDirection(graph, viaTargets, "in", relationSet), byId, opts, 2, viaPath, seedIds);
        }
    }
    return out.sort(compareArtifactLinks);
}

export function collectTransitiveIncomingArtifactLinks(graph, targetIds, byId = null) {
    const targetSet = toNodeIdSet(targetIds);
    if (!graph || !targetSet.size)
        return [];
    const direct = artifactLinksForTarget(graph, targetSet, { direction: "in", includeBroken: false, transitive: true });
    if (direct.some((l) => l.hop === 2))
        return direct;
    const nodeMap = byId ?? graph._byId ?? new Map((graph.nodes ?? []).map((n) => [n.id, n]));
    const barrelIds = new Set();
    for (const e of collectEdgesByDirection(graph, targetSet, "in", UPSTREAM_CODE_HOP_RELATIONS)) {
        if (targetSet.has(e.source)) continue;
        barrelIds.add(e.source);
        const sn = nodeMap.get(e.source);
        if (sn?.path) barrelIds.add(sn.path);
    }
    if (!barrelIds.size)
        return direct;
    const seen = new Set(direct.map((l) => `${l.source}\0${l.relation}\0${l.target}`));
    const merged = [...direct];
    for (const l of artifactLinksForTarget(graph, barrelIds, { direction: "in", includeBroken: false })) {
        const key = `${l.source}\0${l.relation}\0${l.target}`;
        if (!seen.has(key)) {
            seen.add(key);
            merged.push({ ...l, hop: 2, via: l.targetNode?.path ?? l.target });
        }
    }
    return merged;
}

export function parseWalkDepth(raw, defaultDepth = 1) {
    if (raw === undefined || raw === null) return defaultDepth;
    if (raw === Number.POSITIVE_INFINITY || (typeof raw === "string" && /^(all|full|max)$/i.test(raw.trim())))
        return Number.POSITIVE_INFINITY;
    const d = Number(raw);
    return Number.isFinite(d) && d >= 1 ? Math.floor(d) : Number.NaN;
}

function walkAdjacency(graph, direction) {
    const prop = direction === "in" ? "_walkAdjIn" : "_walkAdjOut";
    if (graph[prop]) return graph[prop];
    const adj = new Map();
    for (const e of graph.edges) {
        if (!WALK_RELATIONS.has(e.relation)) continue;
        pushMap(adj, direction === "in" ? e.target : e.source, {
            other: direction === "in" ? e.source : e.target,
            relation: e.relation,
        });
    }
    Object.defineProperty(graph, prop, { value: adj, enumerable: false, configurable: true });
    return adj;
}

function expandImpactFrontierStep(frontier, depth, ctx) {
    const { byId, seedById, edgeMap, adj, direction, visited, hits, cap } = ctx;
    const next = [];
    const addedAtDepth = new Map();
    for (const current of frontier) {
        const viaNode = byId.get(current) ?? seedById.get(current) ?? null;
        for (const entry of edgeMap ? (edgeMap.get(current) ?? []) : (adj.get(current) ?? [])) {
            const relation = entry.relation;
            if (edgeMap && !WALK_RELATIONS.has(relation)) continue;
            const other = edgeMap ? (direction === "in" ? entry.source : entry.target) : entry.other;
            if (visited.has(other)) {
                const idx = addedAtDepth.get(other);
                if (idx !== undefined && (RELATION_PRIORITY[relation] ?? 8) < (RELATION_PRIORITY[hits[idx].relation] ?? 8)) {
                    hits[idx].relation = relation;
                    if (viaNode) hits[idx].via = viaNode;
                }
                continue;
            }
            if (hits.length >= cap)
                return { next, truncated: true };
            visited.add(other);
            addedAtDepth.set(other, hits.length);
            hits.push({ node: byId.get(other) ?? null, id: other, ...(viaNode ? { via: viaNode } : {}), relation, depth });
            next.push(other);
        }
    }
    return { next, truncated: false };
}

export function impactOfMany(graph, seeds, maxDepth = 2, direction = "in") {
    if (!seeds.length)
        return [];
    const byId = graph._byId ?? new Map(graph.nodes.map((n) => [n.id, n]));
    const seedById = new Map(seeds.map((s) => [s.id, s]));
    const edgeMap = direction === "in" ? graph?._inEdges : graph?._outEdges;
    const adj = edgeMap ? null : walkAdjacency(graph, direction);
    const visited = new Set(seeds.map((s) => s.id));
    const hits = [];
    const cap = maxDepth === Number.POSITIVE_INFINITY ? MAX_CLOSURE_NODES : Number.POSITIVE_INFINITY;
    let truncated = false;
    let frontier = [...visited];
    for (let depth = 1; depth <= maxDepth && frontier.length > 0 && !truncated; depth++) {
        const step = expandImpactFrontierStep(frontier, depth, { byId, seedById, edgeMap, adj, direction, visited, hits, cap });
        frontier = step.next;
        truncated = step.truncated;
    }
    if (truncated)
        Object.defineProperty(hits, "truncated", { value: true, enumerable: false, configurable: true });
    return hits;
}

export function edgeWalk(graph, node, direction = "in", depth = 1) {
    const dir = direction === "out" ? "out" : "in";
    const maxDepth = depth === Number.POSITIVE_INFINITY
        ? Number.POSITIVE_INFINITY
        : Math.max(1, Number.isFinite(Number(depth)) && Number(depth) >= 1 ? Math.floor(Number(depth)) : 1);
    if (node.kind === "file") {
        const pathNodes = graph._nodesByPath?.get(node.path) ?? graph.nodes.filter((n) => n.path === node.path);
        return impactOfMany(graph, [node, ...pathNodes.filter((n) => n.kind !== "file")], maxDepth, dir);
    }
    return impactOfMany(graph, [node], maxDepth, dir);
}
