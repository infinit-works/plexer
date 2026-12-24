#!/usr/bin/env node
/**
 * Programmatically renders Plexer's 2-chart benchmark pair (transparent light + dark)
 * directly from canonical benchmark JSONs under `bench/v3/` and `bench/v3/ablations/`
 * (plus verified offline `$0` engine and health metrics):
 *   - `assets/chart-small.svg` & `assets/chart-small-dark.svg`
 *   - `bench/chart.svg` & `bench/chart-dark.svg`
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { relative, resolve } from "node:path";
import { computeApiCostUsd } from "./cost-model.js";
import { bootstrapPairedPctDeltaCI } from "./stats.js";

// ---- Borderless editorial layout geometry --------------------------------------
const W = 960;
const M_T = 24;
const M_L = 24;
const M_R = 24;
const GUTTER = 200;
const X0 = M_L + GUTTER; // 224
const X1 = W - M_R; // 936
const PLOT_W = X1 - X0; // 712

const MAX_REL = 2.5;
const TICKS = [1, 1.5, 2, 2.5];

const HERO_BAR_H = 22;
const HERO_GAP = 7;
const BAR_H = 14;
const BAR_GAP = 4;
const GROUP_PAD = 9;
const SUITE_HEAD = 30;

function oklchToHex(L, C, H) {
    const h = (H * Math.PI) / 180;
    const a = C * Math.cos(h);
    const b = C * Math.sin(h);

    const l_ = L + 0.3963377774 * a + 0.2158037573 * b;
    const m_ = L - 0.1055613458 * a - 0.0638541728 * b;
    const s_ = L - 0.0894841775 * a - 1.291485548 * b;
    const l = l_ ** 3;
    const m = m_ ** 3;
    const s = s_ ** 3;

    const r = +4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s;
    const g = -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s;
    const bl = -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s;

    const toSrgb = (u) => {
        const c = Math.max(0.0, Math.min(1.0, u));
        const v = c > 0.0031308 ? 1.055 * c ** (1 / 2.4) - 0.055 : 12.92 * c;
        return Math.round(Math.max(0.0, Math.min(1.0, v)) * 255)
            .toString(16)
            .padStart(2, "0")
            .toUpperCase();
    };
    return `#${toSrgb(r)}${toSrgb(g)}${toSrgb(bl)}`;
}

// Perceptual 5-stop OKLCH spectrum (0, 72, 144, 216, 288 deg; L=0.52 C=0.17 => >=4.7:1 contrast with #fff)
const SPECTRUM_HUES = [0, 72, 144, 216, 288];
const SPECTRUM = SPECTRUM_HUES.map((H) => oklchToHex(0.52, 0.17, H));
const [CRIMSON, OCHRE, EMERALD, CERULEAN, VIOLET] = SPECTRUM;

const MODEL_COLORS = {
    "frontier-a-high": CRIMSON,
    "codex-tier-high": "url(#hatch-cerulean)",
    "orch-frontier-a-c-high": OCHRE,
    "orch-frontier-a-b-high": OCHRE,
    "frontier-c-high": EMERALD,
    "frontier-b-high": EMERALD,
    "opus-5-5-high": CERULEAN,
    "sonnet-5-5-high": VIOLET,
};

function buildTheme(mode) {
    const isDark = mode === "dark";
    return {
        isDark,
        tt: isDark ? "#e6edf3" : "#11181c",
        tl: isDark ? "#c3cbd6" : "#3a4248",
        tm: isDark ? "#8b949e" : "#697177",
        grid: isDark ? "#21262d" : "#e6e9ed",
        gridKey: isDark ? "#3a434d" : "#c3cbd2",
        zebraFill: isDark ? "#ffffff" : "#11181c",
        zebraOpacity: isDark ? ".025" : ".022",
        cold: isDark ? "#484f58" : "#5e6771",
        spectrum: SPECTRUM,
        modelColors: MODEL_COLORS,
        crimson: CRIMSON,
        ochre: OCHRE,
        emerald: EMERALD,
        cerulean: CERULEAN,
        violet: VIOLET,
    };
}

const THEMES = {
    light: buildTheme("light"),
    dark: buildTheme("dark"),
};

function modelColor(modelKey, fallbackIdx = 0) {
    return MODEL_COLORS[modelKey] || SPECTRUM[fallbackIdx % SPECTRUM.length];
}

// Verified $0 offline gate metrics measured on this checkout (see bench/README.md Section 4)
const OFFLINE_ZERO_METRICS = {
    offlineGates: "17/17 PASS (eval:zero)",
    testsPass: "1,132/1,132 PASS",
    extractSuites: 38,
    extractF1: "1.000",
    healthPrecision: "100%",
    healthRecall: "100%",
    healthSloppyHits: "30/30",
    healthCleanScore: "100/100",
    healthDiffMs: "27ms",
    healthSelfScore: "88.2/100",
    healthSelfGrade: "B",
    healthSelfSec: "0.80s",
    healthDims: [
        { label: "Dead Code", score: 92.8, color: VIOLET, note: "unused exports & unreachable paths" },
        { label: "Duplication", score: 98.9, color: CRIMSON, note: "AST structural clone scan" },
        { label: "Architecture", score: 96.2, color: EMERALD, note: "cycle, fan-out & layer analysis" },
        { label: "AI Slop", score: 64.3, color: OCHRE, note: "100% P/R on 30/30 sloppy traps" },
        { label: "Integrity", score: 97.9, color: CERULEAN, note: "0 active critical/high · health:gate PASS" },
    ],
    refactorExact: "100% (14/14)",
    refactorColdCalls: 41,
    refactorPlexerCalls: 6,
    refactorColdTok: 3810,
    refactorPlexerTok: 953,
    shimP50Ms: "2.61ms",
    warmHookP95Ms: "10.7ms",
    scale25kAskP50Ms: "3.64ms",
    viz50kFilesMs: "1.68ms",
    viz50kSymsMs: "9.21ms",
    viz50kGzipRatio: 32.8,
    viz50kGzipPct: "-97.0%",
};

const PKG_VERSION = (() => {
    try {
        return JSON.parse(readFileSync(resolve(import.meta.dirname, "../package.json"), "utf8")).version || "4.0.0";
    } catch {
        return "4.0.0";
    }
})();

function esc(str) {
    return String(str)
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;");
}

function makeDefs(t) {
    const style =
        "<style>" +
        "text{font-family:'Inter','Segoe UI',system-ui,-apple-system,sans-serif;-webkit-font-smoothing:antialiased}" +
        ".mono{font-family:ui-monospace,'SF Mono',Menlo,Consolas,monospace}" +
        ".bg{fill:none}" +
        `.tt{fill:${t.tt}}.tm{fill:${t.tm}}.tl{fill:${t.tl}}.tw{fill:#ffffff}` +
        `.grid{stroke:${t.grid};stroke-width:1;stroke-dasharray:2 4}` +
        `.gridkey{stroke:${t.gridKey};stroke-width:1}` +
        `.zebra{fill:${t.zebraFill};opacity:${t.zebraOpacity}}` +
        ".b{font-weight:700}.b6{font-weight:600}.b8{font-weight:800}" +
        ".e{text-anchor:end}.m{text-anchor:middle}" +
        ".o9{opacity:1}.o7{opacity:.72}" +
        ".s83{font-size:8.3px}.s85{font-size:8.5px}.s93{font-size:9.3px}.s95{font-size:9.5px}" +
        ".s10{font-size:10px}.s11{font-size:11px}.s125{font-size:12.5px}.s13{font-size:13px}" +
        "</style>";
    const capGrad =
        '<linearGradient id="capgrad" x1="0" y1="0" x2="1" y2="0">' +
        '<stop offset="0" stop-color="#fff"/>' +
        '<stop offset="0.86" stop-color="#fff"/>' +
        '<stop offset="1" stop-color="#fff" stop-opacity="0.18"/>' +
        "</linearGradient>" +
        '<mask id="capfade" maskContentUnits="objectBoundingBox">' +
        '<rect width="1" height="1" fill="url(#capgrad)"/>' +
        "</mask>" +
        `<pattern id="hatch-cerulean" width="8" height="8" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">` +
        `<rect width="8" height="8" fill="${CERULEAN}"/>` +
        '<line x1="0" y1="0" x2="0" y2="8" stroke="rgba(255,255,255,0.28)" stroke-width="3"/>' +
        "</pattern>";
    return `<defs>${style}${capGrad}</defs>`;
}

function wrapSvg(body, h, theme, ariaLabel) {
    const t = THEMES[theme] || THEMES.light;
    return (
        `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${h}" viewBox="0 0 ${W} ${h}" role="img" aria-label="${esc(ariaLabel)}">` +
        makeDefs(t) +
        `<rect x="0" y="0" width="${W}" height="${h}" class="bg"/>` +
        body +
        "</svg>\n"
    );
}

function readJsonIfExists(dir, file) {
    const direct = resolve(dir, file);
    const archived = resolve(dir, "archive", file);
    const p = existsSync(direct) ? direct : archived;
    if (!existsSync(p)) return null;
    try {
        return JSON.parse(readFileSync(p, "utf8"));
    } catch {
        return null;
    }
}

function readJsonExact(p) {
    if (!existsSync(p)) return null;
    try {
        return JSON.parse(readFileSync(p, "utf8"));
    } catch {
        return null;
    }
}

function fmtTok(n) {
    if (n >= 1e6) return `${(n / 1e6).toFixed(2)}M tok`;
    if (n >= 1e3) return `${(n / 1e3).toFixed(1)}k tok`;
    return `${Math.round(n).toLocaleString("en-US")} tok`;
}

function fmtSec(ms) {
    const s = ms / 1000;
    return s >= 100 ? `${Math.round(s).toLocaleString("en-US")}s` : `${s.toFixed(1)}s`;
}

function fmtUsd(usd) {
    if (!(usd > 0)) return "$0.00";
    return usd < 0.01 ? `$${usd.toFixed(3)}` : `$${usd.toFixed(2)}`;
}

function fmtMult(v) {
    if (!(v > 0)) return "0×";
    if (v > 1.005 && v < 1.05) return `${v.toFixed(2)}×`;
    return v < 10 ? `${v.toFixed(1)}×` : `${Math.round(v)}×`;
}

function pctNum(base, val) {
    if (!(base > 0)) return 0;
    return ((val - base) / base) * 100;
}

function pctDelta(base, val, digits = 1) {
    if (!(base > 0)) return "0.0%";
    const d = pctNum(base, val);
    return `${d > 0 ? "+" : ""}${d.toFixed(digits)}%`;
}

function pctDeltaInt(base, val) {
    if (!(base > 0)) return "0%";
    const d = Math.round(pctNum(base, val));
    return `${d > 0 ? "+" : ""}${d}%`;
}

function fmtSigned(d, digits = 1) {
    return `${d > 0 ? "+" : ""}${d.toFixed(digits)}%`;
}

function rowApiCostUsd(row, arm, fallbackModel) {
    const x = row?.[arm];
    if (!x) return 0;
    if (typeof x.apiCostUsd === "number") return x.apiCostUsd;
    return computeApiCostUsd(x, row?._pricingModel || fallbackModel || "claude-sonnet-5-5").totalUsd;
}

function pctCiLabel(rows, fn) {
    if (!rows.length) return "";
    const coldVals = rows.map((r) => fn(r, "cold"));
    const plexerVals = rows.map((r) => fn(r, "plexer"));
    const ci = bootstrapPairedPctDeltaCI(coldVals, plexerVals, { iterations: 1000 });
    return `[${ci.ciLow >= 0 ? "+" : ""}${ci.ciLow.toFixed(0)}..${ci.ciHigh >= 0 ? "+" : ""}${ci.ciHigh.toFixed(0)}% CI]`;
}

function medianOf(nums) {
    if (!nums.length) return 0;
    const s = [...nums].sort((a, b) => a - b);
    const mid = Math.floor(s.length / 2);
    return s.length % 2 === 1 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

function computeTaskSpectrum(rows, valFn = (arm) => arm.apiCostUsd || 0) {
    const items = rows
        .map((r) => {
            const c = valFn(r.cold || {});
            const p = valFn(r.plexer || {});
            if (!(c > 0)) return null;
            return { id: r.id || r.taskId || "?", deltaPct: ((p - c) / c) * 100, relPct: (p / c) * 100 };
        })
        .filter(Boolean)
        .sort((a, b) => a.deltaPct - b.deltaPct);
    if (!items.length) return null;
    const best = items[0];
    const worst = items[items.length - 1];
    const medDelta = medianOf(items.map((x) => x.deltaPct));
    return {
        minDelta: best.deltaPct,
        maxDelta: worst.deltaPct,
        medianDelta: medDelta,
        minRel: best.relPct,
        maxRel: worst.relPct,
        medianRel: 100 + medDelta,
        bestId: best.id,
        worstId: worst.id,
    };
}

function listTrackedBenchFiles(benchDir) {
    try {
        const out = execFileSync("git", ["ls-files", "."], {
            cwd: benchDir,
            encoding: "utf8",
            timeout: 3000,
            stdio: ["ignore", "pipe", "pipe"],
        });
        return new Set(out.split(/\r?\n/).filter(Boolean).map((p) => p.replace(/\\/g, "/")));
    } catch {
        return null;
    }
}

function armInputCostUsd(arm, modelKey = undefined) {
    if (!arm) return 0;
    if (typeof arm.inputCostUsd === "number" && Number.isFinite(arm.inputCostUsd)) {
        return Math.max(0, arm.inputCostUsd);
    }
    if (typeof arm.visibleOutputUsd === "number" && typeof arm.thinkingUsd === "number") {
        return Math.max(0, (arm.apiCostUsd || 0) - arm.thinkingUsd - arm.visibleOutputUsd);
    }
    const resolvedModel = arm.model || arm.modelKey || modelKey || undefined;
    const hasTokens =
        (arm.uncachedInputTokens || 0) > 0 ||
        (arm.cacheWriteTokens || 0) > 0 ||
        (arm.cacheReadTokens || 0) > 0 ||
        (arm.cachedInputTokens || 0) > 0 ||
        (arm.modelBreakdown && Object.keys(arm.modelBreakdown).length > 0);
    if (hasTokens && resolvedModel) {
        const c = computeApiCostUsd(arm, resolvedModel);
        return Math.max(0, c.inputUsd + c.cacheWriteUsd + c.cacheReadUsd);
    }
    return Math.max(0, (arm.apiCostUsd || 0) - (arm.thinkingUsd || 0) - (arm.visibleOutputUsd || 0));
}

function describeTrialCounts(rows, fallbackTarget = 1) {
    const counts = rows.map((r) => {
        if (Array.isArray(r.trials) && r.trials.length > 0) return r.trials.length;
        if (typeof r.trialsCompleted === "number" && r.trialsCompleted > 0) return r.trialsCompleted;
        return fallbackTarget;
    });
    const hist = new Map();
    for (const c of counts) hist.set(c, (hist.get(c) || 0) + 1);
    const unique = [...hist.keys()].sort((a, b) => b - a);
    if (unique.length === 0) return { label: `N=${fallbackTarget}`, uniformN: fallbackTarget, isMixed: false };
    if (unique.length === 1) return { label: `N=${unique[0]}`, uniformN: unique[0], isMixed: false };
    return {
        label: unique.map((n) => `${hist.get(n)}×N=${n}`).join(", "),
        uniformN: null,
        isMixed: true,
    };
}

function summarizeTaskRows(rows, modelKey = undefined) {
    const coldUsd = rows.reduce((a, r) => a + (r.cold?.apiCostUsd || 0), 0);
    const plexerUsd = rows.reduce((a, r) => a + (r.plexer?.apiCostUsd || 0), 0);
    const coldInputUsd = rows.reduce((a, r) => a + armInputCostUsd(r.cold, r._pricingModel || modelKey), 0);
    const plexerInputUsd = rows.reduce((a, r) => a + armInputCostUsd(r.plexer, r._pricingModel || modelKey), 0);
    const coldWallMs = rows.reduce((a, r) => a + (r.cold?.totalMs || 0), 0);
    const plexerWallMs = rows.reduce((a, r) => a + (r.plexer?.totalMs || 0), 0);
    const coldCalls = Math.round(rows.reduce((a, r) => a + (r.cold?.calls || 0), 0));
    const plexerCalls = Math.round(rows.reduce((a, r) => a + (r.plexer?.calls || 0), 0));
    const coldCum = rows.reduce((a, r) => a + (r.cold?.cumulativeInputTokens || 0), 0);
    const plexerCum = rows.reduce((a, r) => a + (r.plexer?.cumulativeInputTokens || 0), 0);
    const coldPostT1 = rows.reduce((a, r) => a + (r.cold?.postTurn1UncachedTokens || 0), 0);
    const plexerPostT1 = rows.reduce((a, r) => a + (r.plexer?.postTurn1UncachedTokens || 0), 0);
    const coldOutTok = rows.reduce((a, r) => a + (r.cold?.totalModelOutputTokens || 0), 0);
    const plexerOutTok = rows.reduce((a, r) => a + (r.plexer?.totalModelOutputTokens || 0), 0);
    const coldPass = rows.filter((r) => r.cold?.passed).length;
    const plexerPass = rows.filter((r) => r.plexer?.passed).length;
    let w = 0;
    let t = 0;
    let l = 0;
    for (const r of rows) {
        const c = r.cold?.apiCostUsd || 0;
        const p = r.plexer?.apiCostUsd || 0;
        if (p < c) w++;
        else if (p > c) l++;
        else t++;
    }
    let sessionRuns = 0;
    for (const r of rows) {
        if (Array.isArray(r.trials) && r.trials.length > 0) sessionRuns += r.trials.length * 2;
        else sessionRuns += (r.trialsCompleted || 1) * 2;
    }
    const trialInfo = describeTrialCounts(rows, 1);
    const usdCi = rows.length >= 2
        ? bootstrapPairedPctDeltaCI(rows.map((r) => r.cold?.apiCostUsd || 0), rows.map((r) => r.plexer?.apiCostUsd || 0), { iterations: 1000 })
        : null;
    return {
        count: rows.length,
        sessionRuns,
        trialInfo,
        usdCi,
        coldUsd,
        plexerUsd,
        usdDeltaPct: pctNum(coldUsd, plexerUsd),
        usdRelPct: coldUsd > 0 ? (plexerUsd / coldUsd) * 100 : 100,
        coldInputUsd,
        plexerInputUsd,
        inputUsdDeltaPct: pctNum(coldInputUsd, plexerInputUsd),
        coldWallMs,
        plexerWallMs,
        wallDeltaPct: pctNum(coldWallMs, plexerWallMs),
        coldCalls,
        plexerCalls,
        callsDeltaPct: pctNum(coldCalls, plexerCalls),
        coldCum,
        plexerCum,
        cumDeltaPct: pctNum(coldCum, plexerCum),
        coldPostT1,
        plexerPostT1,
        postT1DeltaPct: pctNum(coldPostT1, plexerPostT1),
        coldOutTok,
        plexerOutTok,
        outTokDeltaPct: pctNum(coldOutTok, plexerOutTok),
        coldPass,
        plexerPass,
        wtl: t === 0 ? `${w}W/${l}L` : `${w}W/${t}T/${l}L`,
        spectrum: computeTaskSpectrum(rows, (arm) => arm.apiCostUsd || 0),
        cumSpectrum: computeTaskSpectrum(rows, (arm) => arm.cumulativeInputTokens || 0),
        wallSpectrum: computeTaskSpectrum(rows, (arm) => arm.totalMs || 0),
    };
}

function isStrictResolved(x) {
    if (!x) return 0;
    if (typeof x.resolved === "boolean") return x.resolved ? 1 : 0;
    if (typeof x.fileRecall === "number" && typeof x.symRecall === "number" && typeof x.tokenRecall === "number") {
        return x.fileRecall === 1 && x.symRecall >= 0.75 && (x.dockerPassed === true || x.tokenRecall >= 0.7) ? 1 : 0;
    }
    if (typeof x.fileRecall === "number") return x.fileRecall === 1 && (x.score ?? 0) >= 6 ? 1 : 0;
    return (x.score ?? 0) >= 7 ? 1 : 0;
}

const COMPACTION_SUITE = {
    title: "engine source compaction",
    sub: "ask --source tokens vs. raw target files across 6 repos (14,475 nodes · 29,088 edges · 100% Recall@1)",
    groups: [
        { label: "plexer", baseline: "1,181 tok", bars: [{ arm: "plexer", val: 1181, delta: "-95.9%", amount: "1,181 tok", extra: "14.0 ms ask --source" }, { arm: "cold", val: 28541, amount: "28,541 raw tok", extra: "1,973 nodes" }] },
        { label: "repo-a", baseline: "1,290 tok", bars: [{ arm: "plexer", val: 1290, delta: "-95.3%", amount: "1,290 tok", extra: "6.8 ms ask --source" }, { arm: "cold", val: 27441, amount: "27,441 raw tok", extra: "1,445 nodes" }] },
        { label: "repo-b", baseline: "1,234 tok", bars: [{ arm: "plexer", val: 1234, delta: "-91.8%", amount: "1,234 tok", extra: "20.6 ms ask --source" }, { arm: "cold", val: 15116, amount: "15,116 raw tok", extra: "3,614 nodes" }] },
        { label: "repo-c", baseline: "938 tok", bars: [{ arm: "plexer", val: 938, delta: "-91.3%", amount: "938 tok", extra: "11.6 ms ask --source" }, { arm: "cold", val: 10757, amount: "10,757 raw tok", extra: "2,926 nodes" }] },
        { label: "repo-d", baseline: "1,161 tok", bars: [{ arm: "plexer", val: 1161, delta: "-89.0%", amount: "1,161 tok", extra: "11.9 ms ask --source" }, { arm: "cold", val: 10574, amount: "10,574 raw tok", extra: "2,547 nodes" }] },
        { label: "repo-e", baseline: "1,346 tok", bars: [{ arm: "plexer", val: 1346, delta: "-74.6%", amount: "1,346 tok", extra: "10.5 ms ask --source" }, { arm: "cold", val: 5306, amount: "5,306 raw tok", extra: "1,970 nodes" }] },
    ],
};

export function buildBenchmarkData(benchDir = import.meta.dirname, opts = {}) {
    const strict = Boolean(opts.strict);
    const includeUntracked = Boolean(opts.includeUntracked);
    const tracked = listTrackedBenchFiles(benchDir);
    const warnings = [];
    const strictErrors = [];
    const cleanShas = new Set();
    let loadedLiveFiles = 0;
    let dirtyOrLegacyFiles = 0;
    const canRead = (absPath, label) => {
        if (!existsSync(absPath)) {
            return false;
        }
        const rel = relative(benchDir, absPath).replace(/\\/g, "/");
        if (tracked && !tracked.has(rel)) {
            if (strict) strictErrors.push(`untracked: ${label}`);
            if (!includeUntracked) {
                warnings.push(`skipped untracked: ${label}`);
                return false;
            }
        }
        return true;
    };
    const checkProvenance = (j, label) => {
        loadedLiveFiles += 1;
        if (!j?.provenance) {
            dirtyOrLegacyFiles += 1;
            warnings.push(`missing provenance: ${label}`);
            if (strict) strictErrors.push(`missing provenance: ${label}`);
            return "pre-v4.0.0";
        }
        if (j.provenance.gitDirty === true) {
            dirtyOrLegacyFiles += 1;
            warnings.push(`dirty provenance: ${label}`);
            if (strict) strictErrors.push(`dirty provenance (gitDirty=true): ${label}`);
            return "dirty";
        }
        if (typeof j.provenance.gitSha === "string" && j.provenance.gitSha.length >= 7) {
            cleanShas.add(j.provenance.gitSha.slice(0, 7));
        }
        return "clean";
    };
    const sum = (rows, arm, fn) => rows.reduce((a, r) => a + fn(r[arm]), 0);

    // ---- Legacy v2 Scale Ladder (used for archived reference & v2 fixture test compatibility) ----
    const V2_MODEL_ORDER = [
        "orch-frontier-a-b-high",
        "orch-frontier-a-high-b-xhigh",
        "orch-frontier-a-b-xhigh",
        "frontier-a-xhigh",
        "frontier-a-high",
        "frontier-a-medium",
        "frontier-d-medium",
        "frontier-b-medium",
        "opus",
        "sonnet",
    ];
    const V2_LABEL_MAP = {
        "orch-frontier-a-b-high": "orch-a+b-h",
        "orch-frontier-a-high-b-xhigh": "orch-a-h+b-xh",
        "orch-frontier-a-b-xhigh": "orch-a+b-xh",
        opus: "opus-5.5",
        sonnet: "sonnet-5.5",
    };
    const archiveDir = resolve(benchDir, "archive");
    const v2Files = [
        ...new Set([
            ...(existsSync(benchDir) ? readdirSync(benchDir).filter((f) => /^results-v2-.*\.json$/i.test(f)) : []),
            ...(existsSync(archiveDir) ? readdirSync(archiveDir).filter((f) => /^results-v2-.*\.json$/i.test(f)) : []),
        ]),
    ].sort();
    const v2Models = [];
    for (const file of v2Files) {
        const j = readJsonIfExists(benchDir, file);
        const modelKey = j?.model || file.replace(/^results-v2-|\.json$/gi, "");
        const rows = (j?.tasks || []).filter((t) => t.cold && t.plexer).map((t) => ({ ...t, _pricingModel: modelKey || "claude-sonnet-5-5" }));
        if (rows.length > 0) {
            v2Models.push({
                modelKey,
                label: V2_LABEL_MAP[modelKey] || modelKey,
                file,
                rows,
                trials: j?.trials || 1,
                useDocker: j?.useDocker !== false,
            });
        }
    }
    v2Models.sort((a, b) => {
        const ia = V2_MODEL_ORDER.indexOf(a.modelKey);
        const ib = V2_MODEL_ORDER.indexOf(b.modelKey);
        if (ia !== -1 && ib !== -1) return ia - ib;
        if (ia !== -1) return -1;
        if (ib !== -1) return 1;
        return a.label.localeCompare(b.label);
    });
    const v2AllRows = v2Models.flatMap((m) => m.rows);
    let v2Headline = null;
    let v2Detail = null;
    if (v2AllRows.length > 0) {
        const v2PlexerTok = sum(v2AllRows, "plexer", (x) => x.toolOutputTokens || 0);
        const v2ColdTok = sum(v2AllRows, "cold", (x) => x.toolOutputTokens || 0);
        const v2PlexerUsd = v2AllRows.reduce((a, r) => a + rowApiCostUsd(r, "plexer"), 0);
        const v2ColdUsd = v2AllRows.reduce((a, r) => a + rowApiCostUsd(r, "cold"), 0);
        const v2PlexerWall = sum(v2AllRows, "plexer", (x) => x.totalMs || x.searchMs || 0);
        const v2ColdWall = sum(v2AllRows, "cold", (x) => x.totalMs || x.searchMs || 0);
        const maxTrials = Math.max(...v2Models.map((m) => m.trials || 1));
        v2Headline = {
            title: "v2 Scale Ladder (Small → Mega)",
            sub: `De-leaked OSS suite (${v2AllRows.length} pairs · N=${maxTrials} trials)`,
            groups: [
                {
                    label: "tool output",
                    baseline: fmtTok(v2PlexerTok),
                    bars: [
                        { arm: "plexer", val: v2PlexerTok, delta: pctDelta(v2ColdTok, v2PlexerTok), amount: fmtTok(v2PlexerTok), extra: pctCiLabel(v2AllRows, (r, a) => r[a].toolOutputTokens || 0) },
                        { arm: "cold", val: v2ColdTok, amount: fmtTok(v2ColdTok), extra: `${v2AllRows.length} pairs` },
                    ],
                },
                {
                    label: "api cost ($)",
                    baseline: fmtUsd(v2PlexerUsd),
                    bars: [
                        { arm: "plexer", val: Math.max(0.001, v2PlexerUsd), delta: pctDelta(v2ColdUsd, v2PlexerUsd), amount: fmtUsd(v2PlexerUsd), extra: `wall ${fmtSec(v2PlexerWall)} (${pctDelta(v2ColdWall, v2PlexerWall)})` },
                        { arm: "cold", val: Math.max(0.001, v2ColdUsd), amount: fmtUsd(v2ColdUsd), extra: `wall ${fmtSec(v2ColdWall)}` },
                    ],
                },
            ],
        };
        v2Detail = {
            title: "v2 Scale Ladder per-model",
            sub: `Archived OSS reference (N=${maxTrials} medians)`,
            groups: v2Models.map((m) => {
                const pUsd = m.rows.reduce((a, r) => a + rowApiCostUsd(r, "plexer"), 0);
                const cUsd = m.rows.reduce((a, r) => a + rowApiCostUsd(r, "cold"), 0);
                const pWall = sum(m.rows, "plexer", (x) => x.totalMs || x.searchMs || 0);
                const cWall = sum(m.rows, "cold", (x) => x.totalMs || x.searchMs || 0);
                const pRes = sum(m.rows, "plexer", isStrictResolved);
                const cRes = sum(m.rows, "cold", isStrictResolved);
                return {
                    label: m.label,
                    coldUsd: cUsd,
                    plexerUsd: pUsd,
                    usdDeltaPct: pctNum(cUsd, pUsd),
                    usdRelPct: cUsd > 0 ? (pUsd / cUsd) * 100 : 100,
                    wallDeltaPct: pctNum(cWall, pWall),
                    resolved: `${cRes}/${m.rows.length}→${pRes}/${m.rows.length}`,
                    baseline: fmtUsd(pUsd),
                    bars: [
                        { arm: "plexer", val: Math.max(0.001, pUsd), delta: pctDelta(cUsd, pUsd), amount: fmtUsd(pUsd), extra: `wall ${fmtSec(pWall)} · ${pRes}/${m.rows.length}` },
                        { arm: "cold", val: Math.max(0.001, cUsd), amount: fmtUsd(cUsd), extra: `wall ${fmtSec(cWall)} · ${cRes}/${m.rows.length}` },
                    ],
                };
            }),
        };
    }

    // ---- Canonical Tracked Live Suites ----
    const V3_CANONICAL_SPECS = [
        { modelKey: "frontier-a-high", label: "frontier-a-high", shortName: "Frontier-A High", family: "frontier", files: ["results-v3-frontier-a-high.json"] },
        { modelKey: "codex-tier-high", label: "codex-tier-high", shortName: "Codex-Tier High", family: "codex", files: ["results-v3-codex-tier-high.json"] },
        { modelKey: "frontier-c-high", label: "frontier-c-high", shortName: "Frontier-C High", family: "frontier", files: ["results-v3-frontier-c-high.json"] },
        { modelKey: "frontier-b-high", label: "frontier-b-high", shortName: "Frontier-B High", family: "frontier", files: ["results-v3-frontier-b-high.json"] },
        { modelKey: "orch-frontier-a-c-high", label: "orch (A->C)", shortName: "Orchestrator (A->C)", family: "frontier", files: ["results-v3-orch-frontier-a-c-high.json"] },
        { modelKey: "orch-frontier-a-b-high", label: "orch (A->B)", shortName: "Orchestrator (A->B)", family: "frontier", files: ["results-v3-orch-frontier-a-b-high.json"] },
        { modelKey: "opus-5-5-high", label: "opus-5.5-high", shortName: "Claude Opus 5.5 High", family: "claude", files: ["results-v3-opus-5-5-high.json", "results-v3-opus-5-5.json", "results-v3-opus.json"] },
        { modelKey: "sonnet-5-5-high", label: "sonnet-5.5-high", shortName: "Claude Sonnet 5.5 High", family: "claude", files: ["results-v3-sonnet-5-5-high.json", "results-v3-sonnet-5-5.json", "results-v3-sonnet.json"] },
    ];
    const v3Dir = resolve(benchDir, "v3");
    const v3AblationsDir = resolve(v3Dir, "ablations");
    const v3Models = [];
    for (const spec of V3_CANONICAL_SPECS) {
        const matchedFile = spec.files.find((f) => canRead(resolve(v3Dir, f), `v3/${f}`));
        if (!matchedFile) continue;
        const j = readJsonExact(resolve(v3Dir, matchedFile));
        const provState = checkProvenance(j, `v3/${matchedFile}`);
        const rows = (j?.tasks || []).filter((t) => t.cold && t.plexer).map((r) => ({ ...r, _pricingModel: spec.modelKey }));
        if (rows.length > 0) {
            const st = summarizeTaskRows(rows, spec.modelKey);
            v3Models.push({
                ...spec,
                versionTag: `${provState} · ${st.trialInfo.label}`,
                provState,
                file: matchedFile,
                rows,
                trials: st.trialInfo.uniformN ?? j?.targetTrials ?? 1,
                stats: st,
                isFrontierA: spec.modelKey === "frontier-a-high",
                isFrontierAHigh: spec.modelKey === "frontier-a-high",
                isOrchHigh: spec.modelKey === "orch-frontier-a-c-high" || spec.modelKey === "orch-frontier-a-b-high",
            });
        }
    }

    const loadSubSuite = (prefix) => {
        const specs = [
            { modelKey: "frontier-a-high", shortName: "Frontier-A High", compactName: "Frontier-A High", file: `results-v3-${prefix}-frontier-a-high.json` },
            { modelKey: "codex-tier-high", shortName: "Codex-Tier High", compactName: "Codex-Tier High", file: `results-v3-${prefix}-codex-tier-high.json` },
            { modelKey: "frontier-c-high", shortName: "Frontier-C High", compactName: "Frontier-C High", file: `results-v3-${prefix}-frontier-c-high.json` },
            { modelKey: "frontier-b-high", shortName: "Frontier-B High", compactName: "Frontier-B High", file: `results-v3-${prefix}-frontier-b-high.json` },
            { modelKey: "opus-5-5-high", shortName: "Claude Opus 5.5 High", compactName: "Opus 5.5 High", file: `results-v3-${prefix}-opus-5-5-high.json` },
            { modelKey: "orch-frontier-a-c-high", shortName: "Orchestrator (A->C)", compactName: "Orchestrator", file: `results-v3-${prefix}-orch-frontier-a-c-high.json` },
            { modelKey: "orch-frontier-a-b-high", shortName: "Orchestrator (A->B)", compactName: "Orchestrator", file: `results-v3-${prefix}-orch-frontier-a-b-high.json` },
        ];
        const models = [];
        for (const s of specs) {
            const abP = resolve(v3AblationsDir, s.file);
            const dirP = resolve(v3Dir, s.file);
            const chosen = existsSync(abP) ? abP : dirP;
            const label = existsSync(abP) ? `v3/ablations/${s.file}` : `v3/${s.file}`;
            if (!canRead(chosen, label)) continue;
            const j = readJsonExact(chosen);
            const provState = checkProvenance(j, label);
            const rows = (j?.tasks || []).filter((t) => t.cold && t.plexer).map((r) => ({ ...r, _pricingModel: s.modelKey }));
            if (!rows.length) continue;
            const st = summarizeTaskRows(rows, s.modelKey);
            models.push({
                ...s,
                versionTag: `${provState} · ${st.trialInfo.label}`,
                provState,
                rows,
                trials: st.trialInfo.uniformN ?? j?.targetTrials ?? 1,
                stats: st,
                floorStats: rows.some((r) => r.group === "edge_floor") ? summarizeTaskRows(rows.filter((r) => r.group === "edge_floor"), s.modelKey) : null,
                peakStats: rows.some((r) => r.group === "edge_peak") ? summarizeTaskRows(rows.filter((r) => r.group === "edge_peak"), s.modelKey) : null,
            });
        }
        const allRows = models.flatMap((m) => m.rows);
        return {
            models,
            allRows,
            combined: allRows.length ? summarizeTaskRows(allRows) : null,
            floorCombined: allRows.some((r) => r.group === "edge_floor") ? summarizeTaskRows(allRows.filter((r) => r.group === "edge_floor")) : null,
            peakCombined: allRows.some((r) => r.group === "edge_peak") ? summarizeTaskRows(allRows.filter((r) => r.group === "edge_peak")) : null,
        };
    };

    const stressSuite = loadSubSuite("stress");
    const realisticSuite = loadSubSuite("realistic");
    const edgeSuite = loadSubSuite("edge");
    const peakSuite = loadSubSuite("peak");

    // Drift suite: count strict catch consistently (coupledUpdated && e2ePassed when present)
    const isStrictDriftCatch = (arm) => {
        if (!arm) return false;
        if (typeof arm.coupledUpdated === "boolean" && typeof arm.e2ePassed === "boolean") {
            return arm.coupledUpdated && arm.e2ePassed;
        }
        return Boolean(arm.passed);
    };
    const DRIFT_SPECS = [
        { modelKey: "frontier-a-high", shortName: "Frontier-A High", file: "results-drift-frontier-a-high.json" },
        { modelKey: "codex-tier-high", shortName: "Codex-Tier High", file: "results-drift-codex-tier-high.json" },
        { modelKey: "frontier-c-high", shortName: "Frontier-C High", file: "results-drift-frontier-c-high.json" },
        { modelKey: "frontier-b-high", shortName: "Frontier-B High", file: "results-drift-frontier-b-high.json" },
        { modelKey: "opus-5-5-high", shortName: "Claude Opus 5.5 High", file: "results-drift-opus-5-5-high.json" },
        { modelKey: "sonnet-5-5-high", shortName: "Claude Sonnet 5.5 High", file: "results-drift-sonnet-5-5-high.json" },
        { modelKey: "orch-frontier-a-c-high", shortName: "Orchestrator (A->C)", file: "results-drift-orch-frontier-a-c-high.json" },
        { modelKey: "orch-frontier-a-b-high", shortName: "Orchestrator (A->B)", file: "results-drift-orch-frontier-a-b-high.json" },
    ];
    const driftModels = [];
    for (const ds of DRIFT_SPECS) {
        const dp = resolve(v3Dir, ds.file);
        if (!canRead(dp, `v3/${ds.file}`)) continue;
        const j = readJsonExact(dp);
        if (!j?.summary?.overall) continue;
        const provState = checkProvenance(j, `v3/${ds.file}`);
        const ov = j.summary.overall;
        const pairs = j.pairs || [];
        const driftPairs = pairs.filter((p) => !p.negativeControl);
        const coldCatchCount = driftPairs.filter((p) => isStrictDriftCatch(p.cold)).length;
        const plexerCatchCount = driftPairs.filter((p) => isStrictDriftCatch(p.plexer)).length;
        const saves = driftPairs.filter((p) => !isStrictDriftCatch(p.cold) && isStrictDriftCatch(p.plexer)).length;
        const regressions = driftPairs.filter((p) => isStrictDriftCatch(p.cold) && !isStrictDriftCatch(p.plexer)).length;
        const driftCount = driftPairs.length;
        const coldCatchPct = (coldCatchCount / Math.max(1, driftCount)) * 100;
        const plexerCatchPct = (plexerCatchCount / Math.max(1, driftCount)) * 100;
        driftModels.push({
            ...ds,
            versionTag: `${provState} · ${pairs.length}p`,
            provState,
            pairCount: pairs.length,
            sessionRuns: pairs.length * 2,
            driftCount,
            coldCatchCount,
            plexerCatchCount,
            coldMissCount: driftCount - coldCatchCount,
            plexerMissCount: driftCount - plexerCatchCount,
            coldCatchPct,
            plexerCatchPct,
            coldMissPct: 100 - coldCatchPct,
            plexerMissPct: 100 - plexerCatchPct,
            deltaCatchPp: plexerCatchPct - coldCatchPct,
            saves,
            regressions,
            coldUnrelated: ov.falsePositiveNoise?.coldUnrelatedEdits ?? 0,
            plexerUnrelated: ov.falsePositiveNoise?.plexerUnrelatedEdits ?? 0,
            ncNoise: ov.falsePositiveNoise?.ncNudgeNoiseCount ?? 0,
            coldUsd: ov.apiCostUsd?.cold?.total ?? 0,
            plexerUsd: ov.apiCostUsd?.plexer?.total ?? 0,
            usdDeltaPct: ov.apiCostUsd?.deltaPct ?? 0,
            wallDeltaPct: ov.wallTimeMs?.deltaPct ?? 0,
        });
    }
    const driftCombined = driftModels.length
        ? (() => {
              const driftCount = driftModels.reduce((a, m) => a + m.driftCount, 0);
              const coldCatchCount = driftModels.reduce((a, m) => a + m.coldCatchCount, 0);
              const plexerCatchCount = driftModels.reduce((a, m) => a + m.plexerCatchCount, 0);
              const coldCatchPct = (coldCatchCount / Math.max(1, driftCount)) * 100;
              const plexerCatchPct = (plexerCatchCount / Math.max(1, driftCount)) * 100;
              const coldUsd = driftModels.reduce((a, m) => a + m.coldUsd, 0);
              const plexerUsd = driftModels.reduce((a, m) => a + m.plexerUsd, 0);
              return {
                  sessionRuns: driftModels.reduce((a, m) => a + m.sessionRuns, 0),
                  driftCount,
                  coldCatchCount,
                  plexerCatchCount,
                  coldMissCount: driftCount - coldCatchCount,
                  plexerMissCount: driftCount - plexerCatchCount,
                  coldCatchPct,
                  plexerCatchPct,
                  coldMissPct: 100 - coldCatchPct,
                  plexerMissPct: 100 - plexerCatchPct,
                  saves: driftModels.reduce((a, m) => a + m.saves, 0),
                  regressions: driftModels.reduce((a, m) => a + m.regressions, 0),
                  coldUnrelated: driftModels.reduce((a, m) => a + m.coldUnrelated, 0),
                  plexerUnrelated: driftModels.reduce((a, m) => a + m.plexerUnrelated, 0),
                  coldUsd,
                  plexerUsd,
                  usdDeltaPct: pctNum(coldUsd, plexerUsd),
              };
          })()
        : null;

    // Build backward-compatible headlineSuites / detailSuites for tests & consumers
    const v3AllRows = v3Models.flatMap((m) => m.rows);
    const hasV3 = v3AllRows.length > 0;
    let v3Headline = null;
    let v3ModelHeadline = null;
    let v3CategoryDetail = null;
    let v3StressAblationDetail = null;
    let mainCombined = null;
    let holdoutCombined = null;
    let negControlCombined = null;

    if (hasV3) {
        mainCombined = summarizeTaskRows(v3AllRows);
        holdoutCombined = summarizeTaskRows(v3AllRows.filter((r) => r.split === "holdout"));
        negControlCombined = summarizeTaskRows(v3AllRows.filter((r) => r.group === "negative_control"));

        v3Headline = {
            title: "v3 Multi-Model Suite",
            sub: `20 tasks (10 train + 10 locked holdout · ${mainCombined.trialInfo.label} · ${mainCombined.sessionRuns} live runs)`,
            groups: [
                {
                    label: "API cost ($)",
                    baseline: fmtUsd(mainCombined.plexerUsd),
                    bars: [
                        { arm: "plexer", val: mainCombined.plexerUsd, delta: fmtSigned(mainCombined.usdDeltaPct), amount: fmtUsd(mainCombined.plexerUsd), extra: `${mainCombined.plexerPass}/${mainCombined.count} pass` },
                        { arm: "cold", val: mainCombined.coldUsd, amount: fmtUsd(mainCombined.coldUsd), extra: `${v3Models.length} models` },
                    ],
                },
                {
                    label: "locked holdout ($)",
                    baseline: fmtUsd(holdoutCombined.plexerUsd),
                    bars: [
                        { arm: "plexer", val: holdoutCombined.plexerUsd, delta: fmtSigned(holdoutCombined.usdDeltaPct), amount: fmtUsd(holdoutCombined.plexerUsd), extra: "10 SHA-256 locked tasks" },
                        { arm: "cold", val: holdoutCombined.coldUsd, amount: fmtUsd(holdoutCombined.coldUsd), extra: `${holdoutCombined.count} pairs` },
                    ],
                },
                {
                    label: "wall time",
                    baseline: fmtSec(mainCombined.plexerWallMs),
                    bars: [
                        { arm: "plexer", val: mainCombined.plexerWallMs, delta: fmtSigned(mainCombined.wallDeltaPct), amount: fmtSec(mainCombined.plexerWallMs), extra: `${mainCombined.plexerCalls} calls (${pctDeltaInt(mainCombined.coldCalls, mainCombined.plexerCalls)})` },
                        { arm: "cold", val: mainCombined.coldWallMs, amount: fmtSec(mainCombined.coldWallMs), extra: `${mainCombined.coldCalls} calls` },
                    ],
                },
            ],
        };

        v3ModelHeadline = {
            title: "v3 per-model API cost ($)",
            sub: `Historical medians across 20 tasks (${mainCombined.trialInfo.label} · 2026-12 USD)`,
            groups: v3Models.map((m) => ({
                label: m.label,
                baseline: fmtUsd(m.stats.plexerUsd),
                bars: [
                    { arm: "plexer", val: m.stats.plexerUsd, delta: fmtSigned(m.stats.usdDeltaPct), amount: fmtUsd(m.stats.plexerUsd), extra: `${m.stats.plexerCalls} calls · wall ${fmtSec(m.stats.plexerWallMs)}` },
                    { arm: "cold", val: m.stats.coldUsd, amount: fmtUsd(m.stats.coldUsd), extra: `${m.stats.coldCalls} calls · wall ${fmtSec(m.stats.coldWallMs)}` },
                ],
            })),
        };

        const catSpecs = [
            { key: "procedural", label: "Procedural (P1-P6)" },
            { key: "obfuscated", label: "Obfuscated OSS (O1-O6)" },
            { key: "multiturn", label: "3-Turn Resume (M1-M4)" },
            { key: "negative_control", label: "Neg. Controls (NC1-NC4)" },
        ];
        v3CategoryDetail = {
            title: "v3 by task category",
            sub: `Zero pretraining exposure across ${v3Models.length} models (${mainCombined.count} task medians)`,
            groups: catSpecs
                .map((cs) => {
                    const sub = v3AllRows.filter((r) => r.group === cs.key);
                    if (!sub.length) return null;
                    const st = summarizeTaskRows(sub);
                    return {
                        key: cs.key,
                        label: cs.label,
                        stats: st,
                        baseline: fmtUsd(Math.min(st.plexerUsd, st.coldUsd)),
                        bars: [
                            { arm: "plexer", val: st.plexerUsd, delta: fmtSigned(st.usdDeltaPct), amount: fmtUsd(st.plexerUsd), extra: `${st.plexerCalls} calls` },
                            { arm: "cold", val: st.coldUsd, amount: fmtUsd(st.coldUsd), extra: `${st.coldCalls} calls` },
                        ],
                    };
                })
                .filter(Boolean),
        };

        if (stressSuite.models.length > 0) {
            v3StressAblationDetail = {
                title: "v3 stress & middleware ablations",
                sub: "Excluded from canonical 20-task headline aggregate (bench/v3/ablations/)",
                groups: stressSuite.models.map((m) => ({
                    label: `${m.modelKey} stress`,
                    baseline: fmtUsd(m.stats.plexerUsd),
                    bars: [
                        { arm: "plexer", val: m.stats.plexerUsd, delta: fmtSigned(m.stats.usdDeltaPct), amount: fmtUsd(m.stats.plexerUsd), extra: `${m.stats.plexerCalls} calls` },
                        { arm: "cold", val: m.stats.coldUsd, amount: fmtUsd(m.stats.coldUsd), extra: `${m.stats.coldCalls} calls` },
                    ],
                })),
            };
        }
    }

    // Value Pillars suite (anonymized; tracked JSONs only unless --include-untracked)
    const PILLARS_SPECS = [
        { modelKey: "frontier-a-high", shortName: "Frontier-A High", compactName: "Frontier-A High", file: "results-pillars-frontier-a-high.json" },
        { modelKey: "codex-tier-high", shortName: "Codex-Tier High", compactName: "Codex-Tier High", file: "results-pillars-codex-tier-high.json" },
        { modelKey: "frontier-c-high", shortName: "Frontier-C High", compactName: "Frontier-C High", file: "results-pillars-frontier-c-high.json" },
        { modelKey: "frontier-b-high", shortName: "Frontier-B High", compactName: "Frontier-B High", file: "results-pillars-frontier-b-high.json" },
    ];
    const pillarsModels = [];
    for (const ps of PILLARS_SPECS) {
        const pp = resolve(v3Dir, ps.file);
        if (!canRead(pp, `v3/${ps.file}`)) continue;
        const j = readJsonExact(pp);
        const provState = checkProvenance(j, `v3/${ps.file}`);
        const pairs = (j?.pairs || []).filter((p) => p.cold && p.plexer);
        if (!pairs.length) continue;
        const rows = pairs.map((p) => ({
            id: p.taskId || p.id,
            group: p.pillar || "pillars",
            holdout: p.split === "holdout",
            trialsCompleted: 1,
            _pricingModel: ps.modelKey,
            cold: { ...p.cold, totalMs: p.cold.wallTimeMs ?? p.cold.totalMs ?? 0, resolved: p.cold.passed },
            plexer: { ...p.plexer, totalMs: p.plexer.wallTimeMs ?? p.plexer.totalMs ?? 0, resolved: p.plexer.passed },
        }));
        const st = summarizeTaskRows(rows, ps.modelKey);
        pillarsModels.push({
            ...ps,
            versionTag: `${provState} · N=1`,
            provState,
            rows,
            trials: 1,
            stats: st,
        });
    }
    const pillarsAllRows = pillarsModels.flatMap((m) => m.rows);
    const pillarsSuite = {
        models: pillarsModels,
        allRows: pillarsAllRows,
        combined: pillarsAllRows.length ? summarizeTaskRows(pillarsAllRows) : null,
    };

    if (strict && loadedLiveFiles === 0) {
        strictErrors.push("no tracked live benchmark JSONs loaded");
    }
    if (strict && strictErrors.length > 0) {
        throw new Error(`Strict benchmark chart validation failed (${strictErrors.length} issues):\n  - ${strictErrors.join("\n  - ")}`);
    }
    const allClean = loadedLiveFiles > 0 && dirtyOrLegacyFiles === 0;
    const cleanSha = cleanShas.size === 1 ? [...cleanShas][0] : cleanShas.size > 1 ? `${[...cleanShas][0]}+` : null;

    const totalLiveSessions =
        (mainCombined?.sessionRuns || 0) +
        (stressSuite.combined?.sessionRuns || 0) +
        (realisticSuite.combined?.sessionRuns || 0) +
        (edgeSuite.combined?.sessionRuns || 0) +
        (peakSuite.combined?.sessionRuns || 0) +
        (pillarsSuite.combined?.sessionRuns || 0) +
        (driftCombined?.sessionRuns || 0);
    const suiteCount = [
        mainCombined,
        stressSuite.combined,
        realisticSuite.combined,
        edgeSuite.combined,
        peakSuite.combined,
        pillarsSuite.combined,
        driftCombined,
    ].filter(Boolean).length;

    const headlineSuites = hasV3 ? [v3Headline, v3ModelHeadline] : [...(v2Headline ? [v2Headline] : [])];
    const detailSuites = hasV3
        ? [v3CategoryDetail, ...(v3StressAblationDetail ? [v3StressAblationDetail] : []), ...(v2Detail ? [v2Detail] : []), COMPACTION_SUITE]
        : [...(v2Detail ? [v2Detail] : []), COMPACTION_SUITE];

    const maxTrials = hasV3
        ? Math.max(1, ...v3Models.map((m) => m.trials || 1))
        : Math.max(1, ...v2Models.map((m) => m.trials || 1));
    const trialBadge = hasV3
        ? mainCombined?.usdCi && maxTrials >= 2
            ? `${mainCombined?.trialInfo?.label || `N=${maxTrials}`} · 95% CI`
            : `${mainCombined?.trialInfo?.label || `N=${maxTrials}`} (unreplicated)`
        : maxTrials >= 2
          ? `N=${maxTrials} · 95% CI`
          : "N=1 (unreplicated)";
    return {
        hasV3,
        warnings,
        strictErrors,
        headlineSuites,
        detailSuites,
        v2Models,
        v2Detail,
        v3Models,
        mainCombined,
        holdoutCombined,
        negControlCombined,
        v3CategoryDetail,
        stressSuite,
        realisticSuite,
        edgeSuite,
        peakSuite,
        pillarsSuite,
        driftModels,
        driftCombined,
        totalLiveSessions,
        suiteCount,
        maxTrials,
        allClean,
        cleanSha,
        trialBadge,
        verificationBadge: hasV3 || v2Models.some((m) => m.useDocker) ? "exec-verified" : "rubric",
    };
}

// ---- Borderless editorial drawing primitives -----------------------------------

function xrel(v) {
    return X0 + (Math.min(Math.max(v, 0), MAX_REL) / MAX_REL) * PLOT_W;
}

function makeCanvas() {
    return { front: [], behind: [], groupIndex: 0 };
}

function renderGrid(axisTop, gridBottom) {
    const out = [];
    for (const tick of TICKS) {
        const x = xrel(tick).toFixed(1);
        const cls = tick === 1 ? "gridkey" : "grid";
        out.push(`<line x1="${x}" y1="${axisTop.toFixed(1)}" x2="${x}" y2="${gridBottom.toFixed(1)}" class="${cls}"/>`);
    }
    return out.join("");
}

function drawHeader(canvas, title, subtitle, axisCaption = "relative to best arm (shorter is better)") {
    canvas.front.push(`<text x="${M_L}" y="${M_T + 22}" class="tt b8" font-size="23" letter-spacing="-0.4">${esc(title)}</text>`);
    canvas.front.push(`<text x="${M_L}" y="${M_T + 44}" class="tm s125">${esc(subtitle)}</text>`);
    const tickY = M_T + 68;
    canvas.front.push(`<text x="${X0 - 12}" y="${tickY}" class="tm e s95">${esc(axisCaption)}</text>`);
    for (const tick of TICKS) {
        const label = Number.isInteger(tick) ? `${tick}×` : `${tick.toFixed(1)}×`;
        canvas.front.push(`<text x="${xrel(tick).toFixed(1)}" y="${tickY}" class="tm m s95">${label}</text>`);
    }
    return tickY + 6;
}

function drawBarRect(canvas, by, color, rel, h = BAR_H, rx = 3) {
    const capped = rel > MAX_REL;
    const w = Math.max(0, xrel(rel) - X0);
    const maskAttr = capped ? ' mask="url(#capfade)"' : "";
    canvas.front.push(`<rect x="${X0}" y="${by.toFixed(1)}" width="${w.toFixed(1)}" height="${h}" rx="${rx}" fill="${color}"${maskAttr}/>`);
    return { w, capped };
}

function drawHero(canvas, t, axisTop, geoCold, rightMeta, versionSuffix = "4.0") {
    let y = axisTop + 18;
    canvas.front.push(`<text x="${M_L}" y="${y}" class="tl b s11" letter-spacing="0.5">OVERALL · GEOMETRIC MEAN</text>`);
    canvas.front.push(`<text x="${X1}" y="${y}" class="tm e s10">${esc(rightMeta)}</text>`);
    y += 12;

    const rows = [
        { name: "@plexer/cli", tag: versionSuffix, rel: 1.0, color: t.crimson },
        { name: "cold baseline", tag: "no index", rel: geoCold, color: t.cold },
    ];
    for (const row of rows) {
        const cy = y + HERO_BAR_H / 2 + 4.5;
        canvas.front.push(
            `<text x="${X0 - 12}" y="${cy.toFixed(1)}" class="tt b e s125">${esc(row.name)}` +
                `<tspan class="tm" font-weight="400" font-size="9.5" dx="5">${esc(row.tag)}</tspan></text>`,
        );
        const { w } = drawBarRect(canvas, y, row.color, row.rel, HERO_BAR_H, 4);
        const label = `${row.rel.toFixed(2)}×`;
        if (w > 20 + 7.2 * label.length) {
            canvas.front.push(`<text x="${X0 + 10}" y="${cy.toFixed(1)}" class="tw b s125">${label}</text>`);
        } else {
            canvas.front.push(`<text x="${(X0 + w + 8).toFixed(1)}" y="${cy.toFixed(1)}" class="tt b s125">${label}</text>`);
        }
        y += HERO_BAR_H + HERO_GAP;
    }
    return y;
}

function drawSectionHead(canvas, y, title, sub = "") {
    const ty = y + 17;
    const subSpan = sub ? `<tspan class="tm s95" font-weight="400" dx="8">${esc(sub)}</tspan>` : "";
    canvas.front.push(`<text x="${M_L}" y="${ty.toFixed(1)}" class="tt b s13">${esc(title)}${subSpan}</text>`);
    return y + SUITE_HEAD;
}

function drawGroupHead(canvas, y, nBars, label, subLabel = "", versionTag = "") {
    const gh = nBars * BAR_H + (nBars - 1) * BAR_GAP;
    if (canvas.groupIndex % 2 === 1) {
        canvas.behind.push(
            `<rect x="${M_L}" y="${(y - 3).toFixed(1)}" width="${X1 - M_L}" height="${(gh + 6).toFixed(1)}" rx="3" class="zebra"/>`,
        );
    }
    canvas.groupIndex += 1;

    const mid = y + gh / 2;
    const shortVer = versionTag ? versionTag.replace(/pre-v4\.0\.0/g, "pre-v4") : "";
    const combinedSub = [subLabel, shortVer].filter(Boolean).join(" · ");
    if (combinedSub) {
        canvas.front.push(`<text x="${X0 - 12}" y="${(mid - 1).toFixed(1)}" class="tt b6 e s11">${esc(label)}</text>`);
        canvas.front.push(`<text x="${X0 - 12}" y="${(mid + 10.5).toFixed(1)}" class="tm mono e s83">${esc(combinedSub)}</text>`);
    } else {
        canvas.front.push(`<text x="${X0 - 12}" y="${(mid + 4).toFixed(1)}" class="tt b6 e s11">${esc(label)}</text>`);
    }
    return gh;
}

function drawBarLabel(canvas, by, w, capped, primary, detail = "") {
    const ty = by + BAR_H - 3.6;
    const estPrimary = primary.length * 5.55;
    const estDetail = detail.length * 4.85;
    const safeCapW = PLOT_W * 0.84 - 14; // keep text left of the 86% capfade zone

    // Case 1: Capped bar (> MAX_REL with capfade) -> render both inside left of fade zone
    if (capped) {
        let shownDetail = detail;
        if (detail && estPrimary + 8 + estDetail > safeCapW) {
            const availChars = Math.max(0, Math.floor((safeCapW - estPrimary - 14) / 4.85));
            shownDetail = availChars > 6 ? `${detail.slice(0, availChars - 1)}…` : "";
        }
        const detailSpan = shownDetail ? `<tspan class="o9 s85" font-weight="400" dx="6">${esc(shownDetail)}</tspan>` : "";
        canvas.front.push(`<text x="${X0 + 8}" y="${ty.toFixed(1)}" class="tw s93"><tspan class="b">${esc(primary)}</tspan>${detailSpan}</text>`);
        return;
    }

    // Case 2: Primary fits cleanly inside the bar
    if (w >= 16 + estPrimary) {
        const rightX = X0 + w + 7;
        if (!detail) {
            canvas.front.push(`<text x="${X0 + 8}" y="${ty.toFixed(1)}" class="tw b s93">${esc(primary)}</text>`);
            return;
        }
        if (rightX + estDetail <= X1 - 2) {
            canvas.front.push(`<text x="${X0 + 8}" y="${ty.toFixed(1)}" class="tw b s93">${esc(primary)}</text>`);
            canvas.front.push(`<text x="${rightX.toFixed(1)}" y="${ty.toFixed(1)}" class="tm s85">${esc(detail)}</text>`);
            return;
        }
        // Secondary would clip past X1 -> move both inside if bar is wide enough
        let shownDetail = detail;
        const innerAvail = w - 16;
        if (estPrimary + 8 + estDetail > innerAvail) {
            const availChars = Math.max(0, Math.floor((innerAvail - estPrimary - 14) / 4.85));
            shownDetail = availChars > 6 ? `${detail.slice(0, availChars - 1)}…` : "";
        }
        const detailSpan = shownDetail ? `<tspan class="o9 s85" font-weight="400" dx="6">${esc(shownDetail)}</tspan>` : "";
        canvas.front.push(`<text x="${X0 + 8}" y="${ty.toFixed(1)}" class="tw s93"><tspan class="b">${esc(primary)}</tspan>${detailSpan}</text>`);
        return;
    }

    // Case 3: Short / zero-cap bar -> render both outside to the right
    const outX = X0 + Math.max(w, 4) + 7;
    const detailSpan = detail ? `<tspan class="tm s85" font-weight="400" dx="6">${esc(detail)}</tspan>` : "";
    canvas.front.push(`<text x="${outX.toFixed(1)}" y="${ty.toFixed(1)}" class="tt s93"><tspan class="b">${esc(primary)}</tspan>${detailSpan}</text>`);
}

function drawPairedGroup(canvas, t, y, group) {
    const bars = group.bars || [];
    if (!bars.length) return y;

    const gh = drawGroupHead(canvas, y, bars.length, group.label, group.baseline || "", group.versionTag || "");
    const posVals = bars.map((b) => b.val).filter((v) => v > 0);
    const best = group.normBase ?? (posVals.length ? Math.min(...posVals) : 1);

    let by = y;
    for (const bar of bars) {
        const fill = bar.arm === "plexer" ? group.color || t.crimson : t.cold;
        if (bar.zeroCap || !(bar.val > 0)) {
            canvas.front.push(`<rect x="${X0}" y="${by.toFixed(1)}" width="4" height="${BAR_H}" rx="2" fill="${fill}"/>`);
            const primary = bar.primary || `${bar.arm} 0%`;
            drawBarLabel(canvas, by, 4, false, primary, bar.detail || "");
        } else {
            const rel = bar.relOverride ?? bar.val / Math.max(best, 1e-9);
            const { w, capped } = drawBarRect(canvas, by, fill, rel, BAR_H, 3);
            const multStr = bar.hideMult ? "" : fmtMult(rel);
            const primary =
                bar.primary ||
                (bar.delta ? `${bar.arm} ${multStr} (${bar.delta})`.trim() : `${bar.arm} ${multStr}`.trim());
            drawBarLabel(canvas, by, w, capped, primary, bar.detail || "");
        }
        by += BAR_H + BAR_GAP;
    }
    return y + gh + GROUP_PAD;
}

function drawHealthScoreSection(canvas, y) {
    const m = OFFLINE_ZERO_METRICS;
    y += 8;
    y = drawSectionHead(
        canvas,
        y,
        "5-dimension health self-scan",
        `0..100 objective score (longer = healthier) · ${m.healthSelfScore} (${m.healthSelfGrade}) in ${m.healthSelfSec} · 1 waived · ${m.healthPrecision} P/R · ${m.healthDiffMs} diff check`,
    );

    // Mini 0..100 scale tick header aligned to the health bars
    y += 9;
    const tickY = y - 2;
    for (const pct of [0, 50, 100]) {
        const gx = (X0 + (pct / 100) * PLOT_W).toFixed(1);
        const anchor = pct === 0 ? "" : pct === 100 ? " e" : " m";
        canvas.front.push(`<text x="${gx}" y="${tickY.toFixed(1)}" class="tm s85${anchor}">${pct}</text>`);
    }
    y += 6;

    const sectionTop = y - 2;
    const dims = m.healthDims;
    const rowH = BAR_H + 6;
    const totalH = dims.length * rowH - 6;
    for (const pct of [50, 100]) {
        const gx = (X0 + (pct / 100) * PLOT_W).toFixed(1);
        canvas.behind.push(
            `<line x1="${gx}" y1="${sectionTop.toFixed(1)}" x2="${gx}" y2="${(sectionTop + totalH + 4).toFixed(1)}" class="${pct === 100 ? "gridkey" : "grid"}"/>`,
        );
    }

    for (const d of dims) {
        const gh = drawGroupHead(canvas, y, 1, d.label, "");
        const w = (Math.max(0, Math.min(100, d.score)) / 100) * PLOT_W;
        const barW = d.score > 0 ? w : 3;
        canvas.front.push(`<rect x="${X0}" y="${y.toFixed(1)}" width="${barW.toFixed(1)}" height="${BAR_H}" rx="3" fill="${d.color}"/>`);
        const ty = y + BAR_H - 3.6;
        const primary = `${d.score.toFixed(1)} / 100`;
        const estLabel = primary.length * 5.8 + d.note.length * 4.9 + 24;
        if (w >= estLabel) {
            canvas.front.push(
                `<text x="${X0 + 8}" y="${ty.toFixed(1)}" class="tw s93"><tspan class="b">${esc(primary)}</tspan>` +
                    `<tspan class="o9 s85" font-weight="400" dx="6">${esc(d.note)}</tspan></text>`,
            );
        } else {
            canvas.front.push(
                `<text x="${(X0 + barW + 8).toFixed(1)}" y="${ty.toFixed(1)}" class="tt s93"><tspan class="b">${esc(primary)}</tspan>` +
                    `<tspan class="tm s85" font-weight="400" dx="6">${esc(d.note)}</tspan></text>`,
            );
        }
        y += gh + 6;
    }
    return y + 4;
}

function renderFooter(totalH, lines) {
    const out = [];
    const base = totalH - 11 - (lines.length - 1) * 14;
    for (let i = 0; i < lines.length; i++) {
        out.push(`<text x="${M_L}" y="${base + i * 14}" class="tm s95">${esc(lines[i])}</text>`);
    }
    return out.join("");
}

// ---- Shared Headline Data Builders ---------------------------------------------

function computeHeadlineMetrics(data) {
    const main = data.mainCombined;
    const holdout = data.holdoutCombined;
    const drift = data.driftCombined;
    const stress = data.stressSuite?.combined;
    const peak = data.peakSuite?.combined;
    const edgeFloor = data.edgeSuite?.floorCombined;
    const nc = data.negControlCombined;
    const obfGroup = data.v3CategoryDetail?.groups?.find((g) => g.key === "obfuscated");
    const obf = obfGroup?.stats;

    const driftMissRatio = drift ? drift.coldMissPct / Math.max(0.5, drift.plexerMissPct) : null;
    const costRatio = main ? main.coldUsd / Math.max(1e-6, main.plexerUsd) : 1;
    const inputCostRatio = main ? main.coldInputUsd / Math.max(1e-6, main.plexerInputUsd) : 1;
    const cumTokRatio = main ? main.coldCum / Math.max(1, main.plexerCum) : 1;
    const wallRatio = main ? main.coldWallMs / Math.max(1e-6, main.plexerWallMs) : 1;
    const callsRatio = main ? main.coldCalls / Math.max(1e-6, main.plexerCalls) : 1;

    // Non-redundant hero geometric mean (cost, wall time, tool calls, drift miss rate) — no triple-weighting cost/tokens
    const geoInputs = [costRatio, wallRatio, callsRatio, ...(driftMissRatio ? [driftMissRatio] : [])];
    const geoCold = Math.exp(geoInputs.reduce((a, v) => a + Math.log(Math.max(v, 1e-6)), 0) / geoInputs.length);

    const driftSavesWord = (n) => `${n} ${n === 1 ? "save" : "saves"}`;
    const pillars = [];
    if (drift) {
        pillars.push({
            label: "drift misses",
            baseline: `${drift.plexerMissPct.toFixed(0)}% miss`,
            color: CRIMSON,
            bars: [
                {
                    arm: "plexer",
                    val: drift.plexerMissPct,
                    primary: `plexer 1.0× (${drift.plexerMissPct.toFixed(0)}% miss)`,
                    detail: `${drift.plexerCatchPct.toFixed(0)}% catch · ${driftSavesWord(drift.saves)} · ${drift.regressions} regr · USD ${fmtSigned(drift.usdDeltaPct)}`,
                },
                {
                    arm: "cold",
                    val: drift.coldMissPct,
                    primary: `cold ${fmtMult(driftMissRatio)} (${drift.coldMissPct.toFixed(0)}% miss)`,
                    detail: `${drift.coldCatchPct.toFixed(0)}% catch (${drift.coldCatchCount}/${drift.driftCount}) · ${drift.sessionRuns} runs`,
                },
            ],
        });
    }
    if (main) {
        pillars.push({
            label: "full API cost ($)",
            baseline: fmtUsd(main.plexerUsd),
            color: OCHRE,
            bars: [
                {
                    arm: "plexer",
                    val: main.plexerUsd,
                    delta: fmtSigned(main.usdDeltaPct),
                    detail: `${fmtUsd(main.plexerUsd)}${holdout ? ` · holdout ${fmtSigned(holdout.usdDeltaPct)}` : ""} · incl. thinking · ${main.plexerPass}/${main.count} pass`,
                },
                {
                    arm: "cold",
                    val: main.coldUsd,
                    detail: `${fmtUsd(main.coldUsd)} · ${data.v3Models.length} models · ${main.sessionRuns} runs`,
                },
            ],
        });
        pillars.push({
            label: "input token ($)",
            baseline: fmtUsd(main.plexerInputUsd),
            color: VIOLET,
            bars: [
                {
                    arm: "plexer",
                    val: main.plexerInputUsd,
                    delta: fmtSigned(main.inputUsdDeltaPct),
                    detail: `${fmtUsd(main.plexerInputUsd)} · cache-aware input$ (excl. thinking/output)${stress ? ` · Stress ${fmtSigned(stress.inputUsdDeltaPct)}` : ""}`,
                },
                {
                    arm: "cold",
                    val: main.coldInputUsd,
                    detail: `${fmtUsd(main.coldInputUsd)} · post-T1 uncached ${fmtSigned(main.postT1DeltaPct)}`,
                },
            ],
        });
        pillars.push({
            label: "input tokens",
            baseline: fmtTok(main.plexerCum),
            color: CERULEAN,
            bars: [
                {
                    arm: "plexer",
                    val: main.plexerCum,
                    delta: fmtSigned(main.cumDeltaPct),
                    detail: `${fmtTok(main.plexerCum)} cum. input · post-T1 ${fmtSigned(main.postT1DeltaPct)}${stress ? ` · Stress ${fmtSigned(stress.cumDeltaPct)}` : ""}`,
                },
                {
                    arm: "cold",
                    val: main.coldCum,
                    detail: `${fmtTok(main.coldCum)} cum. input · ${main.sessionRuns} runs`,
                },
            ],
        });
        pillars.push({
            label: "wall time",
            baseline: fmtSec(main.plexerWallMs),
            color: EMERALD,
            bars: [
                {
                    arm: "plexer",
                    val: main.plexerWallMs,
                    delta: fmtSigned(main.wallDeltaPct),
                    detail: `${fmtSec(main.plexerWallMs)} · ${main.count} ${data.maxTrials >= 2 ? "task medians" : "paired tasks"}`,
                },
                {
                    arm: "cold",
                    val: main.coldWallMs,
                    detail: `${fmtSec(main.coldWallMs)} · ${main.sessionRuns} paired runs`,
                },
            ],
        });
        pillars.push({
            label: "tool calls",
            baseline: `${main.plexerCalls.toLocaleString("en-US")} calls`,
            color: CRIMSON,
            bars: [
                {
                    arm: "plexer",
                    val: main.plexerCalls,
                    delta: fmtSigned(main.callsDeltaPct),
                    detail: `${main.plexerCalls.toLocaleString("en-US")} calls · out tok ${fmtSigned(main.outTokDeltaPct)}`,
                },
                {
                    arm: "cold",
                    val: main.coldCalls,
                    detail: `${main.coldCalls.toLocaleString("en-US")} calls · ${fmtTok(main.coldOutTok)} out`,
                },
            ],
        });
    }

    // Best single stress task + worst single stress task (for honest range callouts)
    const stressBestTask = stress?.spectrum ? `${stress.spectrum.bestId} ${fmtSigned(stress.spectrum.minDelta)}` : "";
    const stressWorstTask = stress?.spectrum ? `${stress.spectrum.worstId} ${fmtSigned(stress.spectrum.maxDelta)}` : "";
    const frontierAStress = data.stressSuite?.models?.find((m) => m.modelKey === "frontier-a-high");
    const frontierAPeak = data.peakSuite?.models?.find((m) => m.modelKey === "frontier-a-high");
    const orchEdgeFloor = data.edgeSuite?.models?.find((m) => m.modelKey === "orch-frontier-a-c-high" || m.modelKey === "orch-frontier-a-b-high")?.floorStats;

    const peakFloor = [];
    if (stress) {
        peakFloor.push({
            label: "peak · Stress S1-S6",
            baseline: fmtUsd(stress.plexerUsd),
            color: EMERALD,
            bars: [
                {
                    arm: "plexer",
                    val: stress.plexerUsd,
                    delta: fmtSigned(stress.usdDeltaPct),
                    detail: `${fmtUsd(stress.plexerUsd)} · in$ ${fmtSigned(stress.inputUsdDeltaPct)} · tok ${fmtSigned(stress.cumDeltaPct)}${stressBestTask ? ` · best ${stressBestTask}` : ""}`,
                },
                {
                    arm: "cold",
                    val: stress.coldUsd,
                    detail: `${fmtUsd(stress.coldUsd)}${frontierAStress ? ` · Frontier-A ${fmtSigned(frontierAStress.stats.usdDeltaPct)}` : ""} · calls ${fmtSigned(stress.callsDeltaPct)}`,
                },
            ],
        });
    }
    if (peak) {
        const frontierAPeakNote = frontierAPeak ? ` · Frontier-A ${fmtSigned(frontierAPeak.stats.usdDeltaPct)} (${fmtSigned(frontierAPeak.stats.cumDeltaPct, 0)} tok)` : "";
        peakFloor.push({
            label: "peak · Peak K1-K8",
            baseline: fmtUsd(Math.min(peak.plexerUsd, peak.coldUsd)),
            color: CERULEAN,
            bars: peak.coldUsd < peak.plexerUsd
                ? [
                      { arm: "cold", val: peak.coldUsd, detail: `${fmtUsd(peak.coldUsd)} · ${peak.sessionRuns} runs${frontierAPeakNote}` },
                      { arm: "plexer", val: peak.plexerUsd, delta: fmtSigned(peak.usdDeltaPct), detail: `${fmtUsd(peak.plexerUsd)} · in$ ${fmtSigned(peak.inputUsdDeltaPct)} · tok ${fmtSigned(peak.cumDeltaPct)} · calls ${fmtSigned(peak.callsDeltaPct)}` },
                  ]
                : [
                      { arm: "plexer", val: peak.plexerUsd, delta: fmtSigned(peak.usdDeltaPct), detail: `${fmtUsd(peak.plexerUsd)} · in$ ${fmtSigned(peak.inputUsdDeltaPct)} · tok ${fmtSigned(peak.cumDeltaPct)} · calls ${fmtSigned(peak.callsDeltaPct)}` },
                      { arm: "cold", val: peak.coldUsd, detail: `${fmtUsd(peak.coldUsd)} · ${peak.sessionRuns} runs${frontierAPeakNote}` },
                  ],
        });
    }
    if (obf) {
        peakFloor.push({
            label: "peak · Obfuscated OSS",
            baseline: fmtUsd(obf.plexerUsd),
            color: VIOLET,
            bars: [
                {
                    arm: "plexer",
                    val: obf.plexerUsd,
                    delta: fmtSigned(obf.usdDeltaPct),
                    detail: `${fmtUsd(obf.plexerUsd)} · in$ ${fmtSigned(obf.inputUsdDeltaPct)} · tok ${fmtSigned(obf.cumDeltaPct)} · ${obf.wtl}`,
                },
                {
                    arm: "cold",
                    val: obf.coldUsd,
                    detail: `${fmtUsd(obf.coldUsd)} · 6 obfuscated repos up to 4.6k files`,
                },
            ],
        });
    }
    if (edgeFloor) {
        peakFloor.push({
            label: "floor · Edge E1-E3",
            baseline: fmtUsd(Math.min(edgeFloor.plexerUsd, edgeFloor.coldUsd)),
            color: OCHRE,
            bars: [
                {
                    arm: "plexer",
                    val: edgeFloor.plexerUsd,
                    delta: fmtSigned(edgeFloor.usdDeltaPct),
                    detail: `${fmtUsd(edgeFloor.plexerUsd)} · tiny/greenfield${orchEdgeFloor ? ` · Orch ${fmtSigned(orchEdgeFloor.usdDeltaPct)}` : ""}`,
                },
                {
                    arm: "cold",
                    val: edgeFloor.coldUsd,
                    detail: `${fmtUsd(edgeFloor.coldUsd)} · 0 B Turn-0 on E1/E2 · wall ${fmtSigned(edgeFloor.wallDeltaPct)}`,
                },
            ],
        });
    }
    if (nc) {
        const ncBestIsCold = nc.coldUsd <= nc.plexerUsd;
        peakFloor.push({
            label: "floor · Neg. Controls",
            baseline: fmtUsd(Math.min(nc.plexerUsd, nc.coldUsd)),
            color: CRIMSON,
            bars: ncBestIsCold
                ? [
                      {
                          arm: "cold",
                          val: nc.coldUsd,
                          detail: `${fmtUsd(nc.coldUsd)} · NC1-NC4 (cold cheaper on non-nav tasks)`,
                      },
                      {
                          arm: "plexer",
                          val: nc.plexerUsd,
                          delta: fmtSigned(nc.usdDeltaPct),
                          detail: `${fmtUsd(nc.plexerUsd)} · 0 B Turn-0 · post-T1 ${fmtSigned(nc.postT1DeltaPct)}`,
                      },
                  ]
                : [
                      {
                          arm: "plexer",
                          val: nc.plexerUsd,
                          delta: fmtSigned(nc.usdDeltaPct),
                          detail: `${fmtUsd(nc.plexerUsd)} · 0 B Turn-0`,
                      },
                      {
                          arm: "cold",
                          val: nc.coldUsd,
                          detail: `${fmtUsd(nc.coldUsd)} · NC1-NC4`,
                      },
                  ],
        });
    }

    return { geoCold, geoCount: geoInputs.length, pillars, peakFloor };
}

// ---- Chart 1: README Hero (`assets/chart-small{,-dark}.svg`) -------------------

function renderSmallV4Chart(data, theme = "light") {
    const t = THEMES[theme] || THEMES.light;
    const canvas = makeCanvas();
    const { geoCold, geoCount, pillars, peakFloor } = computeHeadlineMetrics(data);

    const cleanTag = data.allClean
        ? `clean ${data.cleanSha || "v4.0.0"} · gitDirty=false`
        : "pre-v4.0.0 historical · pending clean re-run";
    const axisTop = drawHeader(
        canvas,
        data.allClean ? `Plexer v${PKG_VERSION} benchmark` : `Plexer v${PKG_VERSION} benchmark (pre-v4.0.0 historical)`,
        `${data.totalLiveSessions.toLocaleString("en-US")} paired sessions · ${data.suiteCount} suites · ${data.v3Models.length} models · ${data.trialBadge} · ${cleanTag}`,
    );

    let y = drawHero(
        canvas,
        t,
        axisTop,
        geoCold,
        `over ${geoCount} non-redundant pillars · API $, wall time, calls & Drift misses`,
        "4.0.0",
    );

    y += 10;
    y = drawSectionHead(
        canvas,
        y,
        "headline pillars",
        `v3 Main (${data.mainCombined?.sessionRuns || 0} runs) + Cross-Artifact Drift (${data.driftCombined?.sessionRuns || 0} runs) · ${data.mainCombined?.plexerPass || 0}/${data.mainCombined?.count || 0} Main pass`,
    );
    for (const g of pillars) {
        y = drawPairedGroup(canvas, t, y, g);
    }

    if (peakFloor.length > 0) {
        y += 8;
        y = drawSectionHead(
            canvas,
            y,
            "peak potential vs. low-end floor",
            "best workloads vs. honest worst cases · same 1.0× axis",
        );
        for (const g of peakFloor) {
            y = drawPairedGroup(canvas, t, y, g);
        }
    }

    const gridBottom = y - GROUP_PAD + 4;
    const totalH = Math.ceil(y + 58);
    const footerLine1 = data.allClean
        ? `Clean v${PKG_VERSION} paired live A/B runs on commit ${data.cleanSha || "HEAD"} (gitDirty=false, anonymized model labels) · normalized per row to best arm (1.0×).`
        : "Pre-v4.0.0 historical tracked runs (pending clean v4.0.0 live A/B re-run; anonymized model labels) · normalized per row to best arm (1.0×).";
    const footerLine2 = `Faded bars exceed ${MAX_REL}× (true multiple labeled) · 2026-12 USD/1M (full API $ incl. thinking + input-only $) · ${data.maxTrials >= 2 ? "bootstrap 95% CIs rendered per model" : "per-suite min..max ranges rendered"}.`;
    const footer = renderFooter(totalH, [
        footerLine1,
        footerLine2,
        `Full per-model, ${data.suiteCount}-suite, Drift, 5-dimension Health, AST refactor, and $0 offline engine breakdown in bench/README.md.`,
    ]);

    return wrapSvg(
        canvas.behind.join("") + renderGrid(axisTop + 2, gridBottom) + canvas.front.join("") + footer,
        totalH,
        theme,
        data.allClean
            ? `Plexer v${PKG_VERSION} Benchmark Summary (${data.totalLiveSessions.toLocaleString("en-US")} paired live sessions across ${data.suiteCount} suites)`
            : `Plexer v${PKG_VERSION} Benchmark Summary (pre-v4.0.0 historical tracked runs across ${data.totalLiveSessions.toLocaleString("en-US")} sessions, pending clean v4.0.0 live A/B re-run)`,
    );
}

// ---- Chart 2: Full Multi-Suite Breakdown (`bench/chart{,-dark}.svg`) -----------

function modelCostGroup(m, idx, extraBuilder) {
    const st = m.stats;
    const bestIsCold = st.coldUsd < st.plexerUsd;
    const ciStr = st.usdCi && st.count >= 2 && !st.trialInfo?.isMixed && (st.trialInfo?.uniformN ?? 1) >= 2
        ? `CI95 [${st.usdCi.ciLow >= 0 ? "+" : ""}${st.usdCi.ciLow.toFixed(0)},${st.usdCi.ciHigh >= 0 ? "+" : ""}${st.usdCi.ciHigh.toFixed(0)}%]`
        : "";
    const rangeStr = st.spectrum
        ? `range ${fmtSigned(st.spectrum.minDelta, 0)}..${fmtSigned(st.spectrum.maxDelta, 0)}`
        : "";
    const plexerDetail = extraBuilder
        ? extraBuilder(m, st, rangeStr)
        : `${fmtUsd(st.plexerUsd)} · in$ ${fmtSigned(st.inputUsdDeltaPct, 0)} · tok ${fmtSigned(st.cumDeltaPct, 0)}${ciStr ? ` · ${ciStr}` : rangeStr ? ` · ${rangeStr}` : ""}`;
    const coldDetail = `${fmtUsd(st.coldUsd)} · ${fmtTok(st.coldCum)} · wall ${fmtSec(st.coldWallMs)} · ${st.coldCalls} calls`;
    const plexerBar = { arm: "plexer", val: st.plexerUsd, delta: fmtSigned(st.usdDeltaPct), detail: plexerDetail };
    const coldBar = { arm: "cold", val: st.coldUsd, detail: coldDetail };
    return {
        label: m.shortName,
        versionTag: m.versionTag,
        baseline: fmtUsd(Math.min(st.plexerUsd, st.coldUsd)),
        color: modelColor(m.modelKey, idx),
        bars: bestIsCold ? [coldBar, plexerBar] : [plexerBar, coldBar],
    };
}

function renderFullV4Chart(data, theme = "light") {
    const t = THEMES[theme] || THEMES.light;
    const canvas = makeCanvas();
    const { geoCold, geoCount, pillars } = computeHeadlineMetrics(data);

    const cleanTag = data.allClean
        ? `clean ${data.cleanSha || "v4.0.0"} · gitDirty=false`
        : "pre-v4.0.0 historical · pending clean re-run";
    const axisTop = drawHeader(
        canvas,
        data.allClean ? `Plexer v${PKG_VERSION} full benchmark` : `Plexer v${PKG_VERSION} full benchmark (pre-v4.0.0 historical)`,
        `${data.totalLiveSessions.toLocaleString("en-US")} paired sessions · ${data.suiteCount} suites · ${data.v3Models.length} models · ${data.trialBadge} · ${cleanTag}`,
    );

    let y = drawHero(
        canvas,
        t,
        axisTop,
        geoCold,
        `over ${geoCount} non-redundant pillars · API $, wall time, calls & Drift misses`,
        "4.0.0",
    );

    // 1. Headline Pillars (shared with chart-small)
    y += 10;
    y = drawSectionHead(
        canvas,
        y,
        "headline pillars",
        `v3 Main (${data.mainCombined?.sessionRuns || 0} runs) + Cross-Artifact Drift (${data.driftCombined?.sessionRuns || 0} runs) · ${data.mainCombined?.plexerPass || 0}/${data.mainCombined?.count || 0} Main pass`,
    );
    for (const g of pillars) {
        y = drawPairedGroup(canvas, t, y, g);
    }

    y += 12;
    canvas.front.push(`<text x="${M_L}" y="${y}" class="tl b s11" letter-spacing="0.5">PER-SUITE &amp; ENGINE BREAKDOWN</text>`);
    y += 10;

    // 2. v3 Main Per-Model API Cost
    y = drawSectionHead(
        canvas,
        y,
        "v3 Main per-model API cost ($)",
        `20 tasks (10 train + 10 locked holdout) · ${data.v3Models.length} models · ${data.mainCombined?.sessionRuns || 0} runs · ${data.mainCombined?.plexerPass || 0}/${data.mainCombined?.count || 0} pass`,
    );
    for (let i = 0; i < data.v3Models.length; i++) {
        y = drawPairedGroup(canvas, t, y, modelCostGroup(data.v3Models[i], i));
    }

    // 2b. Token Cost vs. Full API Cost across all live suites
    {
        const tokenSuites = [
            data.mainCombined ? { label: "v3 Main (20 tasks)", st: data.mainCombined, color: CERULEAN } : null,
            data.stressSuite?.combined ? { label: "Stress (S1-S6)", st: data.stressSuite.combined, color: EMERALD } : null,
            data.realisticSuite?.combined ? { label: "Realistic (R1-R6)", st: data.realisticSuite.combined, color: VIOLET } : null,
            data.edgeSuite?.combined ? { label: "Edge (E1-E6)", st: data.edgeSuite.combined, color: OCHRE } : null,
            data.peakSuite?.combined ? { label: "Peak (K1-K8)", st: data.peakSuite.combined, color: CRIMSON } : null,
            data.pillarsSuite?.combined ? { label: "Pillars (PL1-PL12)", st: data.pillarsSuite.combined, color: "url(#hatch-cerulean)" } : null,
        ].filter(Boolean);
        if (tokenSuites.length > 0) {
            y += 8;
            y = drawSectionHead(
                canvas,
                y,
                "token cost vs. full API cost",
                "Cumulative input tokens + input-only $ vs. full API $ across all live suites",
            );
            for (const ts of tokenSuites) {
                const st = ts.st;
                const bestIsCold = st.coldCum < st.plexerCum;
                const postT1Part = st.coldPostT1 > 0 || st.plexerPostT1 > 0 ? ` · post-T1 ${fmtSigned(st.postT1DeltaPct)}` : "";
                const pBar = {
                    arm: "plexer",
                    val: st.plexerCum,
                    delta: fmtSigned(st.cumDeltaPct),
                    detail: `${fmtTok(st.plexerCum)} · in$ ${fmtSigned(st.inputUsdDeltaPct)} (${fmtUsd(st.plexerInputUsd)}) · full$ ${fmtSigned(st.usdDeltaPct)}${postT1Part}`,
                };
                const cBar = {
                    arm: "cold",
                    val: st.coldCum,
                    detail: `${fmtTok(st.coldCum)} · in ${fmtUsd(st.coldInputUsd)} · full ${fmtUsd(st.coldUsd)} · ${st.sessionRuns} runs`,
                };
                y = drawPairedGroup(canvas, t, y, {
                    label: ts.label,
                    baseline: fmtTok(Math.min(st.plexerCum, st.coldCum)),
                    color: ts.color,
                    bars: bestIsCold ? [cBar, pBar] : [pBar, cBar],
                });
            }
        }
    }

    // 3. v3 Main by Task Category
    if (data.v3CategoryDetail?.groups?.length) {
        y += 8;
        y = drawSectionHead(
            canvas,
            y,
            "v3 Main by task category",
            `0% pretraining procedural + obfuscated OSS + 3-turn resume + negative controls (${data.mainCombined?.count || 0} ${data.maxTrials >= 2 ? "medians" : "paired tasks"})`,
        );
        const catColorMap = {
            procedural: CERULEAN,
            obfuscated: VIOLET,
            multiturn: EMERALD,
            negative_control: CRIMSON,
        };
        for (let i = 0; i < data.v3CategoryDetail.groups.length; i++) {
            const g = data.v3CategoryDetail.groups[i];
            const st = g.stats;
            const bestIsCold = st.coldUsd < st.plexerUsd;
            const plexerBar = {
                arm: "plexer",
                val: st.plexerUsd,
                delta: fmtSigned(st.usdDeltaPct),
                detail: `${fmtUsd(st.plexerUsd)} · in$ ${fmtSigned(st.inputUsdDeltaPct, 0)} · tok ${fmtSigned(st.cumDeltaPct, 0)} · ${st.wtl} · calls ${fmtSigned(st.callsDeltaPct, 0)}`,
            };
            const coldBar = {
                arm: "cold",
                val: st.coldUsd,
                detail: `${fmtUsd(st.coldUsd)} · ${st.coldCalls} calls · ${st.count} pairs`,
            };
            y = drawPairedGroup(canvas, t, y, {
                label: g.label,
                baseline: fmtUsd(Math.min(st.plexerUsd, st.coldUsd)),
                color: catColorMap[g.key] || SPECTRUM[i % SPECTRUM.length],
                bars: bestIsCold ? [coldBar, plexerBar] : [plexerBar, coldBar],
            });
        }
    }

    // 4. Middleware Stress Suite (S1-S6)
    if (data.stressSuite?.models?.length) {
        y += 8;
        y = drawSectionHead(
            canvas,
            y,
            "Middleware Stress Suite (S1-S6)",
            `${data.stressSuite.combined.trialInfo.label} · ${data.stressSuite.combined.sessionRuns} runs · noisy tests, 12-file renames, 850L file · S4 Luau rename is floor outlier`,
        );
        for (let i = 0; i < data.stressSuite.models.length; i++) {
            y = drawPairedGroup(canvas, t, y, modelCostGroup(data.stressSuite.models[i], i));
        }
    }

    // 5. Realistic Workflow Suite (R1-R6)
    if (data.realisticSuite?.models?.length) {
        y += 8;
        y = drawSectionHead(
            canvas,
            y,
            "Realistic Workflow Suite (R1-R6)",
            `${data.realisticSuite.combined.trialInfo.label} · ${data.realisticSuite.combined.sessionRuns} runs · exploratory /plan traces, read-only review shards, 2-turn feature+refactor`,
        );
        for (let i = 0; i < data.realisticSuite.models.length; i++) {
            y = drawPairedGroup(canvas, t, y, modelCostGroup(data.realisticSuite.models[i], i));
        }
    }

    // 6. Edge-Spectrum Suite (E1-E6: Floor vs. Peak)
    if (data.edgeSuite?.models?.length) {
        y += 8;
        y = drawSectionHead(
            canvas,
            y,
            "Edge-Spectrum Suite (E1-E6)",
            `${data.edgeSuite.combined.trialInfo.label} · ${data.edgeSuite.combined.sessionRuns} runs · E1-E3 low-end floor (tiny/greenfield/cold build) vs. E4-E6 peak (move/health/drift)`,
        );
        for (let i = 0; i < data.edgeSuite.models.length; i++) {
            const m = data.edgeSuite.models[i];
            const fl = m.floorStats;
            const pk = m.peakStats;
            if (fl) {
                const bestIsCold = fl.coldUsd < fl.plexerUsd;
                const pBar = {
                    arm: "plexer",
                    val: fl.plexerUsd,
                    delta: fmtSigned(fl.usdDeltaPct),
                    detail: `${fmtUsd(fl.plexerUsd)} · in$ ${fmtSigned(fl.inputUsdDeltaPct, 0)} · tok ${fmtSigned(fl.cumDeltaPct, 0)} · wall ${fmtSigned(fl.wallDeltaPct, 0)} · E1-E3 floor`,
                };
                const cBar = { arm: "cold", val: fl.coldUsd, detail: `${fmtUsd(fl.coldUsd)} · cold baseline` };
                y = drawPairedGroup(canvas, t, y, {
                    label: `${m.compactName} · Floor`,
                    versionTag: m.versionTag,
                    baseline: fmtUsd(Math.min(fl.plexerUsd, fl.coldUsd)),
                    color: OCHRE,
                    bars: bestIsCold ? [cBar, pBar] : [pBar, cBar],
                });
            }
            if (pk) {
                const bestIsCold = pk.coldUsd < pk.plexerUsd;
                const pBar = {
                    arm: "plexer",
                    val: pk.plexerUsd,
                    delta: fmtSigned(pk.usdDeltaPct),
                    detail: `${fmtUsd(pk.plexerUsd)} · in$ ${fmtSigned(pk.inputUsdDeltaPct, 0)} · tok ${fmtSigned(pk.cumDeltaPct, 0)} · wall ${fmtSigned(pk.wallDeltaPct, 0)} · E4-E6 peak`,
                };
                const cBar = { arm: "cold", val: pk.coldUsd, detail: `${fmtUsd(pk.coldUsd)} · cold baseline` };
                y = drawPairedGroup(canvas, t, y, {
                    label: `${m.compactName} · Peak`,
                    versionTag: m.versionTag,
                    baseline: fmtUsd(Math.min(pk.plexerUsd, pk.coldUsd)),
                    color: EMERALD,
                    bars: bestIsCold ? [cBar, pBar] : [pBar, cBar],
                });
            }
        }
    }

    // 6b. Peak Live Suite (K1-K8) — rendered only when Peak A/B result JSONs exist
    if (data.peakSuite?.models?.length) {
        y += 8;
        y = drawSectionHead(
            canvas,
            y,
            "Peak Live Suite (K1-K8)",
            `${data.peakSuite.combined.sessionRuns} runs · 30-caller AST refactor, impact test, 6-hop trace, health split, 28-caller move, polyglot workspace, 8-turn, LSP`,
        );
        for (let i = 0; i < data.peakSuite.models.length; i++) {
            y = drawPairedGroup(canvas, t, y, modelCostGroup(data.peakSuite.models[i], i));
        }
    }

    // 6c. Value Pillars Suite (PL1-PL12)
    if (data.pillarsSuite?.models?.length) {
        y += 8;
        y = drawSectionHead(
            canvas,
            y,
            "Value Pillars Suite (PL1-PL12)",
            `${data.pillarsSuite.combined.sessionRuns} runs · 6 disjoint pillars (large trace, wide blast, full anti-drift, 3-turn session, noisy exec, zero-drag NC)`,
        );
        for (let i = 0; i < data.pillarsSuite.models.length; i++) {
            y = drawPairedGroup(canvas, t, y, modelCostGroup(data.pillarsSuite.models[i], i));
        }
    }

    // 7. Cross-Artifact Drift Miss Rate (Classic D1-D12 + Hard DH1-DH12 + NCs)
    if (data.driftModels?.length) {
        y += 8;
        y = drawSectionHead(
            canvas,
            y,
            "Cross-Artifact Drift Miss Rate (Classic + Hard)",
            `${data.driftCombined.sessionRuns} runs · ${data.driftCombined.saves} saves · ${data.driftCombined.regressions} regressions · ${data.driftCombined.plexerUnrelated} vs ${data.driftCombined.coldUnrelated} cold extra edits · shorter = fewer bugs missed`,
        );
        for (let i = 0; i < data.driftModels.length; i++) {
            const dm = data.driftModels[i];
            const zeroPlexerMiss = dm.plexerMissCount === 0;
            const normBase = zeroPlexerMiss ? 100 / Math.max(1, dm.driftCount) : Math.min(dm.plexerMissPct, dm.coldMissPct);
            const saveText = dm.saves > 0 ? `+${dm.saves} ${dm.saves === 1 ? "save" : "saves"}` : "0 saves";
            const usdText = `USD ${fmtSigned(dm.usdDeltaPct)} · wall ${fmtSigned(dm.wallDeltaPct)}`;
            const pBar = zeroPlexerMiss
                ? {
                      arm: "plexer",
                      val: 0,
                      zeroCap: true,
                      primary: `plexer 0% miss (0/${dm.driftCount})`,
                      detail: `${saveText} · ${usdText}`,
                  }
                : {
                      arm: "plexer",
                      val: dm.plexerMissPct,
                      primary: `plexer ${fmtMult(dm.plexerMissPct / normBase)} (${dm.plexerMissPct.toFixed(0)}% miss)`,
                      detail: `${dm.plexerCatchPct.toFixed(0)}% catch · ${saveText} · ${usdText}`,
                  };
            const coldRel = zeroPlexerMiss ? Math.min(MAX_REL, dm.coldMissPct / Math.max(normBase, 1e-9)) : dm.coldMissPct / Math.max(normBase, 1e-9);
            const cBar = {
                arm: "cold",
                val: dm.coldMissPct,
                relOverride: coldRel,
                primary: zeroPlexerMiss
                    ? `cold ${dm.coldMissPct.toFixed(0)}% miss (${dm.coldMissCount}/${dm.driftCount})`
                    : `cold ${fmtMult(coldRel)} (${dm.coldMissPct.toFixed(0)}% miss)`,
                detail: `${dm.coldCatchPct.toFixed(0)}% catch (${dm.coldCatchCount}/${dm.driftCount})`,
            };
            y = drawPairedGroup(canvas, t, y, {
                label: dm.shortName,
                versionTag: dm.versionTag,
                baseline: `${dm.plexerCatchPct.toFixed(0)}% catch`,
                color: modelColor(dm.modelKey, i),
                normBase,
                bars: [pBar, cBar],
            });
        }
    }

    // 8. $0 Offline Engine & AST Refactor Compaction
    {
        const m = OFFLINE_ZERO_METRICS;
        const avgPlexerCompTok = Math.round(
            COMPACTION_SUITE.groups.reduce((a, g) => a + g.bars[0].val, 0) / COMPACTION_SUITE.groups.length,
        );
        const avgColdCompTok = Math.round(
            COMPACTION_SUITE.groups.reduce((a, g) => a + g.bars[1].val, 0) / COMPACTION_SUITE.groups.length,
        );
        y += 8;
        y = drawSectionHead(
            canvas,
            y,
            "$0 offline engine & AST refactor",
            `Verified checkout measurements (see bench/README.md) · hook p95 ${m.warmHookP95Ms} · 25k ask ${m.scale25kAskP50Ms} · excluded from live geomean`,
        );
        const offlineGroups = [
            {
                label: "AST refactor calls",
                baseline: `${m.refactorPlexerCalls} calls`,
                color: EMERALD,
                bars: [
                    { arm: "plexer", val: m.refactorPlexerCalls, delta: pctDelta(m.refactorColdCalls, m.refactorPlexerCalls), detail: `${m.refactorPlexerCalls} calls · ${m.refactorExact} exact · 0 broken links` },
                    { arm: "cold", val: m.refactorColdCalls, detail: `${m.refactorColdCalls} manual calls · rename · move · patch · batch` },
                ],
            },
            {
                label: "AST refactor tokens",
                baseline: `${m.refactorPlexerTok} tok`,
                color: CERULEAN,
                bars: [
                    { arm: "plexer", val: m.refactorPlexerTok, delta: pctDelta(m.refactorColdTok, m.refactorPlexerTok), detail: `${m.refactorPlexerTok} est. tok · Tree-sitter syntax rollback intact` },
                    { arm: "cold", val: m.refactorColdTok, detail: `${fmtTok(m.refactorColdTok)} manual baseline` },
                ],
            },
            {
                label: "source compaction",
                baseline: `${avgPlexerCompTok.toLocaleString("en-US")} tok`,
                color: VIOLET,
                bars: [
                    { arm: "plexer", val: avgPlexerCompTok, delta: pctDelta(avgColdCompTok, avgPlexerCompTok), detail: `avg ${fmtTok(avgPlexerCompTok)} across 6 repos · 100% Recall@1` },
                    { arm: "cold", val: avgColdCompTok, detail: `avg ${fmtTok(avgColdCompTok)} raw target files · 14,475 nodes` },
                ],
            },
            {
                label: "50k-node viz wire",
                baseline: `${m.viz50kGzipPct} gzip`,
                color: CRIMSON,
                bars: [
                    { arm: "plexer", val: 1, delta: m.viz50kGzipPct, detail: "gzip columnar payload (304 cache enabled)" },
                    { arm: "cold", val: m.viz50kGzipRatio, detail: `uncompressed JSON · ${m.viz50kGzipRatio.toFixed(1)}× larger wire size` },
                ],
            },
            {
                label: "50k-node viz latency",
                baseline: `${m.viz50kFilesMs} p95`,
                color: OCHRE,
                bars: [
                    { arm: "plexer", val: parseFloat(m.viz50kFilesMs) || 1, hideMult: true, primary: `files p95 ${m.viz50kFilesMs}`, detail: `symbols p95 ${m.viz50kSymsMs}` },
                    { arm: "cold", val: parseFloat(m.viz50kSymsMs) || 1, hideMult: true, primary: `symbols p95 ${m.viz50kSymsMs}`, detail: `${m.extractSuites} extract suites · ${m.extractF1} F1` },
                ],
            },
        ];
        for (const og of offlineGroups) {
            y = drawPairedGroup(canvas, t, y, og);
        }
    }

    // 9. Archived Reference: v2 Scale Ladder per-model (preserved for test compatibility)
    if (data.v2Detail?.groups?.length) {
        y += 8;
        y = drawSectionHead(
            canvas,
            y,
            "v2 Scale Ladder per-model",
            "Archived bench/archive/ unobfuscated public OSS repos · excluded from v4 headline",
        );
        for (let i = 0; i < data.v2Detail.groups.length; i++) {
            const g = data.v2Detail.groups[i];
            const bestIsCold = g.coldUsd < g.plexerUsd;
            const pBar = {
                arm: "plexer",
                val: Math.max(0.001, g.plexerUsd),
                delta: fmtSigned(g.usdDeltaPct),
                detail: `${fmtUsd(g.plexerUsd)} · wall ${fmtSigned(g.wallDeltaPct, 0)} · ${g.resolved}`,
            };
            const cBar = {
                arm: "cold",
                val: Math.max(0.001, g.coldUsd),
                detail: `${fmtUsd(g.coldUsd)} · archived v2 baseline`,
            };
            y = drawPairedGroup(canvas, t, y, {
                label: g.label,
                baseline: fmtUsd(Math.min(g.plexerUsd, g.coldUsd)),
                color: SPECTRUM[i % SPECTRUM.length],
                bars: bestIsCold ? [cBar, pBar] : [pBar, cBar],
            });
        }
    }

    const gridBottom = y - GROUP_PAD + 4;

    // 10. Secondary-scale section below gridBottom: 5-Dimension Health Self-Scan (0..100)
    y = drawHealthScoreSection(canvas, y);

    const totalH = Math.ceil(y + 58);
    const footer = renderFooter(totalH, [
        "Pricing: 2026-12 USD/1M incl. thinking (Frontier-A $3/$0.15/$15 · Frontier-C $1.50/$0.075/$7.50 · Orchestrator A->C per-step split).",
        data.allClean
            ? `Faded bars exceed ${MAX_REL}× (true multiple labeled) · clean v${PKG_VERSION} commit ${data.cleanSha || "HEAD"} (gitDirty=false) · lower is better.`
            : `Faded bars exceed ${MAX_REL}× (true multiple labeled) · pre-v4.0.0 historical tracked runs (pending clean v4.0.0 live A/B re-run).`,
        "Tracked JSONs in bench/v3/ & bench/v3/ablations/ · regenerate via npm run bench:chart (--strict enforces tracked clean JSONs).",
    ]);

    return wrapSvg(
        canvas.behind.join("") + renderGrid(axisTop + 2, gridBottom) + canvas.front.join("") + footer,
        totalH,
        theme,
        data.allClean
            ? `Plexer v${PKG_VERSION} Benchmark Breakdown (${data.totalLiveSessions.toLocaleString("en-US")} paired live sessions across ${data.suiteCount} suites)`
            : `Plexer v${PKG_VERSION} Benchmark Breakdown (pre-v4.0.0 historical tracked runs across ${data.totalLiveSessions.toLocaleString("en-US")} sessions, pending clean v4.0.0 re-run)`,
    );
}

// ---- Legacy v2-only fallback (synthetic fixture test compatibility) ------------

function renderLegacyV2Fallback(data, theme = "light") {
    const t = THEMES[theme] || THEMES.light;
    const canvas = makeCanvas();
    const axisTop = drawHeader(
        canvas,
        "Plexer benchmark: v2 Scale Ladder",
        `${data.trialBadge} · ${data.verificationBadge} · wall time & API cost ($) · shorter = better`,
    );

    let y = axisTop + 14;
    for (const suite of [...data.headlineSuites, ...data.detailSuites]) {
        if (!suite) continue;
        y = drawSectionHead(canvas, y, suite.title, suite.sub || "");
        for (let i = 0; i < (suite.groups || []).length; i++) {
            const g = suite.groups[i];
            y = drawPairedGroup(canvas, t, y, {
                label: g.label,
                baseline: g.baseline || "",
                color: SPECTRUM[i % SPECTRUM.length],
                bars: (g.bars || []).map((b) => ({
                    arm: b.arm,
                    val: b.val,
                    delta: b.delta,
                    detail: [b.amount, b.extra].filter(Boolean).join(" · "),
                })),
            });
        }
        y += 6;
    }

    const gridBottom = y - GROUP_PAD + 4;
    const totalH = Math.ceil(y + 42);
    const footer = renderFooter(totalH, [
        `v2 Scale Ladder fallback · ${data.trialBadge} · ${data.verificationBadge} · normalized per row to best arm (1.0×).`,
    ]);
    return wrapSvg(
        canvas.behind.join("") + renderGrid(axisTop + 2, gridBottom) + canvas.front.join("") + footer,
        totalH,
        theme,
        "Plexer v2 Scale Ladder benchmark results",
    );
}

export function renderChart(includeDetail, benchDir = import.meta.dirname, opts = {}) {
    const theme = opts.theme || "light";
    const data = buildBenchmarkData(benchDir, opts);
    if (!data.hasV3) return renderLegacyV2Fallback(data, theme);
    return includeDetail ? renderFullV4Chart(data, theme) : renderSmallV4Chart(data, theme);
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) {
    const argVal = (flag, dflt) => {
        const i = process.argv.indexOf(flag);
        return i >= 0 && process.argv[i + 1] ? resolve(process.argv[i + 1]) : dflt;
    };
    const strict = process.argv.includes("--strict");
    const includeUntracked = process.argv.includes("--include-untracked");
    const benchDir = argVal("--bench-dir", import.meta.dirname);
    const outDir = argVal("--out-dir", import.meta.dirname);
    mkdirSync(outDir, { recursive: true });

    const chartOpts = { strict, includeUntracked };
    const data = buildBenchmarkData(benchDir, chartOpts);
    if (!strict && data.warnings?.length) {
        console.error(`[bench:chart] ${data.warnings.length} warning(s) (pass --strict to fail):\n  - ${data.warnings.slice(0, 12).join("\n  - ")}${data.warnings.length > 12 ? `\n  ... (+${data.warnings.length - 12} more)` : ""}`);
    }
    const smallLight = !data.hasV3 ? renderLegacyV2Fallback(data, "light") : renderSmallV4Chart(data, "light");
    const smallDark = !data.hasV3 ? renderLegacyV2Fallback(data, "dark") : renderSmallV4Chart(data, "dark");
    const fullLight = !data.hasV3 ? renderLegacyV2Fallback(data, "light") : renderFullV4Chart(data, "light");
    const fullDark = !data.hasV3 ? renderLegacyV2Fallback(data, "dark") : renderFullV4Chart(data, "dark");

    writeFileSync(resolve(outDir, "chart.svg"), fullLight, "utf8");
    writeFileSync(resolve(outDir, "chart-dark.svg"), fullDark, "utf8");

    const written = [
        resolve(outDir, "chart.svg"),
        resolve(outDir, "chart-dark.svg"),
    ];

    if (outDir === resolve(import.meta.dirname)) {
        const assetsDir = resolve(import.meta.dirname, "../assets");
        mkdirSync(assetsDir, { recursive: true });
        writeFileSync(resolve(assetsDir, "chart-small.svg"), smallLight, "utf8");
        writeFileSync(resolve(assetsDir, "chart-small-dark.svg"), smallDark, "utf8");
        written.push(
            resolve(assetsDir, "chart-small.svg"),
            resolve(assetsDir, "chart-small-dark.svg"),
        );
    } else {
        writeFileSync(resolve(outDir, "chart-small.svg"), smallLight, "utf8");
        writeFileSync(resolve(outDir, "chart-small-dark.svg"), smallDark, "utf8");
        written.push(
            resolve(outDir, "chart-small.svg"),
            resolve(outDir, "chart-small-dark.svg"),
        );
    }

    console.log(`Wrote ${written.length} SVGs (v${PKG_VERSION}):\n  ${written.join("\n  ")}`);
}
