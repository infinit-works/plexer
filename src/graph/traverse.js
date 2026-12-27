import { WALK_RELATIONS, isArtifactNode } from "../context/symbol-query.js";
import { ARTIFACT_LINK_RELATIONS, NON_SCHEMA_ARTIFACT_LINK_RELATIONS } from "../util/graph-types.js";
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
    const discovered = new Map();
    let reexportFrontier = new Set();

    const hop1Files = [];
    for (const e of collectEdgesByDirection(graph, seedIds, "in", UPSTREAM_CODE_HOP_RELATIONS)) {
        const viaPath = byId.get(e.source)?.path ?? e.source;
        if (
            !viaPath ||
            seedIds.has(viaPath) ||
            seedPaths.has(viaPath) ||
            isArtifactNode(byId.get(viaPath)) ||
            isTestPath(viaPath)
        )
            continue;
        if (!discovered.has(viaPath)) {
            discovered.set(viaPath, 2);
            hop1Files.push(viaPath);
        }
        if (e.relation === "reexports") reexportFrontier.add(viaPath);
    }

    for (let depth = 2; depth <= MAX_BARREL_CHAIN_HOPS && reexportFrontier.size > 0; depth++) {
        const nextFrontier = new Set();
        const sortedFrontier = [...reexportFrontier].sort();
        for (const barrelPath of sortedFrontier) {
            const barrelTargets = nodeIdsForPath(graph, barrelPath);
            for (const e of collectEdgesByDirection(graph, barrelTargets, "in", REEXPORT_ONLY_RELATIONS)) {
                const upPath = byId.get(e.source)?.path ?? e.source;
                if (
                    !upPath ||
                    seedIds.has(upPath) ||
                    seedPaths.has(upPath) ||
                    isArtifactNode(byId.get(upPath)) ||
                    isTestPath(upPath)
                )
                    continue;
                if (!discovered.has(upPath)) {
                    discovered.set(upPath, depth + 1);
                    nextFrontier.add(upPath);
                }
            }
        }
        reexportFrontier = nextFrontier;
    }

    // Bounded 2nd code hop for low-fan-in layered adapters (e.g. domain -> barrel/handler -> mounted route/entrypoint)
    if (hop1Files.length > 0 && hop1Files.length <= MAX_UPSTREAM_HOP2_FANIN) {
        for (const viaPath of hop1Files.sort()) {
            const viaTargets = nodeIdsForPath(graph, viaPath);
            const hop2Paths = new Set();
            for (const e of collectEdgesByDirection(graph, viaTargets, "in", UPSTREAM_CODE_HOP_RELATIONS)) {
                const upPath = byId.get(e.source)?.path ?? e.source;
                if (
                    !upPath ||
                    seedIds.has(upPath) ||
                    seedPaths.has(upPath) ||
                    isArtifactNode(byId.get(upPath)) ||
                    isTestPath(upPath)
                )
                    continue;
                hop2Paths.add(upPath);
            }
            if (hop2Paths.size <= MAX_UPSTREAM_HOP2_FANIN) {
                for (const upPath of hop2Paths) {
                    if (!discovered.has(upPath)) discovered.set(upPath, 3);
                }
            }
        }
    }

    const viaEntries = [...discovered.entries()]
        .map(([path, hop]) => ({ path, hop }))
        .sort((a, b) => a.hop - b.hop || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
        .slice(0, MAX_UPSTREAM_IMPORTER_PATHS);
    return { seedIds, seedPaths, viaEntries };
}

function appendArtifactRecords(out, seen, edges, byId, opts, hop, via = null, excludeSources = null, extra = null) {
    const includeBroken = opts.includeBroken !== false;
    for (const e of edges) {
        if ((!includeBroken && e.broken) || excludeSources?.has(e.source)) continue;
        const key = `${e.source}\0${e.relation}\0${e.target}`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({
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
            ...(extra ?? {}),
            sourceNode: byId.get(e.source) ?? null,
            targetNode: byId.get(e.target) ?? null,
        });
    }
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

function collectCrossArtifactTwoHopLinks(
    graph,
    seedIds,
    seedPaths,
    discoveredOut,
    byId,
    relationSet,
    opts,
    excludePaths = seedPaths,
) {
    const schemaPivots = new Set();
    const docPivots = new Set();
    const isSchemaPivotFile = (p) =>
        Boolean(p && (isArtifactNode(byId.get(p)) || /\.(?:sql|prisma|graphql|gql|proto|ya?ml|json)$/i.test(p)));
    const addPivot = (set, p, requireSchemaFile = false) => {
        if (!p || excludePaths.has(p) || GENERIC_ROOT_DOC_RE.test(p)) return;
        if (requireSchemaFile && !isSchemaPivotFile(p)) return;
        set.add(p);
    };

    for (const l of discoveredOut) {
        const pivotPath = l.direction === "out" ? (l.targetNode?.path ?? l.target) : (l.sourceNode?.path ?? l.source);
        if (l.relation === "schema_link") addPivot(schemaPivots, pivotPath, true);
        else if (l.relation === "doc_link") addPivot(docPivots, pivotPath, false);
    }
    if (relationSet.has("schema_link")) {
        for (const e of collectEdgesByDirection(graph, seedIds, "out", SCHEMA_ONLY_RELATIONS)) {
            if (opts.includeBroken === false && e.broken) continue;
            const tgtPath = byId.get(e.target)?.path ?? e.target;
            addPivot(schemaPivots, tgtPath, true);
        }
    }

    const candidates = [];
    const localSeen = new Set();
    for (const pivot of [...schemaPivots].sort().slice(0, MAX_CROSS_ARTIFACT_PIVOTS)) {
        const pivotTargets = nodeIdsForPath(graph, pivot);
        const inEdges = collectEdgesByDirection(graph, pivotTargets, "in", relationSet).filter((e) => {
            const sp = byId.get(e.source)?.path ?? e.source;
            return sp && sp !== pivot && !excludePaths.has(sp) && !GENERIC_ROOT_DOC_RE.test(sp);
        });
        const distinctInSources = new Set(inEdges.map((e) => byId.get(e.source)?.path ?? e.source));
        if (distinctInSources.size <= 8) {
            appendArtifactRecords(candidates, localSeen, inEdges, byId, opts, 2, pivot, seedIds);
        }

        const outSchemaEdges = collectEdgesByDirection(graph, pivotTargets, "out", SCHEMA_ONLY_RELATIONS).filter(
            (e) => {
                const tp = byId.get(e.target)?.path ?? e.target;
                return tp && tp !== pivot && !excludePaths.has(tp) && !GENERIC_ROOT_DOC_RE.test(tp);
            },
        );
        // Skip wide schema-hub fan-out (e.g. an openapi.yaml linking 10+ unrelated endpoint handlers)
        const distinctOutTargets = new Set(outSchemaEdges.map((e) => byId.get(e.target)?.path ?? e.target));
        if (distinctOutTargets.size <= 6) {
            appendArtifactRecords(candidates, localSeen, outSchemaEdges, byId, opts, 2, pivot, null, {
                direction: "out",
            });
        }
    }

    for (const pivot of [...docPivots].sort().slice(0, MAX_CROSS_ARTIFACT_PIVOTS)) {
        const pivotTargets = nodeIdsForPath(graph, pivot);
        const docInEdges = collectEdgesByDirection(graph, pivotTargets, "in", DOC_ONLY_RELATIONS).filter((e) => {
            const sp = byId.get(e.source)?.path ?? e.source;
            return sp && sp !== pivot && !excludePaths.has(sp) && !GENERIC_ROOT_DOC_RE.test(sp);
        });
        appendArtifactRecords(candidates, localSeen, docInEdges, byId, opts, 2, pivot, seedIds);
    }

    return candidates.sort(compareArtifactLinks).slice(0, MAX_CROSS_ARTIFACT_HOP2);
}

export function artifactLinksForTarget(graph, nodeIds, opts = {}) {
    if (!graph) return [];
    const direction = opts.direction === "out" ? "out" : opts.direction === "both" ? "both" : "in";
    const idSet = toNodeIdSet(nodeIds);
    if (!idSet.size) return [];
    const byId = graph._byId ?? new Map((graph.nodes ?? []).map((n) => [n.id, n]));
    const relationSet = opts.includeSchema === false ? NON_SCHEMA_ARTIFACT_LINK_RELATIONS : ARTIFACT_LINK_RELATIONS;
    const seen = new Set();
    const out = [];
    if (direction === "both") {
        appendArtifactRecords(out, seen, collectEdgesByDirection(graph, idSet, "in", relationSet), byId, opts, 1);
        appendArtifactRecords(
            out,
            seen,
            collectEdgesByDirection(graph, idSet, "out", relationSet),
            byId,
            opts,
            1,
            null,
            null,
            { direction: "out" },
        );
    } else {
        appendArtifactRecords(
            out,
            seen,
            collectEdgesByDirection(graph, idSet, direction, relationSet),
            byId,
            opts,
            1,
            null,
            null,
            direction === "out" ? { direction: "out" } : null,
        );
    }

    if (opts.transitive === true && direction !== "out") {
        const { seedIds, seedPaths, viaEntries } = collectUpstreamImporterPaths(graph, idSet, byId);
        const allCodePaths = new Set(seedPaths);
        const allCodeIds = new Set(seedIds);
        if (relationSet.has("schema_link")) {
            appendArtifactRecords(
                out,
                seen,
                collectEdgesByDirection(graph, seedIds, "out", SCHEMA_ONLY_RELATIONS),
                byId,
                opts,
                1,
                null,
                null,
                { direction: "out" },
            );
        }
        for (const { path: viaPath, hop } of viaEntries) {
            allCodePaths.add(viaPath);
            const viaTargets = nodeIdsForPath(graph, viaPath);
            for (const id of viaTargets) allCodeIds.add(id);
            appendArtifactRecords(
                out,
                seen,
                collectEdgesByDirection(graph, viaTargets, "in", relationSet),
                byId,
                opts,
                hop,
                viaPath,
                seedIds,
            );
            if (relationSet.has("schema_link")) {
                appendArtifactRecords(
                    out,
                    seen,
                    collectEdgesByDirection(graph, viaTargets, "out", SCHEMA_ONLY_RELATIONS),
                    byId,
                    opts,
                    hop,
                    viaPath,
                    null,
                    { direction: "out" },
                );
            }
        }
        const discoveredSnapshot = [...out];
        const crossHop2 = collectCrossArtifactTwoHopLinks(
            graph,
            allCodeIds,
            seedPaths,
            discoveredSnapshot,
            byId,
            relationSet,
            opts,
            allCodePaths,
        );
        for (const rec of crossHop2) {
            const key = `${rec.source}\0${rec.relation}\0${rec.target}`;
            if (!seen.has(key)) {
                seen.add(key);
                out.push(rec);
            }
        }
    }
    return out.sort(compareArtifactLinks);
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
