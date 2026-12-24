/** `plexer ask "<task>"` — unified retrieval facade over structural, BM25F+PPR, semantic, and inline source. */
import { resolve } from "node:path";
import { contextDirFor } from "../context/node-file.js";
import { assertPrefixIndexed } from "../context/scopes.js";
import { isDependencyPath, isGeneratedPath, isTestPath, normalizePathPrefix } from "../util/paths.js";
import { lexical, sameHit } from "./bm25f.js";
import { loadCorpus } from "./corpus.js";
import { formatAsk } from "./format-ask.js";
import { hasGitRepo, queryGitCommitHistory } from "./git-history.js";
import * as indexFile from "./index-file.js";
import { canFastSliceExplicitSpans, formatReadSpans, readSpans } from "./read-spans.js";
import { DEFAULT_SEMANTIC_MODEL, buildAskEmbeddings, buildAskEmbeddingsSync, embedTexts, isLoopbackEndpoint } from "./semantic.js";
import { formatSkeleton, skeleton } from "./skeleton.js";
import { inlineSource } from "./source-inline.js";
import { structural } from "./structural.js";
import { isRedundantSnippet, suggestClosestFiles, suggestNearTargets } from "./text-helpers.js";
import { tokenizeExact } from "./tokenize.js";

export {
    DEFAULT_SEMANTIC_MODEL, buildAskEmbeddings, buildAskEmbeddingsSync, canFastSliceExplicitSpans,
    formatAsk, formatReadSpans, formatSkeleton, isDependencyPath, isGeneratedPath,
    isRedundantSnippet, isTestPath, readSpans, sameHit, skeleton, suggestClosestFiles, suggestNearTargets,
};

const MAX_FETCH_LIMIT = 64;
const TINY_REPO_FILE_THRESHOLD = 30;
const TINY_REPO_MAX_SOURCE_BYTES = 1400;

function isTinyRepoGraph(graph) {
    if (!graph) return false;
    if (graph._nodesByPath?.size > 0) return graph._nodesByPath.size < TINY_REPO_FILE_THRESHOLD;
    const seen = new Set();
    for (const n of graph.nodes ?? []) {
        if (!n?.path) continue;
        seen.add(n.path);
        if (seen.size >= TINY_REPO_FILE_THRESHOLD) return false;
    }
    return seen.size > 0;
}

export function ask(dir, query, opts = {}) {
    const root = resolve(dir);
    const limit = opts.limit ?? (opts.source ? 5 : 8);
    const fetchLimit = opts.seenPointers ? Math.min(limit + opts.seenPointers.size, MAX_FETCH_LIMIT) : limit;
    const corpus = loadCorpus(contextDirFor(root, opts.contextDir), root);
    if (!corpus.graph) {
        return {
            query, mode: "empty", confidenceTier: "exploratory", hits: [],
            note: "no wiring graph — run `plexer build` first", rawTopPointer: null, rawTopScore: 0,
        };
    }
    const fileFirst = opts.fileFirst ?? true;
    const fileTopLock = opts.fileTopLock ?? fileFirst;
    const inPrefix = opts.in && (!Array.isArray(opts.in) || opts.in.length > 0) ? normalizePathPrefix(opts.in) : undefined;
    if (inPrefix) assertPrefixIndexed(corpus.graph, inPrefix);
    const outcome = structural(query, corpus.graph, fetchLimit, inPrefix);
    let result;
    if (outcome && "result" in outcome) {
        result = outcome.result;
    } else {
        result = lexical(
            query, corpus, fetchLimit, opts.graphRank ?? true, inPrefix,
            fileFirst, (opts.fileComplement ?? false) || fileTopLock, fileTopLock, opts.includeRankingMetadata ?? false, opts,
        );
        if (outcome && "fallthroughNote" in outcome) {
            result.note = result.note ? `${outcome.fallthroughNote}\n${result.note}` : outcome.fallthroughNote;
        }
    }
    result.confidenceTier ??= result.hits.length > 0 && result.mode === "structural" ? "high" : "exploratory";
    if (opts.gitHistory !== false && result.mode !== "structural" && hasGitRepo(root)
        && (result.hits.length === 0 || (result.confidenceTier === "exploratory" && (result.coverage ?? 1) < 0.4))) {
        try {
            const ctxDir = contextDirFor(root, opts.contextDir);
            const gitMatches = queryGitCommitHistory(ctxDir, query, { limit: Math.min(4, limit), inPrefix });
            if (gitMatches.length > 0) {
                const seenFiles = new Set(result.hits.map((h) => h.file || String(h.pointer || "").split(":")[0]));
                const baseFloor = result.hits.length > 0 ? Math.min(0.45, (result.hits[result.hits.length - 1]?.score ?? 0.5) * 0.9) : 1.0;
                const maxGitScore = Math.max(...gitMatches.map((m) => Number(m.score) || 0), 0);
                const byPath = corpus.graph._nodesByPath;
                for (const gm of gitMatches) {
                    if (seenFiles.has(gm.file)) continue;
                    const pathNodes = byPath ? (byPath.get(gm.file) ?? []) : corpus.graph.nodes.filter((n) => n.path === gm.file);
                    const fileNode = pathNodes.find((n) => n.kind === "file" || n.kind === "module") || pathNodes[0];
                    if (!fileNode) continue;
                    seenFiles.add(gm.file);
                    const normScore = maxGitScore > 0 ? Math.max(0, Math.min(1, gm.score / maxGitScore)) : 0;
                    const subject = gm.matchedCommits?.[0]?.subject ? `git: ${gm.matchedCommits[0].subject}` : "git commit match";
                    result.hits.push({
                        id: fileNode.id, title: `${fileNode.name} · ${fileNode.kind}`,
                        name: fileNode.name, kind: fileNode.kind, file: gm.file,
                        pointer: `${gm.file}:${fileNode.span || "L1"}`, score: Number((baseFloor * normScore).toFixed(4)),
                        snippet: subject, why: subject, gitHistoryMatch: true,
                    });
                }
            }
        } catch (err) {
            if (err instanceof TypeError || err instanceof ReferenceError || err instanceof SyntaxError) throw err;
        }
    }
    result.rawTopPointer = result.hits[0]?.pointer ?? null;
    result.rawTopScore = result.hits[0]?.score ?? 0;
    const topWasSeen = Boolean(result.rawTopPointer && opts.seenPointers?.has(result.rawTopPointer));
    if (opts.seenPointers && result.hits.length > 0) {
        const filtered = result.hits.filter((h) => !opts.seenPointers.has(h.pointer));
        result.hits = (filtered.length > 0 ? filtered : result.hits).slice(0, limit);
    }
    if (opts.semantic && opts.semanticFallbackReason && result.semantic) {
        result.semantic.fallbackReason = opts.semanticFallbackReason;
    }
    if (opts.source) {
        const allowExploratory = (result.coverage ?? 0) >= 0.60 && (result.coverageStrong ?? 0) >= 0.24;
        if (opts.suppressExploratorySource && result.confidenceTier === "exploratory" && !allowExploratory && !opts.full) {
            result.usedSourceBytes = 0;
        } else {
            const qState = result._qState;
            const tinyCap = !opts.full && opts.maxSourceBytes === undefined && isTinyRepoGraph(corpus.graph);
            const inlineOpts = {
                ...opts,
                ...(tinyCap ? {
                    maxSourceBytes: TINY_REPO_MAX_SOURCE_BYTES,
                    maxHitsToInline: Math.min(opts.maxHitsToInline ?? 2, 2),
                    maxTopSpanLines: opts.maxTopSpanLines ?? 36,
                    maxSecondarySpanLines: opts.maxSecondarySpanLines ?? 20,
                } : {}),
                extraNodes: result._extraNodes,
                qExactCode: qState?.codeAnchoredExact ?? new Set(tokenizeExact(query)),
                qLiterals: qState ? new Set(qState.qLiterals) : new Set(indexFile.extractLiterals(query)),
                ...(topWasSeen && (result.hits[0]?.score ?? 0) < 0.86 ? { maxHitsToInline: 0 } : {}),
            };
            const hits = result.ranking
                ? [...new Set([
                    ...result.hits,
                    ...result.ranking.groups.flatMap((g) => [...g.hits, ...(g.baselineHits ?? [])]),
                    ...result.ranking.baseline.map((e) => e.hit),
                ])]
                : result.hits;
            result.usedSourceBytes = inlineSource(root, hits, corpus.graph, opts.full ?? false, query, inlineOpts);
        }
    } else if (opts.seenPointers) {
        for (const h of result.hits) opts.seenPointers.add(h.pointer);
    }
    return result;
}

export async function askAsync(dir, query, opts = {}) {
    const endpoint = opts?.semanticEndpoint ?? process.env.PLEXER_SEMANTIC_ENDPOINT ?? null;
    if (opts?.semantic && endpoint && !isLoopbackEndpoint(endpoint)) {
        throw new Error(`Refusing non-loopback semanticEndpoint "${endpoint}" — only 127.0.0.1/localhost/[::1] allowed`);
    }
    if (!opts?.semantic || opts.semanticQueryVector || (!endpoint && typeof opts.embedFn !== "function" && (!opts.semanticModel || opts.semanticModel === DEFAULT_SEMANTIC_MODEL))) {
        return ask(dir, query, opts);
    }
    let embedRes;
    try {
        embedRes = await embedTexts([query], opts);
    } catch (err) {
        if (err instanceof TypeError || err instanceof ReferenceError || err instanceof SyntaxError) throw err;
        if (opts.fallbackOnUnavailable === false) throw err;
        const { embedFn: _embedFn, semanticEndpoint: _semanticEndpoint, ...fallbackOpts } = opts;
        return ask(dir, query, {
            ...fallbackOpts,
            semanticModel: DEFAULT_SEMANTIC_MODEL,
            semanticFallbackReason: err instanceof Error ? err.message : String(err),
        });
    }
    const { embedFn: _embedFn, semanticEndpoint: _semanticEndpoint, ...cleanOpts } = opts;
    const vec = embedRes.vectors?.[0] ?? null;
    return ask(dir, query, {
        ...cleanOpts,
        semanticModel: embedRes.model ?? cleanOpts.semanticModel,
        ...(embedRes.fallbackReason ? { semanticFallbackReason: embedRes.fallbackReason } : {}),
        ...(vec ? { semanticQueryVector: vec } : {}),
    });
}
