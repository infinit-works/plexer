/**
 * Tiered contract-first cross-artifact, dynamic-loader, mount & schema drift-link collector.
 */
import { basename } from 'node:path';
import { collectTransitiveIncomingArtifactLinks } from '../../graph/traverse.js';
import { isFileLikeNode } from '../../util/fs.js';
import { isTestPath } from '../../util/paths.js';
import { escapeRegExp, normalizeRelFile } from '../../util/spans.js';

export const COUPLED_RELATION_META = Object.freeze({
    dynamic_load: { rank: 0, label: 'dynamic_load', isRuntime: true },
    mount_link: { rank: 1, label: 'mount', isRuntime: true },
    workflow_link: { rank: 2, label: 'workflow', isRuntime: true },
    manifest_link: { rank: 3, label: 'manifest', isRuntime: true },
    schema_link: { rank: 4, label: 'schema', isRuntime: true },
    asset_link: { rank: 5, label: 'asset', isRuntime: true },
    doc_link: { rank: 6, label: 'doc', isRuntime: false },
});

const REFERENCE_RELATIONS = new Set(['doc_link', 'manifest_link']);
const CLI_FLAG_RE = /(?:^|[\s"'`])--[a-z][\w-]+(?![\w-]*\s*:)/;
/**
 * Whether an edit changes a command-line flag, which scripts and docs repeat without naming the code behind it.
 * In a shell command only quoted text and heredocs count, because the command has flags of its own.
 */
export function changesCliFlag(text, { isCommand = false } = {}) {
    if (!isCommand) return CLI_FLAG_RE.test(text);
    const [command, ...heredocs] = String(text).split('<<');
    return [...(command.match(/'[^']*'|"(?:\\.|[^"\\])*"/g) ?? []), ...heredocs].some((part) => CLI_FLAG_RE.test(part));
}

/** Most docs and manifests that mention a file stay correct when it changes, unless the edit touched something they repeat. */
export const isUntouchedReference = (link) => REFERENCE_RELATIONS.has(link.relation) && !link.touched;

const INCIDENT_RUNTIME_RELATIONS = new Set(['schema_link', 'dynamic_load', 'mount_link']);
const TEST_SOFT_DRIFT_RELATIONS = new Set(['dynamic_load', 'mount_link', 'manifest_link']);

export function isIgnoredTestDriftLink(editedIsTest, relation, refKind = '') {
    if (!editedIsTest) return false;
    return TEST_SOFT_DRIFT_RELATIONS.has(relation) || String(refKind || '').startsWith('dynamic_import');
}
const NON_CONTRACT_DATA_PATH_RE = /(?:^|\/)(?:archive|archives|fixtures|__fixtures__|testdata|__snapshots__|snapshots|reports|coverage|logs|examples?|samples?|demos?|bench|benchmarks?|tests?|__tests__|spec|docs\/(?:changes|blog|news|changelog|releases?))\//i;
const NON_CONTRACT_DATA_FILE_RE = /(?:^|\/)(?:results[-_.][^/]*|package-lock|npm-shrinkwrap|pnpm-lock|yarn\.lock|composer\.lock)\.json$|(?:^|\/)(?:CHANGES|CHANGELOG|HISTORY|NEWS|MIGRAT(?:ING|ION)[^/]*|RELEASE[-_]?NOTES|CONTRIBUTING|CODE_OF_CONDUCT|SECURITY|AUTHORS|CONTRIBUTORS|LICENSE)(?:\.[^/]*)?$/i;
const GENERIC_ROOT_README_RE = /^readme(?:\.[a-z0-9]+)?$/i;

function peerPathFromEdgeEndpoint(peerId, peerNode) {
    if (peerNode?.path) return normalizeRelFile(peerNode.path);
    if (typeof peerId !== 'string') return '';
    const hash = peerId.indexOf('#');
    if (hash > 0) return normalizeRelFile(peerId.slice(0, hash));
    return peerId.includes('::') ? '' : normalizeRelFile(peerId);
}

function textMentionsToken(text, token) {
    if (!text || !token || token.length < 3) return false;
    return token.startsWith('--') || token.includes('/') || token.includes('.')
        ? text.includes(token)
        : new RegExp(`(?<![A-Za-z0-9_$])${escapeRegExp(token)}(?![A-Za-z0-9_$])`).test(text);
}

function docLinkMatchesContextText(entry, contextText, selfPaths) {
    const text = String(contextText ?? '');
    if (!text) return false;
    if (textMentionsToken(text, entry.path) || textMentionsToken(text, basename(entry.path))) return true;
    const rawRef = typeof entry.rawRef === 'string' ? entry.rawRef.trim() : '';
    if (rawRef && !selfPaths.has(normalizeRelFile(rawRef)) && textMentionsToken(text, rawRef)) return true;
    return Boolean(entry.targetNode && !isFileLikeNode(entry.targetNode) && entry.targetNode.name && textMentionsToken(text, entry.targetNode.name));
}

function isExactContractDocAnchor(entry) {
    if (entry.targetNode && !isFileLikeNode(entry.targetNode) && entry.targetNode.name) return true;
    const rawRef = typeof entry.rawRef === 'string' ? entry.rawRef.trim() : '';
    return Boolean(rawRef && (rawRef.startsWith('--') || rawRef.includes('#') || /\(\)$/.test(rawRef)));
}

function countDocOutgoingTargets(graph, docPath) {
    if (!graph || !docPath) return 0;
    const nodes = graph._nodesByPath?.get(docPath) ?? (graph.nodes ?? []).filter((n) => n.path === docPath);
    const targets = new Set();
    const scan = (edges) => {
        for (const e of edges ?? []) {
            if (e.relation === 'doc_link' && !e.broken && e.target) targets.add(e.target);
        }
    };
    if (graph._outEdges) {
        for (const n of nodes) scan(graph._outEdges.get(n.id));
    } else {
        const ids = new Set(nodes.map((n) => n.id));
        for (const e of graph.edges ?? []) if (ids.has(e.source) && e.relation === 'doc_link' && !e.broken && e.target) targets.add(e.target);
    }
    return targets.size;
}

export function collectCoupledArtifacts(graph, targetPaths = [], targetIds = [], opts = {}) {
    if (!graph) return [];
    const byId = graph._byId ?? new Map((graph.nodes ?? []).map((n) => [n.id, n]));
    const targetSet = new Set();
    const selfPaths = new Set();
    for (const p of targetPaths ?? []) {
        const norm = normalizeRelFile(p);
        if (!norm) continue;
        selfPaths.add(norm);
        targetSet.add(norm);
        for (const n of graph._nodesByPath?.get(norm) ?? []) if (n?.id) targetSet.add(n.id);
    }
    for (const id of targetIds ?? []) if (id) targetSet.add(id);
    if (!targetSet.size) return [];

    const allTargetsAreTests = selfPaths.size > 0 && [...selfPaths].every((p) => isTestPath(p));
    const bestByPath = new Map(), touchedPaths = new Set();
    const flagChanged = changesCliFlag(opts.contextText ?? '', { isCommand: opts.contextIsCommand });
    const mergeCand = (cand) => {
        const meta = COUPLED_RELATION_META[cand.relation];
        if (!meta || !cand.path || selfPaths.has(cand.path) || NON_CONTRACT_DATA_PATH_RE.test(cand.path) || NON_CONTRACT_DATA_FILE_RE.test(cand.path)) return;
        if (isIgnoredTestDriftLink(allTargetsAreTests, cand.relation, cand.refKind)) return;
        if (typeof opts.excludePath === 'function' && opts.excludePath(cand.path)) return;
        // One doc can link the file and also name the edited symbol. Only the best link is kept, so note a match on any.
        if (REFERENCE_RELATIONS.has(cand.relation) && (flagChanged || docLinkMatchesContextText(cand, opts.contextText, selfPaths))) touchedPaths.add(cand.path);
        const prev = bestByPath.get(cand.path);
        const hop = cand.hop ?? 1;
        const siteLine = Number.isInteger(cand.siteLine) && cand.siteLine > 0 ? cand.siteLine : null;
        if (!prev || meta.rank < prev.rank || (meta.rank === prev.rank && hop < prev.hop)) {
            bestByPath.set(cand.path, {
                path: cand.path, relation: cand.relation, label: meta.label, rank: meta.rank,
                isRuntime: meta.isRuntime, hop, via: cand.via, rawRef: cand.rawRef, targetNode: cand.targetNode ?? null,
                ...(siteLine ? { siteLine } : {}),
            });
        } else if (prev && !prev.siteLine && siteLine && meta.rank === prev.rank) {
            prev.siteLine = siteLine;
        }
    };

    for (const l of collectTransitiveIncomingArtifactLinks(graph, targetSet, byId)) {
        const isOut = l.direction === 'out';
        const peerNode = isOut ? l.targetNode : l.sourceNode;
        const peerRaw = isOut ? l.target : l.source;
        const peerPath = peerPathFromEdgeEndpoint(peerRaw, peerNode);
        mergeCand({
            path: peerPath, relation: l.relation, hop: l.hop ?? 1, via: l.via, rawRef: l.rawRef,
            refKind: l.refKind, targetNode: isOut ? (l.sourceNode ?? null) : (l.targetNode ?? null), siteLine: isOut ? null : (l.sites?.[0] ?? null),
        });
    }

    const seenIncident = new Set();
    const scanEdges = (edges) => {
        for (const e of edges ?? []) {
            if (!INCIDENT_RUNTIME_RELATIONS.has(e.relation) || e.broken) continue;
            const isIncoming = targetSet.has(e.target);
            const isOutgoing = !isIncoming && targetSet.has(e.source);
            const peerId = isIncoming ? e.source : (isOutgoing ? e.target : null);
            if (!peerId || targetSet.has(peerId)) continue;
            const refKind = String(e.refKind ?? e.meta?.refKind ?? '');
            if (e.relation === 'dynamic_load' && isOutgoing && refKind.startsWith('dynamic_import')) continue;
            const peerNode = byId.get(peerId) ?? null;
            const peerPath = peerPathFromEdgeEndpoint(peerId, peerNode);
            const dedupeKey = `${e.relation}:${peerPath}`;
            if (!peerPath || seenIncident.has(dedupeKey)) continue;
            seenIncident.add(dedupeKey);
            mergeCand({
                path: peerPath, relation: e.relation, hop: 1,
                rawRef: e.rawRef ?? e.meta?.mountAttr ?? e.meta?.specifier,
                refKind, targetNode: peerNode,
                siteLine: isIncoming ? (e.sites?.[0] ?? null) : null,
            });
        }
    };
    if (graph._inEdges || graph._outEdges) {
        for (const id of targetSet) { scanEdges(graph._inEdges?.get(id)); scanEdges(graph._outEdges?.get(id)); }
    } else scanEdges(graph.edges);

    const sqlSortKey = (p) => {
        if (!/\.sql$/i.test(p)) return 0;
        const m = /(?:^|\/)migrations?\/(\d+)/i.exec(p);
        if (!m) return -1_000_000; // views, rollups, seed scripts before historical init migrations
        return -Number(m[1]); // newest migration number first
    };
    for (const path of touchedPaths) { const item = bestByPath.get(path); if (item) item.touched = true; }
    const all = [...bestByPath.values()].sort((a, b) =>
        a.rank - b.rank
        || a.hop - b.hop
        || (a.relation === 'schema_link' && b.relation === 'schema_link' ? sqlSortKey(a.path) - sqlSortKey(b.path) : 0)
        || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    const rawRuntime = all.filter((item) => item.isRuntime);
    let runtime = rawRuntime;
    if (!opts.includeAllMigrations) {
        const seenMigDirs = new Set();
        runtime = rawRuntime.filter((item) => {
            const m = /^((?:.*\/)?migrations?)\/\d+[^/]*\.sql$/i.exec(item.path);
            if (!m) return true;
            const key = m[1].toLowerCase();
            if (seenMigDirs.has(key)) return false;
            seenMigDirs.add(key);
            return true;
        });
    }
    const docs = all.filter((item) => !item.isRuntime).map((d) => ({
        ...d,
        exactContract: isExactContractDocAnchor(d),
        matchesContext: docLinkMatchesContextText(d, opts.contextText, selfPaths),
        broadDoc: GENERIC_ROOT_README_RE.test(d.path) || countDocOutgoingTargets(graph, d.path) >= 4,
    }));
    const keptDocs = runtime.length < 2
        ? docs.filter((d) => !GENERIC_ROOT_README_RE.test(d.path) || d.exactContract || d.matchesContext)
        : docs.filter((d) => d.matchesContext || (!d.broadDoc && d.hop === 2));
    const kept = [...runtime, ...keptDocs];
    return (opts.touchedOnly ? kept.filter((item) => !isUntouchedReference(item)) : kept).slice(0, Math.max(1, opts.maxItems ?? 3));
}

function fitPrefixedCoupledList(prefix, items, maxBytes, fallbackPrefix = null) {
    if (!Array.isArray(items) || !items.length) return null;
    const fmt = (it) => `${it.path}${Number.isInteger(it.siteLine) && it.siteLine > 0 ? `:L${it.siteLine}` : ''} (${it.label})`;
    const build = (pfx) => {
        const kept = [];
        for (const it of items) {
            if (Buffer.byteLength(`${pfx}${[...kept, fmt(it)].join(', ')}`, 'utf8') > maxBytes) break;
            kept.push(fmt(it));
        }
        return kept.length ? `${pfx}${kept.join(', ')}` : null;
    };
    const hit = build(prefix) || (fallbackPrefix && build(fallbackPrefix));
    if (hit) return hit;
    let raw = `${fallbackPrefix ?? prefix}${fmt(items[0])}`;
    if (Buffer.byteLength(raw, 'utf8') <= maxBytes) return raw;
    while (raw.length > 4 && Buffer.byteLength(`${raw}…`, 'utf8') > maxBytes) raw = raw.slice(0, -1);
    return `${raw}…`;
}

export function formatCoupledFooter(items, maxBytes = 220) {
    return fitPrefixedCoupledList('coupled (check if contract changed): ', items, maxBytes, 'coupled: ');
}

export function formatDriftNudge(relFile, items, maxBytes = 180) {
    const label = basename(String(relFile ?? '')) || String(relFile ?? '');
    const prefix = label ? `[plexer] verify coupled file(s) after ${label} edit: ` : '[plexer] verify coupled file(s): ';
    return fitPrefixedCoupledList(prefix, items, maxBytes, '[plexer] check coupled: ');
}
