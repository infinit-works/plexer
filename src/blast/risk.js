/**
 * Change risk scoring (Blast Radius v4) from SQLite v4 AST call-site counts (`edge.sites`),
 * `edge.confidence`, type-only discounts, linked test coverage (`tests`), and architectural signals.
 */
import { isTestPath } from "../util/paths.js";

const CONFIDENCE_WEIGHT = {
    exact: 1.0,
    extracted: 1.0,
    interface_dispatch: 0.85,
    inferred: 0.65,
    ambiguous: 0.45,
};

const CONFIDENCE_RANK = {
    exact: 5,
    extracted: 4,
    interface_dispatch: 3,
    inferred: 2,
    ambiguous: 1,
};

function confidenceWeight(confidence) {
    return CONFIDENCE_WEIGHT[confidence] ?? 0.75;
}

function edgeSiteCount(edge) {
    if (!edge) return 1;
    if (Array.isArray(edge.sites) && edge.sites.length > 0) return edge.sites.length;
    if (typeof edge.siteCount === "number" && edge.siteCount > 0) return edge.siteCount;
    return 1;
}

/**
 * Resolve per-hit `{ siteCount, confidence }` from the outgoing edges of `sourceId` targeting `targetId`.
 */
export function resolveEdgeEvidenceForHit(sourceId, targetId, edgesBySource) {
    if (!sourceId || !edgesBySource) return { siteCount: 1, confidence: "extracted" };
    const list = edgesBySource.get(sourceId) ?? [];
    let siteCount = 0;
    let bestConfidence = null;
    let bestRank = 0;
    for (let i = 0; i < list.length; i++) {
        const e = list[i];
        if (e.relation === "contains") continue;
        if (targetId && e.target !== targetId) continue;
        siteCount += edgeSiteCount(e);
        const conf = e.confidence || "extracted";
        const rank = CONFIDENCE_RANK[conf] ?? 2;
        if (rank > bestRank) {
            bestRank = rank;
            bestConfidence = conf;
        }
    }
    if (siteCount === 0 && targetId) {
        // Fallback if targetId matched via a different edge kind or pre-image recovery
        return { siteCount: 1, confidence: "inferred" };
    }
    return {
        siteCount: Math.max(1, siteCount),
        confidence: bestConfidence || "extracted",
    };
}

function classifyRiskLevel(score) {
    if (score >= 85) return "critical";
    if (score >= 60) return "high";
    if (score >= 25) return "medium";
    return "low";
}

function summarizeProdImpactedSites(impacted, changedSet) {
    let directDependents = 0,
        transitiveDependents = 0,
        prodImpactedCount = 0,
        rawSiteCount = 0,
        weightedSites = 0;
    const impactedProdFiles = new Set();
    for (let i = 0; i < impacted.length; i++) {
        const hit = impacted[i];
        if (changedSet.has(hit.path) || isTestPath(hit.path)) continue;
        prodImpactedCount += 1;
        impactedProdFiles.add(hit.path);
        if (hit.depth <= 1) directDependents += 1;
        else transitiveDependents += 1;
        const sites = typeof hit.siteCount === "number" && hit.siteCount > 0 ? hit.siteCount : 1;
        rawSiteCount += sites;
        const depthDecay = hit.depth <= 1 ? 1.0 : Math.pow(0.6, hit.depth - 1);
        weightedSites +=
            Math.min(sites, 6) * depthDecay * (hit.typeOnly ? 0.35 : 1.0) * confidenceWeight(hit.confidence);
    }
    return {
        directDependents,
        transitiveDependents,
        prodImpactedCount,
        rawSiteCount,
        weightedSites,
        impactedProdFiles,
    };
}

/**
 * Compute v4 change risk score (`0..100`) and breakdown from AST site counts, confidence weights,
 * impacted depth distribution, area test coverage, layer violations, co-change warnings, and artifact links.
 */
export function scoreBlastRisk({
    changed = [],
    impacted = [],
    areas = [],
    layerViolations = [],
    coChanges = [],
    artifactLinks = [],
} = {}) {
    const changedSet = new Set(changed.map((c) => c.path));
    const {
        directDependents,
        transitiveDependents,
        prodImpactedCount,
        rawSiteCount,
        weightedSites,
        impactedProdFiles,
    } = summarizeProdImpactedSites(impacted, changedSet);
    let untestedAreas = 0,
        staleAreas = 0,
        testedAreas = 0;
    for (const a of areas) {
        if (a.tests === "none") untestedAreas += 1;
        else if (a.tests === "stale") staleAreas += 1;
        else if (a.tests === "changed") testedAreas += 1;
    }
    const totalTestAreas = untestedAreas + staleAreas + testedAreas;
    const untestedRatio = totalTestAreas > 0 ? (untestedAreas + 0.5 * staleAreas) / totalTestAreas : 0;
    const violationCount = Array.isArray(layerViolations) ? layerViolations.length : 0;
    const coChangeCount = Array.isArray(coChanges) ? coChanges.length : 0;
    const artifactLinkCount = Array.isArray(artifactLinks) ? artifactLinks.length : 0;
    const impactPts = 50 * (1 - Math.exp(-weightedSites / 12));
    const breadthPts = 25 * (1 - Math.exp(-impactedProdFiles.size / 6));
    const testGapPts = prodImpactedCount > 0 || areas.some((a) => a.behavioural > 0) ? 15 * untestedRatio : 0;
    const archPts = Math.min(10, violationCount * 5 + coChangeCount * 2.5 + artifactLinkCount * 2);
    const score = Math.min(100, Math.round(impactPts + breadthPts + testGapPts + archPts));
    return {
        score,
        level: classifyRiskLevel(score),
        siteCount: rawSiteCount,
        confidenceWeightedSites: Math.round(weightedSites * 100) / 100,
        directDependents,
        transitiveDependents,
        impactedFiles: impactedProdFiles.size,
        untestedAreas,
        staleAreas,
        layerViolations: violationCount,
        coChanges: coChangeCount,
        ...(artifactLinkCount > 0 ? { artifactLinks: artifactLinkCount } : {}),
    };
}
