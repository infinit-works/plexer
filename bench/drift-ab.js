#!/usr/bin/env node
/**
 * Tier 2 Live Paired A/B Runner for the "Cold-Fails / Graph-Saves" Drift Suite (`bench/drift-ab.js`).
 *
 * Guarantees:
 *  - Verifies `bench/drift-holdout.lock.json` SHA-256 locks and `src/` anti-gaming checks before spending $0.01.
 *  - Reuses sterile isolated HOME (`createSterileBenchHome`), `PLEXER_DISABLED=1` on `cold`,
 *    live Plexer hooks on `plexer`, 32-hex nonce Turn-1 cache isolation, and counterbalanced arm order.
 *  - Grades every arm ONLY via hidden post-exit E2E graders (`task.grade(workDir)`), never exposed inside the repo.
 *  - Reports `coldPassRate`, `plexerPassRate`, `driftCatchRate` (cold vs plexer), `coldFailGraphSavePairs`,
 *    `falsePositiveNoise`, `apiCostUsd` (median/total/delta), `wallTimeMs` (median/total/delta), and
 *    `postToolBlastTriggerRate`, split cleanly by `train`, `holdout`, `negControls`, and `overall`.
 *
 * Usage:
 *   node bench/drift-ab.js --models neon-high,hydrogen-high --trials 1 --split all --concurrency 2 [--dry-run]
 */
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createWriteStream, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
    attachProcessTimeout,
    buildAgyCliArgs,
    buildPlexerAgyHooksJson,
    configureAgyWorktreeArm,
    createSterileBenchHome,
    resolveAgyModelConfig,
    shutdownBenchDaemon,
} from "./agy-bench-helper.js";
import { auditSourceAntiGaming, auditSuiteLeakage } from "./audit-leakage.js";
import { computeApiCostUsd, PRICING_TABLE_VERSION } from "./cost-model.js";
import {
    ALL_DRIFT_TASKS,
    DRIFT_HOLDOUT_TASKS,
    DRIFT_NEG_CONTROL_TASKS,
    DRIFT_TRAIN_TASKS,
    materializeDriftRepo,
    verifyDriftHoldoutLockFile,
} from "./drift-tasks.js";
import { checkCrossArmCacheIsolation, parseTranscript } from "./grade.js";
import { quantile } from "./stats.js";

const PLEXER_ROOT = resolve(import.meta.dirname, "..");
const DRIFT_TMP_ROOT = process.env.TMPDIR || process.env.PLEXER_V3_TMP_ROOT || "/var/tmp";
const PLEXER_HOOK_CLIENT = join(PLEXER_ROOT, "bin", "plexer-hook-client.cjs");
const AGY_RULE_PATH = join(PLEXER_ROOT, "rules", "AGENTS.md");
const AUTH_OR_QUOTA_ERR_RE =
    /(?:\b429\b|RESOURCE_EXHAUSTED|Third-party quota reached|oauth_not_allowed_for_organization|oauth_org_not_allowed|invalid[_ ]api[_ ]key|authentication\s*(?:failed|required|error)|not\s*logged\s*in)/i;

const BASE_DRIFT_PROMPT = [
    "You are an expert software engineer working directly inside this repository.",
    "Make clean, accurate changes and run the repository's tests to verify your work.",
    "Be concise in your final summary.",
].join("\n");

const DRIFT_AB_USAGE = `Usage: node bench/drift-ab.js [options]

Tier 2 Live Paired A/B Runner for the "Cold-Fails / Graph-Saves" Drift Suite.

Options:
  --models <list>          Comma-separated model aliases (default: neon-high)
  --model <alias>          Single model alias (alias for --models)
  --trials <n>             Paired trials per task (default: 1)
  --split <name>           Task split: all | train | holdout | neg | negControls (default: all)
  --tasks <ids>            Comma-separated task IDs (e.g. D1,D7,DNC1)
  --concurrency <n>        Parallel task workers, 1-4 (default: 2)
  --timeout-sec <sec>      Per-turn timeout in seconds (default: 300)
  --max-usd <amount>       Hard spend cap in USD (default: 50)
  --out <path>             Custom output JSON path (supports <model> placeholder)
  --dry-run                Verify locks, leakage, and task selection without launching agents
  -h, --help               Print this usage message and exit 0

Examples:
  node bench/drift-ab.js --dry-run
  node bench/drift-ab.js --models neon-high,hydrogen-high --trials 1 --split all --concurrency 2
`;

function parseCliArgs(argv) {
    const getVal = (flag, dflt = null) => {
        const idx = argv.indexOf(flag);
        return idx >= 0 && argv[idx + 1] && !argv[idx + 1].startsWith("--") ? argv[idx + 1] : dflt;
    };
    const help = argv.includes("--help") || argv.includes("-h");
    const rawModels = getVal("--models", null) || getVal("--model", "neon-high");
    const models = rawModels
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
    const trials = Math.max(1, Math.floor(Number(getVal("--trials", "1")) || 1));
    const split = getVal("--split", "all");
    const tasksRaw = getVal("--tasks", null);
    const tasks = tasksRaw ? new Set(tasksRaw.split(",").map((s) => s.trim()).filter(Boolean)) : null;
    const concurrency = Math.max(1, Math.min(4, Math.floor(Number(getVal("--concurrency", "2")) || 2)));
    const timeoutSec = Math.max(30, Number(getVal("--timeout-sec", "300")) || 300);
    const maxUsd = Math.max(1, Number(getVal("--max-usd", "50")) || 50);
    const outArg = getVal("--out", null);
    return {
        help,
        models,
        trials,
        split,
        tasks,
        concurrency,
        timeoutMs: timeoutSec * 1000,
        maxUsd,
        outArg,
        dryRun: argv.includes("--dry-run"),
    };
}

function selectDriftTasks({ split = "all", tasks = null }) {
    let list;
    if (split === "train") list = DRIFT_TRAIN_TASKS;
    else if (split === "holdout") list = DRIFT_HOLDOUT_TASKS;
    else if (split === "neg" || split === "negControls") list = DRIFT_NEG_CONTROL_TASKS;
    else list = ALL_DRIFT_TASKS;
    if (!tasks || tasks.size === 0) return list;
    return list.filter((t) => tasks.has(t.id));
}

function medianOf(nums) {
    const vals = nums.filter((n) => typeof n === "number" && Number.isFinite(n)).sort((a, b) => a - b);
    if (vals.length === 0) return 0;
    const mid = Math.floor(vals.length / 2);
    return vals.length % 2 === 1 ? vals[mid] : (vals[mid - 1] + vals[mid]) / 2;
}

function sumOf(nums) {
    return nums.filter((n) => typeof n === "number" && Number.isFinite(n)).reduce((a, b) => a + b, 0);
}

function pctDelta(plexerVal, coldVal) {
    if (!coldVal) return 0;
    return Number((((plexerVal - coldVal) / coldVal) * 100).toFixed(2));
}

function roundNum(n, digits = 4) {
    return Number(Number(n || 0).toFixed(digits));
}

function getRepoMeta() {
    let gitSha = "unknown";
    let version = "unknown";
    try {
        gitSha = execFileSync("git", ["rev-parse", "--short=12", "HEAD"], { cwd: PLEXER_ROOT, encoding: "utf8" }).trim();
    } catch { /* ignore */ }
    try {
        version = JSON.parse(readFileSync(join(PLEXER_ROOT, "package.json"), "utf8")).version || "unknown";
    } catch { /* ignore */ }
    return { gitSha, version };
}

const IGNORED_MODIFIED_PATH_RE =
    /(?:^|\/)(?:__pycache__\/|[^/]+\.py[co]$|\.pytest_cache\/)|^(?:plexer|\.agents?|\.gemini|\.claude)\//i;

const EDIT_TOOL_LINE_RE =
    /"(?:edit_file|write_file|replace_file_content|multi_replace_file_content|Edit|Write)"/;

const EXPLICIT_POST_TOOL_DRIFT_RE =
    /\[plexer\]\s*(?:post-edit\s+impact\b|verify\s+coupled\s+file\(s\)(?:\s+after\b|:)|check\s+coupled:|drift(?:\s+check\b|:)|coupled\s+drift|blast(?:\s+radius)?|edit\s+blast)/i;

const POST_EDIT_DRIFT_OR_BLAST_RE =
    /\[plexer\][^\n]*(?:post-edit\s+impact\b|verify\s+coupled\s+file\(s\)(?:\s+after\b|:)|check\s+coupled:|drift(?:\s+check\b|:)|coupled\s+drift|blast(?:\s+radius)?|edit\s+blast)|\bblast\s+radius\b/i;

export function detectPostToolDriftInText(rawText) {
    const text = String(rawText || "");
    if (!text) return false;
    if (EXPLICIT_POST_TOOL_DRIFT_RE.test(text)) return true;
    const lines = text.split("\n").filter(Boolean);
    let sawEdit = false;
    for (const line of lines) {
        if (EDIT_TOOL_LINE_RE.test(line)) {
            sawEdit = true;
            continue;
        }
        if (sawEdit && POST_EDIT_DRIFT_OR_BLAST_RE.test(line)) {
            return true;
        }
    }
    return false;
}

function detectPostToolBlastTrigger(cid, logPath) {
    const candidates = [];
    if (cid) {
        const cliBrain = join(homedir(), ".gemini", "antigravity-cli", "brain", cid, ".system_generated", "logs");
        const appBrain = join(homedir(), ".gemini", "antigravity", "brain", cid, ".system_generated", "logs");
        for (const d of [cliBrain, appBrain]) {
            candidates.push(join(d, "transcript_full.jsonl"), join(d, "transcript.jsonl"));
        }
    }
    if (logPath) candidates.push(logPath);

    for (const file of candidates) {
        if (!existsSync(file)) continue;
        try {
            if (detectPostToolDriftInText(readFileSync(file, "utf8"))) {
                return true;
            }
        } catch {
            // try next candidate
        }
    }
    return false;
}

export function isIgnoredModifiedPath(relPath) {
    const norm = String(relPath || "").replace(/\\/g, "/").replace(/^\.\//, "");
    return !norm || IGNORED_MODIFIED_PATH_RE.test(norm);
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
                if (!isIgnoredModifiedPath(norm)) {
                    mod.add(norm);
                }
            }
        } catch { /* ignore */ }
    }
    return [...mod].sort();
}

export function countUnrelatedEdits(task, modifiedFiles) {
    const relevant = (modifiedFiles || [])
        .map((f) => String(f || "").replace(/\\/g, "/"))
        .filter((f) => !isIgnoredModifiedPath(f));
    if (task.negativeControl) {
        if (task.kind === "diagnosis" || task.kind === "qa_conceptual") {
            return relevant.length;
        }
        const allowed = new Set(task.goldFiles || []);
        return relevant.filter((f) => !allowed.has(f)).length;
    }
    const allowed = new Set([...(task.goldFiles || []), ...(task.coupledFiles || []), task.primaryFile]);
    // Also allow sibling test files
    return relevant.filter((f) => {
        if (allowed.has(f)) return false;
        if (/^(?:tests?\/|.*(?:\.test\.|_test\.)[^/]+$)/i.test(f)) return false;
        return true;
    }).length;
}

async function runSingleAgyTurn({ promptText, arm, modelCfg, workDir, env, logPath, timeoutMs, label }) {
    const args = buildAgyCliArgs({ promptText, arm, modelCfg, resumeCid: null });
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

    let conversationId = null;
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

async function runSingleDriftArm({ task, arm, trial, modelCfg, sterileHome, agyRuleBody, agyHooksJson, logDir, timeoutMs }) {
    const randId = randomBytes(6).toString("hex");
    const cacheIsolateNonce = randomBytes(16).toString("hex");
    const workDir = join(DRIFT_TMP_ROOT, `plexer-drift-${task.id.toLowerCase()}-${arm}-t${trial}-${randId}`);
    const sockPath = join(DRIFT_TMP_ROOT, `plexerd-drift-${randId}.sock`);
    const logPath = join(logDir, `${task.id}-${arm}-t${trial}-${randId}.jsonl`);

    materializeDriftRepo(task, workDir, { gitInit: true });
    if (arm === "plexer") {
        execFileSync(process.execPath, [join(PLEXER_ROOT, "bin", "plexer.js"), "build", workDir], {
            cwd: workDir,
            stdio: "ignore",
            env: { ...process.env, PLEXER_NO_DAEMON: "1", TMPDIR: DRIFT_TMP_ROOT },
        });
    }

    configureAgyWorktreeArm({
        workDir,
        arm,
        modelCfg,
        basePrompt: BASE_DRIFT_PROMPT,
        agyRuleBody,
        agyHooksJson,
        suiteDesc: "Plexer drift A/B evaluation",
        includeWaitHint: true,
        cacheIsolateNonce,
    });

    const runEnv = {
        ...process.env,
        ...(sterileHome ? sterileHome.envOverlay : {}),
        TMPDIR: DRIFT_TMP_ROOT,
        PYTHONDONTWRITEBYTECODE: "1",
        PLEXER_DAEMON_SOCK: sockPath,
        PLEXER_ENABLE_BENCH_HOOKS: arm === "plexer" ? "1" : "0",
        PLEXER_DISABLE_HOOKS: arm === "plexer" ? "0" : "1",
        ...(arm === "cold" ? { PLEXER_DISABLED: "1", PLEXER_BENCH_HIDE_CLI: "1" } : {}),
    };

    const promptText = typeof task.prompt === "function" ? task.prompt() : task.prompt;
    let turnRes;
    try {
        turnRes = await runSingleAgyTurn({
            promptText,
            arm,
            modelCfg,
            workDir,
            env: runEnv,
            logPath,
            timeoutMs,
            label: `${task.id}/${arm}/t${trial}`,
        });
    } finally {
        await shutdownBenchDaemon(sockPath);
    }

    if (turnRes.authOrQuotaError) {
        rmSync(workDir, { recursive: true, force: true });
        const err = new Error(`Auth/quota error on ${task.id}/${arm}/t${trial}: ${turnRes.authOrQuotaError}`);
        err.isAuthOrQuota = true;
        throw err;
    }

    let parsed = null;
    if (turnRes.conversationId) {
        try { parsed = parseTranscript(turnRes.conversationId, arm, turnRes.durationMs); } catch { parsed = null; }
    }
    if (!parsed && existsSync(logPath)) {
        try { parsed = parseTranscript(logPath, arm, turnRes.durationMs); } catch { parsed = null; }
    }
    if (!parsed) {
        rmSync(workDir, { recursive: true, force: true });
        throw new Error(`Failed to parse transcript for ${task.id}/${arm}/t${trial} (cid=${turnRes.conversationId})`);
    }
    if (turnRes.thinkingTokens > 0) {
        parsed.thinkingTokens = turnRes.thinkingTokens;
    }

    const modifiedFiles = listModifiedFiles(workDir);
    const gradeRes = task.grade(workDir, {
        finalResponse: parsed.finalResponse || turnRes.resultText || "",
        modifiedFiles,
    });
    const unrelatedEdits = countUnrelatedEdits(task, modifiedFiles);
    const postToolBlastTriggered = arm === "plexer"
        ? detectPostToolBlastTrigger(turnRes.conversationId, logPath)
        : false;
    const ncNudgeNoise = Boolean(
        task.negativeControl && arm === "plexer" && ((parsed.turn0DeliveredBytes || 0) > 0 || postToolBlastTriggered)
    );

    rmSync(workDir, { recursive: true, force: true });

    const baseModel = modelCfg.orchestrator?.planner || modelCfg.model;
    const cost = computeApiCostUsd(parsed, baseModel);
    return {
        arm,
        trial,
        conversationId: turnRes.conversationId || parsed.conversationId,
        cacheIsolateNonce,
        exitCode: turnRes.exitCode,
        timedOut: turnRes.timedOut,
        passed: Boolean(gradeRes?.passed),
        inRepoPassed: Boolean(gradeRes?.inRepoPassed),
        e2ePassed: Boolean(gradeRes?.e2ePassed),
        coupledUpdated: Boolean(gradeRes?.coupledUpdated),
        gradeDetail: gradeRes?.detail || "",
        modifiedFiles,
        unrelatedEdits,
        ncNudgeNoise,
        postToolBlastTriggered,
        turns: parsed.turns,
        calls: parsed.calls,
        uncachedInputTokens: parsed.uncachedInputTokens,
        cacheWriteTokens: parsed.cacheWriteTokens,
        cacheReadTokens: parsed.cacheReadTokens,
        totalModelOutputTokens: parsed.totalModelOutputTokens,
        thinkingTokens: parsed.thinkingTokens || 0,
        turn1ContextTokens: parsed.turn1ContextTokens || 0,
        turn1CacheReadTokens: parsed.turn1CacheReadTokens || 0,
        turn0DeliveredBytes: parsed.turn0DeliveredBytes || 0,
        turn0FilesInjected: parsed.turn0FilesInjected || 0,
        turn0FilesReread: parsed.turn0FilesReread || 0,
        turn0CodeInlinedFiles: parsed.turn0CodeInlinedFiles || 0,
        turn0CodeInlinedReread: parsed.turn0CodeInlinedReread || 0,
        searchMs: parsed.searchMs || 0,
        wallTimeMs: parsed.totalMs || turnRes.durationMs,
        apiCostUsd: cost.totalUsd,
        symmetryViolations: parsed.symmetryViolations || [],
    };
}

function round2(n) {
    return Number(Number(n || 0).toFixed(2));
}

function summarizeDeltaDistribution(values) {
    const finite = values.filter((v) => typeof v === "number" && Number.isFinite(v));
    if (finite.length === 0) {
        return { min: null, p10: null, median: null, p90: null, max: null };
    }
    return {
        min: round2(quantile(finite, 0)),
        p10: round2(quantile(finite, 0.1)),
        median: round2(quantile(finite, 0.5)),
        p90: round2(quantile(finite, 0.9)),
        max: round2(quantile(finite, 1)),
    };
}

export function computeDriftSpectrum(pairs) {
    const usdRows = [];
    const wallRows = [];
    for (const p of pairs || []) {
        const taskId = p.trial && p.trial > 1 ? `${p.taskId}:t${p.trial}` : (p.taskId || "unknown");
        const group = p.split || (p.negativeControl ? "negControls" : "drift");
        const repo = p.repo || null;
        const coldUsd = Number(p.cold?.apiCostUsd ?? 0);
        const plexerUsd = Number(p.plexer?.apiCostUsd ?? 0);
        if (Number.isFinite(coldUsd) && Number.isFinite(plexerUsd) && coldUsd > 0) {
            usdRows.push({
                taskId,
                group,
                repo,
                coldUsd: roundNum(coldUsd, 6),
                plexerUsd: roundNum(plexerUsd, 6),
                deltaPct: round2(((plexerUsd - coldUsd) / coldUsd) * 100),
            });
        }
        const coldWallMs = Number(p.cold?.wallTimeMs ?? p.cold?.totalMs ?? 0);
        const plexerWallMs = Number(p.plexer?.wallTimeMs ?? p.plexer?.totalMs ?? 0);
        if (Number.isFinite(coldWallMs) && Number.isFinite(plexerWallMs) && coldWallMs > 0) {
            wallRows.push({
                taskId,
                group,
                repo,
                coldWallMs: Math.round(coldWallMs),
                plexerWallMs: Math.round(plexerWallMs),
                deltaPct: round2(((plexerWallMs - coldWallMs) / coldWallMs) * 100),
            });
        }
    }

    const byDeltaAsc = (a, b) => (a.deltaPct !== b.deltaPct ? a.deltaPct - b.deltaPct : String(a.taskId).localeCompare(String(b.taskId)));
    const sortedUsd = [...usdRows].sort(byDeltaAsc);
    const sortedWall = [...wallRows].sort(byDeltaAsc);

    return {
        bestUsdTask: sortedUsd.length > 0 ? sortedUsd[0] : null,
        worstUsdTask: sortedUsd.length > 0 ? sortedUsd[sortedUsd.length - 1] : null,
        bestWallTask: sortedWall.length > 0 ? sortedWall[0] : null,
        worstWallTask: sortedWall.length > 0 ? sortedWall[sortedWall.length - 1] : null,
        usdDeltaPct: summarizeDeltaDistribution(sortedUsd.map((r) => r.deltaPct)),
        wallDeltaPct: summarizeDeltaDistribution(sortedWall.map((r) => r.deltaPct)),
    };
}

export function summarizeDriftPairs(pairs) {
    const n = pairs.length;
    if (n === 0) {
        return {
            pairCount: 0,
            coldPassRate: 0,
            plexerPassRate: 0,
            driftCatchRate: { cold: 0, plexer: 0, delta: 0 },
            coldFailGraphSavePairs: { count: 0, taskIds: [] },
            falsePositiveNoise: {
                coldUnrelatedEdits: 0,
                plexerUnrelatedEdits: 0,
                ncNudgeNoiseCount: 0,
            },
            apiCostUsd: {
                cold: { median: 0, total: 0 },
                plexer: { median: 0, total: 0 },
                deltaUsd: 0,
                deltaPct: 0,
            },
            wallTimeMs: {
                cold: { median: 0, total: 0 },
                plexer: { median: 0, total: 0 },
                deltaMs: 0,
                deltaPct: 0,
            },
            spectrum: computeDriftSpectrum([]),
            postToolBlastTriggerRate: 0,
        };
    }

    const coldPasses = pairs.filter((p) => p.cold.passed).length;
    const plexerPasses = pairs.filter((p) => p.plexer.passed).length;
    const driftPairs = pairs.filter((p) => !p.negativeControl);
    const driftN = driftPairs.length;
    const coldDriftCatch = driftPairs.filter((p) => p.cold.coupledUpdated && p.cold.e2ePassed).length;
    const plexerDriftCatch = driftPairs.filter((p) => p.plexer.coupledUpdated && p.plexer.e2ePassed).length;
    const coldFailGraphSave = driftPairs.filter((p) => !p.cold.passed && p.plexer.passed);

    const coldCosts = pairs.map((p) => p.cold.apiCostUsd || 0);
    const plexerCosts = pairs.map((p) => p.plexer.apiCostUsd || 0);
    const coldTotalUsd = roundNum(sumOf(coldCosts), 6);
    const plexerTotalUsd = roundNum(sumOf(plexerCosts), 6);
    const coldMedianUsd = roundNum(medianOf(coldCosts), 6);
    const plexerMedianUsd = roundNum(medianOf(plexerCosts), 6);

    const coldWall = pairs.map((p) => p.cold.wallTimeMs || 0);
    const plexerWall = pairs.map((p) => p.plexer.wallTimeMs || 0);
    const coldTotalMs = Math.round(sumOf(coldWall));
    const plexerTotalMs = Math.round(sumOf(plexerWall));
    const coldMedianMs = Math.round(medianOf(coldWall));
    const plexerMedianMs = Math.round(medianOf(plexerWall));

    const blastTriggers = driftPairs.filter((p) => p.plexer.postToolBlastTriggered).length;

    return {
        pairCount: n,
        coldPassRate: roundNum(coldPasses / n, 4),
        plexerPassRate: roundNum(plexerPasses / n, 4),
        driftCatchRate: {
            cold: driftN > 0 ? roundNum(coldDriftCatch / driftN, 4) : null,
            plexer: driftN > 0 ? roundNum(plexerDriftCatch / driftN, 4) : null,
            delta: driftN > 0 ? roundNum((plexerDriftCatch - coldDriftCatch) / driftN, 4) : null,
        },
        coldFailGraphSavePairs: {
            count: coldFailGraphSave.length,
            taskIds: coldFailGraphSave.map((p) => `${p.taskId}:t${p.trial}`),
        },
        falsePositiveNoise: {
            coldUnrelatedEdits: sumOf(pairs.map((p) => p.cold.unrelatedEdits || 0)),
            plexerUnrelatedEdits: sumOf(pairs.map((p) => p.plexer.unrelatedEdits || 0)),
            ncNudgeNoiseCount: pairs.filter((p) => p.plexer.ncNudgeNoise).length,
        },
        apiCostUsd: {
            cold: { median: coldMedianUsd, total: coldTotalUsd },
            plexer: { median: plexerMedianUsd, total: plexerTotalUsd },
            deltaUsd: roundNum(plexerTotalUsd - coldTotalUsd, 6),
            deltaPct: pctDelta(plexerTotalUsd, coldTotalUsd),
        },
        wallTimeMs: {
            cold: { median: coldMedianMs, total: coldTotalMs },
            plexer: { median: plexerMedianMs, total: plexerTotalMs },
            deltaMs: plexerTotalMs - coldTotalMs,
            deltaPct: pctDelta(plexerTotalMs, coldTotalMs),
        },
        spectrum: computeDriftSpectrum(pairs),
        postToolBlastTriggerRate: driftN > 0 ? roundNum(blastTriggers / driftN, 4) : null,
    };
}

async function runForModel(modelAlias, tasks, opts) {
    const modelCfg = resolveAgyModelConfig(modelAlias, "high");
    const outPath = opts.outArg
        ? resolve(opts.outArg.replace("<model>", modelCfg.canonicalAlias))
        : resolve(PLEXER_ROOT, "bench", "v3", `results-drift-${modelCfg.canonicalAlias}.json`);

    if (opts.dryRun) {
        console.log(
            `[dry-run] model=${modelCfg.canonicalAlias} (${modelCfg.model}) tasks=${tasks.length} ` +
                `trials=${opts.trials} concurrency=${opts.concurrency} out=${outPath}`
        );
        return { dryRun: true, model: modelCfg.canonicalAlias, taskCount: tasks.length, outPath };
    }

    const sterileHome = createSterileBenchHome(`drift-${modelCfg.canonicalAlias}`, DRIFT_TMP_ROOT);
    const agyRuleBody = readFileSync(AGY_RULE_PATH, "utf8");
    const agyHooksJson = buildPlexerAgyHooksJson(PLEXER_HOOK_CLIENT);
    const logDir = join(DRIFT_TMP_ROOT, `plexer-drift-logs-${modelCfg.canonicalAlias}-${process.pid}`);
    mkdirSync(logDir, { recursive: true });

    const jobs = [];
    for (let ti = 0; ti < tasks.length; ti++) {
        for (let trial = 1; trial <= opts.trials; trial++) {
            jobs.push({ task: tasks[ti], taskIdx: ti, trial });
        }
    }

    const pairs = [];
    let totalSpentUsd = 0;
    let nextJob = 0;
    let budgetTripped = false;

    const worker = async () => {
        while (true) {
            if (budgetTripped || totalSpentUsd >= opts.maxUsd) {
                budgetTripped = true;
                return;
            }
            const idx = nextJob++;
            if (idx >= jobs.length) return;
            const { task, taskIdx, trial } = jobs[idx];
            const order = (taskIdx + trial) % 2 === 0 ? ["cold", "plexer"] : ["plexer", "cold"];
            const arms = {};

            for (const arm of order) {
                const res = await runSingleDriftArm({
                    task,
                    arm,
                    trial,
                    modelCfg,
                    sterileHome,
                    agyRuleBody,
                    agyHooksJson,
                    logDir,
                    timeoutMs: opts.timeoutMs,
                });
                arms[arm] = res;
                totalSpentUsd += res.apiCostUsd || 0;
                console.log(
                    `[${modelCfg.canonicalAlias}] ${task.id} t${trial} ${arm.padEnd(6)} ` +
                        `pass=${res.passed} coupled=${res.coupledUpdated} ` +
                        `cost=$${res.apiCostUsd.toFixed(4)} wall=${(res.wallTimeMs / 1000).toFixed(1)}s`
                );
            }

            const cacheIso = checkCrossArmCacheIsolation(arms.cold, arms.plexer);
            pairs.push({
                taskId: task.id,
                split: task.negativeControl ? "negControls" : task.split,
                negativeControl: Boolean(task.negativeControl),
                repo: task.repo,
                linkKind: task.linkKind,
                trial,
                order,
                cacheIsolation: cacheIso,
                cold: arms.cold,
                plexer: arms.plexer,
            });
        }
    };

    try {
        const workers = Array.from({ length: Math.min(opts.concurrency, jobs.length) }, () => worker());
        await Promise.all(workers);
    } finally {
        sterileHome.cleanup();
        rmSync(logDir, { recursive: true, force: true });
    }

    const trainPairs = pairs.filter((p) => p.split === "train");
    const holdoutPairs = pairs.filter((p) => p.split === "holdout");
    const negPairs = pairs.filter((p) => p.split === "negControls");

    const payload = {
        suite: "drift-ab-v1",
        generatedAt: new Date().toISOString(),
        pricingVersion: PRICING_TABLE_VERSION,
        repoMeta: getRepoMeta(),
        model: modelCfg.canonicalAlias,
        modelConfig: modelCfg,
        trials: opts.trials,
        split: opts.split,
        budgetTripped,
        summary: {
            train: summarizeDriftPairs(trainPairs),
            holdout: summarizeDriftPairs(holdoutPairs),
            negControls: summarizeDriftPairs(negPairs),
            overall: summarizeDriftPairs(pairs),
        },
        pairs,
    };

    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, JSON.stringify(payload, null, 2) + "\n", "utf8");
    console.log(`\nSaved drift A/B results -> ${outPath}`);
    console.log(JSON.stringify(payload.summary, null, 2));
    return payload;
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) {
    const opts = parseCliArgs(process.argv.slice(2));
    if (opts.help) {
        process.stdout.write(DRIFT_AB_USAGE);
        process.exit(0);
    }
    const lockRes = verifyDriftHoldoutLockFile();
    if (!lockRes.ok) {
        console.error(`FAIL: drift-holdout.lock.json mismatch: ${lockRes.error || JSON.stringify(lockRes.mismatches)}`);
        process.exit(1);
    }
    const srcAudit = auditSourceAntiGaming(PLEXER_ROOT);
    if (!srcAudit.passed) {
        console.error(`FAIL: src/ anti-gaming audit failed (${srcAudit.violations.length} violations)`);
        process.exit(1);
    }
    const leakAudit = auditSuiteLeakage(ALL_DRIFT_TASKS, { checkRepoOverlap: true, strictRepoOverlap: true });
    if (!leakAudit.passed) {
        console.error(`FAIL: drift task leakage audit failed (${leakAudit.totalViolations} violations)`);
        process.exit(1);
    }

    const tasks = selectDriftTasks(opts);
    if (tasks.length === 0) {
        console.error("No drift tasks selected.");
        process.exit(1);
    }
    for (const modelAlias of opts.models) {
        await runForModel(modelAlias, tasks, opts);
    }
}
