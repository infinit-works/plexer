import { ARTIFACT_LINK_RELATIONS, WALK_RELATIONS, isArtifactNode } from "../context/symbol-query.js";
import { stripNodeOrdinals, stripOrdinals } from "../util/id.js";
import { pushMap } from "../util/paths.js";

export { stripNodeOrdinals, stripOrdinals };

const ARTIFACT_AND_SCHEMA_RELATIONS = new Set([...ARTIFACT_LINK_RELATIONS, "schema_link"]);
const UPSTREAM_CODE_HOP_RELATIONS = new Set(["reexports", "imports"]);

const ARTIFACT_RELATION_PRIORITY = {
    manifest_link: 0,
    workflow_link: 1,
    schema_link: 2,
    asset_link: 3,
    doc_link: 4,
};

function artifactRelationRank(rel) {
    return ARTIFACT_RELATION_PRIORITY[rel] ?? 9;
}

function toNodeIdSet(nodeIds) {
    if (typeof nodeIds === "string")
        return new Set([nodeIds]);
    if (nodeIds && typeof nodeIds[Symbol.iterator] === "function")
        return new Set(nodeIds);
    return new Set();
}

function collectEdgesByDirection(graph, idSet, dir, relationSet) {
    const edgeMap = dir === "in" ? graph._inEdges : graph._outEdges;
    const matched = [];
    if (edgeMap) {
        for (const id of idSet) {
            for (const e of edgeMap.get(id) ?? []) {
                if (relationSet.has(e.relation))
                    matched.push(e);
            }
        }
        return matched;
    }
    for (const e of graph.edges ?? []) {
        if (!relationSet.has(e.relation))
            continue;
        if (idSet.has(dir === "in" ? e.target : e.source))
            matched.push(e);
    }
    return matched;
}

function collectDirectArtifactEdges(graph, idSet, direction, relationSet) {
    if (direction !== "both")
        return collectEdgesByDirection(graph, idSet, direction, relationSet);
    return [
        ...collectEdgesByDirection(graph, idSet, "in", relationSet),
        ...collectEdgesByDirection(graph, idSet, "out", relationSet),
    ];
}

function collectUpstreamImporterPaths(graph, idSet, byId) {
    const seedIds = new Set(idSet);
    for (const id of idSet) {
        const p = byId.get(id)?.path;
        if (p)
            seedIds.add(p);
    }
    const incoming = collectEdgesByDirection(graph, seedIds, "in", UPSTREAM_CODE_HOP_RELATIONS);
    const viaPaths = new Set();
    for (const e of incoming) {
        const viaPath = byId.get(e.source)?.path ?? e.source;
        if (!viaPath || seedIds.has(viaPath))
            continue;
        if (isArtifactNode(byId.get(viaPath)))
            continue;
        viaPaths.add(viaPath);
    }
    return { seedIds, viaPaths: [...viaPaths].sort() };
}

function collectTargetIdsForViaPath(graph, viaPath) {
    const ids = new Set([viaPath]);
    const pathNodes = graph._nodesByPath?.get(viaPath);
    if (pathNodes) {
        for (const n of pathNodes)
            ids.add(n.id);
        return ids;
    }
    for (const n of graph.nodes ?? []) {
        if (n.path === viaPath)
            ids.add(n.id);
    }
    return ids;
}

function formatArtifactLinkRecord(e, byId, hop, via) {
    return {
        source: e.source,
        target: e.target,
        relation: e.relation,
        sites: Array.isArray(e.sites) ? e.sites : undefined,
        rawRef: e.rawRef,
        refKind: e.refKind,
        broken: Boolean(e.broken),
        ...(e.reason ? { reason: e.reason } : {}),
        hop,
        ...(via ? { via } : {}),
        sourceNode: byId.get(e.source) ?? null,
        targetNode: byId.get(e.target) ?? null,
    };
}

function appendUniqueArtifactRecords(out, seen, edges, byId, opts, hop, via = null, excludeSources = null) {
    const includeBroken = opts.includeBroken !== false;
    for (const e of edges) {
        if (!includeBroken && e.broken)
            continue;
        if (excludeSources?.has(e.source))
            continue;
        const dedupeKey = `${e.source}\0${e.relation}\0${e.target}`;
        if (seen.has(dedupeKey))
            continue;
        seen.add(dedupeKey);
        out.push(formatArtifactLinkRecord(e, byId, hop, via));
    }
}

function compareArtifactLinks(a, b) {
    const hopDiff = (a.hop ?? 1) - (b.hop ?? 1);
    if (hopDiff !== 0)
        return hopDiff;
    const rankDiff = artifactRelationRank(a.relation) - artifactRelationRank(b.relation);
    if (rankDiff !== 0)
        return rankDiff;
    if (a.source !== b.source)
        return a.source < b.source ? -1 : 1;
    if (a.target !== b.target)
        return a.target < b.target ? -1 : 1;
    return (a.sites?.[0] ?? 0) - (b.sites?.[0] ?? 0);
}

/**
 * Collect cross-artifact edges (`doc_link`, `manifest_link`, `workflow_link`, `asset_link`,
 * plus `schema_link` when `opts.includeSchema === true`) incident to `nodeIds`
 * (defaults to incoming `direction: "in"`).
 *
 * When `opts.transitive === true` and `direction` includes `"in"`, also expands target file
 * paths 1 hop upstream via incoming `reexports` / `imports` to discover 2-hop artifact links
 * tagged `{ hop: 2, via: intermediatePath }`.
 *
 * Strictly opt-in: default `directWalk` / `impactOfMany` / `edgeWalk` stay code-only via `WALK_RELATIONS`.
 */
export function artifactLinksForTarget(graph, nodeIds, opts = {}) {
    if (!graph)
        return [];
    const direction = opts.direction === "out" ? "out" : opts.direction === "both" ? "both" : "in";
    const idSet = toNodeIdSet(nodeIds);
    if (idSet.size === 0)
        return [];
    const byId = graph._byId ?? new Map((graph.nodes ?? []).map((n) => [n.id, n]));
    const relationSet = opts.includeSchema === true ? ARTIFACT_AND_SCHEMA_RELATIONS : ARTIFACT_LINK_RELATIONS;
    const seen = new Set();
    const out = [];
    const directEdges = collectDirectArtifactEdges(graph, idSet, direction, relationSet);
    appendUniqueArtifactRecords(out, seen, directEdges, byId, opts, 1);

    if (opts.transitive === true && direction !== "out") {
        const { seedIds, viaPaths } = collectUpstreamImporterPaths(graph, idSet, byId);
        for (const viaPath of viaPaths) {
            const viaTargets = collectTargetIdsForViaPath(graph, viaPath);
            const hopEdges = collectEdgesByDirection(graph, viaTargets, "in", relationSet);
            appendUniqueArtifactRecords(out, seen, hopEdges, byId, opts, 2, viaPath, seedIds);
        }
    }

    out.sort(compareArtifactLinks);
    return out;
}

function collectUpstreamBarrelIds(graph, targetSet, byId) {
    const barrelIds = new Set();
    const scanEdges = (edges) => {
        for (const e of edges ?? []) {
            if (!UPSTREAM_CODE_HOP_RELATIONS.has(e.relation))
                continue;
            if (!targetSet.has(e.target) || targetSet.has(e.source))
                continue;
            barrelIds.add(e.source);
            const sn = byId.get(e.source);
            if (sn?.path)
                barrelIds.add(sn.path);
        }
    };
    if (graph._inEdges) {
        for (const id of targetSet)
            scanEdges(graph._inEdges.get(id));
    }
    else {
        scanEdges(graph.edges);
    }
    return barrelIds;
}

/**
 * Collect incoming artifact links for `targetIds`, including 2-hop barrel/importer fallback
 * links when `artifactLinksForTarget(..., { transitive: true })` finds none via file-level hops.
 */
export function collectTransitiveIncomingArtifactLinks(graph, targetIds, byId = null) {
    const targetSet = toNodeIdSet(targetIds);
    if (!graph || targetSet.size === 0)
        return [];
    const direct = artifactLinksForTarget(graph, targetSet, {
        direction: "in",
        includeBroken: false,
        transitive: true,
    });
    if (direct.some((l) => l.hop === 2))
        return direct;
    const nodeMap = byId ?? graph._byId ?? new Map((graph.nodes ?? []).map((n) => [n.id, n]));
    const barrelIds = collectUpstreamBarrelIds(graph, targetSet, nodeMap);
    if (barrelIds.size === 0)
        return direct;
    const hop2 = artifactLinksForTarget(graph, barrelIds, { direction: "in", includeBroken: false });
    const seen = new Set(direct.map((l) => `${l.source}\0${l.relation}\0${l.target}`));
    const merged = [...direct];
    for (const l of hop2) {
        const key = `${l.source}\0${l.relation}\0${l.target}`;
        if (seen.has(key))
            continue;
        seen.add(key);
        merged.push({ ...l, hop: 2, via: l.targetNode?.path ?? l.target });
    }
    return merged;
}

/**
 * Parse a walk depth (`number | "all" | "full" | "max" | undefined`) into a positive
 * integer or `Infinity` (returns `NaN` when invalid).
 */
export function parseWalkDepth(raw, defaultDepth = 1) {
    if (raw === undefined || raw === null)
        return defaultDepth;
    if (raw === Number.POSITIVE_INFINITY)
        return Number.POSITIVE_INFINITY;
    if (typeof raw === "string" && /^(all|full|max)$/i.test(raw.trim()))
        return Number.POSITIVE_INFINITY;
    const d = Number(raw);
    return Number.isFinite(d) && d >= 1 ? Math.floor(d) : Number.NaN;
}

function directWalkEdgesFor(graph, symbolId, direction) {
    const edgeMap = direction === "in" ? graph?._inEdges : graph?._outEdges;
    if (edgeMap)
        return edgeMap.get(symbolId) ?? [];
    const adj = walkAdjacency(graph, direction);
    return adj.get(symbolId) ?? [];
}

function walkAdjacency(graph, direction) {
    const prop = direction === "in" ? "_walkAdjIn" : "_walkAdjOut";
    if (graph[prop])
        return graph[prop];
    const adj = new Map();
    for (const e of graph.edges) {
        if (!WALK_RELATIONS.has(e.relation))
            continue;
        const key = direction === "in" ? e.target : e.source;
        const other = direction === "in" ? e.source : e.target;
        pushMap(adj, key, { other, relation: e.relation });
    }
    Object.defineProperty(graph, prop, { value: adj, enumerable: false, configurable: true });
    return adj;
}

const RELATION_PRIORITY = {
    calls: 0,
    interface_dispatch: 1,
    reexports: 2,
    extends: 3,
    implements: 4,
    references: 5,
    imports: 6,
    types: 7,
};

function relationRank(rel) {
    return RELATION_PRIORITY[rel] ?? 8;
}

/** Depth-1: walk-relation edges incoming (`in`) or outgoing (`out`) from `symbol`. */
function directWalk(graph, symbol, direction) {
    const byId = graph._byId ?? new Map(graph.nodes.map((n) => [n.id, n]));
    const useEdgeMap = Boolean(direction === "in" ? graph?._inEdges : graph?._outEdges);
    const list = directWalkEdgesFor(graph, symbol.id, direction);
    const bestByOther = new Map();
    for (const entry of list) {
        const relation = entry.relation;
        if (useEdgeMap && !WALK_RELATIONS.has(relation))
            continue;
        const other = useEdgeMap ? (direction === "in" ? entry.source : entry.target) : entry.other;
        if (other === symbol.id)
            continue;
        const prev = bestByOther.get(other);
        if (!prev || relationRank(relation) < relationRank(prev.relation)) {
            bestByOther.set(other, { node: byId.get(other) ?? null, id: other, via: symbol, relation, depth: 1 });
        }
    }
    return [...bestByOther.values()];
}

export const MAX_CLOSURE_NODES = 100;

function recordImpactFrontierEntry(entry, current, viaNode, depth, ctx, next, addedAtDepth) {
    const { byId, edgeMap, direction, visited, hits, cap } = ctx;
    const relation = entry.relation;
    if (edgeMap && !WALK_RELATIONS.has(relation))
        return false;
    const other = edgeMap ? (direction === "in" ? entry.source : entry.target) : entry.other;
    if (visited.has(other)) {
        const idx = addedAtDepth.get(other);
        if (idx !== undefined && relationRank(relation) < relationRank(hits[idx].relation)) {
            hits[idx].relation = relation;
            if (viaNode)
                hits[idx].via = viaNode;
        }
        return false;
    }
    if (hits.length >= cap)
        return true;
    visited.add(other);
    addedAtDepth.set(other, hits.length);
    hits.push({ node: byId.get(other) ?? null, id: other, ...(viaNode ? { via: viaNode } : {}), relation, depth });
    next.push(other);
    return false;
}

function expandImpactFrontierStep(frontier, depth, ctx) {
    const { byId, edgeMap, adj } = ctx;
    const next = [];
    const addedAtDepth = new Map();
    for (const current of frontier) {
        const viaNode = byId.get(current) ?? null;
        const list = edgeMap ? (edgeMap.get(current) ?? []) : (adj.get(current) ?? []);
        for (const entry of list) {
            if (recordImpactFrontierEntry(entry, current, viaNode, depth, ctx, next, addedAtDepth))
                return { next, truncated: true };
        }
    }
    return { next, truncated: false };
}

export function impactOfMany(graph, seeds, maxDepth = 2, direction = "in") {
    if (seeds.length === 0)
        return [];
    const byId = graph._byId ?? new Map(graph.nodes.map((n) => [n.id, n]));
    const edgeMap = direction === "in" ? graph?._inEdges : graph?._outEdges;
    const adj = edgeMap ? null : walkAdjacency(graph, direction);
    const visited = new Set(seeds.map((s) => s.id));
    const hits = [];
    const cap = maxDepth === Number.POSITIVE_INFINITY ? MAX_CLOSURE_NODES : Number.POSITIVE_INFINITY;
    let truncated = false;
    let frontier = [...visited];
    for (let depth = 1; depth <= maxDepth && frontier.length > 0 && !truncated; depth++) {
        const step = expandImpactFrontierStep(frontier, depth, { byId, edgeMap, adj, direction, visited, hits, cap });
        frontier = step.next;
        truncated = step.truncated;
    }
    if (truncated)
        Object.defineProperty(hits, "truncated", { value: true, enumerable: false, configurable: true });
    return hits;
}

export function edgeWalk(graph, node, direction, depth) {
    if (depth <= 1 && node.kind !== "file")
        return directWalk(graph, node, direction);
    if (node.kind === "file") {
        const pathNodes = graph._nodesByPath?.get(node.path) ?? graph.nodes.filter((n) => n.path === node.path);
        const seeds = [node, ...pathNodes.filter((n) => n.kind !== "file")];
        return impactOfMany(graph, seeds, Math.max(1, depth), direction);
    }
    return impactOfMany(graph, [node], depth, direction);
}
