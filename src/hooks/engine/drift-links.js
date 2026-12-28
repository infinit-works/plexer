/**
 * Tiered contract-first cross-artifact, dynamic-loader, mount & schema drift-link collector.
 */
import { basename } from "node:path";
import { collectTransitiveIncomingArtifactLinks } from "../../graph/traverse.js";
import { isFileLikeNode } from "../../util/fs.js";
import { isIgnoredTestLink } from "../../util/graph-types.js";
import { isTestPath } from "../../util/paths.js";
import { escapeRegExp, normalizeRelFile } from "../../util/spans.js";

export const COUPLED_RELATION_META = Object.freeze({
    dynamic_load: { rank: 0, label: "dynamic_load", isRuntime: true },
    mount_link: { rank: 1, label: "mount", isRuntime: true },
    workflow_link: { rank: 2, label: "workflow", isRuntime: true },
    manifest_link: { rank: 3, label: "manifest", isRuntime: true },
    schema_link: { rank: 4, label: "schema", isRuntime: true },
    asset_link: { rank: 5, label: "asset", isRuntime: true },
    doc_link: { rank: 6, label: "doc", isRuntime: false },
});

const REFERENCE_RELATIONS = new Set(["doc_link", "manifest_link"]);
/** A command-line flag, which scripts and docs repeat without naming the code behind it. */
const CLI_FLAG_RE = /(?:^|[\s"'`])--[a-z][\w-]+(?![\w-]*\s*:)/;

/**
 * Most docs and manifests that mention a file stay correct when it changes, unless the edit touched something they
 * repeat.
 */
const isUntouchedReference = (link) => REFERENCE_RELATIONS.has(link.relation) && !link.touched;

const INCIDENT_RUNTIME_RELATIONS = new Set(["schema_link", "dynamic_load", "mount_link"]);

const NON_CONTRACT_DATA_PATH_RE =
    /(?:^|\/)(?:archive|archives|fixtures|__fixtures__|testdata|__snapshots__|snapshots|reports|coverage|logs|examples?|samples?|demos?|bench|benchmarks?|tests?|__tests__|spec|docs\/(?:changes|blog|news|changelog|releases?))\//i;
const NON_CONTRACT_DATA_FILE_RE =
    /(?:^|\/)(?:results[-_.][^/]*|package-lock|npm-shrinkwrap|pnpm-lock|yarn\.lock|composer\.lock)\.json$|(?:^|\/)(?:CHANGES|CHANGELOG|HISTORY|NEWS|MIGRAT(?:ING|ION)[^/]*|UPGRAD(?:ING|E)[^/]*|RELEASE[-_]?NOTES|CONTRIBUTING|CODE_OF_CONDUCT|SECURITY|AUTHORS|CONTRIBUTORS|LICENSE)(?:\.[^/]*)?$/i;
const GENERIC_ROOT_README_RE = /^readme(?:\.[a-z0-9]+)?$/i;

function peerPathFromEdgeEndpoint(peerId, peerNode) {
    if (peerNode?.path) return normalizeRelFile(peerNode.path);
    if (typeof peerId !== "string") return "";
    const hash = peerId.indexOf("#");
    if (hash > 0) return normalizeRelFile(peerId.slice(0, hash));
    return peerId.includes("::") ? "" : normalizeRelFile(peerId);
}

function textMentionsToken(text, token) {
    if (!text || !token || token.length < 3) return false;
    return token.startsWith("--") || token.includes("/") || token.includes(".")
        ? text.includes(token)
        : new RegExp(`(?<![A-Za-z0-9_$])${escapeRegExp(token)}(?![A-Za-z0-9_$])`).test(text);
}

function docLinkMatchesContextText(entry, contextText, selfPaths) {
    const text = String(contextText ?? "");
    if (!text) return false;
    if (textMentionsToken(text, entry.path) || textMentionsToken(text, basename(entry.path))) return true;
    const rawRef = typeof entry.rawRef === "string" ? entry.rawRef.trim() : "";
    if (rawRef && !selfPaths.has(normalizeRelFile(rawRef)) && textMentionsToken(text, rawRef)) return true;
    return Boolean(
        entry.targetNode &&
            !isFileLikeNode(entry.targetNode) &&
            entry.targetNode.name &&
            textMentionsToken(text, entry.targetNode.name),
    );
}

function isExactContractDocAnchor(entry) {
    if (entry.targetNode && !isFileLikeNode(entry.targetNode) && entry.targetNode.name) return true;
    const rawRef = typeof entry.rawRef === "string" ? entry.rawRef.trim() : "";
    return Boolean(rawRef && (rawRef.startsWith("--") || rawRef.includes("#") || /\(\)$/.test(rawRef)));
}

function countDocOutgoingTargets(graph, docPath) {
    if (!graph || !docPath) return 0;
    const nodes = graph._nodesByPath?.get(docPath) ?? (graph.nodes ?? []).filter((n) => n.path === docPath);
    const targets = new Set();
    const scan = (edges) => {
        for (const e of edges ?? []) {
            if (e.relation === "doc_link" && !e.broken && e.target) targets.add(e.target);
        }
    };
    if (graph._outEdges) {
        for (const n of nodes) scan(graph._outEdges.get(n.id));
    } else {
        const ids = new Set(nodes.map((n) => n.id));
        for (const e of graph.edges ?? [])
            if (ids.has(e.source) && e.relation === "doc_link" && !e.broken && e.target) targets.add(e.target);
    }
    return targets.size;
}

/** The edited files and symbols, as graph ids and as paths. */
function resolveTargets(graph, targetPaths, targetIds) {
    const selfPaths = new Set();
    const targetSet = new Set();
    for (const p of targetPaths) {
        const path = normalizeRelFile(p);
        if (!path) continue;
        selfPaths.add(path);
        targetSet.add(path);
        for (const n of graph._nodesByPath?.get(path) ?? []) targetSet.add(n.id);
    }
    for (const id of targetIds) if (id) targetSet.add(id);
    return { selfPaths, targetSet };
}

function* transitiveLinks(graph, targetSet) {
    for (const l of collectTransitiveIncomingArtifactLinks(graph, targetSet)) {
        const isOut = l.direction === "out";
        yield {
            path: peerPathFromEdgeEndpoint(isOut ? l.target : l.source, isOut ? l.targetNode : l.sourceNode),
            relation: l.relation,
            hop: l.hop ?? 1,
            via: l.via,
            rawRef: l.rawRef,
            refKind: l.refKind,
            targetNode: isOut ? l.sourceNode : l.targetNode,
            siteLine: isOut ? null : l.sites?.[0],
        };
    }
}

/** Runtime links that touch a target directly, in either direction. */
function* incidentLinks(graph, targetSet) {
    const byId = graph._byId ?? new Map((graph.nodes ?? []).map((n) => [n.id, n]));
    const edges =
        graph._inEdges || graph._outEdges
            ? [...targetSet].flatMap((id) => [...(graph._inEdges?.get(id) ?? []), ...(graph._outEdges?.get(id) ?? [])])
            : (graph.edges ?? []);
    const seen = new Set();
    for (const e of edges) {
        if (!INCIDENT_RUNTIME_RELATIONS.has(e.relation) || e.broken) continue;
        const isIncoming = targetSet.has(e.target);
        const peerId = isIncoming ? e.source : targetSet.has(e.source) ? e.target : null;
        if (!peerId || targetSet.has(peerId)) continue;
        const refKind = String(e.refKind ?? e.meta?.refKind ?? "");
        if (e.relation === "dynamic_load" && !isIncoming && refKind.startsWith("dynamic_import")) continue;
        const peerNode = byId.get(peerId);
        const path = peerPathFromEdgeEndpoint(peerId, peerNode);
        const key = `${e.relation}:${path}`;
        if (!path || seen.has(key)) continue;
        seen.add(key);
        yield {
            path,
            relation: e.relation,
            hop: 1,
            rawRef: e.rawRef ?? e.meta?.mountAttr ?? e.meta?.specifier,
            refKind,
            targetNode: peerNode,
            siteLine: isIncoming ? e.sites?.[0] : null,
        };
    }
}

/** Keeps the best link for each path that depends on the edited files. */
function bestLinkPerPath(links, selfPaths, { contextText, excludePath }) {
    const allTargetsAreTests = selfPaths.size > 0 && [...selfPaths].every((p) => isTestPath(p));
    const flagChanged = CLI_FLAG_RE.test(contextText ?? "");
    const bestByPath = new Map(),
        touchedPaths = new Set();
    for (const link of links) {
        const { path, relation, hop } = link;
        const meta = COUPLED_RELATION_META[relation];
        if (!meta || !path || selfPaths.has(path)) continue;
        if (NON_CONTRACT_DATA_PATH_RE.test(path) || NON_CONTRACT_DATA_FILE_RE.test(path)) continue;
        if (isIgnoredTestLink(allTargetsAreTests, relation, link.refKind) || excludePath?.(path)) continue;
        // One doc can link the file and also name the edited symbol. Only the best link is kept, so note a match on
        // any.
        if (
            REFERENCE_RELATIONS.has(relation) &&
            (flagChanged || docLinkMatchesContextText(link, contextText, selfPaths))
        )
            touchedPaths.add(path);
        const prev = bestByPath.get(path);
        const siteLine = Number.isInteger(link.siteLine) && link.siteLine > 0 ? link.siteLine : null;
        if (!prev || meta.rank < prev.rank || (meta.rank === prev.rank && hop < prev.hop)) {
            bestByPath.set(path, {
                path,
                relation,
                ...meta,
                hop,
                via: link.via,
                rawRef: link.rawRef,
                targetNode: link.targetNode ?? null,
                ...(siteLine ? { siteLine } : {}),
            });
        } else if (!prev.siteLine && siteLine && meta.rank === prev.rank) {
            prev.siteLine = siteLine;
        }
    }
    for (const path of touchedPaths) bestByPath.get(path).touched = true;
    return [...bestByPath.values()];
}

function sqlSortKey(path) {
    if (!/\.sql$/i.test(path)) return 0;
    const m = /(?:^|\/)migrations?\/(\d+)/i.exec(path);
    if (!m) return -1_000_000; // views, rollups, seed scripts before historical init migrations
    return -Number(m[1]); // newest migration number first
}

const compareLinks = (a, b) =>
    a.rank - b.rank ||
    a.hop - b.hop ||
    (a.relation === "schema_link" ? sqlSortKey(a.path) - sqlSortKey(b.path) : 0) ||
    (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);

/** Drops all but the first migration of each directory. */
function firstMigrationPerDir(items) {
    const seenDirs = new Set();
    return items.filter((item) => {
        const dir = /^((?:.*\/)?migrations?)\/\d+[^/]*\.sql$/i.exec(item.path)?.[1].toLowerCase();
        if (dir === undefined) return true;
        if (seenDirs.has(dir)) return false;
        seenDirs.add(dir);
        return true;
    });
}

export function collectCoupledArtifacts(graph, targetPaths = [], targetIds = [], opts = {}) {
    if (!graph) return [];
    const { selfPaths, targetSet } = resolveTargets(graph, targetPaths, targetIds);
    if (!targetSet.size) return [];

    const links = [...transitiveLinks(graph, targetSet), ...incidentLinks(graph, targetSet)];
    const all = bestLinkPerPath(links, selfPaths, opts).sort(compareLinks);
    if (opts.everyLink) return all.slice(0, opts.maxItems);

    const runtime = firstMigrationPerDir(all.filter((item) => item.isRuntime));
    const docs = all
        .filter((item) => !item.isRuntime)
        .map((d) => ({
            ...d,
            exactContract: isExactContractDocAnchor(d),
            matchesContext: docLinkMatchesContextText(d, opts.contextText, selfPaths),
            broadDoc: GENERIC_ROOT_README_RE.test(d.path) || countDocOutgoingTargets(graph, d.path) >= 4,
        }));
    const keptDocs =
        runtime.length < 2
            ? docs.filter((d) => !GENERIC_ROOT_README_RE.test(d.path) || d.exactContract || d.matchesContext)
            : docs.filter((d) => d.matchesContext || (!d.broadDoc && d.hop === 2));
    const kept = [...runtime, ...keptDocs].filter((item) => !opts.touchedOnly || !isUntouchedReference(item));
    return kept.slice(0, Math.max(1, opts.maxItems ?? 3));
}

function fitPrefixedCoupledList(prefix, items, maxBytes, fallbackPrefix = null) {
    if (!Array.isArray(items) || !items.length) return null;
    const fmt = (it) =>
        `${it.path}${Number.isInteger(it.siteLine) && it.siteLine > 0 ? `:L${it.siteLine}` : ""} (${it.label})`;
    const build = (pfx) => {
        const kept = [];
        for (const it of items) {
            if (Buffer.byteLength(`${pfx}${[...kept, fmt(it)].join(", ")}`, "utf8") > maxBytes) break;
            kept.push(fmt(it));
        }
        return kept.length ? `${pfx}${kept.join(", ")}` : null;
    };
    const hit = build(prefix) || (fallbackPrefix && build(fallbackPrefix));
    if (hit) return hit;
    let raw = `${fallbackPrefix ?? prefix}${fmt(items[0])}`;
    if (Buffer.byteLength(raw, "utf8") <= maxBytes) return raw;
    while (raw.length > 4 && Buffer.byteLength(`${raw}…`, "utf8") > maxBytes) raw = raw.slice(0, -1);
    return `${raw}…`;
}

export function formatCoupledFooter(items, maxBytes = 220) {
    return fitPrefixedCoupledList("coupled (check if contract changed): ", items, maxBytes, "coupled: ");
}
