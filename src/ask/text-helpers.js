/** Lightweight snippet redundancy & near-target suggestion helpers. */
import { basename } from "node:path";
import { isFileLikeNode } from "../util/fs.js";
import { pathUnderPrefix } from "../util/paths.js";
import { stemToken, tokenize } from "./tokenize.js";

const flatAlnum = (s) => String(s ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");
const tokStemSet = (text) => new Set(tokenize(text).flatMap((t) => [t, stemToken(t)]));
const matchesPrefix = (a, b) => Boolean(a && (a.startsWith(b) || b.startsWith(a)));

export function isRepeatedCaller(relation, callSites) {
    if (!callSites?.length || !relation?.startsWith("← ") || !relation.endsWith(")")) return false;
    const label = relation.slice(2);
    return callSites.some((cs) => cs === label || cs.startsWith(label + " → ") || cs.startsWith(label + " ["));
}

export function isRedundantSnippet(snippet, code, pointer = null) {
    const snip = snippet && code ? snippet.trim() : "";
    if (!snip) return false;
    const codeLines = code.split("\n");
    const ptrMatch = typeof pointer === "string" ? /:L?(\d+)(?:-L?\d+)?$/.exec(pointer) : null;
    if (ptrMatch) {
        const bare = `${ptrMatch[1]}:`;
        const legacy = `L${ptrMatch[1]}:`;
        const target = codeLines.find((l) => l.startsWith(bare) || l.startsWith(legacy));
        if (target) {
            return matchesPrefix(target.slice(target.startsWith(legacy) ? legacy.length : bare.length).trim(), snip);
        }
    }
    for (const raw of codeLines) {
        const t = raw.trim();
        if (!t || t.startsWith("//") || t.startsWith("…")) continue;
        const cleaned = t.replace(/^L?\d+(?:#[0-9a-f]{2})?:\s*/, "").trim();
        if (cleaned) return matchesPrefix(cleaned, snip);
    }
    return false;
}

function boundedEditDistance(a, b, maxDist) {
    const la = a.length, lb = b.length;
    if (Math.abs(la - lb) > maxDist) return maxDist + 1;
    let prevPrev = null;
    let prev = Array.from({ length: lb + 1 }, (_, j) => j);
    for (let i = 1; i <= la; i++) {
        const curr = [i];
        let rowMin = i;
        const ca = a.charCodeAt(i - 1);
        for (let j = 1; j <= lb; j++) {
            let val = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + (ca === b.charCodeAt(j - 1) ? 0 : 1));
            if (prevPrev && i > 1 && j > 1 && ca === b.charCodeAt(j - 2) && a.charCodeAt(i - 2) === b.charCodeAt(j - 1)) {
                val = Math.min(val, prevPrev[j - 2] + 1);
            }
            curr.push(val);
            if (val < rowMin) rowMin = val;
        }
        if (rowMin > maxDist) return maxDist + 1;
        prevPrev = prev;
        prev = curr;
    }
    return prev[lb];
}

const MAX_EDIT_DIST_LEN = 64;
const MAX_FUZZY_SCAN_NODES = 4000;

function scoreNearCandidate(qFlat, qToks, candRaw, allowEditDist = true) {
    const cFlat = flatAlnum(candRaw);
    if (!qFlat || !cFlat) return 0;
    if (qFlat === cFlat) return 0.98;
    const minLen = Math.min(qFlat.length, cFlat.length);
    const maxLen = Math.max(qFlat.length, cFlat.length);
    let best = 0;
    if (qToks.size) {
        const cToks = tokStemSet(candRaw);
        let shared = 0;
        for (const qt of qToks) if (cToks.has(qt)) shared++;
        if (shared > 0) best = (2 * shared) / (qToks.size + cToks.size);
    }
    if (minLen >= 3 && (cFlat.includes(qFlat) || qFlat.includes(cFlat))) {
        best = Math.max(best, (cFlat.startsWith(qFlat) || cFlat.endsWith(qFlat) ? 0.66 : 0.56) + 0.3 * (minLen / maxLen));
    }
    if (!allowEditDist || qFlat.length > MAX_EDIT_DIST_LEN || cFlat.length > MAX_EDIT_DIST_LEN) return best;
    const maxDist = Math.max(2, Math.floor(maxLen * 0.45));
    if (Math.abs(qFlat.length - cFlat.length) > maxDist || minLen / maxLen < 0.45) return best;
    const dist = boundedEditDistance(qFlat, cFlat, maxDist);
    return dist <= maxDist ? Math.max(best, 1 - dist / maxLen) : best;
}

export function suggestClosestFiles(query, paths, max = 3) {
    const qNorm = String(query ?? "").replace(/\\/g, "/").replace(/^\.?\/+/, "").trim();
    const qBase = basename(qNorm);
    const qFlatBase = flatAlnum(qBase);
    if (!qFlatBase) return [];
    const qFlatFull = flatAlnum(qNorm);
    const qFlatStem = flatAlnum(qBase.replace(/\.[a-z0-9]+$/i, ""));
    const qToks = tokStemSet(qNorm);
    const hasSlash = qNorm.includes("/");
    const hasExt = /\.[a-z0-9]+$/i.test(qBase);
    return paths
        .map((p) => {
            const pBase = basename(p);
            const sBase = scoreNearCandidate(hasExt ? qFlatBase : qFlatStem, qToks, hasExt ? pBase : pBase.replace(/\.[a-z0-9]+$/i, ""));
            return { p, s: hasSlash ? Math.max(scoreNearCandidate(qFlatFull, qToks, p), sBase * 0.9) : sBase };
        })
        .filter((x) => x.s >= 0.44)
        .sort((a, b) => b.s - a.s || a.p.length - b.p.length || a.p.localeCompare(b.p))
        .slice(0, max)
        .map((x) => x.p);
}

export function suggestClosestSymbols(query, nodes, opts = {}) {
    const max = opts.max ?? 3;
    const qStr = String(query ?? "").trim();
    const qFlatBare = flatAlnum(qStr.split(/[.:#]/).pop() ?? qStr);
    if (!qFlatBare) return [];
    const qFlatFull = flatAlnum(qStr);
    const qToks = tokStemSet(qStr);
    const hasQual = /[.:#]/.test(qStr);
    const bestByLabel = new Map();
    const allowEditDist = nodes.length <= MAX_FUZZY_SCAN_NODES && qFlatBare.length <= MAX_EDIT_DIST_LEN;
    for (let i = 0; i < nodes.length; i++) {
        const n = nodes[i];
        if (!n?.name || isFileLikeNode(n)) continue;
        const bare = n.name.split(/[.:#]/).pop() ?? n.name;
        const qual = n.owner && !/[.:#]/.test(n.name) ? `${n.owner}.${bare}` : n.name;
        const useEd = allowEditDist || i < MAX_FUZZY_SCAN_NODES;
        const s = Math.max(scoreNearCandidate(qFlatBare, qToks, bare, useEd), hasQual ? scoreNearCandidate(qFlatFull, qToks, qual, useEd) : 0) + (n.exported ? 0.02 : 0);
        if (s < 0.45) continue;
        const suffix = opts.withSpan && n.span ? ` (${n.span})` : opts.withPath && n.path ? ` (${n.path}${n.span ? `:${n.span}` : ""})` : "";
        const label = `${qual}${suffix}`;
        if (s > (bestByLabel.get(label) ?? 0)) bestByLabel.set(label, s);
    }
    return [...bestByLabel.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, max).map(([label]) => label);
}

export function suggestNearTargets(graph, query, inPrefix, max = 3) {
    if (!graph?.nodes?.length) return [];
    const scoped = inPrefix ? graph.nodes.filter((n) => pathUnderPrefix(n.path, inPrefix)) : graph.nodes;
    const q = String(query ?? "").trim();
    const sepPos = /^[A-Za-z]:[\\/]/.test(q) ? q.indexOf(":", 2) : q.indexOf(":");
    const getPaths = () => [...new Set(scoped.map((n) => n.path).filter(Boolean))];
    if (sepPos > 0 && !q.includes("::") && (q.slice(0, sepPos).includes("/") || /\.[a-z0-9]{1,5}$/i.test(q.slice(0, sepPos)))) {
        const filePart = q.slice(0, sepPos);
        const allPaths = getPaths();
        const targetFile = allPaths.find((p) => p === filePart || p.endsWith(`/${filePart}`)) ?? suggestClosestFiles(filePart, allPaths, 2)[0];
        if (targetFile) {
            const syms = suggestClosestSymbols(q.slice(sepPos + 1), scoped.filter((n) => n.path === targetFile && !isFileLikeNode(n)), { max });
            if (syms.length) return syms.map((s) => `${targetFile}:${s}`);
        }
    }
    if (q.includes("/") || (/\.[a-z0-9]{1,5}$/i.test(q) && !q.includes("#"))) {
        const fileHits = suggestClosestFiles(q, getPaths(), max);
        if (fileHits.length) return fileHits;
    }
    return suggestClosestSymbols(q, scoped, { max });
}

/** A fence longer than any run of backticks in the code. */
export const markdownFence = (code) => "`".repeat(Math.max(2, ...(String(code ?? "").match(/`{3,}/g) ?? []).map((run) => run.length)) + 1);
