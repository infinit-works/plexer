/**
 * `callers`, `callees`, `impact`, and `blast` CLI command handlers (`src/cli/commands/callers.js`).
 */
import { existsSync, statSync } from "node:fs";
import { isAbsolute, join, posix, relative, resolve } from "node:path";
import { buildConfidenceTiers, describeBreak, formatConfidenceTiersText } from "../../util/confidence.js";
import { contextDirFor } from "../../context/node-file.js";
import { scopesHereClause } from "../../context/scopes.js";
import { WALK_RELATIONS, isArtifactNode, isInterfaceDispatchEdge, resolveSymbol } from "../../context/symbol-query.js";
import { canonicalFileStem } from "../../context/test-links.js";
import { fuseLspReferencesForSymbol, mergeLspHitsIntoCallers } from "../../lsp/fuse.js";
import {
    queryCodeFileEntriesSqlite,
    queryFileNodesSqlite,
    queryGraphMetaSqlite,
    queryIncomingEdgesSqlite,
    queryIndexedFilesSqlite,
    queryMultiHopCallersSqlite,
    queryNodesByIdsSqlite,
    queryNodesByNameSqlite,
    queryOutgoingEdgesSqlite,
} from "../../storage/sqlite-query.js";
import { GENERIC_MEMBER_NAMES } from "../../util/id.js";
import { isTestPath, normalizePathPrefix, pushMap, toPosixPath } from "../../util/paths.js";
import { loadSessionStoreHelpers, parseNonNegIntOption } from "./context.js";

function resolveCallersConfidence(opts, ctx) {
    if (opts.all) return "all";
    if (opts.confidence === undefined) return "default";
    const val = String(opts.confidence).trim().toLowerCase();
    if (val === "extracted" || val === "all") return val;
    ctx.errLine(`✗ --confidence must be "extracted" or "all", got "${opts.confidence}"`);
    ctx.exit(1);
    return "default";
}

function filterCallersGraphByConfidence(graph, confidence) {
    if (!graph || confidence === "all") return graph;
    const edges = (graph.edges ?? []).filter((e) => e && !isInterfaceDispatchEdge(e) && (confidence !== "extracted" || !e.confidence || e.confidence === "extracted"));
    const _inEdges = new Map(), _outEdges = new Map();
    for (const e of edges) {
        if (e.target) pushMap(_inEdges, e.target, e);
        if (e.source) pushMap(_outEdges, e.source, e);
    }
    return { ...graph, edges, _inEdges, _outEdges };
}

function partitionGraphCodeNodes(graph, includeTests = true) {
    const byPath = new Map(), fileNodes = [];
    for (const n of graph.nodes ?? []) {
        if (!n.path || isArtifactNode(n)) continue;
        if (n.kind === "file") { if (includeTests || !isTestPath(n.path)) fileNodes.push(n); continue; }
        const m = /^L?(\d+)(?:-L?(\d+))?/.exec(String(n.span ?? ""));
        if (!m) continue;
        const start = Number(m[1]), end = m[2] ? Number(m[2]) : start;
        pushMap(byPath, n.path, { node: n, start, end, len: end - start });
    }
    return { byPath, fileNodes };
}

function findEnclosingCodeNode(candidates, lineNum, fallbackNode, excludeId = null) {
    let best = null;
    for (const c of candidates) {
        if (c.node.id !== excludeId && lineNum >= c.start && lineNum <= c.end && (!best || c.len < best.len)) best = c;
    }
    return best ? best.node : fallbackNode;
}

function runLexicalFallbackHits(graph, symbol, read, { needlesForName, referenceLines, spanRange }) {
    if (!graph?.nodes || !symbol?.name || symbol.name.length < 3) return [];
    const needles = needlesForName(symbol.name);
    if (needles.length === 0) return [];
    const symRange = spanRange(symbol.span);
    const { byPath, fileNodes } = partitionGraphCodeNodes(graph, true);
    const hits = [], seen = new Set([symbol.id]);
    for (const fn of fileNodes) {
        if (isTestPath(fn.path) && hits.length >= 6) continue;
        const matches = referenceLines(fn.path, fn.span || "L1-L999999", needles, read, {
            excludeRanges: fn.path === symbol.path && symRange ? [symRange] : [], maxMatches: 4, contextLines: 0,
        });
        const cands = byPath.get(fn.path) ?? [];
        for (const m of matches) {
            const target = findEnclosingCodeNode(cands, m.n, fn, symbol.id);
            if (seen.has(target.id)) continue;
            seen.add(target.id);
            hits.push({ id: target.id, relation: "references", depth: 1, node: target });
            if (hits.length >= 10) return hits;
        }
    }
    return hits;
}

function findUnlinkedReceiverSites(graph, symbol, hits, direction, read, contextDir, helpers) {
    const { escapeRegExp, spanRange, reachable, filesUsingName } = helpers;
    if (direction !== "in" || !graph?.nodes || !symbol || symbol.kind === "file") return [];
    const rawName = String(symbol.name ?? ""), leaf = rawName.split(/[.:#]/).pop() ?? "";
    const eligible = symbol.kind === "method" || (symbol.kind === "function" && (Boolean(symbol.owner) || rawName.includes(".") || Boolean(symbol.exported)));
    if (!eligible || leaf.length < 3 || !/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(leaf)) return [];
    const { byPath, fileNodes } = partitionGraphCodeNodes(graph, false);
    const homonymIds = new Set();
    for (const n of (graph.byBareName?.get(leaf.toLowerCase()) ?? graph.nodes)) {
        if (n.path && n.kind !== "file" && (n.kind === "method" || n.kind === "function") && String(n.name ?? "").split(/[.:#]/).pop() === leaf) homonymIds.add(n.id);
    }
    const linked = new Set([symbol.id, ...hits.map((h) => h.id)]);
    for (const hid of homonymIds) for (const e of graph._inEdges?.get(hid) ?? []) if (e.relation === "calls") linked.add(e.source);
    const files = filesUsingName(fileNodes.filter((fn) => reachable(fn.path, symbol.path)), leaf, contextDir);
    const esc = escapeRegExp(leaf), isGeneric = GENERIC_MEMBER_NAMES.has(leaf.toLowerCase());
    const callParts = [`(?:\\.|::|:|->)\\s*${esc}\\s*\\(`, `(?:\\.|::)\\s*${esc}\\b(?!\\s*[=(:])`, ...(!isGeneric && leaf.length >= 4 ? [`(?<![A-Za-z0-9_$.])\\b${esc}\\s*\\(`] : [])];
    const callRe = new RegExp(callParts.join("|"));
    const defRe = new RegExp(`\\b(?:function|def|fn|func)\\b[^(\\n]*\\b${esc}\\s*\\(|^\\s*(?:(?:public|private|protected|static|async|export|override)\\s+)*${esc}\\s*\\(`);
    const symRange = spanRange(symbol.span), sites = [], seenEnc = new Set();
    for (const fn of files) {
        const lines = read(fn.path);
        if (!lines) continue;
        const cands = byPath.get(fn.path) ?? [], selfFile = fn.path === symbol.path && symRange;
        for (let i = 0; i < lines.length; i++) {
            const ln = i + 1, raw = lines[i];
            if ((selfFile && ln >= symRange.start && ln <= symRange.end) || !raw.includes(leaf)) continue;
            const trimmed = raw.trim();
            if (/^(?:\/\/|#|--|\*)/.test(trimmed)) continue;
            const code = raw.replace(/(["'`])(?:\\.|(?!\1|\\).)*\1/g, "$1$1");
            if (!callRe.test(code) || defRe.test(code)) continue;
            const enc = findEnclosingCodeNode(cands, ln, fn, null);
            if ((enc.kind !== "file" && homonymIds.has(enc.id) && spanRange(enc.span)?.start === ln) || linked.has(enc.id) || seenEnc.has(enc.id)) continue;
            seenEnc.add(enc.id);
            sites.push({ path: fn.path, line: ln, enclosing: enc.kind !== "file" ? enc.name : null, span: enc.kind !== "file" ? enc.span : null, text: trimmed.length > 120 ? `${trimmed.slice(0, 117)}…` : trimmed });
            if (sites.length > 16) return isGeneric ? [] : sites.slice(0, 16);
        }
    }
    return sites.slice(0, 16);
}

async function collectCallerSymbolResults(graph, queries, direction, depth, opts, limit, ctx) {
    const allResults = [], seenIds = new Set();
    const capHits = (list) => (limit !== undefined && list.length > limit ? { hits: list.slice(0, limit), limitTruncated: true } : { hits: list, limitTruncated: false });
    for (const q of queries) {
        let matches;
        try { matches = resolveSymbol(graph, q, opts.in ? { in: opts.in } : {}); }
        catch (err) { ctx.errLine(`✗ ${err instanceof Error ? err.message : String(err)}`); ctx.exit(1); return null; }
        if (matches.length === 0) {
            if (!opts.json && direction === "in" && opts.read) {
                const pseudo = { id: `__query__:${q}`, name: q, kind: "reference", path: "", span: "" };
                const { hits, limitTruncated } = capHits(runLexicalFallbackHits(graph, pseudo, opts.read, opts.lexicalHelpers));
                if (hits.length > 0) { allResults.push({ query: q, symbol: pseudo, candidateCount: 1, hits, limitTruncated }); continue; }
            }
            const suggestions = (await import("../../ask/text-helpers.js")).suggestNearTargets(graph, q, opts.in, 3);
            const tail = suggestions.length ? `did you mean: ${suggestions.join(", ")}?` : "check spelling or run plexer build";
            if (queries.length === 1) { ctx.errLine(`✗ no symbol "${q}" in the graph — ${tail}`); ctx.exit(1); return null; }
            ctx.errLine(`⚠ no symbol "${q}" in the graph — ${tail} (skipping)`);
            continue;
        }
        for (const symbol of matches) {
            if (seenIds.has(symbol.id)) continue;
            seenIds.add(symbol.id);
            let rawHits = opts.edgeWalk(graph, symbol, direction, depth);
            const usesReceiver = symbol.kind === "method" || (symbol.kind === "function" && (Boolean(symbol.owner) || String(symbol.name ?? "").includes(".")));
            if (rawHits.length === 0 && direction === "in" && !usesReceiver && opts.read) {
                rawHits = runLexicalFallbackHits(graph, symbol, opts.read, opts.lexicalHelpers);
            }
            allResults.push({ query: q, symbol, candidateCount: matches.length, ...capHits(rawHits) });
        }
    }
    return allResults;
}

const LOOKS_LIKE_FILE_PREFIX_RE = /(?:^|\/)[^/]+\.[A-Za-z0-9]{1,10}$/;
const NON_CODE_TEST_EXT_RE = /\.(?:json|jsonc|json5|ya?ml|toml|md|mdx|rst|adoc|asciidoc|txt|csv|tsv|xml|html?|css|scss|sass|less|svg|png|jpe?g|gif|webp|avif|ico|wasm|pdf|lock|log|snap|golden)$/i;
const ARCHIVE_OR_FIXTURE_SEG_RE = /(?:^|\/)(?:archive|archives|fixtures?|testdata|__snapshots__|snapshots?)\//i;
const isCodeTestPath = (p) => Boolean(p && isTestPath(p) && !NON_CODE_TEST_EXT_RE.test(p) && !ARCHIVE_OR_FIXTURE_SEG_RE.test(p));

function buildSqliteCoveringTestLinks(outDir, allResults) {
    const prodPaths = [...new Set(allResults.map((r) => r.symbol?.path).filter((p) => p && !isTestPath(p)))];
    if (prodPaths.length === 0) return { testsForSymbol: () => [] };
    const fileTests = new Map();
    const record = (prod, test, kind) => {
        let m = fileTests.get(prod);
        if (!m) { m = new Map(); fileTests.set(prod, m); }
        const prev = m.get(test);
        if (!prev || (kind === "module_import" && prev === "stem_companion")) m.set(test, kind);
    };
    const inImports = queryIncomingEdgesSqlite(outDir, prodPaths, { relations: ["imports"], maxEdges: 500 });
    const srcNodes = queryNodesByIdsSqlite(outDir, inImports.map((e) => e.source));
    const barrelProdsByBarrel = new Map();
    for (const e of inImports) {
        if (isInterfaceDispatchEdge(e)) continue;
        const src = srcNodes.get(e.source);
        if (!src?.path || isArtifactNode(src)) continue;
        if (isCodeTestPath(src.path)) record(e.target, src.path, "module_import");
        else if (src.kind === "file" && !isTestPath(src.path)) pushMap(barrelProdsByBarrel, src.id, e.target);
    }
    if (barrelProdsByBarrel.size > 0) {
        const barrelIds = [...barrelProdsByBarrel.keys()];
        const barrelIn = queryIncomingEdgesSqlite(outDir, barrelIds, { relations: ["imports"], maxEdges: 500 });
        const barrelTestNodes = queryNodesByIdsSqlite(outDir, barrelIn.map((e) => e.source));
        const barrelOut = queryOutgoingEdgesSqlite(outDir, barrelIds, { relations: ["imports"], maxEdges: 500 });
        const barrelOutCount = new Map();
        for (const oe of barrelOut) barrelOutCount.set(oe.source, (barrelOutCount.get(oe.source) ?? 0) + 1);
        for (const be of barrelIn) {
            if (isInterfaceDispatchEdge(be)) continue;
            const tNode = barrelTestNodes.get(be.source);
            if (!tNode?.path || isArtifactNode(tNode) || !isCodeTestPath(tNode.path)) continue;
            const testStem = canonicalFileStem(tNode.path);
            const outCnt = barrelOutCount.get(be.target) ?? 0;
            for (const prod of barrelProdsByBarrel.get(be.target) ?? []) {
                if (canonicalFileStem(prod) === testStem || outCnt <= 4) record(prod, tNode.path, "module_import");
            }
        }
    }
    const allCodeFiles = queryCodeFileEntriesSqlite(outDir);
    const prodStems = new Map();
    for (const p of prodPaths) {
        const stem = canonicalFileStem(p);
        if (stem.length >= 2) pushMap(prodStems, stem, p);
    }
    if (prodStems.size > 0) {
        const allProdByStem = new Map();
        const testFiles = [];
        for (const f of allCodeFiles) {
            if (isCodeTestPath(f.path)) testFiles.push(f.path);
            else if (!isTestPath(f.path)) {
                const s = canonicalFileStem(f.path);
                if (prodStems.has(s)) pushMap(allProdByStem, s, f.path);
            }
        }
        const dirSim = (srcP, testP) => {
            const sSeg = toPosixPath(posix.dirname(srcP)).split("/").filter((s) => s && !/^(?:\.|src|lib|app|pkg)$/.test(s));
            const tSeg = toPosixPath(posix.dirname(testP)).split("/").filter((s) => s && s !== "." && !/^(?:__tests__|tests?|specs?|bench|benchmarks?)$/i.test(s));
            let shared = 0;
            for (let i = 0; i < Math.min(sSeg.length, tSeg.length); i++) {
                if (sSeg[sSeg.length - 1 - i] === tSeg[tSeg.length - 1 - i]) shared++;
                else break;
            }
            return shared;
        };
        for (const tPath of testFiles) {
            const stem = canonicalFileStem(tPath);
            const candidates = allProdByStem.get(stem);
            if (!candidates?.length) continue;
            let picked = candidates;
            if (candidates.length > 1) {
                let bestSim = -1, best = [];
                for (const c of candidates) {
                    const sim = dirSim(c, tPath);
                    if (sim > bestSim) { bestSim = sim; best = [c]; }
                    else if (sim === bestSim) best.push(c);
                }
                picked = best.length === 1 || bestSim >= 1 ? best : [];
            }
            for (const c of picked) if (prodPaths.includes(c)) record(c, tPath, "stem_companion");
        }
    }
    const rank = { symbol_call: 3, module_import: 2, stem_companion: 1 };
    return {
        testsForSymbol(_symbolId, filePath = null, includeFileLevel = true) {
            if (!includeFileLevel || !filePath) return [];
            const m = fileTests.get(filePath);
            if (!m || m.size === 0) return [];
            const prodStem = canonicalFileStem(filePath);
            const score = (tf, kind) => rank[kind] + (prodStem.length >= 2 && canonicalFileStem(tf) === prodStem ? 1.5 : 0);
            return [...m.entries()].map(([testFile, kind]) => ({ testFile, kind }))
                .sort((a, b) => score(b.testFile, b.kind) - score(a.testFile, a.kind) || a.testFile.localeCompare(b.testFile));
        },
    };
}

function findUnlinkedReceiverSitesSqlite(outDir, symbol, hits, direction, read, contextDir, helpers) {
    const { escapeRegExp, spanRange, reachable, filesUsingName } = helpers;
    if (direction !== "in" || !symbol || symbol.kind === "file") return { sites: [], truncated: false };
    const rawName = String(symbol.name ?? ""), leaf = rawName.split(/[.:#]/).pop() ?? "";
    const eligible = symbol.kind === "method" || (symbol.kind === "function" && (Boolean(symbol.owner) || rawName.includes(".") || Boolean(symbol.exported)));
    if (!eligible || leaf.length < 3 || !/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(leaf)) return { sites: [], truncated: false };
    const fileNodes = queryCodeFileEntriesSqlite(outDir).filter((fn) => !isTestPath(fn.path));
    const candidateFiles = fileNodes.filter((fn) => reachable(fn.path, symbol.path));
    const homonymIds = new Set();
    for (const n of queryNodesByNameSqlite(outDir, leaf, { limit: Infinity })) {
        if (n.path && n.kind !== "file" && (n.kind === "method" || n.kind === "function") && String(n.name ?? "").split(/[.:#]/).pop() === leaf) homonymIds.add(n.id);
    }
    const linked = new Set([symbol.id, ...hits.map((h) => h.id)]);
    if (homonymIds.size > 0) {
        for (const e of queryIncomingEdgesSqlite(outDir, homonymIds, { relations: ["calls"], maxEdges: Infinity })) linked.add(e.source);
    }
    const files = filesUsingName(candidateFiles, leaf, contextDir);
    const esc = escapeRegExp(leaf), isGeneric = GENERIC_MEMBER_NAMES.has(leaf.toLowerCase());
    const callParts = [`(?:\\.|::|:|->)\\s*${esc}\\s*\\(`, `(?:\\.|::)\\s*${esc}\\b(?!\\s*[=(:])`, ...(!isGeneric && leaf.length >= 4 ? [`(?<![A-Za-z0-9_$.])\\b${esc}\\s*\\(`] : [])];
    const callRe = new RegExp(callParts.join("|"));
    const defRe = new RegExp(`\\b(?:function|def|fn|func)\\b[^(\\n]*\\b${esc}\\s*\\(|^\\s*(?:(?:public|private|protected|static|async|export|override)\\s+)*${esc}\\s*\\(`);
    const symRange = spanRange(symbol.span), sites = [], seenEnc = new Set();
    let truncated = false;
    for (const fn of files) {
        const lines = read(fn.path);
        if (!lines) continue;
        const cands = queryFileNodesSqlite(outDir, fn.path).reduce((acc, n) => {
            if (n.kind !== "file" && !isArtifactNode(n)) {
                const sr = spanRange(n.span);
                if (sr) acc.push({ node: n, start: sr.start, end: sr.end, len: sr.end - sr.start });
            }
            return acc;
        }, []);
        const selfFile = fn.path === symbol.path && symRange;
        for (let i = 0; i < lines.length; i++) {
            const ln = i + 1, raw = lines[i];
            if ((selfFile && ln >= symRange.start && ln <= symRange.end) || !raw.includes(leaf)) continue;
            const trimmed = raw.trim();
            if (/^(?:\/\/|#|--|\*)/.test(trimmed)) continue;
            const code = raw.replace(/(["'`])(?:\\.|(?!\1|\\).)*\1/g, "$1$1");
            if (!callRe.test(code) || defRe.test(code)) continue;
            const enc = findEnclosingCodeNode(cands, ln, fn, null);
            if ((enc.kind !== "file" && homonymIds.has(enc.id) && spanRange(enc.span)?.start === ln) || linked.has(enc.id) || seenEnc.has(enc.id)) continue;
            seenEnc.add(enc.id);
            sites.push({ path: fn.path, line: ln, enclosing: enc.kind !== "file" ? enc.name : null, span: enc.kind !== "file" ? enc.span : null, text: trimmed.length > 120 ? `${trimmed.slice(0, 117)}…` : trimmed });
            if (sites.length > 16) { truncated = true; break; }
        }
        if (truncated) break;
    }
    return isGeneric && truncated
        ? { sites: [], truncated: false, scannedFiles: candidateFiles.length }
        : { sites: sites.slice(0, 16), truncated, scannedFiles: candidateFiles.length };
}

function tryCollectCallerResultsSqlite(outDir, queries, direction, depth, confidence, opts, limit, ctx, { impactOfMany, MAX_CLOSURE_NODES }) {
    if (opts.links) return { fallback: true };
    const meta = queryGraphMetaSqlite(outDir);
    if (!meta) return { fallback: true };
    if (opts.in) {
        const prefixes = (Array.isArray(opts.in) ? opts.in : [opts.in]).map(normalizePathPrefix).filter(Boolean);
        for (const p of prefixes) {
            if (queryIndexedFilesSqlite(outDir, { prefix: p }).length === 0) {
                const display = LOOKS_LIKE_FILE_PREFIX_RE.test(p) ? p : `${p}/`;
                const scopes = meta?.scopes ?? [{ prefix: "", label: "", markers: [] }];
                ctx.errLine(`✗ nothing indexed under "${display}"${scopesHereClause(scopes)} (or any path prefix)`);
                ctx.exit(1);
                return { handled: true };
            }
        }
    }
    const hasLuau = !meta?.languages || meta.languages.includes("luau") || meta.languages.includes("lua");
    const allResults = [], seenIds = new Set();
    const capHits = (list) => (limit !== undefined && list.length > limit ? { hits: list.slice(0, limit), limitTruncated: true } : { hits: list, limitTruncated: false });
    const maxNodes = depth === Number.POSITIVE_INFINITY ? MAX_CLOSURE_NODES : 400;
    for (const q of queries) {
        if (hasLuau && (q.includes(".") || q.includes(":"))) return { fallback: true };
        const matches = queryNodesByNameSqlite(outDir, q, { pathPrefix: opts.in ?? null, limit: 64 });
        if (matches.length === 0) return { fallback: true };
        for (const symbol of matches) {
            if (seenIds.has(symbol.id)) continue;
            seenIds.add(symbol.id);
            const walk = queryMultiHopCallersSqlite(outDir, [symbol.id], {
                depth: Math.max(1, depth),
                relations: WALK_RELATIONS,
                maxNodes,
                direction,
                confidence,
            });
            const miniGraph = { nodes: [...walk.nodesById.values()], edges: walk.edges, _byId: walk.nodesById };
            const rawHits = impactOfMany(miniGraph, [symbol], Math.max(1, depth), direction);
            if (walk.truncated && !rawHits.truncated) {
                Object.defineProperty(rawHits, "truncated", { value: true, enumerable: false, configurable: true });
            }
            const usesReceiver = symbol.kind === "method" || (symbol.kind === "function" && (Boolean(symbol.owner) || String(symbol.name ?? "").includes(".")));
            if (rawHits.length === 0 && direction === "in" && !usesReceiver) return { fallback: true };
            allResults.push({ query: q, symbol, candidateCount: matches.length, ...capHits(rawHits) });
        }
    }
    return { allResults };
}

function normalizeMergedLspHits(prevHits, lspHits) {
    const merged = mergeLspHitsIntoCallers(prevHits, lspHits).map((h) => {
        if (!h.lspVerified || (h.id && h.relation && typeof h.via !== "string")) return h;
        const relation = h.relation || (h.via === "lsp_implementation" ? "implements" : "references");
        const via = typeof h.via === "string" ? null : h.via;
        return { ...h, id: h.id ?? h.node?.id, relation, via };
    });
    if (prevHits.truncated && !merged.truncated) {
        Object.defineProperty(merged, "truncated", { value: true, enumerable: false, configurable: true });
    }
    return merged;
}

async function fuseCallersWithLsp(allResults, root, graph, opts, ctx) {
    const existingPool = ctx.io?.lspPool ?? null;
    if (!existingPool && opts.lsp !== true) return;
    let tempPool = null;
    const lspPool = existingPool ?? (tempPool = (await import("../../lsp/pool.js")).createLspPool());
    const forceWarm = Boolean(opts.lsp);
    const timeoutMs = opts.lsp ? 5000 : 400;
    try {
        const cap = Math.min(4, allResults.length);
        for (let i = 0; i < cap; i++) {
            const r = allResults[i];
            const lspRes = await fuseLspReferencesForSymbol({
                lspPool, repoRoot: root, graph, symbol: r.symbol, forceWarm, timeoutMs,
            });
            if (lspRes?.used && lspRes.hits?.length) {
                r.hits = normalizeMergedLspHits(r.hits, lspRes.hits);
            }
        }
    } finally {
        if (tempPool) await tempPool.shutdownAll();
    }
}

function annotateLspVerifiedLines(rendered, hits, direction) {
    const verified = hits.filter((h) => h.lspVerified && h.node);
    if (verified.length === 0) return rendered;
    const arrow = direction === "out" ? "→" : "←";
    const prefixes = new Set(verified.map((h) => `  ${h.relation} ${arrow} ${h.node.name} (${h.node.path}:${h.node.span})`));
    return rendered.split("\n").map((line) => {
        for (const p of prefixes) {
            if (line === p || line.startsWith(`${p} [`)) return `${line} [LSP]`;
        }
        return line;
    }).join("\n");
}

function buildCallersJsonPayload(queries, allResults, graph, direction, opts) {
    const formatHit = (h) => ({ ...opts.hitJson(h), ...(h.lspVerified ? { lspVerified: true } : {}) });
    return {
        query: queries.length === 1 ? queries[0] : queries,
        matches: allResults.map((r) => {
            const m = { symbol: opts.symbolJson(r.symbol), hits: r.hits.map(formatHit) };
            if (r.hits.truncated || r.limitTruncated) m.truncated = true;
            const unlinked = opts.read
                ? (opts.sqliteOutDir
                    ? findUnlinkedReceiverSitesSqlite(opts.sqliteOutDir, r.symbol, r.hits, direction, opts.read, opts.contextDir, opts.unlinkedHelpers).sites
                    : findUnlinkedReceiverSites(graph, r.symbol, r.hits, direction, opts.read, opts.contextDir, opts.unlinkedHelpers))
                : [];
            if (unlinked.length > 0) m.unlinkedCallSites = unlinked;
            if (opts.links && graph) {
                const targetIds = r.symbol.kind === "file"
                    ? new Set([r.symbol.id, ...(graph._nodesByPath?.get(r.symbol.path) ?? []).filter((n) => !isArtifactNode(n)).map((n) => n.id)])
                    : new Set([r.symbol.id, ...(r.symbol.path ? [r.symbol.path] : [])]);
                const links = opts.artifactLinksForTarget(graph, targetIds, { direction: direction === "out" ? "out" : "in", includeBroken: false });
                if (links.length > 0) {
                    m.artifactLinks = links.map((l) => ({
                        source: l.source, target: l.target, relation: l.relation,
                        ...(l.sites ? { sites: l.sites } : {}), ...(l.rawRef ? { rawRef: l.rawRef } : {}), ...(l.refKind ? { refKind: l.refKind } : {}),
                    }));
                }
            }
            if (r.hits.length === 0) m.note = opts.looseNoteFor(direction, r.symbol.name, r.candidateCount);
            return m;
        }),
    };
}

export async function runCallersAction(ctx, symbolsArg, opts, forcedDirection) {
    const { rawList, dirArg } = ctx.splitTrailingDir(symbolsArg);
    const symbols = rawList.flatMap((s) => String(s).split(",").map((x) => x.trim()).filter(Boolean));
    const dir = ctx.queryRoot(dirArg), globalDir = ctx.getGlobalDir();
    await ctx.refreshBefore(dir, opts, { bounded: true, targetPaths: symbols.filter((s) => s.includes("/") || /\.[A-Za-z0-9]{1,8}$/.test(s)) });
    const limit = parseNonNegIntOption(opts.limit, "--limit", ctx, 1);
    const confidence = resolveCallersConfidence(opts, ctx);
    const [{ resolveDirection, resolveCliDepth, renderMatchBlock, symbolJson, hitJson, looseNoteFor }, { readWorkspaceMeta }] = await Promise.all([
        import("../../graph/traverse-cli.js"), import("../../context/workspace-path.js"),
    ]);
    let direction, depth;
    try {
        direction = resolveDirection(forcedDirection ?? (ctx.invokedName === "callees" ? "out" : opts.direction));
        depth = resolveCliDepth(opts.depth ?? (ctx.invokedName === "impact" ? "2" : undefined));
    } catch (err) {
        if (err && typeof err === "object" && Number.isInteger(err.exitCode)) {
            if (opts.json) ctx.outLine(JSON.stringify(err.cliJson ?? { error: err.message }, null, 2));
            else if (err.message) ctx.errLine(`✗ ${err.message}`);
            ctx.exit(err.exitCode);
            return;
        }
        throw err;
    }
    const useSource = opts.full ? true : opts.source !== false;

    if (readWorkspaceMeta(dir, globalDir)) {
        const { runWorkspaceCallers } = await import("../../workspace/workspace-cli.js");
        const sessionId = ctx.getSessionId();
        const { readEngineSession, saveAgyContext } = await loadSessionStoreHelpers(dir);
        const agyState = !opts.full && sessionId && !opts.json ? readEngineSession(sessionId, { sessionCache: ctx.io.sessionCache }) : null;
        await ctx.runExternal(() => runWorkspaceCallers(dir, globalDir, symbols.length === 1 ? symbols[0] : symbols, {
            direction, depth, in: opts.in, source: useSource, full: opts.full, links: Boolean(opts.links), json: opts.json, seenSpans: agyState?.seenSpans ?? null,
        }));
        if (agyState && sessionId) saveAgyContext(sessionId, agyState, { sessionCache: ctx.io.sessionCache });
        return;
    }

    const [{ loadGraphCached, resolveFastQueryMode }, { edgeWalk, impactOfMany, artifactLinksForTarget, MAX_CLOSURE_NODES }, { linkTestsForGraph }, spanMod, { reachable }, { filesUsingName }] = await Promise.all([
        import("../../context/graph-store.js"), import("../../graph/traverse.js"), import("../../context/test-links.js"),
        import("../../util/spans.js"), import("../../graph/languages.js"), import("../../graph/traverse-cli.js"),
    ]);
    const root = resolve(ctx.cwd, dir), contextDir = contextDirFor(root, globalDir);
    const read = spanMod.fileReader(root);
    const unlinkedHelpers = { escapeRegExp: spanMod.escapeRegExp, spanRange: spanMod.spanRange, reachable, filesUsingName };
    const fast = resolveFastQueryMode(contextDir, opts);
    let graph = null;
    let sqliteOutDir = null;
    let allResults = null;

    if (fast.mode === "sqlite") {
        const sqlAttempt = tryCollectCallerResultsSqlite(fast.outDir, symbols, direction, depth, confidence, opts, limit, ctx, { impactOfMany, MAX_CLOSURE_NODES });
        if (sqlAttempt.handled) return;
        if (!sqlAttempt.fallback) {
            sqliteOutDir = fast.outDir;
            allResults = sqlAttempt.allResults;
        }
    }
    if (!allResults) {
        const rawGraph = fast.mode === "ram" ? fast.graph : loadGraphCached(contextDir);
        if (!rawGraph) { ctx.errLine(`✗ no graph found at ${contextDir} — run \`plexer build\` first`); ctx.exit(1); return; }
        graph = filterCallersGraphByConfidence(rawGraph, confidence);
        allResults = await collectCallerSymbolResults(graph, symbols, direction, depth, { ...opts, edgeWalk, read, lexicalHelpers: spanMod }, limit, ctx);
        if (!allResults) return;
    }
    if (allResults.length === 0) { ctx.errLine(`✗ no symbol "${symbols.join(", ")}" in the graph — check spelling or run plexer build`); ctx.exit(1); return; }
    if (direction !== "out" && opts.lsp !== false && (ctx.io?.lspPool || opts.lsp === true)) {
        const fuseGraph = graph ?? loadGraphCached(contextDir);
        await fuseCallersWithLsp(allResults, root, fuseGraph, opts, ctx);
    }
    if (opts.json) {
        return ctx.outLine(JSON.stringify(buildCallersJsonPayload(symbols, allResults, graph, direction, {
            symbolJson, hitJson, looseNoteFor, artifactLinksForTarget, links: Boolean(opts.links), read, contextDir,
            sqliteOutDir, unlinkedHelpers,
        }), null, 2));
    }

    const sessionId = ctx.getSessionId();
    const { readEngineSession, saveAgyContext } = sessionId ? await loadSessionStoreHelpers(dir) : { readEngineSession: null, saveAgyContext: null };
    const agyState = !opts.full && sessionId ? readEngineSession(sessionId, { sessionCache: ctx.io.sessionCache }) : null;
    const legacyState = !opts.full && sessionId ? spanMod.readSessionState(sessionId) : null;
    const initialSeenSpans = (agyState || legacyState) ? { ...(legacyState?.seenSpans ?? {}), ...(agyState?.seenSpans ?? {}) } : null;
    const shownTargetSpans = agyState ? [] : null;
    const testLinks = direction === "in"
        ? (sqliteOutDir ? buildSqliteCoveringTestLinks(sqliteOutDir, allResults) : linkTestsForGraph(graph))
        : null;
    const seenSourceIds = new Set();
    const totalHardCap = opts.full ? 8600 : 7200;
    const quotePoolCap = opts.full ? (allResults.length > 1 ? 5600 : 7200) : (allResults.length > 1 ? 4600 : 5800);
    const maxBytesPerSymbol = allResults.length > 1 ? Math.max(900, Math.floor(quotePoolCap / allResults.length)) : quotePoolCap;

    const blocks = [];
    let totalBytes = 0;
    for (let idx = 0; idx < allResults.length; idx++) {
        if (totalBytes >= totalHardCap) { blocks.push(`… (+${allResults.length - idx} more symbols omitted to fit ${Math.round(totalHardCap / 100) / 10} KB budget — query remaining symbols separately)`); break; }
        const { symbol, candidateCount, hits, limitTruncated } = allResults[idx];
        const remainingQuote = Math.max(0, quotePoolCap - totalBytes);
        const unlinked = sqliteOutDir ? findUnlinkedReceiverSitesSqlite(sqliteOutDir, symbol, hits, direction, read, contextDir, unlinkedHelpers) : undefined;
        const rendered = annotateLspVerifiedLines(renderMatchBlock(symbol, hits, direction, depth > 1, candidateCount, read, {
            source: useSource && remainingQuote > 0, full: Boolean(opts.full), links: Boolean(opts.links),
            omitQuotes: remainingQuote <= 0, hardMaxBytes: Math.max(400, totalHardCap - totalBytes), seenSourceIds,
            sourceBudget: { bytes: 0, maxBytes: Math.min(maxBytesPerSymbol, remainingQuote) },
            seenSpans: initialSeenSpans, shownTargetSpans, graph, contextDir, testLinks,
            ...(unlinked !== undefined ? { unlinked } : {}),
        }), hits, direction);
        const truncNote = (hits.truncated || limitTruncated) ? `\n  … (closure truncated at ${hits.length} ${direction === "out" ? "callees" : "callers"})` : "";
        blocks.push(rendered + truncNote);
        totalBytes += Buffer.byteLength(rendered + truncNote, "utf8") + 2;
    }
    const outText = `${blocks.join("\n\n")}\n`;
    if (agyState && shownTargetSpans.length > 0 && Buffer.byteLength(outText, "utf8") <= 9500) {
        agyState.seenSpans = agyState.seenSpans && typeof agyState.seenSpans === "object" ? agyState.seenSpans : {};
        for (const sp of shownTargetSpans) spanMod.mergeSpan(agyState.seenSpans, sp.file, sp.start, sp.end);
        saveAgyContext(sessionId, agyState, { sessionCache: ctx.io.sessionCache });
    }
    ctx.writeOut(outText);
}

function formatSymbolPostEditImpactBlock(res) {
    const lines = [
        res.deleted ? `${res.file} [deleted]` : res.file,
        `  symbols: ${res.symbols.length ? res.symbols.map((s) => `${s.name} (${s.kind} ${s.span})`).join(", ") : "(file-level)"}`,
    ];
    for (const found of res.contractBreaks ?? []) lines.push(`  ⚠ contract break: ${describeBreak(found)}`);
    if (res.isUnchecked) lines.push("  not checked for broken callers: the diff is too large");
    if (res.callers.length > 0) {
        lines.push(res.deleted ? `  ⚠ callers (${res.callers.length}) — deleted file still referenced:` : `  callers (${res.callers.length}):`);
        for (const c of res.callers) {
            const lspTag = c.lspVerified ? " [lsp]" : "";
            lines.push(`    ${c.relation} ← ${c.symbol} (${c.file}:L${c.line})${lspTag}${c.snippet ? ` — ${c.snippet}` : ""}`);
        }
    } else lines.push("  callers: none");
    if (res.tests.length > 0) lines.push(`  tests (${res.tests.length}): ${res.tests.join(", ")}`);
    if (res.driftLinks.length > 0) lines.push(`  drift links (${res.driftLinks.length}): ${res.driftLinks.map((d) => `${d.target} [${d.relation}]`).join(", ")}`);
    const tierLines = formatConfidenceTiersText(res.confidenceTiers, { indent: "  " });
    if (tierLines.length > 0) lines.push(...tierLines);
    return lines.join("\n");
}

const MAX_SCOPED_BLAST_LSP_SEEDS = 4;

function resolveScopedLspSeeds(graph, impact) {
    const pathNodes = graph._nodesByPath?.get(impact.file) ?? (graph.nodes ?? []).filter((n) => n.path === impact.file);
    const seedNodes = [], seenIds = new Set();
    for (const sym of impact.symbols) {
        const match = pathNodes.find((n) => n.name === sym.name && (!sym.span || n.span === sym.span) && n.kind !== "file")
            ?? pathNodes.find((n) => n.name === sym.name && n.kind !== "file");
        if (match && !seenIds.has(match.id)) {
            seenIds.add(match.id);
            seedNodes.push(match);
            if (seedNodes.length >= MAX_SCOPED_BLAST_LSP_SEEDS) break;
        }
    }
    return seedNodes;
}

function mergeScopedLspHits(impact, collectedHits, limit) {
    const callers = [...(impact.callers ?? [])], tests = [...(impact.tests ?? [])], testSet = new Set(tests);
    let applied = false;
    for (const lh of collectedHits) {
        const node = lh.node;
        if (!node?.path || node.path === impact.file) continue;
        if (isTestPath(node.path)) {
            if (!testSet.has(node.path)) { testSet.add(node.path); tests.push(node.path); applied = true; }
            continue;
        }
        const line = (Array.isArray(lh.sites) && lh.sites[0]) || Number(String(node.span || "").match(/^L(\d+)/)?.[1]) || 1;
        const existing = callers.find((c) => c.file === node.path && (c.symbol === node.name || c.line === line));
        if (existing) { existing.lspVerified = true; existing.confidence = "exact"; applied = true; continue; }
        callers.push({ symbol: node.name || node.path.split("/").pop(), file: node.path, line, snippet: "", relation: lh.via || "lsp_reference", via: lh.via || "lsp_reference", confidence: "exact", lspVerified: true });
        applied = true;
    }
    if (!applied) return impact;
    const orderedCallers = [...callers.filter((c) => c.lspVerified), ...callers.filter((c) => !c.lspVerified)];
    const callerCap = limit ? Math.max(limit, orderedCallers.filter((c) => c.lspVerified).length) : orderedCallers.length;
    const finalCallers = orderedCallers.slice(0, callerCap);
    const finalTests = limit ? tests.slice(0, Math.max(limit, tests.length)) : tests;
    const confidenceTiers = buildConfidenceTiers({ impacted: finalCallers, artifactLinks: impact.driftLinks ?? [], tests: finalTests, changedFiles: [impact.file] });
    return {
        ...impact,
        callers: finalCallers,
        tests: finalTests,
        confidenceTiers, lspFused: true,
    };
}

async function fuseLspIntoScopedImpact(impact, graph, root, opts, sharedPool, limit) {
    if (opts?.lsp === false || (!sharedPool && opts?.lsp !== true) || !impact?.symbols?.length || impact.deleted) return impact;
    const seedNodes = resolveScopedLspSeeds(graph, impact);
    if (seedNodes.length === 0) return impact;
    const pool = sharedPool ?? (opts.lsp === true ? (await import("../../lsp/pool.js")).createLspPool({ maxServers: 2, idleMs: 60_000 }) : null);
    if (!pool) return impact;
    const deadline = Date.now() + (opts.lsp ? 5000 : 400);
    const collectedHits = [];
    try {
        for (const seed of seedNodes) {
            const remaining = deadline - Date.now();
            if (remaining <= 20) break;
            const fused = await fuseLspReferencesForSymbol({ lspPool: pool, repoRoot: root, graph, symbol: seed, forceWarm: Boolean(opts.lsp), timeoutMs: remaining });
            if (fused?.used && fused.hits?.length) collectedHits.push(...fused.hits);
        }
    } finally {
        if (!sharedPool) await pool.shutdownAll();
    }
    return collectedHits.length > 0 ? mergeScopedLspHits(impact, collectedHits, limit) : impact;
}

const isDeletedDiffEntry = (root, entry) => entry.status === "deleted" || !existsSync(join(root, entry.path));

async function readValidatedDiff(ctx, root, baseRef) {
    const { changedFiles, refExists } = await import("../../blast/diff.js");
    if (baseRef !== undefined && !refExists(root, baseRef)) { ctx.errLine(`✗ base ref "${baseRef}" is not in this checkout.`); ctx.exit(1); return null; }
    const diff = changedFiles(root, baseRef);
    if (!diff) { ctx.errLine(`✗ could not read a diff in ${root} — is this a git repository?`); ctx.exit(1); return null; }
    return diff;
}

/** Gives for a file of the diff what its change broke, as `{ contractBreaks }`, or `{ isUnchecked }` when there was no time to find out. */
async function breaksOfDiff(root, diff, graph) {
    const [{ warmBlastGrammars }, { findDiffBreaks }] = await Promise.all([import("../../blast/blast.js"), import("../../blast/breaks.js")]);
    await warmBlastGrammars(diff.files, graph);
    const found = findDiffBreaks(root, diff.files, { baseRef: diff.baseRef });
    return ({ path, oldPath }) => {
        const contractBreaks = found.breaks.filter(({ file }) => file === path || file === oldPath);
        return { ...(contractBreaks.length ? { contractBreaks } : {}), ...(found.unchecked.includes(path) ? { isUnchecked: true } : {}) };
    };
}

async function runScopedSymbolBlast(ctx, root, contextDir, opts, baseRef, precomputed = {}) {
    const limit = precomputed.limit ?? (parseNonNegIntOption(opts.limit, "--limit", ctx, 1) ?? 5);
    const [{ loadGraphCached }, { computeSymbolPostEditImpact }] = await Promise.all([import("../../context/graph-store.js"), import("../../blast/blast.js")]);
    const graph = loadGraphCached(contextDir);
    if (!graph) { ctx.errLine(`✗ no graph found at ${contextDir} — run \`plexer build\` first`); ctx.exit(1); return; }
    const sharedPool = ctx.io?.lspPool ?? null;
    if (Array.isArray(opts.files) && opts.files.length > 0) {
        const impacts = [];
        for (const fPath of opts.files) {
            const relFile = toPosixPath(isAbsolute(fPath) ? relative(root, fPath) : relative(root, resolve(ctx.cwd, fPath))).replace(/^\.\//, "");
            const baseRes = computeSymbolPostEditImpact(graph, root, { file: relFile, limit });
            impacts.push(await fuseLspIntoScopedImpact(baseRes, graph, root, opts, sharedPool, limit));
        }
        if (opts.json || opts.format === "json") return ctx.outLine(JSON.stringify(impacts.length === 1 ? impacts[0] : { files: impacts }, null, 2));
        return ctx.outLine(impacts.map(formatSymbolPostEditImpactBlock).join("\n\n"));
    }
    if (opts.file) {
        const relFile = toPosixPath(isAbsolute(opts.file) ? relative(root, opts.file) : relative(root, resolve(ctx.cwd, opts.file))).replace(/^\.\//, "");
        const baseRes = computeSymbolPostEditImpact(graph, root, { file: relFile, limit });
        const res = await fuseLspIntoScopedImpact(baseRes, graph, root, opts, sharedPool, limit);
        return ctx.outLine(opts.json || opts.format === "json" ? JSON.stringify(res, null, 2) : formatSymbolPostEditImpactBlock(res));
    }
    const diff = precomputed.diff ?? await readValidatedDiff(ctx, root, baseRef);
    if (!diff) return;
    const deletedImpacts = precomputed.deletedImpacts ?? new Map();
    const impacts = [], breaks = await breaksOfDiff(root, diff, graph);
    for (const f of diff.files) {
        if (deletedImpacts.has(f.path)) {
            impacts.push({ ...deletedImpacts.get(f.path), ...breaks(f) });
            continue;
        }
        if (f.status === "deleted") {
            impacts.push({ ...computeSymbolPostEditImpact(graph, root, { file: f.path, diffLines: f.oldRanges?.length ? f.oldRanges : undefined, limit }), status: "deleted", deleted: true, ...breaks(f) });
            continue;
        }
        const baseImp = computeSymbolPostEditImpact(graph, root, { file: f.path, diffLines: f.ranges, limit, sameFile: true });
        impacts.push({ ...await fuseLspIntoScopedImpact(baseImp, graph, root, opts, sharedPool, limit), ...breaks(f) });
    }
    if (opts.json || opts.format === "json") return ctx.outLine(JSON.stringify({ basis: diff.basis, baseRef: diff.baseRef, files: impacts }, null, 2));
    ctx.outLine(impacts.length === 0 ? `No changed files (${diff.basis}).` : `blast (${diff.basis}):\n\n${impacts.map(formatSymbolPostEditImpactBlock).join("\n\n")}`);
}

async function resolvePositionalBlastFiles(ctx, posArgs, opts) {
    if (opts.file || opts.diff !== undefined || opts.base !== undefined || !posArgs.length) return { files: [], rest: posArgs };
    const defaultRoot = resolve(ctx.cwd, ctx.queryRoot(undefined));
    const { refExists } = await import("../../blast/diff.js");
    const files = [];
    for (const arg of posArgs) {
        if (ctx.isBlastRepoDir(arg)) return { files: [], rest: posArgs };
        const cwdCand = isAbsolute(arg) ? arg : resolve(ctx.cwd, arg), rootCand = resolve(defaultRoot, arg);
        const matched = statSync(cwdCand, { throwIfNoEntry: false })?.isFile() ? cwdCand : (statSync(rootCand, { throwIfNoEntry: false })?.isFile() ? rootCand : null);
        if (!matched || refExists(defaultRoot, arg)) return { files: [], rest: posArgs };
        files.push(matched);
    }
    return { files, rest: [] };
}

async function refreshWorkspaceChildRepo(ctx, childDir, globalDir, opts, targetPaths) {
    if (!globalDir) {
        await ctx.refreshBefore(childDir, opts, { bounded: true, targetPaths });
        return;
    }
    if (opts.refresh === false) return;
    const { ensureFreshGraph, refreshNote } = await import("../../graph/refresh.js");
    const lockOpt = ctx.io.refreshLockWaitMs !== undefined ? { lockWaitMs: ctx.io.refreshLockWaitMs } : {};
    const note = refreshNote(await ensureFreshGraph(childDir, { contextDir: undefined, disabled: false, probeDrift: ctx.io.probeDrift, coldBuild: ctx.io.coldBuild, ...lockOpt }));
    if (note) ctx.errLine(note);
}

async function executeWorkspaceFileBlast(ctx, root, globalDir, repos, missing, requestedFiles, opts, diffBase, limit) {
    const { matchRepoLabelPrefix } = await import("../../workspace/workspace.js");
    const labels = repos.map((r) => r.label);
    const resolvedEntries = [];
    const byRepo = new Map();
    for (const reqFile of requestedFiles) {
        const relFromRoot = toPosixPath(isAbsolute(reqFile) ? relative(root, reqFile) : relative(root, resolve(ctx.cwd, reqFile))).replace(/^\.\//, "");
        const mm = matchRepoLabelPrefix(relFromRoot, missing);
        if (mm?.rest) { ctx.errLine(`✗ workspace repo "${mm.label}" is not built — run \`plexer build\` in ${mm.label}/`); ctx.exit(1); return; }
        const dm = matchRepoLabelPrefix(relFromRoot, labels);
        const dr = dm?.rest ? repos.find((r) => r.label === dm.label) : null;
        if (!dr) { ctx.errLine(`✗ file "${reqFile}" does not match any built workspace repo`); ctx.exit(1); return; }
        resolvedEntries.push({ repo: dr, rel: dm.rest, abs: resolve(dr.dir, dm.rest) });
        const group = byRepo.get(dr.label) ?? { repo: dr, rels: [] };
        group.rels.push(dm.rest);
        byRepo.set(dr.label, group);
    }
    if (resolvedEntries.length === 1) {
        const { repo: dr, rel } = resolvedEntries[0];
        await refreshWorkspaceChildRepo(ctx, dr.dir, globalDir, opts, [rel]);
        const [{ loadGraphCached }, { computeSymbolPostEditImpact }] = await Promise.all([
            import("../../context/graph-store.js"), import("../../blast/blast.js"),
        ]);
        const g = loadGraphCached(contextDirFor(dr.dir));
        if (!g) { ctx.errLine(`✗ no graph found at ${contextDirFor(dr.dir)} — run \`plexer build\` first`); ctx.exit(1); return; }
        const baseRes = computeSymbolPostEditImpact(g, dr.dir, { file: rel, limit });
        const fused = await fuseLspIntoScopedImpact(baseRes, g, dr.dir, opts, ctx.io?.lspPool ?? null, limit);
        const prefixed = { ...fused, file: `${dr.label}/${fused.file}` };
        if (opts.json || opts.format === "json") return ctx.outLine(JSON.stringify(prefixed, null, 2));
        return ctx.outLine(formatSymbolPostEditImpactBlock(prefixed));
    }
    const [{ loadGraphCached }, { computeSymbolPostEditImpact }] = await Promise.all([
        import("../../context/graph-store.js"), import("../../blast/blast.js"),
    ]);
    const sharedPool = ctx.io?.lspPool ?? null;
    const repoImpacts = [];
    for (const { repo: dr, rels } of byRepo.values()) {
        await refreshWorkspaceChildRepo(ctx, dr.dir, globalDir, opts, rels);
        const childCtxDir = contextDirFor(dr.dir);
        const g = loadGraphCached(childCtxDir);
        if (!g) { ctx.errLine(`✗ no graph found at ${childCtxDir} — run \`plexer build\` first`); ctx.exit(1); return; }
        const files = [];
        for (const rel of rels) {
            const baseRes = computeSymbolPostEditImpact(g, dr.dir, { file: rel, limit });
            const fused = await fuseLspIntoScopedImpact(baseRes, g, dr.dir, opts, sharedPool, limit);
            files.push({ ...fused, file: `${dr.label}/${fused.file}` });
        }
        repoImpacts.push({ repo: dr.label, files });
    }
    if (opts.json || opts.format === "json") {
        const flatFiles = repoImpacts.flatMap((ri) => ri.files);
        return ctx.outLine(JSON.stringify({ workspace: true, repos: repoImpacts, files: flatFiles, ...(missing.length ? { missing } : {}) }, null, 2));
    }
    ctx.outLine(repoImpacts.map((ri) => `## ${ri.repo}/\n\n${ri.files.map(formatSymbolPostEditImpactBlock).join("\n\n")}`).join("\n\n"));
}

async function executeWorkspaceDiffBlast(ctx, repos, missing, opts, diffBase, limit) {
    const [{ loadGraphCached }, { computeSymbolPostEditImpact }, { changedFiles }] = await Promise.all([
        import("../../context/graph-store.js"), import("../../blast/blast.js"), import("../../blast/diff.js"),
    ]);
    const repoImpacts = [];
    for (const r of repos) {
        const diff = changedFiles(r.dir, diffBase);
        if (!diff || diff.files.length === 0) continue;
        const g = loadGraphCached(contextDirFor(r.dir));
        if (!g) continue;
        const breaks = await breaksOfDiff(r.dir, diff, g);
        const files = diff.files.map((f) => {
            const imp = f.status === "deleted"
                ? { ...computeSymbolPostEditImpact(g, r.dir, { file: f.path, diffLines: f.oldRanges?.length ? f.oldRanges : undefined, limit }), status: "deleted", deleted: true }
                : computeSymbolPostEditImpact(g, r.dir, { file: f.path, diffLines: f.ranges, limit, sameFile: true });
            return { ...imp, file: `${r.label}/${imp.file}`, ...breaks(f) };
        });
        repoImpacts.push({ repo: r.label, basis: diff.basis, baseRef: diff.baseRef, files });
    }
    if (opts.json || opts.format === "json") {
        return ctx.outLine(JSON.stringify({ workspace: true, repos: repoImpacts, ...(missing.length ? { missing } : {}) }, null, 2));
    }
    if (repoImpacts.length === 0) return ctx.outLine(`No changed files across ${repos.length} workspace repo(s).`);
    ctx.outLine(repoImpacts.map((ri) => `## ${ri.repo}/ (${ri.basis}):\n\n${ri.files.map(formatSymbolPostEditImpactBlock).join("\n\n")}`).join("\n\n"));
}

async function executeWorkspaceBlast(ctx, root, globalDir, opts, diffBase, limit) {
    const { listWorkspaceRepos } = await import("../../workspace/workspace.js");
    const { repos, missing } = listWorkspaceRepos(root, globalDir);
    if (repos.length === 0) {
        ctx.errLine(`✗ no built graphs found in workspace ${root} — run \`plexer build\` first`);
        ctx.exit(1);
        return;
    }
    const requestedFiles = opts.files?.length ? opts.files : (opts.file ? [opts.file] : []);
    if (requestedFiles.length > 0) {
        return executeWorkspaceFileBlast(ctx, root, globalDir, repos, missing, requestedFiles, opts, diffBase, limit);
    }
    return executeWorkspaceDiffBlast(ctx, repos, missing, opts, diffBase, limit);
}

export async function executeBlastAction(ctx, targetsArg, maybeSecond, maybeOpts) {
    const isArrayCall = Array.isArray(targetsArg);
    const posArgs = isArrayCall ? targetsArg.filter((a) => a !== undefined) : [targetsArg, maybeSecond].filter((a) => a !== undefined);
    let opts = isArrayCall ? (maybeSecond || {}) : (maybeOpts || {});
    const { files: posFiles, rest } = await resolvePositionalBlastFiles(ctx, posArgs, opts);
    if (posFiles.length === 1) opts = { ...opts, file: posFiles[0] };
    else if (posFiles.length > 1) opts = { ...opts, files: posFiles };
    let [firstArg, secondArg] = rest;
    if (opts.file || opts.files?.length || opts.diff !== undefined) {
        const dir = ctx.queryRoot(firstArg && ctx.isBlastRepoDir(firstArg) ? firstArg : undefined);
        const root = resolve(ctx.cwd, dir), globalDir = ctx.getGlobalDir(), contextDir = contextDirFor(root, globalDir);
        const diffBase = typeof opts.diff === "string" ? opts.diff : opts.base;
        const limit = parseNonNegIntOption(opts.limit, "--limit", ctx, 1) ?? 5;
        const { readWorkspaceMeta } = await import("../../context/workspace-path.js");
        if (readWorkspaceMeta(root, globalDir)) {
            return executeWorkspaceBlast(ctx, root, globalDir, opts, diffBase, limit);
        }
        let preDiff, deletedImpacts;
        if (!opts.file && opts.diff !== undefined) {
            preDiff = await readValidatedDiff(ctx, root, diffBase);
            if (!preDiff) return;
            const deletedPaths = new Set(preDiff.files.filter((f) => isDeletedDiffEntry(root, f)).map((f) => f.path));
            if (deletedPaths.size > 0) {
                const [{ loadGraphCached }, { computeSymbolPostEditImpact }] = await Promise.all([import("../../context/graph-store.js"), import("../../blast/blast.js")]);
                const preGraph = loadGraphCached(contextDir);
                deletedImpacts = new Map();
                for (const f of preDiff.files) {
                    if (!deletedPaths.has(f.path)) continue;
                    const baseImpact = preGraph ? computeSymbolPostEditImpact(preGraph, root, { file: f.path, diffLines: f.oldRanges?.length ? f.oldRanges : undefined, limit }) : { file: f.path, symbols: [], callers: [], tests: [], driftLinks: [] };
                    deletedImpacts.set(f.path, { ...baseImpact, callers: baseImpact.callers.filter((c) => !deletedPaths.has(c.file)), status: "deleted", deleted: true });
                }
            }
        }
        const refreshTargets = opts.files?.length ? opts.files : (opts.file ? [opts.file] : []);
        await ctx.refreshBefore(dir, opts, { bounded: refreshTargets.length > 0, targetPaths: refreshTargets });
        return runScopedSymbolBlast(ctx, root, contextDir, opts, diffBase, { limit, diff: preDiff, deletedImpacts });
    }
    let base = opts.base, dirArg;
    if (secondArg !== undefined) {
        if (opts.base !== undefined) { ctx.errLine(`✗ cannot pass both --base "${opts.base}" and a positional base ref "${firstArg}"`); ctx.exit(1); return; }
        base = firstArg; dirArg = secondArg;
    } else if (firstArg !== undefined) {
        if (opts.base !== undefined || ctx.isBlastRepoDir(firstArg)) dirArg = firstArg; else base = firstArg;
    }
    const dir = ctx.queryRoot(dirArg);
    await ctx.refreshBefore(dir, opts);
    const format = opts.format ?? (opts.json ? "json" : opts.markdown ? "markdown" : opts.mermaid ? "mermaid" : undefined);
    const { runBlastCommand } = await import("../../blast/blast-cli.js");
    const exportVizFn = opts.exportViz ? (await import("../../viz/export.js")).exportViz : undefined;
    await ctx.runExternal(() => runBlastCommand(dir, {
        base, depth: opts.depth, format, exportViz: opts.exportViz, exportVizFn, title: opts.title,
        owners: opts.owners, prAuthor: opts.prAuthor, globalDir: ctx.getGlobalDir(),
        lspPool: opts.lsp === false ? null : ctx.io?.lspPool,
        lsp: opts.lsp === false ? false : Boolean(opts.lsp),
    }));
}
