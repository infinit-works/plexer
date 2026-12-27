/** The score: findings weighed by severity, relative to the size of the code. Waived findings still count. */
import { classifyZone, RULE_CATEGORY_MAP, SEVERITY_ORDER } from "./store.js";

export const HEALTH_DIMENSIONS = Object.freeze([
    { id: "architecture", label: "Architecture", weight: 0.25 },
    { id: "dead_code", label: "Dead code", weight: 0.2 },
    { id: "duplication", label: "Duplication", weight: 0.15 },
    { id: "slop_correctness", label: "Correctness", weight: 0.25 },
    { id: "integrity_tests", label: "Tests and links", weight: 0.15 },
]);
const DIMENSION_BY_ID = new Map(HEALTH_DIMENSIONS.map((d) => [d.id, d]));

const SEVERITY_WEIGHT = Object.freeze({ critical: 6.0, high: 3.0, medium: 1.2, low: 0.4, info: 0.1 });
const ADVISORY_STYLE_RULES = new Set([
    "over_fragmentation",
    "passthrough_wrapper",
    "restating_comment",
    "over_exported",
]);
const SEVERITY_GATED_ADVISORY_RULES = new Set(["cognitive_complexity", "param_bloat", "low_cohesion", "deep_nesting"]);
const DIM_NORM_CFG = {
    architecture: [6, 0.65],
    dead_code: [8, 1.15],
    duplication: [6, 0.75],
    slop_correctness: [10, 1.45],
    integrity_tests: [6, 0.75],
};

const round1 = (n) => Math.round(n * 10) / 10;
const emptySev = () => ({ critical: 0, high: 0, medium: 0, low: 0, info: 0 });
const dimNormScale = (dimId, prodFileCount) => {
    const [floor, factor] = DIM_NORM_CFG[dimId] ?? [8, 1.0];
    return Math.max(floor, Math.max(1, Number(prodFileCount) || 1) * factor);
};

export function dimensionForFinding(f) {
    if (f?.category && DIMENSION_BY_ID.has(f.category)) return f.category;
    if (f?.rule && Object.hasOwn(RULE_CATEGORY_MAP, f.rule)) return RULE_CATEGORY_MAP[f.rule];
    return "slop_correctness";
}

function findingDebtWeight(f, normScale) {
    const base = SEVERITY_WEIGHT[f.severity] ?? SEVERITY_WEIGHT.medium;
    if (f.rule === "dep_cycle") {
        const sccDirs = Math.max(1, Number(f.meta?.sccDirs) || 1);
        const totalDirs = Math.max(sccDirs, Number(f.meta?.totalDirs) || sccDirs);
        const edgeDensity = Math.min(1, Math.max(0, Number(f.meta?.edgeDensity) || 0));
        if (sccDirs >= 2) {
            return (
                normScale *
                Math.min(
                    0.85,
                    (0.24 * (sccDirs / totalDirs) + 0.011 * Math.min(sccDirs, 30)) * (1 + 0.35 * edgeDensity),
                )
            );
        }
        return base * (1 + Math.min(2.0, Math.log2(Math.max(2, Number(f.meta?.sccSize) || 2)) * 0.5));
    }
    const blast = Math.max(0, Number(f.blastRadius ?? f.meta?.blastRadius ?? 0));
    const blastMult = blast > 0 ? 1 + Math.min(2.0, Math.log2(1 + blast) * 0.35) : 1;
    const ruleMult = ADVISORY_STYLE_RULES.has(f.rule)
        ? 0.25
        : SEVERITY_GATED_ADVISORY_RULES.has(f.rule)
          ? f.severity === "low" || f.severity === "info"
              ? 0.35
              : f.severity === "medium"
                ? 0.65
                : 1.0
          : 1.0;
    const zoneMult = f.rule === "unused_import" && f.file && classifyZone(f.file) !== "production" ? 0.25 : 1.0;
    return base * blastMult * ruleMult * zoneMult;
}

export function computeHealthScore(findings, context = {}) {
    const prodFileCount = Math.max(1, Number(context.prodFileCount ?? context.fileCount ?? 1));
    const buckets = new Map(
        HEALTH_DIMENSIONS.map((d) => [
            d.id,
            {
                ...d,
                normScale: dimNormScale(d.id, prodFileCount),
                weightedDebt: 0,
                activeWeightedDebt: 0,
                totalCount: 0,
                activeCount: 0,
                waivedCount: 0,
                bySeverity: emptySev(),
            },
        ]),
    );
    let totalCount = 0,
        activeCount = 0,
        waivedCount = 0;
    const bySeverity = emptySev(),
        activeBySeverity = emptySev();

    for (const f of findings) {
        const b = buckets.get(dimensionForFinding(f));
        const sev = Object.hasOwn(SEVERITY_WEIGHT, f.severity) ? f.severity : "medium";
        const debt = findingDebtWeight(f, b.normScale);
        b.weightedDebt += debt;
        b.totalCount++;
        b.bySeverity[sev]++;
        totalCount++;
        bySeverity[sev]++;
        if (f.waived) {
            b.waivedCount++;
            waivedCount++;
        } else {
            b.activeWeightedDebt += debt;
            b.activeCount++;
            activeCount++;
            activeBySeverity[sev]++;
        }
    }

    const dimensions = {};
    let weightedSum = 0;
    let lenientWeightedSum = 0;
    for (const d of HEALTH_DIMENSIONS) {
        const b = buckets.get(d.id);
        const score = round1(Math.max(0, Math.min(100, 100 * Math.exp(-b.weightedDebt / b.normScale))));
        const lenientScore = round1(Math.max(0, Math.min(100, 100 * Math.exp(-b.activeWeightedDebt / b.normScale))));
        weightedSum += score * d.weight;
        lenientWeightedSum += lenientScore * d.weight;
        dimensions[d.id] = {
            id: d.id,
            label: d.label,
            weight: d.weight,
            score,
            lenientScore,
            weightedDebt: round1(b.weightedDebt),
            totalCount: b.totalCount,
            activeCount: b.activeCount,
            waivedCount: b.waivedCount,
            bySeverity: b.bySeverity,
        };
    }
    const objective = round1(Math.max(0, Math.min(100, weightedSum)));
    const lenient = round1(Math.max(0, Math.min(100, lenientWeightedSum)));
    const waiverGap = round1(Math.max(0, lenient - objective));
    const grade = objective >= 90 ? "A" : objective >= 80 ? "B" : objective >= 70 ? "C" : objective >= 55 ? "D" : "F";
    return {
        objective,
        strict: objective,
        lenient,
        waiverGap,
        grade,
        prodFileCount,
        totalCount,
        activeCount,
        waivedCount,
        bySeverity,
        activeBySeverity,
        dimensions,
    };
}

export function evaluateFailThreshold(findings, failOn) {
    if (!failOn) return { failed: false, threshold: null, breaches: 0 };
    const norm = String(failOn).toLowerCase().trim();
    const minRank = SEVERITY_ORDER[norm];
    if (minRank === undefined) return { failed: false, threshold: norm, breaches: 0, invalid: true };
    let breaches = 0;
    for (const f of findings) if (!f.waived && (SEVERITY_ORDER[f.severity] ?? 0) >= minRank) breaches++;
    return { failed: breaches > 0, threshold: norm, breaches };
}

export function extractDimScoresMap(scoreResult) {
    return Object.fromEntries(HEALTH_DIMENSIONS.map((d) => [d.id, scoreResult?.dimensions?.[d.id]?.score ?? 100]));
}
