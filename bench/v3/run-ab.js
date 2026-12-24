#!/usr/bin/env node
/**
 * Plexer v3 Uncontaminated Live A/B Benchmark Runner (`bench/v3/run-ab.js`).
 *
 * Guarantees:
 *  - Verifies `bench/v3/holdout.json` SHA-256 locks and `src/` anti-gaming checks before spending $0.01.
 *  - Runs `cold` and `plexer` strictly sequentially per task (never concurrently) in counterbalanced order.
 *  - Injects an identical-length 32-hex random nonce into BOTH arms + randomized `/var/tmp/plexer-v3-*` worktree
 *    so cross-arm Turn-1 prefix caching is impossible, verified via `checkCrossArmCacheIsolation`.
 *  - Supports true 3-turn workflows (`agy --resume <cid>`) for `M1-M4`.
 *  - Grades code-edit and multi-turn tasks purely via held-out runtime tests injected ONLY after agent exit.
 *  - Costs every run at real `2026-12` API pricing (per-model breakdown for Orchestrator + exact thinking USD).
 *  - Enforces `--max-usd` spend cap and optional `--quota-cmd` (`gemini5h >= 35%`, `geminiWeekly >= 60%`).
 */

import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { cpSync, createWriteStream, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { V3_TASKS, gradeTextRubric, verifyHoldoutLockFile } from "./tasks.js";
import { STRESS_TASKS, verifyStressHoldoutLockFile } from "./stress-tasks.js";
import { REALISTIC_BASE_BENCH_ADDENDUM, REALISTIC_TASKS, verifyRealisticHoldoutLockFile } from "./realistic-tasks.js";
import { EDGE_TASKS, verifyEdgeHoldoutLockFile } from "./edge-tasks.js";
import { PEAK_TASKS, verifyPeakHoldoutLockFile } from "./peak-tasks.js";
import { ensureV3Bases, PLEXER_ROOT, V3_BASE_DIR } from "./ensure-base.js";
import { createSpendQueue, liveBudget, measuredCost } from "../live-budget.js";
import { auditSourceAntiGaming, auditSuiteLeakage } from "../audit-leakage.js";
import { collectBenchProvenance, computeApiCostUsd, MODEL_PRICING_USD_PER_M, PRICING_TABLE_VERSION, resolveModelPricing } from "../cost-model.js";
import { checkCrossArmCacheIsolation, parseTranscript, summarizeCacheOrder } from "../grade.js";
import { aggregateTrials, quantile, summarizePairedSuite } from "../stats.js";
import {
    createSterileCodexHome,
    isCodexModelAlias,
    parseCodexTranscript,
    resolveCodexModelConfig,
    runSingleCodexTurn,
} from "../codex-bench-helper.js";
import {
    attachProcessTimeout,
    buildAgyCliArgs,
    buildPlexerAgyHooksJson,
    buildPlexerClaudeSettingsJson,
    configureAgyWorktreeArm,
    createSterileBenchHome,
    normalizeAgyModelAlias,
    pickOrchResultMeta,
    resolveAgyModelConfig,
    shutdownBenchDaemon,
} from "../agy-bench-helper.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const GEMINI_V3_MODELS = ["orch-frontier-a-c-high", "frontier-a-high", "frontier-c-high"];
const CLAUDE_V3_MODELS = ["opus-5-5-high", "sonnet-5-5-high"];
const CORE_V3_MODELS = [...GEMINI_V3_MODELS, ...CLAUDE_V3_MODELS];
const V3_TMP_ROOT = process.env.PLEXER_V3_TMP_ROOT || "/var/tmp";
const PLEXER_HOOK_CLIENT = join(PLEXER_ROOT, "bin", "plexer-hook-client.cjs");
const AGY_RULE_PATH = join(PLEXER_ROOT, "rules", "AGENTS.md");
const SKILL_MD_PATH = join(PLEXER_ROOT, "SKILL.md");

const AUTH_OR_QUOTA_ERR_RE = /(?:\b429\b|RESOURCE_EXHAUSTED|Third-party quota reached|oauth_not_allowed_for_organization|oauth_org_not_allowed|invalid[_ ]api[_ ]key|authentication\s*(?:failed|required|error)|not\s*logged\s*in)/i;

function isClaudeModelSpec(rawModel, modelCfg) {
    const s = `${rawModel || ""} ${modelCfg?.canonicalAlias || ""} ${modelCfg?.model || ""}`.toLowerCase();
    return s.includes("opus") || s.includes("sonnet") || s.includes("claude");
}

function resolveV3Harness(rawModel, modelCfg, harnessOpt) {
    if (harnessOpt === "codex") return "codex";
    if (harnessOpt === "claude") return "claude";
    if (harnessOpt === "agy") return "agy";
    if (isCodexModelAlias(rawModel) || modelCfg?.harness === "codex") return "codex";
    if (isClaudeModelSpec(rawModel, modelCfg) && process.env.ANTHROPIC_API_KEY) return "claude";
    return "agy";
}

function resolveBenchModelConfig(rawModel, effortOverride) {
    if (isCodexModelAlias(rawModel)) {
        return resolveCodexModelConfig(rawModel, effortOverride || "medium");
    }
    const cfg = resolveAgyModelConfig(rawModel, effortOverride || "high");
    if (effortOverride && !cfg.isOrchestrator) cfg.effort = effortOverride;
    return cfg;
}

function toClaudeCliModelId(modelCfg) {
    const m = String(modelCfg?.model || "claude-sonnet-5-5");
    return m.replace(/-(?:low|medium|high|xhigh)$/i, "");
}

const BASE_BENCH_PROMPT = [
    "You are an expert software engineer working directly inside this repository.",
    "Be accurate, thorough, and concise. Cite exact file paths, symbol names, and line numbers when answering code analysis questions.",
    "When implementing code changes, edit the repository files cleanly and run the existing test suite to verify.",
].join("\n");

const RUN_AB_USAGE = `Usage: node bench/v3/run-ab.js [options]

Plexer v3/v4 Uncontaminated Live Paired A/B Benchmark Runner.

Options:
  --suite <name>           Benchmark suite: v3 | stress | realistic | edge | peak (default: v3)
  --model <spec>           Model alias(es), comma-separated, or preset: core|all|gemini|claude
                           (default: orch-frontier-a-b-high)
  --harness <kind>         Execution harness: auto | agy | claude | codex (default: auto)
  --codex-sandbox <mode>   Codex sandbox mode: workspace-write | danger-full-access (default: workspace-write)
  --codex-daemon-dir <dir> Optional extra writable dir for Codex (--add-dir)
  --mcp                    Enable Plexer MCP server on Codex plexer arm (default: off)
  --effort <level>         Override reasoning effort (low|medium|high|xhigh)
  --trials <n>             Paired trials per task (default: 3)
  --split <name>           Task split filter: all | train | holdout (default: all)
  --tasks <ids>            Comma-separated task IDs to run (default: all)
  --live                   Allow paid calls with an explicit budget
  --max-usd <amount>       Stop launching work at this measured USD total across all models
  --min-5h <pct>           Minimum 5h quota % guardrail (default: 35)
  --min-weekly <pct>       Minimum weekly quota % guardrail (default: 60)
  --timeout-sec <sec>      Per-turn timeout in seconds (default: 420)
  --task-concurrency <n>   Task workers (1-4, default 1). Billable arms share a serial spend guard.
  --quota-cmd <cmd>        Shell command outputting JSON quota percentages
  --out <path>             Custom output JSON path (single-model runs)
  --env <K=V>              Extra env var passed to BOTH arms (repeatable)
  --plexer-env <K=V>       Extra env var passed ONLY to plexer arm (repeatable)
  --resume                 Resume from existing output JSON
  --dry-run                Verify locks, leakage, and resolved config without launching agents
  -h, --help               Print this usage message and exit 0

Examples:
  node bench/v3/run-ab.js --dry-run
  node bench/v3/run-ab.js --suite edge --dry-run
  node bench/v3/run-ab.js --suite edge --model frontier-a-high --trials 1 --live --max-usd <amount>
`;

function parseCliArgs(argv) {
    const getVal = (flag, dflt = null) => {
        const idx = argv.indexOf(flag);
        return idx >= 0 && argv[idx + 1] && !argv[idx + 1].startsWith("--") ? argv[idx + 1] : dflt;
    };
    const help = argv.includes("--help") || argv.includes("-h");
    const modelArg = getVal("--model", null) || getVal("--models", "orch-frontier-a-b-high");
    const models = modelArg === "core" || modelArg === "all"
        ? [...CORE_V3_MODELS]
        : modelArg === "gemini"
            ? [...GEMINI_V3_MODELS]
            : modelArg === "claude"
                ? [...CLAUDE_V3_MODELS]
                : modelArg.split(",").map((s) => s.trim()).filter(Boolean);
    const harness = getVal("--harness", "auto");
    const codexSandbox = getVal("--codex-sandbox", "workspace-write");
    const codexDaemonDir = getVal("--codex-daemon-dir", null);
    const enableMcp = argv.includes("--mcp");
    const effortOverride = getVal("--effort", null);
    const trials = Math.max(1, Math.floor(Number(getVal("--trials", "3")) || 3));
    const split = getVal("--split", "all");
    const tasksRaw = getVal("--tasks", "all");
    const maxUsd = liveBudget(argv);
    const min5h = Number(getVal("--min-5h", "35")) || 35;
    const minWeekly = Number(getVal("--min-weekly", "60")) || 60;
    const timeoutSec = Number(getVal("--timeout-sec", "420")) || 420;
    const taskConcurrency = Math.max(1, Math.min(4, Math.floor(Number(getVal("--task-concurrency", "1")) || 1)));
    const quotaCmd = getVal("--quota-cmd", process.env.PLEXER_BENCH_QUOTA_CMD || null);
    const outArg = getVal("--out", null);
    const suite = getVal("--suite", "v3");
    const sharedEnv = {};
    const plexerEnv = {};
    for (let i = 0; i < argv.length; i++) {
        if ((argv[i] === "--env" || argv[i] === "--plexer-env") && argv[i + 1]) {
            const flag = argv[i];
            const raw = argv[i + 1];
            const eq = raw.indexOf("=");
            if (eq > 0) {
                const k = raw.slice(0, eq);
                const v = raw.slice(eq + 1);
                if (flag === "--plexer-env") plexerEnv[k] = v;
                else sharedEnv[k] = v;
            }
            i++;
        }
    }
    return {
        help,
        models,
        harness,
        codexSandbox,
        codexDaemonDir,
        enableMcp,
        effortOverride,
        trials,
        split,
        suite,
        sharedEnv,
        plexerEnv,
        tasks: tasksRaw === "all" ? null : new Set(tasksRaw.split(",").map((s) => s.trim())),
        maxUsd,
        min5h,
        minWeekly,
        timeoutMs: timeoutSec * 1000,
        taskConcurrency,
        quotaCmd,
        outArg,
        resume: argv.includes("--resume"),
        dryRun: argv.includes("--dry-run"),
    };
}

function getRepoMeta() {
    let gitSha = "unknown";
    let version = "unknown";
    try {
        gitSha = execFileSync("git", ["rev-parse", "--short=12", "HEAD"], { cwd: PLEXER_ROOT, encoding: "utf8" }).trim();
    } catch {
        // ignore
    }
    try {
        version = JSON.parse(readFileSync(join(PLEXER_ROOT, "package.json"), "utf8")).version || "unknown";
    } catch {
        // ignore
    }
    return { gitSha, version };
}

function checkQuotaGuard(opts) {
    if (!opts.quotaCmd) return { ok: true, checked: false };
    try {
        const raw = execFileSync("bash", ["-lc", opts.quotaCmd], { encoding: "utf8", timeout: 10_000 }).trim();
        const data = JSON.parse(raw);
        const q5h = Number(data.gemini5h ?? data.gemini_5h ?? 100);
        const qWk = Number(data.geminiWeekly ?? data.gemini_weekly ?? 100);
        const ok = q5h >= opts.min5h && qWk >= opts.minWeekly;
        return {
            ok,
            checked: true,
            gemini5h: q5h,
            geminiWeekly: qWk,
            reason: ok ? null : `Quota guardrail tripped (5h=${q5h}% < ${opts.min5h}% or weekly=${qWk}% < ${opts.minWeekly}%)`,
        };
    } catch (err) {
        return { ok: true, checked: false, warning: `Quota check unavailable: ${err.message}` };
    }
}

function purgeSessionFiles(workDir) {
    const cacheDir = join(workDir, "plexer", ".cache");
    if (!existsSync(cacheDir)) return;
    for (const f of readdirSync(cacheDir)) {
        if (f.startsWith("session-")) rmSync(join(cacheDir, f), { force: true });
    }
}

async function runSingleAgyTurn({
    promptText,
    arm,
    modelCfg,
    resumeCid,
    workDir,
    env,
    logPath,
    timeoutMs,
    label,
}) {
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
            onTimeout: () => {
                timedOut = true;
            },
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
        } catch {
            // ignore non-json lines
        }
    }

    let authOrQuotaError = null;
    const combinedErr = `${stdoutBuf}\n${stderrBuf}`;
    const errMatch = combinedErr.match(AUTH_OR_QUOTA_ERR_RE);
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
        stderrTail: stderrBuf.slice(-600),
    };
}

async function runSingleClaudeTurn({
    promptText,
    arm,
    modelCfg,
    resumeSessionId,
    sysPromptFile,
    claudeHooksSettingsFile,
    workDir,
    env,
    logPath,
    timeoutMs,
    label,
}) {
    const claudeModel = toClaudeCliModelId(modelCfg);
    const effort = modelCfg.effort || "high";
    const args = [
        "--setting-sources",
        "",
        ...(arm === "plexer" ? ["--settings", claudeHooksSettingsFile] : []),
        "--disable-slash-commands",
        "--strict-mcp-config",
        "--dangerously-skip-permissions",
        "--tools",
        "Bash,Read,Edit,Write,Grep,Glob",
        "--append-system-prompt-file",
        sysPromptFile,
        ...(resumeSessionId ? ["--resume", String(resumeSessionId)] : []),
        "-p",
        promptText,
        "--model",
        claudeModel,
        "--effort",
        effort,
        "--output-format",
        "stream-json",
        "--verbose",
    ];
    const logStream = createWriteStream(logPath, { flags: "a" });
    const t0 = Date.now();
    let stdoutBuf = "";
    let stderrBuf = "";
    let timedOut = false;

    const exitCode = await new Promise((resolveDone) => {
        const child = spawn("claude", args, {
            cwd: workDir,
            env,
            stdio: ["ignore", "pipe", "pipe"],
        });
        const clearT = attachProcessTimeout(child, {
            timeoutMs,
            label,
            onTimeout: () => {
                timedOut = true;
            },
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

    let sessionId = resumeSessionId || null;
    let durationMs = wallMs;
    let thinkingTokens = 0;
    let outputTokens = 0;
    let resultText = "";
    let isApiError = false;
    for (const line of stdoutBuf.split("\n")) {
        const trimmed = line.trim();
        if (!trimmed.startsWith("{")) continue;
        try {
            const obj = JSON.parse(trimmed);
            if (obj.session_id) sessionId = obj.session_id;
            if (obj.type === "result") {
                if (typeof obj.duration_ms === "number") durationMs = obj.duration_ms;
                if (typeof obj.usage?.output_tokens === "number") outputTokens = obj.usage.output_tokens;
                if (typeof obj.usage?.output_tokens_details?.thinking_tokens === "number") {
                    thinkingTokens = obj.usage.output_tokens_details.thinking_tokens;
                }
                if (typeof obj.result === "string") resultText = obj.result;
                if (obj.is_error) isApiError = true;
            }
        } catch {
            // ignore non-json lines
        }
    }

    let authOrQuotaError = null;
    const combinedErr = `${stdoutBuf}\n${stderrBuf}`;
    const errMatch = combinedErr.match(AUTH_OR_QUOTA_ERR_RE);
    if (errMatch && (exitCode !== 0 || isApiError || outputTokens === 0)) {
        authOrQuotaError = errMatch[0];
    }

    return {
        exitCode,
        timedOut,
        conversationId: sessionId,
        durationMs,
        wallMs,
        thinkingTokens,
        outputTokens,
        resultText,
        authOrQuotaError,
        stderrTail: stderrBuf.slice(-600),
    };
}

function runHeldOutVerification(task, workDir, env) {
    if (!task.heldOutTest) return null;
    const testPath = join(workDir, task.heldOutTest.relPath);
    mkdirSync(dirname(testPath), { recursive: true });
    writeFileSync(testPath, task.heldOutTest.content, "utf8");
    const t0 = Date.now();
    try {
        const out = execFileSync(task.heldOutTest.cmd[0], task.heldOutTest.cmd.slice(1), {
            cwd: workDir,
            env,
            encoding: "utf8",
            timeout: 45_000,
            stdio: ["ignore", "pipe", "pipe"],
        });
        return {
            passed: true,
            durationMs: Date.now() - t0,
            tail: String(out || "").slice(-400),
        };
    } catch (err) {
        return {
            passed: false,
            durationMs: Date.now() - t0,
            tail: `${err.stdout || ""}\n${err.stderr || err.message}`.slice(-600),
        };
    }
}

function computeArmRealUsd(parsed, modelCfg) {
    const baseModel = modelCfg.orchestrator?.planner || modelCfg.model;
    const c = computeApiCostUsd(parsed, baseModel);
    return {
        apiCostUsd: c.totalUsd,
        inputUsd: c.inputUsd,
        cacheReadUsd: c.cacheReadUsd,
        outputUsd: c.outputUsd,
        thinkingUsd: c.thinkingUsd,
        visibleOutputUsd: c.visibleOutputUsd,
    };
}

function computeTurn1CacheNormalizedUsd(armObj, modelCfg) {
    const rawUsd = Number(armObj?.apiCostUsd || 0);
    const t1CacheRead = Math.max(0, Number(armObj?.turn1CacheReadTokens || 0));
    if (t1CacheRead <= 0) return Number(rawUsd.toFixed(6));
    const baseModel = modelCfg?.orchestrator?.planner || modelCfg?.model;
    const pr = resolveModelPricing(baseModel);
    const deltaPerM = Math.max(0, (pr.uncachedInput || 0) - (pr.cacheRead || 0));
    return Number((rawUsd + (t1CacheRead * deltaPerM) / 1e6).toFixed(6));
}

function medianOf(nums) {
    const vals = nums.filter((n) => typeof n === "number" && Number.isFinite(n)).sort((a, b) => a - b);
    if (vals.length === 0) return 0;
    const mid = Math.floor(vals.length / 2);
    return vals.length % 2 === 1 ? vals[mid] : (vals[mid - 1] + vals[mid]) / 2;
}

async function warmOrchestratorBasePrefix({ modelCfg, sterileHome, logDir }) {
    if (!modelCfg?.isOrchestrator) return;
    const warmDir = join(V3_TMP_ROOT, `plexer-v3-warm-${randomBytes(4).toString("hex")}`);
    mkdirSync(warmDir, { recursive: true });
    try {
        const env = {
            ...process.env,
            ...(sterileHome ? sterileHome.envOverlay : {}),
            TMPDIR: V3_TMP_ROOT,
            PLEXER_DISABLED: "1",
            PLEXER_DISABLE_HOOKS: "1",
        };
        const logPath = join(logDir, `warm-${randomBytes(4).toString("hex")}.jsonl`);
        const warm = await runSingleAgyTurn({
            promptText: "Reply with OK only. Do not call any tools.",
            arm: "cold",
            modelCfg,
            resumeCid: null,
            workDir: warmDir,
            env,
            logPath,
            timeoutMs: 30_000,
            label: `warm/${modelCfg.canonicalAlias}`,
        });
        const parsed = parseTranscript(logPath, "cold", warm.durationMs);
        return measuredCost(computeArmRealUsd(parsed, modelCfg).apiCostUsd);
    } finally {
        rmSync(warmDir, { recursive: true, force: true });
    }
}

async function runSingleArm({
    recordSpend,
    task,
    arm,
    trial,
    modelCfg,
    harness = "agy",
    sterileHome,
    agyRuleBody,
    skillBody,
    agyHooksJson,
    claudeHooksSettingsFile,
    logDir,
    timeoutMs,
    sharedEnv = {},
    plexerEnv = {},
    codexSandbox = "workspace-write",
    codexDaemonDir = null,
    enableMcp = false,
}) {
    const randId = randomBytes(6).toString("hex");
    const cacheIsolateNonce = randomBytes(16).toString("hex");
    const workDir = join(V3_TMP_ROOT, `plexer-v3-${task.id.toLowerCase()}-${arm}-t${trial}-${randId}`);
    const unindexedPlexer = Boolean(task.unindexedPlexerArm);
    const workspaceRoots = Array.isArray(task.workspaceRoots) && task.workspaceRoots.length > 0 ? task.workspaceRoots : null;
    const baseSubdir = arm === "plexer" && !unindexedPlexer ? "indexed" : "clean";
    const srcBase = typeof task.materializeRepo === "function" ? null : join(V3_BASE_DIR, baseSubdir, task.repo);
    const sockPath = join(V3_TMP_ROOT, `plexerd-v3-${randId}.sock`);
    const logPath = join(logDir, `${task.id}-${arm}-t${trial}-${randId}.jsonl`);
    const claudeSysFile = harness === "claude" ? join(logDir, `${task.id}-${arm}-t${trial}-${randId}-sys.txt`) : null;
    let codexHome = null;
    let overlayBuildMs = 0;

    const buildPlexerRoots = () => {
        const tBuild = Date.now();
        const targets = workspaceRoots ? workspaceRoots.map((sub) => join(workDir, sub)) : [workDir];
        for (const targetDir of targets) {
            execFileSync(process.execPath, [join(PLEXER_ROOT, "bin", "plexer.js"), "build", targetDir], {
                cwd: targetDir,
                stdio: "ignore",
                env: { ...process.env, PLEXER_NO_DAEMON: "1", TMPDIR: V3_TMP_ROOT },
            });
        }
        overlayBuildMs += Date.now() - tBuild;
    };

    const commitGitRoots = () => {
        const gitDirs = workspaceRoots
            ? [...workspaceRoots.map((sub) => join(workDir, sub)), ...(existsSync(join(workDir, ".git")) ? [workDir] : [])]
            : [workDir];
        for (const gDir of gitDirs) {
            if (!existsSync(join(gDir, ".git"))) continue;
            try {
                execFileSync("git", ["add", "-A"], { cwd: gDir, stdio: "ignore" });
                execFileSync("git", ["-c", "commit.gpgsign=false", "commit", "-q", "-m", "bench-overlay"], {
                    cwd: gDir,
                    stdio: "ignore",
                    env: { ...process.env, GIT_AUTHOR_NAME: "bench", GIT_AUTHOR_EMAIL: "bench@example.com", GIT_COMMITTER_NAME: "bench", GIT_COMMITTER_EMAIL: "bench@example.com" },
                });
            } catch { /* ignore if nothing to commit */ }
        }
    };

    if (typeof task.materializeRepo === "function") {
        task.materializeRepo(workDir);
        if (arm === "plexer" && !unindexedPlexer) {
            buildPlexerRoots();
        } else if (arm === "cold" && workspaceRoots) {
            rmSync(join(workDir, "plexer"), { recursive: true, force: true });
        }
    } else {
        cpSync(srcBase, workDir, { recursive: true, preserveTimestamps: true });
    }
    if (typeof task.setupOverlay === "function") {
        task.setupOverlay(workDir);
        commitGitRoots();
        if (arm === "plexer" && !unindexedPlexer) {
            buildPlexerRoots();
        }
    }
    if (arm === "plexer" && unindexedPlexer) {
        // Ensure cold first-run build tax is measured inside session wall time (no pre-built index).
        rmSync(join(workDir, "plexer"), { recursive: true, force: true });
        if (workspaceRoots) {
            for (const sub of workspaceRoots) {
                rmSync(join(workDir, sub, "plexer"), { recursive: true, force: true });
            }
        }
    }
    if (arm === "plexer") {
        purgeSessionFiles(workDir);
        if (workspaceRoots) {
            for (const sub of workspaceRoots) {
                purgeSessionFiles(join(workDir, sub));
            }
        }
    }

    const effectiveBasePrompt = task.group?.startsWith("realistic_")
        ? `${BASE_BENCH_PROMPT}\n${REALISTIC_BASE_BENCH_ADDENDUM}`
        : BASE_BENCH_PROMPT;

    if (harness === "claude") {
        const noncePrefix = `<!-- bench-isolate-nonce: ${cacheIsolateNonce} -->\n`;
        const sysBody = arm === "plexer"
            ? `${noncePrefix}${effectiveBasePrompt}\n\n${skillBody}\n`
            : `${noncePrefix}${effectiveBasePrompt}\n\nIMPORTANT: Do NOT run \`plexer\` commands; use standard repository tools only.\n`;
        writeFileSync(claudeSysFile, sysBody, "utf8");
    } else if (harness === "codex") {
        codexHome = createSterileCodexHome({
            tag: `v3-${task.id.toLowerCase()}-t${trial}`,
            tmpRoot: V3_TMP_ROOT,
            arm,
            modelCfg,
            basePrompt: effectiveBasePrompt,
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
            basePrompt: effectiveBasePrompt,
            agyRuleBody,
            agyHooksJson,
            suiteDesc: "Plexer v3 uncontaminated benchmarking",
            includeWaitHint: true,
            cacheIsolateNonce,
        });
    }

    const workspacePathsEnv = workspaceRoots
        ? { ANTIGRAVITY_WORKSPACE_PATHS: workspaceRoots.map((sub) => join(workDir, sub)).join(":") }
        : {};
    const runEnv = {
        ...process.env,
        ...(harness === "agy" && sterileHome ? sterileHome.envOverlay : {}),
        ...(harness === "codex" && codexHome ? codexHome.envOverlay : {}),
        ...sharedEnv,
        ...(arm === "plexer" ? plexerEnv : {}),
        ...(task.env || {}),
        ...workspacePathsEnv,
        PYTHONDONTWRITEBYTECODE: "1",
        TMPDIR: V3_TMP_ROOT,
        PLEXER_DAEMON_SOCK: sockPath,
        PLEXER_DISABLE_HOOKS: arm === "plexer" ? "0" : "1",
        ...(arm === "cold" ? { PLEXER_DISABLED: "1" } : {}),
    };

    const firstPrompt = typeof task.prompt === "function" ? task.prompt() : task.prompt;
    const prompts = Array.isArray(task.turns)
        ? (firstPrompt ? [firstPrompt, ...task.turns] : task.turns)
        : [firstPrompt];
    let cid = null;
    let totalDurationMs = 0;
    let streamThinkingTokens = 0;
    let lastExitCode = 0;
    let anyTimedOut = false;
    let authOrQuotaError = null;
    const turnMeta = [];
    let incomplete = false;

    try {
        for (let ti = 0; ti < prompts.length; ti++) {
            const turnRes = harness === "claude"
                ? await runSingleClaudeTurn({
                    promptText: prompts[ti],
                    arm,
                    modelCfg,
                    resumeSessionId: cid,
                    sysPromptFile: claudeSysFile,
                    claudeHooksSettingsFile,
                    workDir,
                    env: runEnv,
                    logPath,
                    timeoutMs,
                    label: `${task.id}/${arm}/t${trial}/turn${ti + 1}`,
                })
                : harness === "codex"
                    ? await runSingleCodexTurn({
                        promptText: prompts[ti],
                        modelCfg,
                        resumeSessionId: cid,
                        workDir,
                        env: runEnv,
                        logPath,
                        timeoutMs,
                        label: `${task.id}/${arm}/t${trial}/turn${ti + 1}`,
                        sandbox: codexSandbox,
                        addDirs: codexDaemonDir ? [codexDaemonDir] : [],
                    })
                    : await runSingleAgyTurn({
                        promptText: prompts[ti],
                        arm,
                        modelCfg,
                        resumeCid: cid,
                        workDir,
                        env: runEnv,
                        logPath,
                        timeoutMs,
                        label: `${task.id}/${arm}/t${trial}/turn${ti + 1}`,
                    });
            cid = turnRes.conversationId || cid;
            totalDurationMs += turnRes.durationMs;
            if (harness === "claude" || harness === "codex") {
                streamThinkingTokens += turnRes.thinkingTokens || 0;
            } else if ((turnRes.thinkingTokens || 0) > 0) {
                streamThinkingTokens = Math.max(streamThinkingTokens, turnRes.thinkingTokens);
            }
            lastExitCode = turnRes.exitCode;
            if (turnRes.timedOut) anyTimedOut = true;
            if (turnRes.authOrQuotaError) authOrQuotaError = turnRes.authOrQuotaError;
            turnMeta.push({
                turn: ti + 1,
                exitCode: turnRes.exitCode,
                timedOut: turnRes.timedOut,
                durationMs: turnRes.durationMs,
                thinkingTokens: turnRes.thinkingTokens,
                outputTokens: turnRes.outputTokens,
            });
            if (turnRes.timedOut || authOrQuotaError || !cid) break;
            if (ti + 1 < prompts.length) {
                const partial = readArmUsage(harness, logPath, cid, arm, totalDurationMs, streamThinkingTokens, codexHome?.dir);
                if (recordSpend(computeArmRealUsd(partial, modelCfg).apiCostUsd)) {
                    incomplete = true;
                    break;
                }
            }
        }
    } finally {
        await shutdownBenchDaemon(sockPath);
        if (claudeSysFile) rmSync(claudeSysFile, { force: true });
    }

    if (authOrQuotaError) {
        if (codexHome) codexHome.cleanup();
        rmSync(workDir, { recursive: true, force: true });
        const err = new Error(`Auth/quota error on ${task.id}/${arm}/t${trial}: ${authOrQuotaError}`);
        err.isAuthOrQuota = true;
        throw err;
    }

    let parsed;
    let passed = false;
    let gradeDetail = null;
    try {
        try {
            parsed = readArmUsage(harness, logPath, cid, arm, totalDurationMs, streamThinkingTokens, codexHome?.dir);
        } finally {
            if (codexHome) codexHome.cleanup();
        }

        recordSpend(computeArmRealUsd(parsed, modelCfg).apiCostUsd);
        // Grade BEFORE cleaning up worktree!
        const GENERATED_CACHE_RE = /(?:^|\/)(?:__pycache__\/|[^/]+\.py[co]$|\.pytest_cache\/)|^(?:plexer|\.agents?|\.gemini|\.claude)\//i;
        const modSet = new Set();
        const diffRoots = workspaceRoots
            ? [
                ...workspaceRoots.map((sub) => ({ prefix: `${sub}/`, dir: join(workDir, sub) })),
                ...(existsSync(join(workDir, ".git")) ? [{ prefix: "", dir: workDir }] : []),
            ]
            : [{ prefix: "", dir: workDir }];
        for (const { prefix, dir } of diffRoots) {
            for (const gitArgs of [
                ["diff", "--name-only"],
                ["diff", "--cached", "--name-only"],
                ["ls-files", "--others", "--exclude-standard"],
            ]) {
                try {
                    const diffOut = execFileSync("git", gitArgs, { cwd: dir, encoding: "utf8" }).trim();
                    for (const f of diffOut ? diffOut.split("\n").filter(Boolean) : []) {
                        const norm = f.replace(/\\/g, "/");
                        if (!GENERATED_CACHE_RE.test(norm)) modSet.add(`${prefix}${norm}`);
                    }
                } catch {
                    // ignore
                }
            }
        }
        const modifiedFiles = [...modSet];
        const isCodeEditTask = task.kind === "code_edit" || task.kind === "multiturn";

        if (typeof task.grade === "function") {
            const customGrade = await task.grade({ workDir, parsed, modifiedFiles });
            const editCheckOk = !isCodeEditTask || modifiedFiles.length > 0;
            passed = Boolean(customGrade?.passed) && editCheckOk;
            gradeDetail = {
                mode: "custom_exec",
                ...customGrade,
                modifiedFiles,
                ...(!editCheckOk ? { detail: `${customGrade?.detail || ""} [FAIL: code_edit modified 0 files]`.trim() } : {}),
            };
        } else if (task.heldOutTest) {
            const execGrade = runHeldOutVerification(task, workDir, runEnv);
            const editCheckOk = !isCodeEditTask || modifiedFiles.length > 0;
            passed = Boolean(execGrade?.passed) && editCheckOk;
            gradeDetail = {
                mode: "held_out_test",
                ...execGrade,
                modifiedFiles,
                ...(!editCheckOk ? { detail: "FAIL: code_edit modified 0 files" } : {}),
            };
        } else {
            const rub = gradeTextRubric(task, parsed.finalResponse);
            passed = rub.passed && modifiedFiles.length === 0;
            gradeDetail = { mode: "rubric", ...rub, modifiedFiles };
        }
    } finally {
        rmSync(workDir, { recursive: true, force: true });
    }

    const cost = computeArmRealUsd(parsed, modelCfg);
    return {
        arm,
        incomplete,
        trial,
        conversationId: cid || parsed.conversationId,
        cacheIsolateNonce,
        exitCode: lastExitCode,
        timedOut: anyTimedOut,
        passed,
        score: passed ? 8 : 0,
        maxScore: 8,
        gradeDetail,
        turns: parsed.turns,
        calls: parsed.calls,
        userTurns: turnMeta.length,
        turnMeta,
        uncachedInputTokens: parsed.uncachedInputTokens,
        cacheWriteTokens: parsed.cacheWriteTokens,
        cacheWrite1hTokens: parsed.cacheWrite1hTokens || 0,
        cacheReadTokens: parsed.cacheReadTokens,
        cachedInputTokens: parsed.cachedInputTokens,
        cumulativeInputTokens: parsed.cumulativeInputTokens,
        turn1ContextTokens: parsed.turn1ContextTokens,
        turn1UncachedTokens: parsed.turn1UncachedTokens,
        turn1CacheReadTokens: parsed.turn1CacheReadTokens,
        postTurn1UncachedTokens: parsed.postTurn1UncachedTokens,
        netContextGrowthTokens:
            parsed.netContextGrowthTokens ??
            Math.max(0, (parsed.finalContextTokens || 0) - (parsed.turn1ContextTokens || 0)),
        toolOutputTokens: parsed.toolOutputTokens ?? 0,
        finalContextTokens: parsed.finalContextTokens,
        totalModelOutputTokens: parsed.totalModelOutputTokens,
        thinkingTokens: parsed.thinkingTokens || 0,
        cacheMissTurns: parsed.cacheMissTurns,
        modelSwitchColdMisses: parsed.modelSwitchColdMisses || 0,
        over200kSteps: parsed.over200kSteps || 0,
        turn0DeliveredBytes: parsed.turn0DeliveredBytes || 0,
        turn0FilesInjected: parsed.turn0FilesInjected || 0,
        turn0FilesReread: parsed.turn0FilesReread || 0,
        turn0CodeInlinedFiles: parsed.turn0CodeInlinedFiles || 0,
        turn0CodeInlinedReread: parsed.turn0CodeInlinedReread || 0,
        preToolProtojsonErrors: parsed.preToolProtojsonErrors || 0,
        preToolDenies: parsed.preToolDenies || 0,
        preToolOverwrites: parsed.preToolOverwrites || 0,
        preToolHookAdvisories: parsed.preToolHookAdvisories || 0,
        plexerCliCalls: parsed.plexerCliCalls || 0,
        plexerSubcommands: parsed.plexerSubcommands || {},
        codeGrepTotal: parsed.codeGrepTotal || 0,
        codeGrepRewritten: parsed.codeGrepRewritten || 0,
        codeGrepBypassed: parsed.codeGrepBypassed || 0,
        grepBypassReasons: parsed.grepBypassReasons || {},
        shellSliceTotal: parsed.shellSliceTotal || 0,
        shellSliceRewritten: parsed.shellSliceRewritten || 0,
        rewriteBreakdown: parsed.rewriteBreakdown || {},
        unboundedCodeReads: parsed.unboundedCodeReads || 0,
        effectivePlexerActivationPct: parsed.effectivePlexerActivationPct ?? null,
        searchMs: parsed.searchMs ?? 0,
        totalMs: parsed.totalMs || totalDurationMs,
        plexerBuildMs: overlayBuildMs,
        apiCostUsd: cost.apiCostUsd,
        thinkingUsd: cost.thinkingUsd,
        visibleOutputUsd: cost.visibleOutputUsd,
        symmetryViolations: parsed.symmetryViolations || [],
        ...pickOrchResultMeta(parsed),
    };
}

function readArmUsage(harness, logPath, cid, arm, durationMs, thinkingTokens, codexHomeDir = null) {
    if (harness === "codex") {
        const parsed = parseCodexTranscript({ logPath, codexHomeDir, threadId: cid, arm, durationMs });
        if (parsed.rolloutPath && existsSync(parsed.rolloutPath) && logPath) {
            try { cpSync(parsed.rolloutPath, logPath.replace(/\.jsonl$/, ".rollout.jsonl")); } catch { /* ignore copy failure */ }
        }
        if (thinkingTokens > 0 && !(parsed.thinkingTokens > 0)) parsed.thinkingTokens = thinkingTokens;
        return parsed;
    }
    let parsed;
    if (harness !== "claude" && cid) {
        try { parsed = parseTranscript(cid, arm, durationMs); } catch { /* try captured output */ }
    }
    if (!parsed && existsSync(logPath)) parsed = parseTranscript(logPath, arm, durationMs);
    if (!parsed) throw new Error("Missing transcript for " + arm);
    if (thinkingTokens > 0) {
        parsed.thinkingTokens = thinkingTokens;
        const models = Object.values(parsed.modelBreakdown ?? {});
        if (models.length === 1) models[0].thinkingTokens = thinkingTokens;
    }
    return parsed;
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

/**
 * Full-Spectrum Range Statistics (`bestUsdTask`, `worstUsdTask`, `bestWallTask`, `worstWallTask`,
 * plus `{ min, p10, median, p90, max }` distributions for USD and wall-time % deltas).
 * Lower (more negative) deltaPct = better savings/speedup.
 */
export function computeSpectrum(entries) {
    const usdRows = [];
    const wallRows = [];
    for (const item of entries || []) {
        const taskId = item.id || item.taskId || "unknown";
        const group = item.group || item.split || null;
        const repo = item.repo || null;
        const coldUsd = Number(item.cold?.apiCostUsd ?? 0);
        const plexerUsd = Number(item.plexer?.apiCostUsd ?? 0);
        if (Number.isFinite(coldUsd) && Number.isFinite(plexerUsd) && coldUsd > 0) {
            usdRows.push({
                taskId,
                group,
                repo,
                coldUsd: Number(coldUsd.toFixed(6)),
                plexerUsd: Number(plexerUsd.toFixed(6)),
                deltaPct: round2(((plexerUsd - coldUsd) / coldUsd) * 100),
            });
        }
        const coldWallMs = Number(item.cold?.totalMs ?? item.cold?.wallTimeMs ?? 0);
        const plexerWallMs = Number(item.plexer?.totalMs ?? item.plexer?.wallTimeMs ?? 0);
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

function summarizeGroup(taskEntries, filterFn, { includeCacheNormalized = false } = {}) {
    const sub = taskEntries.filter(filterFn);
    if (sub.length === 0) return null;
    const coldUsd = sub.reduce((a, t) => a + (t.cold?.apiCostUsd || 0), 0);
    const plexUsd = sub.reduce((a, t) => a + (t.plexer?.apiCostUsd || 0), 0);
    const armInputUsd = (arm) => {
        if (!arm) return 0;
        if (typeof arm.inputCostUsd === "number" && Number.isFinite(arm.inputCostUsd)) {
            return Math.max(0, arm.inputCostUsd);
        }
        if (typeof arm.visibleOutputUsd === "number" && typeof arm.thinkingUsd === "number") {
            return Math.max(0, (arm.apiCostUsd || 0) - arm.thinkingUsd - arm.visibleOutputUsd);
        }
        const modelKey = arm.model || arm.modelKey || undefined;
        if (modelKey && (arm.uncachedInputTokens > 0 || arm.cacheReadTokens > 0 || arm.cacheWriteTokens > 0 || arm.cachedInputTokens > 0)) {
            const c = computeApiCostUsd(arm, modelKey);
            return c.inputUsd + c.cacheWriteUsd + c.cacheReadUsd;
        }
        return Math.max(0, (arm.apiCostUsd || 0) - (arm.thinkingUsd || 0) - (arm.visibleOutputUsd || 0));
    };
    const coldInputUsd = sub.reduce((a, t) => a + armInputUsd(t.cold), 0);
    const plexInputUsd = sub.reduce((a, t) => a + armInputUsd(t.plexer), 0);
    const coldCumIn = sub.reduce((a, t) => a + (t.cold?.cumulativeInputTokens || 0), 0);
    const plexCumIn = sub.reduce((a, t) => a + (t.plexer?.cumulativeInputTokens || 0), 0);
    const coldPostT1 = sub.reduce((a, t) => a + (t.cold?.postTurn1UncachedTokens || 0), 0);
    const plexPostT1 = sub.reduce((a, t) => a + (t.plexer?.postTurn1UncachedTokens || 0), 0);
    const coldPass = sub.filter((t) => t.cold?.passed).length;
    const plexPass = sub.filter((t) => t.plexer?.passed).length;
    const paired = summarizePairedSuite(
        sub.map((t) => ({
            id: t.id,
            holdout: Boolean(t.holdout || t.split === "holdout"),
            negativeControl: Boolean(t.negativeControl || t.group === "negative_control"),
            cold: t.cold,
            plexer: t.plexer,
        }))
    );
    const out = {
        tasks: sub.length,
        coldPass: `${coldPass}/${sub.length}`,
        plexerPass: `${plexPass}/${sub.length}`,
        coldApiCostUsd: Number(coldUsd.toFixed(4)),
        plexerApiCostUsd: Number(plexUsd.toFixed(4)),
        apiCostDeltaPct: coldUsd > 0 ? Number((((plexUsd - coldUsd) / coldUsd) * 100).toFixed(2)) : 0,
        coldInputCostUsd: Number(coldInputUsd.toFixed(4)),
        plexerInputCostUsd: Number(plexInputUsd.toFixed(4)),
        inputCostDeltaPct: coldInputUsd > 0 ? Number((((plexInputUsd - coldInputUsd) / coldInputUsd) * 100).toFixed(2)) : 0,
        coldCumulativeInputTokens: Math.round(coldCumIn),
        plexerCumulativeInputTokens: Math.round(plexCumIn),
        cumulativeInputTokensDeltaPct: coldCumIn > 0 ? Number((((plexCumIn - coldCumIn) / coldCumIn) * 100).toFixed(2)) : 0,
        coldPostTurn1UncachedTokens: Math.round(coldPostT1),
        plexerPostTurn1UncachedTokens: Math.round(plexPostT1),
        postTurn1UncachedDeltaPct: coldPostT1 > 0 ? Number((((plexPostT1 - coldPostT1) / coldPostT1) * 100).toFixed(2)) : 0,
        spectrum: computeSpectrum(sub),
        pairedStats: paired,
    };
    if (includeCacheNormalized) {
        const coldNorm = sub.reduce((a, t) => a + (t.cold?.turn1CacheNormalizedApiCostUsd ?? t.cold?.apiCostUsd ?? 0), 0);
        const plexNorm = sub.reduce((a, t) => a + (t.plexer?.turn1CacheNormalizedApiCostUsd ?? t.plexer?.apiCostUsd ?? 0), 0);
        out.turn1CacheNormalizedApiCostUsd = {
            coldUsd: Number(coldNorm.toFixed(4)),
            plexerUsd: Number(plexNorm.toFixed(4)),
            deltaPct: coldNorm > 0 ? Number((((plexNorm - coldNorm) / coldNorm) * 100).toFixed(2)) : 0,
        };
    }
    return out;
}

export function buildResultPayload({
    modelCfg,
    harness = "agy",
    meta,
    opts,
    taskTrialsMap,
    totalSpentUsd,
    partialTrials = [],
    stoppedReason,
    baseBuildMs = null,
}) {
    const taskList = [];
    let totalColdUsd = 0;
    let totalPlexerUsd = 0;
    let totalIsoAlerts = 0;
    let totalProtojsonErrors = 0;
    let totalSymmetryViolations = 0;
    let overlayBuildTotalMs = 0;

    for (const [, entry] of taskTrialsMap.entries()) {
        for (const tr of entry.trials || []) {
            if (!tr.cacheIsolation?.passed) totalIsoAlerts += 1;
            overlayBuildTotalMs += Number(tr.plexer?.plexerBuildMs || 0);
        }
    }
    const cacheOrder = summarizeCacheOrder([...taskTrialsMap.values()].flatMap(entry =>
        (entry.trials ?? []).map(tr => ({ ...tr, taskId: entry.task.id }))));
    const emitNormalizedCost = !cacheOrder.unverified && (totalIsoAlerts > 0 || cacheOrder.cacheObserved > 0);
    let totalColdNormUsd = 0;
    let totalPlexerNormUsd = 0;

    for (const [taskId, entry] of taskTrialsMap.entries()) {
        const trials = entry.trials.sort((a, b) => a.trial - b.trial);
        if (trials.length === 0) continue;
        const coldAgg = aggregateTrials(trials.map((t) => t.cold));
        const plexAgg = aggregateTrials(trials.map((t) => t.plexer));
        const coldPassCount = trials.filter((t) => t.cold.passed).length;
        const plexPassCount = trials.filter((t) => t.plexer.passed).length;
        const coldPassed = coldPassCount > trials.length / 2;
        const plexPassed = plexPassCount > trials.length / 2;
        const coldMedUsd = coldAgg?.apiCostUsd ?? trials[0].cold.apiCostUsd;
        const plexMedUsd = plexAgg?.apiCostUsd ?? trials[0].plexer.apiCostUsd;
        totalColdUsd += coldMedUsd;
        totalPlexerUsd += plexMedUsd;

        for (const tr of trials) {
            totalProtojsonErrors += (tr.cold.preToolProtojsonErrors || 0) + (tr.plexer.preToolProtojsonErrors || 0);
            totalSymmetryViolations += (tr.cold.symmetryViolations?.length || 0) + (tr.plexer.symmetryViolations?.length || 0);
        }

        const coldArmSummary = {
            ...coldAgg,
            passed: coldPassed,
            resolved: coldPassed,
            passRate: `${coldPassCount}/${trials.length}`,
        };
        const plexArmSummary = {
            ...plexAgg,
            passed: plexPassed,
            resolved: plexPassed,
            passRate: `${plexPassCount}/${trials.length}`,
        };

        let taskNormFields = {};
        if (emitNormalizedCost) {
            const coldNormVals = trials.map((tr) => computeTurn1CacheNormalizedUsd(tr.cold, modelCfg));
            const plexNormVals = trials.map((tr) => computeTurn1CacheNormalizedUsd(tr.plexer, modelCfg));
            const coldMedNorm = Number(medianOf(coldNormVals).toFixed(6));
            const plexMedNorm = Number(medianOf(plexNormVals).toFixed(6));
            coldArmSummary.turn1CacheNormalizedApiCostUsd = coldMedNorm;
            plexArmSummary.turn1CacheNormalizedApiCostUsd = plexMedNorm;
            totalColdNormUsd += coldMedNorm;
            totalPlexerNormUsd += plexMedNorm;
            taskNormFields = {
                turn1CacheNormalizedApiCostUsd: {
                    coldUsd: coldMedNorm,
                    plexerUsd: plexMedNorm,
                    deltaPct: coldMedNorm > 0 ? Number((((plexMedNorm - coldMedNorm) / coldMedNorm) * 100).toFixed(2)) : 0,
                },
            };
        }

        const isHoldout = Boolean(entry.task.holdout || entry.task.split === "holdout");
        const isNegCtrl = Boolean(entry.task.negativeControl || entry.task.group === "negative_control");
        const coldMedWallMs = coldAgg?.totalMs ?? trials[0].cold.totalMs ?? 0;
        const plexMedWallMs = plexAgg?.totalMs ?? trials[0].plexer.totalMs ?? 0;
        taskList.push({
            id: taskId,
            split: entry.task.split,
            holdout: isHoldout,
            negativeControl: isNegCtrl,
            group: entry.task.group,
            kind: entry.task.kind,
            repo: entry.task.repo,
            trialsCompleted: trials.length,
            cold: coldArmSummary,
            plexer: plexArmSummary,
            apiCostDeltaPct: coldMedUsd > 0 ? Number((((plexMedUsd - coldMedUsd) / coldMedUsd) * 100).toFixed(2)) : 0,
            wallTimeDeltaPct: coldMedWallMs > 0 ? Number((((plexMedWallMs - coldMedWallMs) / coldMedWallMs) * 100).toFixed(2)) : 0,
            ...taskNormFields,
            trials: emitNormalizedCost
                ? trials.map((tr) => ({
                    ...tr,
                    cold: { ...tr.cold, turn1CacheNormalizedApiCostUsd: computeTurn1CacheNormalizedUsd(tr.cold, modelCfg) },
                    plexer: { ...tr.plexer, turn1CacheNormalizedApiCostUsd: computeTurn1CacheNormalizedUsd(tr.plexer, modelCfg) },
                }))
                : trials,
        });
    }

    const baseByRepo = baseBuildMs?.byRepo || {};
    const baseTotalMs = Number(baseBuildMs?.totalMs || 0);
    const sumOpts = { includeCacheNormalized: emitNormalizedCost };

    const summarizeActivation = (armKey) => {
        let cliCalls = 0, grepTot = 0, grepRew = 0, grepByp = 0, sliceTot = 0, sliceRew = 0, unbReads = 0;
        const bypassReasons = {};
        for (const t of taskList) {
            for (const tr of t.trials || []) {
                const a = tr?.[armKey];
                if (!a) continue;
                cliCalls += a.plexerCliCalls || 0;
                grepTot += a.codeGrepTotal || 0;
                grepRew += a.codeGrepRewritten || 0;
                grepByp += a.codeGrepBypassed || 0;
                sliceTot += a.shellSliceTotal || 0;
                sliceRew += a.shellSliceRewritten || 0;
                unbReads += a.unboundedCodeReads || 0;
                for (const [rk, rv] of Object.entries(a.grepBypassReasons || {})) {
                    bypassReasons[rk] = (bypassReasons[rk] || 0) + rv;
                }
            }
        }
        const denom = cliCalls + grepTot + sliceTot;
        const handled = cliCalls + grepRew + sliceRew;
        return {
            plexerCliCalls: cliCalls,
            codeGrepTotal: grepTot,
            codeGrepRewritten: grepRew,
            codeGrepBypassed: grepByp,
            grepBypassReasons: bypassReasons,
            shellSliceTotal: sliceTot,
            shellSliceRewritten: sliceRew,
            unboundedCodeReads: unbReads,
            effectivePlexerActivationPct: denom > 0 ? Number(((100 * handled) / denom).toFixed(1)) : null,
        };
    };

    const suiteName = opts.suite === "stress"
        ? "plexer-v3-stress"
        : opts.suite === "realistic"
            ? "plexer-v3-realistic"
            : opts.suite === "edge"
                ? "plexer-v3-edge"
                : opts.suite === "peak"
                    ? "plexer-v3-peak"
                    : "plexer-v3-uncontaminated";
    const allSummary = summarizeGroup(taskList, () => true, sumOpts);
    const overallSpectrum = allSummary?.spectrum || computeSpectrum(taskList);

    const generatedAt = new Date().toISOString();
    const resolvedModel = harness === "claude" ? toClaudeCliModelId(modelCfg) : modelCfg.model;
    const provenance = collectBenchProvenance({
        suiteName,
        split: opts.split,
        harness,
        model: resolvedModel,
        repoRoot: PLEXER_ROOT,
        timestamp: generatedAt,
    });

    return {
        suite: suiteName,
        pricingTableVersion: PRICING_TABLE_VERSION,
        pricing: MODEL_PRICING_USD_PER_M,
        generatedAt,
        plexerVersion: meta.version,
        gitSha: meta.gitSha,
        provenance,
        modelAlias: modelCfg.canonicalAlias,
        model: resolvedModel,
        harness,
        effort: modelCfg.effort,
        isOrchestrator: modelCfg.isOrchestrator,
        orchestrator: modelCfg.orchestrator,
        targetTrials: opts.trials,
        split: opts.split,
        envConfig: {
            sharedEnvKeys: Object.keys(opts.sharedEnv || {}),
            plexerEnvKeys: Object.keys(opts.plexerEnv || {}),
        },
        plexerBuildMs: {
            baseByRepo,
            baseTotalMs,
            overlayTotalMs: overlayBuildTotalMs,
            totalMs: baseTotalMs + overlayBuildTotalMs,
        },
        cumulativeRunSpendUsd: Number(totalSpentUsd.toFixed(4)),
        partialTrials,
        stoppedReason: stoppedReason || null,
        integrity: {
            holdoutLockVerified: true,
            srcAntiGamingClean: true,
            crossArmCacheIsolationAlerts: totalIsoAlerts,
            cacheOrder,
            preToolProtojsonErrors: totalProtojsonErrors,
            symmetryViolations: totalSymmetryViolations,
        },
        activationSummary: {
            cold: summarizeActivation("cold"),
            plexer: summarizeActivation("plexer"),
        },
        summary: {
            all: allSummary,
            spectrum: overallSpectrum,
            train: summarizeGroup(taskList, (t) => t.split === "train", sumOpts),
            holdout: summarizeGroup(taskList, (t) => t.split === "holdout", sumOpts),
            procedural: summarizeGroup(taskList, (t) => t.group === "procedural", sumOpts),
            obfuscated: summarizeGroup(taskList, (t) => t.group === "obfuscated", sumOpts),
            multiturn: summarizeGroup(taskList, (t) => t.group === "multiturn", sumOpts),
            negativeControl: summarizeGroup(taskList, (t) => t.group === "negative_control", sumOpts),
            edgeFloor: summarizeGroup(taskList, (t) => t.group === "edge_floor", sumOpts),
            edgePeak: summarizeGroup(taskList, (t) => t.group === "edge_peak", sumOpts),
            peakRefactor: summarizeGroup(taskList, (t) => t.group === "peak_refactor", sumOpts),
            peakImpactTest: summarizeGroup(taskList, (t) => t.group === "peak_impact_test", sumOpts),
            peakDeepTrace: summarizeGroup(taskList, (t) => t.group === "peak_deep_trace", sumOpts),
            peakHealthCleanup: summarizeGroup(taskList, (t) => t.group === "peak_health_cleanup", sumOpts),
            peakWideMove: summarizeGroup(taskList, (t) => t.group === "peak_wide_move", sumOpts),
            peakWorkspace: summarizeGroup(taskList, (t) => t.group === "peak_workspace", sumOpts),
            peakLongSession: summarizeGroup(taskList, (t) => t.group === "peak_long_session", sumOpts),
            peakLspDiag: summarizeGroup(taskList, (t) => t.group === "peak_lsp_diag", sumOpts),
            totalColdMedianUsd: Number(totalColdUsd.toFixed(4)),
            totalPlexerMedianUsd: Number(totalPlexerUsd.toFixed(4)),
            ...(emitNormalizedCost
                ? {
                    turn1CacheNormalizedApiCostUsd: {
                        coldUsd: Number(totalColdNormUsd.toFixed(4)),
                        plexerUsd: Number(totalPlexerNormUsd.toFixed(4)),
                        deltaPct:
                            totalColdNormUsd > 0
                                ? Number((((totalPlexerNormUsd - totalColdNormUsd) / totalColdNormUsd) * 100).toFixed(2))
                                : 0,
                    },
                }
                : {}),
        },
        tasks: taskList,
    };
}

async function main() {
    const opts = parseCliArgs(process.argv.slice(2));
    if (opts.help) {
        process.stdout.write(RUN_AB_USAGE);
        process.exit(0);
    }
    const VALID_SUITES = new Set(["v3", "stress", "realistic", "edge", "peak"]);
    if (!VALID_SUITES.has(opts.suite)) {
        console.error(`[ABORT] Unknown --suite "${opts.suite}". Expected one of: v3, stress, realistic, edge, peak.`);
        process.exit(1);
    }
    const meta = getRepoMeta();

    // Gate 1: Holdout SHA-256 locks + src/ anti-gaming + task leakage
    const activeTasks = opts.suite === "stress"
        ? STRESS_TASKS
        : opts.suite === "realistic"
            ? REALISTIC_TASKS
            : opts.suite === "edge"
                ? EDGE_TASKS
                : opts.suite === "peak"
                    ? PEAK_TASKS
                    : V3_TASKS;
    const lockRes = opts.suite === "stress"
        ? verifyStressHoldoutLockFile()
        : opts.suite === "realistic"
            ? verifyRealisticHoldoutLockFile()
            : opts.suite === "edge"
                ? verifyEdgeHoldoutLockFile()
                : opts.suite === "peak"
                    ? verifyPeakHoldoutLockFile()
                    : verifyHoldoutLockFile();
    if (!lockRes.ok) {
        console.error(`[ABORT] ${opts.suite} holdout lock mismatch:`, lockRes);
        process.exit(1);
    }
    const srcAudit = auditSourceAntiGaming(PLEXER_ROOT);
    if (!srcAudit.passed) {
        console.error("[ABORT] src/ anti-gaming violation:", srcAudit.violations);
        process.exit(1);
    }
    const suiteAudit = auditSuiteLeakage(
        activeTasks,
        (opts.suite === "stress" || opts.suite === "realistic" || opts.suite === "edge" || opts.suite === "peak")
            ? { checkRepoOverlap: true, strictRepoOverlap: true }
            : { checkRepoOverlap: true, allowSharedGroups: ["procedural", "multiturn"] }
    );
    if (!suiteAudit.passed) {
        console.error(
            `[ABORT] ${opts.suite} task leakage violation:`,
            suiteAudit.taskResults.filter((r) => !r.passed),
            suiteAudit.manifestViolations
        );
        process.exit(1);
    }

    const selectedTasks = activeTasks.filter((t) => {
        if (opts.split !== "all" && t.split !== opts.split) return false;
        if (opts.tasks && !opts.tasks.has(t.id)) return false;
        return true;
    });

    if (opts.dryRun) {
        console.log("=== Plexer v3 Dry Run ===");
        console.log(`Version: ${meta.version} (${meta.gitSha}) | Pricing: ${PRICING_TABLE_VERSION}`);
        console.log(`Holdout locks: PASS (${lockRes.lockedCount} locked) | src/ anti-gaming: PASS (${srcAudit.filesScanned} files) | Task leakage: PASS (${suiteAudit.cleanTasks}/${suiteAudit.totalTasks}, repo_overlap=${suiteAudit.repoOverlap.overlapCount}/${suiteAudit.repoOverlap.totalUniqueRepos})`);
        const resolvedSpecs = opts.models.map((m) => {
            const cfg = resolveBenchModelConfig(m, opts.effortOverride);
            const h = resolveV3Harness(m, cfg, opts.harness);
            return `${cfg.canonicalAlias} (${h}:${h === "claude" ? toClaudeCliModelId(cfg) : cfg.model}, effort=${cfg.effort || "orch"})`;
        });
        console.log(`Models: ${resolvedSpecs.join(", ")} | Trials: ${opts.trials} | Split: ${opts.split} | Tasks (${selectedTasks.length}): ${selectedTasks.map((t) => t.id).join(", ")}`);
        console.log(`Spend cap: $${opts.maxUsd} | Quota guard: 5h>=${opts.min5h}% weekly>=${opts.minWeekly}%`);
        return;
    }

    const baseRes = ensureV3Bases();
    const baseBuildByRepo = {};
    for (const st of baseRes.indexStats || []) {
        if (st?.repo && typeof st.buildMs === "number") baseBuildByRepo[st.repo] = st.buildMs;
    }
    const indexStatsPath = join(V3_BASE_DIR, "index-stats.json");
    if (existsSync(indexStatsPath)) {
        try {
            for (const st of JSON.parse(readFileSync(indexStatsPath, "utf8"))) {
                if (st?.repo && typeof st.buildMs === "number" && baseBuildByRepo[st.repo] === undefined) {
                    baseBuildByRepo[st.repo] = st.buildMs;
                }
            }
        } catch { /* ignore */ }
    }
    const baseBuildMs = {
        byRepo: baseBuildByRepo,
        totalMs: Object.values(baseBuildByRepo).reduce((a, b) => a + b, 0),
    };
    const agyRuleBody = readFileSync(AGY_RULE_PATH, "utf8").trim();
    const skillBody = readFileSync(SKILL_MD_PATH, "utf8").replace(/^---\n[\s\S]*?\n---\n*/, "").trim();
    const agyHooksJson = buildPlexerAgyHooksJson(PLEXER_HOOK_CLIENT);
    const logDir = join(V3_TMP_ROOT, "plexer-v3-logs");
    mkdirSync(logDir, { recursive: true });
    const claudeHooksSettingsFile = join(logDir, "plexer-v3-claude-settings.json");
    writeFileSync(claudeHooksSettingsFile, buildPlexerClaudeSettingsJson(PLEXER_HOOK_CLIENT), "utf8");

    const budget = createSpendQueue(opts.maxUsd);

    for (const rawModel of opts.models) {
        const modelCfg = resolveBenchModelConfig(rawModel, opts.effortOverride);
        const harness = resolveV3Harness(rawModel, modelCfg, opts.harness);
        const slug = modelCfg.canonicalAlias || normalizeAgyModelAlias(rawModel);
        const outPath = opts.outArg && opts.models.length === 1
            ? resolve(opts.outArg)
            : opts.suite === "stress"
                ? join(__dirname, "ablations", `results-v3-stress-${slug}.json`)
                : opts.suite === "realistic"
                    ? join(__dirname, "ablations", `results-v3-realistic-${slug}.json`)
                    : opts.suite === "edge"
                        ? join(__dirname, "ablations", `results-v3-edge-${slug}.json`)
                        : opts.suite === "peak"
                            ? join(__dirname, "ablations", `results-v3-peak-${slug}.json`)
                            : join(__dirname, `results-v3-${slug}.json`);

        const taskTrialsMap = new Map();
        const partialTrials = [];
        if (opts.resume && existsSync(outPath)) {
            try {
                const prev = JSON.parse(readFileSync(outPath, "utf8"));
                if (Array.isArray(prev.partialTrials)) partialTrials.push(...prev.partialTrials);
                for (const pt of prev.tasks || []) {
                    const spec = activeTasks.find((x) => x.id === pt.id);
                    if (spec && Array.isArray(pt.trials) && pt.trials.length > 0) {
                        taskTrialsMap.set(pt.id, { task: spec, trials: pt.trials });
                    }
                }
                console.log(`[resume] Loaded ${taskTrialsMap.size} tasks from ${outPath}`);
            } catch {
                // ignore malformed resume
            }
        }

        let stoppedReason = null;
        const workerCount = Math.min(opts.taskConcurrency, selectedTasks.length);
        console.log(`\n=== Plexer v3 Live A/B: ${modelCfg.canonicalAlias} [harness=${harness}] (${selectedTasks.length} tasks x ${opts.trials} trials, taskConcurrency=${workerCount}) ===`);

        let nextTaskIdx = 0;
        const runWorker = async (workerId) => {
            const sterileHome = harness === "agy"
                ? createSterileBenchHome(`v3-${modelCfg.canonicalAlias}-w${workerId}`, V3_TMP_ROOT)
                : null;
            try {
                while (!stoppedReason) {
                    const ti = nextTaskIdx++;
                    if (ti >= selectedTasks.length) break;
                    const task = selectedTasks[ti];
                    if (!taskTrialsMap.has(task.id)) {
                        taskTrialsMap.set(task.id, { task, trials: [] });
                    }
                    const entry = taskTrialsMap.get(task.id);

                    for (let trial = 1; trial <= opts.trials; trial++) {
                        if (stoppedReason) break;
                        if (entry.trials.some((tr) => tr.trial === trial)) {
                            console.log(`  [skip] ${task.id} t${trial} already completed`);
                            continue;
                        }
                        if (budget.spent >= opts.maxUsd) {
                            stoppedReason = `Spend cap reached ($${budget.spent.toFixed(2)} >= $${opts.maxUsd})`;
                            console.warn(`[STOP] ${stoppedReason}`);
                            break;
                        }
                        const qChk = checkQuotaGuard(opts);
                        if (!qChk.ok) {
                            stoppedReason = qChk.reason;
                            console.warn(`[STOP] ${stoppedReason}`);
                            break;
                        }

                        // Counterbalance arm order 50/50 across (taskIndex + trial) and NEVER run cold/plexer concurrently!
                        // For Orchestrator, warm the identical built-in base prompt once before armOrder[0] so both arms
                        // observe symmetric Turn-1 built-in prefix cache behavior (while per-arm random nonces isolate rules/repo).
                        if (harness === "agy" && modelCfg.isOrchestrator) {
                            const warm = await budget.run(async () => ({
                                apiCostUsd: await warmOrchestratorBasePrefix({ modelCfg, sterileHome, logDir }),
                            }));
                            if (!warm) { stoppedReason ||= "Spend limit reached"; break; }
                        }
                        const armOrder = (ti + trial) % 2 === 0 ? ["cold", "plexer"] : ["plexer", "cold"];
                        const armResults = {};
                        let pairAborted = false;
                        for (const arm of armOrder) {
                            if (stoppedReason || budget.spent >= opts.maxUsd) {
                                stoppedReason ||= "Spend limit reached";
                                pairAborted = true;
                                break;
                            }
                            console.log(`  [run] ${modelCfg.canonicalAlias} (${harness}) | ${task.id} (${task.repo}) t${trial} arm=${arm} ...`);
                            try {
                                const r = await budget.run((_, recordSpend) => runSingleArm({
                                    recordSpend,
                                    task,
                                    arm,
                                    trial,
                                    modelCfg,
                                    harness,
                                    sterileHome,
                                    agyRuleBody,
                                    skillBody,
                                    agyHooksJson,
                                    claudeHooksSettingsFile,
                                    logDir,
                                    timeoutMs: opts.timeoutMs,
                                    sharedEnv: opts.sharedEnv,
                                    plexerEnv: opts.plexerEnv,
                                    codexSandbox: opts.codexSandbox,
                                    codexDaemonDir: opts.codexDaemonDir,
                                    enableMcp: opts.enableMcp,
                                }));
                                if (r) armResults[arm] = r;
                                if (!r || r.incomplete) {
                                    stoppedReason ||= "Spend limit reached";
                                    pairAborted = true;
                                    break;
                                }
                                const t0Info = arm === "plexer"
                                    ? ` T0=${r.turn0DeliveredBytes}B reread=${r.turn0FilesReread}/${r.turn0FilesInjected}`
                                    : "";
                                console.log(
                                    `        -> [${task.id} t${trial} ${arm}] ${r.passed ? "PASS" : "FAIL"} | $${r.apiCostUsd.toFixed(4)} ` +
                                    `(think=$${r.thinkingUsd.toFixed(4)}) | calls=${r.calls} T1_cr=${r.turn1CacheReadTokens} ` +
                                    `protoErr=${r.preToolProtojsonErrors}${t0Info} | ${(r.totalMs / 1000).toFixed(1)}s`
                                );
                            } catch (err) {
                                if (err?.isAuthOrQuota) {
                                    stoppedReason = err.message;
                                    console.error(`[STOP] ${stoppedReason}`);
                                    pairAborted = true;
                                    break;
                                }
                                stoppedReason = "Arm failed. Reported spend may be incomplete.";
                                partialTrials.push({ taskId: task.id, trial, armOrder, ...armResults, failedArm: arm, stoppedReason });
                                throw err;
                            }
                        }
                        if (pairAborted) {
                            if (Object.keys(armResults).length) partialTrials.push({ taskId: task.id, trial, armOrder, ...armResults, stoppedReason });
                            break;
                        }

                        const iso = checkCrossArmCacheIsolation(armResults.cold, armResults.plexer);
                        if (!iso.passed) {
                            console.warn(`  [WARN] Cache isolation alert on ${task.id} t${trial}:`, iso.violations);
                        }
                        entry.trials.push({
                            trial,
                            armOrder,
                            cold: armResults.cold,
                            plexer: armResults.plexer,
                            cacheIsolation: iso,
                        });

                        const snap = buildResultPayload({ modelCfg, harness, meta, opts, taskTrialsMap, totalSpentUsd: budget.spent, partialTrials, stoppedReason, baseBuildMs });
                        mkdirSync(dirname(outPath), { recursive: true });
                        writeFileSync(outPath, `${JSON.stringify(snap, null, 2)}\n`, "utf8");
                    }
                }
            } finally {
                sterileHome?.cleanup();
            }
        };

        const workers = await Promise.allSettled(Array.from({ length: workerCount }, (_, w) => runWorker(w)));
        const failed = workers.find(result => result.status === "rejected");
        if (failed) stoppedReason = "Worker failed. Reported spend may be incomplete.";

        const finalPayload = buildResultPayload({ modelCfg, harness, meta, opts, taskTrialsMap, totalSpentUsd: budget.spent, partialTrials, stoppedReason, baseBuildMs });
        mkdirSync(dirname(outPath), { recursive: true });
        writeFileSync(outPath, `${JSON.stringify(finalPayload, null, 2)}\n`, "utf8");
        console.log(`\nSaved ${outPath}`);
        console.log(JSON.stringify(finalPayload.summary, null, 2));
        if (failed) throw failed.reason;
        if (stoppedReason || budget.spent >= opts.maxUsd) break;
    }
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
    main().catch((err) => {
        console.error(err);
        process.exit(1);
    });
}
