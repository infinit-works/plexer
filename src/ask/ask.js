/**
 * `plexer ask "<task>"` — unified retrieval facade routing structural queries,
 * multi-channel BM25F + CSR PageRank, opt-in local semantic hybrid search,
 * direct SQLite v4 call-site quoting, and Turn-0 edit-envelope formatting.
 */
import { resolve } from "node:path";
import { contextDirFor } from "../context/node-file.js";
import { assertPrefixIndexed } from "../context/scopes.js";
import { isDependencyPath, isGeneratedPath, isTestPath, normalizePathPrefix } from "../util/paths.js";
import { lexical, sameHit } from "./bm25f.js";
import { loadCorpus } from "./corpus.js";
import { formatAsk } from "./format-ask.js";
import * as indexFile from "./index-file.js";
import { canFastSliceExplicitSpans, formatReadSpans, readSpans } from "./read-spans.js";
import { DEFAULT_SEMANTIC_MODEL, buildAskEmbeddings, buildAskEmbeddingsSync, embedTexts, isLoopbackEndpoint } from "./semantic.js";
import { formatSkeleton, skeleton } from "./skeleton.js";
import { inlineSource } from "./source-inline.js";
import { structural } from "./structural.js";
import { isRedundantSnippet, suggestClosestFiles, suggestNearTargets } from "./text-helpers.js";
import { tokenizeExact } from "./tokenize.js";

const { extractLiterals } = indexFile;

export {
    DEFAULT_SEMANTIC_MODEL,
    buildAskEmbeddings,
    buildAskEmbeddingsSync,
    canFastSliceExplicitSpans,
    formatAsk,
    formatReadSpans,
    formatSkeleton,
    isDependencyPath,
    isGeneratedPath,
    isRedundantSnippet,
    isTestPath,
    readSpans,
    sameHit,
    skeleton,
    suggestClosestFiles,
    suggestNearTargets,
};

function resolveAskSearchOutcome(query, corpus, fetchLimit, opts) {
    const graphRank = opts.graphRank ?? true;
    const fileFirst = opts.fileFirst ?? true;
    const fileTopLock = opts.fileTopLock ?? fileFirst;
    const fileComplement = (opts.fileComplement ?? false) || fileTopLock;
    const inPrefix = opts.in && (!Array.isArray(opts.in) || opts.in.length > 0) ? normalizePathPrefix(opts.in) : undefined;
    if (inPrefix && corpus.graph)
        assertPrefixIndexed(corpus.graph, inPrefix);
    const outcome = corpus.graph ? structural(query, corpus.graph, fetchLimit, inPrefix) : null;
    if (outcome && "result" in outcome)
        return outcome.result;
    const result = lexical(
        query,
        corpus,
        fetchLimit,
        graphRank,
        inPrefix,
        fileFirst,
        fileComplement,
        fileTopLock,
        opts.includeRankingMetadata ?? false,
        opts,
    );
    if (outcome && "fallthroughNote" in outcome) {
        result.note = result.note ? `${outcome.fallthroughNote}\n${result.note}` : outcome.fallthroughNote;
    }
    return result;
}

function collectAskSourceHits(result) {
    if (!result.ranking)
        return result.hits;
    return [
        ...new Set([
            ...result.hits,
            ...result.ranking.groups.flatMap((group) => group.hits),
            ...result.ranking.groups.flatMap((group) => group.baselineHits ?? []),
            ...result.ranking.baseline.map((entry) => entry.hit),
        ]),
    ];
}

function inlineAskResultSource(root, result, graph, query, opts, topWasSeen) {
    const allowExploratoryCode = (result.coverage ?? 0) >= 0.60 && (result.coverageStrong ?? 0) >= 0.24;
    if (opts.suppressExploratorySource && result.confidenceTier === "exploratory" && !allowExploratoryCode && !opts.full)
        return 0;
    const qState = result._qState;
    const inlineOpts = {
        ...opts,
        extraNodes: result._extraNodes,
        qExactCode: qState?.codeAnchoredExact ?? new Set(tokenizeExact(query)),
        qLiterals: qState ? new Set(qState.qLiterals) : new Set(extractLiterals(query)),
    };
    const lowSeenTop = topWasSeen && (result.hits[0]?.score ?? 0) < 0.86;
    const effectiveOpts = lowSeenTop ? { ...inlineOpts, maxHitsToInline: 0 } : inlineOpts;
    return inlineSource(root, collectAskSourceHits(result), graph, opts.full ?? false, query, effectiveOpts);
}

/**
 * Search the repository wiring graph and return ranked hits with optional inline source.
 * Supports opt-in local hybrid semantic search (`opts.semantic: true`).
 */
export function ask(dir, query, opts = {}) {
    const root = resolve(dir);
    const outDir = contextDirFor(root, opts.contextDir);
    const limit = opts.limit ?? (opts.source ? 5 : 8);
    const fetchLimit = opts.seenPointers ? limit + opts.seenPointers.size : limit;
    const corpus = loadCorpus(outDir, root);
    if (!corpus.graph) {
        return {
            query,
            mode: "empty",
            confidenceTier: "exploratory",
            hits: [],
            note: "no wiring graph — run `plexer build` first",
            rawTopPointer: null,
            rawTopScore: 0,
        };
    }
    const result = resolveAskSearchOutcome(query, corpus, fetchLimit, opts);
    result.confidenceTier ??= result.hits.length > 0 && result.mode === "structural" ? "high" : "exploratory";
    result.rawTopPointer = result.hits[0]?.pointer ?? null;
    result.rawTopScore = result.hits[0]?.score ?? 0;
    const topWasSeen = Boolean(result.rawTopPointer && opts.seenPointers?.has(result.rawTopPointer));
    if (opts.seenPointers && result.hits.length > 0) {
        const filtered = result.hits.filter((h) => !opts.seenPointers.has(h.pointer));
        result.hits = (filtered.length > 0 ? filtered : result.hits).slice(0, limit);
    }
    if (opts.source) {
        result.usedSourceBytes = inlineAskResultSource(root, result, corpus.graph, query, opts, topWasSeen);
    }
    if (opts.seenPointers && !opts.source) {
        for (const h of result.hits)
            opts.seenPointers.add(h.pointer);
    }
    return result;
}

/**
 * Async variant of {@link ask} that resolves local HTTP/ONNX/custom query embeddings
 * asynchronously before scoring and fuses them via RRF when `opts.semantic` is enabled.
 */
export async function askAsync(dir, query, opts = {}) {
    const endpoint = opts?.semanticEndpoint ?? process.env.PLEXER_SEMANTIC_ENDPOINT ?? null;
    if (opts?.semantic && endpoint && !isLoopbackEndpoint(endpoint))
        throw new Error(`Refusing non-loopback semanticEndpoint "${endpoint}" — only 127.0.0.1/localhost/[::1] allowed`);
    if (!opts?.semantic || opts.semanticQueryVector || (!endpoint && typeof opts.embedFn !== "function" && (!opts.semanticModel || opts.semanticModel === DEFAULT_SEMANTIC_MODEL))) {
        return ask(dir, query, opts);
    }
    try {
        const res = await embedTexts([query], opts);
        const semanticQueryVector = res.vectors?.[0] ?? null;
        return ask(dir, query, {
            ...opts,
            semanticModel: opts.semanticModel ?? res.model,
            ...(semanticQueryVector ? { semanticQueryVector } : {}),
        });
    }
    catch (err) {
        if (opts.fallbackOnUnavailable === false)
            throw err;
        return ask(dir, query, opts);
    }
}
