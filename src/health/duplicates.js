/**
 * $O(N \log N)$ LOC-windowed exact (64-bit FNV-1a) and near-duplicate (token 4-gram Jaccard >= 0.82)
 * function/method detector powered by graph symbol spans.
 */
import { extname } from "node:path";
import { spanRange } from "../util/span.js";
import { getCachedFileEntry, setCachedFileEntry, statRepoFileFast } from "./incremental.js";
import { mintIssueId } from "./state.js";
import { SCORED_ZONES, UnionFind, hasInlineSuppression, stripCodeLines } from "./zones.js";

const MIN_DUP_LINES = 8;
const MIN_DUP_TOKENS = 24;
const JACCARD_THRESHOLD = 0.82;

const STOP_KEYWORDS = new Set([
    "function",
    "return",
    "const",
    "let",
    "var",
    "local",
    "def",
    "fn",
    "func",
    "public",
    "private",
    "protected",
    "static",
    "async",
    "await",
    "if",
    "else",
    "elif",
    "elseif",
    "then",
    "end",
    "for",
    "while",
    "do",
    "switch",
    "case",
    "default",
    "break",
    "continue",
    "try",
    "catch",
    "finally",
    "throw",
    "raise",
    "except",
    "import",
    "from",
    "export",
    "in",
    "and",
    "or",
    "not",
    "new",
    "typeof",
    "true",
    "false",
    "null",
    "nil",
    "none",
    "undefined",
    "self",
    "this",
]);

function stripCommentsPreserveStrings(lines, relPath = "") {
    return stripCodeLines(lines, { relPath, preserveStrings: true })
        .map((l) => l.trim())
        .filter(Boolean);
}

function collectParamNamesFromHeader(headerLines, locals) {
    const headerText = headerLines.join(" ");
    const openIdx = headerText.indexOf("(");
    if (openIdx < 0) return;
    let depth = 0;
    let closeIdx = -1;
    for (let i = openIdx; i < headerText.length; i++) {
        if (headerText[i] === "(") depth += 1;
        else if (headerText[i] === ")") {
            depth -= 1;
            if (depth === 0) {
                closeIdx = i;
                break;
            }
        }
    }
    if (closeIdx <= openIdx) return;
    for (const part of headerText.slice(openIdx + 1, closeIdx).split(",")) {
        const m = /^\s*(?:\*{1,2}|\.{3})?\s*([A-Za-z_$][A-Za-z0-9_$]*)/.exec(part);
        if (m && m[1] !== "self" && m[1] !== "this") locals.add(m[1]);
    }
}

function addCommaSeparatedLocals(rawList, locals, splitColon = false) {
    for (const id of rawList.split(",")) {
        const clean = (splitColon ? id.split(":")[0] : id).trim();
        if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(clean)) locals.add(clean);
    }
}

function collectLineDeclaredLocals(line, locals, isPy = false) {
    let m;
    // Luau / JS / TS / Rust / Go local variable declarations
    if ((m = /^(?:local\s+function|export\s+(?:async\s+)?function|function)\s+([A-Za-z_$][A-Za-z0-9_$]*)/.exec(line))) {
        locals.add(m[1]);
    } else if ((m = /^(?:local|const|let(?:\s+mut)?|var)\s+([A-Za-z_$][A-Za-z0-9_$,\s]*?)(?:\s*:[^=]+)?(?:\s*=|\s*;|\s*$)/.exec(line))) {
        addCommaSeparatedLocals(m[1], locals);
    } else if ((m = /^(?:const|let|var)\s*\{([^}]+)\}\s*=/.exec(line))) {
        addCommaSeparatedLocals(m[1], locals, true);
    } else if ((m = /^for\s+(?:\(\s*(?:const|let|var)\s+)?([A-Za-z_$][A-Za-z0-9_$,\s]*?)\s*(?:=|in\b|of\b)/.exec(line))) {
        addCommaSeparatedLocals(m[1], locals);
    } else if ((m = /^([A-Za-z_][A-Za-z0-9_]*)\s*:=/.exec(line))) {
        locals.add(m[1]);
    } else if (isPy && (m = /^([A-Za-z_][A-Za-z0-9_]*)\s*(?::\s*[A-Za-z0-9_[\]|.,\s]+)?=\s*(?!=)/.exec(line))) {
        // Only Python introduces local variables via bare assignment; in JS/TS/Luau/Go/Rust,
        // bare `x = ...` reassigns an outer/global variable whose name must be preserved.
        if (!STOP_KEYWORDS.has(m[1])) locals.add(m[1]);
    }
}

function extractDeclaredLocalsAndParams(headerLines, bodyLines, relPath = "") {
    const ext = extname(String(relPath || "")).toLowerCase();
    const isPy = ext === ".py" || ext === ".pyw";
    const locals = new Set();
    collectParamNamesFromHeader(headerLines, locals);
    for (const raw of bodyLines) {
        const line = raw.trim();
        if (line) collectLineDeclaredLocals(line, locals, isPy);
    }
    return locals;
}

function mapDuplicateTokenSymbol(tok, isMemberProp, declaredLocals, state) {
    if (STOP_KEYWORDS.has(tok) && !isMemberProp) {
        state.exactTokens.push(tok);
        state.structuralTokens.push(tok);
        return;
    }
    if (!isMemberProp && declaredLocals.has(tok)) {
        let mappedLocal = state.localIdMap.get(tok);
        if (!mappedLocal) {
            state.localSeq += 1;
            mappedLocal = `$LOC${state.localSeq}`;
            state.localIdMap.set(tok, mappedLocal);
        }
        state.exactTokens.push(mappedLocal);
    } else {
        // Preserve non-local callees, external globals, and member property names in exact clones.
        state.exactTokens.push(tok);
        state.externalVocab.add(tok);
    }
    let mappedStruct = state.structIdMap.get(tok);
    if (!mappedStruct) {
        state.structSeq += 1;
        mappedStruct = `$ID${state.structSeq}`;
        state.structIdMap.set(tok, mappedStruct);
    }
    state.structuralTokens.push(mappedStruct);
}

function buildExactAndStructuralTokens(lines, declaredLocals) {
    const rawText = lines.join("\n");
    const rawTokens =
        rawText.match(
            /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|\b\d+(?:\.\d+)?\b|[A-Za-z_$][A-Za-z0-9_$]*|[{}()[\].,:;+\-/*%=<>!&|?~]+/g,
        ) || [];

    const state = {
        exactTokens: [],
        structuralTokens: [],
        externalVocab: new Set(),
        localIdMap: new Map(),
        structIdMap: new Map(),
        localSeq: 0,
        structSeq: 0,
    };

    for (let i = 0; i < rawTokens.length; i++) {
        const tok = rawTokens[i];
        const prevTok = i > 0 ? rawTokens[i - 1] : "";
        const isMemberProp = prevTok === "." || prevTok === ":" || prevTok === "::";

        if (tok.startsWith('"') || tok.startsWith("'") || tok.startsWith("`")) {
            state.exactTokens.push(tok);
            state.structuralTokens.push("$STR");
        } else if (/^\d/.test(tok)) {
            state.exactTokens.push(tok);
            state.structuralTokens.push("$NUM");
        } else if (/^[A-Za-z_$]/.test(tok)) {
            mapDuplicateTokenSymbol(tok, isMemberProp, declaredLocals, state);
        } else {
            state.exactTokens.push(tok);
            state.structuralTokens.push(tok);
        }
    }

    return { exactTokens: state.exactTokens, structuralTokens: state.structuralTokens, externalVocab: state.externalVocab };
}

function externalVocabOverlap(arrA, arrB) {
    const lenA = arrA.length;
    const lenB = arrB.length;
    if (lenA === 0 && lenB === 0) return 1;
    let i = 0;
    let j = 0;
    let inter = 0;
    while (i < lenA && j < lenB) {
        const a = arrA[i];
        const b = arrB[j];
        if (a === b) {
            inter += 1;
            i += 1;
            j += 1;
        } else if (a < b) {
            i += 1;
        } else {
            j += 1;
        }
    }
    const union = lenA + lenB - inter;
    return union > 0 ? inter / union : 0;
}

function fnv1a53(str) {
    let h1 = 0x811c9dc5;
    let h2 = 0x9e3779b9;
    for (let i = 0; i < str.length; i++) {
        const c = str.charCodeAt(i);
        h1 = Math.imul(h1 ^ c, 0x01000193);
        h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b);
    }
    return ((h1 >>> 0) & 0x1fffff) * 0x100000000 + (h2 >>> 0);
}

function fnv1aHex16(str) {
    let h1 = 0x811c9dc5;
    let h2 = 0x9e3779b9;
    for (let i = 0; i < str.length; i++) {
        const c = str.charCodeAt(i);
        h1 = Math.imul(h1 ^ c, 0x01000193);
        h2 = Math.imul(h2 ^ (c + 31), 0x85ebca6b);
    }
    return (h1 >>> 0).toString(16).padStart(8, "0") + (h2 >>> 0).toString(16).padStart(8, "0");
}

function buildShingles(tokens, k = 4) {
    const set = new Set();
    if (tokens.length < k) {
        set.add(fnv1a53(tokens.join(" ")));
        return [...set];
    }
    for (let i = 0; i <= tokens.length - k; i++) {
        const gram = `${tokens[i]}\x00${tokens[i + 1]}\x00${tokens[i + 2]}\x00${tokens[i + 3]}`;
        set.add(fnv1a53(gram));
    }
    return [...set].sort((a, b) => a - b);
}

function jaccard(arrA, arrB) {
    const lenA = arrA.length;
    const lenB = arrB.length;
    if (lenA === 0 || lenB === 0) return 0;
    const minRatio = lenA <= lenB ? lenA / lenB : lenB / lenA;
    if (minRatio < JACCARD_THRESHOLD) return 0;
    let i = 0;
    let j = 0;
    let intersection = 0;
    while (i < lenA && j < lenB) {
        const a = arrA[i];
        const b = arrB[j];
        if (a === b) {
            intersection += 1;
            i += 1;
            j += 1;
        } else if (a < b) {
            i += 1;
        } else {
            j += 1;
        }
    }
    const union = lenA + lenB - intersection;
    return union > 0 ? intersection / union : 0;
}

function sliceFunctionBodyAfterSignature(bodyLines) {
    if (bodyLines.length <= 2) return bodyLines;
    let parenBalance = 0;
    let sawOpenParen = false;
    const maxHeaderLines = Math.min(10, bodyLines.length - 1);
    for (let i = 0; i < maxHeaderLines; i++) {
        const line = bodyLines[i];
        for (let c = 0; c < line.length; c++) {
            if (line[c] === "(") {
                parenBalance += 1;
                sawOpenParen = true;
            } else if (line[c] === ")") {
                parenBalance = Math.max(0, parenBalance - 1);
            }
        }
        if (!sawOpenParen || parenBalance === 0) {
            let nextIdx = i + 1;
            if (nextIdx < bodyLines.length - 1 && bodyLines[nextIdx].trim() === "{") {
                nextIdx += 1;
            }
            return bodyLines.slice(nextIdx);
        }
    }
    return bodyLines.slice(1);
}

function buildDuplicateCandidate(node, fileLines, seenFileSpan) {
    if (node.aliasOf || (node.kind !== "function" && node.kind !== "method")) return null;
    const range = spanRange(node.span);
    if (!range) return null;
    const spanKey = `${node.path}::${range.start}-${range.end}`;
    if (seenFileSpan.has(spanKey)) return null;
    seenFileSpan.add(spanKey);

    const loc = range.end - range.start + 1;
    if (loc < MIN_DUP_LINES) return null;
    if (!fileLines || hasInlineSuppression(fileLines, range.start, "duplicates")) return null;

    const bodyLines = fileLines.slice(range.start - 1, range.end);
    const bodyAfterSig = sliceFunctionBodyAfterSignature(bodyLines);
    const headerCount = Math.max(1, bodyLines.length - bodyAfterSig.length);
    const innerLines = stripCommentsPreserveStrings(bodyAfterSig, node.path);
    if (innerLines.length < MIN_DUP_LINES - 2) return null;

    const declaredLocals = extractDeclaredLocalsAndParams(bodyLines.slice(0, headerCount), innerLines, node.path);
    const { exactTokens, structuralTokens, externalVocab } = buildExactAndStructuralTokens(innerLines, declaredLocals);
    if (structuralTokens.length < MIN_DUP_TOKENS) return null;

    return {
        node,
        path: node.path,
        name: node.name,
        span: node.span,
        start: range.start,
        end: range.end,
        loc,
        exactHash: fnv1aHex16(exactTokens.join(" ")),
        structHash: fnv1aHex16(structuralTokens.join(" ")).slice(0, 8),
        shingles: buildShingles(structuralTokens, 4),
        externalVocab: [...externalVocab].sort(),
    };
}

function serializeDuplicateCandidate(c) {
    return {
        path: c.path,
        name: c.name,
        span: c.span,
        start: c.start,
        end: c.end,
        loc: c.loc,
        exactHash: c.exactHash,
        structHash: c.structHash,
        shingles: c.shingles,
        externalVocab: c.externalVocab,
    };
}

function hydrateDuplicateCandidate(raw) {
    return {
        path: raw.path,
        name: raw.name,
        span: raw.span,
        start: raw.start,
        end: raw.end,
        loc: raw.loc,
        exactHash: raw.exactHash,
        structHash: raw.structHash,
        shingles: Array.isArray(raw.shingles) ? raw.shingles : [],
        externalVocab: Array.isArray(raw.externalVocab) ? raw.externalVocab : [],
    };
}

function indexDuplicateFileSymbols(graph) {
    const symsByFile = new Map();
    const fileHashByPath = new Map();
    for (const node of graph.nodes) {
        if (node.kind === "file") {
            if (node.path) fileHashByPath.set(node.path, node.body_hash || graph?.fileHashes?.get(node.path) || null);
            continue;
        }
        if (node.aliasOf || (node.kind !== "function" && node.kind !== "method") || !node.path) continue;
        let list = symsByFile.get(node.path);
        if (!list) {
            list = [];
            symsByFile.set(node.path, list);
        }
        list.push(node);
    }
    return { symsByFile, fileHashByPath };
}

function collectFileDuplicateCandidates(relPath, syms, readLines, seenFileSpan, cacheCtx) {
    const { scanCache, rootDir, fileHash } = cacheCtx;
    const useCache = Boolean(scanCache && rootDir);
    const fileStat = useCache ? statRepoFileFast(rootDir, relPath) : null;
    if (useCache && (fileHash || fileStat)) {
        const cached = getCachedFileEntry(scanCache, relPath, "duplicates", fileHash, fileStat);
        if (cached && cached.symCount === syms.length && Array.isArray(cached.items)) {
            return cached.items.map(hydrateDuplicateCandidate);
        }
    }
    const fileLines = readLines(relPath);
    const fileCands = [];
    if (fileLines) {
        for (const sym of syms) {
            const cand = buildDuplicateCandidate(sym, fileLines, seenFileSpan);
            if (cand) fileCands.push(cand);
        }
    }
    if (useCache && (fileHash || fileStat)) {
        setCachedFileEntry(scanCache, relPath, "duplicates", fileHash, fileStat, {
            symCount: syms.length,
            items: fileCands.map(serializeDuplicateCandidate),
        });
    }
    return fileCands;
}

function collectDuplicateCandidates(graph, readLines, zoneMap, ignoreRules, opts = {}) {
    const { symsByFile, fileHashByPath } = indexDuplicateFileSymbols(graph);
    const scanCache = opts?.scanCache || null;
    const rootDir = opts?.rootDir || null;
    const seenFileSpan = new Set();
    const candidates = [];

    for (const [relPath, syms] of symsByFile.entries()) {
        if (!SCORED_ZONES.has(zoneMap.get(relPath) || "production") || ignoreRules.isIgnored(relPath, "duplicates")) {
            continue;
        }
        const fileHash = scanCache && rootDir ? fileHashByPath.get(relPath) || null : null;
        const fileCands = collectFileDuplicateCandidates(relPath, syms, readLines, seenFileSpan, {
            scanCache, rootDir, fileHash,
        });
        for (const cand of fileCands) candidates.push(cand);
    }
    return candidates;
}

function sortCloneMembers(members) {
    return [...members].sort(
        (a, b) =>
            String(a.path).localeCompare(String(b.path)) ||
            (a.start || 0) - (b.start || 0) ||
            String(a.name).localeCompare(String(b.name)),
    );
}

function findCloneDrift(members, gitHistory) {
    const coChanges = gitHistory?.coChanges;
    if (!coChanges || typeof coChanges !== "object") return null;
    const files = [...new Set(members.map((m) => String(m.path || "").replace(/\\/g, "/")).filter(Boolean))];
    if (files.length < 2) return null;

    let best = null;
    for (let i = 0; i < files.length; i++) {
        const fA = files[i];
        const partners = coChanges[fA] || [];
        for (let j = i + 1; j < files.length; j++) {
            const fB = files[j];
            const entry =
                partners.find((p) => String(p.partner || "").replace(/\\/g, "/") === fB) ||
                (coChanges[fB] || []).find((p) => String(p.partner || "").replace(/\\/g, "/") === fA);
            if (!entry) continue;
            const coCommits = Number(entry.coCommits || 0);
            const couplingRatio = Number(entry.couplingRatio || 0);
            if (coCommits >= 3 || couplingRatio >= 0.3) {
                if (!best || coCommits > best.co_commits) {
                    best = {
                        file_a: fA,
                        file_b: fB,
                        co_commits: coCommits,
                        coupling_ratio: couplingRatio,
                    };
                }
            }
        }
    }
    return best;
}

function buildPrefixFilteredShingleIndex(remaining) {
    // Exact Prefix Filtering over pre-sorted ascending 53-bit shingle hashes:
    // Any two sets A and B with Jaccard(A, B) >= T MUST share at least one shingle
    // within the prefix of length `|A| - ceil(T * |A|) + 1`.
    // Zero per-scan sorting and zero Set allocations across hundreds of thousands of shingles!
    const shingleIndex = new Map();
    const prefixLens = new Int32Array(remaining.length);
    for (let i = 0; i < remaining.length; i++) {
        const arr = remaining[i].c.shingles;
        const len = arr.length;
        const minOverlap = Math.max(1, Math.ceil(JACCARD_THRESHOLD * len));
        const prefixLen = Math.min(len, len - minOverlap + 1);
        prefixLens[i] = prefixLen;
        for (let p = 0; p < prefixLen; p++) {
            const sh = arr[p];
            let list = shingleIndex.get(sh);
            if (!list) {
                list = [];
                shingleIndex.set(sh, list);
            }
            list.push(i);
        }
    }
    return { shingleIndex, prefixLens };
}

function collectMatchingPeerIndices(base, i, prefixLens, shingleIndex, remaining) {
    const baseLen = base.shingles.length;
    const minSize = Math.ceil(baseLen * JACCARD_THRESHOLD);
    const maxSize = Math.floor(baseLen / JACCARD_THRESHOLD);
    const seen = new Set();
    const candJs = [];
    const arr = base.shingles;
    const prefLen = prefixLens[i];
    for (let p = 0; p < prefLen; p++) {
        const list = shingleIndex.get(arr[p]);
        if (!list) continue;
        for (let k = 0; k < list.length; k++) {
            const j = list[k];
            if (j <= i || seen.has(j)) continue;
            const otherSize = remaining[j].c.shingles.length;
            if (otherSize < minSize || otherSize > maxSize) continue;
            seen.add(j);
            candJs.push(j);
        }
    }
    return candJs.sort((a, b) => a - b);
}

function tryMergeDuplicatePair(i, j, remaining, uf, repIdxByRoot, maxSimByIdx, maxVocabOverlapByIdx) {
    const base = remaining[i].c;
    const other = remaining[j].c;
    if (other.path === base.path && other.name === base.name && other.start === base.start) return;
    const sim = jaccard(base.shingles, other.shingles);
    if (sim < JACCARD_THRESHOLD) return;
    const vocabOverlap = externalVocabOverlap(base.externalVocab, other.externalVocab);
    if (vocabOverlap < 0.5) return;

    const rootA = uf.find(i);
    const rootB = uf.find(j);
    if (rootA !== rootB) {
        const repA = remaining[repIdxByRoot.get(rootA) ?? rootA].c;
        const repB = remaining[repIdxByRoot.get(rootB) ?? rootB].c;
        const repSim = jaccard(repA.shingles, repB.shingles);
        const repVocab = externalVocabOverlap(repA.externalVocab, repB.externalVocab);
        const minRepLoc = Math.min(repA.loc, repB.loc);
        const maxRepLoc = Math.max(repA.loc, repB.loc);
        if (repSim < JACCARD_THRESHOLD || repVocab < 0.5 || maxRepLoc > Math.ceil(minRepLoc / 0.7)) return;
        const chosenRep = repIdxByRoot.get(rootA) ?? rootA;
        uf.union(i, j);
        repIdxByRoot.set(uf.find(i), chosenRep);
    }
    maxSimByIdx.set(i, Math.max(maxSimByIdx.get(i) || 0, sim));
    maxSimByIdx.set(j, Math.max(maxSimByIdx.get(j) || 0, sim));
    maxVocabOverlapByIdx.set(i, Math.max(maxVocabOverlapByIdx.get(i) || 0, vocabOverlap));
    maxVocabOverlapByIdx.set(j, Math.max(maxVocabOverlapByIdx.get(j) || 0, vocabOverlap));
}

function unionNearDuplicatePairs(remaining, uf, maxSimByIdx, maxVocabOverlapByIdx) {
    const { shingleIndex, prefixLens } = buildPrefixFilteredShingleIndex(remaining);
    const repIdxByRoot = new Map();
    for (let i = 0; i < remaining.length; i++) repIdxByRoot.set(i, i);

    for (let i = 0; i < remaining.length; i++) {
        const base = remaining[i].c;
        const maxLoc = Math.ceil(base.loc / 0.7);
        for (const j of collectMatchingPeerIndices(base, i, prefixLens, shingleIndex, remaining)) {
            if (remaining[j].c.loc > maxLoc) break;
            tryMergeDuplicatePair(i, j, remaining, uf, repIdxByRoot, maxSimByIdx, maxVocabOverlapByIdx);
        }
    }
}

function buildNearDuplicateIssue(compIndices, remaining, maxSimByIdx, maxVocabOverlapByIdx, gitHistory, usedIds) {
    const cluster = sortCloneMembers(compIndices.map((idx) => remaining[idx].c));
    let bestVocabOverlap = 0;
    let bestSim = JACCARD_THRESHOLD;
    for (const idx of compIndices) {
        bestVocabOverlap = Math.max(bestVocabOverlap, maxVocabOverlapByIdx.get(idx) || 0);
        bestSim = Math.max(bestSim, maxSimByIdx.get(idx) || 0);
    }
    if (bestVocabOverlap < 0.5) return null;

    const primary = cluster[0];
    const peerList = cluster.slice(1).map((m) => `${m.path}:${m.span} (${m.name})`).join(", ");
    const pct = Math.round(bestSim * 100);
    const cloneDrift = findCloneDrift(cluster, gitHistory);
    const driftSuffix = cloneDrift
        ? ` [clone_drift: ${cloneDrift.file_a} <-> ${cloneDrift.file_b} co-changed in ${cloneDrift.co_commits} commits]`
        : "";

    let issueId = mintIssueId("duplicates", primary.path, `${primary.name}::near_${primary.structHash}`);
    let ord = 2;
    while (usedIds?.has(issueId)) {
        issueId = mintIssueId("duplicates", primary.path, `${primary.name}::near_${primary.structHash}_${ord}`);
        ord += 1;
    }
    usedIds?.add(issueId);

    return {
        id: issueId,
        detector: "duplicates",
        category: "duplicates",
        dimension: "duplication",
        tier: cloneDrift ? "T2" : "T3",
        confidence: bestSim >= 0.9 && bestVocabOverlap >= 0.5 ? "high" : "medium",
        severity: cloneDrift || cluster.length >= 3 || primary.loc >= 30 ? "high" : "medium",
        file: primary.path,
        symbol: primary.name,
        line: primary.start,
        end_line: primary.end,
        span: primary.span,
        identifier: primary.name,
        similarity: Number(bestSim.toFixed(2)),
        kind: "near_duplicate",
        ...(cloneDrift ? { clone_drift: cloneDrift } : {}),
        detail: {
            cluster_size: cluster.length,
            ...(cloneDrift ? { clone_drift: cloneDrift } : {}),
        },
        members: cluster.map((m) => ({
            file: m.path,
            name: m.name,
            span: m.span,
            loc: m.loc,
        })),
        summary: `Near-duplicate function cluster (${pct}% token similarity across ${cluster.length} functions): ${primary.name} and ${peerList}${driftSuffix}`,
        suggestion: `Consolidate the shared control flow between ${primary.name} and ${peerList} into a parameterized helper.`,
    };
}

function collectNearDuplicateIssues(candidates, clusteredIndices, issues, gitHistory = null, fileFilter = null) {
    const remaining = candidates
        .map((c, idx) => ({ c, idx }))
        .filter((x) => !clusteredIndices.has(x.idx))
        .sort((a, b) => a.c.loc - b.c.loc);

    const uf = new UnionFind();
    const maxSimByIdx = new Map();
    const maxVocabOverlapByIdx = new Map();
    unionNearDuplicatePairs(remaining, uf, maxSimByIdx, maxVocabOverlapByIdx);

    const usedIds = new Set(issues.map((i) => i.id));
    for (const compIndices of uf.components()) {
        if (compIndices.length < 2) continue;
        if (fileFilter && !compIndices.some((idx) => fileFilter(remaining[idx].c.path))) continue;
        const issue = buildNearDuplicateIssue(compIndices, remaining, maxSimByIdx, maxVocabOverlapByIdx, gitHistory, usedIds);
        if (issue) issues.push(issue);
    }
}

/**
 * Detect exact and near-duplicate functions/methods across scored files in `graph`.
 */
export function detectDuplicates(graph, readLines, zoneMap, ignoreRules, gitHistory = null, fileFilter = null, opts = {}) {
    const candidates = collectDuplicateCandidates(graph, readLines, zoneMap, ignoreRules, opts);
    const issues = [];
    const clusteredIndices = new Set();

    const byHash = new Map();
    candidates.forEach((c, idx) => {
        let group = byHash.get(c.exactHash);
        if (!group) {
            group = [];
            byHash.set(c.exactHash, group);
        }
        group.push(idx);
    });

    for (const [hash, indices] of byHash.entries()) {
        if (indices.length < 2) continue;
        for (const i of indices) clusteredIndices.add(i);
        const members = sortCloneMembers(indices.map((i) => candidates[i]));
        if (fileFilter && !members.some((m) => fileFilter(m.path))) continue;
        const primary = members[0];
        const peerList = members
            .slice(1)
            .map((m) => `${m.path}:${m.span} (${m.name})`)
            .join(", ");
        const cloneDrift = findCloneDrift(members, gitHistory);
        const driftSuffix = cloneDrift
            ? ` [clone_drift: ${cloneDrift.file_a} <-> ${cloneDrift.file_b} co-changed in ${cloneDrift.co_commits} commits]`
            : "";

        issues.push({
            id: mintIssueId("duplicates", primary.path, `${primary.name}_${hash.slice(0, 8)}`),
            detector: "duplicates",
            category: "duplicates",
            dimension: "duplication",
            tier: cloneDrift ? "T2" : "T3",
            confidence: "high",
            severity: cloneDrift || members.length >= 3 || primary.loc >= 25 ? "high" : "medium",
            file: primary.path,
            symbol: primary.name,
            line: primary.start,
            end_line: primary.end,
            span: primary.span,
            identifier: primary.name,
            similarity: 1.0,
            kind: "exact_duplicate",
            ...(cloneDrift ? { clone_drift: cloneDrift } : {}),
            detail: {
                cluster_size: members.length,
                ...(cloneDrift ? { clone_drift: cloneDrift } : {}),
            },
            members: members.map((m) => ({
                file: m.path,
                name: m.name,
                span: m.span,
                loc: m.loc,
            })),
            summary: `Exact structural duplicate across ${members.length} functions (${primary.loc} LOC each): ${primary.name} mirrors ${peerList}${driftSuffix}`,
            suggestion: `Extract a shared helper for ${primary.name} and its ${members.length - 1} duplicate(s) (${peerList}) and call it from each site.`,
        });
    }

    collectNearDuplicateIssues(candidates, clusteredIndices, issues, gitHistory, fileFilter);

    return {
        issues,
        potential: Math.max(1, candidates.length),
    };
}
