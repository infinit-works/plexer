/**
 * Same-file helper discovery, scoring, attachment, and edit-envelope packing (`src/ask/inline/helpers.js`).
 */
import { basename } from "node:path";
import { isFileLikeNode } from "../../util/fs.js";
import { isTestPath } from "../../util/paths.js";
import { hasInlinedLine, parseSpan } from "../../util/spans.js";
import { sliceSpan, synthesizeCrux } from "../crux.js";
import { stemToken, tokenize } from "../tokenize.js";
import {
    ESC_RE, GENERIC_HELPER_VERB_TOKENS, GUARD_CONST_RE, TINY_TYPE_OR_PROP_KINDS, isTypeKind,
    prependFileConstants, prependMatchingFileConstants,
} from "./constants.js";
import { isSpanFullyInlined, recordInlinedCode } from "./fit.js";

function addGraphHelperNeighbours(fromId, hop, allowCallers, viaTinyCallee, node, sPath, srcIdx, shownPointers, sameFileCands, allowCrossCallers = false) {
    const outIds = srcIdx.outCallsById.get(fromId) ?? [];
    const inIds = allowCallers ? (srcIdx.inCallsById.get(fromId) ?? []) : [];
    for (const nid of [...outIds, ...inIds]) {
        if (nid === node.id || sameFileCands.has(nid)) continue;
        const nn = srcIdx.byId.get(nid);
        if (!nn || isFileLikeNode(nn)) continue;
        const isSameFile = nn.path === sPath, isCallee = outIds.includes(nid);
        if (!isSameFile && !isCallee && !(allowCrossCallers && hop === 1 && !isTestPath(nn.path))) continue;
        const ptr = `${nn.path}:${nn.span}`;
        if (shownPointers.has(ptr)) continue;
        sameFileCands.set(nid, { node: nn, ptr, hop, isSameFile, isCallee, allowCrossCaller: Boolean(allowCrossCallers && !isCallee && hop === 1), viaTinyCallee: viaTinyCallee && isCallee, fromGraph: true });
    }
}

function ensureNodeHelperMatcher(nn) {
    if (nn._helperMatcher !== undefined) return nn._helperMatcher;
    const rawName = nn.name ?? "", escaped = rawName.replace(ESC_RE, "\\$&");
    let matcher = null;
    if (escaped) {
        const rawBare = rawName.split(/[.:]/).pop() ?? "", bareEsc = rawBare.replace(ESC_RE, "\\$&");
        matcher = {
            needle: rawBare || rawName,
            directRe: new RegExp(`\\b${escaped}\\s*\\(`),
            bareRe: bareEsc.length >= 4 && bareEsc !== escaped ? new RegExp(`[:.]${bareEsc}\\s*\\(`) : null,
            dottedRe: rawName.includes(".") ? new RegExp(`\\b${escaped}\\b`) : null,
        };
    }
    Object.defineProperty(nn, "_helperMatcher", { value: matcher, enumerable: false, configurable: true, writable: true });
    return matcher;
}

function countQueryTokMatches(text, qTerms, qStems, nn = null) {
    let pairs;
    if (nn) {
        if (nn._nameTokPairs === undefined) {
            const p = [];
            for (const t of new Set(tokenize(nn.name))) { const st = stemToken(t); p.push([t, st.length >= 4 ? st : ""]); }
            Object.defineProperty(nn, "_nameTokPairs", { value: p, enumerable: false, configurable: true, writable: true });
        }
        pairs = nn._nameTokPairs;
    } else {
        pairs = [...new Set(tokenize(text))].map((t) => { const st = stemToken(t); return [t, st.length >= 4 ? st : ""]; });
    }
    let count = 0;
    for (const [t, st] of pairs) if (qTerms.has(t) || (st && qStems.has(st))) count++;
    return count;
}

const LUA_EXT_RE = /\.luau?$/i;

function stripLineComment(line, isLua) {
    let quote = null;
    for (let i = 0; i < line.length; i++) {
        const ch = line[i];
        if (quote) {
            if (ch === "\\" && i + 1 < line.length) { i++; continue; }
            if (ch === quote) quote = null;
            continue;
        }
        if (ch === '"' || ch === "'" || ch === "`") { quote = ch; continue; }
        if (isLua && ch === "-" && line[i + 1] === "-") return line.slice(0, i);
        if (!isLua && ch === "/" && line[i + 1] === "/") return line.slice(0, i);
    }
    return line;
}

function scanTextHelperCalls(lines, sPath, nodeId, startLine, endLine, hop, viaTinyCallee, nodesByPath, shownPointers, sameFileCands) {
    const isLua = LUA_EXT_RE.test(sPath);
    const text = lines.slice(Math.max(0, startLine - 1), Math.min(lines.length, endLine)).map((l) => stripLineComment(l, isLua)).join("\n");
    for (const nn of nodesByPath.get(sPath) ?? []) {
        if (nn.id === nodeId || isFileLikeNode(nn) || sameFileCands.get(nn.id)?.fromGraph) continue;
        const m = ensureNodeHelperMatcher(nn);
        if (!m || !text.includes(m.needle)) continue;
        const ptr = `${nn.path}:${nn.span}`;
        if (shownPointers.has(ptr)) continue;
        if (m.directRe.test(text) || Boolean(m.bareRe?.test(text)) || Boolean(m.dottedRe?.test(text))) {
            const existing = sameFileCands.get(nn.id);
            sameFileCands.set(nn.id, { node: nn, ptr, hop: existing?.fromGraph ? Math.min(existing.hop, hop) : hop, isSameFile: true, isCallee: true, viaTinyCallee: Boolean(existing?.viaTinyCallee || viaTinyCallee), fromGraph: true });
        }
    }
}

export function collectSameFileCandidatesForHit(meta, hitIdx, srcIdx, shownPointers, qTerms, qStems, wantsCallSites, isSmallLeafCallerTopHit) {
    const { node, s, lines, spanLen } = meta, { nodesByPath } = srcIdx;
    const sameFileCands = new Map();
    const allowCallers = isSmallLeafCallerTopHit || Boolean(lines?.length > 200) || (wantsCallSites ? spanLen <= 35 : spanLen <= 55);
    addGraphHelperNeighbours(node.id, 1, allowCallers, false, node, s.path, srcIdx, shownPointers, sameFileCands, isSmallLeafCallerTopHit);
    scanTextHelperCalls(lines, s.path, node.id, s.start, s.end, 1, false, nodesByPath, shownPointers, sameFileCands);
    const isT = isTypeKind(node.kind);
    if (!sameFileCands.size || isT || hitIdx === 0) {
        const hadGraph = sameFileCands.size > 0;
        const typeBodyToks = isT ? new Set(tokenize(lines.slice(Math.max(0, s.start - 1), Math.min(lines.length, s.end)).join(" "))) : null;
        const structLitRe = isT && node.name?.length >= 4 ? new RegExp(`\\b${node.name.replace(ESC_RE, "\\$&")}\\s*\\{`) : null;
        for (const nn of nodesByPath.get(s.path) ?? []) {
            if (nn.id === node.id || sameFileCands.has(nn.id)) continue;
            const ptr = `${nn.path}:${nn.span}`;
            if (shownPointers.has(ptr)) continue;
            const nameMatch = countQueryTokMatches(null, qTerms, qStems, nn);
            if (hadGraph && !isT && nameMatch === 0) continue;
            const m = !hadGraph || isT ? countQueryTokMatches(`${nn.name} ${nn.signature ?? ""} ${nn.summary ?? ""}`, qTerms, qStems) : nameMatch;
            let constructsTypeLit = false, isTypeMemberOrCtor = false;
            if (isT && (nn.kind === "function" || nn.kind === "method")) {
                if (structLitRe) {
                    const ns = parseSpan(ptr);
                    if (ns && ns.end - ns.start <= 36) constructsTypeLit = structLitRe.test(lines.slice(Math.max(0, ns.start - 1), Math.min(lines.length, ns.end)).join("\n"));
                }
                isTypeMemberOrCtor = Boolean(constructsTypeLit || typeBodyToks?.has(nn.name.toLowerCase()) || /^(?:new|create)$/.test(nn.name) || (node.name && nn.signature?.includes(node.name)));
            }
            if (m >= 1 || isTypeMemberOrCtor) {
                sameFileCands.set(nn.id, { node: nn, ptr, hop: 1, isSameFile: true, isCallee: !hadGraph || isTypeMemberOrCtor, viaTinyCallee: isTypeMemberOrCtor, constructsTypeLit, fromGraph: isTypeMemberOrCtor });
            }
        }
    }
    if (hitIdx <= 2) {
        for (const [nid, cand] of [...sameFileCands]) {
            if (!cand.isSameFile) continue;
            const cs = parseSpan(`${cand.node.path}:${cand.node.span}`), cLen = cs ? cs.end - cs.start + 1 : 999;
            const isNested = Boolean(cs && cs.start >= s.start && cs.end <= s.end);
            if (cand.hop !== 1 || (!isNested && (!cand.isCallee || !cand.fromGraph))) continue;
            const nextHop = isNested || (cLen <= 16 && spanLen <= 20) ? 1 : 2, isViaTiny = isNested || cLen <= 16;
            addGraphHelperNeighbours(nid, nextHop, isViaTiny, isViaTiny, node, s.path, srcIdx, shownPointers, sameFileCands);
            if (cs && cLen <= 90) scanTextHelperCalls(lines, s.path, node.id, cs.start, cs.end, nextHop, isViaTiny, nodesByPath, shownPointers, sameFileCands);
        }
    }
    return sameFileCands;
}

function ensureHelperBodyTokenData(cand, candLines, cs) {
    let cache = candLines._helperTokBySpan;
    if (!cache) {
        cache = new Map();
        Object.defineProperty(candLines, "_helperTokBySpan", { value: cache, enumerable: false, configurable: true, writable: true });
    }
    const key = `${cand.node.id}:${cs.start}:${cs.end}`;
    let entry = cache.get(key);
    if (entry) return entry;
    const bodySlice = candLines.slice(Math.max(0, cs.start - 1), Math.min(candLines.length, cs.end)).join(" ");
    const hasGuardConst = /\b(?:[A-Z0-9_]*(?:LIMIT|MAX|MIN|PASS|PASSES|GUARD|BOUND|SIZE|TIMEOUT|RETRY|COUNT|CAP|THRESHOLD)[A-Z0-9_]*)\b/.test(bodySlice);
    const pairs = [...new Set(tokenize(`${cand.node.owner ?? ""} ${cand.node.name} ${cand.node.summary ?? ""} ${bodySlice}`))]
        .map((tok) => { const st = stemToken(tok); return [tok, st.length >= 4 ? st : ""]; });
    if (cache.size >= 64) cache.delete(cache.keys().next().value);
    cache.set(key, (entry = { hasGuardConst, pairs }));
    return entry;
}

function resolveEligibleHelperSpan(cand, meta, readLines, wantsCallSites) {
    const { node, lines, spanLen, effStart, effEnd, maxContiguous } = meta;
    if (cand.isSameFile && isFileLikeNode(cand.node)) return null;
    const cs = parseSpan(`${cand.node.path}:${cand.node.span}`);
    if (!cs) return null;
    const hSpanLen = cs.end - cs.start + 1;
    const isTypedFactory = (node.kind === "type" || node.kind === "interface") && /^(?:new|create)$/.test(cand.node.name);
    const maxSpan = cand.isSameFile ? (isTypedFactory ? 260 : 120) : (cand.allowCrossCaller ? 95 : 28);
    if (hSpanLen > maxSpan) return null;
    const overlapLen = cand.isSameFile ? Math.max(0, Math.min(cs.end, effEnd) - Math.max(cs.start, effStart) + 1) : 0;
    const isNested = Boolean(cand.isSameFile && node.id !== cand.node.id && ((cs.start >= effStart && cs.end <= effEnd) || overlapLen / hSpanLen >= 0.85));
    if (isNested && spanLen <= maxContiguous) return null;
    const candLines = cand.isSameFile ? lines : readLines(cand.node.path);
    if (!candLines || (wantsCallSites && !cand.isCallee && hSpanLen < 14 && spanLen > 10)) return null;
    return { cs, candLines, hSpanLen };
}

function scoreSameFileHelper(cand, meta, hSpanLen) {
    const { node, lines, spanLen } = meta;
    const isLargeFile = Boolean(lines?.length > 200);
    const isTinyTP = TINY_TYPE_OR_PROP_KINDS.has(cand.node.kind) && hSpanLen <= 3;
    let score = 2.0;
    if (cand.fromGraph) {
        score += cand.hop === 1 ? 8.5 : 4.5;
        if (cand.hop === 1) {
            if (cand.isCallee) score += 4.5;
            else {
                if (hSpanLen >= 18 && hSpanLen <= 90) score += 4.5;
                if (cand.node.exported && !node.exported) score += 8.0;
            }
        }
        if (cand.viaTinyCallee && cand.isCallee && hSpanLen <= 32 && spanLen <= 20) score += 14.0;
    } else if (cand.node.exported && node.exported && hSpanLen >= 10 && hSpanLen <= 55) {
        const nodeToks = new Set(tokenize(node.name).filter((t) => !GENERIC_HELPER_VERB_TOKENS.has(t)));
        score += nodeToks.size > 0 && tokenize(cand.node.name).some((t) => nodeToks.has(t)) ? 18.0 : -6.0;
    } else if (hSpanLen > 18) {
        score -= 12.0;
    }
    if (cand.constructsTypeLit) score += 12.0;
    if (isLargeFile) {
        if (cand.fromGraph && cand.hop === 1 && (cand.node.kind === "function" || cand.node.kind === "method") && hSpanLen >= 6) score += 11.0;
        else if (isTinyTP) score -= 10.0;
    }
    return score;
}

function scoreHelperStructure(cand, meta, hSpanLen) {
    const { node, lines, spanLen } = meta;
    const isLargeFile = Boolean(lines?.length > 200);
    const isTinyTP = TINY_TYPE_OR_PROP_KINDS.has(cand.node.kind) && hSpanLen <= 3;
    let score = (cand.hop === 1 ? 2 : 0) + (cand.fromGraph ? 3 : 0);
    if (hSpanLen <= 22 && (cand.isCallee || spanLen <= 10) && !(isLargeFile && isTinyTP)) score += hSpanLen <= 8 ? 5.5 : 2;
    if (cand.isSameFile) score += scoreSameFileHelper(cand, meta, hSpanLen);
    else if (cand.isCallee && cand.hop === 1 && (hSpanLen <= 20 || (cand.node.name === node.name && hSpanLen <= 28))) {
        score += cand.node.name === node.name ? 11.5 : (hSpanLen <= 12 ? 6.5 : 5.0);
    }
    if (cand.allowCrossCaller && !cand.isCallee && cand.fromGraph && cand.hop === 1) score += 9.0;
    return score;
}

function scoreHelperQueryRelevance(cand, sourcePath, spanInfo, qTerms, qStems) {
    const { cs, candLines, hSpanLen } = spanInfo;
    let score = 0;
    const canScoreName = cand.fromGraph && cand.isCallee && cand.hop === 1
        && (cand.isSameFile || cand.node.name.length >= 4 || hSpanLen <= 12);
    if (canScoreName) {
        const fileStem = basename(sourcePath).replace(/\.[a-z0-9]+$/i, "").toLowerCase();
        for (const nTok of new Set(tokenize(`${cand.node.owner ?? ""} ${cand.node.name}`))) {
            if (cand.isSameFile && nTok === fileStem) continue;
            if (qTerms.has(nTok)) score += 8;
            else if (stemToken(nTok).length >= 4 && qStems.has(stemToken(nTok))) score += 6;
        }
    }
    if (!cand.isSameFile && cand.isCallee && hSpanLen <= 12 && cand.node.summary) {
        for (const sTok of new Set(tokenize(cand.node.summary))) {
            if (qTerms.has(sTok) || (stemToken(sTok).length >= 4 && qStems.has(stemToken(sTok)))) score += 2.5;
        }
    }
    const { hasGuardConst, pairs } = ensureHelperBodyTokenData(cand, candLines, cs);
    if (hasGuardConst) score += hSpanLen <= 14 ? 7.5 : 2.5;
    let qMatchCount = 0;
    for (const [tok, st] of pairs) {
        if (qTerms.has(tok)) { score += 3; qMatchCount++; }
        else if (st && qStems.has(st)) { score += 2.5; qMatchCount++; }
    }
    return { score, qMatchCount };
}

export function evaluateHelperCandidate(cand, meta, readLines, qTerms, qStems, wantsCallSites) {
    const spanInfo = resolveEligibleHelperSpan(cand, meta, readLines, wantsCallSites);
    if (!spanInfo) return null;
    const { cs, candLines, hSpanLen } = spanInfo;
    const structScore = scoreHelperStructure(cand, meta, hSpanLen);
    const { score: queryScore, qMatchCount } = scoreHelperQueryRelevance(cand, meta.s.path, spanInfo, qTerms, qStems);
    const hScore = structScore + queryScore;
    if (cand.isSameFile && hSpanLen > 52 && (cand.hop !== 1 || (!cand.allowCrossCaller && qMatchCount < 2 && !cand.viaTinyCallee && !(cand.fromGraph && cand.isCallee && qMatchCount >= 1)))) return null;
    if (qMatchCount === 0 && !cand.allowCrossCaller && !(cand.fromGraph && cand.isSameFile) && !(cand.isSameFile && (hSpanLen <= 12 || (cand.viaTinyCallee && hSpanLen <= 90)))) return null;
    return { ...cand, cs, candLines, hSpanLen, hScore };
}

function computeHelperAttachLimits(hitIdx, node, spanLen, isLargeFile, editEnvelope, scoredHelpers) {
    const top = scoredHelpers[0], second = scoredHelpers[1];
    const hasSecondTiny = Boolean(second && second.hSpanLen <= 12 && second.isSameFile && second.fromGraph && (second.hScore ?? 0) >= 16);
    const singleHelperBonus = (top?.hSpanLen >= 40 || (top?.node?.exported && !top?.isCallee)) ? 250 : 0;
    if (!editEnvelope) {
        return { maxHelpers: hitIdx === 0 ? 3 : 1, maxHelperBytesForHit: hitIdx === 0 ? 2250 : 1150, singleHelperBonus };
    }
    if (isTypeKind(node.kind) && spanLen <= 12 && hitIdx <= 2) {
        return { maxHelpers: 5, maxHelperBytesForHit: 1500, singleHelperBonus };
    }
    const isLargeLogicSib = Boolean(isLargeFile && hitIdx === 0 && top?.isSameFile && top.fromGraph && top.hop === 1 && (top.node.kind === "function" || top.node.kind === "method") && top.hSpanLen >= 6 && top.hSpanLen <= 48);
    const topOk = isLargeLogicSib || (hitIdx <= 1 && spanLen <= 45 && (top?.hScore ?? 0) >= 16 && (top?.hSpanLen ?? 99) <= 36);
    const maxHelpers = topOk ? (hasSecondTiny ? 2 : 1) : 0;
    const maxHelperBytesForHit = hitIdx <= 1 ? (hasSecondTiny ? 1050 : (isLargeLogicSib ? 1100 : 750)) : 0;
    return { maxHelpers, maxHelperBytesForHit, singleHelperBonus };
}

function findHelperLookbackStart(hCand) {
    let hStart = hCand.cs.start;
    if (hCand.hSpanLen > 18 || !hCand.isSameFile) return hStart;
    const lookback = hCand.node.summary ? Math.min(5, hCand.node.summary.split("\n").length + 1) : 2;
    const floor = Math.max(1, hCand.cs.start - lookback);
    for (let ln = hCand.cs.start - 1; ln >= floor; ln--) {
        const t = (hCand.candLines[ln - 1] ?? "").trim();
        if (!t || !/^(?:\/\/|\/\*|\*|--|#|"""|'''|@)/.test(t)) break;
        hStart = ln;
    }
    return hStart;
}

function renderHelperBlockWithinBudget(hCand, hStart, hIdx, hitQTerms, state, limits, hitHelperBytes) {
    const { full, qStems, maxTotalBytes } = state;
    const hContig = hCand.constructsTypeLit && hCand.hSpanLen > 16 ? 12 : (hCand.allowCrossCaller ? 24 : (hIdx === 0 && hCand.hSpanLen <= 48 ? 48 : 26));
    const hCode = full ? sliceSpan(hCand.candLines, hCand.node.path, hStart, hCand.cs.end, 48)
        : synthesizeCrux(hCand.candLines, hCand.node.path, hStart, hCand.cs.end, hitQTerms, qStems, hContig, null, hCand.constructsTypeLit && hCand.hSpanLen > 16 ? 10 : 22, state.qExactCode, state.qLiterals);
    if (!hCode) return null;
    const label = `${hCand.isSameFile ? "same-file" : "cross-file"} ${hCand.isCallee === false ? "caller" : (hCand.isSameFile ? "helper" : "callee")}`;
    const dispName = hCand.node.owner && !hCand.node.name.includes(".") ? `${hCand.node.owner}.${hCand.node.name}` : hCand.node.name;
    let block = `// ${label}: ${dispName} (${hCand.ptr})\n${hCode}`;
    let bLen = Buffer.byteLength(block, "utf8");
    const effMaxTotal = (full || state.editEnvelope) && hIdx === 0 ? maxTotalBytes + limits.singleHelperBonus : maxTotalBytes;
    const effMaxHit = hCand.allowCrossCaller ? Math.min(1150, limits.maxHelperBytesForHit) : (hIdx === 0 ? limits.maxHelperBytesForHit + limits.singleHelperBonus : limits.maxHelperBytesForHit);
    if (!full && (state.totalInlinedBytes + bLen > effMaxTotal || hitHelperBytes + bLen > effMaxHit)) {
        const compactH = synthesizeCrux(hCand.candLines, hCand.node.path, hStart, hCand.cs.end, hitQTerms, qStems, 16, null, 16, state.qExactCode, state.qLiterals);
        if (compactH) { block = `// ${label}: ${dispName} (${hCand.ptr})\n${compactH}`; bLen = Buffer.byteLength(block, "utf8"); }
    }
    if (state.totalInlinedBytes + bLen > effMaxTotal || hitHelperBytes + bLen > effMaxHit) return null;
    return { block, bLen };
}

function finalizeHitWithHelpers(meta, helperBlocks, nestedRanges, attachedSameFileSpans, state) {
    const { h, s, lines, effStart, effEnd, maxContiguous, maxCrux, hitQTerms } = meta;
    const { full, constsByPath, qTerms, qStems } = state;
    const origCodeBytes = h.code ? Buffer.byteLength(h.code, "utf8") : 0;
    let baseCode = h.code;
    if (nestedRanges.length && !full) {
        const deduped = synthesizeCrux(lines, s.path, effStart, effEnd, hitQTerms, qStems, maxContiguous, nestedRanges, maxCrux, state.qExactCode, state.qLiterals);
        if (deduped) baseCode = prependMatchingFileConstants(deduped, lines, s.path, effStart, effEnd, constsByPath, qTerms, qStems, state.inlinedLinesByPath, state);
    }
    if (helperBlocks.length) {
        const helperJoined = helperBlocks.join("\n\n");
        const isLua = LUA_EXT_RE.test(s.path);
        const noComments = helperJoined.split("\n").map((l) => stripLineComment(l, isLua)).join("\n");
        const fullHelperText = attachedSameFileSpans.map((sp) => lines.slice(Math.max(0, sp.start - 1), Math.min(lines.length, sp.end)).join("\n")).join("\n");
        const nextBaseBytes = Buffer.byteLength(baseCode ?? "", "utf8");
        const joinSepBytes = 2 + (helperBlocks.length - 1) * 2;
        state.totalInlinedBytes = Math.max(0, state.totalInlinedBytes + (nextBaseBytes - origCodeBytes) + joinSepBytes);
        h.code = prependFileConstants(`${baseCode}\n\n${helperJoined}`, lines, s.path, constsByPath, state.inlinedLinesByPath, state,
            (c, re) => re.test(noComments) || (GUARD_CONST_RE.test(c.name) && re.test(fullHelperText)), true);
    } else if (baseCode !== h.code) {
        const nextBytes = Buffer.byteLength(baseCode ?? "", "utf8");
        state.totalInlinedBytes = Math.max(0, state.totalInlinedBytes + (nextBytes - origCodeBytes));
        h.code = baseCode;
    }
}

export function attachScoredHelpersToHit(meta, hitIdx, scoredHelpers, state) {
    const { h, node, lines, spanLen, effStart, effEnd, hitQTerms } = meta;
    const { editEnvelope, wantsCallSites, shownPointers } = state;
    const limits = computeHelperAttachLimits(hitIdx, node, spanLen, Boolean(lines?.length > 200), editEnvelope, scoredHelpers);
    let hitHelperBytes = 0, hIdx = 0;
    const helperBlocks = [], nestedRanges = [], attachedSameFileSpans = [];
    for (let sIdx = 0; sIdx < scoredHelpers.length; sIdx++) {
        const hCand = scoredHelpers[sIdx];
        if (hIdx >= limits.maxHelpers && !(hIdx === limits.maxHelpers && !editEnvelope && hCand.hSpanLen <= 12 && hCand.isSameFile && hCand.hScore >= 16)) break;
        if (hCand.hScore < 3.5 || shownPointers.has(hCand.ptr) || isSpanFullyInlined(hCand.node.path, hCand.cs.start, hCand.cs.end, state.inlinedLinesByPath)) continue;
        if (wantsCallSites && (h.callSites?.length ?? 0) >= 8 && hCand.hop > 1 && hIdx >= 2) continue;
        const hStart = findHelperLookbackStart(hCand);
        const rendered = renderHelperBlockWithinBudget(hCand, hStart, hIdx, hitQTerms, state, limits, hitHelperBytes);
        if (!rendered) continue;
        helperBlocks.push(rendered.block);
        recordInlinedCode(hCand.node.path, rendered.block, state.inlinedLinesByPath);
        shownPointers.add(hCand.ptr);
        (h.helperPointers ??= []).push(hCand.ptr);
        state.totalInlinedBytes += rendered.bLen;
        hitHelperBytes += rendered.bLen;
        hIdx++;
        if (hCand.isSameFile) {
            attachedSameFileSpans.push({ start: hCand.cs.start, end: hCand.cs.end });
            if (node.id !== hCand.node.id && hCand.cs.start >= effStart && hCand.cs.end <= effEnd) nestedRanges.push({ start: hCand.cs.start, end: hCand.cs.end });
        }
    }
    meta.attachedSameFileSpans = attachedSameFileSpans;
    finalizeHitWithHelpers(meta, helperBlocks, nestedRanges, attachedSameFileSpans, state);
}

export function prependEditEnvelopeBestType(h, hitIdx, node, s, lines, fileNodes, state, hasLogicSibling) {
    if (hitIdx > 1 || isTypeKind(node.kind)) return;
    const baseFileLower = s.path.split("/").pop()?.replace(/\.[a-z0-9]+$/i, "").toLowerCase() ?? "";
    let best = null, bestScore = 0;
    for (const tn of fileNodes) {
        if ((tn.kind !== "type" && tn.kind !== "interface") || tn.id === node.id) continue;
        const tPtr = `${tn.path}:${tn.span}`;
        const ts = state.shownPointers.has(tPtr) ? null : parseSpan(tPtr);
        if (!ts || ts.end - ts.start + 1 > 32) continue;
        const nameLow = (tn.name ?? "").toLowerCase();
        let sc = state.qTerms.has(nameLow) ? 10 : 0;
        for (const tk of tokenize(tn.name ?? "")) {
            if (state.qTerms.has(tk)) sc += 4;
            else if (stemToken(tk).length >= 4 && state.qStems.has(stemToken(tk))) sc += 3;
        }
        if (sc === 0 && nameLow === baseFileLower && ts.end - ts.start + 1 <= 20) sc = 2;
        if (sc > bestScore) { bestScore = sc; best = { tn, tPtr, ts }; }
    }
    if (!best || bestScore < 2 || (lines?.length > 200 && hasLogicSibling && (best.ts.end - best.ts.start + 1) <= 2)) return;
    const tSlice = sliceSpan(lines, s.path, best.ts.start, best.ts.end, 30);
    if (!tSlice || hasInlinedLine(h.code, best.ts.start) || isSpanFullyInlined(s.path, best.ts.start, best.ts.end, state.inlinedLinesByPath)) return;
    const tBlock = `// exported type: ${best.tn.name} (${best.tPtr})\n${tSlice}`;
    const tbLen = Buffer.byteLength(tBlock, "utf8");
    if (state.totalInlinedBytes + tbLen <= (state.full ? state.maxTotalBytes + 350 : state.maxTotalBytes)) {
        state.shownPointers.add(best.tPtr);
        recordInlinedCode(s.path, tBlock, state.inlinedLinesByPath);
        h.code = `${tBlock}\n\n${h.code}`;
        state.totalInlinedBytes += tbLen;
    }
}

export function appendEditEnvelopeModuleReturn(h, hitIdx, s, lines, fileNodes, state) {
    if (hitIdx > 2 || hasInlinedLine(h.code, lines.length)) return;
    let retLineIdx = -1;
    for (let i = lines.length - 1, stop = Math.max(0, lines.length - 21); i >= stop; i--) {
        const raw = lines[i] ?? "", t = raw.trim();
        if (t === "return {" || (!/^\s/.test(raw) && /^(?:return\b|module\.exports\b|export\s+(?:default\b|\{))/.test(t))) {
            retLineIdx = i + 1;
            if (t === "return {" || t.endsWith("{")) break;
        }
    }
    const isCjsFactory = retLineIdx <= 0 && lines.slice(0, 30).some((l) => /^module\.exports\s*=\s*function\b/.test(l.trim())) && lines.slice(-4).some((l) => l.trim() === "};");
    if (retLineIdx <= 0 && !isCjsFactory) return;
    let envStart = retLineIdx > 0 ? retLineIdx : Math.max(1, lines.length - 18);
    const lastFn = fileNodes.map((fn) => (!isFileLikeNode(fn) ? parseSpan(`${fn.path}:${fn.span}`) : null)).filter(Boolean).sort((a, b) => b.end - a.end)[0];
    if (lastFn && lastFn.end >= lines.length - 4 && lastFn.end - lastFn.start + 1 <= 36 && lastFn.start < envStart) envStart = lastFn.start;
    else if (retLineIdx > 0 && /^return\s+[A-Za-z_]\w*$/.test((lines[retLineIdx - 1] ?? "").trim())) {
        for (let p = retLineIdx - 2; p >= Math.max(0, retLineIdx - 26); p--) {
            const pt = (lines[p] ?? "").trim();
            if (/^(?:self|M|[A-Za-z_]\w*)\.[A-Za-z_]\w*\s*=/.test(pt) || pt === "return self") envStart = p + 1;
        }
    }
    const tailSlice = sliceSpan(lines, s.path, envStart, lines.length, isCjsFactory ? 45 : 28);
    if (!tailSlice || hasInlinedLine(h.code, envStart) || isSpanFullyInlined(s.path, envStart, lines.length, state.inlinedLinesByPath)) return;
    const tailBlock = `// module return (${s.path}:L${envStart}-L${lines.length}):\n${tailSlice}`;
    const tbLen = Buffer.byteLength(tailBlock, "utf8");
    const bonus = isCjsFactory ? 1100 : (envStart < retLineIdx ? 680 : 350);
    if (state.totalInlinedBytes + tbLen <= state.maxTotalBytes + bonus) {
        recordInlinedCode(s.path, tailBlock, state.inlinedLinesByPath);
        h.code = `${h.code}\n\n${tailBlock}`;
        state.totalInlinedBytes += tbLen;
    }
}

export function collectOtherSymbolsInFile(fileNodes, excludeId, excludePointer, shownPointers, qTerms, qStems, qualifyDupOwners, maxItems, coveredRanges = []) {
    const out = [], seen = new Set();
    const matches = new Map();
    const matchesQuery = (name) => {
        if (!matches.has(name)) matches.set(name, tokenize(name ?? "").some((t) => qTerms.has(t) || qStems.has(stemToken(t))));
        return matches.get(name);
    };
    const candidates = fileNodes.filter((fn) => {
        if (!fn.span || isFileLikeNode(fn) || (excludeId ? fn.id === excludeId : `${fn.path}:${fn.span}` === excludePointer) || shownPointers.has(`${fn.path}:${fn.span}`)) return false;
        if (coveredRanges.length) {
            const sp = parseSpan(`${fn.path}:${fn.span}`);
            if (sp && coveredRanges.some((r) => sp.start >= r.start && sp.end <= r.end)) return false;
        }
        return true;
    }).sort((a, b) => {
        const df = ((b.kind === "function" || b.kind === "method") ? 1 : 0) - ((a.kind === "function" || a.kind === "method") ? 1 : 0);
        if (df) return df;
        const dm = Number(matchesQuery(b.name)) - Number(matchesQuery(a.name));
        return dm || (Number(Boolean(b.exported)) - Number(Boolean(a.exported)));
    });
    const nameCounts = qualifyDupOwners ? new Map() : null;
    if (nameCounts) for (const x of fileNodes) nameCounts.set(x.name, (nameCounts.get(x.name) ?? 0) + 1);
    for (const fn of candidates) {
        const disp = qualifyDupOwners && fn.owner && (nameCounts.get(fn.name) ?? 0) > 1 ? `${fn.owner}.${fn.name}` : fn.name;
        if (seen.has(disp)) continue;
        seen.add(disp);
        out.push(`${disp}(${fn.span})`);
        if (out.length >= maxItems) break;
    }
    return out;
}
