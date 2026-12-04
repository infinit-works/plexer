/**
 * Tiered contract-first cross-artifact & schema drift-link collector
 * shared by Turn-0 (`coupled:` footer) and PostToolUse (decoupled drift nudge).
 */
import { basename } from 'node:path';
import { collectTransitiveIncomingArtifactLinks } from '../../../graph/traverse.js';
import { isFileLikeNode } from '../../../util/fs.js';
import { escapeRegExp } from '../../../util/span.js';
import { normalizeRelFile } from '../../../util/spans.js';

const COUPLED_RELATION_META = {
    workflow_link: { rank: 0, label: 'workflow', isRuntime: true },
    manifest_link: { rank: 1, label: 'manifest', isRuntime: true },
    schema_link: { rank: 2, label: 'schema', isRuntime: true },
    asset_link: { rank: 3, label: 'asset', isRuntime: true },
    doc_link: { rank: 4, label: 'doc', isRuntime: false },
};

export const SCHEMA_FILE_RE = /\.(?:sql|graphql|gql|proto|prisma|avsc)$/i;
const NON_CONTRACT_DATA_PATH_RE = /(?:^|\/)(?:archive|archives|fixtures|__fixtures__|testdata|__snapshots__|snapshots|reports|coverage|logs|examples?|samples?|demos?|benchmarks?|tests?|__tests__|specs?|docs\/(?:changes|blog|news|changelog|releases?))\//i;
const NON_CONTRACT_DATA_FILE_RE = /(?:^|\/)(?:results[-_.][^/]*|package-lock|npm-shrinkwrap|pnpm-lock|yarn\.lock|composer\.lock)\.json$|(?:^|\/)(?:CHANGES|CHANGELOG|HISTORY|NEWS|MIGRAT(?:ING|ION)[^/]*|RELEASE[-_]?NOTES|CONTRIBUTING|CODE_OF_CONDUCT|SECURITY|AUTHORS|CONTRIBUTORS|LICENSE)(?:\.[^/]*)?$/i;
const GENERIC_ROOT_README_RE = /^readme(?:\.[a-z0-9]+)?$/i;

function isNonContractDriftArtifactPath(relPath) {
    return NON_CONTRACT_DATA_PATH_RE.test(relPath) || NON_CONTRACT_DATA_FILE_RE.test(relPath);
}

function buildTargetSet(graph, targetPaths, targetIds) {
    const out = new Set();
    const selfPaths = new Set();
    for (const p of targetPaths ?? []) {
        const norm = normalizeRelFile(p);
        if (!norm) continue;
        selfPaths.add(norm);
        out.add(norm);
        const byPath = graph?._nodesByPath?.get(norm);
        if (Array.isArray(byPath)) {
            for (const n of byPath) {
                if (n?.id) out.add(n.id);
            }
        }
    }
    for (const id of targetIds ?? []) {
        if (id) out.add(id);
    }
    return { targetSet: out, selfPaths };
}

function collectIncidentSchemaLinks(graph, targetSet, byId) {
    const out = [];
    const seen = new Set();
    const pushSchemaEdge = (e, peerId) => {
        if (e.relation !== 'schema_link' || e.broken || targetSet.has(peerId)) return;
        const peerNode = byId.get(peerId) ?? null;
        const peerPath = normalizeRelFile(peerNode?.path ?? (typeof peerId === 'string' && !peerId.includes('::') ? peerId : ''));
        if (!peerPath || seen.has(peerPath)) return;
        seen.add(peerPath);
        out.push({
            path: peerPath,
            relation: 'schema_link',
            hop: 1,
            rawRef: e.rawRef,
            targetNode: peerNode,
            sourceNode: peerNode,
        });
    };
    const scanEdges = (edges) => {
        for (const e of edges ?? []) {
            if (e.relation !== 'schema_link') continue;
            if (targetSet.has(e.target)) pushSchemaEdge(e, e.source);
            else if (targetSet.has(e.source)) pushSchemaEdge(e, e.target);
        }
    };
    if (graph._inEdges || graph._outEdges) {
        for (const id of targetSet) {
            scanEdges(graph._inEdges?.get(id));
            scanEdges(graph._outEdges?.get(id));
        }
    } else {
        scanEdges(graph.edges);
    }
    return out;
}

function textMentionsToken(text, token) {
    if (!text || !token || token.length < 3) return false;
    if (token.startsWith('--') || token.includes('/') || token.includes('.')) {
        return text.includes(token);
    }
    return new RegExp(`(?<![A-Za-z0-9_$])${escapeRegExp(token)}(?![A-Za-z0-9_$])`).test(text);
}

function docLinkMatchesContextText(entry, contextText, selfPaths) {
    const text = String(contextText ?? '');
    if (!text) return false;
    if (textMentionsToken(text, entry.path) || textMentionsToken(text, basename(entry.path))) {
        return true;
    }
    const rawRef = typeof entry.rawRef === 'string' ? entry.rawRef.trim() : '';
    if (rawRef && !selfPaths.has(normalizeRelFile(rawRef)) && textMentionsToken(text, rawRef)) {
        return true;
    }
    const targetNode = entry.targetNode;
    if (targetNode && !isFileLikeNode(targetNode) && targetNode.name && textMentionsToken(text, targetNode.name)) {
        return true;
    }
    return false;
}

function mergeCandidateEntry(bestByPath, cand, selfPaths, excludePath) {
    const meta = COUPLED_RELATION_META[cand.relation];
    if (!meta || !cand.path || selfPaths.has(cand.path)) return;
    if (isNonContractDriftArtifactPath(cand.path)) return;
    if (typeof excludePath === 'function' && excludePath(cand.path)) return;
    const prev = bestByPath.get(cand.path);
    const hop = cand.hop ?? 1;
    if (!prev || meta.rank < prev.rank || (meta.rank === prev.rank && hop < prev.hop)) {
        bestByPath.set(cand.path, {
            path: cand.path,
            relation: cand.relation,
            label: meta.label,
            rank: meta.rank,
            isRuntime: meta.isRuntime,
            hop,
            via: cand.via,
            rawRef: cand.rawRef,
            targetNode: cand.targetNode ?? null,
        });
    }
}

/**
 * Collect tiered coupled artifacts (`workflow_link > manifest_link > schema_link > asset_link`,
 * plus `doc_link` when `< 2` runtime/contract links exist OR context text mentions a linked
 * symbol/path/CLI flag).
 */
export function collectCoupledArtifacts(graph, targetPaths = [], targetIds = [], opts = {}) {
    if (!graph) return [];
    const byId = graph._byId ?? new Map((graph.nodes ?? []).map((n) => [n.id, n]));
    const { targetSet, selfPaths } = buildTargetSet(graph, targetPaths, targetIds);
    if (targetSet.size === 0) return [];

    const maxItems = Math.max(1, opts.maxItems ?? 3);
    const bestByPath = new Map();
    for (const l of collectTransitiveIncomingArtifactLinks(graph, targetSet, byId)) {
        const srcPath = normalizeRelFile(l.sourceNode?.path ?? (typeof l.source === 'string' && !l.source.includes('::') ? l.source : ''));
        mergeCandidateEntry(bestByPath, {
            path: srcPath,
            relation: l.relation,
            hop: l.hop ?? 1,
            via: l.via,
            rawRef: l.rawRef,
            targetNode: l.targetNode ?? null,
        }, selfPaths, opts.excludePath);
    }
    for (const s of collectIncidentSchemaLinks(graph, targetSet, byId)) {
        mergeCandidateEntry(bestByPath, s, selfPaths, opts.excludePath);
    }

    const all = [...bestByPath.values()].sort(
        (a, b) => a.rank - b.rank || a.hop - b.hop || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0),
    );
    const runtime = all.filter((item) => item.isRuntime);
    const docs = all.filter((item) => !item.isRuntime);
    const includeAllDocs = runtime.length < 2;
    const keptDocs = includeAllDocs
        ? docs.filter((d) => !GENERIC_ROOT_README_RE.test(d.path) || docLinkMatchesContextText(d, opts.contextText, selfPaths))
        : docs.filter((d) => docLinkMatchesContextText(d, opts.contextText, selfPaths));
    return [...runtime, ...keptDocs].slice(0, maxItems);
}

function fitPrefixedCoupledList(prefix, items, maxBytes, fallbackPrefix = null) {
    if (!Array.isArray(items) || items.length === 0) return null;
    const formatEntry = (it) => `${it.path} (${it.label})`;
    const buildWith = (pfx) => {
        const kept = [];
        for (const it of items.slice(0, 3)) {
            const next = `${pfx}${[...kept, formatEntry(it)].join(', ')}`;
            if (Buffer.byteLength(next, 'utf8') > maxBytes) break;
            kept.push(formatEntry(it));
        }
        return kept.length > 0 ? `${pfx}${kept.join(', ')}` : null;
    };
    const primary = buildWith(prefix);
    if (primary) return primary;
    if (fallbackPrefix) {
        const fb = buildWith(fallbackPrefix);
        if (fb) return fb;
    }
    const raw = `${fallbackPrefix ?? prefix}${formatEntry(items[0])}`;
    if (Buffer.byteLength(raw, 'utf8') <= maxBytes) return raw;
    let trimmed = raw;
    while (trimmed.length > 4 && Buffer.byteLength(`${trimmed}…`, 'utf8') > maxBytes) {
        trimmed = trimmed.slice(0, -1);
    }
    return `${trimmed}…`;
}

/** Format Turn-0 `coupled:` footer (`<= 220 B`, max 3 unique targets). */
export function formatCoupledFooter(items, maxBytes = 220) {
    return fitPrefixedCoupledList('coupled (check if contract changed): ', items, maxBytes, 'coupled: ');
}

/** Format PostToolUse decoupled drift nudge (`<= 180 B`, max 3 unique targets). */
export function formatDriftNudge(relFile, items, maxBytes = 180) {
    const label = basename(String(relFile ?? '')) || String(relFile ?? '');
    const prefix = label ? `[plexer] verify coupled file(s) after ${label} edit: ` : '[plexer] verify coupled file(s): ';
    return fitPrefixedCoupledList(prefix, items, maxBytes, '[plexer] check coupled: ');
}
