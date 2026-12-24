#!/usr/bin/env node
/**
 * Live Paired A/B Runner for the Plexer Value Pillars Benchmark Suite (`bench/pillars-ab.js`).
 *
 * Guarantees:
 *  - Verifies `bench/pillars-holdout.lock.json` SHA-256 locks, `src/` anti-gaming checks,
 *    and 0 prompt/repo leakage before launching any agent.
 *  - Supports Codex (`codex-tier-high` / `codex-tier-medium`) and AGY (`frontier-a-high` / `orch-*`) harnesses.
 *  - Supports true 3-turn `--resume` sessions for `multiturn_session` tasks (`PL4`, `PL10`).
 *  - Runs `cold` and `plexer` sequentially in counterbalanced order with 32-hex nonce Turn-1
 *    cache isolation (`checkCrossArmCacheIsolation`) and serial spend enforcement (`createSpendQueue`).
 *  - Grades every arm ONLY via hidden post-exit runtime + structural graders (`task.grade(workDir)`).
 *  - Reports paired statistics (`stats.js`), full-spectrum distributions, per-pillar and per-split
 *    summaries, and stamps reproducible provenance (`collectBenchProvenance`).
 *
 * Usage:
 *   node bench/pillars-ab.js --model codex-tier-high --split train --dry-run
 *   node bench/pillars-ab.js --model frontier-a-high --split all --pillar large_trace --live --max-usd 5
 */
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { cpSync, createWriteStream, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import {
    attachProcessTimeout,
    buildAgyCliArgs,
    buildPlexerAgyHooksJson,
    configureAgyWorktreeArm,
    createSterileBenchHome,
    pickOrchResultMeta,
    resolveAgyModelConfig,
    shutdownBenchDaemon,
} from "./agy-bench-helper.js";
import { auditSourceAntiGaming, auditSuiteLeakage } from "./audit-leakage.js";
import {
    createSterileCodexHome,
    isCodexModelAlias,
    parseCodexTranscript,
    resolveCodexModelConfig,
    runSingleCodexTurn,
} from "./codex-bench-helper.js";
import {
    collectBenchProvenance,
    computeApiCostUsd,
    MODEL_PRICING_USD_PER_M,
    PRICING_TABLE_VERSION,
} from "./cost-model.js";
import { checkCrossArmCacheIsolation, parseTranscript, summarizeCacheOrder } from "./grade.js";
import { createSpendQueue, liveBudget } from "./live-budget.js";
import {
    materializePillarRepo,
    PILLARS,
    PILLARS_HOLDOUT_TASKS,
    PILLARS_TASKS,
    PILLARS_TRAIN_TASKS,
    verifyPillarsHoldoutLockFile,
} from "./pillars-tasks.js";
import { bootstrapPairedPctDeltaCI, median, quantile, wilcoxonSignedRank } from "./stats.js";

const PLEXER_ROOT = resolve(import.meta.dirname, "..");
const PILLARS_TMP_ROOT = process.env.TMPDIR || process.env.PLEXER_V3_TMP_ROOT || "/var/tmp";
const PLEXER_HOOK_CLIENT = join(PLEXER_ROOT, "bin", "plexer-hook-client.cjs");
const AGY_RULE_PATH = join(PLEXER_ROOT, "rules", "AGENTS.md");
const AUTH_OR_QUOTA_ERR_RE =
    /(?:\b429\b|RESOURCE_EXHAUSTED|Third-party quota reached|oauth_not_allowed_for_organization|oauth_org_not_allowed|invalid[_ ]api[_ ]key|authentication\s*(?:failed|required|error)|not\s*logged\s*in)/i;

const BASE_PILLARS_PROMPT = [
    "You are an expert software engineer working directly inside this repository.",
    "Make clean, accurate changes and run targeted tests to verify your work.",
    "Be concise in your final summary.",
].join("\n");

const PILLARS_AB_USAGE = `Usage: node bench/pillars-ab.js [options]

Live Paired A/B Runner for the Plexer Value Pillars Benchmark Suite.

Options:
  --model <alias>          Model alias (e.g. codex-tier-high, frontier-a-high; default: codex-tier-high)
  --models <list>          Comma-separated model aliases
  --split <name>           Task split: train | holdout | all (default: all)
  --pillar <name>          Filter by pillar: ${PILLARS.join(" | ")}
  --tasks <ids>            Comma-separated task IDs (e.g. PL1,PL2,PL6)
  --trials <n>             Paired trials per task (default: 1)
  --concurrency <n>        Parallel task workers, 1-4 (default: 1)
  --timeout-sec <sec>      Per-turn timeout in seconds (default: 360)
  --live                   Allow paid calls with an explicit --max-usd budget
  --max-usd <cap>          Stop launching work at this measured USD total
  --codex-sandbox <mode>   Codex sandbox mode: workspace-write | danger-full-access (default: workspace-write)
  --codex-daemon-dir <dir> Optional extra writable dir for Codex (--add-dir)
  --mcp                    Enable Plexer MCP server on Codex plexer arm (default: off)
  --effort <level>         Override reasoning effort (low|medium|high|xhigh)
  --out <file>             Output JSON path (supports <model> placeholder)
  --dry-run                Verify locks, anti-gaming, and task selection without launching agents
  -h, --help               Print this usage message and exit 0
`;

function parseCliArgs(argv) {
    const getVal = (flag, dflt = null) => {
        const idx = argv.indexOf(flag);
        return idx >= 0 && argv[idx + 1] && !argv[idx + 1].startsWith("--") ? argv[idx + 1] : dflt;
    };
    const help = argv.includes("--help") || argv.includes("-h");
    const rawModels = getVal("--models", null) || getVal("--model", "codex-tier-high");
    const models = rawModels.split(",").map((s) => s.trim()).filter(Boolean);
    const split = getVal("--split", "all");
    const pillar = getVal("--pillar", null);
    const tasksRaw = getVal("--tasks", null);
    const tasks = tasksRaw ? new Set(tasksRaw.split(",").map((s) => s.trim()).filter(Boolean)) : null;
    const trials = Math.max(1, Math.floor(Number(getVal("--trials", "1")) || 1));
    const concurrency = Math.max(1, Math.min(4, Math.floor(Number(getVal("--concurrency", "1")) || 1)));
    const timeoutSec = Math.max(30, Number(getVal("--timeout-sec", "360")) || 360);
    const maxUsd = liveBudget(argv);
    const outArg = getVal("--out", null);
    const codexSandbox = getVal("--codex-sandbox", "workspace-write");
    const codexDaemonDir = getVal("--codex-daemon-dir", null);
    const enableMcp = argv.includes("--mcp");
    const effortOverride = getVal("--effort", null);
    return {
        help,
        models,
        split,
        pillar,
        tasks,
        trials,
        concurrency,
        timeoutMs: timeoutSec * 1000,
        maxUsd,
        outArg,
        codexSandbox,
        codexDaemonDir,
        enableMcp,
        effortOverride,
        dryRun: argv.includes("--dry-run"),
    };
}

export function selectPillarTasks({ split = "all", pillar = null, tasks = null } = {}) {
    let list;
    if (split === "train") list = PILLARS_TRAIN_TASKS;
    else if (split === "holdout") list = PILLARS_HOLDOUT_TASKS;
    else list = PILLARS_TASKS;
    if (pillar) {
        if (!PILLARS.includes(pillar)) {
            throw new Error(`Unknown pillar "${pillar}". Expected one of: ${PILLARS.join(", ")}`);
        }
        list = list.filter((t) => t.pillar === pillar);
    }
    if (tasks && tasks.size > 0) list = list.filter((t) => tasks.has(t.id));
    return list;
}

function roundNum(n, digits = 4) {
    return Number(Number(n || 0).toFixed(digits));
}

function round2(n) {
    return Number(Number(n || 0).toFixed(2));
}

function pctDelta(plexerVal, coldVal) {
    if (!coldVal) return 0;
    return round2(((plexerVal - coldVal) / coldVal) * 100);
}

function sumOf(nums) {
    return nums.filter((n) => typeof n === "number" && Number.isFinite(n)).reduce((a, b) => a + b, 0);
}

function listModifiedFiles(workDir) {
    const mod = new Set();
    for (const gitArgs of [
        ["diff", "--name-only"],
        ["diff", "--cached", "--name-only"],
        ["ls-files", "--others", "--exclude-standard"],
    ]) {
        try {
            const out = execFileSync("git", gitArgs, { cwd: workDir, encoding: "utf8" }).trim();
            for (const rel of out ? out.split("\n").map((s) => s.trim()).filter(Boolean) : []) {
                const norm = rel.replace(/\\/g, "/");
                if (norm && !/^(?:plexer|\.agents?|\.gemini|\.claude)\//i.test(norm)) {
                    mod.add(norm);
                }
            }
        } catch { /* ignore */ }
    }
    return [...mod].sort();
}

async function runSingleAgyTurn({ promptText, arm, modelCfg, resumeCid = null, workDir, env, logPath, timeoutMs, label }) {
    const args = buildAgyCliArgs({ promptText, arm, modelCfg, resumeCid });
    const logStream = createWriteStream(logPath, { flags: "a" });
    const t0 = Date.now();
    let stdoutBuf = "";
    let stderrBuf = "";
    let timedOut = false;

    const exitCode = await new Promise((resolveDone) => {
        const child = spawn("agy", args, {
            cwd: workDir,
            env,
            stdio: ["ignore", "pipe", "pipe"],
        });
        const clearT = attachProcessTimeout(child, {
            timeoutMs,
            label,
            onTimeout: () => { timedOut = true; },
        });
        child.stdout.on("data", (chunk) => {
            const s = chunk.toString("utf8");
            stdoutBuf += s;
            logStream.write(s);
        });
        child.stderr.on("data", (chunk) => {
            stderrBuf += chunk.toString("utf8");
        });
        child.on("error", (err) => {
            clearT();
            stderrBuf += `\nspawn error: ${err.message}`;
            resolveDone(127);
        });
        child.on("close", (code) => {
            clearT();
            resolveDone(code ?? 1);
        });
    });

    logStream.end();
    const wallMs = Date.now() - t0;

    let conversationId = resumeCid || null;
    let durationMs = wallMs;
    let thinkingTokens = 0;
    let outputTokens = 0;
    let resultText = "";
    for (const line of stdoutBuf.split("\n")) {
        const trimmed = line.trim();
        if (!trimmed.startsWith("{")) continue;
        try {
            const obj = JSON.parse(trimmed);
            if (obj.conversation_id) conversationId = obj.conversation_id;
            if (obj.event === "result" && obj.result) {
                if (typeof obj.result.duration_seconds === "number") {
                    durationMs = Math.round(obj.result.duration_seconds * 1000);
                }
                if (typeof obj.result.usage?.thinking_tokens === "number") {
                    thinkingTokens = obj.result.usage.thinking_tokens;
                }
                if (typeof obj.result.usage?.output_tokens === "number") {
                    outputTokens = obj.result.usage.output_tokens;
                }
                if (typeof obj.result.text === "string") {
                    resultText = obj.result.text;
                }
            }
        } catch { /* ignore */ }
    }

    let authOrQuotaError = null;
    const errMatch = `${stdoutBuf}\n${stderrBuf}`.match(AUTH_OR_QUOTA_ERR_RE);
    if (errMatch && (exitCode !== 0 || outputTokens === 0)) {
        authOrQuotaError = errMatch[0];
    }

    return {
        exitCode,
        timedOut,
        conversationId,
        durationMs,
        wallMs,
        thinkingTokens,
        outputTokens,
        resultText,
        authOrQuotaError,
        stderrTail: stderrBuf.slice(-500),
    };
}

async function runSinglePillarArm({
    task,
    arm,
    trial,
    modelCfg,
    harness,
    sterileHome,
    agyRuleBody,
    agyHooksJson,
    logDir,
    timeoutMs,
    codexSandbox = "workspace-write",
    codexDaemonDir = null,
    enableMcp = false,
    recordSpend = null,
}) {
    const randId = randomBytes(6).toString("hex");
    const cacheIsolateNonce = randomBytes(16).toString("hex");
    const workDir = join(PILLARS_TMP_ROOT, `plexer-pillars-${task.id.toLowerCase()}-${arm}-t${trial}-${randId}`);
    const sockPath = join(PILLARS_TMP_ROOT, `plexerd-pillars-${randId}.sock`);
    const logPath = join(logDir, `${task.id}-${arm}-t${trial}-${randId}.jsonl`);
    let codexHome = null;

    materializePillarRepo(task, workDir, { gitInit: true });
    let buildMs = 0;
    if (arm === "plexer") {
        const tB0 = Date.now();
        execFileSync(process.execPath, [join(PLEXER_ROOT, "bin", "plexer.js"), "build", workDir], {
            cwd: workDir,
            stdio: "ignore",
            env: { ...process.env, PLEXER_NO_DAEMON: "1", TMPDIR: PILLARS_TMP_ROOT },
        });
        buildMs = Date.now() - tB0;
    }

    if (harness === "codex") {
        codexHome = createSterileCodexHome({
            tag: `pillars-${task.id.toLowerCase()}-t${trial}`,
            tmpRoot: PILLARS_TMP_ROOT,
            arm,
            modelCfg,
            basePrompt: BASE_PILLARS_PROMPT,
            cacheIsolateNonce,
            sandbox: codexSandbox,
            enableMcp,
            hookClientPath: PLEXER_HOOK_CLIENT,
        });
    } else {
        configureAgyWorktreeArm({
            workDir,
            arm,
            modelCfg,
            basePrompt: BASE_PILLARS_PROMPT,
            agyRuleBody,
            agyHooksJson,
            suiteDesc: "Plexer Value Pillars A/B evaluation",
            includeWaitHint: true,
            cacheIsolateNonce,
        });
    }

    const runEnv = {
        ...process.env,
        ...(harness === "agy" && sterileHome ? sterileHome.envOverlay : {}),
        ...(harness === "codex" && codexHome ? codexHome.envOverlay : {}),
        TMPDIR: PILLARS_TMP_ROOT,
        PYTHONDONTWRITEBYTECODE: "1",
        PLEXER_DAEMON_SOCK: sockPath,
        PLEXER_DISABLE_HOOKS: arm === "plexer" ? "0" : "1",
        ...(arm === "cold" ? { PLEXER_DISABLED: "1" } : {}),
    };

    const prompts = Array.isArray(task.turns) && task.turns.length > 0
        ? [task.prompt, ...task.turns]
        : [task.prompt];

    let cid = null;
    let totalDurationMs = 0;
    let totalThinkingTokens = 0;
    let lastExitCode = 0;
    let anyTimedOut = false;
    let lastResultText = "";
    let incomplete = false;
    const turnMeta = [];

    let parsed = null;
    let modifiedFiles = [];
    let gradeRes = null;
    try {
        try {
            for (let ti = 0; ti < prompts.length; ti++) {
                const promptText = prompts[ti];
                const res = harness === "codex"
                    ? await runSingleCodexTurn({
                        promptText,
                        modelCfg,
                        resumeSessionId: cid,
                        workDir,
                        env: runEnv,
                        logPath,
                        timeoutMs,
                        label: `${task.id}/${arm}/t${trial}/u${ti + 1}`,
                        sandbox: codexSandbox,
                        addDirs: codexDaemonDir ? [codexDaemonDir] : [],
                    })
                    : await runSingleAgyTurn({
                        promptText,
                        arm,
                        modelCfg,
                        resumeCid: cid,
                        workDir,
                        env: runEnv,
                        logPath,
                        timeoutMs,
                        label: `${task.id}/${arm}/t${trial}/u${ti + 1}`,
                    });

                if (res.authOrQuotaError) {
                    const err = new Error(`Auth/quota error on ${task.id}/${arm}/t${trial}: ${res.authOrQuotaError}`);
                    err.isAuthOrQuota = true;
                    throw err;
                }
                if (res.conversationId) cid = res.conversationId;
                totalDurationMs += res.durationMs || 0;
                totalThinkingTokens += res.thinkingTokens || 0;
                lastExitCode = res.exitCode;
                if (res.timedOut) anyTimedOut = true;
                if (res.resultText) lastResultText = res.resultText;
                turnMeta.push({
                    userTurn: ti + 1,
                    exitCode: res.exitCode,
                    timedOut: res.timedOut,
                    durationMs: res.durationMs,
                    outputTokens: res.outputTokens,
                });

                if (ti + 1 < prompts.length && recordSpend) {
                    const snap = parseArmTranscript({ harness, logPath, codexHomeDir: codexHome?.dir, cid, arm, durationMs: totalDurationMs, thinkingTokens: totalThinkingTokens });
                    const baseModel = modelCfg.orchestrator?.planner || modelCfg.model;
                    const snapCost = computeApiCostUsd(snap, baseModel).totalUsd;
                    if (snapCost > 0 && recordSpend(snapCost)) {
                        incomplete = true;
                        break;
                    }
                }
                if (res.timedOut) break;
            }
        } finally {
            await shutdownBenchDaemon(sockPath);
        }

        parsed = parseArmTranscript({
            harness,
            logPath,
            codexHomeDir: codexHome?.dir,
            cid,
            arm,
            durationMs: totalDurationMs,
            thinkingTokens: totalThinkingTokens,
        });
        if (harness === "codex" && parsed?.rolloutPath && existsSync(parsed.rolloutPath)) {
            try { cpSync(parsed.rolloutPath, logPath.replace(/\.jsonl$/, ".rollout.jsonl")); } catch { /* ignore */ }
        }
        if (!parsed) {
            throw new Error(`Failed to parse transcript for ${task.id}/${arm}/t${trial} (cid=${cid})`);
        }

        modifiedFiles = listModifiedFiles(workDir);
        gradeRes = task.grade(workDir, {
            finalResponse: parsed.finalResponse || lastResultText || "",
            modifiedFiles,
        });
    } finally {
        codexHome?.cleanup();
        rmSync(workDir, { recursive: true, force: true });
    }

    const baseModel = modelCfg.orchestrator?.planner || modelCfg.model;
    const cost = computeApiCostUsd(parsed, baseModel);

    return {
        arm,
        incomplete,
        trial,
        conversationId: cid || parsed.conversationId,
        cacheIsolateNonce,
        exitCode: lastExitCode,
        timedOut: anyTimedOut,
        passed: Boolean(gradeRes?.passed),
        gradeDetail: gradeRes?.detail || "",
        modifiedFiles,
        userTurns: turnMeta.length,
        turnMeta,
        turns: parsed.turns,
        calls: parsed.calls,
        uncachedInputTokens: parsed.uncachedInputTokens,
        cacheWriteTokens: parsed.cacheWriteTokens,
        cacheReadTokens: parsed.cacheReadTokens,
        cumulativeInputTokens: parsed.cumulativeInputTokens,
        totalModelOutputTokens: parsed.totalModelOutputTokens,
        thinkingTokens: parsed.thinkingTokens || 0,
        turn1ContextTokens: parsed.turn1ContextTokens ?? null,
        turn1CacheReadTokens: parsed.turn1CacheReadTokens ?? null,
        turn0DeliveredBytes: parsed.turn0DeliveredBytes || 0,
        turn0FilesInjected: parsed.turn0FilesInjected || 0,
        turn0FilesReread: parsed.turn0FilesReread || 0,
        turn0CodeInlinedFiles: parsed.turn0CodeInlinedFiles || 0,
        turn0CodeInlinedReread: parsed.turn0CodeInlinedReread || 0,
        preToolOverwrites: parsed.preToolOverwrites || 0,
        preToolHookAdvisories: parsed.preToolHookAdvisories || 0,
        rewriteBreakdown: parsed.rewriteBreakdown || {},
        plexerCliCalls: parsed.plexerCliCalls || 0,
        plexerBuildMs: buildMs,
        wallTimeMs: parsed.totalMs || totalDurationMs,
        apiCostUsd: cost.totalUsd,
        thinkingUsd: cost.thinkingUsd,
        symmetryViolations: parsed.symmetryViolations || [],
        ...pickOrchResultMeta(parsed),
    };
}

function parseArmTranscript({ harness, logPath, codexHomeDir, cid, arm, durationMs, thinkingTokens }) {
    if (harness === "codex") {
        const parsed = parseCodexTranscript({ logPath, codexHomeDir, threadId: cid, arm, durationMs });
        if (thinkingTokens > 0 && !(parsed.thinkingTokens > 0)) parsed.thinkingTokens = thinkingTokens;
        return parsed;
    }
    let parsed = null;
    if (cid) {
        try { parsed = parseTranscript(cid, arm, durationMs); } catch { parsed = null; }
    }
    if (!parsed && logPath && existsSync(logPath)) {
        try { parsed = parseTranscript(logPath, arm, durationMs); } catch { parsed = null; }
    }
    if (parsed && thinkingTokens > 0 && !(parsed.thinkingTokens > 0)) {
        parsed.thinkingTokens = thinkingTokens;
    }
    return parsed;
}

function summarizeDeltaDistribution(values) {
    const finite = values.filter((v) => typeof v === "number" && Number.isFinite(v));
    if (finite.length === 0) return { min: null, p10: null, median: null, p90: null, max: null };
    return {
        min: round2(quantile(finite, 0)),
        p10: round2(quantile(finite, 0.1)),
        median: round2(quantile(finite, 0.5)),
        p90: round2(quantile(finite, 0.9)),
        max: round2(quantile(finite, 1)),
    };
}

export function computePillarsSpectrum(pairs) {
    const usdRows = [];
    const wallRows = [];
    for (const p of pairs || []) {
        const taskId = p.trial && p.trial > 1 ? `${p.taskId}:t${p.trial}` : p.taskId;
        const coldUsd = Number(p.cold?.apiCostUsd ?? 0);
        const plexerUsd = Number(p.plexer?.apiCostUsd ?? 0);
        if (Number.isFinite(coldUsd) && Number.isFinite(plexerUsd) && coldUsd > 0) {
            usdRows.push({
                taskId,
                pillar: p.pillar,
                split: p.split,
                repo: p.repo,
                coldUsd: roundNum(coldUsd, 6),
                plexerUsd: roundNum(plexerUsd, 6),
                deltaPct: pctDelta(plexerUsd, coldUsd),
            });
        }
        const coldWallMs = Number(p.cold?.wallTimeMs ?? 0);
        const plexerWallMs = Number(p.plexer?.wallTimeMs ?? 0);
        if (Number.isFinite(coldWallMs) && Number.isFinite(plexerWallMs) && coldWallMs > 0) {
            wallRows.push({
                taskId,
                pillar: p.pillar,
                split: p.split,
                repo: p.repo,
                coldWallMs: Math.round(coldWallMs),
                plexerWallMs: Math.round(plexerWallMs),
                deltaPct: pctDelta(plexerWallMs, coldWallMs),
            });
        }
    }
    const byDeltaAsc = (a, b) => (a.deltaPct !== b.deltaPct ? a.deltaPct - b.deltaPct : String(a.taskId).localeCompare(String(b.taskId)));
    const sortedUsd = [...usdRows].sort(byDeltaAsc);
    const sortedWall = [...wallRows].sort(byDeltaAsc);
    return {
        bestUsdTask: sortedUsd[0] || null,
        worstUsdTask: sortedUsd.at(-1) || null,
        bestWallTask: sortedWall[0] || null,
        worstWallTask: sortedWall.at(-1) || null,
        usdDeltaPct: summarizeDeltaDistribution(sortedUsd.map((r) => r.deltaPct)),
        wallDeltaPct: summarizeDeltaDistribution(sortedWall.map((r) => r.deltaPct)),
    };
}

export function summarizePillarPairs(pairs) {
    const n = pairs.length;
    if (n === 0) {
        return {
            pairCount: 0,
            coldPassRate: 0,
            plexerPassRate: 0,
            apiCostUsd: { cold: { median: 0, total: 0 }, plexer: { median: 0, total: 0 }, deltaUsd: 0, deltaPct: 0 },
            wallTimeMs: { cold: { median: 0, total: 0 }, plexer: { median: 0, total: 0 }, deltaMs: 0, deltaPct: 0 },
            turns: { coldMedian: 0, plexerMedian: 0, deltaPct: 0 },
            pairedStats: null,
            spectrum: computePillarsSpectrum([]),
        };
    }

    const coldPasses = pairs.filter((p) => p.cold.passed).length;
    const plexerPasses = pairs.filter((p) => p.plexer.passed).length;
    const coldCosts = pairs.map((p) => p.cold.apiCostUsd || 0);
    const plexerCosts = pairs.map((p) => p.plexer.apiCostUsd || 0);
    const coldWalls = pairs.map((p) => p.cold.wallTimeMs || 0);
    const plexerWalls = pairs.map((p) => p.plexer.wallTimeMs || 0);
    const coldTurns = pairs.map((p) => p.cold.turns || 0);
    const plexerTurns = pairs.map((p) => p.plexer.turns || 0);

    const coldTotalUsd = roundNum(sumOf(coldCosts), 6);
    const plexerTotalUsd = roundNum(sumOf(plexerCosts), 6);
    const coldTotalMs = Math.round(sumOf(coldWalls));
    const plexerTotalMs = Math.round(sumOf(plexerWalls));
    const coldMedTurns = round2(median(coldTurns));
    const plexerMedTurns = round2(median(plexerTurns));

    return {
        pairCount: n,
        coldPassRate: roundNum(coldPasses / n, 4),
        plexerPassRate: roundNum(plexerPasses / n, 4),
        apiCostUsd: {
            cold: { median: roundNum(median(coldCosts), 6), total: coldTotalUsd },
            plexer: { median: roundNum(median(plexerCosts), 6), total: plexerTotalUsd },
            deltaUsd: roundNum(plexerTotalUsd - coldTotalUsd, 6),
            deltaPct: pctDelta(plexerTotalUsd, coldTotalUsd),
        },
        wallTimeMs: {
            cold: { median: Math.round(median(coldWalls)), total: coldTotalMs },
            plexer: { median: Math.round(median(plexerWalls)), total: plexerTotalMs },
            deltaMs: plexerTotalMs - coldTotalMs,
            deltaPct: pctDelta(plexerTotalMs, coldTotalMs),
        },
        turns: {
            coldMedian: coldMedTurns,
            plexerMedian: plexerMedTurns,
            deltaPct: pctDelta(plexerMedTurns, coldMedTurns),
        },
        pairedStats: {
            apiCostUsdWilcoxon: wilcoxonSignedRank(coldCosts, plexerCosts),
            apiCostUsdBootstrapPctCI: bootstrapPairedPctDeltaCI(coldCosts, plexerCosts, { iterations: 2000 }),
            wallTimeMsWilcoxon: wilcoxonSignedRank(coldWalls, plexerWalls),
            wallTimeMsBootstrapPctCI: bootstrapPairedPctDeltaCI(coldWalls, plexerWalls, { iterations: 2000 }),
        },
        spectrum: computePillarsSpectrum(pairs),
    };
}

export function buildPillarsResultPayload({ modelCfg, harness, opts, pairs, budgetTripped, stoppedReason = null, cumulativeRunSpendUsd }) {
    const generatedAt = new Date().toISOString();
    const provenance = collectBenchProvenance({
        suiteName: "plexer-value-pillars-v1",
        split: opts.split || "all",
        harness,
        model: modelCfg.orchestrator?.planner || modelCfg.model,
        repoRoot: PLEXER_ROOT,
        timestamp: generatedAt,
    });

    const byPillar = {};
    for (const pillar of PILLARS) {
        const sub = pairs.filter((p) => p.pillar === pillar);
        if (sub.length > 0) byPillar[pillar] = summarizePillarPairs(sub);
    }

    return {
        suite: "plexer-value-pillars-v1",
        generatedAt,
        pricingVersion: PRICING_TABLE_VERSION,
        pricing: MODEL_PRICING_USD_PER_M,
        provenance,
        model: modelCfg.canonicalAlias,
        modelConfig: modelCfg,
        harness,
        trials: opts.trials,
        split: opts.split,
        pillarFilter: opts.pillar || null,
        cacheOrder: summarizeCacheOrder(pairs),
        budgetTripped,
        ...(stoppedReason ? { stoppedReason } : {}),
        cumulativeRunSpendUsd: roundNum(cumulativeRunSpendUsd, 6),
        summary: {
            train: summarizePillarPairs(pairs.filter((p) => p.split === "train")),
            holdout: summarizePillarPairs(pairs.filter((p) => p.split === "holdout")),
            byPillar,
            overall: summarizePillarPairs(pairs),
        },
        pairs,
    };
}

async function runForModel(modelAlias, tasks, opts, budget) {
    const modelCfg = isCodexModelAlias(modelAlias)
        ? resolveCodexModelConfig(modelAlias, opts.effortOverride || "high")
        : resolveAgyModelConfig(modelAlias, opts.effortOverride || "high");
    const harness = modelCfg.harness || "agy";
    const outPath = opts.outArg
        ? resolve(opts.outArg.replace("<model>", modelCfg.canonicalAlias))
        : resolve(PLEXER_ROOT, "bench", "v3", `results-pillars-${modelCfg.canonicalAlias}.json`);

    if (opts.dryRun) {
        console.log(
            `[dry-run] model=${modelCfg.canonicalAlias} (${harness}:${modelCfg.model}, effort=${modelCfg.effort || "orch"}) ` +
                `split=${opts.split} pillar=${opts.pillar || "all"} tasks=${tasks.length} (${tasks.map((t) => t.id).join(",")}) ` +
                `trials=${opts.trials} out=${outPath}`
        );
        return { dryRun: true, model: modelCfg.canonicalAlias, harness, taskCount: tasks.length, outPath };
    }

    const sterileHome = harness === "agy" ? createSterileBenchHome(`pillars-${modelCfg.canonicalAlias}`, PILLARS_TMP_ROOT) : null;
    const agyRuleBody = readFileSync(AGY_RULE_PATH, "utf8");
    const agyHooksJson = buildPlexerAgyHooksJson(PLEXER_HOOK_CLIENT);
    const logDir = join(PILLARS_TMP_ROOT, `plexer-pillars-logs-${modelCfg.canonicalAlias}-${process.pid}`);
    mkdirSync(logDir, { recursive: true });

    const jobs = [];
    for (let ti = 0; ti < tasks.length; ti++) {
        for (let trial = 1; trial <= opts.trials; trial++) {
            jobs.push({ task: tasks[ti], taskIdx: ti, trial });
        }
    }

    const pairs = [];
    let nextJob = 0;
    let budgetTripped = false;
    let stoppedReason = null;

    const saveSnapshot = () => {
        const snap = buildPillarsResultPayload({
            modelCfg,
            harness,
            opts,
            pairs,
            budgetTripped,
            stoppedReason,
            cumulativeRunSpendUsd: budget.spent,
        });
        mkdirSync(dirname(outPath), { recursive: true });
        writeFileSync(outPath, `${JSON.stringify(snap, null, 2)}\n`, "utf8");
        return snap;
    };

    const worker = async () => {
        while (true) {
            if (budgetTripped || budget.spent >= opts.maxUsd) {
                budgetTripped = true;
                return;
            }
            const idx = nextJob++;
            if (idx >= jobs.length) return;
            const { task, taskIdx, trial } = jobs[idx];
            const order = (taskIdx + trial) % 2 === 0 ? ["cold", "plexer"] : ["plexer", "cold"];
            const arms = {};

            try {
                for (const arm of order) {
                    if (budgetTripped || budget.spent >= opts.maxUsd) {
                        budgetTripped = true;
                        return;
                    }
                    const res = await budget.run((_, recordSpend) => runSinglePillarArm({
                        task,
                        arm,
                        trial,
                        modelCfg,
                        harness,
                        sterileHome,
                        agyRuleBody,
                        agyHooksJson,
                        logDir,
                        timeoutMs: opts.timeoutMs,
                        codexSandbox: opts.codexSandbox,
                        codexDaemonDir: opts.codexDaemonDir,
                        enableMcp: opts.enableMcp,
                        recordSpend,
                    }));
                    if (!res || res.incomplete) {
                        budgetTripped = true;
                        return;
                    }
                    arms[arm] = res;
                    console.log(
                        `[${modelCfg.canonicalAlias}] ${task.id} (${task.pillar}) t${trial} ${arm.padEnd(6)} ` +
                            `pass=${res.passed} turns=${res.turns} calls=${res.calls} ` +
                            `reread=${res.turn0FilesReread}/${res.turn0FilesInjected} ` +
                            `cost=$${res.apiCostUsd.toFixed(4)} wall=${(res.wallTimeMs / 1000).toFixed(1)}s`
                    );
                }
            } catch (err) {
                if (err?.isAuthOrQuota) {
                    console.warn(`[STOP] ${err.message}`);
                    budgetTripped = true;
                    return;
                }
                throw err;
            }

            const cacheIsolation = checkCrossArmCacheIsolation(arms.cold, arms.plexer);
            pairs.push({
                taskId: task.id,
                pillar: task.pillar,
                split: task.split,
                negativeControl: Boolean(task.negativeControl),
                repo: task.repo,
                trial,
                order,
                cacheIsolation,
                cold: arms.cold,
                plexer: arms.plexer,
            });
            saveSnapshot();
        }
    };

    let settled = [];
    try {
        const workers = Array.from({ length: Math.min(opts.concurrency, jobs.length) }, () => worker());
        settled = await Promise.allSettled(workers);
    } finally {
        sterileHome?.cleanup();
        if (process.env.PLEXER_BENCH_KEEP_LOGS !== "1") {
            rmSync(logDir, { recursive: true, force: true });
        }
    }

    const failed = settled.find((result) => result.status === "rejected");
    if (failed) stoppedReason = "Worker failed. Reported spend may be incomplete.";

    const payload = saveSnapshot();
    console.log(`\nSaved pillars A/B results -> ${outPath}`);
    console.log(JSON.stringify(payload.summary, null, 2));
    if (failed) throw failed.reason;
    return payload;
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) {
    const opts = parseCliArgs(process.argv.slice(2));
    if (opts.help) {
        process.stdout.write(PILLARS_AB_USAGE);
        process.exit(0);
    }

    const lockRes = verifyPillarsHoldoutLockFile();
    if (!lockRes.ok) {
        console.error(`FAIL: pillars-holdout.lock.json mismatch: ${lockRes.error || JSON.stringify(lockRes.mismatches)}`);
        process.exit(1);
    }
    const srcAudit = auditSourceAntiGaming(PLEXER_ROOT);
    if (!srcAudit.passed) {
        console.error(`FAIL: src/ anti-gaming audit failed (${srcAudit.violations.length} violations)`);
        process.exit(1);
    }
    const leakAudit = auditSuiteLeakage(PILLARS_TASKS, { checkRepoOverlap: true, strictRepoOverlap: true });
    if (!leakAudit.passed) {
        console.error(`FAIL: pillars task leakage audit failed (${leakAudit.totalViolations} violations)`);
        process.exit(1);
    }

    const tasks = selectPillarTasks(opts);
    if (tasks.length === 0) {
        console.error("No pillars tasks selected.");
        process.exit(1);
    }

    const budget = opts.dryRun ? null : createSpendQueue(opts.maxUsd);
    for (const modelAlias of opts.models) {
        await runForModel(modelAlias, tasks, opts, budget);
        if (!opts.dryRun && budget.spent >= opts.maxUsd) break;
    }
}
