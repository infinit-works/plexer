/**
 * Lightweight `plexer read` span slicer isolated from BM25F/PageRank/SQLite indexing.
 */
import { existsSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import { resolveFastQueryMode } from "../context/graph-store.js";
import { contextDirFor } from "../context/node-file.js";
import { ARTIFACT_LINK_RELATIONS } from "../context/symbol-query.js";
import {
    queryFileNodesSqlite,
    queryIncomingEdgesSqlite,
    queryIndexedFilesSqlite,
    queryNodesByIdsSqlite,
} from "../storage/sqlite-query.js";
import { isFileLikeNode } from "../util/fs.js";
import { contentHash } from "../util/id.js";
import { isTestPath, resolveModuleIndexPath } from "../util/paths.js";
import { fileReader, fmtLine, isSensitiveOrDotPath, isSpanCovered, normalizeRelFile, spanRange } from "../util/spans.js";
import { computeGuardedReadDelta, getReadSnapshot, recordReadSnapshot } from "./read-delta.js";
import { suggestClosestFiles, suggestClosestSymbols } from "./text-helpers.js";

const MAX_SINGLE_SPAN_LINES = 320;
const MIN_READ_SEEN_EDGE_TRIM_LINES = 20;
const cleanRel = (p) => p.replace(/\\/g, "/").replace(/^\/+/, "");
const splitSpecs = (raw) => (Array.isArray(raw) ? raw : [raw]).flatMap((s) => String(s ?? "").split(",")).map((s) => s.trim()).filter(Boolean);
const hasGraphBacking = (qctx) => Boolean(qctx && (qctx.mode === "sqlite" || qctx.graph));
const getPathNodes = (qctx, f) => {
    if (!qctx) return [];
    if (qctx.mode === "sqlite") return queryFileNodesSqlite(qctx.outDir, f);
    const g = qctx.graph;
    return g ? (g._nodesByPath?.get(f) ?? (g.nodes ?? []).filter((n) => n.path === f)) : [];
};
const isArtEdge = (e) => Boolean(e && (ARTIFACT_LINK_RELATIONS.has(e.relation) || e.relation === "schema_link"));

function parseReadSpanSpec(spec) {
    const trimmed = String(spec ?? "").trim();
    if (!trimmed) return null;
    const mRange = /^(.*?):L?(\d+)(?:-L?(\d+))?$/.exec(trimmed);
    if (mRange?.[1]) {
        const a = Math.max(1, Number(mRange[2]));
        const b = mRange[3] !== undefined ? Math.max(1, Number(mRange[3])) : a + 30;
        return { raw: trimmed, file: cleanRel(mRange[1]), start: Math.min(a, b), end: Math.max(a, b), hasExplicitRange: true, symbol: null };
    }
    const mSym = /^(.*?):([A-Za-z_$][A-Za-z0-9_$.:#]*)$/.exec(trimmed);
    if (mSym?.[1] && mSym[2]) {
        return { raw: trimmed, file: cleanRel(mSym[1]), start: 1, end: 120, hasExplicitRange: false, symbol: mSym[2] };
    }
    return { raw: trimmed, file: cleanRel(trimmed), start: 1, end: 120, hasExplicitRange: false, symbol: null };
}

function matchesQualified(n, target, ci) {
    const norm = (s) => (ci ? s.toLowerCase() : s);
    const t = norm(target);
    const name = norm(n.name);
    if (name === t) return true;
    if (n.owner) {
        const own = norm(n.owner);
        if (`${own}.${name}` === t || `${own}:${name}` === t || `${own}#${name}` === t) return true;
    }
    const id = norm(n.id);
    return id.endsWith(`#${t}`) || id.endsWith(`.${t}`) || id.endsWith(`:${t}`);
}

function lookupSpanTarget(fileNodes, targetName) {
    if (/[.:#]/.test(targetName)) {
        const q = fileNodes.find((n) => matchesQualified(n, targetName, false)) ?? fileNodes.find((n) => matchesQualified(n, targetName, true));
        if (q) return q;
    }
    const rawBare = targetName.split(/[.:#]/).pop() || targetName;
    for (const ci of [false, true]) {
        const t = ci ? targetName.toLowerCase() : targetName;
        const b = ci ? rawBare.toLowerCase() : rawBare;
        const norm = (s) => (ci ? s.toLowerCase() : s);
        const hit = fileNodes.find((n) => norm(n.name) === t)
            ?? fileNodes.find((n) => { const nn = norm(n.name); return nn === b || nn.endsWith(`.${b}`) || nn.endsWith(`:${b}`); })
            ?? fileNodes.find((n) => { const id = norm(n.id); return id.endsWith(`#${t}`) || id.endsWith(`.${b}`); });
        if (hit) return hit;
    }
    return undefined;
}

function resolveIndexedReadPath(fileQuery, indexedPaths, rootPrefix, read) {
    const q = fileQuery.startsWith(rootPrefix) ? fileQuery.slice(rootPrefix.length) : fileQuery;
    const suf = `/${q}`;
    const matches = indexedPaths.filter((p) => p === q || p.endsWith(suf));
    if (matches.length === 1) return { path: matches[0], warning: null };
    const ql = q.toLowerCase();
    const sl = suf.toLowerCase();
    const ci = indexedPaths.filter((p) => p.toLowerCase() === ql || p.toLowerCase().endsWith(sl));
    if (ci.length === 1) return { path: ci[0], warning: null };
    if (read(q)) return { path: q, warning: null };
    const indexedSet = new Set(indexedPaths);
    const modIdx = resolveModuleIndexPath(q, (cand) => indexedSet.has(cand) || Boolean(read(cand)));
    if (modIdx) return { path: modIdx, warning: `resolved "${q}" -> "${modIdx}"` };
    const ambig = matches.length > 1 ? matches : (ci.length > 1 ? ci : null);
    const chosen = matches[0] ?? ci[0] ?? q;
    return {
        path: chosen,
        warning: ambig ? `ambiguous path "${q}" — showing ${chosen} (also matches: ${ambig.slice(1, 4).join(", ")}${ambig.length > 4 ? ", …" : ""})` : null,
    };
}

export function canFastSliceExplicitSpans(dir, rawSpecs) {
    const specs = splitSpecs(rawSpecs);
    if (!specs.length) return false;
    const root = resolve(dir);
    const rootPrefix = `${cleanRel(root)}/`;
    for (const rawSpec of specs) {
        const parsed = parseReadSpanSpec(rawSpec);
        if (!parsed?.hasExplicitRange || parsed.symbol) return false;
        const normFile = parsed.file.startsWith(rootPrefix) ? parsed.file.slice(rootPrefix.length) : parsed.file;
        if (!normFile || isSensitiveOrDotPath(normFile)) return false;
        const abs = resolve(root, normFile);
        const rel = relative(root, abs).replace(/\\/g, "/");
        if (!rel || rel === ".." || rel.startsWith("../") || rel.startsWith("..\\") || isAbsolute(rel)) return false;
        try {
            if (!existsSync(abs) || !statSync(abs).isFile()) return false;
        } catch {
            return false;
        }
    }
    return true;
}

function getSeenIntervalsForRead(seenSpans, relFile) {
    if (!seenSpans || typeof seenSpans !== "object") return null;
    const norm = normalizeRelFile(relFile);
    if (Array.isArray(seenSpans[norm])) return { key: norm, intervals: seenSpans[norm] };
    for (const [k, intervals] of Object.entries(seenSpans)) {
        if (!Array.isArray(intervals)) continue;
        const nk = normalizeRelFile(k);
        if (nk === norm || nk.endsWith(`/${norm}`) || norm.endsWith(`/${nk}`)) return { key: nk, intervals };
    }
    return null;
}

function applySeenSpansToReadItem(item, seenSpans) {
    if (!seenSpans || item.error) return;
    const matched = getSeenIntervalsForRead(seenSpans, item.file);
    if (!matched?.intervals.length) return;
    const spanLines = item.unpooledEnd - item.start + 1;
    const spanBytes = item.lines.slice(item.start - 1, item.unpooledEnd).reduce((sum, l) => sum + Buffer.byteLength(l ?? "", "utf8") + 1, 0);
    if ((spanLines >= 15 || spanBytes >= 600) && isSpanCovered(seenSpans, matched.key, item.start, item.unpooledEnd, 0.85)) {
        item.alreadySeen = true;
        return;
    }
    const origStart = item.start;
    const origEnd = item.unpooledEnd;
    for (const [s, e] of matched.intervals) {
        if (s <= item.start && e >= item.start + MIN_READ_SEEN_EDGE_TRIM_LINES - 1 && e < item.unpooledEnd && (item.unpooledEnd - e) >= 10) {
            item.start = e + 1;
        }
        if (s > item.start + 9 && s <= item.unpooledEnd && e >= item.unpooledEnd && (item.unpooledEnd - s + 1) >= MIN_READ_SEEN_EDGE_TRIM_LINES) {
            item.unpooledEnd = s - 1;
            item.targetEnd = Math.min(item.targetEnd, item.unpooledEnd);
        }
    }
    if (item.start > origStart) item.trimmedHead = [origStart, item.start - 1];
    if (item.unpooledEnd < origEnd) item.trimmedTail = [item.unpooledEnd + 1, origEnd];
}

function resolveSpanBlockRequest(rawSpec, resolvePath, read, qctx, indexedPaths, opts = {}) {
    const parsed = parseReadSpanSpec(rawSpec);
    if (!parsed) return { spec: rawSpec, error: `invalid span "${rawSpec}"` };
    const resolved = resolvePath(parsed.file);
    const resolvedFile = typeof resolved === "string" ? resolved : resolved.path;
    const warning = typeof resolved === "string" ? null : resolved.warning;
    const isParentEscape = resolvedFile === ".." || resolvedFile.startsWith("../") || resolvedFile.startsWith("..\\");
    if (!isParentEscape && isSensitiveOrDotPath(resolvedFile)) {
        return { spec: rawSpec, file: resolvedFile, error: `cannot read sensitive or hidden path "${resolvedFile}"` };
    }
    const lines = read(resolvedFile);
    if (!lines) {
        const sug = isParentEscape ? [] : suggestClosestFiles(parsed.file, indexedPaths, 3);
        const msg = sug.length ? `cannot read "${resolvedFile}" — did you mean: ${sug.join(", ")}?` : `cannot read "${resolvedFile}"`;
        return { spec: rawSpec, file: resolvedFile, error: msg };
    }
    let { start: spanStartLine, end: spanEndLine, hasExplicitRange: hasExplicit } = parsed;
    if (parsed.symbol) {
        if (!hasGraphBacking(qctx)) return { spec: rawSpec, file: resolvedFile, error: `cannot resolve symbol "${parsed.symbol}" in "${resolvedFile}" — no wiring graph (run \`plexer build\` first)` };
        const fileNodes = getPathNodes(qctx, resolvedFile).filter((n) => !isFileLikeNode(n) && n.span);
        const matchNode = lookupSpanTarget(fileNodes, parsed.symbol);
        if (!matchNode) {
            const sug = suggestClosestSymbols(parsed.symbol, fileNodes, { max: 3, withSpan: true });
            const msg = sug.length ? `no symbol "${parsed.symbol}" in "${resolvedFile}" — did you mean: ${sug.join(", ")}?` : `no symbol "${parsed.symbol}" in "${resolvedFile}"`;
            return { spec: rawSpec, file: resolvedFile, error: msg };
        }
        const sr = spanRange(matchNode.span);
        if (sr) { spanStartLine = sr.start; spanEndLine = sr.end; hasExplicit = true; }
    }
    if (hasExplicit && spanStartLine > lines.length) {
        return { spec: rawSpec, file: resolvedFile, error: `line ${spanStartLine} out of range for "${resolvedFile}" (${lines.length} lines)` };
    }
    const full = Boolean(opts.full || opts.raw);
    const start = Math.max(1, Math.min(spanStartLine, lines.length));
    const capEnd = Math.max(start, Math.min(hasExplicit ? spanEndLine : Math.min(lines.length, full ? 400 : 160), lines.length));
    const limitVal = Number(opts.limit);
    const targetEnd = Number.isInteger(limitVal) && limitVal > 0 ? Math.min(capEnd, start + limitVal - 1) : capEnd;
    const unpooledEnd = full ? targetEnd : Math.min(targetEnd, start + MAX_SINGLE_SPAN_LINES - 1);
    return { spec: rawSpec, file: resolvedFile, warning, start, targetEnd, unpooledEnd, totalLines: lines.length, lines };
}

function coalesceResolvedSpanRequests(items) {
    const order = [];
    const byFile = new Map();
    for (const item of items) {
        if (item.error) { order.push({ kind: "error", item }); continue; }
        let list = byFile.get(item.file);
        if (!list) { list = []; byFile.set(item.file, list); order.push({ kind: "file", file: item.file }); }
        list.push({ ...item });
    }
    const mergedByFile = new Map();
    for (const [file, list] of byFile) {
        list.sort((a, b) => a.start - b.start || a.targetEnd - b.targetEnd);
        const merged = [];
        for (const cur of list) {
            const prev = merged[merged.length - 1];
            if (prev && cur.start <= prev.targetEnd + 3) {
                prev.targetEnd = Math.max(prev.targetEnd, cur.targetEnd);
                prev.unpooledEnd = Math.max(prev.unpooledEnd, cur.unpooledEnd);
                if (prev.spec !== cur.spec) prev.spec = `${prev.spec}, ${cur.spec}`;
                prev.warning ??= cur.warning;
            } else {
                merged.push(cur);
            }
        }
        mergedByFile.set(file, merged);
    }
    return order.flatMap((e) => (e.kind === "error" ? [e.item] : (mergedByFile.get(e.file) ?? [])));
}

function materializeSpanBlock(item, end) {
    if (item.alreadySeen) {
        const span = `L${item.start}-L${item.targetEnd}`;
        const code = `// [seen: ${item.file}:${span}; --full]`;
        return {
            block: { spec: item.spec, file: item.file, span, startLine: item.start, endLine: item.targetEnd, totalLines: item.totalLines, truncated: false, alreadySeen: true, code },
            bytes: Buffer.byteLength(`${code}\n\n`, "utf8"),
        };
    }
    if (item.delta) {
        const span = `L${item.start}-L${item.unpooledEnd}`;
        const code = item.delta.code;
        const formatted = `${item.warning ? `⚠ ${item.warning}\n` : ""}${item.file}:${span} (of ${item.totalLines} lines)\n\`\`\`\n${code}\n\`\`\`\n\n`;
        return {
            block: {
                spec: item.spec, file: item.file, ...(item.warning ? { warning: item.warning } : {}),
                span, startLine: item.start, endLine: item.unpooledEnd, totalLines: item.totalLines,
                truncated: false, isDelta: true, deltaPrevTurn: item.delta.prevTurn, code,
            },
            bytes: Buffer.byteLength(formatted, "utf8"),
        };
    }
    const slice = [];
    if (item.trimmedHead) slice.push(`// [seen: ${item.file}:L${item.trimmedHead[0]}-L${item.trimmedHead[1]}]`);
    for (let ln = item.start; ln <= end; ln++) slice.push(fmtLine(ln, item.lines[ln - 1]));
    if (item.trimmedTail && end >= item.unpooledEnd) slice.push(`// [seen: ${item.file}:L${item.trimmedTail[0]}-L${item.trimmedTail[1]}]`);
    if (end < item.targetEnd) slice.push(`… (+${item.targetEnd - end} more lines — run \`plexer read ${item.file}:L${end + 1}-L${item.targetEnd}\` or use read_file)`);
    const span = `L${item.start}-L${end}`;
    const code = slice.join("\n");
    const formatted = `${item.warning ? `⚠ ${item.warning}\n` : ""}${item.file}:${span} (of ${item.totalLines} lines)\n\`\`\`\n${code}\n\`\`\`\n\n`;
    return {
        block: {
            spec: item.spec, file: item.file, ...(item.warning ? { warning: item.warning } : {}),
            span, startLine: item.start, endLine: end, totalLines: item.totalLines, truncated: end < item.targetEnd, code,
        },
        bytes: Buffer.byteLength(formatted, "utf8"),
    };
}

function fitItemToByteShare(item, byteBudget, minLinesFloor) {
    if (item.delta) return materializeSpanBlock(item, item.unpooledEnd);
    const maxEnd = item.unpooledEnd;
    const minEnd = Math.min(maxEnd, item.start + minLinesFloor - 1);
    let used = Buffer.byteLength(`${item.file}:L${item.start}-L${maxEnd} (of ${item.totalLines} lines)\n\`\`\`\n\n\`\`\`\n\n`, "utf8") + 96;
    let chosenEnd = item.start;
    for (let ln = item.start; ln <= maxEnd; ln++) {
        const lineBytes = Buffer.byteLength(`${fmtLine(ln, item.lines[ln - 1])}\n`, "utf8");
        if (ln > minEnd && used + lineBytes > byteBudget) break;
        used += lineBytes;
        chosenEnd = ln;
    }
    return materializeSpanBlock(item, chosenEnd);
}

function attachContinuesHints(blocks, qctx) {
    if (!hasGraphBacking(qctx) || (qctx.mode === "ram" && !qctx.graph?.nodes?.length) || !Array.isArray(blocks) || !blocks.length) return;
    for (const blk of blocks) {
        if (!blk || blk.error || blk.alreadySeen || !blk.file || !blk.endLine || blk.endLine >= blk.totalLines) continue;
        let best = null;
        let bestLen = Infinity;
        for (const n of getPathNodes(qctx, blk.file)) {
            if (!n?.name || isFileLikeNode(n) || !n.span) continue;
            const r = spanRange(n.span);
            if (!r || r.start > blk.endLine || r.end <= blk.endLine) continue;
            const len = r.end - r.start;
            if (len < bestLen) { bestLen = len; best = { name: n.name, start: r.start, end: r.end }; }
        }
        if (best) blk.continues = best;
    }
}

function attachCallersToBlocks(blocks, qctx) {
    if (!hasGraphBacking(qctx) || (qctx.mode === "ram" && !qctx.graph?.nodes?.length) || !Array.isArray(blocks) || !blocks.length) return;
    let ramById = null;
    let ramInEdges = null;
    if (qctx.mode !== "sqlite") {
        const graph = qctx.graph;
        ramById = graph._byId ?? new Map(graph.nodes.map((n) => [n.id, n]));
        ramInEdges = graph._inEdges;
        if (!ramInEdges) {
            ramInEdges = new Map();
            for (const e of graph.edges ?? []) {
                if (!e?.target) continue;
                let list = ramInEdges.get(e.target);
                if (!list) { list = []; ramInEdges.set(e.target, list); }
                list.push(e);
            }
        }
    }
    for (const blk of blocks) {
        if (!blk || blk.error || blk.alreadySeen || !blk.file || !blk.startLine) continue;
        const pathNodes = getPathNodes(qctx, blk.file);
        const matchingSyms = pathNodes.filter((n) => {
            if (!n || isFileLikeNode(n)) return false;
            const sr = spanRange(n.span);
            return sr ? (sr.start <= blk.endLine && sr.end >= blk.startLine) : false;
        });
        const targetIds = new Set([blk.file, ...matchingSyms.map((s) => s.id), ...pathNodes.filter((n) => isFileLikeNode(n) && n.id).map((n) => n.id)]);
        let byId = ramById;
        let inEdges = ramInEdges;
        if (qctx.mode === "sqlite") {
            const rawEdges = queryIncomingEdgesSqlite(qctx.outDir, targetIds, { maxEdges: Infinity });
            inEdges = new Map();
            const srcIds = [];
            for (const e of rawEdges) {
                let list = inEdges.get(e.target);
                if (!list) { list = []; inEdges.set(e.target, list); }
                list.push(e);
                srcIds.push(e.source);
            }
            byId = queryNodesByIdsSqlite(qctx.outDir, srcIds);
        }
        const seen = new Set();
        const out = [];
        for (const sym of matchingSyms) {
            for (const e of inEdges.get(sym.id) ?? []) {
                if (!e || e.source === sym.id || isArtEdge(e)) continue;
                const src = byId.get(e.source);
                if (!src || isFileLikeNode(src) || !src.path || src.path === blk.file) continue;
                const key = `${src.name}@${src.path}`;
                if (seen.has(key)) continue;
                seen.add(key);
                out.push(`${src.name} (${e.line ? `${src.path}:L${e.line}` : `${src.path}:${src.span || "L1"}`})`);
                if (out.length >= 4) break;
            }
            if (out.length >= 4) break;
        }
        let artCount = 0;
        for (const tid of targetIds) {
            for (const e of inEdges.get(tid) ?? []) {
                if (!isArtEdge(e) || e.broken || e.source === tid) continue;
                const src = byId.get(e.source);
                const srcPath = src?.path ?? e.source;
                if (!srcPath || srcPath === blk.file || isTestPath(srcPath)) continue;
                const key = `art:${srcPath}:${e.relation}`;
                if (seen.has(key)) continue;
                seen.add(key);
                const line = e.line ?? (Array.isArray(e.sites) && e.sites.length ? e.sites[0] : null);
                out.push(!src ? `${srcPath} [${e.relation}]` : isFileLikeNode(src)
                    ? `${src.path}${line ? `:L${line}` : ""} [${e.relation}]`
                    : `${src.name} (${line ? `${src.path}:L${line}` : `${src.path}:${src.span || "L1"}`}) [${e.relation}]`);
                if (++artCount >= 2) break;
            }
            if (artCount >= 2) break;
        }
        if (out.length) blk.callers = out;
    }
}

function fitReadBlocksToBudget(fullResults, activeIndices, maxBytes) {
    const fixedOverhead = fullResults.filter((r) => r.item.error || r.item.alreadySeen).reduce((a, r) => a + r.bytes, 0);
    const totalPool = Math.max(1200, maxBytes - fixedOverhead);
    const sorted = activeIndices.map((idx, pos) => ({ idx, pos, bytes: fullResults[idx].bytes })).sort((a, b) => a.bytes - b.bytes || a.pos - b.pos);
    let waterCap = totalPool;
    let rem = totalPool;
    for (let i = 0; i < sorted.length; i++) {
        const share = Math.floor(rem / (sorted.length - i));
        if (sorted[i].bytes <= share) rem -= sorted[i].bytes;
        else { waterCap = share; break; }
    }
    const finalBlocks = fullResults.map((r) => r.block);
    let budgetLeft = totalPool;
    for (let i = 0; i < sorted.length; i++) {
        const { idx, bytes } = sorted[i];
        const target = Math.max(400, Math.max(waterCap, Math.floor(budgetLeft / (sorted.length - i))));
        if (bytes <= target) {
            finalBlocks[idx] = fullResults[idx].block;
            budgetLeft = Math.max(0, budgetLeft - bytes);
        } else {
            const fitted = fitItemToByteShare(fullResults[idx].item, Math.min(budgetLeft, target), 5);
            finalBlocks[idx] = fitted.block;
            budgetLeft = Math.max(0, budgetLeft - fitted.bytes);
        }
    }
    return finalBlocks;
}

function blockToBudgetEntry(blk) {
    if (!blk || blk.error) {
        return { block: blk, bytes: Buffer.byteLength(`✗ ${blk?.error ?? "unknown error"}\n\n`, "utf8"), item: { error: blk?.error ?? "unknown error" } };
    }
    if (blk.alreadySeen) {
        return { block: blk, bytes: Buffer.byteLength(`${blk.code ?? ""}\n\n`, "utf8"), item: { alreadySeen: true } };
    }
    const warnPrefix = blk.warning ? `⚠ ${blk.warning}\n` : "";
    const formatted = `${warnPrefix}${blk.file}:${blk.span} (of ${blk.totalLines} lines)\n\`\`\`\n${blk.code ?? ""}\n\`\`\`\n\n`;
    const bytes = Buffer.byteLength(formatted, "utf8");
    if (blk.isDelta) {
        return {
            block: blk,
            bytes,
            item: {
                spec: blk.spec, file: blk.file, warning: blk.warning,
                start: blk.startLine, targetEnd: blk.endLine, unpooledEnd: blk.endLine,
                totalLines: blk.totalLines,
                delta: { code: blk.code, prevTurn: blk.deltaPrevTurn },
            },
        };
    }
    const start = Math.max(1, Number(blk.startLine) || 1);
    const unpooledEnd = Math.max(start, Number(blk.endLine) || start);
    let targetEnd = unpooledEnd;
    let trimmedHead = null;
    let trimmedTail = null;
    const lines = new Array(unpooledEnd);
    for (const raw of String(blk.code ?? "").split("\n")) {
        const mMore = /^… \(\+(\d+) more lines/.exec(raw);
        if (mMore) { targetEnd = Math.max(targetEnd, unpooledEnd + Number(mMore[1])); continue; }
        const mSeen = /^\/\/ \[seen: .+:L(\d+)-L(\d+)\]$/.exec(raw);
        if (mSeen) {
            const s = Number(mSeen[1]), e = Number(mSeen[2]);
            if (e < start) trimmedHead = [s, e];
            else trimmedTail = [s, e];
            continue;
        }
        const mLine = /^(\d+): (.*)$/.exec(raw);
        if (mLine) {
            const ln = Number(mLine[1]);
            if (ln >= 1 && ln <= unpooledEnd) lines[ln - 1] = mLine[2];
        }
    }
    return {
        block: blk,
        bytes,
        item: {
            spec: blk.spec, file: blk.file, warning: blk.warning,
            start, targetEnd, unpooledEnd, totalLines: blk.totalLines,
            lines, trimmedHead, trimmedTail,
        },
    };
}

export function poolReadBlocksToBudget(blocks, opts = {}) {
    if (!Array.isArray(blocks) || blocks.length === 0) return blocks;
    const full = Boolean(opts.full || opts.raw);
    const entries = blocks.map(blockToBudgetEntry);
    const activeIndices = entries.map((r, i) => (!r.item.error && !r.item.alreadySeen ? i : -1)).filter((i) => i >= 0);
    const defaultBudget = activeIndices.length <= 1 ? 8800 : activeIndices.length === 2 ? 9100 : 9200;
    const maxBytes = full
        ? (activeIndices.length >= 2 && opts.antigravityPipeCap === true ? 9100 : (opts.maxBytes ?? Infinity))
        : (opts.maxBytes ?? defaultBudget);
    const totalBytes = entries.reduce((acc, r) => acc + r.bytes, 0);
    if (totalBytes <= maxBytes) return blocks;
    const fitted = fitReadBlocksToBudget(entries, activeIndices, maxBytes);
    return fitted.map((b, i) => {
        const orig = blocks[i];
        if (!b || !orig || b === orig) return b;
        const next = { ...b };
        if (orig.callers) next.callers = orig.callers;
        if (orig.continues && next.endLine === orig.endLine) next.continues = orig.continues;
        return next;
    });
}

function snapshotKeyFor(file, opts) {
    const prefix = typeof opts?.snapshotKeyPrefix === "string" && opts.snapshotKeyPrefix
        ? opts.snapshotKeyPrefix.replace(/\\/g, "/").replace(/^\/+/, "").replace(/\/?$/, "/")
        : "";
    return prefix ? `${prefix}${file}` : file;
}

function applyReadDeltaGuard(items, opts, full) {
    if (!opts.readSnapshots || typeof opts.readSnapshots !== "object") return null;
    const curTurn = Number.isFinite(Number(opts.sessionTurn)) ? Number(opts.sessionTurn) : 0;
    const hashByFile = new Map();
    for (const it of items) {
        if (it.error || !Array.isArray(it.lines)) continue;
        let curHash = hashByFile.get(it.file);
        if (curHash === undefined) {
            curHash = contentHash(it.lines.join("\n"));
            hashByFile.set(it.file, curHash);
        }
        it._curHash = curHash;
        const prevSnap = getReadSnapshot(opts.readSnapshots, snapshotKeyFor(it.file, opts));
        if (!prevSnap || prevSnap.hash === curHash) continue;
        it._changedSinceSnap = true;
        if (full) continue;
        const delta = computeGuardedReadDelta(prevSnap, it.lines, it.start, it.unpooledEnd, curTurn, {
            curHash,
            ...(opts.maxTurnGap !== undefined ? { maxTurnGap: opts.maxTurnGap } : {}),
            ...(opts.contextLines !== undefined ? { contextLines: opts.contextLines } : {}),
            ...(opts.maxDeltaRatio !== undefined ? { maxDeltaRatio: opts.maxDeltaRatio } : {}),
        });
        if (delta) it.delta = delta;
    }
    return { curTurn };
}

/** Read one or more `<file>[:L<start>[-L<end>] | :<symbol>]` spans with `L<n>:` line prefixes. */
export function readSpans(dir, spanSpecs, opts = {}) {
    const root = resolve(dir);
    const read = fileReader(root);
    const specs = splitSpecs(spanSpecs);
    const qctx = opts.graph
        ? { mode: "ram", graph: opts.graph }
        : ((!opts.callers && canFastSliceExplicitSpans(root, specs))
            ? { mode: "none", graph: null }
            : resolveFastQueryMode(contextDirFor(root, opts.contextDir), opts));
    const indexedPaths = qctx.mode === "sqlite"
        ? queryIndexedFilesSqlite(qctx.outDir)
        : (qctx.graph
            ? (qctx.graph._nodesByPath ? [...qctx.graph._nodesByPath.keys()].sort() : [...new Set(qctx.graph.nodes.map((n) => n.path).filter(Boolean))].sort())
            : []);
    const rootPrefix = `${cleanRel(root)}/`;
    const resolvePath = (q) => resolveIndexedReadPath(q, indexedPaths, rootPrefix, read);
    const full = Boolean(opts.full || opts.raw);
    const effOpts = full === opts.full ? opts : { ...opts, full };
    const items = coalesceResolvedSpanRequests(specs.map((s) => resolveSpanBlockRequest(s, resolvePath, read, qctx, indexedPaths, effOpts)));
    const deltaCtx = applyReadDeltaGuard(items, opts, full);
    if (!full && opts.seenSpans && opts.allowSeenStub === true) {
        for (const it of items) {
            if (!it._changedSinceSnap && !it.delta) applySeenSpansToReadItem(it, opts.seenSpans);
        }
    }
    const fullResults = items.map((it) => it.error
        ? { block: it, bytes: Buffer.byteLength(`✗ ${it.error}\n\n`, "utf8"), item: it }
        : { ...materializeSpanBlock(it, it.unpooledEnd), item: it });
    const activeIndices = fullResults.map((r, i) => (!r.item.error && !r.item.alreadySeen ? i : -1)).filter((i) => i >= 0);
    const defaultBudget = activeIndices.length <= 1 ? 8800 : activeIndices.length === 2 ? 9100 : 9200;
    const maxBytes = full ? (activeIndices.length >= 2 && opts.antigravityPipeCap === true ? 9100 : (opts.maxBytes ?? Infinity)) : (opts.maxBytes ?? defaultBudget);
    const blocks = fullResults.reduce((acc, r) => acc + r.bytes, 0) <= maxBytes
        ? fullResults.map((r) => r.block)
        : fitReadBlocksToBudget(fullResults, activeIndices, maxBytes);
    if (hasGraphBacking(qctx)) attachContinuesHints(blocks, qctx);
    if (opts.callers && hasGraphBacking(qctx)) attachCallersToBlocks(blocks, qctx);
    if (deltaCtx) {
        for (let i = 0; i < items.length; i++) {
            const it = items[i];
            const blk = blocks[i];
            if (!it.error && !it.alreadySeen && blk && !blk.error && it._curHash) {
                recordReadSnapshot(opts.readSnapshots, snapshotKeyFor(it.file, opts), {
                    hash: it._curHash,
                    lines: it.lines,
                    turn: deltaCtx.curTurn,
                    start: blk.startLine,
                    end: blk.endLine,
                    ...(it.delta?.projectedRanges ? { projectedRanges: it.delta.projectedRanges } : {}),
                });
            }
        }
    }
    return { blocks };
}

export function formatReadSpans(result) {
    const out = [];
    for (const b of result.blocks ?? []) {
        if (b.error) { out.push(`✗ ${b.error}`); continue; }
        if (b.alreadySeen) { out.push(b.code); continue; }
        const warn = b.warning ? `⚠ ${b.warning}\n` : "";
        const callers = Array.isArray(b.callers) && b.callers.length ? `\ncallers: ${b.callers.join(", ")}` : "";
        const cont = b.continues ? `\n↳ continues: ${b.continues.name}(L${b.continues.start}-L${b.continues.end})` : "";
        out.push(`${warn}${b.file}:${b.span} (of ${b.totalLines} lines)${callers}\n\`\`\`\n${b.code}\n\`\`\`${cont}`);
    }
    return `${out.join("\n\n")}\n`;
}
