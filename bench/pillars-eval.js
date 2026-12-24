#!/usr/bin/env node
/**
 * Fast `$0` Deterministic Offline Evaluator for the Plexer Value Pillars Suite (`bench/pillars-eval.js`).
 *
 * Verifies all 12 tasks (6 train + 6 holdout across 6 pillars) with 0 API calls in seconds:
 *   1. Procedural repo materialization & file-scale checks (Pillar 1 ~120-160 files)
 *   2. Hidden post-exit grader sanity (must FAIL on unmodified repo — proves real problem)
 *   3. Graph extraction coverage (`buildGraph` node/edge/symbol coverage)
 *   4. Real Turn-0 hook (`handleAgyPreInvocation`) — targeted precision & strict `0 B` on `zero_drag_nc`
 *   5. Real `blastRadius` recall — caller recall on `wide_blast` and artifact-link recall on `full_antidrift`
 *   6. Affected-test isolation check on `noisy_exec`
 *   7. Holdout SHA-256 lock verification (`bench/pillars-holdout.lock.json`)
 *
 * Usage:
 *   node bench/pillars-eval.js [--split all|train|holdout] [--pillar <name>] [--tasks PL1,PL2] [--json] [--gate]
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { blastRadius } from "../src/blast/blast.js";
import { textReport } from "../src/blast/render.js";
import { loadGraphCached } from "../src/context/graph-store.js";
import { buildGraph } from "../src/graph/build.js";
import { handleAgyPreInvocation } from "../src/hooks/engine/turn0.js";
import { contextDirFor } from "../src/util/paths.js";
import {
    materializePillarRepo,
    PILLARS,
    PILLARS_HOLDOUT_TASKS,
    PILLARS_TASKS,
    PILLARS_TRAIN_TASKS,
    verifyPillarsHoldoutLockFile,
} from "./pillars-tasks.js";

const TMP_ROOT = process.env.TMPDIR || tmpdir();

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

function selectTasks({ split = "all", pillar = null, taskIds = null } = {}) {
    let base;
    if (split === "train") base = PILLARS_TRAIN_TASKS;
    else if (split === "holdout") base = PILLARS_HOLDOUT_TASKS;
    else base = PILLARS_TASKS;
    if (pillar) base = base.filter((t) => t.pillar === pillar);
    if (taskIds && taskIds.size > 0) base = base.filter((t) => taskIds.has(t.id));
    return base;
}

export async function runPillarsEval(opts = {}) {
    const tasks = selectTasks(opts);
    const lockRes = verifyPillarsHoldoutLockFile();
    const rootTmp = mkdtempSync(join(TMP_ROOT, "pillars-eval-"));
    const rows = [];
    const t0All = performance.now();

    try {
        for (let idx = 0; idx < tasks.length; idx++) {
            const task = tasks[idx];
            const repoDir = join(rootTmp, task.id.toLowerCase());
            const tMat0 = performance.now();
            const mat = materializePillarRepo(task, repoDir, { gitInit: false });
            const materializeMs = Number((performance.now() - tMat0).toFixed(2));

            // 1. Grader sanity on untouched fixture: MUST fail before agent solves it
            const baseGrade = task.grade(repoDir);
            const graderSanityOk = Boolean(baseGrade && baseGrade.passed === false);

            // 2. Real Plexer graph build & extraction coverage
            const tBuild0 = performance.now();
            await buildGraph(repoDir, { force: true });
            const buildMs = Number((performance.now() - tBuild0).toFixed(2));
            const graph = loadGraphCached(contextDirFor(repoDir));
            const nodes = Array.isArray(graph?.nodes) ? graph.nodes : [];
            const edges = Array.isArray(graph?.edges) ? graph.edges : [];
            const fileNodes = nodes.filter((n) => n.kind === "file");
            const symbolNodes = nodes.filter((n) => n.kind !== "file");
            const primaryFileIndexed = Boolean(
                !task.primaryFile ||
                task.negativeControl ||
                fileNodes.some((n) => n.path === task.primaryFile)
            );
            const primarySymbolExtracted = Boolean(
                !task.primarySymbol ||
                symbolNodes.some((n) => n.name === task.primarySymbol)
            );
            const scaleOk = task.pillar !== "large_trace" || (mat.fileCount >= 120 && mat.fileCount <= 170);

            // 3. Real Turn-0 hook (`handleAgyPreInvocation`)
            const sessionStore = new Map();
            const sid = `pillars-eval-${task.id}-${process.pid}`;
            const hookOpts = {
                captureStdout: true,
                sessionStore,
                envFlags: {
                    callerCwd: repoDir,
                    enableBenchHooks: true,
                    disableHooks: false,
                },
            };
            const tTurn0 = performance.now();
            const rawTurn0 = await handleAgyPreInvocation(
                { conversationId: sid, workspacePaths: [repoDir], prompt: task.prompt },
                hookOpts
            );
            const turn0Ms = Number((performance.now() - tTurn0).toFixed(2));
            const turn0Text = extractAgyPayload(rawTurn0);
            const turn0Bytes = Buffer.byteLength(turn0Text, "utf8");
            const goldFiles = task.goldFiles || [];
            const turn0HitCount = goldFiles.filter((gf) => turn0Text.includes(gf)).length;
            const turn0PrecisionOk = task.negativeControl
                ? turn0Bytes === 0 && String(rawTurn0 || "").trim() === "{}"
                : turn0Bytes > 0 && (turn0HitCount > 0 || (task.primarySymbol && turn0Text.includes(task.primarySymbol)));

            // 4. Real blastRadius recall (for wide_blast, full_antidrift, noisy_exec)
            let blastRecall = null;
            let blastOk = true;
            let blastTargetCount = 0;
            let blastHitCount = 0;
            if (task.pillar === "wide_blast") {
                const callers = goldFiles.filter((f) => f !== task.primaryFile);
                const report = blastRadius(
                    graph,
                    [{ path: task.primaryFile, status: "M", ranges: [{ start: 1, end: 25 }] }],
                    "working tree",
                    { depth: 3 }
                );
                const text = textReport(report);
                blastTargetCount = callers.length;
                blastHitCount = callers.filter((f) => text.includes(f)).length;
                blastRecall = blastTargetCount > 0 ? Number((blastHitCount / blastTargetCount).toFixed(4)) : 1;
                blastOk = blastRecall >= 0.9;
            } else if (task.pillar === "full_antidrift") {
                const coupled = task.coupledFiles || [];
                const changedFiles = [...new Set([task.primaryFile, ...goldFiles.filter((f) => f.startsWith("src/"))])];
                const report = blastRadius(
                    graph,
                    changedFiles.map((p) => ({ path: p, status: "M", ranges: [{ start: 1, end: 30 }] })),
                    "working tree",
                    { depth: 2 }
                );
                const text = textReport(report);
                blastTargetCount = coupled.length;
                blastHitCount = coupled.filter((f) => text.includes(f)).length;
                blastRecall = blastTargetCount > 0 ? Number((blastHitCount / blastTargetCount).toFixed(4)) : 1;
                blastOk = blastRecall >= 0.6;
            } else if (task.pillar === "noisy_exec") {
                const affectedTests = goldFiles.filter((f) => f.startsWith("test/"));
                const report = blastRadius(
                    graph,
                    [{ path: task.primaryFile, status: "M", ranges: [{ start: 1, end: 15 }] }],
                    "working tree",
                    { depth: 2 }
                );
                const text = textReport(report);
                blastTargetCount = affectedTests.length;
                blastHitCount = affectedTests.filter((f) => text.includes(f)).length;
                const noisyFalseHits = ["test/noisy_reports.test.js", "test/noisy_exports.test.js", "test/noisy_analytics.test.js", "test/noisy_audit.test.js"]
                    .filter((nf) => text.includes(nf)).length;
                blastRecall = blastTargetCount > 0 ? Number((blastHitCount / blastTargetCount).toFixed(4)) : 1;
                blastOk = blastRecall === 1 && noisyFalseHits === 0;
            }

            const passed = Boolean(
                graderSanityOk &&
                scaleOk &&
                primaryFileIndexed &&
                primarySymbolExtracted &&
                turn0PrecisionOk &&
                blastOk
            );

            rows.push({
                id: task.id,
                pillar: task.pillar,
                split: task.split,
                repo: task.repo,
                negativeControl: Boolean(task.negativeControl),
                fileCount: mat.fileCount,
                materializeMs,
                buildMs,
                graphNodes: nodes.length,
                graphEdges: edges.length,
                graderSanityOk,
                baseGradeDetail: baseGrade?.detail || "",
                scaleOk,
                primaryFileIndexed,
                primarySymbolExtracted,
                turn0Bytes,
                turn0Ms,
                turn0HitCount,
                turn0PrecisionOk,
                blastRecall,
                blastHitCount,
                blastTargetCount,
                blastOk,
                passed,
            });
        }
    } finally {
        rmSync(rootTmp, { recursive: true, force: true });
    }

    const totalMs = Number((performance.now() - t0All).toFixed(1));
    const passedCount = rows.filter((r) => r.passed).length;
    const byPillar = {};
    for (const pillar of PILLARS) {
        const sub = rows.filter((r) => r.pillar === pillar);
        if (sub.length === 0) continue;
        byPillar[pillar] = {
            count: sub.length,
            passed: sub.filter((r) => r.passed).length,
            allPassed: sub.every((r) => r.passed),
        };
    }

    const gatePassed = Boolean(lockRes.ok && rows.length > 0 && passedCount === rows.length);
    return {
        gatePassed,
        holdoutLock: lockRes,
        totalMs,
        totalTasks: rows.length,
        passedTasks: passedCount,
        byPillar,
        tasks: rows,
    };
}

function parseArgs(argv) {
    const getVal = (flag, dflt = null) => {
        const idx = argv.indexOf(flag);
        return idx >= 0 && argv[idx + 1] && !argv[idx + 1].startsWith("--") ? argv[idx + 1] : dflt;
    };
    const split = getVal("--split", "all");
    const pillar = getVal("--pillar", null);
    const tasksRaw = getVal("--tasks", null);
    const taskIds = tasksRaw ? new Set(tasksRaw.split(",").map((s) => s.trim()).filter(Boolean)) : null;
    return {
        split,
        pillar,
        taskIds,
        asJson: argv.includes("--json"),
        gate: argv.includes("--gate"),
    };
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) {
    const opts = parseArgs(process.argv.slice(2));
    const report = await runPillarsEval(opts);
    if (opts.asJson) {
        console.log(JSON.stringify(report, null, 2));
    } else {
        console.log(`=== Plexer Value Pillars $0 Offline Eval (${report.totalMs}ms) ===`);
        console.log(`Holdout Lock: ${report.holdoutLock.ok ? "PASS" : "FAIL"} (${report.holdoutLock.lockedCount} locked)`);
        console.log(`Tasks Passed: ${report.passedTasks}/${report.totalTasks}`);
        for (const r of report.tasks) {
            const blastStr = r.blastRecall !== null ? ` blast=${(r.blastRecall * 100).toFixed(0)}%(${r.blastHitCount}/${r.blastTargetCount})` : "";
            const status = r.passed ? "PASS" : "FAIL";
            console.log(
                `  [${status}] ${r.id.padEnd(4)} (${r.split.padEnd(7)} | ${r.pillar.padEnd(17)}) ` +
                    `files=${String(r.fileCount).padStart(3)} nodes=${String(r.graphNodes).padStart(3)} ` +
                    `T0=${String(r.turn0Bytes).padStart(4)}B(${r.turn0PrecisionOk ? "ok" : "MISS"}) ` +
                    `sanity=${r.graderSanityOk ? "ok" : "FAIL"}${blastStr}`
            );
            if (!r.passed) {
                console.log(
                    `         detail: scaleOk=${r.scaleOk} idx=${r.primaryFileIndexed} sym=${r.primarySymbolExtracted} ` +
                        `t0Ok=${r.turn0PrecisionOk} blastOk=${r.blastOk} sanity=${r.graderSanityOk}`
                );
            }
        }
        console.log(`Overall Gate: ${report.gatePassed ? "PASS" : "FAIL"}`);
    }
    if ((opts.gate || !opts.asJson) && !report.gatePassed) {
        process.exit(1);
    }
}
