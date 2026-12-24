#!/usr/bin/env node
/**
 * Tier 1 Instant Offline Deterministic Evaluator (`bench/eval-fast.js`, <1s, $0 API cost).
 *
 * Evaluates `SKILL.md` + `queryPromptContext` + `relevantRetrieval` across all 20
 * benchmark tasks (`T1`–`T12` and `S1`–`S8`) using cached indexed repositories.
 *
 * Reports:
 *  1. Calibrated Turn-0 BPE token budget (`skillTokens + orientTokens + hookTokens`)
 *     calibrated against Claude Code's actual `cache_creation_input_tokens` delta.
 *  2. Ground-truth file & symbol/span coverage in Turn-0 output (`0-call` readiness on
 *     diagnosis/caller tasks and `all-targets-localized` readiness on edit tasks).
 *  3. Predicted cumulative input tokens across multi-turn sessions (`T0_delta * turns`).
 */
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { HOOK_BUDGETS, queryPromptContext } from "../src/claude/hooks.js";
import { GEMINI_HOOK_BUDGETS, isNarrowPrompt } from "../src/hooks/prompt/budget.js";
import { formatOrientation, relevantRetrieval } from "../src/hooks/format.js";
import { fitAgyEphemeral } from "../src/hooks/agy-context.js";
import { loadGraphCached } from "../src/context/graph-store.js";
import { contextDirFor } from "../src/util/paths.js";
import { TASKS } from "./archive/tasks.js";
import { LARGE_TASKS } from "./large-tasks.js";
import { ALL_V2_TASKS } from "./v2-tasks.js";
import { needCoverage } from "./needcov.js";
import { dot, fitFamily, loadRows, MODEL_PRICING_USD_PER_M, ols, predict } from "./cost-model.js";
import { AB_BASE_DIR, ensureAbBaseRepos, ensureSwebenchBaseRepos, ensureV2BaseRepos, SWEBENCH_BASE_DIR, V2_BASE_DIR } from "./archive/ensure-base.js";

const SWEBENCH_TASKS = JSON.parse(
    readFileSync(resolve(import.meta.dirname, "swebench/tasks.json"), "utf8")
);

/**
 * Ground-truth target files and required tokens/symbols for T1–T12 so we can
 * verify offline whether Turn-0 context alone covers the task's required spans.
 */
const T_ORACLE = {
    T1: {
        files: ["src/Shared/Auth.luau"],
        tokens: ["_KRolesLoaded", "Can't target loading user", "fromRank", "groupEntryRanks", "isPublicRole", "60"],
        expectedTurns: 1,
    },
    T2: {
        files: ["src/Graph.luau"],
        tokens: ["selfWritten", "requeue", "reruns", "32", "100", "runaway", "disposeOne"],
        expectedTurns: 1,
    },
    T3: {
        files: ["src/model.luau", "src/prop.luau"],
        tokens: ["mark", "hint", "redraw", "pre"],
        expectedTurns: 1,
    },
    T4: {
        files: ["compiler/src/resolve.rs"],
        tokens: ["max_wire_size", "has_guard", "Tuple", "Array", "Struct", "Union"],
        expectedTurns: 1,
    },
    T5: {
        files: ["src/graph/refresh.js", "bin/plexer.js", "src/mcp/tools.js"],
        tokens: ["probeDrift", "ensureFreshGraph", "refreshBefore", "callTool"],
        expectedTurns: 2,
    },
    T6: {
        files: ["src/Shared/Auth.luau"],
        tokens: ["hasPermission", "hasAccess", "creatorId", "default", "banasync", "targetothers", "settings", "serverlogs"],
        expectedTurns: 1,
    },
    T7: {
        files: ["src/init.luau", "src/Clock.luau", "src/Motion.luau"],
        tokens: ["RunService", "setFrame", "runFrame", "frameHook", "onRender", "onStep"],
        expectedTurns: 2,
    },
    T8: {
        files: ["src/Client/State/History.luau", "src/Client/Tools/Shared/Properties.luau", "src/Client/Systems/Actions.luau"],
        tokens: ["invokeChunked", "apply", "deleteSelection", "cloneSelection"],
        expectedTurns: 2,
    },
    T9: {
        files: ["src/ask/ask.js", "bin/plexer.js"],
        tokens: ["skeleton", "formatSkeleton", "allMatches", "--all-matches"],
        expectedTurns: 4,
    },
    T10: {
        files: ["src/Store.luau", "src/init.luau"],
        tokens: ["move", "reconcile", "Destroy", "Store"],
        expectedTurns: 3,
    },
    T11: {
        files: ["src/sim/scheduler.luau", "src/sim/coop.luau", "src/sim/world.luau"],
        tokens: ["HostHooks", "host", "after", "cancel", "coop", "server.host", "client.host"],
        expectedTurns: 4,
    },
    T12: {
        files: ["src/Client/State/History.luau", "src/Client/Systems/Actions.luau"],
        tokens: ["Store", "atTail", "busy", "Actions", "record"],
        expectedTurns: 3,
    },
};

function estimateBpeTokens(text, isCodeHeavy = false) {
    if (!text) return 0;
    // Calibrated against Claude Code BPE usage:
    // Prose / markdown (`SKILL.md`) averages ~3.3 chars/token.
    // `<n>:` numbered code blocks + pointers average ~2.05 chars/token.
    return Math.ceil(Buffer.byteLength(text, "utf8") / (isCodeHeavy ? 2.05 : 3.3));
}

function extractPatchSymbols(patchText) {
    const syms = new Set();
    for (const line of (patchText || "").split("\n")) {
        const hh = line.match(/^@@[^@]+@@\s*(.+)$/);
        if (hh) {
            const m = hh[1].match(/(?:function|def|func|class)\s+([A-Za-z_][A-Za-z0-9_]*)/);
            if (m) syms.add(m[1]);
        }
        if (/^[+-]/.test(line) && !/^[+-]{3}/.test(line)) {
            const m = line.match(
                /(?:function\s+|def\s+|func\s+(?:\([^)]+\)\s*)?|export\s+(?:async\s+)?function\s+|\.\s*)([A-Za-z_][A-Za-z0-9_]*)\s*\(/
            );
            if (m && m[1].length > 2) syms.add(m[1]);
        }
    }
    return [...syms];
}

const skillRaw = readFileSync(resolve(import.meta.dirname, "../SKILL.md"), "utf8");
const skillBody = skillRaw.replace(/^---\n[\s\S]*?\n---\n*/, "").trim();
const skillTokens = estimateBpeTokens(skillBody, false);
const agyRuleBody = readFileSync(resolve(import.meta.dirname, "../rules/AGENTS.md"), "utf8").trim();
const agyRuleTokens = estimateBpeTokens(agyRuleBody, false);

console.log(`SKILL.md body: ${Buffer.byteLength(skillBody, "utf8")}B (~${skillTokens} BPE tok) | rules/AGENTS.md: ${Buffer.byteLength(agyRuleBody, "utf8")}B (~${agyRuleTokens} BPE tok)\n`);

// `--set qaMergedBytes=8000,editMaxInlined=3` overrides hook budgets for sweeps;
// `--set-gemini ...` overrides Gemini hook budgets; `--quiet` suppresses per-task rows.
const setIdx = process.argv.indexOf("--set");
if (setIdx >= 0) {
    for (const kv of (process.argv[setIdx + 1] || "").split(",")) {
        const [k, v] = kv.split("=");
        if (!(k in HOOK_BUDGETS)) throw new Error(`unknown budget ${k}`);
        HOOK_BUDGETS[k] = Number(v);
    }
    console.log(`budgets: ${JSON.stringify(HOOK_BUDGETS)}`);
}
const setGemIdx = process.argv.indexOf("--set-gemini");
if (setGemIdx >= 0) {
    for (const kv of (process.argv[setGemIdx + 1] || "").split(",")) {
        const [k, v] = kv.split("=");
        if (!(k in GEMINI_HOOK_BUDGETS)) throw new Error(`unknown gemini budget ${k}`);
        GEMINI_HOOK_BUDGETS[k] = Number(v);
    }
    console.log(`gemini budgets: ${JSON.stringify(GEMINI_HOOK_BUDGETS)}`);
}
if (process.argv.includes("--quiet")) {
    const orig = console.log;
    console.log = (...a) => {
        const s = String(a[0] ?? "");
        if (/^(TOTAL|NeedCov|GEMINI_NeedCov|V2_|N1-N4|ORCH_|SCORE|GEMINI_SCORE|ORCH_SCORE|opus|sonnet|frontier-a-medium|frontier-b-medium|frontier-d-medium|orch-frontier-a-b-high|orch-frontier-a-high-b-xhigh|orch-frontier-a-b-xhigh|\s+plexer|\s+Planner|\s+Executor|budgets|gemini budgets|calibrated)/.test(s)) orig(...a);
    };
}

const NEEDED_PATH = resolve(import.meta.dirname, "needed-spans.json");
const NEEDED = existsSync(NEEDED_PATH) ? JSON.parse(readFileSync(NEEDED_PATH, "utf8")).tasks : {};
const TURN_MODEL_PATH = resolve(import.meta.dirname, "turn-model.json");
const CALIBRATE = process.argv.includes("--calibrate") || process.argv.includes("--recalibrate-spans");
const FIXTURES_ONLY = process.argv.includes("--fixtures-only");
const TURN_MODEL = existsSync(TURN_MODEL_PATH) && !CALIBRATE ? JSON.parse(readFileSync(TURN_MODEL_PATH, "utf8")) : {};
const V2_HOLDOUT_PATH = resolve(import.meta.dirname, "v2-holdout.json");
const V2_HOLDOUT_IDS = existsSync(V2_HOLDOUT_PATH)
    ? new Set(JSON.parse(readFileSync(V2_HOLDOUT_PATH, "utf8")).v2HoldoutTaskIds || [])
    : new Set();
const HOLDOUT = new Set([...TASKS.filter((t) => t.holdout).map((t) => t.id), ...V2_HOLDOUT_IDS]);
/** Per-task offline features, filled by `evalSuite` and consumed by `predictLive`. */
const FEATURES = new Map();
const GEMINI_FEATURES = new Map();
const FAST_GEMINI_FEATURES = new Map();
const XHIGH_GEMINI_FEATURES = new Map();
const ORCH_PLANNER_FEATURES = new Map();
const ORCH_EXECUTOR_FEATURES = new Map();
const NEGATIVE_CONTROL_EMISSIONS = [];

function synthesizeV2Need(task, g) {
    const goldFiles = new Set(task.goldFiles || []);
    const goldSyms = new Set((task.goldSymbols || []).map((s) => s.toLowerCase()));
    const gold = {};
    const hits = {};
    const wholeFiles = {};
    for (const f of goldFiles) wholeFiles[f] = 1;
    for (const n of g?.nodes ?? []) {
        if (!n.path || !goldFiles.has(n.path)) continue;
        const m = /^L(\d+)(?:-L(\d+))?$/.exec(n.span || "");
        if (!m) continue;
        const a = Number(m[1]);
        const b = Number(m[2] || m[1]);
        const symName = String(n.name || n.id || "").split(":").pop().toLowerCase();
        if (goldSyms.size === 0 || goldSyms.has(symName)) {
            (gold[n.path] ??= []).push([a, b]);
            (hits[n.path] ??= []).push([a, "oracle"]);
        }
    }
    return { runs: 1, reads: {}, wholeFiles, hits, gold };
}

function recordFeatures(id, suite, ctx, g, _t0DeltaTok, hookTok, isEdit, needOverride = null, zeroIfUnmatched = false) {
    const t0DeltaTok = ctx ? skillTokens + hookTok : 0;
    const needSpec = needOverride || NEEDED[id];
    let nc = needCoverage(ctx, g, needSpec);
    if (zeroIfUnmatched && nc.needW === 0) {
        nc = { ...nc, needCov: 0, locCov: 0 };
    }
    FEATURES.set(id, { id, suite, t0DeltaTok, hookTok, hookBytes: Buffer.byteLength(ctx || "", "utf8"), isEdit, ...nc });
    return nc;
}

function recordGeminiFeatures(id, suite, repoDir, promptStr, g, _orientTok, isEdit, needOverride = null, zeroIfUnmatched = false) {
    const narrowPrompt = isNarrowPrompt(promptStr);
    const needSpec = needOverride || NEEDED[id];
    const computeProfile = (extraOpts) => {
        const opts = { geminiProfile: true, narrowPrompt, ...extraOpts };
        const askGem = queryPromptContext(repoDir, promptStr, opts);
        const cap = (opts.fastProfile || opts.narrowPrompt) ? 3 : 4;
        const rawGem = askGem ? relevantRetrieval(askGem, {}, cap, { ...opts, prompt: promptStr }) || "" : "";
        const ctxGem = fitAgyEphemeral(rawGem, 12000);
        const matched = Boolean(ctxGem);
        const hookBytes = Buffer.byteLength(ctxGem || "", "utf8");
        const hookTokGem = estimateBpeTokens(ctxGem, true);
        const t0DeltaTokGem = matched ? (agyRuleTokens + hookTokGem) : 0;
        let ncGem = needCoverage(ctxGem, g, needSpec);
        if (zeroIfUnmatched && ncGem.needW === 0) {
            ncGem = { ...ncGem, needCov: 0, locCov: 0 };
        }
        return { id, suite, t0DeltaTok: t0DeltaTokGem, hookTok: hookTokGem, hookBytes, hasFencedCode: /```/.test(ctxGem), isEdit, ...ncGem };
    };
    const gemFeat = computeProfile({});
    const fastFeat = computeProfile({ fastProfile: true });
    const xhighFeat = computeProfile({ xhighProfile: true });
    const plannerFeat = computeProfile({ planMode: true, narrowPrompt: false, fastProfile: false });
    const executorFeat = computeProfile({ planMode: false, narrowPrompt, fastProfile: true });
    GEMINI_FEATURES.set(id, gemFeat);
    FAST_GEMINI_FEATURES.set(id, fastFeat);
    XHIGH_GEMINI_FEATURES.set(id, xhighFeat);
    ORCH_PLANNER_FEATURES.set(id, plannerFeat);
    ORCH_EXECUTOR_FEATURES.set(id, executorFeat);
    return gemFeat;
}

function evaluateFamilies(rows, families, featuresMap, scoreLabel) {
    const feat = (r) => (typeof featuresMap === "function" ? featuresMap(r) : featuresMap.get(r.id));
    const turnX = (f) => [1, 1 - f.needCov, 1 - f.locCov, f.isEdit ? 1 : 0];
    const summary = [];
    for (const family of families) {
        const R = rows.filter((r) => r.family === family && feat(r));
        if (!R.length) continue;
        const cost = fitFamily(R, (r) => (r.arm === "plexer" ? feat(r).t0DeltaTok : 0));
        const P = R.filter((r) => r.arm === "plexer");
        const train = P.filter((r) => !HOLDOUT.has(r.id));
        let tc = TURN_MODEL[family];
        if (!tc || CALIBRATE) {
            tc = ols(train.map((r) => turnX(feat(r))), train.map((r) => r.turns), 0.5);
            if (tc[1] < 0) {
                const c3 = ols(train.map((r) => { const f = feat(r); return [1, 1 - f.locCov, f.isEdit ? 1 : 0]; }), train.map((r) => r.turns), 0.5);
                tc = [c3[0], 0, Math.max(0, c3[1]), c3[2]];
            } else if (tc[2] < 0) {
                const c3 = ols(train.map((r) => { const f = feat(r); return [1, 1 - f.needCov, f.isEdit ? 1 : 0]; }), train.map((r) => r.turns), 0.5);
                tc = [c3[0], Math.max(0, c3[1]), 0, c3[2]];
            }
            TURN_MODEL[family] = tc;
        }
        const err = (set) => set.reduce((a, r) => a + Math.abs(Math.max(0, dot(tc, turnX(feat(r)))) - r.turns), 0) / Math.max(1, set.length);
        const hold = P.filter((r) => HOLDOUT.has(r.id));
        let est = { turns: 0, wallMs: 0, cumIn: 0, uncIn: 0, cost: 0, usd: 0 };
        let live = { turns: 0, wallMs: 0, cumIn: 0, uncIn: 0, cost: 0, usd: 0 };
        for (const r of P) {
            const f = feat(r);
            const turns = Math.max(0, dot(tc, turnX(f)));
            const p = predict(cost, turns, f.t0DeltaTok);
            est.turns += turns;
            est.wallMs += p.wallMs;
            est.cumIn += p.cumIn;
            est.uncIn += p.uncIn;
            est.cost += p.cost;
            est.usd += p.usd;
            live.turns += r.turns;
            live.wallMs += r.ms;
            live.cumIn += r.cum;
            live.uncIn += r.unc;
            live.cost += r.cost;
            live.usd += r.usd;
        }
        const C = R.filter((r) => r.arm === "cold");
        const coldMs = C.reduce((a, r) => a + r.ms, 0);
        const coldCum = C.reduce((a, r) => a + r.cum, 0);
        const coldUnc = C.reduce((a, r) => a + r.unc, 0);
        const coldCost = C.reduce((a, r) => a + r.cost, 0);
        const coldUsd = C.reduce((a, r) => a + r.usd, 0);
        if (process.argv.includes("--coef")) console.log(`${family} cum coef ${JSON.stringify(cost.cum.c.map((v) => +v.toFixed(3)))} unc coef ${JSON.stringify(cost.unc.c.map((v) => +v.toFixed(3)))}`);
        console.log(
            `${family.padEnd(15)} turn-model [${tc.map((v) => v.toFixed(2)).join(", ")}] MAE train=${err(train).toFixed(2)} holdout=${err(hold).toFixed(2)} | ` +
                `wall R²=${cost.wall.r2.toFixed(2)} cum R²=${cost.cum.r2.toFixed(2)} unc R²=${cost.unc.r2.toFixed(2)}`
        );
        console.log(
            `  plexer EstTurns=${est.turns.toFixed(1)} (live-at-record ${live.turns}) | EstUsd=$${est.usd.toFixed(2)} (live $${live.usd.toFixed(2)}, cold $${coldUsd.toFixed(2)} → ${pct(coldUsd, est.usd)}) | ` +
                `EstWall=${(est.wallMs / 1000).toFixed(1)}s (live ${(live.wallMs / 1000).toFixed(1)}s, cold ${(coldMs / 1000).toFixed(1)}s → ${pct(coldMs, est.wallMs)}) | ` +
                `EstUncached=${(est.uncIn / 1000).toFixed(0)}k (live ${(live.uncIn / 1000).toFixed(0)}k, cold ${(coldUnc / 1000).toFixed(0)}k → ${pct(coldUnc, est.uncIn)}) | ` +
                `EstCost=${(est.cost / 1000).toFixed(0)}k (live ${(live.cost / 1000).toFixed(0)}k, cold ${(coldCost / 1000).toFixed(0)}k → ${pct(coldCost, est.cost)}) | ` +
                `EstCum=${(est.cumIn / 1000).toFixed(0)}k (live ${(live.cumIn / 1000).toFixed(0)}k, cold ${(coldCum / 1000).toFixed(0)}k → ${pct(coldCum, est.cumIn)})`
        );
        if (family.startsWith("orch-")) {
            printOrchRoleBreakdown(P, tc, turnX, cost, est, family);
        }
        summary.push({ family, est, coldMs, coldCum, coldUnc, coldCost, coldUsd });
    }
    if (summary.length) {
        const u$ = summary.reduce((a, s) => a + s.est.usd, 0);
        const cu$ = summary.reduce((a, s) => a + s.coldUsd, 0);
        const w = summary.reduce((a, s) => a + s.est.wallMs, 0);
        const cw = summary.reduce((a, s) => a + s.coldMs, 0);
        const u = summary.reduce((a, s) => a + s.est.uncIn, 0);
        const cu = summary.reduce((a, s) => a + s.coldUnc, 0);
        const k = summary.reduce((a, s) => a + s.est.cost, 0);
        const ck = summary.reduce((a, s) => a + s.coldCost, 0);
        const c = summary.reduce((a, s) => a + s.est.cumIn, 0);
        const cc = summary.reduce((a, s) => a + s.coldCum, 0);
        const label = scoreLabel.padEnd(13);
        console.log(
            `${label} EstUsd vs cold ${pct(cu$, u$)} | EstWall vs cold ${pct(cw, w)} | EstUncached vs cold ${pct(cu, u)} | EstCost vs cold ${pct(ck, k)} | EstCum vs cold ${pct(cc, c)}  (lower is better; gate: must not regress)`
        );
    }
}

function printOrchRoleBreakdown(plexerRows, tc, turnX, costModel, totalEst, family) {
    const taskIds = plexerRows.map((r) => r.id);
    const planFeats = taskIds.map((id) => ORCH_PLANNER_FEATURES.get(id)).filter(Boolean);
    const execFeats = taskIds.map((id) => ORCH_EXECUTOR_FEATURES.get(id)).filter(Boolean);
    if (!planFeats.length || !execFeats.length) return;

    const avg = (arr, k) => arr.reduce((a, x) => a + (x[k] || 0), 0) / Math.max(1, arr.length);
    const planNeed = avg(planFeats, "needCov") * 100;
    const planLoc = avg(planFeats, "locCov") * 100;
    const execNeed = avg(execFeats, "needCov") * 100;
    const execLoc = avg(execFeats, "locCov") * 100;

    // Use live modelBreakdown shares when recorded; otherwise attribute using Planner vs Executor pricing & role turns.
    const livePlannerUsd = plexerRows.reduce((a, r) => a + (r.plannerUsd || 0), 0);
    const liveExecutorUsd = plexerRows.reduce((a, r) => a + (r.executorUsd || 0), 0);
    const hasLiveSplit = livePlannerUsd + liveExecutorUsd > 0;
    let planCostShare;
    let planTurnShare;
    let splitMode;
    if (hasLiveSplit) {
        planCostShare = livePlannerUsd / (livePlannerUsd + liveExecutorUsd);
        const livePlannerOut = plexerRows.reduce((a, r) => a + (r.plannerOut || 0), 0);
        const liveExecutorOut = plexerRows.reduce((a, r) => a + (r.executorOut || 0), 0);
        planTurnShare = livePlannerOut + liveExecutorOut > 0 ? livePlannerOut / (livePlannerOut + liveExecutorOut) : 0.3;
        splitMode = "live-breakdown";
    } else {
        const plannerPrice = MODEL_PRICING_USD_PER_M["frontier-a"]?.output || 15;
        const executorPrice = MODEL_PRICING_USD_PER_M["frontier-b"]?.output || 3;
        // Planner typically runs ~1-2 planning turns; Executor runs remaining execution turns.
        let planTurnsSum = 0;
        let execTurnsSum = 0;
        for (const r of plexerRows) {
            const pf = ORCH_PLANNER_FEATURES.get(r.id);
            const ef = ORCH_EXECUTOR_FEATURES.get(r.id);
            const pt = pf ? Math.max(1, Math.min(2, dot(tc, turnX(pf)) * 0.25)) : 1;
            const totalT = ef ? Math.max(pt + 0.5, dot(tc, turnX(ef))) : Math.max(pt + 0.5, r.turns || 2);
            planTurnsSum += pt;
            execTurnsSum += Math.max(0.5, totalT - pt);
        }
        const totalRoleTurns = Math.max(1, planTurnsSum + execTurnsSum);
        planTurnShare = planTurnsSum / totalRoleTurns;
        const planWeighted = planTurnsSum * plannerPrice;
        const execWeighted = execTurnsSum * executorPrice;
        planCostShare = planWeighted / Math.max(1e-9, planWeighted + execWeighted);
        splitMode = "role-modeled";
    }

    const execCostShare = 1 - planCostShare;
    const execTurnShare = 1 - planTurnShare;
    const planLabel = family.includes("xhigh") ? "Planner  (frontier-a-xhigh)" : "Planner  (frontier-a-high) ";
    const execLabel = family.includes("xhigh") ? "Executor (frontier-b-xhigh)  " : "Executor (frontier-b-high)   ";

    console.log(
        `    ${planLabel} [${splitMode}] | NeedCov=${planNeed.toFixed(1)}% LocCov=${planLoc.toFixed(1)}% | ` +
            `EstTurns=${(totalEst.turns * planTurnShare).toFixed(1)} | ` +
            `EstWall=${((totalEst.wallMs * planTurnShare) / 1000).toFixed(1)}s | ` +
            `EstCost=${((totalEst.cost * planCostShare) / 1000).toFixed(0)}k ($${(totalEst.usd * planCostShare).toFixed(2)})`
    );
    console.log(
        `    ${execLabel} [${splitMode}] | NeedCov=${execNeed.toFixed(1)}% LocCov=${execLoc.toFixed(1)}% | ` +
            `EstTurns=${(totalEst.turns * execTurnShare).toFixed(1)} | ` +
            `EstWall=${((totalEst.wallMs * execTurnShare) / 1000).toFixed(1)}s | ` +
            `EstCost=${((totalEst.cost * execCostShare) / 1000).toFixed(0)}k ($${(totalEst.usd * execCostShare).toFixed(2)})`
    );
}

/**
 * Calibrate predicted plexer-arm turns from NeedCov against the recorded live runs,
 * then convert to wall time / cumulative input with the per-family cost model.
 * Fit on non-holdout tasks only; holdout error is reported separately.
 */
function predictLive() {
    const rows = loadRows();
    if (!rows.length || !FEATURES.size) return;
    console.log("\n=== Live-calibrated predictions (cost model + NeedCov turn model) ===");
    evaluateFamilies(rows, ["opus", "sonnet"], FEATURES, "SCORE");
    if (GEMINI_FEATURES.size) {
        evaluateFamilies(rows, ["frontier-a-medium", "frontier-d-medium", "frontier-b-medium"], (r) => (r.family === "frontier-b-medium" ? FAST_GEMINI_FEATURES : GEMINI_FEATURES).get(r.id), "GEMINI_SCORE");
        evaluateFamilies(
            rows,
            ["orch-frontier-a-b-high", "orch-frontier-a-high-b-xhigh", "orch-frontier-a-b-xhigh"],
            (r) => (r.family === "orch-frontier-a-b-xhigh" ? XHIGH_GEMINI_FEATURES : GEMINI_FEATURES).get(r.id),
            "ORCH_SCORE",
        );
    }
    if (CALIBRATE) {
        writeFileSync(TURN_MODEL_PATH, JSON.stringify({ calibrated: new Date().toISOString(), features: "[1, 1-needCov, 1-locCov, isEdit]", ...TURN_MODEL }, null, 1) + "\n");
        console.log(`calibrated turn model → ${TURN_MODEL_PATH}`);
    }
}

const pct = (base, v) => `${(((v - base) / base) * 100).toFixed(1)}%`;

function needCols(nc) {
    return `${(nc.needCov * 100).toFixed(0).padStart(3)}% | ${(nc.locCov * 100).toFixed(0).padStart(3)}%`;
}

function evalSuite() {
    const t0Start = performance.now();
    console.log("=== Suite 1: T1–T12 (Diagnosis, Caller Blast-Radius, & Code Edits) ===");
    console.log("Task | Cat       | HookB  | T0DeltaTok | FileRec | TokCov  | Need | Loc  | EstTurns | EstT0CumTax | HitPointers");

    let tHookBytesSum = 0;
    let t0DeltaSum = 0;
    let tFileRecSum = 0;
    let tTokCovSum = 0;
    let tEstTaxSum = 0;
    let tCount = 0;

    for (const t of TASKS) {
        const repoDir = existsSync(`/tmp/plexer-ab-base/indexed/${t.repo}`)
            ? `/tmp/plexer-ab-base/indexed/${t.repo}`
            : `/tmp/plexer-ab-opus-plexer/${t.repo}`;
        if (!existsSync(repoDir)) continue;
        tCount++;
        const g = loadGraphCached(contextDirFor(repoDir));
        const orient = g ? formatOrientation(g) : "";
        const promptStr = t.prompt(repoDir);
        const askObj = queryPromptContext(repoDir, promptStr);
        const ctx = askObj ? relevantRetrieval(askObj, {}) || "" : "";
        const hookBytes = Buffer.byteLength(ctx, "utf8");
        const orientTok = estimateBpeTokens(orient, false);
        const hookTok = estimateBpeTokens(ctx, true);
        const t0DeltaTok = skillTokens + orientTok + hookTok;

        const oracle = T_ORACLE[t.id];
        const hitFiles = new Set((askObj?.hits || []).map((h) => (h.pointer || "").split(":")[0]));
        const matchedFiles = oracle.files.filter((f) => hitFiles.has(f) || ctx.includes(f));
        const fileRec = matchedFiles.length / oracle.files.length;
        const matchedToks = oracle.tokens.filter((tk) => ctx.toLowerCase().includes(tk.toLowerCase()));
        const tokCov = matchedToks.length / oracle.tokens.length;

        const nc = recordFeatures(t.id, "T", ctx, g, t0DeltaTok, hookTok, t.category === "code-edit");
        recordGeminiFeatures(t.id, "T", repoDir, promptStr, g, orientTok, t.category === "code-edit");
        const missingPenaltyTurns = (1 - fileRec) * 2 + (1 - tokCov) * 1.5;
        const estTurns = Math.max(1, Math.round(oracle.expectedTurns + missingPenaltyTurns));
        const estTax = t0DeltaTok * estTurns;

        tHookBytesSum += hookBytes;
        t0DeltaSum += t0DeltaTok;
        tFileRecSum += fileRec;
        tTokCovSum += tokCov;
        tEstTaxSum += estTax;

        const ptrs = (askObj?.hits || [])
            .map((h) => `${h.pointer}${h.code ? `[${Buffer.byteLength(h.code, "utf8")}B]` : ""}`)
            .join(", ");
        console.log(
            `${t.id.padEnd(4)} | ${t.category.slice(0, 9).padEnd(9)} | ${String(hookBytes).padStart(5)}B | ` +
                `+${String(t0DeltaTok).padStart(5)} tok | ${`${matchedFiles.length}/${oracle.files.length}`.padStart(7)} | ` +
                `${`${matchedToks.length}/${oracle.tokens.length}`.padStart(7)} | ${needCols(nc)} | ${String(estTurns).padStart(8)} | ` +
                `+${(estTax / 1000).toFixed(1).padStart(6)}k | ${ptrs}`
        );
    }

    if (tCount > 0) {
        console.log(
            `TOTAL T1-T12: Hook=${(tHookBytesSum / 1000).toFixed(1)}kB | AvgT0Delta=+${Math.round(t0DeltaSum / tCount)} tok | ` +
                `AvgFileRec=${((tFileRecSum / tCount) * 100).toFixed(1)}% | AvgTokCov=${((tTokCovSum / tCount) * 100).toFixed(1)}% | ` +
                `TotalEstT0CumTax=+${(tEstTaxSum / 1000).toFixed(1)}k tok\n`
        );
    }

    console.log("=== Suite 2: SWE-bench Pro S1–S8 (Multi-File Python, Go, JS, TS Edits) ===");
    console.log("Task | Lang       | HookB  | T0DeltaTok | GoldFileRec | SymCov  | Need | Loc  | EstTurns | EstT0CumTax | HitPointers");

    let sHookBytesSum = 0;
    let s0DeltaSum = 0;
    let sFileRecSum = 0;
    let sSymCovSum = 0;
    let sEstTaxSum = 0;
    let sCount = 0;

    for (const t of SWEBENCH_TASKS) {
        const repoDir = `/tmp/plexer-swebench-base/indexed/${t.id}`;
        if (!existsSync(repoDir)) continue;
        sCount++;
        const g = loadGraphCached(contextDirFor(repoDir));
        const orient = g ? formatOrientation(g) : "";
        const instr = t.instruction_md.replace(/\/app\b/g, repoDir).replace(/\/testbed\b/g, repoDir).trim();
        const promptStr = [`Working directory: ${repoDir}`, "", instr].join("\n");
        const askObj = queryPromptContext(repoDir, promptStr);
        const ctx = askObj ? relevantRetrieval(askObj, {}) || "" : "";
        const hookBytes = Buffer.byteLength(ctx, "utf8");
        const orientTok = estimateBpeTokens(orient, false);
        const hookTok = estimateBpeTokens(ctx, true);
        const t0DeltaTok = skillTokens + orientTok + hookTok;

        const GOLD_OVERRIDE = {
            S1: ["qutebrowser/browser/webkit/network/networkreply.py"],
            S4: ["internal/storage/cache/cache.go", "internal/storage/storage.go"],
            S6: ["src/posts/queue.js", "src/topics/merge.js"],
        };
        const goldFiles = (GOLD_OVERRIDE[t.id] || t.gold_files || []).filter(
            (f) => !/test/i.test(f) && !f.startsWith("changelogs/") && !f.endsWith(".md") && !f.endsWith(".yml")
        );
        const hitFiles = new Set((askObj?.hits || []).map((h) => (h.pointer || "").split(":")[0]));
        const matchedGold = goldFiles.filter((f) => hitFiles.has(f) || ctx.includes(f));
        const fileRec = goldFiles.length ? matchedGold.length / goldFiles.length : 1;

        const patchSyms = extractPatchSymbols(t.patch);
        const matchedSyms = patchSyms.filter((s) => ctx.includes(s));
        const symCov = patchSyms.length ? matchedSyms.length / patchSyms.length : 1;

        const nc = recordFeatures(t.id, "S", ctx, g, t0DeltaTok, hookTok, true);
        recordGeminiFeatures(t.id, "S", repoDir, promptStr, g, orientTok, true);
        const baseTurns = Math.max(2, goldFiles.length);
        const missingPenalty = (1 - fileRec) * 3 + (1 - symCov) * 1.5;
        const estTurns = Math.round(baseTurns + missingPenalty);
        const estTax = t0DeltaTok * estTurns;

        sHookBytesSum += hookBytes;
        s0DeltaSum += t0DeltaTok;
        sFileRecSum += fileRec;
        sSymCovSum += symCov;
        sEstTaxSum += estTax;

        const ptrs = (askObj?.hits || [])
            .map((h) => `${h.pointer}${h.code ? `[${Buffer.byteLength(h.code, "utf8")}B]` : ""}`)
            .join(", ");
        console.log(
            `${t.id.padEnd(4)} | ${t.repo_language.slice(0, 10).padEnd(10)} | ${String(hookBytes).padStart(5)}B | ` +
                `+${String(t0DeltaTok).padStart(5)} tok | ${`${matchedGold.length}/${goldFiles.length}`.padStart(11)} | ` +
                `${`${matchedSyms.length}/${patchSyms.length}`.padStart(7)} | ${needCols(nc)} | ${String(estTurns).padStart(8)} | ` +
                `+${(estTax / 1000).toFixed(1).padStart(6)}k | ${ptrs}`
        );
    }

    if (sCount > 0) {
        console.log(
            `TOTAL S1-S8 : Hook=${(sHookBytesSum / 1000).toFixed(1)}kB | AvgT0Delta=+${Math.round(s0DeltaSum / sCount)} tok | ` +
                `AvgGoldFileRec=${((sFileRecSum / sCount) * 100).toFixed(1)}% | AvgSymCov=${((sSymCovSum / sCount) * 100).toFixed(1)}% | ` +
                `TotalEstT0CumTax=+${(sEstTaxSum / 1000).toFixed(1)}k tok\n`
        );
    }

    console.log("=== Suite 3: Large-Repo & Discriminative Suite L1–L8 (Go, TS, Python, JS) ===");
    console.log("Task | Lang (Size)     | HookB  | T0DeltaTok | GoldFileRec | TokCov  | Need | Loc  | EstTurns | EstT0CumTax | HitPointers");

    let lHookBytesSum = 0;
    let l0DeltaSum = 0;
    let lFileRecSum = 0;
    let lTokCovSum = 0;
    let lEstTaxSum = 0;
    let lCount = 0;

    for (const t of LARGE_TASKS) {
        const repoDir = `/tmp/plexer-swebench-base/indexed/${t.baseId}`;
        if (!existsSync(repoDir)) continue;
        lCount++;
        const g = loadGraphCached(contextDirFor(repoDir));
        const orient = g ? formatOrientation(g) : "";
        const promptStr = t.prompt(repoDir);
        const askObj = queryPromptContext(repoDir, promptStr);
        const ctx = askObj ? relevantRetrieval(askObj, {}) || "" : "";
        const hookBytes = Buffer.byteLength(ctx, "utf8");
        const orientTok = estimateBpeTokens(orient, false);
        const hookTok = estimateBpeTokens(ctx, true);
        const t0DeltaTok = skillTokens + orientTok + hookTok;

        const goldFiles = t.goldFiles || [];
        const hitFiles = new Set((askObj?.hits || []).map((h) => (h.pointer || "").split(":")[0]));
        const matchedGold = goldFiles.filter((f) => hitFiles.has(f) || ctx.includes(f));
        const fileRec = goldFiles.length ? matchedGold.length / goldFiles.length : 1;

        const oracleTokens = t.oracleTokens || [];
        const matchedToks = oracleTokens.filter((tk) => ctx.toLowerCase().includes(tk.toLowerCase()));
        const tokCov = oracleTokens.length ? matchedToks.length / oracleTokens.length : 1;

        const nc = recordFeatures(t.id, "L", ctx, g, t0DeltaTok, hookTok, t.category === "code-edit");
        recordGeminiFeatures(t.id, "L", repoDir, promptStr, g, orientTok, t.category === "code-edit");
        const missingPenalty = (1 - fileRec) * 2.5 + (1 - tokCov) * 1.5;
        const estTurns = Math.max(1, Math.round((t.expectedTurns || 2) + missingPenalty));
        const estTax = t0DeltaTok * estTurns;

        lHookBytesSum += hookBytes;
        l0DeltaSum += t0DeltaTok;
        lFileRecSum += fileRec;
        lTokCovSum += tokCov;
        lEstTaxSum += estTax;

        const ptrs = (askObj?.hits || [])
            .map((h) => `${h.pointer}${h.code ? `[${Buffer.byteLength(h.code, "utf8")}B]` : ""}`)
            .join(", ");
        const langSize = `${t.language.slice(0, 6)} (${t.sizeBucket[0].toUpperCase()}:${t.repoFiles})`.padEnd(15);
        console.log(
            `${t.id.padEnd(4)} | ${langSize} | ${String(hookBytes).padStart(5)}B | ` +
                `+${String(t0DeltaTok).padStart(5)} tok | ${`${matchedGold.length}/${goldFiles.length}`.padStart(11)} | ` +
                `${`${matchedToks.length}/${oracleTokens.length}`.padStart(7)} | ${needCols(nc)} | ${String(estTurns).padStart(8)} | ` +
                `+${(estTax / 1000).toFixed(1).padStart(6)}k | ${ptrs}`
        );
    }

    if (lCount > 0) {
        console.log(
            `TOTAL L1-L8 : Hook=${(lHookBytesSum / 1000).toFixed(1)}kB | AvgT0Delta=+${Math.round(l0DeltaSum / lCount)} tok | ` +
                `AvgGoldFileRec=${((lFileRecSum / lCount) * 100).toFixed(1)}% | AvgTokCov=${((lTokCovSum / lCount) * 100).toFixed(1)}% | ` +
                `TotalEstT0CumTax=+${(lEstTaxSum / 1000).toFixed(1)}k tok\n`
        );
    }

    console.log("=== Suite 4: De-Leaked v2 Multi-Scale Suite V1–V14 & Negative Controls N1–N4 ===");
    console.log("Task | Tier/Split   | HookB  | T0DeltaTok | GoldFileRec | SymCov  | Need | Loc  | EstTurns | EstT0CumTax | Status / HitPointers");

    const resolveV2RepoDir = (t) => {
        if (t.baseId === "v2:plexer") {
            return join(V2_BASE_DIR, "indexed", "plexer-v2");
        }
        if (typeof t.baseId === "string" && t.baseId.startsWith("ab:")) {
            return join(AB_BASE_DIR, "indexed", t.baseId.slice(3));
        }
        if (typeof t.baseId === "string" && t.baseId.startsWith("swe:")) {
            return join(SWEBENCH_BASE_DIR, "indexed", t.baseId.slice(4));
        }
        if (t.baseId === "pocketbase") {
            return join(SWEBENCH_BASE_DIR, "indexed", "pocketbase");
        }
        return join(V2_BASE_DIR, "indexed", t.baseId || t.repo);
    };

    let vHookBytesSum = 0;
    let v0DeltaSum = 0;
    let vFileRecSum = 0;
    let vSymCovSum = 0;
    let vEstTaxSum = 0;
    let vCount = 0;
    let vPosCount = 0;
    let vMissingRepos = 0;
    const v2TierStats = {};
    const v2HoldoutStats = { count: 0, hookBytes: 0, fileRec: 0, symCov: 0, needCov: 0, locCov: 0 };

    for (const t of ALL_V2_TASKS) {
        const repoDir = resolveV2RepoDir(t);
        if (!existsSync(repoDir)) {
            vMissingRepos++;
            continue;
        }
        vCount++;
        const g = loadGraphCached(contextDirFor(repoDir));
        const orient = g ? formatOrientation(g) : "";
        const promptStr = t.prompt(repoDir);
        const askObj = queryPromptContext(repoDir, promptStr);
        const ctx = askObj ? relevantRetrieval(askObj, {}) || "" : "";
        const hookBytes = Buffer.byteLength(ctx, "utf8");
        const orientTok = estimateBpeTokens(orient, false);
        const hookTok = estimateBpeTokens(ctx, true);
        const t0DeltaTok = ctx ? skillTokens + orientTok + hookTok : 0;

        const goldFiles = t.goldFiles || [];
        const hitFiles = new Set((askObj?.hits || []).map((h) => (h.pointer || "").split(":")[0]));
        const matchedGold = goldFiles.filter((f) => hitFiles.has(f) || ctx.includes(f));
        const fileRec = goldFiles.length ? matchedGold.length / goldFiles.length : 1;

        const goldSyms = t.goldSymbols || [];
        const matchedSyms = goldSyms.filter((s) => ctx.toLowerCase().includes(s.toLowerCase()));
        const symCov = goldSyms.length ? matchedSyms.length / goldSyms.length : 1;

        const isEdit = t.category === "code-edit" || t.category === "local-typo";
        const v2Suite = t.negativeControl ? "V2_NEG" : "V2";
        const synthNeed = NEEDED[t.id] ? null : synthesizeV2Need(t, g);
        const zeroIfUnmatched = !t.negativeControl && (goldFiles.length > 0 || goldSyms.length > 0);
        const nc = recordFeatures(t.id, v2Suite, ctx, g, t0DeltaTok, hookTok, isEdit, synthNeed, zeroIfUnmatched);
        const gemFeat = recordGeminiFeatures(t.id, v2Suite, repoDir, promptStr, g, orientTok, isEdit, synthNeed, zeroIfUnmatched);
        const planFeat = ORCH_PLANNER_FEATURES.get(t.id);
        const execFeat = ORCH_EXECUTOR_FEATURES.get(t.id);

        const hasFencedCode = (s) => /```/.test(String(s || ""));
        const isStrictZeroNeg = t.negativeControl && t.category !== "ambiguous-symbol";
        if (t.negativeControl) {
            const maxAllow = isStrictZeroNeg ? 0 : 800;
            const claudeFail = hookBytes > maxAllow || (!isStrictZeroNeg && hasFencedCode(ctx));
            const gemFail = (gemFeat?.hookBytes || 0) > maxAllow || (!isStrictZeroNeg && gemFeat?.hasFencedCode);
            const planFail = (planFeat?.hookBytes || 0) > maxAllow || (!isStrictZeroNeg && planFeat?.hasFencedCode);
            const execFail = (execFeat?.hookBytes || 0) > maxAllow || (!isStrictZeroNeg && execFeat?.hasFencedCode);
            NEGATIVE_CONTROL_EMISSIONS.push({
                id: t.id,
                category: t.category,
                strictZero: isStrictZeroNeg,
                claudeBytes: hookBytes,
                geminiBytes: gemFeat?.hookBytes || 0,
                plannerBytes: planFeat?.hookBytes || 0,
                executorBytes: execFeat?.hookBytes || 0,
                passed: !claudeFail && !gemFail && !planFail && !execFail,
            });
        } else {
            vPosCount++;
            vFileRecSum += fileRec;
            vSymCovSum += symCov;
            const tierBucket = (v2TierStats[t.tier] ??= { count: 0, hookBytes: 0, fileRec: 0, symCov: 0, needCov: 0, locCov: 0 });
            tierBucket.count++;
            tierBucket.hookBytes += hookBytes;
            tierBucket.fileRec += fileRec;
            tierBucket.symCov += symCov;
            tierBucket.needCov += nc.needCov;
            tierBucket.locCov += nc.locCov;
            if (t.holdout) {
                v2HoldoutStats.count++;
                v2HoldoutStats.hookBytes += hookBytes;
                v2HoldoutStats.fileRec += fileRec;
                v2HoldoutStats.symCov += symCov;
                v2HoldoutStats.needCov += nc.needCov;
                v2HoldoutStats.locCov += nc.locCov;
            }
        }

        const missingPenalty = (1 - fileRec) * 2.5 + (1 - symCov) * 1.5;
        const estTurns = t.negativeControl ? 1 : Math.max(1, Math.round(Math.max(2, goldFiles.length) + missingPenalty));
        const estTax = t0DeltaTok * estTurns;

        vHookBytesSum += hookBytes;
        v0DeltaSum += t0DeltaTok;
        vEstTaxSum += estTax;

        const splitTag = t.negativeControl ? "NEG" : t.holdout ? "HLD" : "TRN";
        const tierLabel = `${t.tier.slice(0, 6)}[${splitTag}]`.padEnd(12);
        const needStr = t.negativeControl ? " -- |  --" : needCols(nc);
        const negItem = t.negativeControl ? NEGATIVE_CONTROL_EMISSIONS.at(-1) : null;
        const ptrs = t.negativeControl
            ? `${negItem?.passed ? (isStrictZeroNeg ? "PASS 0B" : `PASS ptr<=800B (C=${hookBytes}B, G=${gemFeat?.hookBytes || 0}B)`) : `FAIL ROI Turn-0 (Claude=${hookBytes}B, Gem=${gemFeat?.hookBytes || 0}B, Plan=${planFeat?.hookBytes || 0}B, Exec=${execFeat?.hookBytes || 0}B)`}`
            : (askObj?.hits || [])
                  .map((h) => `${h.pointer}${h.code ? `[${Buffer.byteLength(h.code, "utf8")}B]` : ""}`)
                  .join(", ");
        console.log(
            `${t.id.padEnd(4)} | ${tierLabel} | ${String(hookBytes).padStart(5)}B | ` +
                `+${String(t0DeltaTok).padStart(5)} tok | ${`${matchedGold.length}/${goldFiles.length}`.padStart(11)} | ` +
                `${`${matchedSyms.length}/${goldSyms.length}`.padStart(7)} | ${needStr} | ${String(estTurns).padStart(8)} | ` +
                `+${(estTax / 1000).toFixed(1).padStart(6)}k | ${ptrs}`
        );
    }

    if (vCount > 0) {
        console.log(
            `TOTAL V2 (${vCount}/${ALL_V2_TASKS.length}): Hook=${(vHookBytesSum / 1000).toFixed(1)}kB | AvgT0Delta=+${Math.round(v0DeltaSum / vCount)} tok | ` +
                `AvgGoldFileRec=${((vFileRecSum / Math.max(1, vPosCount)) * 100).toFixed(1)}% | AvgSymCov=${((vSymCovSum / Math.max(1, vPosCount)) * 100).toFixed(1)}% | ` +
                `TotalEstT0CumTax=+${(vEstTaxSum / 1000).toFixed(1)}k tok`
        );
        for (const tier of ["small", "medium", "large", "mega"]) {
            const b = v2TierStats[tier];
            if (!b) continue;
            console.log(
                `  V2_${tier.toUpperCase().padEnd(6)} (n=${b.count}): AvgHook=${Math.round(b.hookBytes / b.count)}B | ` +
                    `FileRec=${((b.fileRec / b.count) * 100).toFixed(1)}% | SymCov=${((b.symCov / b.count) * 100).toFixed(1)}% | ` +
                    `NeedCov=${((b.needCov / b.count) * 100).toFixed(1)}% | LocCov=${((b.locCov / b.count) * 100).toFixed(1)}%`
            );
        }
        if (v2HoldoutStats.count > 0) {
            const h = v2HoldoutStats;
            console.log(
                `  V2_HOLDOUT (n=${h.count}): AvgHook=${Math.round(h.hookBytes / h.count)}B | ` +
                    `FileRec=${((h.fileRec / h.count) * 100).toFixed(1)}% | SymCov=${((h.symCov / h.count) * 100).toFixed(1)}% | ` +
                    `NeedCov=${((h.needCov / h.count) * 100).toFixed(1)}% | LocCov=${((h.locCov / h.count) * 100).toFixed(1)}%`
            );
        } else {
            console.log(`  V2_HOLDOUT (n=0/3 present — run \`node bench/eval-fast.js --ensure-v2\` to evaluate V3/V12/V14)`);
        }
    }

    if (NEGATIVE_CONTROL_EMISSIONS.length > 0) {
        const failedNegs = NEGATIVE_CONTROL_EMISSIONS.filter((n) => !n.passed);
        console.log(
            `N1-N4 ROI Turn-0 Gate: ${failedNegs.length === 0 ? "PASS" : "FAIL"} (${NEGATIVE_CONTROL_EMISSIONS.length - failedNegs.length}/${NEGATIVE_CONTROL_EMISSIONS.length} compliant: N1/N3/N4=0B, N2<=800B pointers-only; ${failedNegs.length} flagged)`
        );
    }

    const elapsedMs = Math.round(performance.now() - t0Start);
    console.log(`\nCompleted ${tCount + sCount + lCount + vCount}-task offline evaluation in ${elapsedMs}ms ($0 API cost).`);
    const missingTotal = (TASKS.length - tCount) + (SWEBENCH_TASKS.length - sCount) + (LARGE_TASKS.length - lCount) + vMissingRepos;
    if (missingTotal > 0) {
        console.log(
            `Base repo status: T=${tCount}/${TASKS.length}, S=${sCount}/${SWEBENCH_TASKS.length}, L=${lCount}/${LARGE_TASKS.length}, V2=${vCount}/${ALL_V2_TASKS.length} present ` +
                `(${missingTotal} missing — run \`node bench/eval-fast.js --ensure-base\` or \`--ensure-v2\` or \`--fixtures-only\`).`
        );
    }
}

async function evalFixturesOnly() {
    const t0Start = performance.now();
    const { buildGraph } = await import("../src/graph/build.js");
    const fixtures = [
        { name: "ts-service", query: "how are JSON web token signatures verified with key rotation", gold: "src/auth/token-verifier.ts" },
        { name: "py-worker", query: "how are scheduled cron tasks ordered by priority heap", gold: "worker/scheduler.py" },
        { name: "go-engine", query: "how are write ahead log records framed and validated", gold: "internal/wal/segment.go" },
        { name: "luau-reactive", query: "how do reactive signals and effects propagate updates", gold: "src/Graph.luau" },
        { name: "rust-compiler", query: "where are schema type references checked for cycles", gold: "src/resolve.rs" },
        { name: "docs-polyglot", query: "how are dependency cycles detected in health checks", gold: "cli/health.js" },
    ];
    console.log("=== Fixtures-Only Offline Turn-0 Evaluation (zero repo leakage) ===");
    const scratch = mkdtempSync(join(tmpdir(), "plexer-eval-fx-"));
    let hits = 0;
    let tokSum = 0;
    try {
        for (const fx of fixtures) {
            const srcDir = resolve(import.meta.dirname, "fixtures", fx.name);
            if (!existsSync(srcDir)) continue;
            const isoDir = join(scratch, fx.name);
            cpSync(srcDir, isoDir, { recursive: true });
            await buildGraph(isoDir, { graphOnly: true, force: true });
            const askObj = queryPromptContext(isoDir, fx.query);
            const ctx = askObj ? relevantRetrieval(askObj, {}) || "" : "";
            const tok = estimateBpeTokens(ctx, true);
            tokSum += tok;
            const hitPtrs = (askObj?.hits || []).map((h) => String(h.pointer || ""));
            const candPtrs = (askObj?.candidateMap || []).map((c) => String(c.pointer || c.path || ""));
            const matched =
                hitPtrs.some((p) => p.includes(fx.gold)) ||
                candPtrs.some((p) => p.includes(fx.gold)) ||
                ctx.includes(fx.gold);
            if (matched) hits += 1;
            console.log(`${fx.name.padEnd(14)} | T0Hook=${String(tok).padStart(4)} tok | GoldMatch=${matched ? "PASS" : "MISS"} | ${fx.gold}`);
        }
    } finally {
        rmSync(scratch, { recursive: true, force: true });
    }
    const ms = Math.round(performance.now() - t0Start);
    console.log(`Fixtures summary: ${hits}/${fixtures.length} gold hits | AvgHook=${Math.round(tokSum / Math.max(1, fixtures.length))} tok | ${ms}ms ($0 API cost).`);
}

if (FIXTURES_ONLY) {
    await evalFixturesOnly();
    process.exit(0);
}

if (process.argv.includes("--ensure-base") || process.argv.includes("--reindex")) {
    const reindex = process.argv.includes("--reindex");
    const abRepos = new Set(TASKS.map((t) => t.repo));
    const sweIds = new Set([...SWEBENCH_TASKS.map((t) => t.id), ...LARGE_TASKS.map((t) => t.baseId)]);
    await ensureAbBaseRepos(abRepos, reindex ? { reindex: true } : {});
    await ensureSwebenchBaseRepos(sweIds, reindex ? { reindex: true } : {});
}
if (process.argv.includes("--ensure-v2")) {
    const reindex = process.argv.includes("--reindex");
    await ensureV2BaseRepos(null, reindex ? { reindex: true } : {});
}

evalSuite();
const avgOf = (map, suite, k) => {
    const xs = [...map.values()].filter((f) => f.suite === suite);
    return xs.reduce((a, f) => a + f[k], 0) / Math.max(1, xs.length);
};
const holdAvgOf = (map, k) => {
    const hold = [...map.values()].filter((f) => HOLDOUT.has(f.id));
    return hold.reduce((a, f) => a + f[k], 0) / Math.max(1, hold.length);
};
console.log(
    `NeedCov  T=${(avgOf(FEATURES, "T", "needCov") * 100).toFixed(1)}% S=${(avgOf(FEATURES, "S", "needCov") * 100).toFixed(1)}% L=${(avgOf(FEATURES, "L", "needCov") * 100).toFixed(1)}% V2=${(avgOf(FEATURES, "V2", "needCov") * 100).toFixed(1)}% holdout=${(holdAvgOf(FEATURES, "needCov") * 100).toFixed(1)}% | ` +
        `LocCov T=${(avgOf(FEATURES, "T", "locCov") * 100).toFixed(1)}% S=${(avgOf(FEATURES, "S", "locCov") * 100).toFixed(1)}% L=${(avgOf(FEATURES, "L", "locCov") * 100).toFixed(1)}% V2=${(avgOf(FEATURES, "V2", "locCov") * 100).toFixed(1)}% holdout=${(holdAvgOf(FEATURES, "locCov") * 100).toFixed(1)}%`
);
console.log(
    `GEMINI_NeedCov T=${(avgOf(GEMINI_FEATURES, "T", "needCov") * 100).toFixed(1)}% S=${(avgOf(GEMINI_FEATURES, "S", "needCov") * 100).toFixed(1)}% L=${(avgOf(GEMINI_FEATURES, "L", "needCov") * 100).toFixed(1)}% V2=${(avgOf(GEMINI_FEATURES, "V2", "needCov") * 100).toFixed(1)}% holdout=${(holdAvgOf(GEMINI_FEATURES, "needCov") * 100).toFixed(1)}% | ` +
        `GEMINI_LocCov T=${(avgOf(GEMINI_FEATURES, "T", "locCov") * 100).toFixed(1)}% S=${(avgOf(GEMINI_FEATURES, "S", "locCov") * 100).toFixed(1)}% L=${(avgOf(GEMINI_FEATURES, "L", "locCov") * 100).toFixed(1)}% V2=${(avgOf(GEMINI_FEATURES, "V2", "locCov") * 100).toFixed(1)}% holdout=${(holdAvgOf(GEMINI_FEATURES, "locCov") * 100).toFixed(1)}%`
);
console.log(
    `ORCH_PLANNER   V2 NeedCov=${(avgOf(ORCH_PLANNER_FEATURES, "V2", "needCov") * 100).toFixed(1)}% LocCov=${(avgOf(ORCH_PLANNER_FEATURES, "V2", "locCov") * 100).toFixed(1)}% | ` +
        `ORCH_EXECUTOR V2 NeedCov=${(avgOf(ORCH_EXECUTOR_FEATURES, "V2", "needCov") * 100).toFixed(1)}% LocCov=${(avgOf(ORCH_EXECUTOR_FEATURES, "V2", "locCov") * 100).toFixed(1)}%`
);
if (process.argv.includes("--missing")) {
    for (const f of FEATURES.values()) {
        const top = f.missing.slice(0, 5).map((m) => `${m.id}(w${m.w},${m.lines}L,${Math.round(m.frac * 100)}%${m.pointed ? ",ptr" : ""})`);
        if (top.length) console.log(`  ${f.id.padEnd(4)} missing: ${top.join("  ")}`);
    }
}
predictLive();
