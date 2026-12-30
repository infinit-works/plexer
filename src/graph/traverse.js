import {
    isArtifactNode,
    WALK_RELATIONS,
    ARTIFACT_LINK_RELATIONS,
    NON_SCHEMA_ARTIFACT_LINK_RELATIONS,
} from "../util/graph-types.js";
import { isTestPath, pushMap } from "../util/paths.js";

export const MAX_CLOSURE_NODES = 100;

const UPSTREAM_CODE_HOP_RELATIONS = new Set(["reexports", "imports", "calls"]);
const REEXPORT_ONLY_RELATIONS = new Set(["reexports"]);
const SCHEMA_ONLY_RELATIONS = new Set(["schema_link"]);
const DOC_ONLY_RELATIONS = new Set(["doc_link"]);
const MAX_BARREL_CHAIN_HOPS = 4;
const MAX_UPSTREAM_IMPORTER_PATHS = 24;
const MAX_UPSTREAM_HOP2_FANIN = 10;
const MAX_CROSS_ARTIFACT_PIVOTS = 16;
const MAX_CROSS_ARTIFACT_HOP2 = 24;
const GENERIC_ROOT_DOC_RE = /^(?:readme|changelog|changes|history|license|licence|contributing|security)(?:\.[^/]+)?$/i;
const ARTIFACT_RELATION_PRIORITY = {
    manifest_link: 0,
    workflow_link: 1,
    schema_link: 2,
    mount_link: 3,
    asset_link: 4,
    doc_link: 5,
};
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

const toNodeIdSet = (ids) =>
    typeof ids === "string"
        ? new Set([ids])
        : ids && typeof ids[Symbol.iterator] === "function"
          ? new Set(ids)
          : new Set();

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
        if (relationSet.has(e.relation) && idSet.has(dir === "in" ? e.target : e.source)) matched.push(e);
    }
    return matched;
}

function nodeIdsForPath(graph, filePath) {
    const ids = new Set([filePath]);
    let byPath = graph._nodesByPath;
    if (!byPath) {
        byPath = new Map();
        for (const n of graph.nodes ?? []) {
            if (n?.path) pushMap(byPath, n.path, n);
        }
        Object.defineProperty(graph, "_nodesByPath", { value: byPath, enumerable: false, configurable: true });
    }
    for (const n of byPath.get(filePath) ?? []) {
        if (n?.id) ids.add(n.id);
    }
    return ids;
}

/** Files that use the seeds, also through barrels and one more layer, by the number of links to them. */
function collectUpstreamImporterPaths(graph, idSet, byId) {
    const seedIds = new Set(idSet);
    const seedPaths = new Set();
    for (const id of idSet) {
        const p = byId.get(id)?.path ?? (typeof id === "string" && !id.includes("#") ? id : null);
        if (p) {
            seedIds.add(p);
            seedPaths.add(p);
        }
    }
    const importersOf = (ids, relations) => {
        const paths = new Set();
        for (const e of collectEdgesByDirection(graph, ids, "in", relations)) {
            const p = byId.get(e.source)?.path ?? e.source;
            if (p && !seedIds.has(p) && !isArtifactNode(byId.get(p)) && !isTestPath(p)) paths.add(p);
        }
        return paths;
    };

    const direct = importersOf(seedIds, UPSTREAM_CODE_HOP_RELATIONS);
    const hops = new Map();
    for (const p of direct) hops.set(p, 2);

    let barrels = importersOf(seedIds, REEXPORT_ONLY_RELATIONS);
    for (let depth = 2; depth <= MAX_BARREL_CHAIN_HOPS && barrels.size > 0; depth++) {
        const next = new Set();
        for (const barrel of [...barrels].sort()) {
            for (const p of importersOf(nodeIdsForPath(graph, barrel), REEXPORT_ONLY_RELATIONS)) {
                if (hops.has(p)) continue;
                hops.set(p, depth + 1);
                next.add(p);
            }
        }
        barrels = next;
    }

    // Bounded 2nd code hop for low-fan-in layered adapters (e.g. domain -> barrel/handler -> mounted route/entrypoint)
    if (direct.size <= MAX_UPSTREAM_HOP2_FANIN) {
        for (const via of [...direct].sort()) {
            const paths = importersOf(nodeIdsForPath(graph, via), UPSTREAM_CODE_HOP_RELATIONS);
            if (paths.size > MAX_UPSTREAM_HOP2_FANIN) continue;
            for (const p of paths) if (!hops.has(p)) hops.set(p, 3);
        }
    }

    const viaEntries = [...hops]
        .map(([path, hop]) => ({ path, hop }))
        .sort((a, b) => a.hop - b.hop || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
        .slice(0, MAX_UPSTREAM_IMPORTER_PATHS);
    return { seedIds, seedPaths, viaEntries };
}

const linkKey = (link) => `${link.source}\0${link.relation}\0${link.target}`;

/** Collects links as records, each one once. */
function artifactLinkCollector(byId, includeBroken) {
    const links = [];
    const seen = new Set();
    const add = (edges, direction, hop, via, excludeSources) => {
        for (const e of edges) {
            if ((!includeBroken && e.broken) || excludeSources?.has(e.source)) continue;
            const key = linkKey(e);
            if (seen.has(key)) continue;
            seen.add(key);
            links.push({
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
                ...(direction === "out" ? { direction } : {}),
                sourceNode: byId.get(e.source) ?? null,
                targetNode: byId.get(e.target) ?? null,
            });
        }
    };
    return { links, seen, add };
}

function compareArtifactLinks(a, b) {
    return (
        (a.hop ?? 1) - (b.hop ?? 1) ||
        (ARTIFACT_RELATION_PRIORITY[a.relation] ?? 9) - (ARTIFACT_RELATION_PRIORITY[b.relation] ?? 9) ||
        (a.source < b.source ? -1 : a.source > b.source ? 1 : 0) ||
        (a.target < b.target ? -1 : a.target > b.target ? 1 : 0) ||
        (a.sites?.[0] ?? 0) - (b.sites?.[0] ?? 0)
    );
}

/**
 * Links that share a schema or a document with the ones already found. `code` has the ids and paths of the changed
 * code.
 */
function collectCrossArtifactTwoHopLinks(graph, byId, found, code, relationSet, includeBroken) {
    const pathOf = (id) => byId.get(id)?.path ?? id;
    const isOther = (p) => p && !code.paths.has(p) && !GENERIC_ROOT_DOC_RE.test(p);
    const isSchemaFile = (p) =>
        isArtifactNode(byId.get(p)) || /\.(?:sql|prisma|graphql|gql|proto|ya?ml|json)$/i.test(p);

    const schemaPivots = new Set();
    const docPivots = new Set();
    for (const l of found) {
        const p = pathOf(l.direction === "out" ? l.target : l.source);
        if (!isOther(p)) continue;
        if (l.relation === "schema_link" && isSchemaFile(p)) schemaPivots.add(p);
        else if (l.relation === "doc_link") docPivots.add(p);
    }
    if (relationSet.has("schema_link")) {
        for (const e of collectEdgesByDirection(graph, code.ids, "out", SCHEMA_ONLY_RELATIONS)) {
            const p = pathOf(e.target);
            if ((includeBroken || !e.broken) && isOther(p) && isSchemaFile(p)) schemaPivots.add(p);
        }
    }

    const { links, add } = artifactLinkCollector(byId, includeBroken);
    const addLinksOf = (pivot, direction, relations, maxFiles) => {
        const paths = new Set();
        const edges = collectEdgesByDirection(graph, nodeIdsForPath(graph, pivot), direction, relations).filter((e) => {
            const p = pathOf(direction === "in" ? e.source : e.target);
            return p !== pivot && isOther(p) && paths.add(p);
        });
        if (paths.size <= maxFiles) add(edges, direction, 2, pivot, direction === "in" ? code.ids : null);
    };
    for (const pivot of [...schemaPivots].sort().slice(0, MAX_CROSS_ARTIFACT_PIVOTS)) {
        addLinksOf(pivot, "in", relationSet, 8);
        // Skip wide schema-hub fan-out (e.g. an openapi.yaml linking 10+ unrelated endpoint handlers)
        addLinksOf(pivot, "out", SCHEMA_ONLY_RELATIONS, 6);
    }
    for (const pivot of [...docPivots].sort().slice(0, MAX_CROSS_ARTIFACT_PIVOTS))
        addLinksOf(pivot, "in", DOC_ONLY_RELATIONS, Infinity);
    return links.sort(compareArtifactLinks).slice(0, MAX_CROSS_ARTIFACT_HOP2);
}

const artifactEdgePresenceCache = new WeakMap();

function hasAnyArtifactEdge(graph) {
    const count = graph.edges?.length ?? 0;
    const cached = artifactEdgePresenceCache.get(graph);
    if (cached && cached.count === count) return cached.found;
    let found = false;
    for (const e of graph.edges ?? []) {
        if (ARTIFACT_LINK_RELATIONS.has(e.relation)) {
            found = true;
            break;
        }
    }
    artifactEdgePresenceCache.set(graph, { count, found });
    return found;
}

export function artifactLinksForTarget(graph, nodeIds, opts = {}) {
    const idSet = toNodeIdSet(nodeIds);
    if (!graph || !idSet.size || !hasAnyArtifactEdge(graph)) return [];
    const byId = graph._byId ?? new Map((graph.nodes ?? []).map((n) => [n.id, n]));
    const relationSet = opts.includeSchema === false ? NON_SCHEMA_ARTIFACT_LINK_RELATIONS : ARTIFACT_LINK_RELATIONS;
    const includeBroken = opts.includeBroken !== false;
    const { links, seen, add } = artifactLinkCollector(byId, includeBroken);
    const addIn = (ids, hop, via, excludeSources) =>
        add(collectEdgesByDirection(graph, ids, "in", relationSet), "in", hop, via, excludeSources);
    const addOut = (ids, relations, hop, via) =>
        add(collectEdgesByDirection(graph, ids, "out", relations), "out", hop, via);

    if (opts.direction !== "out") addIn(idSet, 1);
    if (opts.direction === "out" || opts.direction === "both") addOut(idSet, relationSet, 1);

    if (opts.transitive === true && opts.direction !== "out") {
        const { seedIds, seedPaths, viaEntries } = collectUpstreamImporterPaths(graph, idSet, byId);
        const withSchema = relationSet.has("schema_link");
        const paths = new Set(seedPaths);
        const ids = new Set(seedIds);
        if (withSchema) addOut(seedIds, SCHEMA_ONLY_RELATIONS, 1);
        for (const { path, hop } of viaEntries) {
            const viaIds = nodeIdsForPath(graph, path);
            paths.add(path);
            for (const id of viaIds) ids.add(id);
            addIn(viaIds, hop, path, seedIds);
            if (withSchema) addOut(viaIds, SCHEMA_ONLY_RELATIONS, hop, path);
        }
        const code = { ids, paths };
        for (const link of collectCrossArtifactTwoHopLinks(graph, byId, links, code, relationSet, includeBroken))
            if (!seen.has(linkKey(link))) links.push(link);
    }
    return links.sort(compareArtifactLinks);
}

export function collectTransitiveIncomingArtifactLinks(graph, targetIds, _byId = null) {
    const targetSet = toNodeIdSet(targetIds);
    if (!graph || !targetSet.size) return [];
    return artifactLinksForTarget(graph, targetSet, {
        direction: "in",
        includeBroken: false,
        transitive: true,
        includeSchema: true,
    });
}

export function parseWalkDepth(raw, defaultDepth = 1) {
    if (raw === undefined || raw === null) return defaultDepth;
    if (raw === Number.POSITIVE_INFINITY || (typeof raw === "string" && /^(all|full|max)$/i.test(raw.trim())))
        return Number.POSITIVE_INFINITY;
    const d = Number(raw);
    return Number.isFinite(d) && d >= 1 ? Math.floor(d) : Number.NaN;
}

/** Links by the id of one end, for a graph without its own maps. */
function edgesByEnd(graph, direction) {
    const own = direction === "in" ? graph._inEdges : graph._outEdges;
    if (own) return own;
    const prop = direction === "in" ? "_walkAdjIn" : "_walkAdjOut",
        cached = graph[prop],
        count = graph.edges?.length ?? 0;
    if (cached?.count === count) return cached.edges;
    const edges = new Map();
    for (const edge of graph.edges ?? []) pushMap(edges, direction === "in" ? edge.target : edge.source, edge);
    Object.defineProperty(graph, prop, { value: { count, edges }, enumerable: false, configurable: true });
    return edges;
}

/** The symbols one step further. A symbol with several links gets the strongest one, and the lines of all of them. */
function nextStep(frontier, depth, { nodeOf, edges, end, isAllowed, visited, hits, cap }) {
    const next = [],
        added = new Map();
    let truncated = false;
    for (const current of frontier) {
        const via = nodeOf(current);
        for (const edge of edges.get(current) ?? []) {
            const id = edge[end],
                { relation, confidence, sites } = edge;
            if (!isAllowed(edge)) continue;
            const known = added.get(id);
            if (known) {
                if (sites?.length) known.sites = [...(known.sites ?? []), ...sites];
                if ((RELATION_PRIORITY[relation] ?? 8) < (RELATION_PRIORITY[known.relation] ?? 8))
                    Object.assign(known, { relation, confidence, ...(via ? { via } : {}) });
            }
            if (visited.has(id)) continue;
            if (hits.length >= cap) {
                truncated = true;
                continue;
            }
            const hit = {
                node: nodeOf(id),
                id,
                ...(via ? { via } : {}),
                relation,
                depth,
                confidence,
                ...(sites?.length ? { sites } : {}),
            };
            visited.add(id);
            added.set(id, hit);
            hits.push(hit);
            next.push(id);
        }
    }
    return { next, truncated };
}

/** Walks the links from the seeds. `isAllowed` picks the links, by default every link between code. */
export function impactOfMany(
    graph,
    seeds,
    maxDepth = 2,
    direction = "in",
    isAllowed = ({ relation }) => WALK_RELATIONS.has(relation),
) {
    if (!seeds.length) return [];
    const byId = graph._byId ?? new Map(graph.nodes.map((n) => [n.id, n])),
        seedById = new Map(seeds.map((s) => [s.id, s]));
    const visited = new Set(seedById.keys()),
        hits = [],
        cap = maxDepth === Number.POSITIVE_INFINITY ? MAX_CLOSURE_NODES : Number.POSITIVE_INFINITY;
    const walk = {
        nodeOf: (id) => byId.get(id) ?? seedById.get(id) ?? null,
        edges: edgesByEnd(graph, direction),
        end: direction === "in" ? "source" : "target",
        isAllowed,
        visited,
        hits,
        cap,
    };
    let frontier = [...visited],
        truncated = false;
    for (let depth = 1; depth <= maxDepth && frontier.length && !truncated; depth++)
        ({ next: frontier, truncated } = nextStep(frontier, depth, walk));
    if (truncated) Object.defineProperty(hits, "truncated", { value: true, enumerable: false, configurable: true });
    return hits;
}

/** `impactOfMany` from one symbol. A file stands for everything in it. */
export function edgeWalk(graph, node, direction = "in", depth = 1, isAllowed = undefined) {
    const steps = Number(depth) >= 1 ? Math.floor(Number(depth)) : 1;
    const seeds =
        node.kind === "file"
            ? [
                  node,
                  ...(graph._nodesByPath?.get(node.path) ?? graph.nodes.filter((n) => n.path === node.path)).filter(
                      (n) => n.kind !== "file",
                  ),
              ]
            : [node];
    return impactOfMany(graph, seeds, steps, direction === "out" ? "out" : "in", isAllowed);
}
