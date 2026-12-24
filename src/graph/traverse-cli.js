/**
 * CLI wiring for `plexer callers` and its `--direction` / `--depth` flags.
 */
import { statSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { loadAskIndexCached, queryAskPostings } from "../ask/index-file.js";
import { suggestNearTargets } from "../ask/text-helpers.js";
import { tokenize } from "../ask/tokenize.js";
import { loadGraphCached } from "../context/graph-store.js";
import { contextDirFor } from "../context/node-file.js";
import { isArtifactNode, resolveSymbol } from "../context/symbol-query.js";
import { linkTestsForGraph } from "../context/test-links.js";
import { GENERIC_MEMBER_NAMES } from "../util/id.js";
import { isTestPath, pushMap } from "../util/paths.js";
import {
    escapeRegExp, fileReader, fmtLine, isSpanCovered, mergeSpan,
    needlesForName, readSessionState, referenceLines, spanRange, writeSessionState,
} from "../util/spans.js";
import { reachable } from "./languages.js";
import { artifactLinksForTarget, edgeWalk, parseWalkDepth } from "./traverse.js";

const ARROW = { in: "←", out: "→" };
const DEFAULT_DEPTH = 1;
const MAX_SUBJECT_SOURCE_LINES = 50;
const MAX_SHORT_CALLER_LINES = 30;
const MAX_SOURCE_CALLERS = 12;
const MAX_ASK_INDEXED_BODY_CHARS = 5000;

const headerOf = (n) => (n.span ? `${n.name} · ${n.kind} · ${n.path}:${n.span}` : `${n.name} · ${n.kind}`);
const leafOf = (name) => String(name ?? "").split(/[.:#]/).pop() ?? "";
const dirLabel = (direction) => (direction === "out" ? "callees" : "callers");

function hitLine(direction, hit, showDepth, quote, opts = {}) {
    const viaName = hit.via && hit.via.kind !== "file" && (hit.depth > 1 || opts.rootIsFile) ? hit.via.name : null;
    const depthTag = showDepth
        ? ` [depth ${hit.depth}${viaName ? ` via ${viaName}` : ""}]`
        : viaName ? ` [via ${viaName}]` : "";
    const label = hit.node ? `${hit.node.name} (${hit.node.span ? `${hit.node.path}:${hit.node.span}` : hit.node.path})` : `${hit.id} (unresolved import)`;
    const line = `  ${hit.relation} ${ARROW[direction]} ${label}${depthTag}`;
    const quotes = quote ? (Array.isArray(quote) ? quote : [quote]) : [];
    const formatted = [];
    for (const q of quotes) {
        if (!q) continue;
        if (q.window?.length) {
            for (const w of q.window)
                formatted.push(w.n > 0 ? `      ${fmtLine(w.n, w.text.trimEnd())}` : `      ${w.text}`);
        }
        else if (typeof q.n === "number" && typeof q.text === "string") {
            formatted.push(`      ${q.n}: ${q.text.trim()}`);
        }
    }
    return formatted.length ? `${line}\n${formatted.join("\n")}` : line;
}

function tryShortCallerWindow(hit, read, seenSourceIds, shownTargetSpans = null) {
    const r = spanRange(hit.node.span);
    const lines = read(hit.node.path);
    if (!r || !lines || r.end - r.start + 1 > MAX_SHORT_CALLER_LINES)
        return null;
    const start = Math.max(1, r.start);
    const end = Math.min(lines.length, r.end);
    const window = [];
    for (let ln = start; ln <= end; ln++) window.push({ n: ln, text: lines[ln - 1] });
    if (!window.length) return null;
    seenSourceIds?.add(hit.node.id);
    shownTargetSpans?.push({ file: hit.node.path, start, end });
    return [{ n: r.start, text: lines[r.start - 1] ?? "", window }];
}

function quoteFor(hit, needles, read, opts = {}) {
    if (!hit.node) return undefined;
    const excludeRanges = [...(opts.excludeRanges ?? [])];
    for (const other of [hit.via, opts.symbol]) {
        if (other && other.kind !== "file" && hit.node.path === other.path && hit.node.id !== other.id) {
            const sr = spanRange(other.span);
            if (sr) excludeRanges.push(sr);
        }
    }
    const effectiveNeedles = [
        ...(hit.via && hit.via.kind !== "file" && (hit.depth > 1 || opts.rootIsFile) ? needlesForName(hit.via.name) : []),
        ...needles,
        ...(opts.extraNeedles ?? []),
    ];
    const withinBudget = (opts.sourceBudget?.bytes ?? 0) < (opts.sourceBudget?.maxBytes ?? 4400);
    const isFileNode = hit.node.kind === "file";
    const isTest = isTestPath(hit.node.path);
    if (opts.source && isTest && !withinBudget) return undefined;
    const allowFullWindow = Boolean(
        opts.source && !opts.seenSourceIds?.has(hit.node.id) && withinBudget && !isTest && (opts.sourceIndex ?? 0) < MAX_SOURCE_CALLERS,
    );
    if (allowFullWindow && !isFileNode) {
        const shortWin = tryShortCallerWindow(hit, read, opts.seenSourceIds, opts.shownTargetSpans ?? null);
        if (shortWin) return shortWin;
    }
    const r = spanRange(hit.node.span);
    const spanLen = r ? r.end - r.start + 1 : 0;
    const isCmdRun = Boolean(opts.adapters?.roblox) && /^[a-z0-9_]+\.run$/i.test(hit.node.name ?? "");
    const matches = referenceLines(hit.node.path, hit.node.span, effectiveNeedles, read, {
        excludeRanges,
        maxMatches: isTest || !withinBudget ? 1 : isFileNode ? 10 : spanLen > 120 ? 8 : 5,
        contextLines: allowFullWindow ? (isFileNode ? 1 : 2) : 0,
        includeHeaderContext: withinBudget && (isFileNode || spanLen > 120 || isCmdRun),
        allowAboveSpan: isCmdRun,
    });
    if (allowFullWindow && matches.length) opts.seenSourceIds?.add(hit.node.id);
    if (!matches.length) return undefined;
    return matches.length === 1 && !matches[0].window ? matches[0] : matches;
}

function formatSymbolSource(symbol, read) {
    if (!symbol || symbol.kind === "file") return null;
    const r = spanRange(symbol.span);
    const lines = read(symbol.path);
    if (!r || !lines) return null;
    const start = Math.max(1, r.start);
    const end = Math.min(lines.length, r.end);
    const total = end - start + 1;
    if (total <= 0) return null;
    const body = [];
    if (total <= MAX_SUBJECT_SOURCE_LINES) {
        for (let ln = start; ln <= end; ln++) body.push(fmtLine(ln, lines[ln - 1]));
    }
    else {
        for (let ln = start; ln < start + 24; ln++) body.push(fmtLine(ln, lines[ln - 1]));
        body.push(`  … (lines L${start + 24}-L${end - 6} omitted)`);
        for (let ln = end - 5; ln <= end; ln++) body.push(fmtLine(ln, lines[ln - 1]));
    }
    return `\`\`\`\n${body.join("\n")}\n\`\`\``;
}

function collectSymbolArtifactLinks(graph, symbol, direction) {
    if (!graph || !symbol?.id) return [];
    if (direction === "out") return artifactLinksForTarget(graph, [symbol.id], { direction: "out" });
    const targetIds = new Set([symbol.id]);
    if (symbol.kind === "file") {
        for (const n of graph._nodesByPath?.get(symbol.path) ?? graph.nodes.filter((x) => x.path === symbol.path)) {
            if (!isArtifactNode(n)) targetIds.add(n.id);
        }
    }
    else if (symbol.path) {
        targetIds.add(symbol.path);
    }
    return artifactLinksForTarget(graph, targetIds, { direction: "in", includeBroken: false });
}

function formatArtifactLinksFooter(links, direction) {
    if (!links?.length) return null;
    const items = [];
    const seen = new Set();
    for (const l of links) {
        const ep = direction === "out" ? (l.targetNode?.path ?? l.target) : (l.sourceNode?.path ?? l.source);
        const entry = `${ep}${l.sites?.length ? `:L${l.sites[0]}` : ""}${direction === "out" && l.broken ? " [broken]" : ""}`;
        if (!seen.has(entry)) { seen.add(entry); items.push(entry); }
    }
    if (!items.length) return null;
    const prefix = direction === "out" ? "  links to docs/configs/assets: " : "  referenced by docs/configs: ";
    return `${prefix}${items.slice(0, 8).join(", ")}${items.length > 8 ? `, +${items.length - 8} more` : ""}`;
}

function coveringTestsFooter(symbol, hits, direction, testLinks) {
    if (direction !== "in" || !testLinks || !symbol?.id || !symbol?.path) return null;
    const directTests = new Set(hits.filter((h) => h.depth === 1 && h.node?.path && isTestPath(h.node.path)).map((h) => h.node.path));
    const extra = testLinks.testsForSymbol(symbol.id, symbol.path, true)
        .filter((t) => (t.kind === "module_import" || t.kind === "stem_companion") && !directTests.has(t.testFile));
    return extra.length ? `  covering tests: ${extra.map((t) => `${t.testFile} (${t.kind})`).join(", ")}` : null;
}

function getGraphSpansCache(graph) {
    if (graph._receiverSpansCache) return graph._receiverSpansCache;
    const allFileNodes = [];
    const fileNodes = [];
    const spansByPath = new Map();
    for (const n of graph.nodes) {
        if (!n.path || isArtifactNode(n)) continue;
        if (n.kind === "file") {
            allFileNodes.push(n);
            if (!isTestPath(n.path)) fileNodes.push(n);
            continue;
        }
        const r = spanRange(n.span);
        if (!r) continue;
        let list = spansByPath.get(n.path);
        if (!list) spansByPath.set(n.path, (list = []));
        list.push({ node: n, start: r.start, end: r.end, len: r.end - r.start });
    }
    const cache = { allFileNodes, fileNodes, spansByPath };
    Object.defineProperty(graph, "_receiverSpansCache", { value: cache, enumerable: false, configurable: true });
    return cache;
}

function findSmallestEnclosing(candidates, ln, excludeId = null) {
    let best = null;
    for (const c of candidates) {
        if (c.node.id !== excludeId && ln >= c.start && ln <= c.end && (!best || c.len < best.len))
            best = c;
    }
    return best?.node ?? null;
}

function filterScanFilesBySqlitePostings(candidateFiles, leafToks, contextDir) {
    const res = queryAskPostings(contextDir, { sig: leafToks, summary: leafToks, body: leafToks, exact_ident: leafToks, literals: leafToks });
    if (!res) return null;
    let matchedDocIds = null;
    for (const tok of leafToks) {
        const tokIds = new Set();
        for (const ch of ["sig", "summary", "body", "exact_ident", "literals"]) {
            for (const [docId] of res.postings?.[ch]?.get(tok) ?? []) tokIds.add(docId);
        }
        if (matchedDocIds === null) matchedDocIds = tokIds;
        else for (const id of matchedDocIds) if (!tokIds.has(id)) matchedDocIds.delete(id);
        if (!matchedDocIds.size) return [];
    }
    const allowedPaths = new Set();
    for (const docId of matchedDocIds ?? []) {
        const p = res.docs?.get(docId)?.path;
        if (p) allowedPaths.add(p);
    }
    return candidateFiles.filter((f) => allowedPaths.has(f.path));
}

function hasLargeSymbolBodyInFile(fn, byPath, read, repoRoot) {
    if (!read) return false;
    if (typeof fn?.chars === "number" && Number.isFinite(fn.chars) && fn.chars <= MAX_ASK_INDEXED_BODY_CHARS)
        return false;
    if (repoRoot) {
        try {
            if (statSync(isAbsolute(fn.path) ? fn.path : join(repoRoot, fn.path)).size <= MAX_ASK_INDEXED_BODY_CHARS)
                return false;
        }
        catch { return false; }
    }
    const lines = read(fn.path);
    if (!lines?.length) return false;
    const syms = byPath?.get(fn.path);
    const ranges = syms?.length ? syms.map((s) => [Math.max(1, s.start) - 1, Math.min(lines.length, s.end)]) : [[0, lines.length]];
    for (const [lo, hi] of ranges) {
        let chars = 0;
        for (let i = lo; i < hi; i++) {
            chars += (lines[i]?.length ?? 0) + 1;
            if (chars > MAX_ASK_INDEXED_BODY_CHARS) return true;
        }
    }
    return false;
}

function docMatchesAllTokens(doc, hydratedDoc, leafToks) {
    const channels = [
        hydratedDoc?.body ?? new Set((doc.body ?? []).map((p) => p[0])),
        hydratedDoc?.name ?? new Set((doc.name ?? []).map((p) => p[0])),
        hydratedDoc?.sig ?? new Set((doc.sig ?? []).map((p) => p[0])),
        hydratedDoc?.summary ?? new Set((doc.summary ?? []).map((p) => p[0])),
        hydratedDoc?.exactIdent ?? new Set((doc.exact_ident ?? doc.exactIdent ?? []).map((p) => p[0])),
        hydratedDoc?.literals ?? new Set((doc.literals ?? []).map((p) => p[0])),
    ];
    return leafToks.every((t) => channels.some((c) => c.has(t)));
}

function filterScanFilesByAskIndex(candidateFiles, leaf, graph, contextDir, preloadedAskIdx, byPath, read, rootOverride = null) {
    if (candidateFiles.length <= 15 || !contextDir) return candidateFiles;
    const leafToks = tokenize(leaf);
    if (!leafToks.length) return candidateFiles;
    const repoRoot = rootOverride || graph?.repoRoot || null;
    if (preloadedAskIdx == null) {
        const sqliteMatch = filterScanFilesBySqlitePostings(candidateFiles, leafToks, contextDir);
        if (sqliteMatch !== null) {
            const matchedSet = new Set(sqliteMatch.map((f) => f.path));
            return candidateFiles.filter((f) => matchedSet.has(f.path) || hasLargeSymbolBodyInFile(f, byPath, read, repoRoot));
        }
    }
    const rawIdx = preloadedAskIdx ?? loadAskIndexCached(contextDir);
    if (!Array.isArray(rawIdx?.docs)) return candidateFiles;
    const byId = graph._byId ?? new Map(graph.nodes.map((n) => [n.id, n]));
    const hydratedById = rawIdx._hydrated?.byId;
    const allowedPaths = new Set();
    for (const doc of rawIdx.docs) {
        if (docMatchesAllTokens(doc, hydratedById?.get(doc.id), leafToks)) {
            const p = byId.get(doc.id)?.path;
            if (p) allowedPaths.add(p);
        }
    }
    return candidateFiles.filter((f) => allowedPaths.has(f.path) || hasLargeSymbolBodyInFile(f, byPath, read, repoRoot));
}

function scanReceiverCallSites(filesToScan, ctx) {
    const esc = escapeRegExp(ctx.leaf);
    const isGeneric = GENERIC_MEMBER_NAMES.has(ctx.leaf.toLowerCase());
    const callParts = [`(?:\\.|::|:|->)\\s*${esc}\\s*\\(`, `(?:\\.|::)\\s*${esc}\\b(?!\\s*[=(:])`];
    if (!isGeneric && ctx.leaf.length >= 4) callParts.push(`(?<![A-Za-z0-9_$.])\\b${esc}\\s*\\(`);
    const callRe = new RegExp(callParts.join("|"));
    const defLineRe = new RegExp(`\\b(?:function|def|fn|func)\\b[^(\\n]*\\b${esc}\\s*\\(`);
    const methodDefRe = new RegExp(`^\\s*(?:(?:public|private|protected|static|async|export|override)\\s+)*${esc}\\s*\\([^)\\n]*\\)\\s*(?::[^={;\\n]+)?(?:\\{|;)`);
    const symRange = spanRange(ctx.symbol.span);
    const sites = [];
    const seenEnclosing = new Set();
    let truncated = false;
    for (const fn of filesToScan) {
        const lines = ctx.read(fn.path);
        if (!lines) continue;
        const symsInFile = ctx.byPath.get(fn.path) ?? [];
        const isSelfFile = fn.path === ctx.symbol.path && Boolean(symRange);
        for (let idx = 0; idx < lines.length; idx++) {
            const ln = idx + 1;
            const rawLine = lines[idx];
            if ((isSelfFile && ln >= symRange.start && ln <= symRange.end) || !rawLine.includes(ctx.leaf)) continue;
            const trimmed = rawLine.trim();
            if (/^(?:\/\/|#|--|\*)/.test(trimmed)) continue;
            const codeLine = rawLine.replace(/(["'`])(?:\\.|(?!\1|\\).)*\1/g, "$1$1");
            if (!callRe.test(codeLine) || defLineRe.test(codeLine) || methodDefRe.test(codeLine)) continue;
            const encNode = findSmallestEnclosing(symsInFile, ln) ?? fn;
            if ((encNode.kind !== "file" && ctx.homonymIds.has(encNode.id) && spanRange(encNode.span)?.start === ln)
                || ctx.alreadyLinkedCallerIds.has(encNode.id)
                || seenEnclosing.has(encNode.id)) continue;
            seenEnclosing.add(encNode.id);
            sites.push({
                path: fn.path, line: ln,
                enclosing: encNode.kind !== "file" ? encNode.name : null,
                span: encNode.kind !== "file" ? encNode.span : null,
                text: trimmed.length > 120 ? `${trimmed.slice(0, 117)}…` : trimmed,
            });
            if (sites.length > 16) { truncated = true; break; }
        }
        if (truncated) break;
    }
    return isGeneric && truncated
        ? { sites: [], truncated: false, scannedFiles: ctx.scannedFiles }
        : { sites: sites.slice(0, 16), truncated, scannedFiles: ctx.scannedFiles };
}

function collectUnlinkedReceiverCallSites(graph, symbol, hits, direction, read, contextDir = null, preloadedAskIdx = undefined, rootOverride = null) {
    if (direction !== "in" || !Array.isArray(graph?.nodes) || !symbol || symbol.kind === "file")
        return { sites: [], truncated: false };
    const rawName = String(symbol.name ?? "");
    const leaf = leafOf(rawName);
    const eligible = symbol.kind === "method"
        || (symbol.kind === "function" && (Boolean(symbol.owner) || rawName.includes(".") || Boolean(symbol.exported)));
    if (!eligible || leaf.length < 3 || !/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(leaf))
        return { sites: [], truncated: false };
    const { fileNodes, spansByPath } = getGraphSpansCache(graph);
    const candidateFiles = fileNodes.filter((fn) => reachable(fn.path, symbol.path));
    const homonymIds = new Set();
    for (const n of graph.byBareName ? (graph.byBareName.get(leaf.toLowerCase()) ?? []) : graph.nodes) {
        if (n.path && n.kind !== "file" && leafOf(n.name) === leaf && (n.kind === "method" || n.kind === "function"))
            homonymIds.add(n.id);
    }
    const alreadyLinkedCallerIds = new Set([symbol.id, ...hits.map((h) => h.id)]);
    if (graph._inEdges) {
        for (const hid of homonymIds) {
            for (const e of graph._inEdges.get(hid) ?? []) if (e.relation === "calls") alreadyLinkedCallerIds.add(e.source);
        }
    }
    else {
        for (const e of graph.edges ?? []) if (e.relation === "calls" && homonymIds.has(e.target)) alreadyLinkedCallerIds.add(e.source);
    }
    const filesToScan = filterScanFilesByAskIndex(candidateFiles, leaf, graph, contextDir, preloadedAskIdx, spansByPath, read, rootOverride);
    return scanReceiverCallSites(filesToScan, {
        symbol, leaf, byPath: spansByPath, alreadyLinkedCallerIds, homonymIds, read, scannedFiles: candidateFiles.length,
    });
}

function formatUnlinkedReceiverFooter(symbol, unlinked, hitsCount = 0) {
    const leaf = leafOf(symbol.name) || symbol.name;
    if (!unlinked?.sites?.length) {
        return hitsCount === 0 && !GENERIC_MEMBER_NAMES.has(String(leaf ?? "").toLowerCase()) && typeof unlinked?.scannedFiles === "number"
            ? `  unlinked scan: 0 unlinked references across ${unlinked.scannedFiles} reachable files`
            : null;
    }
    const scanNote = typeof unlinked.scannedFiles === "number" ? `, scanned ${unlinked.scannedFiles} reachable files` : "";
    const lines = [`  unlinked .${leaf}() call sites (${unlinked.sites.length}${unlinked.truncated ? "+" : ""}${scanNote}):`];
    for (const s of unlinked.sites)
        lines.push(`    ? ${s.enclosing ? `${s.enclosing} (${s.path}:${s.span})` : s.path} → ${fmtLine(s.line, s.text)}`);
    if (unlinked.truncated) lines.push(`    … more unlinked sites — run plexer grep ".${leaf}(" --fixed`);
    return lines.join("\n");
}

function appendTargetSymbolSource(symbol, read, opts, seenSourceIds, sourceBudget, lines) {
    if (!opts.source || seenSourceIds.has(symbol.id) || sourceBudget.bytes >= sourceBudget.maxBytes) return;
    const sr = symbol.kind !== "file" ? spanRange(symbol.span) : null;
    const symLines = sr ? sr.end - sr.start + 1 : 0;
    if (!opts.full && opts.seenSpans && sr && symLines >= 15 && isSpanCovered(opts.seenSpans, symbol.path, sr.start, sr.end, 1)) {
        seenSourceIds.add(symbol.id);
        const marker = `// [seen: ${symbol.path}:${symbol.span}; --full]`;
        lines.push(marker);
        sourceBudget.bytes += Buffer.byteLength(marker, "utf8") + 1;
        return;
    }
    const src = formatSymbolSource(symbol, read);
    if (!src) return;
    seenSourceIds.add(symbol.id);
    lines.push(src);
    sourceBudget.bytes += Buffer.byteLength(src, "utf8") + 1;
    if (!opts.shownTargetSpans || !sr) return;
    if (symLines <= MAX_SUBJECT_SOURCE_LINES) {
        opts.shownTargetSpans.push({ file: symbol.path, start: sr.start, end: sr.end });
    }
    else {
        opts.shownTargetSpans.push({ file: symbol.path, start: sr.start, end: sr.start + 23 });
        opts.shownTargetSpans.push({ file: symbol.path, start: Math.max(sr.start, sr.end - 5), end: sr.end });
    }
}

function appendHitMatchLines(ctx) {
    const { symbol, hits, direction, showDepth, read, opts, seenSourceIds, sourceBudget, lines } = ctx;
    const needles = needlesForName(symbol.name);
    const rootIsFile = symbol.kind === "file";
    const namedSpansByPath = new Map();
    const namedNeedlesByPath = new Map();
    for (const h of hits) {
        if (!h.node || h.node.kind === "file") continue;
        const sr = spanRange(h.node.span);
        if (sr) pushMap(namedSpansByPath, h.node.path, sr);
        for (const nd of needlesForName(h.node.name)) pushMap(namedNeedlesByPath, h.node.path, nd);
    }
    let sourceIndex = 0;
    const hardMaxBytes = opts.hardMaxBytes ?? Infinity;
    for (let hIdx = 0; hIdx < hits.length; hIdx++) {
        if (sourceBudget.bytes >= hardMaxBytes) {
            lines.push(`  … (+${hits.length - hIdx} more ${dirLabel(direction)} — narrow symbols or --depth)`);
            break;
        }
        const h = hits[hIdx];
        let extraExcludes = [];
        let extraNeedles = [];
        if (h.node?.kind === "file") {
            extraExcludes = namedSpansByPath.get(h.node.path) ?? [];
            extraNeedles = namedNeedlesByPath.get(h.node.path) ?? [];
        }
        else if (h.node) {
            const hr = spanRange(h.node.span);
            if (hr) {
                const hLen = hr.end - hr.start;
                extraExcludes = (namedSpansByPath.get(h.node.path) ?? [])
                    .filter((r) => r.start >= hr.start && r.end <= hr.end && r.end - r.start < hLen);
            }
        }
        const quote = !opts.omitQuotes && sourceBudget.bytes < sourceBudget.maxBytes
            ? quoteFor(h, needles, read, {
                symbol, rootIsFile, excludeRanges: extraExcludes, extraNeedles,
                source: Boolean(opts.source), sourceIndex, seenSourceIds,
                shownTargetSpans: opts.shownTargetSpans ?? null, sourceBudget, adapters: opts.adapters ?? opts.graph?.adapters ?? null,
            })
            : undefined;
        if (opts.source && h.node && !isTestPath(h.node.path)) sourceIndex++;
        const rendered = hitLine(direction, h, showDepth, quote, { rootIsFile, source: Boolean(opts.source) });
        sourceBudget.bytes += Buffer.byteLength(rendered, "utf8") + 1;
        lines.push(rendered);
    }
}

export function renderMatchBlock(symbol, hits, direction, showDepth, candidateCount, read, opts = {}) {
    const testLinks = opts.testLinks ?? (opts.graph ? linkTestsForGraph(opts.graph) : null);
    const unlinked = opts.unlinked ?? (opts.graph ? collectUnlinkedReceiverCallSites(opts.graph, symbol, hits, direction, read, opts.contextDir, opts.askIndex, opts.root ?? null) : null);
    const artifactLinks = opts.links && opts.graph ? collectSymbolArtifactLinks(opts.graph, symbol, direction) : null;
    const seenSourceIds = opts.seenSourceIds ?? new Set();
    const sourceBudget = opts.sourceBudget ?? { bytes: 0, maxBytes: 5400 };
    const head = headerOf(symbol);
    const lines = [head];
    sourceBudget.bytes += Buffer.byteLength(head, "utf8") + 1;
    appendTargetSymbolSource(symbol, read, opts, seenSourceIds, sourceBudget, lines);
    if (!hits.length) {
        lines.push(looseNoteFor(direction, symbol.name, candidateCount));
    }
    else {
        appendHitMatchLines({ symbol, hits, direction, showDepth, read, opts, seenSourceIds, sourceBudget, lines });
        if (opts.sharedTransitiveNote) lines.push(opts.sharedTransitiveNote);
    }
    for (const f of [
        formatUnlinkedReceiverFooter(symbol, unlinked, hits.length),
        coveringTestsFooter(symbol, hits, direction, testLinks),
        formatArtifactLinksFooter(artifactLinks, direction),
    ]) {
        if (f) {
            lines.push(f);
            sourceBudget.bytes += Buffer.byteLength(f, "utf8") + 1;
        }
    }
    return lines.join("\n");
}

export function looseNoteFor(direction, name, candidateCount) {
    const ambiguity = candidateCount > 1 ? ` (${candidateCount} ambiguous "${name}" defs)` : "";
    return `  no indexed ${dirLabel(direction)} (${direction === "out" ? "outgoing" : "incoming"} edges absent)${ambiguity} — try \`plexer grep "${name}"\` (bare name or Type.method).`;
}

function lexicalFallbackHits(graph, symbol, read) {
    if (!Array.isArray(graph?.nodes) || !symbol?.name || symbol.name.length < 3) return [];
    const needles = needlesForName(symbol.name);
    if (!needles.length) return [];
    const symRange = spanRange(symbol.span);
    const { allFileNodes, spansByPath } = getGraphSpansCache(graph);
    const hits = [];
    const seenIds = new Set([symbol.id]);
    for (const fn of allFileNodes) {
        if (isTestPath(fn.path) && hits.length >= 6) continue;
        const matches = referenceLines(fn.path, fn.span || "L1-L999999", needles, read, {
            excludeRanges: fn.path === symbol.path && symRange ? [symRange] : [],
            maxMatches: 4, contextLines: 0,
        });
        const candidates = spansByPath.get(fn.path) ?? [];
        for (const m of matches) {
            const targetNode = findSmallestEnclosing(candidates, m.n, symbol.id) ?? fn;
            if (seenIds.has(targetNode.id)) continue;
            seenIds.add(targetNode.id);
            hits.push({ id: targetNode.id, relation: "references", depth: 1, node: targetNode });
            if (hits.length >= 10) return hits;
        }
    }
    return hits;
}

export const symbolJson = (n) => ({ id: n.id, name: n.name, kind: n.kind, path: n.path, span: n.span });

export function hitJson(hit) {
    return {
        id: hit.id, relation: hit.relation, depth: hit.depth,
        ...(hit.via && hit.via.kind !== "file" ? { via: hit.via.name } : {}),
        ...(hit.node ? { name: hit.node.name, kind: hit.node.kind, path: hit.node.path, span: hit.node.span } : {}),
    };
}

function createCliError(message, { code = "ERR_PLEXER_CLI", json = false } = {}) {
    const err = new Error(message);
    err.code = code;
    err.exitCode = 1;
    if (json) err.cliJson = { error: message };
    return err;
}

export function resolveCliChoice(raw, flagLabel, allowed, defaultValue) {
    if (raw === undefined) return defaultValue;
    if (allowed.includes(raw)) return raw;
    const listStr = allowed.length === 2 ? `"${allowed[0]}" or "${allowed[1]}"` : `${allowed.slice(0, -1).join(", ")} or ${allowed[allowed.length - 1]}`;
    throw createCliError(`${flagLabel} must be ${listStr}, got "${raw}"`, { code: "ERR_INVALID_OPTION" });
}

export const resolveDirection = (raw) => resolveCliChoice(raw, "--direction", ["in", "out"], "in");

export function resolveCliDepth(raw, defaultDepth = DEFAULT_DEPTH) {
    if (raw === undefined) return defaultDepth;
    const d = parseWalkDepth(raw, defaultDepth);
    if (Number.isNaN(d)) {
        throw createCliError(`--depth must be a positive number or "all", got "${raw}"`, { code: "ERR_INVALID_DEPTH" });
    }
    return d;
}

function missingSymbolMessage(graph, q, inPrefix) {
    const suggestions = suggestNearTargets(graph, q, inPrefix, 3);
    return `no symbol "${q}" in the graph — ${suggestions.length ? `did you mean: ${suggestions.join(", ")}?` : "check spelling or run plexer build"}`;
}

function collectCallerMatchesForQueries(graph, read, queries, direction, depth, opts) {
    const allResults = [];
    const seenIds = new Set();
    for (const q of queries) {
        let matches;
        try { matches = resolveSymbol(graph, q, opts.in ? { in: opts.in } : {}); }
        catch (err) { throw createCliError(err instanceof Error ? err.message : String(err), { code: "ERR_SYMBOL_RESOLVE", json: Boolean(opts.json) }); }
        if (!matches.length) {
            if (!opts.json && direction === "in") {
                const pseudo = { id: `__query__:${q}`, name: q, kind: "reference", path: "", span: "" };
                const lexHits = lexicalFallbackHits(graph, pseudo, read);
                if (lexHits.length) { allResults.push({ query: q, symbol: pseudo, candidateCount: 1, hits: lexHits }); continue; }
            }
            if (queries.length === 1) throw createCliError(missingSymbolMessage(graph, q, opts.in), { code: "ERR_SYMBOL_NOT_FOUND", json: Boolean(opts.json) });
            const suggestions = suggestNearTargets(graph, q, opts.in, 3);
            console.error(`⚠ no symbol "${q}" in the graph — ${suggestions.length ? `did you mean: ${suggestions.join(", ")}? (skipping)` : "skipping"}`);
            continue;
        }
        for (const symbol of matches) {
            if (seenIds.has(symbol.id)) continue;
            seenIds.add(symbol.id);
            let hits = edgeWalk(graph, symbol, direction, depth);
            const usesReceiver = symbol.kind === "method"
                || (symbol.kind === "function" && (Boolean(symbol.owner) || String(symbol.name ?? "").includes(".")));
            if (!hits.length && direction === "in" && !usesReceiver)
                hits = lexicalFallbackHits(graph, symbol, read);
            allResults.push({ query: q, symbol, candidateCount: matches.length, hits });
        }
    }
    return allResults;
}

function formatCallersJsonPayload(queries, allResults, ctx) {
    const { graph, direction, read, contextDir, root, opts } = ctx;
    return {
        query: queries.length === 1 ? queries[0] : queries,
        matches: allResults.map((r) => {
            const m = { symbol: symbolJson(r.symbol), hits: r.hits.map(hitJson) };
            if (r.hits.truncated) m.truncated = true;
            const unlinked = collectUnlinkedReceiverCallSites(graph, r.symbol, r.hits, direction, read, contextDir, undefined, root);
            if (unlinked.sites.length) m.unlinkedCallSites = unlinked.sites;
            if (opts.links) {
                const links = collectSymbolArtifactLinks(graph, r.symbol, direction);
                if (links.length) {
                    m.artifactLinks = links.map((l) => ({
                        source: l.source, target: l.target, relation: l.relation,
                        ...(l.sites ? { sites: l.sites } : {}),
                        ...(l.rawRef ? { rawRef: l.rawRef } : {}),
                        ...(l.refKind ? { refKind: l.refKind } : {}),
                        ...(l.broken ? { broken: true, ...(l.reason ? { reason: l.reason } : {}) } : {}),
                    }));
                }
            }
            if (!r.hits.length) m.note = looseNoteFor(direction, r.symbol.name, r.candidateCount);
            return m;
        }),
    };
}

function dedupeCrossQueryHits(hits, symbol, candidateCount, idx, totalResults, state) {
    let dedupedHits = candidateCount > 1 && idx > 0
        ? hits.filter((h) => !state.seenHomonymKeys.has(`${symbol.name}:${h.id}:${h.relation}:${h.depth}`))
        : hits;
    let sharedTransitiveNote = null;
    if (totalResults > 1 && idx > 0 && dedupedHits.length) {
        const skippedVia = new Set();
        let skippedCount = 0;
        dedupedHits = dedupedHits.filter((h) => {
            const prev = h.depth > 1 ? state.seenDepth.get(h.id) : null;
            if (prev && prev.depth <= h.depth) { skippedCount++; skippedVia.add(prev.sym); return false; }
            return true;
        });
        if (skippedCount > 0)
            sharedTransitiveNote = `  (+${skippedCount} transitive ${dirLabel(state.direction)} already listed above under ${[...skippedVia].slice(0, 3).join(", ")})`;
    }
    for (const h of dedupedHits) {
        state.seenHomonymKeys.add(`${symbol.name}:${h.id}:${h.relation}:${h.depth}`);
        const prev = state.seenDepth.get(h.id);
        if (!prev || h.depth < prev.depth) state.seenDepth.set(h.id, { depth: h.depth, sym: symbol.name });
    }
    return { dedupedHits, sharedTransitiveNote };
}

function renderCallersTextBlocks(allResults, ctx) {
    const { graph, direction, showDepth, read, opts, contextDir, root } = ctx;
    const blocks = [];
    const seenSourceIds = new Set();
    const state = { seenHomonymKeys: new Set(), seenDepth: new Map(), direction };
    const testLinks = direction === "in" ? linkTestsForGraph(graph) : null;
    const totalHardCap = opts.full ? 8600 : 7200;
    const quotePoolCap = opts.full ? (allResults.length > 1 ? 5600 : 7200) : (allResults.length > 1 ? 4600 : 5800);
    const maxBytesPerSymbol = allResults.length > 1 ? Math.max(900, Math.floor(quotePoolCap / allResults.length)) : quotePoolCap;
    let totalBytes = 0;
    for (let idx = 0; idx < allResults.length; idx++) {
        if (totalBytes >= totalHardCap) {
            blocks.push(`… (+${allResults.length - idx} more symbols omitted to fit 9 KB budget — query remaining symbols separately)`);
            break;
        }
        const { symbol, candidateCount, hits } = allResults[idx];
        const remainingQuote = Math.max(0, quotePoolCap - totalBytes);
        const { dedupedHits, sharedTransitiveNote } = dedupeCrossQueryHits(hits, symbol, candidateCount, idx, allResults.length, state);
        if (idx > 0 && candidateCount > 1 && !dedupedHits.length && hits.length) {
            blocks.push(`${headerOf(symbol)}\n  (shared/transitive ${dirLabel(direction)} shown above)`);
            continue;
        }
        const rendered = renderMatchBlock(symbol, dedupedHits, direction, showDepth, candidateCount, read, {
            source: opts.source && remainingQuote > 0, full: Boolean(opts.full), links: Boolean(opts.links),
            omitQuotes: remainingQuote <= 0, hardMaxBytes: Math.max(400, totalHardCap - totalBytes),
            sharedTransitiveNote, seenSourceIds,
            sourceBudget: { bytes: 0, maxBytes: Math.min(maxBytesPerSymbol, remainingQuote) },
            seenSpans: opts.seenSpans ?? null, shownTargetSpans: opts.shownTargetSpans ?? null,
            graph, contextDir, root, testLinks, adapters: opts.adapters ?? graph?.adapters ?? null,
        });
        const finalBlock = rendered + (hits.truncated ? `\n  … (closure truncated at ${hits.length} ${dirLabel(direction)})` : "");
        blocks.push(finalBlock);
        totalBytes += Buffer.byteLength(finalBlock, "utf8") + 2;
    }
    return blocks;
}

export function runCallersCommand(queryInput, dir, opts = {}) {
    const root = resolve(dir);
    const contextDir = contextDirFor(root, opts.contextDir ?? opts.globalDir);
    const graph = loadGraphCached(contextDir);
    if (!graph) throw createCliError(`no graph found at ${contextDir} — run \`plexer build\` first`, { code: "ERR_NO_GRAPH", json: Boolean(opts.json) });
    const queries = (Array.isArray(queryInput) ? queryInput : [queryInput]).filter(Boolean);
    const direction = resolveDirection(opts.direction);
    const depth = resolveCliDepth(opts.depth, DEFAULT_DEPTH);
    const read = fileReader(root);
    const allResults = collectCallerMatchesForQueries(graph, read, queries, direction, depth, opts);
    if (!allResults.length) throw createCliError(missingSymbolMessage(graph, queries.join(", "), opts.in), { code: "ERR_SYMBOL_NOT_FOUND", json: Boolean(opts.json) });
    if (opts.json) {
        console.log(JSON.stringify(formatCallersJsonPayload(queries, allResults, { graph, direction, read, contextDir, root, opts }), null, 2));
        return;
    }
    const sessionState = !opts.full && opts.sessionId ? readSessionState(opts.sessionId) : null;
    const shownTargetSpans = sessionState ? [] : null;
    const blocks = renderCallersTextBlocks(allResults, {
        graph, direction, showDepth: depth > 1, read, contextDir, root,
        opts: { ...opts, seenSpans: sessionState?.seenSpans ?? null, shownTargetSpans },
    });
    const outText = `${blocks.join("\n\n")}\n`;
    if (sessionState && shownTargetSpans.length > 0 && Buffer.byteLength(outText, "utf8") <= 9500) {
        sessionState.seenSpans = sessionState.seenSpans && typeof sessionState.seenSpans === "object" ? sessionState.seenSpans : {};
        for (const sp of shownTargetSpans) mergeSpan(sessionState.seenSpans, sp.file, sp.start, sp.end);
        writeSessionState(opts.sessionId, sessionState);
    }
    process.stdout.write(outText);
}
