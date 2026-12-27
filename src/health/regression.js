/**
 * Pre-image diff regression classifier and ratchet gate (`src/health/regression.js`).
 */
import { evaluateFailThreshold } from "./scoring.js";
import { normPath } from "./store.js";
import { plural } from "../util/spans.js";

function finiteNum(val) {
    const n = Number(val);
    return Number.isFinite(n) ? n : null;
}

/**
 * Normalizes line numbers and numeric metrics out of a finding message so
 * shifting lines or minor numeric text changes do not break pre-image matching.
 */
function normalizeRegressionMessage(message) {
    return String(message || "")
        .replace(/\bL\d+(?:\s*[-–]\s*L?\d+)?\b/g, "L#")
        .replace(/\blines?\s+\d+(?:\s*[-–]\s*\d+)?\b/gi, "line #")
        .replace(/:\d+(?:-\d+)?\b/g, ":#")
        .replace(/\b\d+(?:\.\d+)?\b/g, "#")
        .replace(/\s+/g, " ")
        .trim()
        .toLowerCase();
}

/**
 * Stable, line-number-independent key combining `(rule, normPath(file), symbol || normalizedRuleMessage)`.
 */
export function findingRegressionKey(f) {
    const rule = String(f?.rule || "unknown")
        .trim()
        .toLowerCase();
    const file = normPath(String(f?.file || "").replace(/\\/g, "/"));
    const symbol = typeof f?.symbol === "string" ? f.symbol.trim() : "";
    const identity = symbol || normalizeRegressionMessage(f?.message);
    return `${rule}\0${file}\0${identity}`;
}

/**
 * Extracts the quantitative severity metric for numeric health rules so
 * worsened pre-existing findings can be detected across diffs.
 */
export function extractFindingNumericMetric(f) {
    if (!f || typeof f !== "object") return null;
    const rule = String(f.rule || "")
        .trim()
        .toLowerCase();
    const msg = String(f.message || "");
    const meta = f.meta && typeof f.meta === "object" ? f.meta : null;

    if (rule === "cognitive_complexity") {
        if (meta?.complexity != null) return finiteNum(meta.complexity);
        const m =
            /(?:cognitive\s+)?complexity\s*(?:\(\s*(\d+)\s*\)|[:=]\s*(\d+)|\s+(\d+))/i.exec(msg) ??
            /\(\s*(\d+)\s*\)/.exec(msg);
        return m ? finiteNum(m[1] ?? m[2] ?? m[3]) : null;
    }
    if (rule === "param_bloat") {
        if (meta?.paramCount != null) return finiteNum(meta.paramCount);
        if (meta?.params != null) return finiteNum(meta.params);
        const m = /\b(\d+)\s+(?:positional\s+)?param(?:eter)?s?\b/i.exec(msg) ?? /\bparams?\s*[:=(]\s*(\d+)/i.exec(msg);
        return m ? finiteNum(m[1]) : null;
    }
    if (rule === "file_bloat" || rule === "monolith_accretion") {
        if (meta?.lines != null) return finiteNum(meta.lines);
        if (meta?.loc != null) return finiteNum(meta.loc);
        if (meta?.lineCount != null) return finiteNum(meta.lineCount);
        const m = /\b(\d+)\s*(?:lines?|loc)\b/i.exec(msg) ?? /\(\s*(\d+)\s*\)/.exec(msg);
        return m ? finiteNum(m[1]) : null;
    }
    if (rule === "deep_nesting") {
        if (meta?.depth != null) return finiteNum(meta.depth);
        if (meta?.maxNesting != null) return finiteNum(meta.maxNesting);
        const m = /\bdepth\s*[:=]?\s*(\d+)\b/i.exec(msg);
        return m ? finiteNum(m[1]) : null;
    }
    return null;
}

/**
 * Classifies current findings against pre-image findings using a line-independent
 * multiset so shifted unchanged findings stay `introduced: false` while new or
 * strictly worsened quantitative findings are flagged `introduced: true`.
 */
export function classifyDiffRegressions(currentFindings, preImageFindings = []) {
    const preMap = new Map();
    for (const f of Array.isArray(preImageFindings) ? preImageFindings : []) {
        const key = findingRegressionKey(f);
        const metric = extractFindingNumericMetric(f);
        let bucket = preMap.get(key);
        if (!bucket) {
            bucket = { count: 0, maxMetric: null };
            preMap.set(key, bucket);
        }
        bucket.count += 1;
        if (metric !== null && (bucket.maxMetric === null || metric > bucket.maxMetric)) {
            bucket.maxMetric = metric;
        }
    }

    const findings = [];
    const introducedFindings = [];
    const preExistingFindings = [];

    for (const f of Array.isArray(currentFindings) ? currentFindings : []) {
        const key = findingRegressionKey(f);
        const bucket = preMap.get(key);
        let classified;
        if (!bucket || bucket.count <= 0) {
            classified = { ...f, introduced: true, worsened: false };
        } else {
            bucket.count -= 1;
            const curMetric = extractFindingNumericMetric(f);
            if (curMetric !== null && bucket.maxMetric !== null && curMetric > bucket.maxMetric) {
                classified = { ...f, introduced: true, worsened: true, previousMetric: bucket.maxMetric };
            } else {
                classified = { ...f, introduced: false, worsened: false };
            }
        }
        findings.push(classified);
        if (classified.introduced) introducedFindings.push(classified);
        else preExistingFindings.push(classified);
    }

    return {
        findings,
        introducedFindings,
        preExistingFindings,
        introducedCount: introducedFindings.length,
        preExistingCount: preExistingFindings.length,
    };
}

function resolveActiveIntroduced(currentResult) {
    const all = Array.isArray(currentResult?.findings) ? currentResult.findings : null;
    if (all && all.some((f) => typeof f?.introduced === "boolean")) {
        const list = all.filter((f) => !f.waived && f.introduced === true);
        return { list, count: list.length };
    }
    if (Array.isArray(currentResult?.introducedFindings)) {
        const list = currentResult.introducedFindings.filter((f) => !f.waived);
        return { list, count: list.length };
    }
    const count =
        typeof currentResult?.introducedCount === "number" && Number.isFinite(currentResult.introducedCount)
            ? Math.max(0, currentResult.introducedCount)
            : 0;
    return { list: [], count };
}

function resolveObjectiveScore(obj) {
    const raw = obj?.score?.objective ?? obj?.objectiveScore ?? obj?.run?.objectiveScore;
    return typeof raw === "number" && Number.isFinite(raw) ? raw : null;
}

/**
 * Evaluates `--ratchet` (zero new findings, no objective score drop > 0.1) or
 * `--new-only` (`--fail-on` scoped strictly to newly introduced findings).
 */
export function evaluateRatchet(
    currentResult,
    baselineRun = null,
    { ratchet = false, newOnly = false, failOn = undefined } = {},
) {
    const { list: activeIntroduced, count: introducedCount } = resolveActiveIntroduced(currentResult);
    const currentScope = typeof currentResult?.scope === "string" ? currentResult.scope : null;
    const baselineScope =
        typeof baselineRun?.scope === "string"
            ? baselineRun.scope
            : typeof baselineRun?.run?.scope === "string"
              ? baselineRun.run.scope
              : null;
    const scopesIncompatible =
        currentScope === "diff" || Boolean(currentScope && baselineScope && currentScope !== baselineScope);
    const currentScore = resolveObjectiveScore(currentResult);
    const baselineScore = !scopesIncompatible && baselineRun ? resolveObjectiveScore(baselineRun) : null;
    let scoreDelta = null;
    if (currentScore !== null && baselineScore !== null) {
        const rounded = Math.round((currentScore - baselineScore) * 100) / 100;
        scoreDelta = rounded === 0 ? 0 : rounded;
    }

    if (!ratchet && !newOnly) {
        return { active: false, passed: true, reasons: [], introducedCount, scoreDelta };
    }

    const reasons = [];
    let failCheck;

    if (ratchet) {
        if (introducedCount > 0) {
            reasons.push(`${plural(introducedCount, "new finding")}`);
        }
        if (!scopesIncompatible && scoreDelta !== null && scoreDelta < -0.1) {
            reasons.push(
                `the score fell by ${Math.abs(scoreDelta).toFixed(1)} (${baselineScore.toFixed(1)} -> ${currentScore.toFixed(1)})`,
            );
        }
    } else if (newOnly) {
        const effectiveFailOn = failOn ?? currentResult?.failOn ?? currentResult?.failCheck?.threshold ?? null;
        failCheck = evaluateFailThreshold(activeIntroduced, effectiveFailOn);
        if (failCheck.failed) {
            reasons.push(`${plural(failCheck.breaches, "new finding")} of severity ${failCheck.threshold} or higher`);
        }
    }

    return {
        active: true,
        passed: reasons.length === 0,
        reasons,
        introducedCount,
        scoreDelta,
        ...(failCheck ? { failCheck } : {}),
    };
}
