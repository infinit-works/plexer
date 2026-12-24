/**
 * Source span inlining, direct SQLite v4 call-site quoting, helper expansion,
 * and Turn-0 edit-envelope context packing for `plexer ask` (`src/ask/source-inline.js`).
 */
import { isFileLikeNode } from "../util/fs.js";
import { isTestPath } from "../util/paths.js";
import { fileReader, parseSpan } from "../util/spans.js";
import * as indexFile from "./index-file.js";
import { stemToken, tokenize, tokenizeExact } from "./tokenize.js";
import {
    MAX_CACHED_SOURCE_FILES, SOURCE_TOP_HITS, askSourceLinesCache,
    getOrBuildInlineSourceIndex, isTypeKind,
} from "./inline/constants.js";
import { dedupeSubsequentInlinedHits, inlinePrimaryHitSpan, isSpanFullyInlined, recordInlinedCode } from "./inline/fit.js";
import {
    appendEditEnvelopeModuleReturn, attachScoredHelpersToHit, collectOtherSymbolsInFile,
    collectSameFileCandidatesForHit, evaluateHelperCandidate, prependEditEnvelopeBestType,
} from "./inline/helpers.js";

const { extractLiterals } = indexFile;
const WANTS_CALL_SITES_RE = /\b(callers?|called|calls|invokes?|invoked|who\s+uses|used\s+by|blast\s+radius|refactor|references?|where\s+is\b.*\bused)\b/i;

function createInlineState(root, graph, full, query, opts) {
    const qTerms = new Set(tokenize(query));
    const qStems = new Set([...qTerms].map(stemToken).filter((s) => s.length >= 4));
    const shownPointers = opts.seenPointers ?? new Set();
    return {
        srcIdx: getOrBuildInlineSourceIndex(graph, opts.extraNodes),
        readLines: fileReader(root, { lineCache: askSourceLinesCache, maxCachedFiles: MAX_CACHED_SOURCE_FILES }),
        shownPointers,
        inlinedLinesByPath: opts.seenPointers ? (opts.seenPointers._inlinedLinesByPath ??= new Map()) : new Map(),
        constsByPath: new Map(), qTerms, qStems,
        qExactCode: opts.qExactCode instanceof Set ? opts.qExactCode : new Set(tokenizeExact(query)),
        qLiterals: opts.qLiterals instanceof Set ? opts.qLiterals : new Set(extractLiterals(query)),
        query,
        full, opts,
        isMultiQuery: Boolean(opts.maxHitsToInline && opts.maxHitsToInline <= 2),
        editEnvelope: Boolean(opts.editEnvelope),
        maxTopSpanLines: Number.isFinite(Number(opts.maxTopSpanLines)) && Number(opts.maxTopSpanLines) > 0 ? Math.floor(Number(opts.maxTopSpanLines)) : null,
        maxSecondarySpanLines: Number.isFinite(Number(opts.maxSecondarySpanLines)) && Number(opts.maxSecondarySpanLines) > 0 ? Math.floor(Number(opts.maxSecondarySpanLines)) : null,
        maxSubQuerySpanLines: Number.isFinite(Number(opts.maxSubQuerySpanLines)) && Number(opts.maxSubQuerySpanLines) > 0 ? Math.floor(Number(opts.maxSubQuerySpanLines)) : null,
        maxDominantSpanLines: Number.isFinite(Number(opts.maxDominantSpanLines)) && Number(opts.maxDominantSpanLines) > 0 ? Math.floor(Number(opts.maxDominantSpanLines)) : null,
        bypassCruxUnderLines: Number.isFinite(Number(opts.bypassCruxUnderLines)) && Number(opts.bypassCruxUnderLines) > 0 ? Math.floor(Number(opts.bypassCruxUnderLines)) : 0,
        includeDirectCallers: Boolean(opts.includeDirectCallers),
        dropHeavyOmissionOverLines: Number.isFinite(Number(opts.dropHeavyOmissionOverLines)) && Number(opts.dropHeavyOmissionOverLines) > 0 ? Math.floor(Number(opts.dropHeavyOmissionOverLines)) : 0,
        zeroReserveUnderLines: Number.isFinite(Number(opts.zeroReserveUnderLines)) && Number(opts.zeroReserveUnderLines) > 0 ? Math.floor(Number(opts.zeroReserveUnderLines)) : 0,
        explicitMaxBytes: opts.maxSourceBytes !== undefined && Number.isFinite(Number(opts.maxSourceBytes)),
        wantsCallSites: Boolean(opts.wantsCallSites) || WANTS_CALL_SITES_RE.test(query),
        maxHitsToInline: opts.maxHitsToInline ?? SOURCE_TOP_HITS,
        maxTotalBytes: opts.maxSourceBytes ?? (full ? 5200 : 3800),
        primaryMeta: new Map(), deferredFourthHits: [], totalInlinedBytes: 0, inlinedHitCount: 0,
    };
}

const BUG_DIAGNOSIS_QUERY_RE = /\b(?:fail|fails|failing|error|bug|crash|exception|unbalanced|incorrect|wrong|broken|defect|regression)\b/i;

function expandPrimaryHitHelpers(i, meta, hits, state) {
    const { h, node, s, lines } = meta;
    if (!node || isFileLikeNode(node) || !lines || !h.code) return;
    const isTinyType = isTypeKind(node.kind) && meta.spanLen <= 12;
    const preferDownstream = !state.wantsCallSites && BUG_DIAGNOSIS_QUERY_RE.test(state.query ?? "");
    const directCallers = (state.includeDirectCallers && !state.opts.subQueryIndex && i === 0 && !state.editEnvelope && !preferDownstream && meta.spanLen <= 50)
        ? (state.srcIdx.inCallsById.get(node.id) ?? []).filter((cid) => !isTestPath(state.srcIdx.byId.get(cid)?.path ?? ""))
        : [];
    if (state.totalInlinedBytes < state.maxTotalBytes + (isTinyType ? 1400 : 0)) {
        const cands = collectSameFileCandidatesForHit(meta, i, state.srcIdx, state.shownPointers, state.qTerms, state.qStems, state.wantsCallSites, directCallers.length >= 1 && directCallers.length <= 3);
        if (cands.size) {
            const scored = [];
            for (const c of cands.values()) {
                const ev = evaluateHelperCandidate(c, meta, state.readLines, state.qTerms, state.qStems, state.wantsCallSites);
                if (ev) scored.push(ev);
            }
            scored.sort((a, b) => b.hScore - a.hScore || a.cs.start - b.cs.start);
            for (const hc of scored.slice(0, 3)) for (const t of tokenize(hc.node.name)) meta.hitQTerms.add(t);
            attachScoredHelpersToHit(meta, i, scored, state);
        }
    }
    if (state.editEnvelope && h.code) {
        const fileNodes = state.srcIdx.nodesByPath.get(s.path) ?? [];
        prependEditEnvelopeBestType(h, i, node, s, lines, fileNodes, state, Boolean(meta.attachedSameFileSpans?.some((sp) => sp.end - sp.start + 1 >= 6)));
        appendEditEnvelopeModuleReturn(h, i, s, lines, fileNodes, state);
        const otherSyms = collectOtherSymbolsInFile(fileNodes, node.id, null, state.shownPointers, state.qTerms, state.qStems, true, 10, [{ start: meta.effStart, end: meta.effEnd }, ...(meta.attachedSameFileSpans ?? [])]);
        if (otherSyms.length && !h.code.includes(`// other symbols in ${s.path}:`)) {
            const footer = `\n// other symbols in ${s.path}: ${otherSyms.join(", ")}`;
            const fBytes = Buffer.byteLength(footer, "utf8");
            if (state.full || state.totalInlinedBytes + fBytes <= state.maxTotalBytes) { h.code += footer; state.totalInlinedBytes += fBytes; }
        }
    }
    recordInlinedCode(s.path, h.code, state.inlinedLinesByPath);
    dedupeSubsequentInlinedHits(hits, h, state);
}

function finalizeInlinePass(hits, state) {
    if (state.editEnvelope) {
        for (const h of hits.slice(0, 4)) {
            if (h.code || h.otherSymbols) continue;
            const fp = parseSpan(h.pointer)?.path ?? (h.pointer || "").split(":")[0];
            if (!fp) continue;
            const otherSyms = collectOtherSymbolsInFile(state.srcIdx.nodesByPath.get(fp) ?? [], null, h.pointer, state.shownPointers, state.qTerms, state.qStems, false, 8);
            if (otherSyms.length) h.otherSymbols = otherSyms.join(", ");
        }
    }
    for (const { h, code } of state.deferredFourthHits) {
        const sp = parseSpan(h.pointer);
        if (sp && isSpanFullyInlined(sp.path, sp.start, sp.end, state.inlinedLinesByPath)) continue;
        const cBytes = Buffer.byteLength(code, "utf8");
        if (state.totalInlinedBytes + cBytes <= state.maxTotalBytes) {
            h.code = code;
            if (sp) recordInlinedCode(sp.path, code, state.inlinedLinesByPath);
            state.shownPointers.add(h.pointer);
            state.totalInlinedBytes += cBytes;
        }
    }
}

/**
 * Inline source excerpts, direct call sites, helpers, and edit-envelope context onto top hits.
 */
export function inlineSource(root, hits, graph, full, query = "", opts = {}) {
    const state = createInlineState(root, graph, full, query, opts);
    for (let i = 0; i < hits.length; i++) inlinePrimaryHitSpan(hits[i], i, hits, state);
    for (const [i, meta] of state.primaryMeta) {
        if (i > 2) break;
        expandPrimaryHitHelpers(i, meta, hits, state);
    }
    finalizeInlinePass(hits, state);
    return state.totalInlinedBytes;
}
