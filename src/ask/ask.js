/** `plexer ask "<task>"`: a short ranked list of places, each with a source excerpt when asked for. */
import { resolve } from "node:path";
import { loadGraphCached } from "../context/graph-store.js";
import { contextDirFor } from "../context/node-file.js";
import { assertPrefixIndexed, scopeOf, scopesOfGraph } from "../context/scopes.js";
import { getGraphIndex } from "../graph/trace.js";
import { isFileLikeNode } from "../util/fs.js";
import { isContextEdge } from "../util/graph-types.js";
import { isTestPath, normalizePathPrefix } from "../util/paths.js";
import { sectionFromId } from "./docs-md.js";
import { formatAsk } from "./format-ask.js";
import { rank } from "./rank.js";
import { canFastSliceExplicitSpans, formatReadSpans, readSpans } from "./read-spans.js";
import { correctionNote, relevance } from "./relevance.js";
import { formatSkeleton, skeleton } from "./skeleton.js";
import { inlineSource } from "./source-inline.js";
import { structural } from "./structural.js";

export { canFastSliceExplicitSpans, formatAsk, formatReadSpans, formatSkeleton, readSpans, skeleton };

const NO_INDEX = "no wiring graph — run `plexer build` first";
const MAX_HITS = 64;
/** Hooks show this many bare places when no single one stands out. */
const CANDIDATES = 8;
const MAX_NEIGHBORS = 3;
/** Shares of the best score: enough to mention another package, and too little to show at all. */
const NEARLY_AS_GOOD = 0.5, FAR_WEAKER = 0.3;

/** Adds the callers and callees of a hit, unless its source excerpt already names them. */
function addNeighbors(hit, idx) {
    const node = idx.nodeById.get(hit.id);
    if (!node) return;
    const named = (edges, end) => [...new Set((edges ?? []).filter((edge) => (edge.relation === "calls" || edge.relation === "interface_dispatch") && isContextEdge(edge)).map((edge) => edge[end]))]
        .map((id) => idx.nodeById.get(id)).filter((other) => other && other.id !== node.id && !isFileLikeNode(other));
    const callees = named(idx.outEdges.get(node.id), "target"), callers = named(idx.inEdges.get(node.id), "source");
    const related = [
        ...callees.slice(0, MAX_NEIGHBORS).map((callee) => `→ ${callee.name}`),
        ...callers.filter((caller) => !isTestPath(caller.path)).slice(0, MAX_NEIGHBORS).map((caller) => `← ${caller.name}`),
    ];
    if (related.length) hit.related ??= related;
    hit.callerCount = callers.length;
    hit.calleeCount = callees.length;
}

function hitOf({ node, score }, best) {
    return {
        id: node.id, kind: "symbol", title: `${node.name} · ${node.kind}`,
        pointer: isFileLikeNode(node) && node.kind !== "doc" ? node.path : `${node.path}:${node.span}`,
        snippet: node.summary?.split("\n")[0].trim() || node.signature || "", score: score / best,
    };
}

/** In a repository with several packages: the package of each hit, and others that match nearly as well. */
function labelPackages(graph, hits, ranked) {
    const scopes = scopesOfGraph(graph);
    if (scopes.length < 2 || !hits.length) return {};
    const packageOf = (path) => scopeOf(path, scopes).prefix, bestOf = new Map();
    for (const hit of hits) hit.scope = packageOf(hit.pointer.split(":")[0]);
    for (const { node, score } of ranked) {
        if (score < ranked[0].score * NEARLY_AS_GOOD) break;
        if (!bestOf.has(packageOf(node.path))) bestOf.set(packageOf(node.path), node.id);
    }
    const federated = [...new Set(hits.map((hit) => hit.scope))];
    return { scopes: { federated, alsoMatched: [...bestOf].filter(([scope]) => !federated.includes(scope)).map(([scope, bestId]) => ({ scope, bestId })) } };
}

/** Leaves out a file when one of its symbols ranks above it. */
function withoutRepeats(ranked) {
    const shown = new Set();
    return ranked.filter(({ node }) => {
        if (node.id === node.path) return !shown.has(node.path);
        shown.add(node.path);
        return true;
    });
}

function askByWords(outDir, query, graph, limit, within) {
    const idx = getGraphIndex(graph);
    const answer = rank(outDir, query, { idx, within, nodeOf: (id) => idx.nodeById.get(id) ?? sectionFromId(id) });
    if (!answer) return { result: { query, mode: "empty", confidenceTier: "exploratory", hits: [], note: NO_INDEX }, sections: [] };
    const { ranked } = answer, { coverage, coverageStrong, isRelevant } = relevance(answer);
    const hits = withoutRepeats(ranked.filter(({ score }) => score >= FAR_WEAKER * ranked[0].score)).slice(0, Math.max(limit, CANDIDATES)).map((place) => hitOf(place, ranked[0].score));
    const result = {
        query, mode: hits.length ? "lexical" : "empty", confidenceTier: isRelevant ? "high" : "exploratory",
        hits: hits.slice(0, limit), candidateMap: hits.slice(0, CANDIDATES), coverage, coverageStrong,
        ...labelPackages(graph, hits, ranked),
        note: hits.length ? correctionNote(answer) || undefined : "no matching nodes — try different words, or `plexer build` if plexer/ is empty",
    };
    return { result, sections: ranked.slice(0, limit).map(({ node }) => node).filter((node) => node.kind === "doc") };
}

/**
 * @param {string} dir Repository root.
 * @param {string} query A task, a question, or "callers of <symbol>".
 * @param {import("../index.d.ts").AskOptions} [opts]
 * @returns {import("../index.d.ts").AskResult}
 */
export function ask(dir, query, opts = {}) {
    const root = resolve(dir), outDir = contextDirFor(root, opts.contextDir), limit = opts.limit ?? (opts.source ? 5 : 8), seen = opts.seenPointers;
    const graph = loadGraphCached(outDir);
    if (!graph) return { query, mode: "empty", confidenceTier: "exploratory", hits: [], note: NO_INDEX };
    const within = opts.in?.length ? normalizePathPrefix(opts.in) : undefined;
    if (within) assertPrefixIndexed(graph, within);

    const fetched = Math.min(limit + (seen?.size ?? 0), Math.max(limit, MAX_HITS));
    const asked = structural(query, graph, fetched, within);
    let result = asked?.result, sections = [];
    if (result) result.confidenceTier ??= result.hits.length ? "high" : "exploratory";
    else {
        ({ result, sections } = askByWords(outDir, query, graph, fetched, within));
        if (asked?.fallthroughNote) result.note = [asked.fallthroughNote, result.note].filter(Boolean).join("\n");
    }
    if (seen) {
        const fresh = result.hits.filter((hit) => !seen.has(hit.pointer));
        result.hits = (fresh.length ? fresh : result.hits).slice(0, limit);
    }
    if (opts.source) {
        const isDoubtful = (opts.suppressExploratorySource ?? true) && result.confidenceTier === "exploratory" && !opts.full;
        result.usedSourceBytes = isDoubtful ? 0 : inlineSource(root, result.hits, graph, opts.full ?? false, query, { ...opts, extraNodes: sections });
    } else for (const hit of seen ? result.hits : []) seen.add(hit.pointer);
    for (const hit of result.hits) addNeighbors(hit, getGraphIndex(graph));
    return result;
}
