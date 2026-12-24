/**
 * Deterministic 3-tier confidence classification (`WILL BREAK` / `LIKELY` / `MAY`)
 * shared across `plexer blast`, `post-edit impact`, and `plexer pack`.
 */

import { qualifiedName } from "./graph-types.js";

const RUNTIME_ARTIFACT_RELATIONS = new Set([
    "dynamic_load", "mount_link", "workflow_link", "manifest_link", "schema_link", "asset_link",
    "mount", "workflow", "manifest", "schema", "asset",
]);

const HEURISTIC_VIA_RE = /(?:heuristic|dynamic|lexical|fallback|loose)/i;

function normalizeRel(p) {
    return String(p || "").replace(/\\/g, "/").replace(/^\.\//, "");
}

/**
 * Classify a single impacted caller/hit into `'willBreak' | 'likely' | 'may'`.
 */
export function classifyHitConfidence(hit) {
    if (!hit) return "may";
    if (hit.breaking || hit.contractBreak) return "willBreak";
    if (hit.typeOnly === true) return "may";
    if (hit.lspVerified) return "willBreak";
    const via = String(hit.via || hit.relation || "");
    if (via === "lsp_reference" || via === "lsp_implementation") return "willBreak";
    const depth = Number(hit.depth ?? 1);
    const conf = String(hit.confidence || "").toLowerCase();
    if (depth <= 1 && conf !== "heuristic" && conf !== "low" && !HEURISTIC_VIA_RE.test(via)) {
        return "likely";
    }
    return "may";
}

/**
 * Classify an artifact/drift link into `'willBreak' | 'may'`.
 */
export function classifyArtifactLinkConfidence(link) {
    // A link through a second file, or to the file around an edited symbol, survives most edits.
    if (!link || link.hop >= 2 || link.aroundSymbol) return "may";
    const rel = String(link.relation || "").toLowerCase();
    if (link.isRuntime === true || RUNTIME_ARTIFACT_RELATIONS.has(rel)) return "willBreak";
    return "may";
}

function makeTierEntry(tier, target, path, line, reason, kind) {
    return {
        tier,
        target: String(target || path || ""),
        path: normalizeRel(path || target || ""),
        ...(Number.isFinite(line) && line > 0 ? { line } : {}),
        reason: String(reason || ""),
        kind: String(kind || "caller"),
    };
}

function appendUnique(bucket, seen, entry) {
    const key = `${entry.kind}:${entry.path}:${entry.target}`;
    if (seen.has(key)) return;
    seen.add(key);
    bucket.push(entry);
}

function pickArtifactLinkPath(link, changedSet) {
    const src = normalizeRel(link.sourcePath || link.source || "");
    const tgt = normalizeRel(link.targetPath || link.target || "");
    if (src && !changedSet.has(src)) return src;
    if (tgt && !changedSet.has(tgt)) return tgt;
    return src || tgt;
}

function addArtifactTierEntries(tiers, seen, artifactLinks, changedSet) {
    for (const link of artifactLinks) {
        const key = classifyArtifactLinkConfidence(link);
        const label = key === "willBreak" ? "WILL BREAK" : "MAY";
        const path = pickArtifactLinkPath(link, changedSet);
        const line = Array.isArray(link.sites) ? link.sites[0] : link.line;
        const reason = `${link.relation || "artifact"}${link.hop === 2 ? " (2-hop)" : ""}`;
        appendUnique(tiers[key], seen, makeTierEntry(label, path, path, line, reason, "artifact"));
    }
}

function addImpactedTierEntries(tiers, seen, impacted, changedSet) {
    for (const hit of impacted) {
        const node = hit.node ?? hit;
        const path = normalizeRel(node.path || node.file || "");
        if (path && changedSet.has(path)) continue;
        const key = classifyHitConfidence(hit);
        const label = key === "willBreak" ? "WILL BREAK" : (key === "likely" ? "LIKELY" : "MAY");
        const target = qualifiedName(node) || node.symbol || path;
        const line = Array.isArray(hit.sites) ? hit.sites[0] : hit.line;
        const viaLabel = hit.via || hit.relation || (hit.lspVerified ? "reference" : "call");
        const reason = hit.lspVerified ? `LSP-verified ${viaLabel}` : `${viaLabel} (hop ${hit.depth ?? 1})`;
        appendUnique(tiers[key], seen, makeTierEntry(label, target, path, line, reason, "caller"));
    }
}

/**
 * Build grouped confidence tiers `{ willBreak, likely, may, counts }` from blast/impact/pack data.
 */
export function buildConfidenceTiers({
    impacted = [],
    artifactLinks = [],
    contractBreaks = [],
    tests = [],
    changedFiles = [],
} = {}) {
    const changedSet = new Set(changedFiles.map(normalizeRel));
    const tiers = { willBreak: [], likely: [], may: [] };
    const seen = new Set();

    for (const cb of contractBreaks) {
        const target = cb.symbol || cb.caller || cb.file || "contract";
        const path = cb.file || cb.path || "";
        appendUnique(tiers.willBreak, seen, makeTierEntry("WILL BREAK", target, path, cb.line, cb.reason || cb.summary || "breaking contract", "contract"));
    }
    addArtifactTierEntries(tiers, seen, artifactLinks, changedSet);
    addImpactedTierEntries(tiers, seen, impacted, changedSet);
    for (const t of tests) {
        const path = normalizeRel(typeof t === "string" ? t : (t.path || t.file || ""));
        if (!path || changedSet.has(path)) continue;
        appendUnique(tiers.likely, seen, makeTierEntry("LIKELY", path, path, null, "coupled test", "test"));
    }

    return {
        willBreak: tiers.willBreak,
        likely: tiers.likely,
        may: tiers.may,
        counts: {
            willBreak: tiers.willBreak.length,
            likely: tiers.likely.length,
            may: tiers.may.length,
        },
    };
}

/**
 * Render confidence tiers as compact, scannable text lines.
 */
export function formatConfidenceTiersText(tiers, { maxPerTier = 6, indent = "" } = {}) {
    if (!tiers?.counts) return [];
    const total = tiers.counts.willBreak + tiers.counts.likely + tiers.counts.may;
    if (total === 0) return [];
    const defs = [
        ["WILL BREAK", tiers.willBreak],
        ["LIKELY", tiers.likely],
        ["MAY", tiers.may],
    ];
    const lines = [];
    for (const [label, items] of defs) {
        if (!items?.length) continue;
        const shown = items.slice(0, maxPerTier).map((it) => {
            const loc = it.path && it.target !== it.path ? `${it.target} (${it.path}${it.line ? `:L${it.line}` : ""})` : `${it.path || it.target}${it.line ? `:L${it.line}` : ""}`;
            return `${loc} [${it.reason}]`;
        });
        const extra = items.length > maxPerTier ? ` (+${items.length - maxPerTier} more)` : "";
        lines.push(`${indent}${label} (${items.length}): ${shown.join("; ")}${extra}`);
    }
    return lines;
}
