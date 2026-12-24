#!/usr/bin/env node
/**
 * Unified v2 Multi-Scale & Adversarial A/B Benchmark Runner (`bench/run-v2-ab.js`).
 *
 * Usage:
 *   node bench/run-v2-ab.js --model opus --trials 3 --tier all
 *   node bench/run-v2-ab.js --dry-run
 */
import { execFileSync, spawn } from "node:child_process";
import { createWriteStream, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join, resolve } from "node:path";
import { ALL_V2_TASKS } from "../v2-tasks.js";
import { auditSuiteLeakage } from "../audit-leakage.js";
import { verifyTaskExecution } from "../verify-exec.js";
import { liveBudget, measuredCost } from "../live-budget.js";
import { computeApiCostUsd, MODEL_PRICING_USD_PER_M, PRICING_TABLE_VERSION } from "../cost-model.js";
import { aggregateTrials, summarizePairedSuite } from "../stats.js";
import { ensureV2BaseRepos } from "./ensure-base.js";
import { checkRunConfigSymmetry, checkWorktreeIsolation, gradeTaskArm, parseTranscript } from "../grade.js";
import {
    attachProcessTimeout,
    buildAgyCliArgs,
    buildPlexerAgyHooksJson,
    buildPlexerClaudeSettingsJson,
    configureAgyWorktreeArm,
    createSterileBenchHome,
    isAgyModelAlias,
    normalizeAgyModelAlias,
    pickOrchResultMeta,
    resolveAgyModelConfig,
    shutdownBenchDaemon,
} from "../agy-bench-helper.js";

const CORE_MODELS = [
    "opus",
    "sonnet",
    "orch-frontier-a-b-high",
    "frontier-a-medium",
    "frontier-b-medium",
];

const CLAUDE_MODELS = {
    sonnet: "claude-sonnet-5-5",
    "sonnet-5-5": "claude-sonnet-5-5",
    "claude-sonnet-5-5": "claude-sonnet-5-5",
    opus: "claude-opus-5-5",
    "opus-5-5": "claude-opus-5-5",
    "claude-opus-5-5": "claude-opus-5-5",
};

function parseModelList(modelArg) {
    const raw = String(modelArg || "sonnet").trim();
    if (raw === "all" || raw === "core") return [...CORE_MODELS];
    return raw.split(",").map((s) => s.trim()).filter(Boolean);
}

function parseCliArgs(argv) {
    const getVal = (flag, dflt = null) => {
        const idx = argv.indexOf(flag);
        return idx >= 0 && argv[idx + 1] && !argv[idx + 1].startsWith("--") ? argv[idx + 1] : dflt;
    };
    const smoke = argv.includes("--smoke");
    const model = getVal("--model", smoke ? "core" : "sonnet");
    const trialsRaw = Number(getVal("--trials", smoke ? "1" : "3"));
    const trials = smoke ? 1 : Number.isFinite(trialsRaw) && trialsRaw >= 1 ? Math.floor(trialsRaw) : 3;
    const tier = getVal("--tier", "all");
    const split = getVal("--split", "all");
    const tasksRaw = getVal("--tasks", "all");
    const armArg = getVal("--arm", "both");
    const concurrency = Number(getVal("--concurrency", "4"));
    const maxTasksRaw = getVal("--max-tasks", null);
    const maxTasks = maxTasksRaw !== null && Number.isFinite(Number(maxTasksRaw)) && Number(maxTasksRaw) >= 1
        ? Math.floor(Number(maxTasksRaw))
        : null;
    const maxUsd = liveBudget(argv);
    const hardStopOnCorrectnessDrop = argv.includes("--hard-stop-on-correctness-drop") || argv.includes("--stop-on-correctness-drop");
    const maxDropRaw = Number(getVal("--max-correctness-drop", "0"));
    const maxCorrectnessDrop = Number.isFinite(maxDropRaw) && maxDropRaw >= 0 ? maxDropRaw : 0;
    const outArg = getVal("--out", null);
    return {
        model,
        models: parseModelList(model),
        smoke,
        trials,
        tier,
        split,
        tasks: tasksRaw === "all" ? null : new Set(tasksRaw.split(",").map((s) => s.trim())),
        arms: armArg === "both" || armArg === "all" ? ["cold", "plexer"] : armArg.split(",").map((s) => s.trim()),
        concurrency: Number.isFinite(concurrency) && concurrency >= 1 ? Math.floor(concurrency) : 4,
        maxTasks,
        maxUsd,
        hardStopOnCorrectnessDrop,
        maxCorrectnessDrop,
        useDocker: !argv.includes("--no-docker"),
        dryRun: argv.includes("--dry-run"),
        reindex: argv.includes("--reindex"),
        resume: argv.includes("--resume"),
        outArg,
    };
}

function filterV2Tasks(opts) {
    const filtered = ALL_V2_TASKS.filter((t) => {
        if (opts.tier !== "all" && t.tier !== opts.tier) return false;
        if (opts.split === "train" && (t.holdout || t.negativeControl)) return false;
        if (opts.split === "holdout" && !t.holdout) return false;
        if (opts.split === "negative" && !t.negativeControl) return false;
        if (opts.tasks && !opts.tasks.has(t.id)) return false;
        return true;
    });
    return opts.maxTasks ? filtered.slice(0, opts.maxTasks) : filtered;
}

function purgeSessionFiles(workDir) {
    const cacheDir = join(workDir, "plexer", ".cache");
    if (!existsSync(cacheDir)) return;
    for (const f of readdirSync(cacheDir)) {
        if (f.startsWith("session-")) rmSync(join(cacheDir, f), { force: true });
    }
}

async function runWave(jobs, maxParallel) {
    const results = [];
    let idx = 0;
    const workers = Array.from({ length: Math.min(maxParallel, jobs.length) }, async () => {
        while (idx < jobs.length) {
            const job = jobs[idx++];
            results.push(await job());
        }
    });
    await Promise.all(workers);
    return results;
}

function gradeV2TaskArm(task, workDir, parsed, useDocker) {
    if (task.category === "code-edit" || (task.verifier && task.verifier.kind !== "rubric")) {
        const modOut = execFileSync("git", ["diff", "--name-only"], { cwd: workDir, encoding: "utf8" }).trim();
        const modFiles = modOut ? modOut.split("\n").filter(Boolean) : [];
        const modSet = new Set(modFiles);
        const gold = task.goldFiles || [];
        const matched = gold.filter((f) => modSet.has(f));
        const fileRecall = gold.length > 0 ? Number((matched.length / gold.length).toFixed(3)) : 1;
        const execRes = verifyTaskExecution(task, workDir, { useDocker });
        const hasEdits = Boolean(parsed.didModifyFile || modSet.size > 0);
        const score = execRes.resolved === true && hasEdits ? 8 : matched.length > 0 && hasEdits ? Math.round(fileRecall * 4) : 0;
        return {
            score,
            maxScore: 8,
            resolved: execRes.resolved === null ? null : Boolean(hasEdits && execRes.resolved),
            verificationMode: execRes.verificationMode,
            execDurationMs: execRes.durationMs ?? 0,
            fileRecall,
            modifiedFiles: modFiles,
            goldSourceFiles: gold,
            checks: [{ id: "execution_verifier", passed: execRes.resolved, detail: execRes.stdoutTail || execRes.reason || "" }],
        };
    }

    const g = gradeTaskArm(task, parsed, workDir);
    const resolved = g.score >= 7;
    return {
        score: g.score,
        maxScore: g.maxScore || 8,
        resolved,
        verificationMode: "rubric",
        fileRecall: Number((g.score / (g.maxScore || 8)).toFixed(3)),
        goldSourceFiles: task.goldFiles || [],
        checks: g.checks || [],
    };
}

export function buildV2PreflightSummary(opts = {}) {
    const holdoutPath = resolve(import.meta.dirname, "..", "v2-holdout.json");
    const holdoutManifest = existsSync(holdoutPath)
        ? JSON.parse(readFileSync(holdoutPath, "utf8"))
        : null;
    const leakageAudit = auditSuiteLeakage(ALL_V2_TASKS, { holdoutManifest });
    const selectedTasks = filterV2Tasks({
        tier: opts.tier || "all",
        split: opts.split || "all",
        tasks: opts.tasks || null,
        maxTasks: opts.maxTasks || null,
    });
    const tierCounts = {};
    for (const t of selectedTasks) {
        tierCounts[t.tier] = (tierCounts[t.tier] || 0) + 1;
    }
    return {
        pricingVersion: PRICING_TABLE_VERSION,
        coreModels: CORE_MODELS,
        selectedModels: opts.models || parseModelList(opts.model || "sonnet"),
        modelPricingKeys: Object.keys(MODEL_PRICING_USD_PER_M),
        smoke: Boolean(opts.smoke),
        trials: opts.trials ?? 3,
        unreplicated: (opts.trials ?? 3) < 2,
        maxTasks: opts.maxTasks ?? null,
        maxUsd: opts.maxUsd ?? null,
        hardStopOnCorrectnessDrop: Boolean(opts.hardStopOnCorrectnessDrop),
        maxCorrectnessDrop: opts.maxCorrectnessDrop ?? 0,
        useDocker: opts.useDocker !== false,
        leakageAudit: {
            passed: leakageAudit.passed,
            cleanTasks: leakageAudit.cleanTasks,
            totalTasks: leakageAudit.totalTasks,
            totalViolations: leakageAudit.totalViolations,
        },
        selectedTaskCount: selectedTasks.length,
        trainCount: selectedTasks.filter((t) => !t.holdout && !t.negativeControl).length,
        holdoutCount: selectedTasks.filter((t) => t.holdout).length,
        negativeControlCount: selectedTasks.filter((t) => t.negativeControl).length,
        tierCounts,
        tasks: selectedTasks.map((t) => ({
            id: t.id,
            tier: t.tier,
            repo: t.repo,
            holdout: Boolean(t.holdout),
            negativeControl: Boolean(t.negativeControl),
            verifierKind: t.verifier?.kind || "rubric",
        })),
    };
}

export function loadResumedState({
    outPath = null,
    existingPayload = null,
    selectedTasks = [],
    trials = 3,
    useDocker = true,
    modelAlias,
    isAgy = false,
    modelCfg = null,
}) {
    let payload = existingPayload;
    if (!payload && outPath && existsSync(outPath)) {
        try {
            payload = JSON.parse(readFileSync(outPath, "utf8"));
        } catch {
            return { rawRuns: [], completedPairs: new Set(), priorSpentUsd: 0 };
        }
    }
    if (
        !payload ||
        payload.suite !== "v2" ||
        payload.model !== modelAlias ||
        Number(payload.trials) !== trials ||
        Boolean(payload.useDocker) !== Boolean(useDocker) ||
        !Array.isArray(payload.tasks)
    ) {
        return { rawRuns: [], completedPairs: new Set(), priorSpentUsd: 0 };
    }

    const taskById = new Map(selectedTasks.map((t) => [t.id, t]));
    const rawRuns = [];
    const completedPairs = new Set();
    let reconstructedUsd = 0;

    for (const row of payload.tasks) {
        const task = taskById.get(row.id);
        if (!task || !row.cold || !row.plexer) continue;
        const doneTrials = Math.min(trials, row.cold.trials || 0, row.plexer.trials || 0);
        if (doneTrials < 1) continue;
        const isExec = task.category === "code-edit" || (task.verifier && task.verifier.kind !== "rubric");
        const promptSha256 = createHash("sha256").update(task.prompt("<REPO>"), "utf8").digest("hex");

        for (let trialIdx = 1; trialIdx <= doneTrials; trialIdx++) {
            const idx = trialIdx - 1;
            let validPair = true;
            const pairEntries = [];
            for (const arm of ["cold", "plexer"]) {
                const armRow = row[arm];
                const tStats = armRow?.trialStats || {};
                const sampleTok = tStats.cumulativeInputTokens?.samples?.[idx];
                const sampleScore = tStats.score?.samples?.[idx];
                if (typeof sampleTok !== "number" || !(sampleTok > 0) || typeof sampleScore !== "number") {
                    validPair = false;
                    break;
                }
                const metrics = {};
                for (const [k, stat] of Object.entries(tStats)) {
                    if (Array.isArray(stat?.samples) && typeof stat.samples[idx] === "number") {
                        metrics[k] = stat.samples[idx];
                    }
                }
                metrics.resolved = isExec ? metrics.score >= 8 : metrics.score >= 7;
                if (trialIdx === doneTrials) {
                    for (const metaKey of [
                        "conversationId",
                        "finalResponse",
                        "checks",
                        "verificationMode",
                        "modifiedFiles",
                        "goldSourceFiles",
                        "toolNames",
                        "modelsUsed",
                        "modelBreakdown",
                        "planHandoffs",
                        "planReviews",
                        "didModifyFile",
                        "fileRecall",
                        "maxScore",
                    ]) {
                        if (armRow[metaKey] !== undefined) metrics[metaKey] = armRow[metaKey];
                    }
                    metrics.symmetryViolations = armRow.symmetryViolations || [];
                } else {
                    metrics.symmetryViolations = [];
                }
                pairEntries.push({
                    taskId: task.id,
                    arm,
                    trial: trialIdx,
                    code: 0,
                    resumed: true,
                    configMeta: {
                        model: modelAlias,
                        effort: isAgy ? (modelCfg?.effort || "orchestrator") : "medium",
                        tools: isAgy ? "agy-default" : "Bash,Read,Edit,Write,Grep,Glob",
                        promptSha256,
                    },
                    metrics,
                });
            }
            if (!validPair) break;
            for (const e of pairEntries) {
                rawRuns.push(e);
                reconstructedUsd += e.metrics.apiCostUsd || 0;
            }
            completedPairs.add(`${task.id}#${trialIdx}`);
        }
    }

    const priorSpentUsd =
        typeof payload.spentUsd === "number" && Number.isFinite(payload.spentUsd) && payload.spentUsd > 0
            ? payload.spentUsd
            : reconstructedUsd;
    return { rawRuns, completedPairs, priorSpentUsd };
}

async function runModelSuite(modelName, opts, selectedTasks, preparedBases) {
    const modelCfg = resolveAgyModelConfig(modelName, "medium");
    const modelAlias = modelCfg.isOrchestrator ? modelCfg.canonicalAlias : normalizeAgyModelAlias(modelName);
    const isAgy = isAgyModelAlias(modelName);
    const resolvedClaudeModel = CLAUDE_MODELS[modelName] || modelName;
    const pricingModel = isAgy ? modelCfg.model : resolvedClaudeModel;

    const logDir = `/tmp/plexer-v2-logs/${modelAlias}`;
    mkdirSync(logDir, { recursive: true });
    const benchDaemonSock = `/tmp/plexer-v2-bench-${process.pid}-${modelAlias}.sock`;

    const basePrompt = [
        "You are an expert software engineer solving a repository engineering task.",
        "Work strictly inside the repository directory specified in the prompt.",
        "For question/diagnosis/blast-radius tasks, answer concisely with exact file paths, line numbers, and symbol names.",
        "For code-edit tasks, apply the requested changes directly to all required files in the repository.",
        "Do NOT run slow full-repository test suites, Docker builds, or package installs — focus on accurate code localization and surgical edits.",
    ].join("\n");
    const skillMdRaw = readFileSync(resolve(import.meta.dirname, "../../SKILL.md"), "utf8");
    const skillBody = skillMdRaw.replace(/^---\n[\s\S]*?\n---\n*/, "").trim();
    const agyRuleBody = readFileSync(resolve(import.meta.dirname, "../../rules/AGENTS.md"), "utf8").trim();

    const coldSysFile = join(logDir, "cold-system.txt");
    const plexerSysFile = join(logDir, "plexer-system.txt");
    const plexerHookClient = resolve(import.meta.dirname, "../../bin/plexer-hook-client.cjs");
    const plexerHooksSettingsFile = join(logDir, "plexer-hooks-settings.json");
    writeFileSync(coldSysFile, `${basePrompt}\n`, "utf8");
    writeFileSync(plexerSysFile, `${basePrompt}\n\n${skillBody}\n`, "utf8");
    writeFileSync(plexerHooksSettingsFile, buildPlexerClaudeSettingsJson(plexerHookClient), "utf8");
    const agyHooksJson = buildPlexerAgyHooksJson(plexerHookClient);

    const sterileHome = isAgy && modelCfg.isOrchestrator ? createSterileBenchHome(`v2-${modelAlias}`) : null;

    const workRoot = process.env.PLEXER_BENCH_WORKDIR_ROOT || "/tmp";

    async function runOneTrial(task, arm, trialIdx) {
        const base = preparedBases.get(task.id);
        const workDir = `${workRoot}/plexer-v2-${modelAlias}-${arm}-t${trialIdx}/${task.id}`;
        rmSync(workDir, { recursive: true, force: true });
        mkdirSync(join(workDir, ".."), { recursive: true });
        execFileSync("cp", ["-a", arm === "plexer" ? base.indexedDir : base.cleanDir, workDir]);
        purgeSessionFiles(workDir);

        if (isAgy) {
            configureAgyWorktreeArm({
                workDir,
                arm,
                modelCfg,
                basePrompt,
                agyRuleBody,
                agyHooksJson,
                suiteDesc: "v2 Multi-Scale A/B benchmarking",
                includeWaitHint: true,
            });
        }
        const isolationViolations = checkWorktreeIsolation(workDir, arm);
        const promptText = task.prompt(workDir);
        const promptSha256 = createHash("sha256").update(task.prompt("<REPO>"), "utf8").digest("hex");
        const outJsonl = join(logDir, `${task.id}-${arm}-t${trialIdx}.jsonl`);

        return new Promise((resolveRun, rejectRun) => {
            const cmd = isAgy ? "agy" : "claude";
            const args = isAgy
                ? buildAgyCliArgs({ promptText, arm, modelCfg })
                : [
                      "--setting-sources",
                      "",
                      ...(arm === "plexer" ? ["--settings", plexerHooksSettingsFile] : []),
                      "--disable-slash-commands",
                      "--strict-mcp-config",
                      "--dangerously-skip-permissions",
                      "--tools",
                      "Bash,Read,Edit,Write,Grep,Glob",
                      "--append-system-prompt-file",
                      arm === "plexer" ? plexerSysFile : coldSysFile,
                      "-p",
                      promptText,
                      "--model",
                      resolvedClaudeModel,
                      "--effort",
                      "medium",
                      "--output-format",
                      "stream-json",
                      "--verbose",
                  ];
            const tmpJsonl = `${outJsonl}.tmp`;
            const outStream = createWriteStream(tmpJsonl, { flags: "w" });
            const stderrChunks = [];
            let stderrBytes = 0;
            const env = {
                ...process.env,
                ...(isAgy && modelCfg.isOrchestrator ? (sterileHome?.envOverlay ?? {}) : {}),
                ...(arm === "plexer" ? { PLEXER_DAEMON_SOCK: benchDaemonSock } : {}),
                ...(arm === "plexer"
                    ? {}
                    : { PLEXER_DISABLE_HOOKS: "1", PLEXER_DISABLED: "1" }),
            };
            const child = spawn(cmd, args, { cwd: workDir, env, stdio: ["ignore", "pipe", "pipe"] });
            child.stdout.pipe(outStream);
            child.stderr.on("data", (chunk) => {
                if (stderrBytes < 16384) {
                    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
                    stderrChunks.push(buf);
                    stderrBytes += buf.length;
                }
            });
            let timedOut = false;
            const clearTimeoutHandle = attachProcessTimeout(child, {
                label: `[v2:${modelAlias}] ${task.id} (${arm}#${trialIdx})`,
                onTimeout: () => {
                    timedOut = true;
                },
            });
            child.on("error", (err) => {
                clearTimeoutHandle();
                outStream.end();
                rmSync(workDir, { recursive: true, force: true });
                rejectRun(err);
            });
            child.on("close", (code) => {
                clearTimeoutHandle();
                const exitCode = timedOut ? 124 : code ?? 1;
                const stderrText = Buffer.concat(stderrChunks).toString("utf8").trim();
                outStream.end(() => {
                    const transcriptPath = exitCode === 0 ? outJsonl : tmpJsonl;
                    if (exitCode === 0) renameSync(tmpJsonl, outJsonl);
                    if (exitCode !== 0 && stderrText) {
                        writeFileSync(`${outJsonl}.stderr`, `${stderrText}\n`, "utf8");
                    }
                    let parsed;
                    try {
                        parsed = parseTranscript(transcriptPath, arm);
                    } catch {
                        parsed = {
                            calls: 0,
                            turns: 0,
                            toolOutputTokens: 0,
                            uncachedInputTokens: 0,
                            cacheWriteTokens: 0,
                            cacheReadTokens: 0,
                            cachedInputTokens: 0,
                            cumulativeInputTokens: 0,
                            finalContextTokens: 0,
                            totalModelOutputTokens: 0,
                            searchMs: 0,
                            totalMs: 0,
                            finalResponse: "",
                            symmetryViolations: [],
                            didModifyFile: false,
                        };
                    }
                    const grade = exitCode === 0
                        ? gradeV2TaskArm(task, workDir, parsed, opts.useDocker)
                        : { score: 0, maxScore: 8, resolved: false, verificationMode: "cli-error", fileRecall: 0, checks: [] };
                    rmSync(workDir, { recursive: true, force: true });
                    const apiCost = computeApiCostUsd(parsed, pricingModel);
                    const combinedErr = [stderrText, exitCode !== 0 ? parsed.finalResponse : ""].filter(Boolean).join("\n");
                    const authOrQuotaMatch = combinedErr.match(
                        /(?:\b429\b|rate[_ -]?limit|quota\s*exhaust|resource[_ ]exhausted|unauthorized|invalid[_ ]api[_ ]key|authentication\s*(?:failed|required|error)|oauth\s*(?:error|failed|expired|required)|oauth\s*token\s*(?:invalid|expired)|invalid_grant|not\s*logged\s*in)/i
                    );
                    let cliError = null;
                    if (exitCode !== 0) {
                        cliError = `${cmd} exited ${exitCode}${authOrQuotaMatch ? ` (${authOrQuotaMatch[0]})` : ""}${stderrText ? `: ${stderrText.slice(0, 300)}` : ""}`;
                    } else if (!(parsed.cumulativeInputTokens > 0)) {
                        cliError = `${cmd} returned 0 cumulativeInputTokens${authOrQuotaMatch ? ` (${authOrQuotaMatch[0]})` : ""}`;
                    } else if (authOrQuotaMatch && grade.resolved === false) {
                        cliError = `${cmd} hit ${authOrQuotaMatch[0]}`;
                    }
                    resolveRun({
                        taskId: task.id,
                        arm,
                        trial: trialIdx,
                        code: exitCode,
                        transcriptPath,
                        cliError,
                        configMeta: {
                            model: modelAlias,
                            effort: isAgy ? (modelCfg.effort || "orchestrator") : "medium",
                            tools: isAgy ? "agy-default" : "Bash,Read,Edit,Write,Grep,Glob",
                            promptSha256,
                        },
                        metrics: {
                            ...parsed,
                            ...grade,
                            ...pickOrchResultMeta(parsed),
                            apiCostUsd: apiCost.totalUsd,
                            apiCost,
                            symmetryViolations: [...(parsed.symmetryViolations || []), ...isolationViolations],
                        },
                    });
                });
            });
        });
    }

    const outPath = opts.outArg && opts.models.length === 1
        ? resolve(opts.outArg)
        : resolve(import.meta.dirname, `results-v2-${modelAlias}.json`);

    const resumed = opts.resume
        ? loadResumedState({
              outPath,
              selectedTasks,
              trials: opts.trials,
              useDocker: opts.useDocker,
              modelAlias,
              isAgy,
              modelCfg,
          })
        : { rawRuns: [], completedPairs: new Set(), priorSpentUsd: 0 };

    const pairJobs = [];
    for (let trial = 1; trial <= opts.trials; trial++) {
        for (const t of selectedTasks) {
            if (resumed.completedPairs.has(`${t.id}#${trial}`)) continue;
            pairJobs.push({ task: t, trial });
        }
    }
    if (opts.resume && resumed.completedPairs.size > 0) {
        console.log(
            `[v2-bench] Resuming ${modelAlias}: ${resumed.completedPairs.size} completed pairs preserved ($${resumed.priorSpentUsd.toFixed(4)}), ${pairJobs.length} pairs remaining`
        );
    }

    const rawRuns = [...resumed.rawRuns];
    let spentUsd = resumed.priorSpentUsd;
    let budgetCapped = false;
    let hardStopped = false;
    let hardStopReason = null;

    function buildAndFlushPayload() {
        const taskRows = [];
        const symmetryViolations = [];
        for (const t of selectedTasks) {
            const byArm = { cold: [], plexer: [] };
            for (const r of rawRuns.filter((x) => x.taskId === t.id && x.code === 0 && x.metrics.cumulativeInputTokens > 0)) {
                byArm[r.arm].push(r);
            }
            if (byArm.cold.length === 0 || byArm.plexer.length === 0) continue;
            for (let i = 0; i < Math.min(byArm.cold.length, byArm.plexer.length); i++) {
                symmetryViolations.push(...checkRunConfigSymmetry(byArm.cold[i].configMeta, byArm.plexer[i].configMeta));
            }
            const coldAgg = aggregateTrials(byArm.cold.map((r) => r.metrics));
            const plexerAgg = aggregateTrials(byArm.plexer.map((r) => r.metrics));
            taskRows.push({
                id: t.id,
                tier: t.tier,
                category: t.category,
                repo: t.repo,
                language: t.language,
                fileCount: t.repoFiles,
                holdout: Boolean(t.holdout),
                negativeControl: Boolean(t.negativeControl),
                title: t.title,
                cold: coldAgg,
                plexer: plexerAgg,
            });
        }
        const stats = summarizePairedSuite(taskRows);
        const payload = {
            generatedAt: new Date().toISOString(),
            suite: "v2",
            model: modelAlias,
            smoke: opts.smoke,
            trials: opts.trials,
            unreplicated: opts.trials < 2,
            maxTasks: opts.maxTasks,
            maxUsd: opts.maxUsd,
            spentUsd: Number(spentUsd.toFixed(6)),
            budgetCapped,
            hardStopOnCorrectnessDrop: opts.hardStopOnCorrectnessDrop,
            hardStopped,
            hardStopReason,
            useDocker: opts.useDocker,
            pricingVersion: PRICING_TABLE_VERSION,
            symmetryCheck: { passed: symmetryViolations.length === 0, violations: symmetryViolations },
            stats,
            tasks: taskRows,
        };
        const tmpOut = `${outPath}.tmp.${process.pid}`;
        writeFileSync(tmpOut, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
        renameSync(tmpOut, outPath);
        return taskRows.length;
    }

    try {
        if (opts.hardStopOnCorrectnessDrop || opts.maxUsd !== null) {
            for (const { task, trial } of pairJobs) {
                if (opts.maxUsd !== null && spentUsd >= opts.maxUsd) {
                    budgetCapped = true;
                    break;
                }
                const pairResults = await runWave(
                    opts.arms.map((arm) => () => runOneTrial(task, arm, trial)),
                    Math.min(opts.concurrency, opts.arms.length)
                );
                rawRuns.push(...pairResults);
                for (const r of pairResults) {
                    spentUsd += measuredCost(r?.metrics?.apiCostUsd);
                }
                buildAndFlushPayload();
                const coldRun = pairResults.find((r) => r.arm === "cold");
                const plexerRun = pairResults.find((r) => r.arm === "plexer");
                console.log(
                    `[v2:${modelAlias}] ${task.id} t${trial}: ` +
                        `cold(code=${coldRun?.code ?? "-"}, res=${coldRun?.metrics?.resolved}, score=${coldRun?.metrics?.score ?? "-"}, $${(coldRun?.metrics?.apiCostUsd ?? 0).toFixed(4)}) | ` +
                        `plexer(code=${plexerRun?.code ?? "-"}, res=${plexerRun?.metrics?.resolved}, score=${plexerRun?.metrics?.score ?? "-"}, $${(plexerRun?.metrics?.apiCostUsd ?? 0).toFixed(4)})`
                );
                if (opts.hardStopOnCorrectnessDrop) {
                    const failedCliRun = pairResults.find((r) => r.cliError);
                    if (failedCliRun) {
                        hardStopped = true;
                        hardStopReason = `CLI/auth/quota failure on ${task.id} (${failedCliRun.arm}#${trial}, ${modelAlias}): ${failedCliRun.cliError} [transcript=${failedCliRun.transcriptPath}]`;
                        console.error(`[v2-bench] HARD STOP: ${hardStopReason}`);
                        break;
                    }
                    if (coldRun && plexerRun) {
                        const coldResolved = coldRun.metrics.resolved === true;
                        const plexerFailed = plexerRun.metrics.resolved === false;
                        const scoreDrop =
                            typeof coldRun.metrics.score === "number" &&
                            typeof plexerRun.metrics.score === "number" &&
                            coldRun.metrics.score - plexerRun.metrics.score > opts.maxCorrectnessDrop;
                        if ((coldResolved && plexerFailed) || scoreDrop) {
                            hardStopped = true;
                            hardStopReason = `Correctness drop on ${task.id} trial #${trial} (${modelAlias}): cold(resolved=${coldRun.metrics.resolved}, score=${coldRun.metrics.score}) vs plexer(resolved=${plexerRun.metrics.resolved}, score=${plexerRun.metrics.score}) [transcript=${plexerRun.transcriptPath}]`;
                            console.error(`[v2-bench] HARD STOP: ${hardStopReason}`);
                            break;
                        }
                    }
                }
            }
        } else {
            const jobs = [];
            for (const { task, trial } of pairJobs) {
                for (const arm of opts.arms) {
                    jobs.push(async () => {
                        const r = await runOneTrial(task, arm, trial);
                        rawRuns.push(r);
                        spentUsd += r?.metrics?.apiCostUsd || 0;
                        console.log(
                            `[v2:${modelAlias}] ${task.id} (${arm}#${trial}): code=${r.code}, res=${r.metrics?.resolved}, score=${r.metrics?.score ?? "-"}, $${(r.metrics?.apiCostUsd ?? 0).toFixed(4)}`
                        );
                        buildAndFlushPayload();
                        return r;
                    });
                }
            }
            await runWave(jobs, opts.concurrency);
        }
    } finally {
        await shutdownBenchDaemon(benchDaemonSock);
        sterileHome?.cleanup();
    }

    const savedTaskCount = buildAndFlushPayload();
    console.log(`Saved v2 results (${savedTaskCount} tasks × ${opts.trials} trials, $${spentUsd.toFixed(4)}) to ${outPath}`);
    return { modelAlias, outPath, hardStopped, hardStopReason, budgetCapped, spentUsd };
}

async function main() {
    if (process.argv.includes('--help') || process.argv.includes('-h')) {
        console.log('Use --dry-run or --live --max-usd <amount>.');
        return;
    }
    const opts = parseCliArgs(process.argv.slice(2));
    const preflight = buildV2PreflightSummary(opts);

    if (!preflight.leakageAudit.passed) {
        console.error(
            `[v2-bench] FAIL: Leakage/holdout audit failed (${preflight.leakageAudit.totalViolations} violations). Fix before running.`
        );
        process.exit(1);
    }

    if (opts.dryRun) {
        console.log(JSON.stringify(preflight, null, 2));
        process.exit(0);
    }

    const selectedTasks = filterV2Tasks(opts);
    if (selectedTasks.length === 0) {
        console.error("[v2-bench] No tasks matched filter.");
        process.exit(1);
    }

    const preparedBases = await ensureV2BaseRepos(new Set(selectedTasks.map((t) => t.id)), {
        reindex: opts.reindex,
    });

    for (const modelName of opts.models) {
        if (opts.maxUsd <= 0) break;
        const res = await runModelSuite(modelName, opts, selectedTasks, preparedBases);
        opts.maxUsd -= res.spentUsd;
        if (res.hardStopped) {
            process.exit(2);
        }
    }
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) {
    await main();
}
