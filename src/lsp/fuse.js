/**
 * Live LSP-to-graph reference fusion (`src/lsp/fuse.js`).
 * Opportunistically upgrades static callers/blast/rename with exact LSP references & implementations.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { isFileLikeNode, tryRealpath } from "../util/fs.js";
import { MAX_SOURCE_READ_BYTES, normalizeRelFile, parseNodeSpan, resolveSafeRepoFile } from "../util/spans.js";

const DEFAULT_FUSE_TIMEOUT_MS = 400;

/**
 * Locate the exact 1-based line and 0-based column of `symbol.name` near its definition line
 * so LSP `textDocument/references` lands on the identifier token rather than column 0 keywords.
 */
export function resolveSymbolIdentifierPos(absRoot, symbol) {
    const span = parseNodeSpan(symbol);
    const line1 = span?.start ?? 1;
    const rel = normalizeRelFile(symbol?.path || symbol?.file || "");
    const leaf =
        String(symbol?.name || "")
            .split(/[.:]/)
            .pop() || "";
    if (!rel || !leaf) return { line1, col0: 0 };

    const root = resolve(absRoot);
    const realRoot = tryRealpath(root) ?? root;
    const safe = resolveSafeRepoFile(root, realRoot, rel, { allowDot: true, maxBytes: MAX_SOURCE_READ_BYTES });
    if (!safe) return { line1, col0: 0 };
    try {
        const lines = readFileSync(safe.realFile, "utf8").split(/\r?\n/);
        const startIdx = Math.max(0, line1 - 1);
        const endIdx = Math.min(lines.length - 1, startIdx + 12);
        const esc = leaf.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        const identRe = new RegExp(`(?<![A-Za-z0-9_$])${esc}(?![A-Za-z0-9_$])`);
        let inBlockComment = false;
        for (let i = startIdx; i <= endIdx; i++) {
            const raw = lines[i] || "";
            const trimmed = raw.trim();
            if (!trimmed) continue;
            if (inBlockComment) {
                if (trimmed.includes("*/")) inBlockComment = false;
                continue;
            }
            if (trimmed.startsWith("/*")) {
                if (!trimmed.includes("*/")) inBlockComment = true;
                continue;
            }
            if (
                trimmed.startsWith("@") ||
                trimmed.startsWith("//") ||
                trimmed.startsWith("#") ||
                trimmed.startsWith("--") ||
                trimmed.startsWith("*")
            ) {
                continue;
            }
            const m = identRe.exec(raw);
            if (m) return { line1: i + 1, col0: m.index };
        }
    } catch {
        // Fallback to definition start line, col 0.
    }
    return { line1, col0: 0 };
}

function findEnclosingNodeForLine(graph, rel, line1) {
    const fileNodes =
        (graph?._nodesByPath?.get(rel) ?? graph?.nodes?.filter((n) => normalizeRelFile(n.path || n.file) === rel)) ||
        [];
    let bestSym = null;
    let bestWidth = Infinity;
    let fileNode = null;
    for (const n of fileNodes) {
        if (isFileLikeNode(n)) {
            fileNode = n;
            continue;
        }
        const sp = parseNodeSpan(n);
        if (!sp?.start) continue;
        const end = sp.end ?? sp.start;
        if (line1 >= sp.start && line1 <= end) {
            const width = end - sp.start;
            if (width < bestWidth) {
                bestWidth = width;
                bestSym = n;
            }
        }
    }
    if (bestSym) return bestSym;
    if (fileNode) return fileNode;
    return { id: rel, name: rel, kind: "file", path: rel, span: `L${line1}` };
}

function isSameDefinitionSite(symbol, loc) {
    const symRel = normalizeRelFile(symbol?.path || symbol?.file || "");
    if (!symRel || normalizeRelFile(loc.file) !== symRel) return false;
    const sp = parseNodeSpan(symbol);
    return sp?.start != null && loc.line === sp.start;
}

function locationsToHits(graph, symbol, locations, via) {
    const byNode = new Map();
    for (const loc of locations || []) {
        const rel = normalizeRelFile(loc?.file || "");
        const line = Number(loc?.line) || 0;
        if (!rel || line <= 0) continue;
        if (via === "lsp_reference" && isSameDefinitionSite(symbol, loc)) continue;
        const node = findEnclosingNodeForLine(graph, rel, line);
        const nodeKey = node.id || rel;
        if (nodeKey === symbol?.id && isSameDefinitionSite(symbol, loc)) continue;
        let entry = byNode.get(nodeKey);
        if (!entry) {
            entry = {
                id: nodeKey,
                node,
                relation: via,
                via: null,
                depth: 1,
                confidence: "exact",
                lspVerified: true,
                sites: [],
            };
            byNode.set(nodeKey, entry);
        }
        if (!entry.sites.includes(line)) entry.sites.push(line);
    }
    for (const entry of byNode.values()) entry.sites.sort((a, b) => a - b);
    return [...byNode.values()];
}

/**
 * Query warm LSP (or force-warm if `forceWarm: true`) for exact references & implementations
 * of `symbol` and map them to graph hits. Returns `{ used: false, hits: [] }` when cold/unavailable.
 */
export async function fuseLspReferencesForSymbol({
    lspPool,
    repoRoot,
    graph,
    symbol,
    forceWarm = false,
    timeoutMs = DEFAULT_FUSE_TIMEOUT_MS,
} = {}) {
    const empty = { used: false, langId: null, references: [], implementations: [], hits: [] };
    if (!lspPool || !repoRoot || !symbol) return empty;
    const rel = normalizeRelFile(symbol.path || symbol.file || "");
    if (!rel) return empty;

    const absRoot = resolve(repoRoot);
    const realRoot = tryRealpath(absRoot) ?? absRoot;
    if (!resolveSafeRepoFile(absRoot, realRoot, rel, { allowDot: true, maxBytes: MAX_SOURCE_READ_BYTES })) return empty;
    if (forceWarm && typeof lspPool.ensureWarmAsync === "function") {
        try {
            await lspPool.ensureWarmAsync(absRoot, rel, { waitReady: true, initTimeoutMs: timeoutMs });
        } catch {
            return empty;
        }
    }

    const { line1, col0 } = resolveSymbolIdentifierPos(absRoot, symbol);
    let typeEdges = null;
    try {
        typeEdges = await lspPool.queryTypeEdges(absRoot, rel, line1, col0, { timeoutMs });
    } catch {
        return empty;
    }
    if (!typeEdges) return empty;

    const refHits = locationsToHits(graph, symbol, typeEdges.references, "lsp_reference");
    const implHits = locationsToHits(graph, symbol, typeEdges.implementations, "lsp_implementation");
    return {
        used: true,
        langId: typeEdges.langId ?? null,
        references: typeEdges.references ?? [],
        implementations: typeEdges.implementations ?? [],
        hits: [...implHits, ...refHits],
    };
}

/**
 * Merge LSP-verified hits into existing static hits, upgrading matching hits to `lspVerified: true`
 * and appending LSP-only hits that static parsing missed.
 */
export function mergeLspHitsIntoCallers(staticHits, lspHits) {
    if (!Array.isArray(lspHits) || lspHits.length === 0) return staticHits;
    const out = staticHits.map((h) => ({ ...h }));
    const byId = new Map(out.map((h) => [h.node?.id, h]));
    for (const lh of lspHits) {
        const id = lh.node?.id;
        if (!id) continue;
        const existing = byId.get(id);
        if (existing) {
            existing.lspVerified = true;
            existing.confidence = "exact";
            if (Array.isArray(lh.sites) && lh.sites.length > 0) {
                const merged = new Set([...(existing.sites || []), ...lh.sites]);
                existing.sites = [...merged].sort((a, b) => a - b);
            }
        } else {
            byId.set(id, lh);
            out.push(lh);
        }
    }
    return out;
}
