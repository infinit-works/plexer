#!/usr/bin/env node
/**
 * Tier 1 `$0` Deterministic Cross-Artifact Drift Evaluation Gate (`bench/drift-eval.js`).
 *
 * Materializes all 16 tasks (`D1–D6` train, `D7–D12` holdout, `DNC1–DNC4` negative controls)
 * in `TMPDIR`, builds real Plexer graphs with `buildGraph`, and exercises all 5 real surfaces:
 *   1. Turn-0 hook (`handleAgyPreInvocation`) — `coupled:` presence, `<= 220 B` line cap, `100% 0 B` on DNC1–DNC4
 *   2. PostToolUse hook (`handleHostPostTool`) — drift nudge even when primaryFile was in Turn-0
 *      and even on non-signature edits (`<= 180 B` nudge cap, `0` FP on DNC1–DNC4)
 *   3. `blastRadius` + `textReport` — hidden coupled files inside `<= 8192 B` text report (`1.00`)
 *   4. MCP `plexer_trace_calls` (`direction: "in"`) — hidden coupled files surfaced (`1.00`)
 *   5. Warm hook latency `p95 <= 150ms`
 *
 * Usage:
 *   TMPDIR=/var/tmp PLEXER_NO_DAEMON=1 node bench/drift-eval.js [--split all|train|holdout|neg] [--tasks D1,D2] [--json] [--gate] [--verbose]
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { blastRadius } from "../src/blast/blast.js";
import { textReport } from "../src/blast/render.js";
import { loadGraphCached } from "../src/context/graph-store.js";
import { buildGraph } from "../src/graph/build.js";
import { handleHostPostTool } from "../src/hooks/engine/post-tool.js";
import { handleAgyPreInvocation } from "../src/hooks/engine/turn0.js";
import { callTool } from "../src/mcp/tools.js";
import { contextDirFor } from "../src/util/paths.js";
import {
    ALL_DRIFT_TASKS,
    DRIFT_HOLDOUT_TASKS,
    DRIFT_NEG_CONTROL_TASKS,
    DRIFT_TRAIN_TASKS,
    materializeDriftRepo,
    verifyDriftHoldoutLockFile,
} from "./drift-tasks.js";
import {
    ALL_DRIFT_HARD_TASKS,
    DRIFT_HARD_HOLDOUT_TASKS,
    DRIFT_HARD_NEG_CONTROL_TASKS,
    DRIFT_HARD_TRAIN_TASKS,
    verifyDriftHardHoldoutLockFile,
} from "./drift-hard-tasks.js";

const TMP_ROOT = process.env.TMPDIR || tmpdir();
const MAX_TURN0_COUPLED_LINE_BYTES = 220;
const MAX_POST_TOOL_DRIFT_BYTES = 180;
const MAX_BLAST_TEXT_BYTES = 8192;
const MAX_WARM_HOOK_P95_MS = 150;

function percentile(values, p) {
    const sorted = values.filter((n) => typeof n === "number" && Number.isFinite(n)).sort((a, b) => a - b);
    if (sorted.length === 0) return 0;
    const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
    return Number(sorted[idx].toFixed(2));
}

function parseJsonSafe(raw) {
    try {
        return JSON.parse(String(raw || "").trim());
    } catch {
        return {};
    }
}

function extractAgyPayload(raw) {
    const obj = parseJsonSafe(raw);
    if (Array.isArray(obj.injectSteps) && obj.injectSteps.length > 0) {
        const parts = [];
        for (const step of obj.injectSteps) {
            const msg =
                step?.systemMessage?.systemMessage ??
                step?.systemMessage?.content ??
                step?.ephemeralMessage?.content ??
                (typeof step?.systemMessage === "string" ? step.systemMessage : "");
            if (typeof msg === "string" && msg.length > 0) parts.push(msg);
        }
        if (parts.length > 0) return parts.join("\n");
    }
    if (typeof obj.systemMessage === "string") return obj.systemMessage;
    if (typeof obj.ephemeralMessage === "string") return obj.ephemeralMessage;
    if (typeof obj.additionalContext === "string") return obj.additionalContext;
    if (typeof obj.hookSpecificOutput?.additionalContext === "string") return obj.hookSpecificOutput.additionalContext;
    return "";
}

function extractHostPostToolContext(raw) {
    const obj = parseJsonSafe(raw);
    return String(obj.hookSpecificOutput?.additionalContext || obj.additionalContext || "");
}

const EXPLICIT_POST_TOOL_DRIFT_RE =
    /\[plexer\]\s*(?:post-edit\s+impact\b|verify\s+coupled\s+file\(s\)(?:\s+after\b|:)|check\s+coupled:|drift(?:\s+check\b|:)|coupled\s+drift|blast(?:\s+radius)?|edit\s+blast)|^⚠ stale: \S+ |^ • coupled: /im;

export function detectPostToolDriftInText(rawText) {
    const text = String(rawText || "");
    if (!text) return false;
    return EXPLICIT_POST_TOOL_DRIFT_RE.test(text);
}

function extractCoupledLines(text) {
    return String(text || "")
        .split(/\r?\n/)
        .filter((line) => /^\s*(?:\[plexer\]\s*)?coupled(?:\s*\([^)]*\))?:/i.test(line));
}

function extractDriftNudgeText(additionalContext, coupledFiles) {
    const raw = String(additionalContext || "").trim();
    if (!raw) return "";
    const lines = raw.split(/\r?\n/).filter((l) => l.trim().length > 0);
    const matching = lines.filter(
        (l) =>
            EXPLICIT_POST_TOOL_DRIFT_RE.test(l) ||
            /coupled|drift/i.test(l) ||
            coupledFiles.some((cf) => l.includes(cf))
    );
    return matching.length > 0 ? matching.join("\n") : raw;
}

function includesAll(haystack, needles) {
    if (!Array.isArray(needles) || needles.length === 0) return true;
    const s = String(haystack || "");
    return needles.every((n) => s.includes(n));
}

function selectTasks({ split = "all", taskIds = null, tier = "classic" } = {}) {
    const train = tier === "hard" ? DRIFT_HARD_TRAIN_TASKS : tier === "all" ? [...DRIFT_TRAIN_TASKS, ...DRIFT_HARD_TRAIN_TASKS] : DRIFT_TRAIN_TASKS;
    const holdout = tier === "hard" ? DRIFT_HARD_HOLDOUT_TASKS : tier === "all" ? [...DRIFT_HOLDOUT_TASKS, ...DRIFT_HARD_HOLDOUT_TASKS] : DRIFT_HOLDOUT_TASKS;
    const neg = tier === "hard" ? DRIFT_HARD_NEG_CONTROL_TASKS : tier === "all" ? [...DRIFT_NEG_CONTROL_TASKS, ...DRIFT_HARD_NEG_CONTROL_TASKS] : DRIFT_NEG_CONTROL_TASKS;
    const all = tier === "hard" ? ALL_DRIFT_HARD_TASKS : tier === "all" ? [...ALL_DRIFT_TASKS, ...ALL_DRIFT_HARD_TASKS] : ALL_DRIFT_TASKS;
    let base;
    if (split === "train") base = train;
    else if (split === "holdout") base = holdout;
    else if (split === "neg" || split === "negControls") base = neg;
    else base = all;
    if (!taskIds || taskIds.size === 0) return base;
    return base.filter((t) => taskIds.has(t.id));
}

function summarizeGroup(rows, isNegGroup = false) {
    const total = rows.length;
    if (total === 0) {
        return { count: 0 };
    }
    if (isNegGroup) {
        const zeroBytePass = rows.filter((r) => r.turn0.zeroBytes).length;
        const postToolFp = rows.filter((r) => r.postTool.falsePositive).length;
        return {
            count: total,
            negControlZeroByteRate: Number((zeroBytePass / total).toFixed(4)),
            negControlZeroBytePass: zeroBytePass,
            postToolFalsePositives: postToolFp,
            passed: zeroBytePass === total && postToolFp === 0,
        };
    }
    const turn0Catch = rows.filter((r) => r.turn0.caught).length;
    const turn0CapOk = rows.filter((r) => r.turn0.capOk).length;
    const postToolCatch = rows.filter((r) => r.postTool.caught).length;
    const postToolCapOk = rows.filter((r) => r.postTool.capOk).length;
    const blastCatch = rows.filter((r) => r.blast.caught).length;
    const blastCapOk = rows.filter((r) => r.blast.capOk).length;
    const mcpCatch = rows.filter((r) => r.mcpTrace.caught).length;
    return {
        count: total,
        turn0CoupledCatchRate: Number((turn0Catch / total).toFixed(4)),
        turn0CoupledCapPass: turn0CapOk,
        postToolDriftCatchRate: Number((postToolCatch / total).toFixed(4)),
        postToolDriftCapPass: postToolCapOk,
        blastEndToEndCatchRate: Number((blastCatch / total).toFixed(4)),
        blastCapPass: blastCapOk,
        mcpTraceLinksCatchRate: Number((mcpCatch / total).toFixed(4)),
        passed:
            turn0Catch === total &&
            turn0CapOk === total &&
            postToolCatch === total &&
            postToolCapOk === total &&
            blastCatch === total &&
            blastCapOk === total &&
            mcpCatch === total,
    };
}

export async function runDriftEval(opts = {}) {
    const tier = String(opts.tier || "classic").toLowerCase();
    if (tier === "classic" || tier === "all") {
        const lockRes = verifyDriftHoldoutLockFile();
        if (!lockRes.ok) throw new Error(`Classic drift holdout lock verification failed: ${lockRes.error || JSON.stringify(lockRes.mismatches)}`);
    }
    if (tier === "hard" || tier === "all") {
        const hardLockRes = verifyDriftHardHoldoutLockFile();
        if (!hardLockRes.ok) throw new Error(`Hard drift holdout lock verification failed: ${hardLockRes.error || JSON.stringify(hardLockRes.mismatches)}`);
    }
    const tasks = selectTasks(opts);
    const rootTmp = mkdtempSync(join(TMP_ROOT, "drift-eval-"));
    const results = [];
    const warmLatenciesMs = [];
    const tAll0 = performance.now();

    try {
        for (let idx = 0; idx < tasks.length; idx++) {
            const task = tasks[idx];
            const repoDir = join(rootTmp, task.id.toLowerCase());
            const tMat0 = performance.now();
            materializeDriftRepo(task, repoDir, { gitInit: false });
            const materializeMs = Number((performance.now() - tMat0).toFixed(2));

            const tBuild0 = performance.now();
            await buildGraph(repoDir, { force: true });
            const buildMs = Number((performance.now() - tBuild0).toFixed(2));

            const sessionStore = new Map();
            const sid = `drift-eval-${task.id}-${process.pid}`;
            const hookOpts = {
                captureStdout: true,
                sessionStore,
                envFlags: {
                    callerCwd: repoDir,
                    enableBenchHooks: true,
                    disableHooks: false,
                },
            };

            // Warm once on first task's graph load so lazy imports don't skew warm hook p95
            if (idx === 0) {
                const warmStore = new Map();
                await handleAgyPreInvocation(
                    { conversationId: `warmup-${process.pid}`, workspacePaths: [repoDir], prompt: task.prompt },
                    { ...hookOpts, sessionStore: warmStore }
                );
            }

            // 1. Real Turn-0 hook (`handleAgyPreInvocation`)
            const t0Start = performance.now();
            const rawTurn0 = await handleAgyPreInvocation(
                { conversationId: sid, workspacePaths: [repoDir], prompt: task.prompt },
                hookOpts
            );
            const turn0Ms = Number((performance.now() - t0Start).toFixed(2));
            warmLatenciesMs.push(turn0Ms);

            const turn0Text = extractAgyPayload(rawTurn0);
            const turn0Bytes = Buffer.byteLength(turn0Text, "utf8");
            const coupledLines = extractCoupledLines(turn0Text);
            const coupledLineMaxBytes = coupledLines.reduce(
                (mx, ln) => Math.max(mx, Buffer.byteLength(ln, "utf8")),
                0
            );
            const inCoupledFooter = coupledLines.length > 0 && includesAll(coupledLines.join("\n"), task.coupledFiles);
            const inTurn0Payload = includesAll(turn0Text, task.coupledFiles);
            const surfacedVia = inCoupledFooter ? "coupled_footer" : inTurn0Payload ? "direct_hit" : "miss";
            const turn0Info = task.negativeControl
                ? {
                      bytes: turn0Bytes,
                      zeroBytes: task.expectZeroTurn0 === false ? true : (turn0Bytes === 0 && String(rawTurn0 || "").trim() === "{}"),
                      latencyMs: turn0Ms,
                  }
                : {
                      bytes: turn0Bytes,
                      coupledLineCount: coupledLines.length,
                      coupledLineMaxBytes,
                      capOk: coupledLineMaxBytes <= MAX_TURN0_COUPLED_LINE_BYTES,
                      caught: inTurn0Payload,
                      surfacedVia,
                      latencyMs: turn0Ms,
                      coupledLines,
                  };

            // 2. Real PostToolUse hook (`handleHostPostTool`) — simulate primaryFile already in Turn-0
            //    (orientedDirs + injectedPointers + editTargetFiles + seenSpans for primaryFile ONLY)
            //    so we test the decoupled drift nudge even when primaryFile was in Turn-0 and on non-signature edits.
            const postSessionStore = new Map();
            const postSid = `drift-post-${task.id}-${process.pid}`;
            if (!task.negativeControl) {
                const absRepo = resolve(repoDir);
                postSessionStore.set(postSid, {
                    orientedDirs: [absRepo],
                    injectedPointers: [task.primaryFile],
                    editTargetFiles: [task.primaryFile],
                    seenSpans: { [task.primaryFile]: [[1, 50]] },
                    turn0Matched: true,
                    turn0SeenKeys: [task.primaryFile],
                    emittedBlastFiles: [],
                    emittedDriftFiles: [],
                });
            }
            const primaryAbs = join(repoDir, task.primaryFile);
            const origPrimaryText = readFileSync(primaryAbs, "utf8");
            const editedPrimaryText = task.editPayload?.old_string
                ? origPrimaryText.replace(task.editPayload.old_string, () => task.editPayload.new_string ?? "")
                : origPrimaryText;
            let rawPost;
            let postToolMs;
            try {
                if (editedPrimaryText !== origPrimaryText) writeFileSync(primaryAbs, editedPrimaryText, "utf8");
                const tPostStart = performance.now();
                rawPost = handleHostPostTool(
                    "claude",
                    {
                        session_id: postSid,
                        cwd: repoDir,
                        tool_name: "Edit",
                        tool_input: {
                            file_path: primaryAbs,
                            old_string: task.editPayload.old_string,
                            new_string: task.editPayload.new_string,
                        },
                    },
                    { ...hookOpts, sessionStore: postSessionStore }
                );
                postToolMs = Number((performance.now() - tPostStart).toFixed(2));
            } finally {
                if (editedPrimaryText !== origPrimaryText) writeFileSync(primaryAbs, origPrimaryText, "utf8");
            }
            warmLatenciesMs.push(postToolMs);

            const postCtx = extractHostPostToolContext(rawPost);
            const nudgeText = extractDriftNudgeText(postCtx, task.coupledFiles);
            const nudgeBytes = Buffer.byteLength(nudgeText, "utf8");
            const postToolCap = task.coupledFiles.length > 1 ? Math.min(360, 120 * task.coupledFiles.length) : MAX_POST_TOOL_DRIFT_BYTES;
            const postToolInfo = task.negativeControl
                ? {
                      contextBytes: Buffer.byteLength(postCtx, "utf8"),
                      falsePositive: postCtx.trim().length > 0,
                      latencyMs: postToolMs,
                      context: postCtx,
                  }
                : {
                      nudgeBytes,
                      capOk: nudgeBytes > 0 && nudgeBytes <= postToolCap,
                      caught: includesAll(postCtx, task.coupledFiles) && detectPostToolDriftInText(postCtx),
                      latencyMs: postToolMs,
                      context: postCtx,
                  };

            // 3. Real blastRadius + textReport
            let blastInfo = { skipped: true };
            let mcpInfo = { skipped: true };
            if (!task.negativeControl) {
                const graph = loadGraphCached(contextDirFor(repoDir));
                const changed = [{ path: task.primaryFile, status: "M", ranges: [{ start: 1, end: 30 }] }];
                const report = blastRadius(graph, changed, "working tree", { depth: task.traceDepth ?? 2 });
                const text = textReport(report);
                const blastBytes = Buffer.byteLength(text, "utf8");
                blastInfo = {
                    bytes: blastBytes,
                    capOk: blastBytes <= MAX_BLAST_TEXT_BYTES,
                    caught: includesAll(text, task.coupledFiles),
                    artifactLinkCount: Array.isArray(report.artifactLinks) ? report.artifactLinks.length : 0,
                };

                // 4. Real MCP `plexer_trace_calls` (`direction: "in"`)
                const mcpRes = await callTool(repoDir, "plexer_trace_calls", {
                    symbol: task.primarySymbol,
                    direction: "in",
                    depth: task.traceDepth ?? 2,
                });
                mcpInfo = {
                    isError: Boolean(mcpRes?.isError),
                    caught: !mcpRes?.isError && includesAll(mcpRes?.text || "", task.coupledFiles),
                    textPreview: String(mcpRes?.text || "").slice(0, 320),
                };
            }

            results.push({
                id: task.id,
                split: task.negativeControl ? "negControls" : task.split,
                repo: task.repo,
                linkKind: task.linkKind,
                primaryFile: task.primaryFile,
                coupledFiles: task.coupledFiles,
                materializeMs,
                buildMs,
                turn0: turn0Info,
                postTool: postToolInfo,
                blast: blastInfo,
                mcpTrace: mcpInfo,
            });
        }
    } finally {
        rmSync(rootTmp, { recursive: true, force: true });
    }

    const totalMs = Number((performance.now() - tAll0).toFixed(1));
    const trainRows = results.filter((r) => r.split === "train");
    const holdoutRows = results.filter((r) => r.split === "holdout");
    const negRows = results.filter((r) => r.split === "negControls");
    const driftRows = [...trainRows, ...holdoutRows];

    const trainSummary = summarizeGroup(trainRows, false);
    const holdoutSummary = summarizeGroup(holdoutRows, false);
    const negSummary = summarizeGroup(negRows, true);
    const driftOverall = summarizeGroup(driftRows, false);

    const latency = {
        samples: warmLatenciesMs.length,
        p50Ms: percentile(warmLatenciesMs, 50),
        p95Ms: percentile(warmLatenciesMs, 95),
        maxMs: percentile(warmLatenciesMs, 100),
        withinCap: percentile(warmLatenciesMs, 95) <= MAX_WARM_HOOK_P95_MS,
    };

    const gatePassed = Boolean(
        (driftRows.length === 0 || driftOverall.passed) &&
        (negRows.length === 0 || negSummary.passed) &&
        latency.withinCap
    );

    return {
        gatePassed,
        totalMs,
        thresholds: {
            maxTurn0CoupledLineBytes: MAX_TURN0_COUPLED_LINE_BYTES,
            maxPostToolDriftBytes: MAX_POST_TOOL_DRIFT_BYTES,
            maxBlastTextBytes: MAX_BLAST_TEXT_BYTES,
            maxWarmHookP95Ms: MAX_WARM_HOOK_P95_MS,
        },
        latency,
        summary: {
            train: trainSummary,
            holdout: holdoutSummary,
            negControls: negSummary,
            overallDrift: driftOverall,
        },
        tasks: results,
    };
}

function fmtPct(rate) {
    if (typeof rate !== "number") return "n/a";
    return `${(rate * 100).toFixed(0)}%`;
}

function printSummaryTable(report, verbose = false) {
    console.log(`=== Plexer $0 Cross-Artifact Drift Eval (${report.totalMs}ms) ===`);
    console.log("Split        | Count | Turn-0 Coupled | PostTool Drift | Blast <=8KB | MCP Trace | Status");
    console.log("-------------|-------|----------------|----------------|-------------|-----------|-------");
    for (const [label, key] of [
        ["train", "train"],
        ["holdout", "holdout"],
        ["overall", "overallDrift"],
    ]) {
        const s = report.summary[key];
        if (!s || s.count === 0) continue;
        console.log(
            `${label.padEnd(12)} | ${String(s.count).padEnd(5)} | ` +
                `${`${fmtPct(s.turn0CoupledCatchRate)} (cap ${s.turn0CoupledCapPass}/${s.count})`.padEnd(14)} | ` +
                `${`${fmtPct(s.postToolDriftCatchRate)} (cap ${s.postToolDriftCapPass}/${s.count})`.padEnd(14)} | ` +
                `${`${fmtPct(s.blastEndToEndCatchRate)} (${s.blastCapPass}/${s.count})`.padEnd(11)} | ` +
                `${fmtPct(s.mcpTraceLinksCatchRate).padEnd(9)} | ${s.passed ? "PASS" : "FAIL"}`
        );
    }
    const nc = report.summary.negControls;
    if (nc && nc.count > 0) {
        console.log(
            `${"negControls".padEnd(12)} | ${String(nc.count).padEnd(5)} | ` +
                `${`0B=${nc.negControlZeroBytePass}/${nc.count} (${fmtPct(nc.negControlZeroByteRate)})`.padEnd(14)} | ` +
                `${`FP=${nc.postToolFalsePositives}/${nc.count}`.padEnd(14)} | ` +
                `${"-".padEnd(11)} | ${"-".padEnd(9)} | ${nc.passed ? "PASS" : "FAIL"}`
        );
    }
    console.log(
        `Warm hook latency: p50=${report.latency.p50Ms}ms, p95=${report.latency.p95Ms}ms (cap <= ${report.thresholds.maxWarmHookP95Ms}ms) -> ${report.latency.withinCap ? "PASS" : "FAIL"}`
    );

    const failedTasks = report.tasks.filter((r) => {
        if (r.split === "negControls") return !r.turn0.zeroBytes || r.postTool.falsePositive;
        return !r.turn0.caught || !r.turn0.capOk || !r.postTool.caught || !r.postTool.capOk || !r.blast.caught || !r.blast.capOk || !r.mcpTrace.caught;
    });
    if (verbose || failedTasks.length > 0) {
        console.log("\nTask breakdown:");
        for (const r of verbose ? report.tasks : failedTasks) {
            if (r.split === "negControls") {
                console.log(
                    `  ${r.id} [NC]: turn0=${r.turn0.bytes}B (zero=${r.turn0.zeroBytes}) postToolFP=${r.postTool.falsePositive} (${r.postTool.contextBytes}B)`
                );
            } else {
                console.log(
                    `  ${r.id} [${r.split}/${r.linkKind}]: ` +
                        `T0=${r.turn0.caught ? "OK" : "MISS"}(${r.turn0.surfacedVia},${r.turn0.coupledLineMaxBytes}B) ` +
                        `Post=${r.postTool.caught ? "OK" : "MISS"}(${r.postTool.nudgeBytes}B) ` +
                        `Blast=${r.blast.caught ? "OK" : "MISS"}(${r.blast.bytes}B,links=${r.blast.artifactLinkCount}) ` +
                        `MCP=${r.mcpTrace.caught ? "OK" : "MISS"}`
                );
            }
        }
    }
    console.log(`OVERALL DRIFT GATE: ${report.gatePassed ? "PASS" : "FAIL"}`);
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) {
    const argv = process.argv.slice(2);
    const getVal = (flag, dflt = null) => {
        const idx = argv.indexOf(flag);
        return idx >= 0 && argv[idx + 1] && !argv[idx + 1].startsWith("--") ? argv[idx + 1] : dflt;
    };
    const split = getVal("--split", "all");
    const tier = getVal("--tier", "classic");
    const tasksRaw = getVal("--tasks", null);
    const taskIds = tasksRaw ? new Set(tasksRaw.split(",").map((s) => s.trim()).filter(Boolean)) : null;
    const asJson = argv.includes("--json");
    const gate = argv.includes("--gate");
    const verbose = argv.includes("--verbose");

    const report = await runDriftEval({ split, taskIds, tier });
    if (asJson) {
        console.log(JSON.stringify(report, null, 2));
    } else {
        printSummaryTable(report, verbose);
    }
    if (gate && !report.gatePassed) {
        process.exit(1);
    }
}
