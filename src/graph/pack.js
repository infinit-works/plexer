/**
 * Task Context Compiler (`plexer pack`) (`src/graph/pack.js`).
 *
 * Compiles a strictly deterministic, prompt-cache-stable, byte-budgeted
 * context bundle for an edit target, bug report, or natural-language query:
 *   1. Target (exact bounded source with line numbers)
 *   2. Contracts (signatures, params, export status, caller/callee counts)
 *   3. Callers & Callees (direct incoming & outgoing graph edges)
 *   4. Coupled Tests (graph-linked test files + matching test case names)
 *   5. Recent History (last N git commits touching target file(s))
 *   6. Linked Artifacts (cross-artifact doc/manifest/workflow/config links)
 *
 * Zero wall-clock timestamps and deterministic UTF-16/line ordering ensure
 * byte-for-byte identical output across repeated invocations.
 */
import { existsSync } from "node:fs";
import { dirname, extname, isAbsolute, join, relative, resolve } from "node:path";
import { ask } from "../ask/ask.js";
import { resolveGitDirs } from "./seed.js";
import { artifactLinksForTarget } from "./traverse.js";
import { buildConfidenceTiers, formatConfidenceTiersText } from "../util/confidence.js";
import { isFileLikeNode, tryRealpath } from "../util/fs.js";
import { git } from "../util/git.js";
import { isTestPath, toPosixPath } from "../util/paths.js";
import { readSourceFileCached } from "../util/read-cache.js";
import {
    fmtLine,
    isOutsideRelativePath,
    normalizeRelFile,
    parseNodeSpan,
    parsePointerSpan,
    parseSpanSpec,
    resolveSafeRepoFile,
} from "../util/spans.js";
import { truncateFenceSafeBytes, truncateUtf8Bytes } from "../util/truncate.js";
import { loadGraphCached } from "../context/graph-store.js";
import { contextDirFor } from "../context/node-file.js";
import { computeInDegree, isArtifactNode, isWalkEdgeAllowed, resolveSymbol } from "../context/symbol-query.js";
import { linkTestsForGraph } from "../context/test-links.js";
import { queryMatchingLearnings } from "../storage/learnings.js";

export const DEFAULT_PACK_BUDGET_BYTES = 6000;
const MAX_CALL_TEXT_CHARS = 120;

const VALID_MODES = new Set(["auto", "edit", "bug", "query"]);
const MAX_WHOLE_FILE_LINES = 80;
const MAX_SYMBOL_LINES = 140;
const MAX_EXPLICIT_RANGE_LINES = 500;
const MAX_TEST_NAMES_PER_FILE = 4;
const MAX_ARTIFACT_LINKS = 8;

const clampFiniteInt = (raw, fallback, min = 0, max = 1000) => {
    if (raw === undefined || raw === null) return fallback;
    const n = Number(raw);
    return Number.isFinite(n) ? Math.max(min, Math.min(max, Math.floor(n))) : fallback;
};

const RELATION_ORDER = Object.freeze({
    calls: 0,
    references: 1,
    reexports: 2,
    extends: 3,
    implements: 4,
    imports: 5,
    dynamic_load: 6,
    schema_link: 7,
    interface_dispatch: 8,
});

const SECTION_WEIGHTS = Object.freeze({
    target: 0.43,
    contracts: 0.14,
    edges: 0.14,
    tests: 0.09,
    history: 0.06,
    artifacts: 0.07,
    confidence: 0.07,
    learnings: 0.06,
});

function compareUtf16(a, b) {
    const sa = String(a ?? "");
    const sb = String(b ?? "");
    return sa < sb ? -1 : sa > sb ? 1 : 0;
}

function readRepoLines(absRoot, realRoot, relPath) {
    const safe = resolveSafeRepoFile(absRoot, realRoot, relPath);
    if (!safe) return null;
    try {
        const raw = readSourceFileCached(safe.realFile, safe.stat);
        if (typeof raw !== "string") return null;
        const lines = raw.split(/\r?\n/);
        if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
        return lines;
    } catch (err) {
        if (err && typeof err === "object" && "code" in err) return null;
        throw err;
    }
}

function findPathNodes(graph, relPath) {
    if (!graph) return [];
    const direct = graph._nodesByPath?.get(relPath);
    if (direct) return direct;
    return (graph.nodes ?? []).filter((n) => n.path === relPath);
}

function resolveFileInGraphOrDisk(absRoot, realRoot, graph, rawPath) {
    const norm = normalizeRelFile(rawPath);
    if (!norm) return null;
    if (graph) {
        if (graph._nodesByPath?.has(norm)) return norm;
        const suffix = `/${norm}`;
        const matches = [...(graph._nodesByPath?.keys() ?? [])]
            .filter((p) => p === norm || p.endsWith(suffix))
            .sort(compareUtf16);
        if (matches.length === 1) return matches[0];
    }
    const absCand = isAbsolute(rawPath) ? resolve(rawPath) : resolve(absRoot, norm);
    const rel = toPosixPath(relative(absRoot, absCand));
    if (!isOutsideRelativePath(rel) && resolveSafeRepoFile(absRoot, realRoot, rel)) {
        return normalizeRelFile(rel);
    }
    return null;
}

function matchSymbolInFileNodes(fileNodes, symQuery) {
    const codeNodes = fileNodes.filter((n) => !isFileLikeNode(n) && !isArtifactNode(n));
    if (codeNodes.length === 0) return null;
    const lower = symQuery.toLowerCase();
    const bare = lower.split(/[.:#]/).pop() || lower;
    const candidates = codeNodes.filter((n) => {
        const nName = String(n.name ?? "").toLowerCase();
        const nId = String(n.id ?? "").toLowerCase();
        const ownerName = n.owner ? `${String(n.owner).toLowerCase()}.${nName}` : "";
        return nName === lower
            || ownerName === lower
            || nName === bare
            || nId.endsWith(`#${lower}`)
            || nId.endsWith(`.${lower}`)
            || nId.endsWith(`:${lower}`)
            || nId.endsWith(`#${bare}`);
    });
    if (candidates.length === 0) return null;
    candidates.sort((a, b) => {
        const aExact = Number(String(a.name ?? "").toLowerCase() === lower);
        const bExact = Number(String(b.name ?? "").toLowerCase() === lower);
        if (bExact !== aExact) return bExact - aExact;
        const expDiff = Number(Boolean(b.exported)) - Number(Boolean(a.exported));
        if (expDiff !== 0) return expDiff;
        const sa = parseNodeSpan(a)?.start ?? Number.MAX_SAFE_INTEGER;
        const sb = parseNodeSpan(b)?.start ?? Number.MAX_SAFE_INTEGER;
        return sa - sb || compareUtf16(a.id, b.id);
    });
    return candidates[0];
}

function findOverlappingSymbol(fileNodes, start, end) {
    const codeNodes = fileNodes
        .filter((n) => !isFileLikeNode(n) && !isArtifactNode(n))
        .map((n) => ({ node: n, range: parseNodeSpan(n) }))
        .filter((x) => x.range && x.range.start <= end && x.range.end >= start);
    if (codeNodes.length === 0) return null;
    codeNodes.sort((a, b) => {
        const aContains = Number(a.range.start <= start && a.range.end >= end);
        const bContains = Number(b.range.start <= start && b.range.end >= end);
        if (bContains !== aContains) return bContains - aContains;
        const lenA = a.range.end - a.range.start;
        const lenB = b.range.end - b.range.start;
        return lenA - lenB || a.range.start - b.range.start || compareUtf16(a.node.id, b.node.id);
    });
    return codeNodes[0].node;
}

function buildTargetRecord(absRoot, realRoot, graph, { file, node = null, startLine = null, endLine = null, reason = "exact" }) {
    const lines = readRepoLines(absRoot, realRoot, file);
    const totalLines = lines ? lines.length : 0;
    const nodeRange = node ? parseNodeSpan(node) : null;

    const hasExplicitRange = startLine != null && endLine != null;
    let s = startLine ?? nodeRange?.start ?? 1;
    let e = endLine ?? nodeRange?.end ?? (totalLines > 0 ? Math.min(totalLines, MAX_WHOLE_FILE_LINES) : 1);
    const maxLines = hasExplicitRange ? Math.min(Math.max(e - s + 1, MAX_SYMBOL_LINES), MAX_EXPLICIT_RANGE_LINES) : (node && !isFileLikeNode(node) ? MAX_SYMBOL_LINES : MAX_WHOLE_FILE_LINES);
    if (e - s + 1 > maxLines) e = s + maxLines - 1;
    if (totalLines > 0) {
        s = Math.max(1, Math.min(s, totalLines));
        e = Math.max(s, Math.min(e, totalLines));
    } else {
        s = Math.max(1, s);
        e = Math.max(s, e);
    }

    const codeLines = [];
    if (lines) {
        for (let ln = s; ln <= e; ln++) {
            codeLines.push(fmtLine(ln, lines[ln - 1]));
        }
    }

    const fileNode = graph ? findPathNodes(graph, file).find((n) => n.kind === "file") ?? null : null;
    const effectiveNode = node ?? fileNode;
    const expectedEnd = hasExplicitRange
        ? (totalLines > 0 ? Math.min(endLine, totalLines) : endLine)
        : (nodeRange?.end ?? totalLines);

    return {
        file,
        symbol: effectiveNode && !isFileLikeNode(effectiveNode) ? effectiveNode.name : null,
        kind: effectiveNode?.kind ?? "file",
        nodeId: effectiveNode?.id ?? file,
        node: effectiveNode,
        startLine: s,
        endLine: e,
        span: `L${s}-L${e}`,
        totalLines,
        truncated: Boolean(totalLines > 0 && e < expectedEnd),
        lang: extname(file).replace(/^\./, "").toLowerCase(),
        code: codeLines.join("\n"),
        reason,
    };
}

function looksLikeExplicitTarget(raw) {
    const trimmed = String(raw ?? "").trim();
    if (!trimmed || /\s/.test(trimmed)) return false;
    if (/^.+?:L?\d+(?:-L?\d+)?$/.test(trimmed)) return true;
    if (/^.+?:[A-Za-z_$][A-Za-z0-9_$.#]*$/.test(trimmed)) return true;
    if (trimmed.includes("/") || /\.[A-Za-z][A-Za-z0-9]{0,7}$/.test(trimmed)) return true;
    return false;
}

function resolveTargets(absRoot, realRoot, graph, targetOrQuery, mode, opts) {
    const trimmed = String(targetOrQuery ?? "").trim();
    if (!trimmed) return { targets: [], resolution: "empty", note: "empty target/query" };

    const maxTargets = clampFiniteInt(opts.maxTargets, 3, 1, 5);
    const tryExact = mode === "edit" || (mode === "auto" && looksLikeExplicitTarget(trimmed));

    if (tryExact) {
        const spec = parseSpanSpec(trimmed);
        if (spec?.file) {
            const resolvedFile = resolveFileInGraphOrDisk(absRoot, realRoot, graph, spec.file);
            if (resolvedFile) {
                const fileNodes = findPathNodes(graph, resolvedFile);
                if (spec.hasExplicitRange) {
                    const overlap = findOverlappingSymbol(fileNodes, spec.start, spec.end);
                    return {
                        targets: [buildTargetRecord(absRoot, realRoot, graph, {
                            file: resolvedFile,
                            node: overlap,
                            startLine: spec.start,
                            endLine: spec.end,
                            reason: "span",
                        })],
                        resolution: "exact_span",
                        note: null,
                    };
                }
                if (spec.symbol) {
                    const symNode = matchSymbolInFileNodes(fileNodes, spec.symbol);
                    if (symNode) {
                        return {
                            targets: [buildTargetRecord(absRoot, realRoot, graph, {
                                file: resolvedFile,
                                node: symNode,
                                reason: "file_symbol",
                            })],
                            resolution: "exact_symbol",
                            note: null,
                        };
                    }
                } else {
                    const fileNode = fileNodes.find((n) => n.kind === "file") ?? null;
                    return {
                        targets: [buildTargetRecord(absRoot, realRoot, graph, {
                            file: resolvedFile,
                            node: fileNode,
                            reason: "file",
                        })],
                        resolution: "exact_file",
                        note: null,
                    };
                }
            }
        }

        if (graph?.nodes?.length) {
            const matched = resolveSymbol(graph, trimmed).filter((n) => n?.path && !isArtifactNode(n));
            if (matched.length > 0) {
                const inDegree = computeInDegree(graph);
                const sorted = [...matched].sort((a, b) =>
                    Number(Boolean(b.exported)) - Number(Boolean(a.exported))
                    || (inDegree.get(b.id) ?? 0) - (inDegree.get(a.id) ?? 0)
                    || compareUtf16(a.path, b.path)
                    || (parseNodeSpan(a)?.start ?? 0) - (parseNodeSpan(b)?.start ?? 0)
                    || compareUtf16(a.id, b.id),
                );
                const top = sorted[0];
                const topDeg = inDegree.get(top.id) ?? 0;
                const runnerDeg = sorted[1] ? (inDegree.get(sorted[1].id) ?? 0) : 0;
                const hasClearSignal = matched.length <= 2
                    || Boolean(top.exported)
                    || topDeg > runnerDeg;
                if (hasClearSignal) {
                    return {
                        targets: sorted.slice(0, maxTargets).map((node) => buildTargetRecord(absRoot, realRoot, graph, {
                            file: node.path,
                            node,
                            reason: "symbol",
                        })),
                        resolution: "exact_symbol",
                        note: null,
                    };
                }
            }
        }
    }

    if (!graph) {
        return { targets: [], resolution: "no_graph", note: "no wiring graph — run `plexer build` first" };
    }

    const askRes = ask(absRoot, trimmed, {
        limit: Math.max(4, maxTargets + 1),
        source: false,
        contextDir: opts.contextDir,
    });
    const hits = Array.isArray(askRes?.hits) ? askRes.hits : [];
    const byId = graph._byId ?? new Map(graph.nodes.map((n) => [n.id, n]));
    const picked = [];
    const seenKeys = new Set();

    for (const hit of hits) {
        if (picked.length >= maxTargets) break;
        const parsedPtr = parsePointerSpan(hit.pointer);
        let node = (hit.nodeId ? byId.get(hit.nodeId) : null)
            ?? (hit.id ? byId.get(hit.id) : null)
            ?? null;
        const file = node?.path ?? parsedPtr?.file ?? (typeof hit.path === "string" ? normalizeRelFile(hit.path) : null);
        if (!file) continue;
        if (!node && parsedPtr) {
            const fileNodes = findPathNodes(graph, file);
            node = findOverlappingSymbol(fileNodes, parsedPtr.start, parsedPtr.end)
                ?? fileNodes.find((n) => n.kind === "file")
                ?? null;
        }
        const key = node ? `node:${node.id}` : `span:${file}:${parsedPtr?.start ?? 1}-${parsedPtr?.end ?? 1}`;
        if (seenKeys.has(key)) continue;
        seenKeys.add(key);
        picked.push(buildTargetRecord(absRoot, realRoot, graph, {
            file,
            node,
            startLine: node ? null : parsedPtr?.start ?? null,
            endLine: node ? null : parsedPtr?.end ?? null,
            reason: mode === "bug" ? "ask_bug" : "ask",
        }));
    }

    return {
        targets: picked,
        resolution: picked.length > 0 ? "ask" : "empty",
        note: picked.length === 0 ? (askRes?.note ?? "no matching symbols or files found") : null,
    };
}

function extractParamsFromSignature(sig) {
    if (!sig || typeof sig !== "string") return null;
    const open = sig.indexOf("(");
    if (open < 0) return null;
    let depth = 0;
    for (let i = open; i < sig.length; i++) {
        if (sig[i] === "(") depth++;
        else if (sig[i] === ")") {
            depth--;
            if (depth === 0) {
                const inside = sig.slice(open + 1, i).trim();
                return inside || "()";
            }
        }
    }
    return null;
}

function collectNodeWalkCounts(graph, nodeId, byId) {
    const callers = new Set();
    const callerFiles = new Set();
    const callees = new Set();

    const inEdges = graph?._inEdges?.get(nodeId) ?? [];
    for (const e of inEdges) {
        if (!isWalkEdgeAllowed(e) || e.source === nodeId) continue;
        callers.add(e.source);
        const src = byId.get(e.source);
        if (src?.path) callerFiles.add(src.path);
    }

    const outEdges = graph?._outEdges?.get(nodeId) ?? [];
    for (const e of outEdges) {
        if (!isWalkEdgeAllowed(e) || e.target === nodeId) continue;
        callees.add(e.target);
    }

    return {
        callers: callers.size,
        dependentFiles: callerFiles.size,
        callees: callees.size,
    };
}

function buildContracts(graph, targets, absRoot, realRoot) {
    if (!graph) return [];
    const byId = graph._byId ?? new Map((graph.nodes ?? []).map((n) => [n.id, n]));
    const contractNodes = [];
    const seenIds = new Set();

    for (const t of targets) {
        if (t.node && !isFileLikeNode(t.node)) {
            if (!seenIds.has(t.node.id)) {
                seenIds.add(t.node.id);
                contractNodes.push(t.node);
            }
        } else {
            const fileSyms = findPathNodes(graph, t.file)
                .filter((n) => !isFileLikeNode(n) && !isArtifactNode(n))
                .sort((a, b) =>
                    Number(Boolean(b.exported)) - Number(Boolean(a.exported))
                    || (parseNodeSpan(a)?.start ?? 0) - (parseNodeSpan(b)?.start ?? 0)
                    || compareUtf16(a.name, b.name),
                );
            const chosen = fileSyms.some((n) => n.exported) ? fileSyms.filter((n) => n.exported) : fileSyms;
            for (const sym of chosen.slice(0, 6)) {
                if (!seenIds.has(sym.id)) {
                    seenIds.add(sym.id);
                    contractNodes.push(sym);
                }
            }
        }
    }

    contractNodes.sort((a, b) =>
        compareUtf16(a.path, b.path)
        || (parseNodeSpan(a)?.start ?? 0) - (parseNodeSpan(b)?.start ?? 0)
        || compareUtf16(a.name, b.name)
        || compareUtf16(a.id, b.id),
    );

    const lineCache = new Map();
    const getLines = (rel) => {
        if (!lineCache.has(rel)) lineCache.set(rel, readRepoLines(absRoot, realRoot, rel));
        return lineCache.get(rel);
    };

    return contractNodes.map((n) => {
        const range = parseNodeSpan(n);
        let signature = typeof n.signature === "string" && n.signature.trim() ? n.signature.trim() : null;
        if (!signature && range && n.path) {
            const lines = getLines(n.path);
            const firstLine = lines?.[range.start - 1]?.trim() ?? "";
            if (firstLine) signature = firstLine.length > 140 ? `${firstLine.slice(0, 137)}…` : firstLine;
        }
        const params = Array.isArray(n.params) && n.params.length > 0
            ? n.params.join(", ")
            : extractParamsFromSignature(signature);
        const counts = collectNodeWalkCounts(graph, n.id, byId);
        return {
            name: n.owner ? `${n.owner}.${n.name}` : n.name,
            kind: n.kind,
            file: n.path,
            span: n.span || (range ? `L${range.start}-L${range.end}` : ""),
            exported: Boolean(n.exported),
            signature,
            params,
            callers: counts.callers,
            dependentFiles: counts.dependentFiles,
            callees: counts.callees,
        };
    });
}

function collectDirectEdges(graph, targets, maxCallers, maxCallees) {
    if (!graph) return { callers: [], callees: [] };
    const byId = graph._byId ?? new Map((graph.nodes ?? []).map((n) => [n.id, n]));
    const seedIds = new Set();

    for (const t of targets) {
        if (t.node && !isFileLikeNode(t.node)) {
            seedIds.add(t.node.id);
        } else {
            seedIds.add(t.file);
            for (const n of findPathNodes(graph, t.file)) {
                if (!isArtifactNode(n)) seedIds.add(n.id);
            }
        }
    }

    const gather = (direction) => {
        const edgeMap = direction === "in" ? graph._inEdges : graph._outEdges;
        const seen = new Set();
        const items = [];
        for (const id of [...seedIds].sort(compareUtf16)) {
            const edges = edgeMap
                ? (edgeMap.get(id) ?? [])
                : (graph.edges ?? []).filter((e) => (direction === "in" ? e.target === id : e.source === id));
            for (const e of edges) {
                if (!isWalkEdgeAllowed(e)) continue;
                const otherId = direction === "in" ? e.source : e.target;
                if (!otherId || seedIds.has(otherId)) continue;
                const other = byId.get(otherId);
                if (!other || !other.path || isArtifactNode(other)) continue;
                const otherStart = parseNodeSpan(other)?.start ?? 1;
                const line = direction === "in"
                    ? (Number.isInteger(e.line) && e.line > 0
                        ? e.line
                        : (Array.isArray(e.sites) && Number.isInteger(e.sites[0]) ? e.sites[0] : otherStart))
                    : otherStart;
                const sym = other.kind === "file" ? other.path : (other.owner ? `${other.owner}.${other.name}` : other.name);
                const key = `${other.path}\0${line}\0${sym}\0${e.relation}`;
                if (seen.has(key)) continue;
                seen.add(key);
                items.push({
                    direction,
                    file: other.path,
                    line,
                    symbol: sym,
                    kind: other.kind,
                    relation: e.relation,
                    ...(e.typeOnly ? { typeOnly: true } : {}),
                    ...(direction === "in" && e.sites?.length > 1 ? { sites: e.sites } : {}),
                    isTest: isTestPath(other.path),
                });
            }
        }
        items.sort((a, b) =>
            Number(a.isTest) - Number(b.isTest)
            || (RELATION_ORDER[a.relation] ?? 9) - (RELATION_ORDER[b.relation] ?? 9)
            || compareUtf16(a.file, b.file)
            || a.line - b.line
            || compareUtf16(a.symbol, b.symbol)
            || compareUtf16(a.relation, b.relation),
        );
        return items;
    };

    const allCallers = gather("in");
    const allCallees = gather("out");
    return {
        callers: allCallers.slice(0, maxCallers),
        callees: allCallees.slice(0, maxCallees),
        allCallers,
    };
}

function extractTestNamesFromFile(absRoot, realRoot, testFile, targetSymbolNames) {
    const lines = readRepoLines(absRoot, realRoot, testFile);
    if (!lines || lines.length === 0) return [];
    const found = [];
    const seen = new Set();
    const JS_TEST_RE = /\b(?:it|test|describe)(?:\.(?:only|skip))?\s*\(\s*["'`]([^"'`\n]{2,90})["'`]/;
    const PY_TEST_RE = /^\s*(?:async\s+)?def\s+(test_[A-Za-z0-9_]+)/;
    const GO_TEST_RE = /^\s*func\s+(Test[A-Za-z0-9_]+)\s*\(/;
    const RS_TEST_RE = /^\s*(?:async\s+)?fn\s+([A-Za-z0-9_]+)\s*\(/;

    let prevRustTestAttr = false;
    for (const raw of lines) {
        let name = null;
        const jm = JS_TEST_RE.exec(raw);
        if (jm) name = jm[1].trim();
        else {
            const pm = PY_TEST_RE.exec(raw);
            if (pm) name = pm[1];
            else {
                const gm = GO_TEST_RE.exec(raw);
                if (gm) name = gm[1];
                else if (prevRustTestAttr) {
                    const rm = RS_TEST_RE.exec(raw);
                    if (rm) name = rm[1];
                }
            }
        }
        const trimmed = raw.trim();
        if (/^\s*#\[(?:tokio::)?test\b/.test(raw)) {
            prevRustTestAttr = true;
            continue;
        }
        if (prevRustTestAttr && (!trimmed || trimmed.startsWith("//") || /^\s*#\[/.test(raw))) {
            continue;
        }
        if (name && !seen.has(name)) {
            seen.add(name);
            found.push(name);
        }
        prevRustTestAttr = false;
    }

    if (found.length <= MAX_TEST_NAMES_PER_FILE) return found;
    const lowerSyms = targetSymbolNames.map((s) => s.toLowerCase()).filter((s) => s.length >= 2);
    // Without a match, the first names in a large file say nothing about this symbol.
    return found.filter((name) => lowerSyms.some((s) => name.toLowerCase().includes(s))).slice(0, MAX_TEST_NAMES_PER_FILE);
}

function collectCoupledTests(absRoot, realRoot, graph, targets, maxTests) {
    if (!graph || targets.length === 0 || maxTests <= 0) return [];
    const testLinks = linkTestsForGraph(graph);
    const TIER_RANK = { symbol_call: 3, module_import: 2, stem_companion: 1 };
    const merged = new Map();

    const record = (tf, kind) => {
        if (!tf) return;
        const prev = merged.get(tf);
        if (!prev || (TIER_RANK[kind] ?? 0) > (TIER_RANK[prev] ?? 0)) merged.set(tf, kind);
    };

    for (const t of targets) {
        if (t.node && !isFileLikeNode(t.node)) {
            for (const entry of testLinks.testsForSymbol(t.node.id, t.file, true)) {
                record(entry.testFile, entry.kind);
            }
        } else {
            for (const entry of testLinks.testsForFile(t.file)) {
                record(entry.testFile, entry.kind);
            }
        }
    }

    const symNames = targets.map((t) => t.symbol).filter(Boolean);
    return [...merged.entries()]
        .sort((a, b) => (TIER_RANK[b[1]] ?? 0) - (TIER_RANK[a[1]] ?? 0) || compareUtf16(a[0], b[0]))
        .slice(0, maxTests)
        .map(([testFile, kind]) => ({
            file: testFile,
            kind,
            tests: extractTestNamesFromFile(absRoot, realRoot, testFile, symNames),
        }));
}

function hasAncestorGitDir(absRoot) {
    let cur = absRoot;
    while (cur) {
        if (existsSync(join(cur, ".git"))) {
            try {
                if (resolveGitDirs(cur)) return true;
            } catch (err) {
                if (!(err && typeof err === "object" && "code" in err)) throw err;
            }
        }
        const parent = dirname(cur);
        if (parent === cur) break;
        cur = parent;
    }
    return false;
}

function collectRecentHistory(absRoot, targetFiles, maxCommits) {
    if (maxCommits <= 0 || targetFiles.length === 0) return [];
    if (!hasAncestorGitDir(absRoot)) return [];
    const sortedFiles = [...new Set(targetFiles)].sort(compareUtf16);
    const out = git(absRoot, [
        "log", "--no-merges", "-n", String(maxCommits), "--format=%h\t%s", "--", ...sortedFiles,
    ], 5000);
    if (!out) return [];
    const commits = [];
    const seen = new Set();
    for (const rawLine of out.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line) continue;
        const tab = line.indexOf("\t");
        if (tab <= 0) continue;
        const sha = line.slice(0, tab).trim();
        const subject = line.slice(tab + 1).trim();
        if (!sha || seen.has(sha)) continue;
        seen.add(sha);
        commits.push({ sha, subject });
        if (commits.length >= maxCommits) break;
    }
    return commits;
}

function collectLinkedArtifacts(graph, targets, transitive = true) {
    if (!graph || targets.length === 0) return [];
    const idSet = new Set();
    for (const t of targets) {
        if (t.file) idSet.add(t.file);
        if (t.nodeId) idSet.add(t.nodeId);
        if (t.node?.id) idSet.add(t.node.id);
    }
    if (idSet.size === 0) return [];
    const raw = artifactLinksForTarget(graph, idSet, {
        direction: "both",
        includeBroken: false,
        transitive,
        includeSchema: true,
    });
    return raw.slice(0, MAX_ARTIFACT_LINKS).map((l) => ({
        source: l.source,
        target: l.target,
        relation: l.relation,
        line: Array.isArray(l.sites) && l.sites.length > 0 ? l.sites[0] : null,
        hop: l.hop ?? 1,
        ...(l.via ? { via: l.via } : {}),
    }));
}

export function compileTaskPack(repoRoot, targetOrQuery, opts = {}) {
    const absRoot = resolve(repoRoot);
    const realRoot = tryRealpath(absRoot) ?? absRoot;
    const rawMode = String(opts.mode ?? "auto").trim().toLowerCase();
    const mode = VALID_MODES.has(rawMode) ? rawMode : "auto";
    const budgetBytes = clampFiniteInt(opts.budgetBytes, DEFAULT_PACK_BUDGET_BYTES, 256, 1_000_000);
    const maxCallers = clampFiniteInt(opts.maxCallers, 8, 0, 200);
    const maxCallees = clampFiniteInt(opts.maxCallees, maxCallers, 0, 200);
    const maxTests = clampFiniteInt(opts.maxTests, 5, 0, 100);
    const maxCommits = clampFiniteInt(opts.maxCommits, 3, 0, 50);

    const ctxDir = contextDirFor(absRoot, opts.contextDir);
    const graph = existsSync(ctxDir) ? loadGraphCached(ctxDir) : null;

    const resolved = resolveTargets(absRoot, realRoot, graph, targetOrQuery, mode, {
        contextDir: opts.contextDir,
        maxTargets: opts.maxTargets ?? 3,
    });
    const targets = resolved.targets;
    const targetFiles = [...new Set(targets.map((t) => t.file))].sort(compareUtf16);

    const contracts = buildContracts(graph, targets, absRoot, realRoot);
    const { callers, callees, allCallers } = collectDirectEdges(graph, targets, maxCallers, maxCallees);
    const coupledTests = collectCoupledTests(absRoot, realRoot, graph, targets, maxTests);
    const linkedArtifacts = collectLinkedArtifacts(graph, targets, opts.transitiveArtifacts !== false);
    if (opts.callText) {
        for (const caller of callers) caller.text = readRepoLines(absRoot, realRoot, caller.file)?.[caller.line - 1]?.trim().slice(0, MAX_CALL_TEXT_CHARS);
    }
    const confidenceTiers = buildConfidenceTiers({
        impacted: allCallers,
        artifactLinks: targets.length && targets.every((t) => t.symbol) ? linkedArtifacts.map((l) => ({ ...l, aroundSymbol: true })) : linkedArtifacts,
        tests: coupledTests.map((t) => t.file),
        changedFiles: targetFiles,
    });

    const recentHistory = maxCommits > 0 ? collectRecentHistory(absRoot, targetFiles, maxCommits) : [];

    const targetSymbols = [...new Set(targets.map((t) => t.symbol).filter(Boolean))].sort(compareUtf16);
    const learnings = targetFiles.length > 0 || targetSymbols.length > 0
        ? queryMatchingLearnings(ctxDir, { files: targetFiles, symbols: targetSymbols, limit: 3 })
        : [];
    const cleanTargets = targets.map(({ node: _node, ...rest }) => rest);

    const pack = {
        mode,
        query: String(targetOrQuery ?? "").trim(),
        resolution: resolved.resolution,
        budgetBytes,
        targets: cleanTargets,
        contracts,
        callers,
        ...(opts.callText && allCallers?.length > callers.length ? { hiddenCallers: allCallers.length - callers.length } : {}),
        callees,
        coupledTests,
        recentHistory,
        linkedArtifacts,
        confidenceTiers,
        ...(learnings.length ? { learnings } : {}),
        ...(resolved.note ? { note: resolved.note } : {}),
    };
    pack.text = formatTaskPack(pack, { maxBytes: budgetBytes });
    return pack;
}

function renderTargetSection(targets) {
    if (!Array.isArray(targets) || targets.length === 0) return "";
    const blocks = ["## Target"];
    for (const t of targets) {
        const label = t.symbol ? `${t.symbol} (${t.kind}) — ${t.file}:${t.span}` : `${t.file}:${t.span}`;
        const meta = t.totalLines ? ` (of ${t.totalLines} lines)` : "";
        blocks.push(`${label}${meta}`);
        if (t.code) {
            blocks.push(`\`\`\`${t.lang || ""}`, t.code, "```");
        }
        if (t.truncated) {
            blocks.push(`[truncated at L${t.endLine}]`);
        }
    }
    return blocks.join("\n");
}

function renderContractsSection(contracts) {
    if (!Array.isArray(contracts) || contracts.length === 0) return "";
    const lines = ["## Contracts"];
    for (const c of contracts) {
        const vis = c.exported ? "exported " : "";
        lines.push(`- ${vis}${c.kind} ${c.name} (${c.file}:${c.span}) · callers: ${c.callers} (${c.dependentFiles} files), callees: ${c.callees}`);
        if (c.signature) lines.push(`  sig: ${c.signature}`);
        else if (c.params) lines.push(`  params: (${c.params})`);
    }
    return lines.join("\n");
}

function renderEdgesSection(callers, callees, hiddenCallers = 0) {
    const hasIn = Array.isArray(callers) && callers.length > 0;
    const hasOut = Array.isArray(callees) && callees.length > 0;
    if (!hasIn && !hasOut) return "";
    const lines = ["## Callers & Callees"];
    for (const c of callers ?? []) {
        const at = c.text ? [...new Set(c.sites ?? [c.line])].join(",") : c.line;
        lines.push(`← ${c.file}:${at} · ${c.symbol} (${c.relation})${c.text ? `: ${c.text}` : ""}`);
    }
    if (hiddenCallers) lines.push(`← ${hiddenCallers} more: \`plexer callers <symbol> --limit ${hiddenCallers + (callers?.length ?? 0)}\``);
    for (const c of callees ?? []) {
        lines.push(`→ ${c.file}:${c.line} · ${c.symbol} (${c.relation})`);
    }
    return lines.join("\n");
}

function renderTestsSection(coupledTests) {
    if (!Array.isArray(coupledTests) || coupledTests.length === 0) return "";
    const lines = ["## Coupled Tests"];
    for (const t of coupledTests) {
        const names = Array.isArray(t.tests) && t.tests.length > 0
            ? ` — ${t.tests.map((n) => `"${n}"`).join(", ")}`
            : "";
        lines.push(`- ${t.file} [${t.kind}]${names}`);
    }
    return lines.join("\n");
}

function renderHistorySection(recentHistory) {
    if (!Array.isArray(recentHistory) || recentHistory.length === 0) return "";
    const lines = ["## Recent History"];
    for (const c of recentHistory) {
        const subj = c.subject.length > 100 ? `${c.subject.slice(0, 97)}…` : c.subject;
        lines.push(`- ${c.sha} ${subj}`);
    }
    return lines.join("\n");
}

function renderArtifactsSection(linkedArtifacts) {
    if (!Array.isArray(linkedArtifacts) || linkedArtifacts.length === 0) return "";
    const lines = ["## Linked Artifacts"];
    for (const l of linkedArtifacts) {
        const srcLoc = l.line ? `${l.source}:${l.line}` : l.source;
        const viaPart = l.via ? ` via ${l.via}` : "";
        lines.push(`- ${srcLoc} → ${l.target} (${l.relation}${viaPart})`);
    }
    return lines.join("\n");
}

function renderConfidenceSection(confidenceTiers) {
    const lines = formatConfidenceTiersText(confidenceTiers, { maxPerTier: 4 });
    return lines.length ? ["## Impact Confidence", ...lines].join("\n") : "";
}

function renderLearningsSection(learnings) {
    if (!Array.isArray(learnings) || learnings.length === 0) return "";
    const lines = ["## Learnings"];
    for (const r of learnings) {
        const anchor = [r.scope_path, r.symbol].filter(Boolean).join(":");
        lines.push(`- [${r.kind}]${anchor ? ` ${anchor}:` : ""} ${r.note}`);
    }
    return lines.join("\n");
}

function trimListSectionToBytes(text, maxBytes) {
    if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
    const lines = text.split("\n");
    if (lines.length <= 1) return truncateUtf8Bytes(text, maxBytes, "…");
    const header = lines[0];
    if (Buffer.byteLength(header, "utf8") >= maxBytes) {
        return truncateUtf8Bytes(header, maxBytes, "…");
    }
    const kept = [header];
    let used = Buffer.byteLength(header, "utf8");
    let omitted = 0;
    for (let i = 1; i < lines.length; i++) {
        const line = lines[i];
        const lb = 1 + Buffer.byteLength(line, "utf8");
        const remainingNoteBytes = i < lines.length - 1 ? 18 : 0;
        if (used + lb + remainingNoteBytes <= maxBytes) {
            kept.push(line);
            used += lb;
        } else {
            omitted = lines.length - i;
            break;
        }
    }
    if (omitted > 0) {
        const note = `… (+${omitted} more)`;
        if (used + 1 + Buffer.byteLength(note, "utf8") <= maxBytes) kept.push(note);
    }
    const out = kept.join("\n");
    return Buffer.byteLength(out, "utf8") <= maxBytes ? out : truncateUtf8Bytes(out, maxBytes, "…");
}

function allocateSectionBudgets(sections, bodyBudget) {
    const caps = new Map();
    const unfulfilled = new Set(sections.map((s) => s.key));
    let remaining = bodyBudget;

    for (let iter = 0; iter < sections.length + 1 && unfulfilled.size > 0 && remaining > 0; iter++) {
        let weightSum = 0;
        for (const s of sections) if (unfulfilled.has(s.key)) weightSum += s.weight;
        if (weightSum <= 0) break;

        let settledAny = false;
        for (const s of sections) {
            if (!unfulfilled.has(s.key)) continue;
            const share = Math.floor((remaining * s.weight) / weightSum);
            if (s.bytes <= share) {
                caps.set(s.key, s.bytes);
                remaining -= s.bytes;
                unfulfilled.delete(s.key);
                settledAny = true;
            }
        }
        if (!settledAny) {
            let distributed = 0;
            const list = sections.filter((s) => unfulfilled.has(s.key));
            for (let i = 0; i < list.length; i++) {
                const s = list[i];
                const share = i === list.length - 1
                    ? Math.max(0, remaining - distributed)
                    : Math.floor((remaining * s.weight) / weightSum);
                caps.set(s.key, share);
                distributed += share;
            }
            break;
        }
    }
    return caps;
}

export function formatTaskPack(pack, { maxBytes = pack?.budgetBytes ?? DEFAULT_PACK_BUDGET_BYTES } = {}) {
    const budget = clampFiniteInt(maxBytes, DEFAULT_PACK_BUDGET_BYTES, 128, 1_000_000);
    if (!pack || typeof pack !== "object") {
        return truncateUtf8Bytes("# plexer pack\n\nno context available.\n", budget, "…");
    }

    const header = `# plexer pack [${pack.mode || "auto"}] ${pack.query || "(empty)"}`;
    const rawSections = [
        { key: "target", weight: SECTION_WEIGHTS.target, isCode: true, text: renderTargetSection(pack.targets) },
        { key: "contracts", weight: SECTION_WEIGHTS.contracts, isCode: false, text: renderContractsSection(pack.contracts) },
        { key: "edges", weight: SECTION_WEIGHTS.edges, isCode: false, text: renderEdgesSection(pack.callers, pack.callees, pack.hiddenCallers) },
        { key: "tests", weight: SECTION_WEIGHTS.tests, isCode: false, text: renderTestsSection(pack.coupledTests) },
        { key: "history", weight: SECTION_WEIGHTS.history, isCode: false, text: renderHistorySection(pack.recentHistory) },
        { key: "artifacts", weight: SECTION_WEIGHTS.artifacts, isCode: false, text: renderArtifactsSection(pack.linkedArtifacts) },
        { key: "confidence", weight: SECTION_WEIGHTS.confidence, isCode: false, text: renderConfidenceSection(pack.confidenceTiers) },
        { key: "learnings", weight: SECTION_WEIGHTS.learnings, isCode: false, text: renderLearningsSection(pack.learnings) },
    ]
        .filter((s) => s.text)
        .map((s) => ({ ...s, bytes: Buffer.byteLength(s.text, "utf8") }));

    if (rawSections.length === 0) {
        const emptyMsg = `${header}\n\n${pack.note || "no matching targets found."}\n`;
        return Buffer.byteLength(emptyMsg, "utf8") <= budget
            ? emptyMsg
            : truncateUtf8Bytes(emptyMsg, budget, "…");
    }

    const full = `${header}\n\n${rawSections.map((s) => s.text).join("\n\n")}\n`;
    if (Buffer.byteLength(full, "utf8") <= budget) return full;

    const sepBytes = 2 * rawSections.length + 1;
    const headerBytes = Buffer.byteLength(header, "utf8");
    const bodyBudget = Math.max(64, budget - headerBytes - sepBytes);
    const caps = allocateSectionBudgets(rawSections, bodyBudget);

    const renderedSections = [];
    for (const s of rawSections) {
        const cap = caps.get(s.key) ?? 0;
        if (cap < 24) continue;
        if (s.bytes <= cap) {
            renderedSections.push(s.text);
        } else if (s.isCode) {
            const trimmed = truncateFenceSafeBytes(s.text, cap, {
                footer: "… [truncated]",
                minKeepLines: 2,
                reserveBytes: 4,
            });
            if (Buffer.byteLength(trimmed, "utf8") <= cap) {
                renderedSections.push(trimmed);
            } else {
                const openFences = (trimmed.match(/^[ \t]*```/gm) || []).length;
                const suffix = openFences % 2 === 1 ? "\n…\n```" : "…";
                renderedSections.push(truncateUtf8Bytes(trimmed, cap, suffix));
            }
        } else {
            renderedSections.push(trimListSectionToBytes(s.text, cap));
        }
    }

    let out = `${header}\n\n${renderedSections.join("\n\n")}\n`;
    if (Buffer.byteLength(out, "utf8") > budget) {
        out = truncateFenceSafeBytes(out.trimEnd(), budget - 1, { footer: "", minKeepLines: 1, reserveBytes: 0 }) + "\n";
    }
    if (Buffer.byteLength(out, "utf8") > budget) {
        out = truncateUtf8Bytes(out, budget, "…");
    }
    return out;
}
