#!/usr/bin/env node
/**
 * Zero-cost offline Turn-0 & PreToolUse evaluator + real subprocess hook latency probe
 * for the Plexer v3 suite (`bench/v3/replay-real.js`).
 *
 * By default evaluates ONLY the `train` split (`--split train`) so tuning never
 * leaks against locked `holdout` tasks. Pass `--split all` to report `train` and
 * `holdout` metrics separately alongside overall metrics.
 *
 * Usage:
 *   TMPDIR=/var/tmp node bench/v3/replay-real.js [--split train|holdout|all] [--gate] [--skip-probe] [--json]
 */

import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { V3_TASKS } from "./tasks.js";
import { ensureV3Bases, PLEXER_ROOT, V3_BASE_DIR } from "./ensure-base.js";
import { FALLBACK_STUB_MARKER } from "./obfuscate.js";
import { handleAgyPreInvocation } from "../../src/hooks/engine/turn0.js";
import { computeApiCostUsd } from "../cost-model.js";
import { shutdownBenchDaemon } from "../agy-bench-helper.js";

export const REPLAY_GATE_FLOORS = Object.freeze({
    minOverallFileRecall: 0.45,
    minOverallSymbolRecall: 0.60,
    minHoldoutSymbolRecall: 0.55,
    maxWarmHookP95Ms: 150,
});

export function evaluateReplayGate({ overall, splits = {}, rows = [], latencyProbe = null } = {}) {
    const gateFailures = [];
    if (overall.anyUserMarkdownBug) {
        gateFailures.push("metadata.user_markdown was unexpectedly emitted");
    }
    if (overall.activeCount <= 0) {
        gateFailures.push("no active tasks evaluated");
    } else {
        if (overall.avgActiveBytes <= 0) {
            gateFailures.push(`avgActiveBytes=${overall.avgActiveBytes} <= 0 (no Turn-0 context delivered)`);
        }
        if (overall.goldFileRecall < REPLAY_GATE_FLOORS.minOverallFileRecall) {
            gateFailures.push(
                `overall goldFileRecall=${overall.goldFileRecall} < ${REPLAY_GATE_FLOORS.minOverallFileRecall}`
            );
        }
        if (overall.symbolRecall < REPLAY_GATE_FLOORS.minOverallSymbolRecall) {
            gateFailures.push(
                `overall symbolRecall=${overall.symbolRecall} < ${REPLAY_GATE_FLOORS.minOverallSymbolRecall}`
            );
        }
    }
    if (splits.holdout && splits.holdout.activeCount > 0 && splits.holdout.symbolRecall < REPLAY_GATE_FLOORS.minHoldoutSymbolRecall) {
        gateFailures.push(
            `holdout symbolRecall=${splits.holdout.symbolRecall} < ${REPLAY_GATE_FLOORS.minHoldoutSymbolRecall}`
        );
    }
    if (overall.negControlCount > 0 && overall.negControlZeroPct !== 1) {
        const failedNcs = rows.filter((r) => r.negControlClean === false).map((r) => `${r.id}(${r.bytes}B)`);
        gateFailures.push(`negControlZeroPct=${overall.negControlZeroPct} < 1.0 (${failedNcs.join(", ")})`);
    }
    if (latencyProbe) {
        if (latencyProbe.invalidJsonCount > 0) {
            gateFailures.push(`hook latency probe returned ${latencyProbe.invalidJsonCount} invalid JSON responses`);
        }
        if (latencyProbe.nonZeroExitCount > 0) {
            gateFailures.push(`hook latency probe had ${latencyProbe.nonZeroExitCount} non-zero exits`);
        }
        if (!latencyProbe.noDaemon && latencyProbe.warmP95Ms > REPLAY_GATE_FLOORS.maxWarmHookP95Ms) {
            gateFailures.push(`warm hook p95 ${latencyProbe.warmP95Ms}ms > ${REPLAY_GATE_FLOORS.maxWarmHookP95Ms}ms`);
        }
    }
    return gateFailures;
}

function parseArgs(argv) {
    const getVal = (flag, dflt) => {
        const idx = argv.indexOf(flag);
        return idx >= 0 && argv[idx + 1] && !argv[idx + 1].startsWith("--") ? argv[idx + 1] : dflt;
    };
    return {
        split: getVal("--split", "train"),
        model: getVal("--model", "gemini-4-neon-high"),
        gate: argv.includes("--gate"),
        skipProbe: argv.includes("--skip-probe"),
        json: argv.includes("--json"),
    };
}

function escapeRegExp(s) {
    return String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function round3(n) {
    return Number((Number.isFinite(n) ? n : 0).toFixed(3));
}

function percentile(values, p) {
    if (!values.length) return 0;
    const sorted = [...values].sort((a, b) => a - b);
    const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
    return Number(sorted[idx].toFixed(1));
}

/**
 * Extract exact repo-relative file paths present in Turn-0 text (verified against `repoDir`).
 * Never uses bare basename substring fallbacks.
 */
function extractExactInjectedFiles(sysMsg, repoDir) {
    const files = new Set();
    if (!sysMsg) return files;
    const candidateRe = /(?<![A-Za-z0-9_./-])((?:[A-Za-z0-9_.-]+\/)+[A-Za-z0-9_.-]+\.[A-Za-z0-9]{1,10}|(?:README|CHANGELOG|LICENSE|Makefile|Dockerfile)(?:\.[A-Za-z0-9]{1,6})?|[A-Za-z0-9_.-]+\.(?:json|toml|yaml|yml|md))(?![A-Za-z0-9_./-])/g;
    for (const m of sysMsg.matchAll(candidateRe)) {
        const norm = m[1].replace(/\\/g, "/").replace(/^\.\//, "");
        if (!norm || norm.startsWith("http")) continue;
        if (existsSync(join(repoDir, norm))) {
            files.add(norm);
        }
    }
    return files;
}

function containsExactRepoPath(sysMsg, relPath) {
    if (!sysMsg || !relPath) return false;
    const norm = relPath.replace(/\\/g, "/").replace(/^\.\//, "");
    const re = new RegExp(`(?<![A-Za-z0-9_./-])${escapeRegExp(norm)}(?![A-Za-z0-9_./-])`);
    return re.test(sysMsg);
}

function summarizeRows(rows) {
    const active = rows.filter((r) => r.negControlClean === null);
    const negs = rows.filter((r) => r.negControlClean !== null);
    const withGoldFiles = active.filter((r) => r.goldFileRecall !== null);
    const withGoldSyms = active.filter((r) => r.symbolRecall !== null);
    const avg = (arr, fn) => (arr.length > 0 ? arr.reduce((a, x) => a + fn(x), 0) / arr.length : 0);

    const negZeroCount = negs.filter((r) => r.negControlClean).length;
    return {
        taskCount: rows.length,
        activeCount: active.length,
        negControlCount: negs.length,
        avgLatencyMs: Math.round(avg(rows, (r) => r.latencyMs)),
        avgBytes: Math.round(avg(rows, (r) => r.bytes)),
        avgActiveBytes: Math.round(avg(active, (r) => r.bytes)),
        activeWithContext: `${active.filter((r) => r.bytes > 0).length}/${active.length}`,
        goldFilePrecision: round3(avg(withGoldFiles, (r) => r.goldFilePrecision ?? 0)),
        goldFileRecall: round3(avg(withGoldFiles, (r) => r.goldFileRecall ?? 0)),
        goldFileF1: round3(avg(withGoldFiles, (r) => r.goldFileF1 ?? 0)),
        symbolRecall: round3(avg(withGoldSyms, (r) => r.symbolRecall ?? 0)),
        negControlZeroBytes: `${negZeroCount}/${negs.length}`,
        negControlZeroPct: negs.length > 0 ? round3(negZeroCount / negs.length) : null,
        anyUserMarkdownBug: rows.some((r) => r.hasUserMarkdown),
    };
}

/**
 * Real subprocess latency probe exercising `bin/plexer-hook-run.sh ./bin/plexer-hook-client.cjs`
 * for `agy-pre-invocation` and `agy-pre-tool` against a live indexed v3 repo.
 */
export async function runSubprocessHookLatencyProbe({ repoDir, iterations = 8, model = "gemini-4-neon-high" } = {}) {
    const noDaemon = process.env.PLEXER_NO_DAEMON === "1";
    const runSh = join(PLEXER_ROOT, "bin", "plexer-hook-run.sh");
    const hookClientRel = "./bin/plexer-hook-client.cjs";
    const tmpRoot = process.env.TMPDIR || tmpdir();
    const probeSock = join(tmpRoot, `plexerd-replay-probe-${process.pid}-${Date.now()}.sock`);
    const sampleRuns = noDaemon ? Math.min(3, iterations) : iterations;

    const env = {
        ...process.env,
        TMPDIR: tmpRoot,
        PLEXER_DAEMON_SOCK: probeSock,
        PLEXER_ENABLE_BENCH_HOOKS: "1",
        PLEXER_DISABLE_HOOKS: "0",
        ...(noDaemon ? { PLEXER_NO_DAEMON: "1" } : {}),
    };

    const invokeHook = (eventName, payloadObj) => {
        const t0 = performance.now();
        const res = spawnSync(runSh, [hookClientRel, eventName], {
            cwd: PLEXER_ROOT,
            env,
            input: JSON.stringify(payloadObj),
            encoding: "utf8",
            timeout: 15_000,
        });
        const ms = performance.now() - t0;
        let jsonValid = false;
        let parsed = null;
        try {
            const out = String(res.stdout || "").trim();
            if (out) {
                parsed = JSON.parse(out);
                jsonValid = Boolean(parsed && typeof parsed === "object");
            }
        } catch {
            jsonValid = false;
        }
        return {
            ms,
            exitCode: res.status ?? 1,
            jsonValid,
            parsed,
            stderr: String(res.stderr || "").slice(0, 200),
        };
    };

    const preInvPayload = (idx) => ({
        cwd: repoDir,
        workspacePaths: [repoDir],
        conversationId: `replay-probe-inv-${process.pid}-${idx}`,
        prompt: "Trace why settlements with 3-decimal currencies fail double-entry posting during reconciliation.",
        modelName: model,
    });

    const preToolPayload = (idx) => ({
        cwd: repoDir,
        workspacePaths: [repoDir],
        conversationId: `replay-probe-tool-${process.pid}-${idx}`,
        toolCall: {
            name: "read_file",
            args: {
                Path: join(repoDir, "src", "clearing", "fee-engine.js"),
                StartLine: 1,
                EndLine: 40,
            },
        },
        modelName: model,
    });

    const preInvWarmMs = [];
    const preToolWarmMs = [];
    let coldWarmupMs = 0;
    let invalidJsonCount = 0;
    let nonZeroExitCount = 0;

    try {
        // Warmup call starts the isolated daemon & loads graph into memory
        const w1 = invokeHook("agy-pre-invocation", preInvPayload("warm1"));
        coldWarmupMs = Number(w1.ms.toFixed(1));
        if (!w1.jsonValid) invalidJsonCount += 1;
        if (w1.exitCode !== 0) nonZeroExitCount += 1;
        const w2 = invokeHook("agy-pre-tool", preToolPayload("warm2"));
        if (!w2.jsonValid) invalidJsonCount += 1;
        if (w2.exitCode !== 0) nonZeroExitCount += 1;

        for (let i = 0; i < sampleRuns; i++) {
            const rInv = invokeHook("agy-pre-invocation", preInvPayload(i));
            preInvWarmMs.push(rInv.ms);
            if (!rInv.jsonValid) invalidJsonCount += 1;
            if (rInv.exitCode !== 0) nonZeroExitCount += 1;

            const rTool = invokeHook("agy-pre-tool", preToolPayload(i));
            preToolWarmMs.push(rTool.ms);
            if (!rTool.jsonValid) invalidJsonCount += 1;
            if (rTool.exitCode !== 0) nonZeroExitCount += 1;
        }
    } finally {
        if (!noDaemon) {
            await shutdownBenchDaemon(probeSock);
        }
    }

    const combined = [...preInvWarmMs, ...preToolWarmMs];
    return {
        daemonMode: noDaemon ? "no-daemon" : "warm-daemon",
        noDaemon,
        samplesPerHook: sampleRuns,
        coldWarmupMs,
        agyPreInvocation: {
            p50Ms: percentile(preInvWarmMs, 50),
            p95Ms: percentile(preInvWarmMs, 95),
            maxMs: percentile(preInvWarmMs, 100),
        },
        agyPreTool: {
            p50Ms: percentile(preToolWarmMs, 50),
            p95Ms: percentile(preToolWarmMs, 95),
            maxMs: percentile(preToolWarmMs, 100),
        },
        warmP50Ms: percentile(combined, 50),
        warmP95Ms: percentile(combined, 95),
        invalidJsonCount,
        nonZeroExitCount,
    };
}

export async function runOfflineReplay({
    split = "train",
    model = "gemini-4-neon-high",
    gate = false,
    skipProbe = false,
} = {}) {
    const indexedRoot = join(V3_BASE_DIR, "indexed");
    if (!existsSync(indexedRoot)) {
        ensureV3Bases();
    }

    const tasks = V3_TASKS.filter((t) => {
        if (split === "all") return true;
        return t.split === split;
    });

    const rows = [];
    const skippedFallbackTasks = [];
    for (const task of tasks) {
        const repoDir = join(indexedRoot, task.repo);
        if (!existsSync(join(repoDir, "plexer", ".cache", "index.sqlite"))) {
            ensureV3Bases({ only: task.repo });
        }
        if (existsSync(join(repoDir, FALLBACK_STUB_MARKER))) {
            skippedFallbackTasks.push(task.id);
            continue;
        }
        const promptText = Array.isArray(task.turns) ? task.turns[0] : task.prompt;
        const cid = `offline-v3-${task.id}-${Date.now()}`;
        const t0 = performance.now();
        const rawOut = await handleAgyPreInvocation(
            {
                cwd: repoDir,
                workspaceRoots: [repoDir],
                workspacePaths: [repoDir],
                conversationId: cid,
                prompt: promptText,
                model,
            },
            {
                captureStdout: true,
                sessionStore: new Map(),
                envFlags: { enableBenchHooks: true, disableHooks: false },
            }
        );
        const latencyMs = Math.round(performance.now() - t0);
        let res = {};
        try {
            res = typeof rawOut === "string" && rawOut.trim() ? JSON.parse(rawOut) : (rawOut || {});
        } catch {
            res = {};
        }
        const injectSteps = Array.isArray(res?.injectSteps) ? res.injectSteps : [];
        const sysMsg = injectSteps[0]?.systemMessage?.systemMessage || "";
        const hasUserMarkdown = Boolean(
            injectSteps.some((s) => s?.metadata?.user_markdown || s?.systemMessage?.metadata?.user_markdown)
        );
        const bytes = Buffer.byteLength(sysMsg, "utf8");
        const estTokens = Math.round(bytes / 4);
        const completeMatches = (sysMsg.match(/\(complete(?:\s*·|\))/g) || []).length;
        const codeBlockMatches = (sysMsg.match(/^```/gm) || []).length / 2;

        const goldFiles = (task.goldFiles || []).map((f) => f.replace(/\\/g, "/").replace(/^\.\//, ""));
        const injectedFiles = extractExactInjectedFiles(sysMsg, repoDir);
        const fileHits = goldFiles.filter((gf) => injectedFiles.has(gf) || containsExactRepoPath(sysMsg, gf));
        const goldFileRecall = goldFiles.length > 0 ? round3(fileHits.length / goldFiles.length) : null;
        const goldFilePrecision =
            goldFiles.length > 0
                ? injectedFiles.size > 0
                    ? round3(fileHits.length / injectedFiles.size)
                    : 0
                : null;
        const goldFileF1 =
            goldFileRecall !== null && goldFilePrecision !== null
                ? goldFilePrecision + goldFileRecall > 0
                    ? round3((2 * goldFilePrecision * goldFileRecall) / (goldFilePrecision + goldFileRecall))
                    : 0
                : null;

        const goldSymbols = task.goldSymbols || [];
        const symHits = goldSymbols.filter((gs) => {
            const re = new RegExp(`(?<![A-Za-z0-9_])${escapeRegExp(gs)}(?![A-Za-z0-9_])`);
            return re.test(sysMsg);
        });
        const symbolRecall = goldSymbols.length > 0 ? round3(symHits.length / goldSymbols.length) : null;

        const estTurn0Usd = computeApiCostUsd(
            { uncachedInputTokens: estTokens, cacheReadTokens: 0, totalModelOutputTokens: 0 },
            model
        ).totalUsd;

        const negControlClean = task.expectTurn0ZeroBytes ? bytes === 0 : null;
        rows.push({
            id: task.id,
            split: task.split,
            group: task.group,
            kind: task.kind,
            repo: task.repo,
            latencyMs,
            bytes,
            estTokens,
            estTurn0Usd: Number(estTurn0Usd.toFixed(6)),
            hasUserMarkdown,
            completeSpans: completeMatches,
            codeBlocks: Math.floor(codeBlockMatches),
            injectedFileCount: injectedFiles.size,
            goldFilePrecision,
            goldFileRecall,
            goldFileF1,
            goldFileHits: `${fileHits.length}/${goldFiles.length}`,
            symbolRecall,
            goldSymbolRecall: symbolRecall,
            goldSymbolHits: `${symHits.length}/${goldSymbols.length}`,
            negControlClean,
            preview: sysMsg.slice(0, 140).replace(/\n/g, " "),
        });
    }

    const overall = summarizeRows(rows);
    const trainRows = rows.filter((r) => r.split === "train");
    const holdoutRows = rows.filter((r) => r.split === "holdout");
    const splits = {};
    if (trainRows.length > 0) splits.train = summarizeRows(trainRows);
    if (holdoutRows.length > 0) splits.holdout = summarizeRows(holdoutRows);

    const probeRepo = join(indexedRoot, "helios-ledger");
    const latencyProbe =
        !skipProbe && existsSync(join(probeRepo, "plexer", ".cache", "index.sqlite"))
            ? await runSubprocessHookLatencyProbe({ repoDir: probeRepo, model })
            : null;

    const gateFailures = evaluateReplayGate({ overall, splits, rows, latencyProbe });

    const summary = {
        split,
        model,
        ...overall,
        splits,
        skippedFallbackTasks,
        latencyProbe,
        gate: {
            enforced: gate,
            passed: gateFailures.length === 0,
            failures: gateFailures,
        },
    };

    return { summary, rows };
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
    const opts = parseArgs(process.argv.slice(2));
    const res = await runOfflineReplay(opts);
    if (opts.json) {
        console.log(JSON.stringify(res, null, 2));
    } else {
        console.log(`=== Plexer v3 Offline Replay (split=${res.summary.split}, model=${res.summary.model}) ===`);
        const fmtSplit = (label, s) =>
            `  ${label.padEnd(8)} | n=${String(s.taskCount).padStart(2)} | avgBytes=${String(s.avgBytes).padStart(5)}B (active=${s.avgActiveBytes}B) | ` +
            `file P/R/F1=${s.goldFilePrecision.toFixed(3)}/${s.goldFileRecall.toFixed(3)}/${s.goldFileF1.toFixed(3)} | ` +
            `symR=${s.symbolRecall.toFixed(3)} | NC_0B=${s.negControlZeroBytes} (${s.negControlZeroPct === null ? "n/a" : (s.negControlZeroPct * 100).toFixed(0) + "%"})`;
        console.log(fmtSplit("overall", res.summary));
        if (res.summary.splits.train) console.log(fmtSplit("train", res.summary.splits.train));
        if (res.summary.splits.holdout) console.log(fmtSplit("holdout", res.summary.splits.holdout));
        if (res.summary.latencyProbe) {
            const lp = res.summary.latencyProbe;
            console.log(
                `  hookProbe [${lp.daemonMode}] | cold=${lp.coldWarmupMs}ms | ` +
                    `pre-inv p50/p95=${lp.agyPreInvocation.p50Ms}/${lp.agyPreInvocation.p95Ms}ms | ` +
                    `pre-tool p50/p95=${lp.agyPreTool.p50Ms}/${lp.agyPreTool.p95Ms}ms | ` +
                    `combined warm p50/p95=${lp.warmP50Ms}/${lp.warmP95Ms}ms`
            );
        }
        console.log(`  gate: ${res.summary.gate.passed ? "PASS" : "FAIL"}${res.summary.gate.failures.length ? ` (${res.summary.gate.failures.join("; ")})` : ""}`);
        console.log("");
        for (const r of res.rows) {
            const nc = r.negControlClean === null ? "" : r.negControlClean ? " [NC:0B PASS]" : " [NC:LEAK FAIL]";
            const prf =
                r.goldFileF1 !== null
                    ? `P/R/F1=${r.goldFilePrecision.toFixed(2)}/${r.goldFileRecall.toFixed(2)}/${r.goldFileF1.toFixed(2)}`
                    : "P/R/F1=n/a";
            console.log(
                `${r.id.padEnd(4)} [${r.split.padEnd(7)}] (${r.repo.padEnd(13)} ${r.kind.padEnd(13)}) | ${String(r.bytes).padStart(5)}B | ` +
                    `${String(r.latencyMs).padStart(3)}ms | files=${r.goldFileHits.padEnd(4)} (${prf}) syms=${r.goldSymbolHits.padEnd(4)} | ` +
                    `complete=${r.completeSpans}${nc}`
            );
        }
    }
    if (opts.gate && !res.summary.gate.passed) {
        process.exit(1);
    }
}
