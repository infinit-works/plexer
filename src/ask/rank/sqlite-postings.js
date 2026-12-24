/**
 * SQLite packed postings fast-path and lazy lexical hit materialization (`src/ask/rank/sqlite-postings.js`).
 */
import { registerGraphCacheClearer } from "../../context/graph-store.js";
import { scopeOf } from "../../context/scopes.js";
import { isFileLikeNode } from "../../util/fs.js";
import { pathUnderPrefix } from "../../util/paths.js";
import { spanRange } from "../../util/spans.js";
import { BM25F_EXACT_IDENT_W, BM25F_K1, DOC_RANK_FACTOR, createLayeredMapView, getBareSymbolNameLower, matchedIdfShare, strongShare } from "../corpus.js";
import * as indexFile from "../index-file.js";
import { stemCounts, tokenize, tokenizeExact } from "../tokenize.js";
import { EMPTY_TF_MAP, scoreLexicalCandidate } from "./lexical.js";

const { counts } = indexFile;
const ALL_CHANS = ["name", "path", "sig", "summary", "literals", "body", "stem", "exact_ident"];
const pathLexCache = new Map();
let fastPhase1ScoreBuf = new Float64Array(0);
let fastPhase1SeenBuf = new Uint8Array(0);
let fastPhase1Touched = new Int32Array(0);
let topKHeapIds = new Int32Array(0);
let topKHeapScores = new Float64Array(0);
let packedSelectMaskBuf = new Uint8Array(0);
let packedSelectSortedBuf = new Uint8Array(0);

registerGraphCacheClearer((outDir) => {
    if (outDir != null) return;
    pathLexCache.clear();
    fastPhase1ScoreBuf = new Float64Array(0);
    fastPhase1SeenBuf = new Uint8Array(0);
    fastPhase1Touched = new Int32Array(0);
    topKHeapIds = new Int32Array(0);
    topKHeapScores = new Float64Array(0);
    packedSelectMaskBuf = new Uint8Array(0);
    packedSelectSortedBuf = new Uint8Array(0);
});

export class LazyHitShareMap extends Map {
    constructor(compute) { super(); this._compute = compute; }
    get(hit) { return super.has(hit) ? super.get(hit) : (hit && this._compute ? this._compute(hit) : undefined); }
}

export function createLexicalSymbolHitMaker({ byId, getDoc, q, effQ, idf, dfltIdf, qStemOf, matchedOf, matchedStrongOf, selectionGroupOf, idOfHit }) {
    const hitCache = new Map(), baseOfHit = new WeakMap(), useExact = q.size === 0 && effQ.size > 0;
    const computeHitShares = (hit, wantStrong) => {
        const base = baseOfHit.get(hit);
        if (!base) return undefined;
        if (!base.sharesReady) {
            base.sharesReady = true;
            const d = getDoc(base.id);
            if (d) {
                if (useExact) {
                    const exName = counts(tokenizeExact(base.n.name ?? ""));
                    base.matched = matchedIdfShare(effQ, [d.exactIdent ?? EMPTY_TF_MAP, d.literals ?? EMPTY_TF_MAP, d.name, d.path], idf, dfltIdf);
                    base.matchedStrong = isFileLikeNode(base.n) ? 0 : matchedIdfShare(effQ, [exName, d.literals ?? EMPTY_TF_MAP, d.name], idf, dfltIdf);
                } else {
                    base.matched = matchedIdfShare(q, [d.name, d.path, d.sig ?? EMPTY_TF_MAP, d.summary ?? EMPTY_TF_MAP, d.literals ?? EMPTY_TF_MAP, d.body], idf, dfltIdf, [d.nameStems, d.pathStems, d.sigStems ?? EMPTY_TF_MAP, d.summaryStems ?? EMPTY_TF_MAP, undefined, d.bodyStems], qStemOf);
                    base.matchedStrong = strongShare(q, base.n, d, idf, dfltIdf, qStemOf);
                }
            }
        }
        matchedOf.set(hit, base.matched); matchedStrongOf.set(hit, base.matchedStrong);
        return wantStrong ? base.matchedStrong : base.matched;
    };
    matchedOf._compute = (h) => computeHitShares(h, false);
    matchedStrongOf._compute = (h) => computeHitShares(h, true);
    return (id, score, scope) => {
        let base = hitCache.get(id);
        if (!base) {
            const n = byId.get(id);
            if (!n) return null;
            base = { id, n, title: `${n.name} · ${n.kind}`, pointer: n.span && (!isFileLikeNode(n) || n.kind === "doc") ? `${n.path}:${n.span}` : n.path, snippet: n.summary?.split("\n")[0].trim() || n.signature || "", sharesReady: false, matched: 0, matchedStrong: 0, group: `file:${n.path}` };
            hitCache.set(id, base);
        }
        const hit = { kind: "symbol", title: base.title, pointer: base.pointer, snippet: base.snippet, score, ...(scope === undefined ? {} : { scope }) };
        baseOfHit.set(hit, base); selectionGroupOf.set(hit, base.group); idOfHit.set(hit, id);
        return hit;
    };
}

function getOrCreatePathLexEntry(rawPath) {
    const key = rawPath ?? "";
    let entry = pathLexCache.get(key);
    if (entry !== undefined) return entry;
    const rawPathLower = key.toLowerCase();
    const slash = key.lastIndexOf("/"), baseNameLower = (slash >= 0 ? rawPathLower.slice(slash + 1) : rawPathLower);
    const dot = baseNameLower.lastIndexOf("."), fileStemLower = dot >= 0 ? baseNameLower.slice(0, dot) : baseNameLower;
    entry = { rawPath: key, rawPathLower, baseNameLower, fileStemLower, isIndexFile: /^(?:init|index|mod)$/.test(fileStemLower), pathBag: null, pathStems: null };
    if (pathLexCache.size >= 4096) pathLexCache.clear();
    pathLexCache.set(key, entry);
    return entry;
}

class SqliteDocLexStatic {
    constructor(docMeta, normSpan, node, owner) {
        const pe = getOrCreatePathLexEntry(docMeta.path), sp = spanRange(normSpan);
        this._docMeta = docMeta; this._pathEntry = pe; this.normSpan = normSpan; this.owner = owner;
        this.baseNameLower = pe.baseNameLower; this.fileStemLower = pe.fileStemLower; this.isIndexFile = pe.isIndexFile;
        this.ownerLower = owner ? owner.toLowerCase() : "";
        this.bareLower = getBareSymbolNameLower(docMeta.name ?? "");
        this.spanLines = sp ? sp.end - sp.start + 1 : 1;
        this.singleWordMethod = Boolean(this.ownerLower && !node.name.includes("_") && !/[A-Z]/.test(node.name.slice(1)));
        this._nameLower = this._sigLower = this._sumLower = this._nameBag = this._sigBag = this._sumBag = this._nameStems = this._sigStems = this._sumStems = this._fLens = null;
        this._nameExact = undefined;
    }
    get nameBag() { return (this._nameBag ??= counts(tokenize(this._docMeta.name ?? ""))); }
    get pathBag() { return (this._pathEntry.pathBag ??= counts(tokenize(this._pathEntry.rawPath))); }
    get sigBag() { return (this._sigBag ??= counts(tokenize(this._docMeta.signature ?? ""))); }
    get sumBag() { return (this._sumBag ??= counts(tokenize(this._docMeta.summary ?? ""))); }
    get nameStems() { return (this._nameStems ??= stemCounts(this.nameBag)); }
    get pathStems() { return (this._pathEntry.pathStems ??= stemCounts(this.pathBag)); }
    get sigStems() { return (this._sigStems ??= stemCounts(this.sigBag)); }
    get sumStems() { return (this._sumStems ??= stemCounts(this.sumBag)); }
    get fLens() { return (this._fLens ??= this._docMeta.fieldLens ?? { name: this.nameBag.size, path: this.pathBag.size, sig: this.sigBag.size, summary: this.sumBag.size, literals: 0, body: 1, exact_ident: 1 }); }
    get nameExact() { return this._nameExact !== undefined ? this._nameExact : (this._nameExact = isFileLikeNode(this._docMeta) ? null : new Set(tokenizeExact(this._docMeta.name ?? ""))); }
    get proseHeavy() { return this._docMeta.kind !== "doc" && (this.fLens.body ?? 0) >= 60 && ((this.fLens.body ?? 0) / Math.max(8, this.spanLines) >= 3.5); }
    hasFieldStem(chan, stem, prefix) {
        if (this._fLens && (this._fLens[chan] ?? 0) === 0) return false;
        if (chan === "path") {
            const pe = this._pathEntry;
            if (!pe.rawPath) return false;
            let stems = pe.pathStems;
            if (!stems) {
                if (prefix && !pe.rawPathLower.includes(prefix)) return false;
                stems = this.pathStems;
            }
            return stems.has(stem);
        }
        if (chan === "name") {
            const raw = this._docMeta.name;
            if (!raw) return false;
            let stems = this._nameStems;
            if (!stems) {
                if (prefix && !(this._nameLower ??= raw.toLowerCase()).includes(prefix)) return false;
                stems = (this._nameStems = stemCounts(this.nameBag));
            }
            return stems.has(stem);
        }
        if (chan === "sig") {
            const raw = this._docMeta.signature;
            if (!raw) return false;
            let stems = this._sigStems;
            if (!stems) {
                if (prefix && !(this._sigLower ??= raw.toLowerCase()).includes(prefix)) return false;
                stems = (this._sigStems = stemCounts(this.sigBag));
            }
            return stems.has(stem);
        }
        if (chan === "summary") {
            const raw = this._docMeta.summary;
            if (!raw) return false;
            let stems = this._sumStems;
            if (!stems) {
                if (prefix && !(this._sumLower ??= raw.toLowerCase()).includes(prefix)) return false;
                stems = (this._sumStems = stemCounts(this.sumBag));
            }
            return stems.has(stem);
        }
        return false;
    }
}

class SqliteLexCandidate {
    reset(node, lex, docTfs) {
        this.n = node; this._lex = lex; this._docTfs = docTfs;
        if (lex) {
            this.spanLines = lex.spanLines; this.baseNameLower = lex.baseNameLower; this.fileStemLower = lex.fileStemLower;
            this.isIndexFile = lex.isIndexFile; this.ownerLower = lex.ownerLower; this.bareLower = lex.bareLower; this.singleWordMethod = lex.singleWordMethod;
        }
    }
    get fieldLens() { return this._lex.fLens; }
    get nameTokenCount() { return this._lex.fLens.name ?? this._lex.nameBag.size; }
    get proseHeavy() { return this._lex.proseHeavy; }
    get nameExact() { return this._lex.nameExact; }
    getFieldTf(chan, t, alt, stem, prefix) {
        const docTfs = this._docTfs;
        if (chan === "literals") return docTfs.literals?.get(t) ?? 0;
        if (chan === "exact_ident") return docTfs.exact_ident?.get(t) ?? 0;
        const chanMap = docTfs[chan];
        if (chanMap) {
            const exact = chanMap.get(t);
            if (exact > 0) return exact;
            if (alt) { const p = chanMap.get(alt); if (p > 0) return p * 0.9; }
        }
        if (!stem) return 0;
        if (chan === "body") { const st = docTfs.stem?.get(stem) ?? 0; return st > 0 ? st * 0.85 : 0; }
        return this._lex.hasFieldStem(chan, stem, prefix) ? 0.85 : 0;
    }
}

class SqliteDocRecord {
    constructor(lex, docTfs) {
        this._lex = lex;
        this.literals = docTfs.literals ?? EMPTY_TF_MAP; this.body = docTfs.body ?? EMPTY_TF_MAP;
        this.exactIdent = docTfs.exact_ident ?? EMPTY_TF_MAP; this.bodyStems = docTfs.stem ?? EMPTY_TF_MAP;
    }
    get name() { return this._lex.nameBag; }
    get path() { return this._lex.pathBag; }
    get sig() { return this._lex.sigBag; }
    get summary() { return this._lex.sumBag; }
    get nameStems() { return this._lex.nameStems; }
    get pathStems() { return this._lex.pathStems; }
    get sigStems() { return this._lex.sigStems; }
    get summaryStems() { return this._lex.sumStems; }
}

function accumulatePackedChannel(packedMap, term, w, wIdf, normBase, normSlope, lensArr, avgLen, docTables, touchedCount) {
    const packed = term && packedMap ? packedMap.get(term) : null;
    if (!packed?.length) return touchedCount;
    const { cap, valid } = docTables, invAvg = 1 / Math.max(1, avgLen || 1), k1p1 = BM25F_K1 + 1;
    const seenBuf = fastPhase1SeenBuf, scoreBuf = fastPhase1ScoreBuf, touchedBuf = fastPhase1Touched;
    for (let i = 0, n = packed.length; i < n; i += 2) {
        const docId = packed[i];
        if (docId <= 0 || docId >= cap || !valid[docId]) continue;
        const norm = normBase + normSlope * (lensArr[docId] * invAvg);
        const pseudo = w * (packed[i + 1] / (norm > 0.85 ? norm : 0.85));
        const score = wIdf * ((pseudo * k1p1) / (pseudo + BM25F_K1));
        if (seenBuf[docId]) scoreBuf[docId] += score;
        else if (touchedCount < touchedBuf.length) {
            seenBuf[docId] = 1;
            touchedBuf[touchedCount++] = docId;
            scoreBuf[docId] = score;
        }
    }
    return touchedCount;
}

function siftDownMinTopK(heapIds, heapScores, size, idx) {
    const id = heapIds[idx], s = heapScores[idx], half = size >>> 1;
    while (idx < half) {
        let child = (idx << 1) + 1, cId = heapIds[child], cS = heapScores[child], right = child + 1;
        if (right < size && (heapScores[right] < cS || (heapScores[right] === cS && heapIds[right] > cId))) { child = right; cId = heapIds[right]; cS = heapScores[right]; }
        if (s < cS || (s === cS && id > cId)) break;
        heapIds[idx] = cId; heapScores[idx] = cS; idx = child;
    }
    heapIds[idx] = id; heapScores[idx] = s;
}

function accumulatePackedBody(packed, mult, wIdf, docTables, invBodyAvg, touchedCount) {
    if (!packed?.length) return touchedCount;
    const { cap, valid, lenBody } = docTables, k1p1 = BM25F_K1 + 1, scale = 0.9 * mult;
    const seenBuf = fastPhase1SeenBuf, scoreBuf = fastPhase1ScoreBuf, touchedBuf = fastPhase1Touched;
    for (let i = 0, n = packed.length; i < n; i += 2) {
        const docId = packed[i];
        if (docId <= 0 || docId >= cap || !valid[docId]) continue;
        const bNorm = Math.max(0.85, 0.25 + 0.75 * ((lenBody[docId] || 1) * invBodyAvg));
        const pseudo = (scale * packed[i + 1]) / bNorm;
        const score = wIdf * ((pseudo * k1p1) / (pseudo + BM25F_K1));
        if (seenBuf[docId]) scoreBuf[docId] += score;
        else if (touchedCount < touchedBuf.length) {
            seenBuf[docId] = 1;
            touchedBuf[touchedCount++] = docId;
            scoreBuf[docId] = score;
        }
    }
    return touchedCount;
}

function selectRankedDocIdsFromPacked(postingsData, qState, avgObj, topLimit = 0, sortThreshold = 320) {
    const { packedPostings, docTables } = postingsData;
    const { cap, lenName, lenPath, lenSig, lenSummary, lenLiterals, lenExact, pagerank, isDoc } = docTables;
    // IDs can have gaps after deletions. Each live document enters the list at most once.
    const live = docTables.validCount ?? cap;
    if (fastPhase1Touched.length < live) fastPhase1Touched = new Int32Array(Math.max(live, 1024));
    if (fastPhase1ScoreBuf.length < cap) {
        const nc = Math.max(cap, 1024);
        fastPhase1SeenBuf = new Uint8Array(nc);
        fastPhase1ScoreBuf = new Float64Array(nc);
    }
    let touchedCount = 0;
    const invBodyAvg = 1 / Math.max(1, avgObj.body || 1);
    const { qTerms, qAlts, qStems, qIdfs, qLiterals, qLiteralIdfs, qActiveExact, qExactIdfs, qLen } = qState;
    for (let qi = 0; qi < qLen; qi++) {
        const t = qTerms[qi], alt = qAlts[qi], stem = qStems[qi], wIdf = qIdfs[qi];
        touchedCount = accumulatePackedChannel(packedPostings.name, t, 5.5, wIdf, 0.6, 0.4, lenName, avgObj.name, docTables, touchedCount);
        touchedCount = accumulatePackedChannel(packedPostings.path, t, 2.8, wIdf, 0.5, 0.5, lenPath, avgObj.path, docTables, touchedCount);
        touchedCount = accumulatePackedChannel(packedPostings.sig, t, 2.0, wIdf, 0.5, 0.5, lenSig, avgObj.sig, docTables, touchedCount);
        touchedCount = accumulatePackedChannel(packedPostings.summary, t, 1.1, wIdf, 0.4, 0.6, lenSummary, avgObj.summary, docTables, touchedCount);
        if (alt) {
            touchedCount = accumulatePackedChannel(packedPostings.name, alt, 4.95, wIdf, 0.6, 0.4, lenName, avgObj.name, docTables, touchedCount);
            touchedCount = accumulatePackedChannel(packedPostings.path, alt, 2.5, wIdf, 0.5, 0.5, lenPath, avgObj.path, docTables, touchedCount);
            touchedCount = accumulatePackedChannel(packedPostings.sig, alt, 1.8, wIdf, 0.5, 0.5, lenSig, avgObj.sig, docTables, touchedCount);
            touchedCount = accumulatePackedChannel(packedPostings.summary, alt, 0.99, wIdf, 0.4, 0.6, lenSummary, avgObj.summary, docTables, touchedCount);
        }
        touchedCount = accumulatePackedBody(packedPostings.body?.get(t), 1, wIdf, docTables, invBodyAvg, touchedCount);
        if (alt) touchedCount = accumulatePackedBody(packedPostings.body?.get(alt), 0.9, wIdf, docTables, invBodyAvg, touchedCount);
        if (stem) touchedCount = accumulatePackedBody(packedPostings.stem?.get(stem), 0.55, wIdf, docTables, invBodyAvg, touchedCount);
    }
    for (let li = 0; li < qLiterals.length; li++) touchedCount = accumulatePackedChannel(packedPostings.literals, qLiterals[li], 5.88, qLiteralIdfs[li], 0.5, 0.5, lenLiterals, avgObj.literals, docTables, touchedCount);
    for (let ei = 0; ei < qActiveExact.length; ei++) touchedCount = accumulatePackedChannel(packedPostings.exact_ident, qActiveExact[ei], BM25F_EXACT_IDENT_W, qExactIdfs[ei], 0.65, 0.35, lenExact, avgObj.exact_ident, docTables, touchedCount);
    if (topLimit > 0 && touchedCount > topLimit) {
        if (topKHeapIds.length < topLimit) { topKHeapIds = new Int32Array(topLimit); topKHeapScores = new Float64Array(topLimit); }
        for (let i = 0; i < topLimit; i++) {
            const id = fastPhase1Touched[i];
            topKHeapIds[i] = id;
            topKHeapScores[i] = fastPhase1ScoreBuf[id] * (isDoc[id] ? DOC_RANK_FACTOR : 1) * (1 + Math.min(0.2, pagerank[id] * 0.2));
            fastPhase1SeenBuf[id] = 0;
        }
        for (let i = (topLimit >>> 1) - 1; i >= 0; i--) siftDownMinTopK(topKHeapIds, topKHeapScores, topLimit, i);
        for (let i = topLimit; i < touchedCount; i++) {
            const id = fastPhase1Touched[i];
            const s = fastPhase1ScoreBuf[id] * (isDoc[id] ? DOC_RANK_FACTOR : 1) * (1 + Math.min(0.2, pagerank[id] * 0.2));
            fastPhase1SeenBuf[id] = 0;
            if (s > topKHeapScores[0] || (s === topKHeapScores[0] && id < topKHeapIds[0])) { topKHeapIds[0] = id; topKHeapScores[0] = s; siftDownMinTopK(topKHeapIds, topKHeapScores, topLimit, 0); }
        }
        const ids = new Array(topLimit);
        for (let i = 0; i < topLimit; i++) {
            const id = topKHeapIds[i];
            ids[i] = id;
            fastPhase1ScoreBuf[id] = topKHeapScores[i];
        }
        return ids.sort(comparePackedDocIds);
    }
    const cands = new Array(touchedCount);
    const needsSort = touchedCount > sortThreshold;
    for (let i = 0; i < touchedCount; i++) {
        const id = fastPhase1Touched[i];
        cands[i] = id;
        if (needsSort) fastPhase1ScoreBuf[id] = fastPhase1ScoreBuf[id] * (isDoc[id] ? DOC_RANK_FACTOR : 1) * (1 + Math.min(0.2, pagerank[id] * 0.2));
        fastPhase1SeenBuf[id] = 0;
    }
    if (needsSort) cands.sort(comparePackedDocIds);
    return cands;
}

function comparePackedDocIds(a, b) {
    return fastPhase1ScoreBuf[b] - fastPhase1ScoreBuf[a] || a - b;
}

function recordSelectedDocTermTf(tfByDoc, docId, prop, term, tf) {
    let entry = tfByDoc.get(docId);
    if (!entry) tfByDoc.set(docId, (entry = { name: null, path: null, sig: null, summary: null, literals: null, body: null, stem: null, exact_ident: null }));
    (entry[prop] ??= new Map()).set(term, tf);
}

function prepareSelectedDocMask(selectedDocIds, docTablesCap, tfByDoc) {
    const selCount = selectedDocIds.size;
    let maxDocId = docTablesCap;
    if (maxDocId <= 0) for (const id of selectedDocIds.keys()) if (id >= maxDocId) maxDocId = id + 1;
    if (packedSelectMaskBuf.length < maxDocId) packedSelectMaskBuf = new Uint8Array(Math.max(maxDocId, 1024));
    if (packedSelectSortedBuf.length < selCount) packedSelectSortedBuf = new Int32Array(Math.max(selCount, 512));
    const mask = packedSelectMaskBuf, sortedIds = packedSelectSortedBuf.subarray(0, selCount);
    let si = 0;
    for (const id of selectedDocIds.keys()) { sortedIds[si++] = id; if (id >= 0 && id < mask.length) mask[id] = 1; }
    sortedIds.sort();
    return { sortedIds, selCount, minSel: sortedIds[0], maxSel: sortedIds[selCount - 1], mask, bsearchThresh: selCount * 16, tfByDoc };
}

function findPackedLowerBound(packed, pairCount, minSel) {
    let lo = 0, hi = pairCount - 1;
    while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (packed[mid << 1] < minSel) lo = mid + 1;
        else hi = mid;
    }
    return lo << 1;
}

function scanPackedPostingByBinarySearch(packed, sel, prop, term) {
    const { sortedIds, selCount, tfByDoc } = sel;
    const pairCount = packed.length >>> 1;
    const lastId = packed[(pairCount - 1) << 1];
    for (let k = 0, lo = 0; k < selCount && lo < pairCount; k++) {
        const target = sortedIds[k];
        if (target > lastId) break;
        const gap = target - packed[lo << 1];
        if (gap < 0) continue;
        // One posting per distinct document, so each step advances the ID by at least one.
        let hi = Math.min(pairCount - 1, lo + gap);
        while (lo <= hi) {
            const mid = (lo + hi) >>> 1, d = packed[mid << 1];
            if (d < target) lo = mid + 1;
            else if (d > target) hi = mid - 1;
            else { recordSelectedDocTermTf(tfByDoc, target, prop, term, packed[(mid << 1) + 1]); lo = mid + 1; break; }
        }
    }
}

function scanPackedPostingLinear(packed, sel, prop, term) {
    const { minSel, maxSel, mask, tfByDoc } = sel;
    const pairCount = packed.length >>> 1;
    const startIdx = packed[0] < minSel && pairCount >= 32 ? findPackedLowerBound(packed, pairCount, minSel) : 0;
    for (let i = startIdx; i < packed.length; i += 2) {
        const docId = packed[i];
        if (docId > maxSel) break;
        if (docId >= 0 && docId < mask.length && mask[docId]) recordSelectedDocTermTf(tfByDoc, docId, prop, term, packed[i + 1]);
    }
}

function groupPackedPostingsForSelectedDocs(packedPostings, selectedDocIds, docTablesCap = 0) {
    const tfByDoc = new Map();
    if (!packedPostings || !selectedDocIds.size) return tfByDoc;
    const sel = prepareSelectedDocMask(selectedDocIds, docTablesCap, tfByDoc);
    try {
        for (const prop of ALL_CHANS) {
            const chanMap = packedPostings[prop];
            if (!(chanMap instanceof Map) || !chanMap.size) continue;
            for (const [term, packed] of chanMap) {
                const pairCount = packed.length >>> 1;
                if (!pairCount) continue;
                if (packed[(pairCount - 1) << 1] < sel.minSel || packed[0] > sel.maxSel) continue;
                if (pairCount > sel.bsearchThresh) scanPackedPostingByBinarySearch(packed, sel, prop, term);
                else scanPackedPostingLinear(packed, sel, prop, term);
            }
        }
    } finally {
        const { sortedIds, selCount, mask } = sel;
        for (let k = 0; k < selCount; k++) { const id = sortedIds[k]; if (id >= 0 && id < mask.length) mask[id] = 0; }
    }
    return tfByDoc;
}

function populateSqliteQueryIdfs(postingsData, qState) {
    const { docCount, avgLens, df } = postingsData;
    const dfltIdf = Math.log(1 + docCount), idf = new Map();
    const dfVal = (ch, t) => df?.[ch]?.get(t) ?? 0;
    const idfVal = (d) => (d > 0 ? Math.log(1 + docCount / (1 + d)) : dfltIdf);
    qState.qIdfs = qState.qTerms.map((t, i) => {
        const alt = qState.qAlts[i], stem = qState.qStems[i];
        const d = Math.max(dfVal("name", t), dfVal("path", t), dfVal("sig", t), dfVal("summary", t), dfVal("body", t), dfVal("name", alt), dfVal("body", alt), stem ? Math.round(dfVal("stem", stem) * 0.65) : 0);
        const w = idfVal(d); idf.set(t, w); return w;
    });
    qState.totalQueryIdf = qState.qIdfs.reduce((a, w) => a + w, 0) || 1;
    qState.qLiteralIdfs = qState.qLiterals.map((l) => { const w = idfVal(dfVal("literals", l)); idf.set(l, w); return w; });
    qState.qExactIdfs = qState.qActiveExact.map((e) => { const w = idfVal(dfVal("exact_ident", e)); if (!idf.has(e)) idf.set(e, w); return w; });
    const avgObj = { name: Math.max(1, avgLens?.name ?? 1), path: Math.max(1, avgLens?.path ?? 1), sig: Math.max(4, avgLens?.sig ?? 4), summary: Math.max(6, avgLens?.summary ?? 6), literals: Math.max(3, avgLens?.literals ?? 3), body: Math.max(1, avgLens?.body ?? 1), exact_ident: Math.max(8, avgLens?.exact_ident ?? 8) };
    return { idf, dfltIdf, avgObj };
}

function collectMultiScopeIdentDocIds(packedPostings, docTables) {
    const ids = new Set();
    const { cap, valid } = docTables;
    for (const ch of ["name", "path", "sig", "literals", "exact_ident"]) {
        const map = packedPostings[ch];
        if (!(map instanceof Map)) continue;
        for (const packed of map.values()) {
            for (let i = 0; i < packed.length; i += 2) {
                const docId = packed[i];
                if (docId > 0 && docId < cap && valid[docId]) ids.add(docId);
            }
        }
    }
    return ids;
}

function hydratePackedSqliteDocs(postingsData, inPrefix, scopes, qState, avgObj) {
    const { docCount } = postingsData;
    const isMultiScope = Boolean(scopes && scopes.length > 1);
    const isMegaSingle = !inPrefix && !isMultiScope && docCount >= 5000;
    const isLargeSingle = !inPrefix && !isMultiScope && docCount >= 2000;
    const isLargeMulti = !inPrefix && isMultiScope && docCount >= 2000;
    const kBase = isMegaSingle ? 64 : (isLargeSingle ? 96 : (isLargeMulti ? 160 : (inPrefix ? 480 : (isMultiScope ? 450 : 280))));
    const topLimit = isMegaSingle ? 88 : (isLargeSingle ? 128 : (isLargeMulti ? 220 : (inPrefix ? 521 : (isMultiScope ? 450 : 321))));
    const ranked = selectRankedDocIdsFromPacked(postingsData, qState, avgObj, topLimit, kBase);
    const chosen = ranked.length <= kBase ? ranked : ranked.slice(0, kBase);
    let preHasIdentByScope = null;
    if (isMultiScope && ranked.length > kBase) {
        const identIds = collectMultiScopeIdentDocIds(postingsData.packedPostings, postingsData.docTables);
        if (identIds.size > 0) {
            const overflowIdent = [];
            for (let i = kBase; i < ranked.length && overflowIdent.length < 128; i++) {
                if (identIds.has(ranked[i])) overflowIdent.push(ranked[i]);
            }
            const docs = postingsData.hydrateDocs(overflowIdent.length ? [...chosen, ...overflowIdent] : chosen);
            preHasIdentByScope = new Map();
            for (const [docId, dm] of docs) {
                if (!identIds.has(docId)) continue;
                preHasIdentByScope.set(scopeOf(dm.path, scopes).prefix, true);
            }
            return { docs, preHasIdentByScope, tfByDoc: groupPackedPostingsForSelectedDocs(postingsData.packedPostings, docs, postingsData.docTables.cap) };
        }
    }
    const docs = postingsData.hydrateDocs(chosen);
    return { docs, preHasIdentByScope, tfByDoc: groupPackedPostingsForSelectedDocs(postingsData.packedPostings, docs, postingsData.docTables.cap) };
}

function groupUnpackedSqlitePostings(postingsData) {
    const tfByDoc = new Map();
    if (postingsData.postings) {
        for (const prop of ALL_CHANS) {
            const cm = postingsData.postings[prop];
            if (cm instanceof Map) for (const [term, arr] of cm) for (const pair of arr) recordSelectedDocTermTf(tfByDoc, pair[0], prop, term, pair[1]);
        }
    }
    return { docs: postingsData.docs, tfByDoc };
}

function ensureDocNormSpan(dm) {
    let normSpan = dm._normSpan;
    if (normSpan !== undefined) return normSpan;
    normSpan = /^\d+(?:-\d+)?$/.test(String(dm.span ?? "")) ? `L${String(dm.span).replace(/-/, "-L")}` : dm.span;
    if ("_normSpan" in dm) dm._normSpan = normSpan;
    else Object.defineProperty(dm, "_normSpan", { value: normSpan, enumerable: false, configurable: true, writable: true });
    return normSpan;
}

function ensureDocLexStatic(dm, normSpan, node) {
    const owner = node.owner ?? "";
    let lex = dm._lexStatic;
    if (lex && lex.normSpan === normSpan && lex.owner === owner) return lex;
    lex = new SqliteDocLexStatic(dm, normSpan, node, owner);
    if ("_lexStatic" in dm) dm._lexStatic = lex;
    else Object.defineProperty(dm, "_lexStatic", { value: lex, enumerable: false, configurable: true, writable: true });
    return lex;
}

export function prepareSqlitePostingsScoring(opts) {
    const {
        postingsData, inPrefix, scopes, baseById, qState, testFactor, fileComplement,
        rawLexicalById, matchedTermsById, matchedStrongTermsById, anchorInfoById,
    } = opts;
    const { idf, dfltIdf, avgObj } = populateSqliteQueryIdfs(postingsData, qState);
    const { docs, preHasIdentByScope, tfByDoc } = postingsData.packedPostings && postingsData.docTables
        ? hydratePackedSqliteDocs(postingsData, inPrefix, scopes, qState, avgObj)
        : groupUnpackedSqlitePostings(postingsData);
    const extraById = new Map(), extraNodes = [], sqliteDocById = new Map();
    const sqliteAllLex = new Map();
    const sqliteScoreByScope = scopes && scopes.length > 1 ? new Map() : null;
    const sqliteHasIdentByScope = scopes && scopes.length > 1 ? (preHasIdentByScope ? new Map(preHasIdentByScope) : new Map()) : null;
    const scoreCtx = { qState, avgLens: avgObj, testFactor, fileComplement, rawLexicalById, matchedTermsById, matchedStrongTermsById, anchorInfoById };
    const cand = new SqliteLexCandidate();
    for (const [docId, docTfs] of tfByDoc) {
        const dm = docs?.get(docId);
        if (!dm || (inPrefix && !pathUnderPrefix(dm.path, inPrefix))) continue;
        const normSpan = ensureDocNormSpan(dm);
        const id = dm.nodeId ?? String(dm.id ?? docId ?? "");
        let node = baseById.get(id) ?? extraById.get(id);
        if (!node) {
            node = {
                id, path: dm.path, kind: dm.kind, name: dm.name, span: normSpan,
                signature: dm.signature, summary: dm.summary, exported: dm.exported,
                ...(dm.owner !== undefined ? { owner: dm.owner } : {}),
                ...(dm.dependency !== undefined ? { dependency: dm.dependency } : {}),
            };
            extraById.set(id, node);
            extraNodes.push(node);
        }
        const lex = ensureDocLexStatic(dm, normSpan, node);
        cand.reset(node, lex, docTfs);
        const total = scoreLexicalCandidate(cand, scoreCtx);
        if (total === null) continue;
        sqliteAllLex.set(id, total);
        sqliteDocById.set(id, new SqliteDocRecord(lex, docTfs));
        if (sqliteScoreByScope && scopes) {
            const sc = scopeOf(node.path, scopes).prefix;
            let m = sqliteScoreByScope.get(sc); if (!m) sqliteScoreByScope.set(sc, (m = new Map())); m.set(id, total);
            if (anchorInfoById.get(id)?.hasIdentMatch) sqliteHasIdentByScope.set(sc, true);
        }
    }
    return { effectiveById: createLayeredMapView(baseById, extraById), extraNodes, sqliteDocById, sqliteAllLex, sqliteScoreByScope, sqliteHasIdentByScope, idf, nDocs: postingsData.docCount, dfltIdf, avgLens: avgObj };
}
