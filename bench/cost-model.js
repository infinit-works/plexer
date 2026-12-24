/**
 * Live-calibrated cost model & published cache-aware USD pricing (`bench/cost-model.js`).
 *
 * Fits, per model family, how live wall time / output / cumulative input tokens scale
 * with the quantities an offline evaluator can predict (turns, Turn-0 injection size),
 * using every recorded live run in `bench/results-*.json`. `eval-fast.js` uses these fits
 * to turn offline coverage into `EstWall` / `EstCum`, instead of hand-tuned penalties.
 *
 *   wall_ms  ≈ w0 + w1·turns + w2·outTok          (model latency is mostly decode time)
 *   outTok   ≈ o0 + o1·turns
 *   cumIn    ≈ c0 + c1·(turns+1) + c2·(turns+1)·t0Tok   (Turn-0 tokens are re-billed every turn)
 *   uncIn    ≈ u0 + u1·turns + t0Tok              (tokens written to prompt cache once per session)
 *   cost     ≈ 1.25·uncIn + 0.1·(cumIn - uncIn) + 5·outTok (Anthropic cache-aware API cost units)
 *
 * Also provides versioned published per-1M-token USD pricing (`MODEL_PRICING_USD_PER_M`)
 * and `computeApiCostUsd()` for reporting real cache-aware dollar costs alongside tokens.
 *
 * Usage: node bench/cost-model.js   — prints coefficients, R², leave-one-out MAPE.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { anonymizeProviderModelId } from "./agy-bench-helper.js";

export const PRICING_TABLE_VERSION = "2026-12";
export const FRONTIER_D_STANDARD_START_MS = Date.parse("2026-12-01T00:00:00Z");

/**
 * Published per-1M-token USD pricing rates (`$/1M` tokens, Nov/Dec 2026 list rates).
 *  - Frontier-A:  $3.00 in / $0.15 cache read (95% off) / $15.00 out+thinking
 *  - Frontier-B:  $1.50 in / $0.075 cache read (95% off) / $7.50 out+thinking
 *  - Frontier-D:  $2.00/$0.10/$10.00 through Nov 30, 2026; $4.00/$0.20/$20.00 Dec 1, 2026+
 *  - Claude 5.5:  1.25x 5m write, 2.0x 1h write, 0.05x cache read
 *  - Codex-Tier:  $2.50 in / $0.25 cache read (90% off) / $15.00 out+reasoning
 */
export const MODEL_PRICING_USD_PER_M = {
    "claude-opus-5-6": { uncachedInput: 4.0, cacheWrite: 5.0, cacheWrite1h: 8.0, cacheRead: 0.2, output: 20.0 },
    "claude-opus-5-5": { uncachedInput: 4.0, cacheWrite: 5.0, cacheWrite1h: 8.0, cacheRead: 0.2, output: 20.0 },
    "claude-sonnet-5-5": { uncachedInput: 2.0, cacheWrite: 2.5, cacheWrite1h: 4.0, cacheRead: 0.1, output: 10.0 },
    "frontier-a": { uncachedInput: 3.0, cacheWrite: 3.0, cacheRead: 0.15, output: 15.0 },
    "frontier-d": {
        uncachedInput: 4.0, cacheWrite: 4.0, cacheRead: 0.2, output: 20.0,
        introBeforeDec1: { uncachedInput: 2.0, cacheWrite: 2.0, cacheRead: 0.1, output: 10.0 },
    },
    "frontier-b": { uncachedInput: 1.5, cacheWrite: 1.5, cacheRead: 0.075, output: 7.5 },
    "frontier-c": { uncachedInput: 1.5, cacheWrite: 1.5, cacheRead: 0.075, output: 7.5 },
    "codex-tier": { uncachedInput: 2.5, cacheWrite: 2.5, cacheRead: 0.25, output: 15.0 },
};

/**
 * Auditable pricing table metadata with per-model provenance sources for result JSON stamping.
 */
export const MODEL_PRICING_METADATA = {
    version: PRICING_TABLE_VERSION,
    currency: "USD",
    unit: "per_1m_tokens",
    models: {
        "codex-tier": {
            ...MODEL_PRICING_USD_PER_M["codex-tier"],
            cacheReadDiscountPct: 90,
            thinkingBilledAsOutput: true,
            source: "Dec 2026 Codex-Tier list API rates ($2.50/M uncached in, $0.25/M cached read [90% off], $15.00/M output incl. reasoning)",
        },
        "frontier-a": {
            ...MODEL_PRICING_USD_PER_M["frontier-a"],
            cacheReadDiscountPct: 95,
            thinkingBilledAsOutput: true,
            source: "Dec 2026 Frontier-A list API rates ($3.00/M uncached in, $0.15/M cached read [95% off], $15.00/M output incl. thinking)",
        },
        "frontier-b": {
            ...MODEL_PRICING_USD_PER_M["frontier-b"],
            cacheReadDiscountPct: 95,
            thinkingBilledAsOutput: true,
            source: "Dec 2026 Frontier-B list API rates ($1.50/M uncached in, $0.075/M cached read [95% off], $7.50/M output incl. thinking)",
        },
        "frontier-c": {
            ...MODEL_PRICING_USD_PER_M["frontier-c"],
            cacheReadDiscountPct: 95,
            thinkingBilledAsOutput: true,
            source: "Dec 2026 Frontier-C list API rates ($1.50/M uncached in, $0.075/M cached read [95% off], $7.50/M output incl. thinking)",
        },
        "frontier-d": {
            ...MODEL_PRICING_USD_PER_M["frontier-d"],
            cacheReadDiscountPct: 95,
            thinkingBilledAsOutput: true,
            source: "Dec 2026 Frontier-D list API rates ($2.00/$0.10/$10.00 intro through 2026-11-30; $4.00/$0.20/$20.00 standard from 2026-12-01)",
        },
        "claude-opus-5-6": {
            ...MODEL_PRICING_USD_PER_M["claude-opus-5-6"],
            cacheReadDiscountPct: 95,
            thinkingBilledAsOutput: true,
            source: "https://platform.claude.com/docs/en/models/opus-5-6/overview (Dec 21, 2026: $4 in, $0.20 cache read, $5/$8 cache write, $20 out)",
        },
        "claude-opus-5-5": {
            ...MODEL_PRICING_USD_PER_M["claude-opus-5-5"],
            cacheReadDiscountPct: 95,
            thinkingBilledAsOutput: true,
            source: "Dec 2026 Anthropic Claude Opus 5.5 list API rates ($4.00/M uncached in, $5.00/M 5m cache write, $8.00/M 1h cache write, $0.20/M cached read, $20.00/M output)",
        },
        "claude-sonnet-5-5": {
            ...MODEL_PRICING_USD_PER_M["claude-sonnet-5-5"],
            cacheReadDiscountPct: 95,
            thinkingBilledAsOutput: true,
            source: "Dec 2026 Anthropic Claude Sonnet 5.5 list API rates ($2.00/M uncached in, $2.50/M 5m cache write, $4.00/M 1h cache write, $0.10/M cached read, $10.00/M output)",
        },
    },
};

function probeHostCliVersion(harness) {
    const bin = harness === "codex" ? "codex" : harness === "agy" ? "agy" : harness === "claude" ? "claude" : null;
    if (!bin) return null;
    try {
        const out = execFileSync(bin, ["--version"], { encoding: "utf8", timeout: 2000, stdio: ["ignore", "pipe", "pipe"] }).trim();
        return out.split(/\r?\n/)[0]?.trim() || null;
    } catch {
        return null;
    }
}

/**
 * Stamp reproducible provenance metadata onto every benchmark result JSON.
 */
export function collectBenchProvenance({
    suiteName = "unknown",
    split = "all",
    harness = null,
    model = null,
    repoRoot = resolve(import.meta.dirname, ".."),
    timestamp = new Date().toISOString(),
    hostCliVersion = undefined,
} = {}) {
    let gitSha = "unknown";
    let gitDirty = null;
    let plexerVersion = "unknown";
    try {
        gitSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repoRoot, encoding: "utf8", timeout: 2000, stdio: ["ignore", "pipe", "pipe"] }).trim() || "unknown";
    } catch { /* ignore */ }
    try {
        const st = execFileSync("git", ["status", "--porcelain"], { cwd: repoRoot, encoding: "utf8", timeout: 2000, stdio: ["ignore", "pipe", "pipe"] }).trim();
        gitDirty = st.length > 0;
    } catch { /* ignore */ }
    try {
        const pkg = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8"));
        if (pkg?.version) plexerVersion = String(pkg.version);
    } catch { /* ignore */ }

    const resolvedCli = hostCliVersion !== undefined ? hostCliVersion : probeHostCliVersion(harness);
    const resolvedPricing = model ? resolveModelPricing(model) : null;
    const modelMeta = resolvedPricing?.modelKey ? MODEL_PRICING_METADATA.models[resolvedPricing.modelKey] || null : null;

    return {
        gitSha,
        gitDirty,
        nodeVersion: process.version,
        plexerVersion,
        hostCliVersion: resolvedCli,
        pricingTableUsed: {
            version: PRICING_TABLE_VERSION,
            currency: MODEL_PRICING_METADATA.currency,
            unit: MODEL_PRICING_METADATA.unit,
            ...(resolvedPricing ? { modelKey: resolvedPricing.modelKey, rates: resolvedPricing, source: modelMeta?.source || null } : {}),
            table: MODEL_PRICING_METADATA.models,
        },
        timestamp,
        suiteName: String(suiteName),
        split: String(split),
    };
}

const roundUsd = (x) => Number((Number.isFinite(x) ? x : 0).toFixed(6));

/**
 * Resolve pricing entry for a model name or benchmark alias (date-aware for Frontier-D).
 */
export function resolveModelPricing(modelName = "claude-sonnet-5-5", timestampMs = Date.now()) {
    const raw = anonymizeProviderModelId(String(modelName || "").trim()).toLowerCase();
    const pick = (key, unknownModel = false) => {
        const base = MODEL_PRICING_USD_PER_M[key];
        if (base?.introBeforeDec1 && Number.isFinite(timestampMs) && timestampMs < FRONTIER_D_STANDARD_START_MS) {
            return { modelKey: key, ...base.introBeforeDec1, unknownModel };
        }
        return { modelKey: key, ...base, unknownModel };
    };
    if (!raw) return pick("claude-sonnet-5-5", true);
    if (MODEL_PRICING_USD_PER_M[raw]) return pick(raw, false);
    if (raw.includes("opus-5-6")) return pick("claude-opus-5-6", false);
    if (raw.includes("opus")) return pick("claude-opus-5-5", false);
    if (raw.includes("sonnet")) return pick("claude-sonnet-5-5", false);
    if (raw.includes("frontier-a")) return pick("frontier-a", false);
    if (raw.includes("frontier-d")) return pick("frontier-d", false);
    if (raw.includes("frontier-b") || raw.includes("h2")) return pick("frontier-b", false);
    if (raw.includes("frontier-c")) return pick("frontier-c", false);
    if (raw.includes("codex-tier") || raw.includes("gpt-6") || raw.includes("codex")) return pick("codex-tier", false);
    return pick("claude-sonnet-5-5", true);
}

function priceSliceUsd(metrics, modelName, timestampMs = Date.now()) {
    const pricing = resolveModelPricing(modelName, timestampMs);
    const hasExplicitSplit =
        typeof metrics?.cacheWriteTokens === "number" &&
        typeof metrics?.cacheReadTokens === "number";
    const legacyCacheSplit = !hasExplicitSplit;
    const uncached = Math.max(0, metrics?.uncachedInputTokens || 0);
    const cacheWrite1h = Math.max(0, metrics?.cacheWrite1hTokens || 0);
    const cacheWrite = hasExplicitSplit ? Math.max(0, metrics.cacheWriteTokens) : 0;
    const cacheRead = hasExplicitSplit
        ? Math.max(0, metrics.cacheReadTokens)
        : Math.max(0, metrics?.cachedInputTokens || 0);
    const output = Math.max(0, metrics?.totalModelOutputTokens || 0);
    const thinking = Math.min(output, Math.max(0, metrics?.thinkingTokens || 0));
    const visibleOut = Math.max(0, output - thinking);

    const inputUsd = (uncached * pricing.uncachedInput) / 1e6;
    const cacheWriteUsd =
        (cacheWrite * pricing.cacheWrite) / 1e6 +
        (cacheWrite1h * (pricing.cacheWrite1h ?? pricing.cacheWrite)) / 1e6;
    const cacheReadUsd = (cacheRead * pricing.cacheRead) / 1e6;
    const outputUsd = (output * pricing.output) / 1e6;
    const thinkingUsd = (thinking * pricing.output) / 1e6;
    const visibleOutputUsd = (visibleOut * pricing.output) / 1e6;
    return {
        modelKey: pricing.modelKey,
        inputUsd: roundUsd(inputUsd),
        cacheWriteUsd: roundUsd(cacheWriteUsd),
        cacheReadUsd: roundUsd(cacheReadUsd),
        outputUsd: roundUsd(outputUsd),
        thinkingUsd: roundUsd(thinkingUsd),
        visibleOutputUsd: roundUsd(visibleOutputUsd),
        totalUsd: roundUsd(inputUsd + cacheWriteUsd + cacheReadUsd + outputUsd),
        legacyCacheSplit,
    };
}

/**
 * Compute real cache-aware API cost (`$`) for an arm metrics object.
 * Uses `armMetrics.modelBreakdown` when multi-model (Orchestrator) breakdown is present.
 */
export function computeApiCostUsd(armMetrics, modelName = "claude-sonnet-5-5", opts = {}) {
    const timestampMs = typeof opts?.timestampMs === "number" ? opts.timestampMs : Date.now();
    if (!armMetrics) {
        return {
            totalUsd: 0,
            inputUsd: 0,
            cacheWriteUsd: 0,
            cacheReadUsd: 0,
            outputUsd: 0,
            thinkingUsd: 0,
            visibleOutputUsd: 0,
            pricingVersion: PRICING_TABLE_VERSION,
            legacyCacheSplit: true,
            byModel: {},
        };
    }

    const mb = armMetrics.modelBreakdown;
    if (mb && typeof mb === "object" && Object.keys(mb).length > 0) {
        let inputUsd = 0;
        let cacheWriteUsd = 0;
        let cacheReadUsd = 0;
        let outputUsd = 0;
        let thinkingUsd = 0;
        let visibleOutputUsd = 0;
        let legacyCacheSplit = false;
        const byModel = {};
        for (const [subModel, subMetrics] of Object.entries(mb)) {
            const part = priceSliceUsd(subMetrics, subModel, timestampMs);
            inputUsd += part.inputUsd;
            cacheWriteUsd += part.cacheWriteUsd;
            cacheReadUsd += part.cacheReadUsd;
            outputUsd += part.outputUsd;
            thinkingUsd += part.thinkingUsd;
            visibleOutputUsd += part.visibleOutputUsd;
            if (part.legacyCacheSplit) legacyCacheSplit = true;
            byModel[subModel] = part;
        }
        return {
            totalUsd: roundUsd(inputUsd + cacheWriteUsd + cacheReadUsd + outputUsd),
            inputUsd: roundUsd(inputUsd),
            cacheWriteUsd: roundUsd(cacheWriteUsd),
            cacheReadUsd: roundUsd(cacheReadUsd),
            outputUsd: roundUsd(outputUsd),
            thinkingUsd: roundUsd(thinkingUsd),
            visibleOutputUsd: roundUsd(visibleOutputUsd),
            pricingVersion: PRICING_TABLE_VERSION,
            legacyCacheSplit,
            byModel,
        };
    }

    const single = priceSliceUsd(armMetrics, modelName, timestampMs);
    return {
        totalUsd: single.totalUsd,
        inputUsd: single.inputUsd,
        cacheWriteUsd: single.cacheWriteUsd,
        cacheReadUsd: single.cacheReadUsd,
        outputUsd: single.outputUsd,
        thinkingUsd: single.thinkingUsd,
        visibleOutputUsd: single.visibleOutputUsd,
        pricingVersion: PRICING_TABLE_VERSION,
        legacyCacheSplit: single.legacyCacheSplit,
        byModel: { [single.modelKey]: single },
    };
}

export const RESULT_FILES = {
    opus: ["results-opus.json", "results-swebench-opus.json", "results-large-opus.json"],
    sonnet: ["results-sonnet.json", "results-swebench-sonnet.json", "results-large-sonnet.json"],
};

export const OPTIONAL_RESULT_FILES = {
    "frontier-a-xhigh": [
        "results-frontier-a-xhigh.json",
        "results-swebench-frontier-a-xhigh.json",
        "results-large-frontier-a-xhigh.json",
    ],
    "frontier-a-high": [
        "results-frontier-a-high.json",
        "results-swebench-frontier-a-high.json",
        "results-large-frontier-a-high.json",
    ],
    "frontier-a-medium": [
        "results-frontier-a-medium.json",
        "results-swebench-frontier-a-medium.json",
        "results-large-frontier-a-medium.json",
    ],
    "frontier-d-medium": [
        "results-frontier-d-medium.json",
        "results-swebench-frontier-d-medium.json",
        "results-large-frontier-d-medium.json",
    ],
    "frontier-b-medium": [
        "results-frontier-b-medium.json",
        "results-swebench-frontier-b-medium.json",
        "results-large-frontier-b-medium.json",
    ],
    "orch-frontier-a-b-high": [
        "results-orch-frontier-a-b-high.json",
        "results-swebench-orch-frontier-a-b-high.json",
        "results-large-orch-frontier-a-b-high.json",
    ],
    "orch-frontier-a-high-b-xhigh": [
        "results-orch-frontier-a-high-b-xhigh.json",
        "results-swebench-orch-frontier-a-high-b-xhigh.json",
        "results-large-orch-frontier-a-high-b-xhigh.json",
    ],
    "orch-frontier-a-b-xhigh": [
        "results-orch-frontier-a-b-xhigh.json",
        "results-swebench-orch-frontier-a-b-xhigh.json",
        "results-large-orch-frontier-a-b-xhigh.json",
    ],
};

export const V3_RESULT_FILES = {
    "orch-frontier-a-b-high": ["v3/results-v3-orch-frontier-a-b-high.json"],
    "frontier-a-high": ["v3/results-v3-frontier-a-high.json"],
    "frontier-c-high": ["v3/results-v3-frontier-c-high.json"],
    "frontier-b-high": ["v3/results-v3-frontier-b-high.json"],
    "frontier-a-xhigh": ["v3/results-v3-frontier-a-xhigh.json"],
};

export const V2_RESULT_FILES = {
    opus: ["results-v2-opus.json"],
    sonnet: ["results-v2-sonnet.json"],
    "frontier-a-xhigh": ["results-v2-frontier-a-xhigh.json"],
    "frontier-a-high": ["results-v2-frontier-a-high.json"],
    "frontier-a-medium": ["results-v2-frontier-a-medium.json"],
    "frontier-b-medium": ["results-v2-frontier-b-medium.json"],
    "orch-frontier-a-b-high": ["results-v2-orch-frontier-a-b-high.json"],
};

/** Ordinary least squares via normal equations (Gauss-Jordan). Returns coefficient array. */
export function ols(X, y, ridge = 1e-9) {
    if (!X?.length || !y?.length) return [];
    const n = X[0].length;
    const A = Array.from({ length: n }, () => Array(n + 1).fill(0));
    X.forEach((x, i) => {
        for (let j = 0; j < n; j++) {
            A[j][n] += x[j] * y[i];
            for (let k = 0; k < n; k++) A[j][k] += x[j] * x[k];
        }
    });
    for (let j = 0; j < n; j++) A[j][j] += ridge;
    for (let i = 0; i < n; i++) {
        let p = i;
        for (let r = i + 1; r < n; r++) if (Math.abs(A[r][i]) > Math.abs(A[p][i])) p = r;
        [A[i], A[p]] = [A[p], A[i]];
        const piv = A[i][i] || 1e-12;
        for (let k = i; k <= n; k++) A[i][k] /= piv;
        for (let r = 0; r < n; r++) {
            if (r === i) continue;
            const m = A[r][i];
            for (let k = i; k <= n; k++) A[r][k] -= m * A[i][k];
        }
    }
    return A.map((row) => row[n]);
}

export const dot = (c, x) => c.reduce((a, ci, i) => a + ci * x[i], 0);

/** R² and leave-one-out mean absolute percentage error of a linear fit. */
export function fitStats(X, y, ridge = 1e-9) {
    if (!X?.length || !y?.length) {
        return { c: [], r2: 0, looMape: 0 };
    }
    const c = ols(X, y, ridge);
    if (y.length === 1) {
        return { c, r2: 1, looMape: 0 };
    }
    const my = y.reduce((a, v) => a + v, 0) / y.length;
    const ssr = y.reduce((a, v, i) => a + (v - dot(c, X[i])) ** 2, 0);
    const sst = y.reduce((a, v) => a + (v - my) ** 2, 0);
    let ape = 0;
    for (let i = 0; i < y.length; i++) {
        const ci = ols(X.filter((_, k) => k !== i), y.filter((_, k) => k !== i), ridge);
        ape += Math.abs(dot(ci, X[i]) - y[i]) / Math.max(1, Math.abs(y[i]));
    }
    return { c, r2: sst > 0 ? 1 - ssr / sst : ssr === 0 ? 1 : 0, looMape: ape / y.length };
}

const WARM_PREFIX_TOKENS = {
    opus: 6583,
    sonnet: 6710,
};

const CLAUDE_DEFAULT_FAMILIES = new Set(Object.keys(RESULT_FILES));

function extractUsdBreakdown(x, family, fallbackUnc, fallbackCacheRead) {
    const metricInput = !x.modelBreakdown && x.uncachedInputTokens === undefined
        ? { ...x, uncachedInputTokens: fallbackUnc, cachedInputTokens: x.cachedInputTokens ?? fallbackCacheRead }
        : x;
    const apiCost = computeApiCostUsd(metricInput, family);
    let plannerUsd = 0;
    let executorUsd = 0;
    let plannerOut = 0;
    let executorOut = 0;
    let plannerUnc = 0;
    let executorUnc = 0;
    if (x.modelBreakdown && typeof x.modelBreakdown === "object") {
        for (const [subModel, sub] of Object.entries(x.modelBreakdown)) {
            const low = subModel.toLowerCase();
            const part = apiCost.byModel?.[subModel];
            if (low.includes("frontier-a")) {
                plannerUsd += part?.totalUsd ?? 0;
                plannerOut += sub?.totalModelOutputTokens || 0;
                plannerUnc += sub?.uncachedInputTokens || 0;
            } else if (low.includes("frontier-b") || low.includes("h2")) {
                executorUsd += part?.totalUsd ?? 0;
                executorOut += sub?.totalModelOutputTokens || 0;
                executorUnc += sub?.uncachedInputTokens || 0;
            }
        }
    }
    return {
        usd: apiCost.totalUsd,
        inputUsd: apiCost.inputUsd,
        cacheReadUsd: apiCost.cacheReadUsd + apiCost.cacheWriteUsd,
        outputUsd: apiCost.outputUsd,
        plannerUsd: roundUsd(plannerUsd),
        executorUsd: roundUsd(executorUsd),
        plannerOut,
        executorOut,
        plannerUnc,
        executorUnc,
    };
}

/**
 * Load per-task live rows: {family, suite, id, arm, turns, calls, out, ms, apiMs, cum, final, unc, cacheRead, cost, usd, plannerUsd, executorUsd, plannerOut, executorOut}.
 * `t0Tok` is filled in later by the caller (it is an offline quantity).
 * Default `opus`/`sonnet` rows stay strictly pinned to `RESULT_FILES` for `eval-fast.js` calibration,
 * while optional families (`frontier-a-medium`, `frontier-d-medium`, `frontier-b-medium`, `orch-frontier-a-b-high`, `orch-frontier-a-high-b-xhigh`, `orch-frontier-a-b-xhigh`) are loaded when present.
 */
export function loadRows(benchDir = import.meta.dirname, options = {}) {
    const { includeOptional = true, includeV2 = true, families = null } = options;
    const baseMap = includeOptional ? { ...RESULT_FILES, ...OPTIONAL_RESULT_FILES } : { ...RESULT_FILES };
    const fileMap = {};
    for (const [family, files] of Object.entries(baseMap)) {
        fileMap[family] = includeV2 && V2_RESULT_FILES[family]
            ? [...files, ...V2_RESULT_FILES[family]]
            : [...files];
    }
    if (includeV2) {
        for (const [family, files] of Object.entries(V2_RESULT_FILES)) {
            if (!fileMap[family]) fileMap[family] = [...files];
        }
    }
    const selectedFamilies = families ? new Set(families) : null;
    const rows = [];
    for (const [family, files] of Object.entries(fileMap)) {
        if (selectedFamilies && !selectedFamilies.has(family)) continue;
        const warmPrefix = WARM_PREFIX_TOKENS[family] ?? 6600;
        const isClaudeDefault = CLAUDE_DEFAULT_FAMILIES.has(family);
        for (const f of files) {
            const directPath = resolve(benchDir, f);
            const archivePath = resolve(benchDir, "archive", f);
            const p = existsSync(directPath) ? directPath : archivePath;
            if (!existsSync(p)) continue;
            const r = JSON.parse(readFileSync(p, "utf8"));
            for (const t of r.tasks ?? []) {
                for (const arm of ["cold", "plexer"]) {
                    const x = t[arm];
                    if (!x) continue;
                    const unc =
                        !isClaudeDefault && typeof x.uncachedInputTokens === "number" && x.uncachedInputTokens >= 0
                            ? x.uncachedInputTokens
                            : Math.max(0, x.finalContextTokens - warmPrefix + 2 * (x.turns + 1));
                    const cacheRead = Math.max(0, x.cumulativeInputTokens - unc);
                    const usdInfo = extractUsdBreakdown(x, family, unc, cacheRead);
                    const cost = isClaudeDefault
                        ? 1.25 * unc + 0.1 * cacheRead + 5 * x.totalModelOutputTokens
                        : usdInfo.usd * 1e6;
                    rows.push({
                        family,
                        suite: f.includes("results-v2-") ? "V2" : f.includes("swebench") ? "S" : f.includes("large") ? "L" : "T",
                        id: t.id,
                        arm,
                        turns: x.turns,
                        calls: x.calls,
                        out: x.totalModelOutputTokens,
                        ms: x.totalMs,
                        cum: x.cumulativeInputTokens,
                        final: x.finalContextTokens,
                        unc,
                        cacheRead,
                        cost,
                        usd: usdInfo.usd,
                        inputUsd: usdInfo.inputUsd,
                        cacheReadUsd: usdInfo.cacheReadUsd,
                        outputUsd: usdInfo.outputUsd,
                        plannerUsd: usdInfo.plannerUsd,
                        executorUsd: usdInfo.executorUsd,
                        plannerOut: usdInfo.plannerOut,
                        executorOut: usdInfo.executorOut,
                        plannerUnc: usdInfo.plannerUnc,
                        executorUnc: usdInfo.executorUnc,
                        score: x.score,
                    });
                }
            }
        }
    }
    return rows;
}

function calibrateEffectiveUsdRates(rows) {
    const family = rows[0]?.family ?? "";
    const plexerRows = rows.filter((r) => r.arm === "plexer");
    const sample = plexerRows.length ? plexerRows : rows;
    const sum = (k) => sample.reduce((a, r) => a + (r[k] || 0), 0);
    const totalUnc = sum("unc");
    const totalCr = sum("cacheRead");
    const totalOut = sum("out");
    const fallback = resolveModelPricing(family.includes("orch") ? "frontier-a" : family);
    return {
        unc: totalUnc > 0 ? (sum("inputUsd") * 1e6) / totalUnc : fallback.uncachedInput,
        cr: totalCr > 0 ? (sum("cacheReadUsd") * 1e6) / totalCr : fallback.cacheRead,
        out: totalOut > 0 ? (sum("outputUsd") * 1e6) / totalOut : fallback.output,
        isClaudeDefault: CLAUDE_DEFAULT_FAMILIES.has(family),
    };
}

function fitOutputModel(rows, t0Of) {
    const isClaudeDefault = CLAUDE_DEFAULT_FAMILIES.has(rows[0]?.family ?? "");
    const yOut = rows.map((r) => r.out);
    const t0Vals = rows.map((r) => t0Of(r));
    if (!isClaudeDefault && t0Vals.some((v) => v > 0)) {
        const X3 = rows.map((r, i) => [1, r.turns, t0Vals[i]]);
        const res = fitStats(X3, yOut, 1e-4);
        if (Number.isFinite(res.c[2]) && res.c[2] >= 0) {
            return res;
        }
    }
    const base = fitStats(rows.map((r) => [1, r.turns]), yOut);
    return { ...base, c: [base.c[0], base.c[1], 0] };
}

/** Fit the cost equations for one family. `t0Of(row)` supplies Turn-0 tokens. */
export function fitFamily(rows, t0Of = () => 0) {
    const wall = fitStats(rows.map((r) => [1, r.turns, r.out]), rows.map((r) => r.ms));
    const out = fitOutputModel(rows, t0Of);
    const baseCum = fitStats(
        rows.map((r) => [1, r.turns + 1]),
        rows.map((r) => r.cum - (r.turns + 1) * t0Of(r))
    );
    const cum = { ...baseCum, c: [baseCum.c[0], baseCum.c[1], 1] };
    const baseUnc = fitStats(
        rows.map((r) => [1, r.turns]),
        rows.map((r) => r.unc - t0Of(r))
    );
    const unc = { ...baseUnc, c: [baseUnc.c[0], baseUnc.c[1], 1] };
    const rates = calibrateEffectiveUsdRates(rows);
    return { wall, out, cum, unc, rates, n: rows.length };
}

/** Predict {wallMs, outTok, cumIn, uncIn, cost, usd} for a given turn count and Turn-0 token load. */
export function predict(model, turns, t0Tok = 0) {
    const outC = model.out.c.length >= 3 ? model.out.c : [model.out.c[0], model.out.c[1], 0];
    const outTok = Math.max(0, dot(outC, [1, turns, Math.max(0, t0Tok)]));
    const cumIn = Math.max(0, dot(model.cum.c, [1, turns + 1, (turns + 1) * t0Tok]));
    const uncIn = Math.max(0, dot(model.unc.c, [1, turns, t0Tok]));
    const cacheRead = Math.max(0, cumIn - uncIn);
    const r = model.rates;
    const usd = r
        ? (uncIn * r.unc + cacheRead * r.cr + outTok * r.out) / 1e6
        : (1.25 * uncIn + 0.1 * cacheRead + 5 * outTok) / 1e6;
    const cost = r && !r.isClaudeDefault
        ? usd * 1e6
        : 1.25 * uncIn + 0.1 * cacheRead + 5 * outTok;
    return {
        outTok,
        wallMs: Math.max(0, dot(model.wall.c, [1, turns, outTok])),
        cumIn,
        uncIn,
        cost,
        usd,
    };
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) {
    const rows = loadRows(import.meta.dirname, { includeOptional: true });
    for (const family of [...Object.keys(RESULT_FILES), ...Object.keys(OPTIONAL_RESULT_FILES)]) {
        const R = rows.filter((r) => r.family === family);
        if (!R.length) continue;
        const m = fitFamily(R);
        const f = (s) => `[${s.c.map((v) => v.toFixed(v > 100 ? 0 : 2)).join(", ")}] R²=${s.r2.toFixed(3)} LOO-MAPE=${(s.looMape * 100).toFixed(1)}%`;
        const coldUsd = R.filter((r) => r.arm === "cold").reduce((a, r) => a + r.usd, 0);
        const plexUsd = R.filter((r) => r.arm === "plexer").reduce((a, r) => a + r.usd, 0);
        console.log(`${family} (n=${m.n}) | cold=$${coldUsd.toFixed(3)} plexer=$${plexUsd.toFixed(3)} | rates=$[${m.rates.unc.toFixed(2)}, ${m.rates.cr.toFixed(2)}, ${m.rates.out.toFixed(2)}]/M`);
        console.log(`  wall_ms ~ 1, turns, outTok      ${f(m.wall)}`);
        console.log(`  outTok  ~ 1, turns, t0Tok       ${f(m.out)}`);
        console.log(`  cumIn   ~ 1, turns+1, (t+1)·t0  ${f(m.cum)}   (t0=0 here; eval-fast refits with offline t0)`);
        console.log(`  uncIn   ~ 1, turns, t0          ${f(m.unc)}   (t0=0 here; eval-fast refits with offline t0)`);
    }
}
