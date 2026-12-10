#!/usr/bin/env node
/**
 * Plexer Peak-Ceiling Deterministic $0 Offline Benchmark (`bench/peak-eval.js`).
 *
 * Directly contrasts Plexer workflows vs. raw baseline workflows (search +
 * full-file reads + manual per-file edits + full test suites) across all 8
 * Peak Pillars with zero API cost and strict deterministic gates:
 *
 *   1. Wide AST Signature Refactor (`change-signature` across 35+ files + nested + barrel)
 *   2. Impact-Filtered Slow Test Suite (`plexer test` + compressed output vs 40-file suite)
 *   3. Deep 6-Hop Trace + One-Shot Context Pack + DAG Batch (`trace` + `pack` + `batch` on 600 files)
 *   4. Wide Cross-Artifact Move (`plexer move` across 30 JS/test + md + package.json + CI)
 *   5. Multi-Root Polyglot Federated Workspace (`plexer/workspace.json` across JS/Py/Luau)
 *   6. 10-Turn `read-delta` on 1,500-LOC File (+ `--fold` outline & unread-line shift guard)
 *   7. Full-Repo Health Triage + Structural Cleanup (`health` + `prune-dead` + `split-file`)
 *   8. Real LSP-Fused Typed Diagnostics (`luau-lsp` + `plexer diag` vs text grep + unavailable check)
 *
 * Usage:
 *   node bench/peak-eval.js [--gate] [--json] [--help]
 */

import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { buildFoldedFileView } from "../src/ask/fold.js";
import { computeGuardedReadDelta, recordReadSnapshot } from "../src/ask/read-delta.js";
import { formatReadSpans, readSpans } from "../src/ask/read-spans.js";
import { runCli } from "../src/cli/cli-main.js";
import { invalidateGraphCaches, loadGraphCached } from "../src/context/graph-store.js";
import { contextDirFor } from "../src/context/node-file.js";
import { moveFileOrDir, warmMoveGrammars } from "../src/edit/move.js";
import { formatRefactorResult, runStructuralRefactor } from "../src/edit/refactor.js";
import { inspectArtifactLinks } from "../src/graph/artifact-links.js";
import { inspectSyntaxErrorsSync, warmAstGuardGrammars } from "../src/graph/ast-guard.js";
import { buildGraph } from "../src/graph/build.js";
import { compileTaskPack, formatTaskPack } from "../src/graph/pack.js";
import { formatTraceText, traceExecutionFlow } from "../src/graph/trace.js";
import { runHealthScan } from "../src/health/index.js";
import { formatDiagnostics } from "../src/lsp/format.js";
import { createLspPool } from "../src/lsp/pool.js";
import { resolveBinary } from "../src/lsp/registry.js";
import { closeSqliteStores } from "../src/storage/sqlite-store.js";
import { runImpactTests } from "../src/test-runner/impact-test.js";
import { federateAsk, federateCallers, federateRead, writeWorkspace } from "../src/workspace/workspace.js";

function byteLen(s) {
    return Buffer.byteLength(String(s ?? ""), "utf8");
}

function estimateTokens(s) {
    return Math.ceil(byteLen(s) / 4);
}

function pctReduction(baseline, actual) {
    if (!Number.isFinite(baseline) || baseline <= 0) return 0;
    return Number((((baseline - actual) / baseline) * 100).toFixed(1));
}

function roundMs(ms) {
    return Number(ms.toFixed(1));
}

function cleanTestEnv() {
    const env = { ...process.env, PLEXER_NO_DAEMON: "1" };
    for (const key of Object.keys(env)) {
        if (key === "NODE_TEST_CONTEXT" || key.startsWith("NODE_TEST_")) delete env[key];
    }
    return env;
}

function writeFiles(root, files) {
    for (const [rel, content] of Object.entries(files)) {
        const abs = join(root, rel);
        mkdirSync(dirname(abs), { recursive: true });
        writeFileSync(abs, content, "utf8");
    }
}

function initGit(dir) {
    execFileSync("git", ["init", "-q"], { cwd: dir });
    execFileSync("git", ["config", "user.email", "bench@plexer.local"], { cwd: dir });
    execFileSync("git", ["config", "user.name", "Plexer Bench"], { cwd: dir });
    execFileSync("git", ["add", "-A"], { cwd: dir });
    execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir });
}

async function runCliCaptured(argv, opts = {}) {
    let stdout = "";
    let stderr = "";
    let exitCode = 0;
    try {
        await runCli(["node", "plexer", ...argv], {
            isCaptured: true,
            inDaemon: true,
            cwd: opts.cwd ?? process.cwd(),
            stdinText: opts.stdinText ?? null,
            writeOut: (s) => {
                stdout += String(s ?? "");
            },
            writeErr: (s) => {
                stderr += String(s ?? "");
            },
            exit: (c) => {
                exitCode = Number(c) || 0;
                throw Object.assign(new Error(`cli-exit-${exitCode}`), { isCliExit: true });
            },
        });
    } catch (err) {
        if (!err?.isCliExit) throw err;
    }
    return { stdout, stderr, exitCode };
}

function makeRealisticHelperBlock(prefix, count = 4) {
    const lines = [];
    for (let i = 1; i <= count; i++) {
        lines.push(
            `export function ${prefix}Helper${i}(input, factor = ${i}) {`,
            `    const normalized = Number.isFinite(input) ? input : 0;`,
            `    const clamped = Math.max(-1e6, Math.min(1e6, normalized));`,
            `    return Math.round(clamped * (1 + factor * 0.01) * 100) / 100;`,
            `}`,
        );
    }
    return lines.join("\n");
}

// ============================================================================
// Pillar 1: Wide AST Signature Refactor (`change-signature`)
// ============================================================================
async function evalPillar1WideSignatureRefactor(baseDir) {
    const dir = join(baseDir, "p1-signature");
    const files = {};
    files["package.json"] = JSON.stringify({
        name: "peak-p1-signature",
        type: "module",
        scripts: { test: "node --test" },
    }, null, 2) + "\n";

    files["src/pricing.js"] = [
        "const RATES = { USD: 1, EUR: 1.1, GBP: 1.25 };",
        "",
        makeRealisticHelperBlock("pricing", 5),
        "",
        "export function quoteOrder(amount, currency) {",
        "    const rate = RATES[currency] ?? 1;",
        "    return Math.round(amount * rate * 100) / 100;",
        "}",
        "",
    ].join("\n");

    files["src/index.js"] = [
        'export { quoteOrder } from "./pricing.js";',
        "",
    ].join("\n");

    const callerPaths = [];
    for (let i = 1; i <= 35; i++) {
        const tag = String(i).padStart(2, "0");
        const rel = `src/callers/caller-${tag}.js`;
        callerPaths.push(rel);
        const importPath = i % 3 === 0 ? "../index.js" : "../pricing.js";
        files[rel] = [
            `import { quoteOrder } from "${importPath}";`,
            "",
            makeRealisticHelperBlock(`caller${tag}`, 4),
            "",
            `export function buildQuote${tag}(base) {`,
            `    const adjusted = caller${tag}Helper1(base, 0);`,
            `    return quoteOrder(adjusted + ${i}, "USD");`,
            `}`,
            "",
        ].join("\n");
    }

    files["src/nested.js"] = [
        'import { quoteOrder } from "./pricing.js";',
        "",
        makeRealisticHelperBlock("nested", 4),
        "",
        "export function nestedQuote(base) {",
        '    return quoteOrder(quoteOrder(base, "USD"), "EUR");',
        "}",
        "",
    ].join("\n");

    files["test/pricing.test.js"] = [
        'import test from "node:test";',
        'import assert from "node:assert/strict";',
        'import { quoteOrder } from "../src/pricing.js";',
        'import { buildQuote01 } from "../src/callers/caller-01.js";',
        'import { buildQuote03 } from "../src/callers/caller-03.js";',
        'import { buildQuote35 } from "../src/callers/caller-35.js";',
        'import { nestedQuote } from "../src/nested.js";',
        "",
        'test("wide signature refactor preserves runtime semantics", () => {',
        '    assert.equal(quoteOrder(100, "USD"), 100);',
        "    assert.equal(buildQuote01(10), 11);",
        "    assert.equal(buildQuote03(10), 13);",
        "    assert.equal(buildQuote35(10), 45);",
        "    assert.equal(nestedQuote(10), 11);",
        "});",
        "",
    ].join("\n");

    writeFiles(dir, files);
    await buildGraph(dir, { quiet: true });

    // Baseline: 1 rg search + 38 full-file reads (def + barrel + 35 callers + nested + test) + 38 edits + 1 test run
    const baselineFiles = ["src/pricing.js", "src/index.js", ...callerPaths, "src/nested.js", "test/pricing.test.js"];
    const baselineSearchBytes = baselineFiles.reduce((acc, p) => acc + byteLen(`${p}:1:quoteOrder\n`), 0);
    const baselineReadBytes = baselineFiles.reduce((acc, p) => acc + byteLen(files[p]), 0);
    const baselineBytes = baselineSearchBytes + baselineReadBytes;
    const baselineCalls = 1 + baselineFiles.length + 38 + 1;

    await warmAstGuardGrammars([join(dir, "src/pricing.js")]);
    const t0 = performance.now();
    const res = await runStructuralRefactor(dir, "change-signature", ["src/pricing.js:quoteOrder"], {
        reorder: "currency,amount",
        addParam: "taxRate = 1.05",
        passArg: "1.05",
        apply: true,
        test: true,
        timeoutMs: 15_000,
    });
    const elapsedMs = roundMs(performance.now() - t0);
    const plexerOutput = formatRefactorResult(res);
    const plexerBytes = byteLen(plexerOutput);
    const plexerCalls = 1;

    // Verify 100% call-site exactness + 0 syntax errors
    const defAfter = readFileSync(join(dir, "src/pricing.js"), "utf8");
    const defOk = defAfter.includes("export function quoteOrder(currency, amount, taxRate = 1.05)");
    let callersUpdatedExact = 0;
    let syntaxErrors = 0;
    for (const rel of callerPaths) {
        const content = readFileSync(join(dir, rel), "utf8");
        if (content.includes('quoteOrder("USD",') && content.includes(", 1.05)")) callersUpdatedExact++;
        syntaxErrors += inspectSyntaxErrorsSync(rel, content)?.errorCount ?? 0;
    }
    const nestedAfter = readFileSync(join(dir, "src/nested.js"), "utf8");
    const nestedOk = nestedAfter.includes('quoteOrder("EUR", quoteOrder("USD", base, 1.05), 1.05)');
    syntaxErrors += inspectSyntaxErrorsSync("src/nested.js", nestedAfter)?.errorCount ?? 0;
    syntaxErrors += inspectSyntaxErrorsSync("src/pricing.js", defAfter)?.errorCount ?? 0;
    const testAfter = readFileSync(join(dir, "test/pricing.test.js"), "utf8");
    const testUpdatedOk = testAfter.includes('quoteOrder("USD", 100, 1.05)');
    syntaxErrors += inspectSyntaxErrorsSync("test/pricing.test.js", testAfter)?.errorCount ?? 0;

    const testsPassed = Boolean(res.ok && res.applied && (res.testResult?.ok ?? true));
    const exactSites = (defOk ? 1 : 0) + callersUpdatedExact + (nestedOk ? 1 : 0) + (testUpdatedOk ? 1 : 0);
    const expectedSites = 1 + callerPaths.length + 1 + 1;
    const exactnessPct = Number(((exactSites / expectedSites) * 100).toFixed(1));
    const callReductionPct = pctReduction(baselineCalls, plexerCalls);
    const byteReductionPct = pctReduction(baselineBytes, plexerBytes);

    const ok = exactSites === expectedSites && testsPassed && syntaxErrors === 0
        && callReductionPct >= 85 && byteReductionPct >= 80;

    return {
        id: 1,
        name: "Wide AST Signature Refactor",
        ok,
        elapsedMs,
        exactnessPct,
        exactSites,
        expectedSites,
        callSitesUpdated: res.callSitesUpdated ?? 0,
        syntaxErrors,
        testsPassed,
        baselineCalls,
        plexerCalls,
        callReductionPct,
        baselineBytes,
        plexerBytes,
        byteReductionPct,
        baselineTokens: estimateTokens("x".repeat(baselineBytes)),
        plexerTokens: estimateTokens(plexerOutput),
        summary: `exact=${exactSites}/${expectedSites} (0 syntax err, tests=${testsPassed}), calls ${baselineCalls}->${plexerCalls} (-${callReductionPct}%), bytes ${baselineBytes}->${plexerBytes}B (-${byteReductionPct}%)`,
    };
}

// ============================================================================
// Pillar 2: Impact-Filtered Slow Test Suite (`plexer test` + compressed output)
// ============================================================================
async function evalPillar2ImpactTestSuite(baseDir) {
    const dir = join(baseDir, "p2-impact-tests");
    const files = {};
    files["package.json"] = JSON.stringify({
        name: "peak-p2-impact-tests",
        type: "module",
        scripts: { test: "node --test" },
    }, null, 2) + "\n";

    files["src/ledger.js"] = [
        "export function computeBalance(entries) {",
        "    return entries.reduce((sum, n) => sum + Number(n || 0), 0);",
        "}",
        "",
    ].join("\n");

    files["src/formatter.js"] = [
        'import { computeBalance } from "./ledger.js";',
        "export function formatLedgerSummary(entries) {",
        '    return `Balance: ${computeBalance(entries)}`;',
        "}",
        "",
    ].join("\n");

    files["test/ledger.test.js"] = [
        'import test from "node:test";',
        'import assert from "node:assert/strict";',
        'import { computeBalance } from "../src/ledger.js";',
        'test("computeBalance sums entries", () => {',
        "    assert.equal(computeBalance([10, 20, 5]), 35);",
        "});",
        "",
    ].join("\n");

    files["test/formatter.test.js"] = [
        'import test from "node:test";',
        'import assert from "node:assert/strict";',
        'import { formatLedgerSummary } from "../src/formatter.js";',
        'test("formatLedgerSummary renders balance", () => {',
        '    assert.equal(formatLedgerSummary([4, 6]), "Balance: 10");',
        "});",
        "",
    ].join("\n");

    // 38 slow unrelated test files (each 220ms + 80 verbose lines)
    for (let i = 1; i <= 38; i++) {
        const tag = String(i).padStart(2, "0");
        files[`src/mod-${tag}.js`] = `export function modFn${tag}(x) { return x + ${i}; }\n`;
        files[`test/unrelated-${tag}.test.js`] = [
            'import test from "node:test";',
            'import assert from "node:assert/strict";',
            `import { modFn${tag} } from "../src/mod-${tag}.js";`,
            `test("unrelated suite ${tag}", async () => {`,
            "    await new Promise((r) => setTimeout(r, 300));",
            "    for (let k = 1; k <= 80; k++) {",
            `        console.log("[suite-${tag}] verbose diagnostic check #" + k + " status=OK payload=unrelated_module_telemetry_" + k);`,
            "    }",
            `    assert.equal(modFn${tag}(1), ${i + 1});`,
            "});",
            "",
        ].join("\n");
    }

    writeFiles(dir, files);
    initGit(dir);
    await buildGraph(dir, { quiet: true });

    // Edit src/ledger.js so only ledger.test.js & formatter.test.js are impacted
    writeFileSync(
        join(dir, "src/ledger.js"),
        [
            "export function computeBalance(entries) {",
            "    return entries.reduce((sum, n) => sum + Number(n || 0), 0) + 0;",
            "}",
            "",
        ].join("\n"),
        "utf8",
    );

    // Baseline: full `node --test` across all 40 test files
    const tBase0 = performance.now();
    const baseProc = spawnSync(process.execPath, ["--test"], {
        cwd: dir,
        env: cleanTestEnv(),
        encoding: "utf8",
        timeout: 30_000,
        maxBuffer: 16 * 1024 * 1024,
    });
    const baselineWallMs = roundMs(performance.now() - tBase0);
    const baselineOutBytes = byteLen(baseProc.stdout) + byteLen(baseProc.stderr);

    // Plexer: `runImpactTests` (`plexer test`) + `plexer exec` compressed execution check
    const tPlx0 = performance.now();
    const testRes = await runImpactTests(dir, { timeoutMs: 15_000 });
    const plexerWallMs = roundMs(performance.now() - tPlx0);
    const plexerOutText = testRes.output ?? testRes.summary ?? JSON.stringify(testRes);
    const plexerOutBytes = byteLen(plexerOutText);

    const execCli = await runCliCaptured(
        ["exec", "--no-cache", "--", process.execPath, "--test", "test/ledger.test.js", "test/formatter.test.js"],
        { cwd: dir },
    );
    const execOk = execCli.exitCode === 0 && byteLen(execCli.stdout) < baselineOutBytes * 0.15;

    const selected = (testRes.coupledTests ?? testRes.testFiles ?? []).map((p) => String(p).replace(/\\/g, "/"));
    const hitLedger = selected.some((p) => p.endsWith("test/ledger.test.js"));
    const hitFormatter = selected.some((p) => p.endsWith("test/formatter.test.js"));
    const unrelatedSelected = selected.filter((p) => p.includes("unrelated-"));
    const impactedRecall = (hitLedger ? 1 : 0) + (hitFormatter ? 1 : 0);

    const wallReductionPct = pctReduction(baselineWallMs, plexerWallMs);
    const outputReductionPct = pctReduction(baselineOutBytes, plexerOutBytes);
    const ok = Boolean(
        baseProc.status === 0
        && testRes.ok
        && execOk
        && impactedRecall === 2
        && unrelatedSelected.length === 0
        && wallReductionPct >= 60
        && outputReductionPct >= 85,
    );

    return {
        id: 2,
        name: "Impact-Filtered Slow Test Suite",
        ok,
        execOk,
        impactedRecall,
        impactedExpected: 2,
        unrelatedRun: unrelatedSelected.length,
        totalTestsInRepo: 40,
        passed: Boolean(testRes.ok),
        baselineWallMs,
        plexerWallMs,
        wallReductionPct,
        baselineOutBytes,
        plexerOutBytes,
        outputReductionPct,
        summary: `recall=${impactedRecall}/2 (0/38 unrelated, pass=${testRes.ok}), wall ${baselineWallMs}->${plexerWallMs}ms (-${wallReductionPct}%), output ${baselineOutBytes}->${plexerOutBytes}B (-${outputReductionPct}%)`,
    };
}

// ============================================================================
// Pillar 3: Deep 6-Hop Trace + One-Shot Context Pack + DAG Batch (600 files)
// ============================================================================
async function evalPillar3DeepTracePackDag(baseDir) {
    const dir = join(baseDir, "p3-trace-pack-dag");
    const files = {};
    files["package.json"] = JSON.stringify({ name: "peak-p3-monorepo", type: "module" }, null, 2) + "\n";

    // 6-hop production chain: routes/entry -> ctrl -> svc -> queue -> worker -> sink
    files["src/storage/sink.js"] = [
        makeRealisticHelperBlock("sink", 6),
        "export function commitSettlementSink(record) {",
        "    const clean = sinkHelper1(record.amount, 1);",
        "    return { committed: true, id: record.id, total: clean };",
        "}",
        "",
    ].join("\n");

    files["src/workers/worker.js"] = [
        'import { commitSettlementSink } from "../storage/sink.js";',
        makeRealisticHelperBlock("worker", 6),
        "export function processSettlementJob(job) {",
        "    const enriched = { ...job, amount: workerHelper1(job.amount, 1) };",
        "    return commitSettlementSink(enriched);",
        "}",
        "",
    ].join("\n");

    files["src/queue/queue.js"] = [
        'import { processSettlementJob } from "../workers/worker.js";',
        makeRealisticHelperBlock("queue", 6),
        "export function enqueueSettlementJob(payload) {",
        "    const queued = { ...payload, amount: queueHelper1(payload.amount, 1) };",
        "    return processSettlementJob(queued);",
        "}",
        "",
    ].join("\n");

    files["src/services/svc.js"] = [
        'import { enqueueSettlementJob } from "../queue/queue.js";',
        makeRealisticHelperBlock("svc", 6),
        "export function executeSettlement(order) {",
        "    const validated = { id: order.id, amount: svcHelper1(order.amount, 1) };",
        "    return enqueueSettlementJob(validated);",
        "}",
        "",
    ].join("\n");

    files["src/controllers/ctrl.js"] = [
        'import { executeSettlement } from "../services/svc.js";',
        makeRealisticHelperBlock("ctrl", 6),
        "export function dispatchSettlement(req) {",
        "    const order = { id: req.id, amount: ctrlHelper1(req.amount, 1) };",
        "    return executeSettlement(order);",
        "}",
        "",
    ].join("\n");

    files["src/routes/entry.js"] = [
        'import { dispatchSettlement } from "../controllers/ctrl.js";',
        makeRealisticHelperBlock("entry", 6),
        "export function handleSettlementRoute(req) {",
        "    const normalized = { id: req.id, amount: entryHelper1(req.amount, 1) };",
        "    return dispatchSettlement(normalized);",
        "}",
        "",
    ].join("\n");

    files["test/settlement-chain.test.js"] = [
        'import test from "node:test";',
        'import assert from "node:assert/strict";',
        'import { handleSettlementRoute } from "../src/routes/entry.js";',
        'test("6-hop settlement route commits sink", () => {',
        '    const out = handleSettlementRoute({ id: "ord-1", amount: 100 });',
        "    assert.equal(out.committed, true);",
        "});",
        "",
    ].join("\n");

    files["test/sink.test.js"] = [
        'import test from "node:test";',
        'import assert from "node:assert/strict";',
        'import { commitSettlementSink } from "../src/storage/sink.js";',
        'test("sink commits directly", () => {',
        '    assert.equal(commitSettlementSink({ id: "ord-2", amount: 50 }).committed, true);',
        "});",
        "",
    ].join("\n");

    // 200 noisy distractor files matching generic keywords
    for (let i = 1; i <= 200; i++) {
        const tag = String(i).padStart(3, "0");
        files[`src/distractors/dist-${tag}.js`] = [
            `// settlement dispatch queue worker sink route telemetry note ${tag}`,
            makeRealisticHelperBlock(`dist${tag}`, 5),
            `export function describeSettlementNoise${tag}(value) {`,
            `    return "settlement:dispatch:queue:worker:sink:" + dist${tag}Helper1(value, ${i % 5});`,
            `}`,
            "",
        ].join("\n");
    }

    // 392 background domain modules -> 6 + 2 + 200 + 392 = 600 JS files total
    for (let i = 1; i <= 392; i++) {
        const tag = String(i).padStart(3, "0");
        files[`src/modules/mod-${tag}.js`] = [
            `export function computeDomainMetric${tag}(x) {`,
            `    const v = Number(x || 0) + ${i};`,
            `    return v * 2;`,
            `}`,
            "",
        ].join("\n");
    }

    writeFiles(dir, files);
    const tBuild0 = performance.now();
    await buildGraph(dir, { quiet: true });
    const buildMs = roundMs(performance.now() - tBuild0);
    const graph = loadGraphCached(contextDirFor(dir));

    // Baseline: iterative 6-hop searches + full-file reads of all 6 hops + 12 top distractor files + 2 test files
    const chainFiles = [
        "src/routes/entry.js",
        "src/controllers/ctrl.js",
        "src/services/svc.js",
        "src/queue/queue.js",
        "src/workers/worker.js",
        "src/storage/sink.js",
    ];
    const sampledDistractors = Array.from({ length: 12 }, (_, i) => `src/distractors/dist-${String(i + 1).padStart(3, "0")}.js`);
    const baselineReadFiles = [...chainFiles, ...sampledDistractors, "test/settlement-chain.test.js", "test/sink.test.js"];
    const baselineBytes = baselineReadFiles.reduce((acc, p) => acc + byteLen(files[p]), 0) + 200 * 64;
    const baselineCalls = 6 + baselineReadFiles.length;

    // Plexer: trace (depth 6) + one-shot compileTaskPack + JSON DAG batch
    const tQuery0 = performance.now();
    const traceRes = traceExecutionFlow(graph, "handleSettlementRoute", { direction: "down", depth: 6 });
    const traceText = formatTraceText(traceRes);
    const packRes = compileTaskPack(dir, "handleSettlementRoute", { budgetBytes: 4000, graph });
    const packText = formatTaskPack(packRes);
    const tracePackMs = roundMs(performance.now() - tQuery0);

    const dagPayload = JSON.stringify([
        { id: "find", cmd: ["grep", "commitSettlementSink"] },
        { id: "src", cmd: ["read", "$find.top"], after: ["find"] },
        { id: "up", cmd: ["callers", "commitSettlementSink"], after: ["find"] },
    ]);
    const tDag0 = performance.now();
    const dagRun = await runCliCaptured(["batch"], { cwd: dir, stdinText: dagPayload });
    const dagMs = roundMs(performance.now() - tDag0);

    const expectedHops = [
        "handleSettlementRoute",
        "dispatchSettlement",
        "executeSettlement",
        "enqueueSettlementJob",
        "processSettlementJob",
        "commitSettlementSink",
    ];
    const reachedHops = expectedHops.filter((sym) => traceText.includes(sym)).length;
    const reachedHop6 = traceText.includes("commitSettlementSink") && traceText.includes("src/storage/sink.js");
    const dagOk = dagRun.exitCode === 0 && dagRun.stdout.includes("commitSettlementSink") && dagRun.stdout.includes("processSettlementJob");

    const plexerBytes = byteLen(traceText) + byteLen(packText) + byteLen(dagRun.stdout);
    const plexerCalls = 3;
    const byteReductionPct = pctReduction(baselineBytes, plexerBytes);
    const callReductionPct = pctReduction(baselineCalls, plexerCalls);

    const ok = Boolean(
        traceRes.ok
        && reachedHops === expectedHops.length
        && reachedHop6
        && dagOk
        && tracePackMs < 500
        && byteReductionPct >= 75,
    );

    return {
        id: 3,
        name: "Deep 6-Hop Trace + Pack + DAG Batch",
        ok,
        fileCount: 600,
        buildMs,
        tracePackMs,
        dagMs,
        reachedHops,
        expectedHops: expectedHops.length,
        reachedHop6,
        dagOk,
        baselineCalls,
        plexerCalls,
        callReductionPct,
        baselineBytes,
        plexerBytes,
        byteReductionPct,
        summary: `600 files (build=${buildMs}ms), chain=${reachedHops}/6 hops (hop6=${reachedHop6}), trace+pack=${tracePackMs}ms (<500ms), dag=${dagOk}, bytes ${baselineBytes}->${plexerBytes}B (-${byteReductionPct}%)`,
    };
}

// ============================================================================
// Pillar 4: Wide Cross-Artifact Move (`plexer move`)
// ============================================================================
async function evalPillar4WideCrossArtifactMove(baseDir) {
    const dir = join(baseDir, "p4-move");
    const files = {};
    files["package.json"] = JSON.stringify({
        name: "peak-p4-move",
        type: "module",
        exports: {
            "./currency": "./src/utils/currency.js",
        },
        scripts: {
            "check:currency": "node src/utils/currency.js",
            test: "node --test",
        },
    }, null, 2) + "\n";

    files["src/utils/currency.js"] = [
        makeRealisticHelperBlock("currency", 4),
        "export function formatCents(cents) {",
        "    const n = Number(cents || 0);",
        '    return `$${(n / 100).toFixed(2)}`;',
        "}",
        "",
    ].join("\n");

    const consumerPaths = [];
    for (let i = 1; i <= 28; i++) {
        const tag = String(i).padStart(2, "0");
        const rel = `src/consumers/c-${tag}.js`;
        consumerPaths.push(rel);
        files[rel] = [
            'import { formatCents } from "../utils/currency.js";',
            makeRealisticHelperBlock(`consumer${tag}`, 3),
            `export function renderPrice${tag}(cents) {`,
            `    return "item-${tag}:" + formatCents(cents + ${i});`,
            `}`,
            "",
        ].join("\n");
    }

    files["test/currency.test.js"] = [
        'import test from "node:test";',
        'import assert from "node:assert/strict";',
        'import { formatCents } from "../src/utils/currency.js";',
        'test("formatCents formats USD", () => {',
        '    assert.equal(formatCents(1250), "$12.50");',
        "});",
        "",
    ].join("\n");

    files["test/consumers.test.js"] = [
        'import test from "node:test";',
        'import assert from "node:assert/strict";',
        'import { renderPrice01 } from "../src/consumers/c-01.js";',
        'import { renderPrice28 } from "../src/consumers/c-28.js";',
        'test("consumers call moved currency module", () => {',
        '    assert.equal(renderPrice01(99), "item-01:$1.00");',
        '    assert.equal(renderPrice28(72), "item-28:$1.00");',
        "});",
        "",
    ].join("\n");

    files["docs/guide.md"] = [
        "# Billing Currency Guide",
        "",
        "See the shared formatter in [currency helper](../src/utils/currency.js).",
        "CLI path: `src/utils/currency.js`.",
        "",
    ].join("\n");

    files[".github/workflows/ci.yml"] = [
        "name: CI",
        "on: [push]",
        "jobs:",
        "  verify:",
        "    runs-on: ubuntu-latest",
        "    steps:",
        "      - run: node src/utils/currency.js",
        "      - run: node --test",
        "",
    ].join("\n");

    writeFiles(dir, files);
    await buildGraph(dir, { quiet: true });
    const graph = loadGraphCached(contextDirFor(dir));

    // Baseline: mv + rg + 34 reads + 33 edits + test run
    const allTracked = [
        "src/utils/currency.js",
        ...consumerPaths,
        "test/currency.test.js",
        "test/consumers.test.js",
        "docs/guide.md",
        "package.json",
        ".github/workflows/ci.yml",
    ];
    const baselineBytes = allTracked.reduce((acc, p) => acc + byteLen(files[p]), 0);
    const baselineCalls = 1 + 1 + allTracked.length + 33 + 1;

    await warmMoveGrammars(graph.nodes.filter((n) => n.kind === "file" && n.path).map((n) => n.path));
    const t0 = performance.now();
    const moveRes = moveFileOrDir(dir, graph, "src/utils/currency.js", "src/billing/money/currency.js", {
        dryRun: false,
        rebuildGraph: true,
    });
    if (moveRes._rebuildPromise) await moveRes._rebuildPromise;
    const elapsedMs = roundMs(performance.now() - t0);

    const movedExists = existsSync(join(dir, "src/billing/money/currency.js")) && !existsSync(join(dir, "src/utils/currency.js"));
    let consumersExact = 0;
    for (const rel of consumerPaths) {
        const text = readFileSync(join(dir, rel), "utf8");
        if (text.includes("../billing/money/currency.js") && !text.includes("../utils/currency.js")) consumersExact++;
    }
    const test1Text = readFileSync(join(dir, "test/currency.test.js"), "utf8");
    const testUpdated = test1Text.includes("../src/billing/money/currency.js") && !test1Text.includes("../src/utils/currency.js");
    const docText = readFileSync(join(dir, "docs/guide.md"), "utf8");
    const docUpdated = docText.includes("../src/billing/money/currency.js") && docText.includes("`src/billing/money/currency.js`") && !docText.includes("src/utils/currency.js");
    const pkgText = readFileSync(join(dir, "package.json"), "utf8");
    const pkgUpdated = pkgText.includes("src/billing/money/currency.js") && !pkgText.includes("src/utils/currency.js");
    const ciText = readFileSync(join(dir, ".github/workflows/ci.yml"), "utf8");
    const ciUpdated = ciText.includes("src/billing/money/currency.js") && !ciText.includes("src/utils/currency.js");

    // Verify 0 broken artifact links on rebuilt graph
    invalidateGraphCaches();
    await buildGraph(dir, { quiet: true, force: true });
    const postGraph = loadGraphCached(contextDirFor(dir));
    const linkReport = inspectArtifactLinks(dir, postGraph);
    const brokenLinks = linkReport.broken?.length ?? 0;

    // Verify runtime tests pass
    const testProc = spawnSync(process.execPath, ["--test"], { cwd: dir, env: cleanTestEnv(), encoding: "utf8", timeout: 15_000 });
    const runtimeTestsOk = testProc.status === 0;

    const plexerCalls = 1;
    const plexerBytes = byteLen(JSON.stringify({
        from: moveRes.from,
        to: moveRes.to,
        files_moved: moveRes.files_moved,
        updated_importers: moveRes.updated_importers,
        updated_artifacts: moveRes.updated_artifacts,
    }));
    const callReductionPct = pctReduction(baselineCalls, plexerCalls);
    const byteReductionPct = pctReduction(baselineBytes, plexerBytes);

    const exactCount = (movedExists ? 1 : 0) + consumersExact + (testUpdated ? 1 : 0) + (docUpdated ? 1 : 0) + (pkgUpdated ? 1 : 0) + (ciUpdated ? 1 : 0);
    const expectedCount = 1 + consumerPaths.length + 4;

    const ok = Boolean(
        exactCount === expectedCount
        && brokenLinks === 0
        && runtimeTestsOk
        && callReductionPct >= 85,
    );

    return {
        id: 4,
        name: "Wide Cross-Artifact Move",
        ok,
        elapsedMs,
        exactCount,
        expectedCount,
        consumersExact,
        docUpdated,
        pkgUpdated,
        ciUpdated,
        brokenLinks,
        runtimeTestsOk,
        baselineCalls,
        plexerCalls,
        callReductionPct,
        baselineBytes,
        plexerBytes,
        byteReductionPct,
        summary: `exact=${exactCount}/${expectedCount} (doc+pkg+ci updated, brokenLinks=${brokenLinks}, tests=${runtimeTestsOk}), calls ${baselineCalls}->${plexerCalls} (-${callReductionPct}%)`,
    };
}

// ============================================================================
// Pillar 5: Multi-Root Polyglot Federated Workspace (`plexer/workspace.json`)
// ============================================================================
async function evalPillar5FederatedWorkspace(baseDir) {
    const wsRoot = join(baseDir, "p5-workspace");
    const gwDir = join(wsRoot, "gateway-js");
    const riskDir = join(wsRoot, "risk-py");
    const hudDir = join(wsRoot, "hud-luau");

    const gwFiles = {
        "package.json": JSON.stringify({ name: "gateway-js", type: "module" }) + "\n",
        "src/nonce.js": [
            makeRealisticHelperBlock("gwNonce", 4),
            "export function mintSettlementNonce(accountId, epoch) {",
            "    return `${accountId}:${epoch}:gw`;",
            "}",
            "",
        ].join("\n"),
        "src/handler.js": [
            'import { mintSettlementNonce } from "./nonce.js";',
            makeRealisticHelperBlock("gwHandler", 4),
            "export function openSettlementChannel(req) {",
            "    return mintSettlementNonce(req.accountId, req.epoch);",
            "}",
            "",
        ].join("\n"),
    };
    for (let i = 1; i <= 6; i++) {
        gwFiles[`src/bg-${i}.js`] = makeRealisticHelperBlock(`gwBg${i}`, 4) + "\n";
    }

    const pyPad = (prefix) => Array.from({ length: 4 }, (_, idx) => [
        `def ${prefix}_helper_${idx + 1}(val: float, factor: int = ${idx + 1}) -> float:`,
        "    clamped = max(-100000.0, min(100000.0, float(val)))",
        `    return round(clamped * (1.0 + factor * 0.01), 2)`,
        "",
    ].join("\n")).join("\n");

    const riskFiles = {
        "src/nonce.py": [
            pyPad("risk_nonce"),
            "def mintSettlementNonce(account_id: str, epoch: int) -> str:",
            '    return f"{account_id}:{epoch}:risk"',
            "",
        ].join("\n"),
        "src/evaluator.py": [
            "from nonce import mintSettlementNonce",
            pyPad("risk_eval"),
            "def evaluate_settlement_risk(account_id: str, epoch: int) -> str:",
            "    return mintSettlementNonce(account_id, epoch)",
            "",
        ].join("\n"),
    };
    for (let i = 1; i <= 6; i++) {
        riskFiles[`src/bg_${i}.py`] = pyPad(`risk_bg_${i}`) + "\n";
    }

    const luauPad = (prefix) => Array.from({ length: 4 }, (_, idx) => [
        `local function ${prefix}Helper${idx + 1}(val: number): number`,
        `    local clamped = math.clamp(val, -100000, 100000)`,
        `    return clamped * (1 + ${(idx + 1) * 0.01})`,
        "end",
        "",
    ].join("\n")).join("\n");

    const hudFiles = {
        "src/nonce.luau": [
            "--!strict",
            luauPad("hudNonce"),
            "local Nonce = {}",
            "function Nonce.mintSettlementNonce(accountId: string, epoch: number): string",
            '    return string.format("%s:%d:hud", accountId, epoch)',
            "end",
            "return Nonce",
            "",
        ].join("\n"),
        "src/panel.luau": [
            "--!strict",
            'local Nonce = require("./nonce")',
            luauPad("hudPanel"),
            "local Panel = {}",
            "function Panel.renderSettlementBanner(accountId: string, epoch: number): string",
            "    return Nonce.mintSettlementNonce(accountId, epoch)",
            "end",
            "return Panel",
            "",
        ].join("\n"),
    };
    for (let i = 1; i <= 6; i++) {
        hudFiles[`src/bg_${i}.luau`] = `--!strict\n${luauPad(`hudBg${i}`)}return {}\n`;
    }

    writeFiles(gwDir, gwFiles);
    writeFiles(riskDir, riskFiles);
    writeFiles(hudDir, hudFiles);
    initGit(gwDir);
    initGit(riskDir);
    initGit(hudDir);

    await buildGraph(gwDir, { quiet: true });
    await buildGraph(riskDir, { quiet: true });
    await buildGraph(hudDir, { quiet: true });
    writeWorkspace(wsRoot, { version: 1, children: ["gateway-js", "risk-py", "hud-luau"] });

    // Edit gateway-js/src/nonce.js so workspace `blast` has an active change
    writeFileSync(
        join(gwDir, "src/nonce.js"),
        gwFiles["src/nonce.js"].replace(":gw`", ":gw-v2`"),
        "utf8",
    );

    // Baseline: 3 separate repo scans + full-file reads of matched + neighbor files across all 3 repos
    const allBaselineFiles = [
        ...Object.values(gwFiles),
        ...Object.values(riskFiles),
        ...Object.values(hudFiles),
    ];
    const baselineBytes = allBaselineFiles.reduce((acc, s) => acc + byteLen(s), 0);
    const baselineCalls = 3 + 6 + 3; // 3 searches + 6 full reads + 3 status/diff checks

    // Plexer: federateAsk, federateCallers, federateRead + CLI blast & trace
    const tFed0 = performance.now();
    const askRes = federateAsk(wsRoot, undefined, "mintSettlementNonce", { limit: 12 });
    const callersRes = federateCallers(wsRoot, undefined, "mintSettlementNonce");
    const readRes = federateRead(wsRoot, undefined, [
        "gateway-js/src/nonce.js:mintSettlementNonce",
        "risk-py/src/nonce.py:mintSettlementNonce",
        "hud-luau/src/nonce.luau:mintSettlementNonce",
    ]);
    const federatedQueryMs = roundMs(performance.now() - tFed0);

    const blastCli = await runCliCaptured(["blast", "--diff", "--json"], { cwd: wsRoot });
    const traceCli = await runCliCaptured(["trace", "mintSettlementNonce", "--json"], { cwd: wsRoot });

    const expectedRepos = ["gateway-js", "risk-py", "hud-luau"];
    const askHitRepos = new Set((askRes.hits ?? []).map((h) => String(h.pointer || "").split("/")[0]));
    const readBlockRepos = new Set((readRes.blocks ?? []).filter((b) => !b.error).map((b) => String(b.file || "").split("/")[0]));
    const callerRepos = new Set((callersRes.matches ?? []).map((m) => String(m.repo || String(m.pointer || "").split("/")[0])));
    const reposFoundInAsk = expectedRepos.filter((r) => askHitRepos.has(r)).length;
    const reposFoundInRead = expectedRepos.filter((r) => readBlockRepos.has(r)).length;
    const reposFoundInCallers = expectedRepos.filter((r) => callerRepos.has(r)).length;

    const blastJson = blastCli.exitCode === 0 ? JSON.parse(blastCli.stdout) : null;
    const blastOk = Boolean(blastJson?.workspace === true && (blastJson.repos ?? []).some((r) => r.repo === "gateway-js"));
    const traceOk = traceCli.exitCode === 0 && traceCli.stdout.includes("mintSettlementNonce");

    const plexerBytes = byteLen(JSON.stringify(askRes.hits ?? []))
        + byteLen(JSON.stringify(callersRes.matches ?? []))
        + byteLen(formatReadSpans(readRes));
    const byteReductionPct = pctReduction(baselineBytes, plexerBytes);

    const ok = Boolean(
        reposFoundInAsk === 3
        && reposFoundInRead === 3
        && reposFoundInCallers >= 2
        && blastOk
        && traceOk
        && federatedQueryMs < 250
        && byteReductionPct >= 70,
    );

    return {
        id: 5,
        name: "Multi-Root Polyglot Federated Workspace",
        ok,
        reposFoundInAsk,
        reposFoundInRead,
        reposFoundInCallers,
        expectedRepos: 3,
        federatedQueryMs,
        blastOk,
        traceOk,
        baselineCalls,
        plexerCalls: 5,
        baselineBytes,
        plexerBytes,
        byteReductionPct,
        summary: `repos=${reposFoundInAsk}/3 ask, ${reposFoundInRead}/3 read, ${reposFoundInCallers}/3 callers, blast=${blastOk} trace=${traceOk}, query=${federatedQueryMs}ms (<250ms), bytes ${baselineBytes}->${plexerBytes}B (-${byteReductionPct}%)`,
    };
}

// ============================================================================
// Pillar 6: 10-Turn `read-delta` on 1,500-LOC File (+ `--fold` & shift safety)
// ============================================================================
async function evalPillar6ReadDelta1500Loc(baseDir) {
    const dir = join(baseDir, "p6-read-delta");
    mkdirSync(join(dir, "src"), { recursive: true });

    // Generate deterministic 1,500-LOC JS module (60 functions × 25 lines = 1,500 lines)
    const buildEngineLines = () => {
        const lines = [];
        for (let fn = 1; fn <= 60; fn++) {
            const tag = String(fn).padStart(2, "0");
            lines.push(`export function computeLedgerStage${tag}(amount, rate, offset = ${fn}) {`);
            lines.push(`    const baseVal = Number.isFinite(amount) ? amount : 0;`);
            lines.push(`    const rateVal = Number.isFinite(rate) ? rate : 1.0;`);
            for (let s = 1; s <= 19; s++) {
                lines.push(`    const step_${tag}_${String(s).padStart(2, "0")} = Math.round((baseVal + offset + ${s}) * rateVal * 100) / 100;`);
            }
            lines.push(`    const combined = step_${tag}_01 + step_${tag}_10 + step_${tag}_19;`);
            lines.push(`    return combined * 0.5;`);
            lines.push(`}`);
        }
        return lines;
    };

    let currentLines = buildEngineLines(); // 60 * 25 = 1500 lines
    const enginePath = join(dir, "src/engine.js");
    writeFileSync(enginePath, `${currentLines.join("\n")}\n`, "utf8");
    await buildGraph(dir, { quiet: true });

    // Check `--fold` outline on the 1,500-LOC file
    const fullFileBytes = byteLen(`${currentLines.join("\n")}\n`);
    const foldRes = buildFoldedFileView(dir, "src/engine.js");
    const foldBytes = byteLen(foldRes.text || "");
    const foldReductionPct = pctReduction(fullFileBytes, foldBytes);

    // Run 10-turn iterative edit + 300-line window re-read (L201-L500)
    const snapshots = new Map();
    let baselineCumulativeBytes = 0;
    let plexerCumulativeBytes = 0;
    let deltaEmitCount = 0;

    const t0 = performance.now();
    for (let turn = 1; turn <= 10; turn++) {
        if (turn > 1) {
            // 1-2 line edit strictly inside [L201..L500]
            const editLineIdx = 220 + (turn - 2) * 25; // 220, 245, 270, ...
            currentLines[editLineIdx] = `    const step_turn_${turn} = Math.round((baseVal + offset + ${turn}) * rateVal * 100) / 100; // turn-${turn}`;
            if (turn % 3 === 0) {
                // Insert 1 extra comment line to also exercise line-number shifts inside seen range
                currentLines.splice(editLineIdx + 1, 0, `    // audit-note turn ${turn}: verified precision`);
            }
            writeFileSync(enginePath, `${currentLines.join("\n")}\n`, "utf8");
        }

        // Baseline: raw 300-line window read (no snapshots -> full window)
        const baseRead = readSpans(dir, "src/engine.js:L201-L500", { full: true, maxBytes: 128_000 });
        baselineCumulativeBytes += byteLen(formatReadSpans(baseRead));

        // Plexer: guarded read-delta with persistent readSnapshots
        const deltaRead = readSpans(dir, "src/engine.js:L201-L500", {
            readSnapshots: snapshots,
            sessionTurn: turn,
            maxBytes: 128_000,
        });
        const formattedDelta = formatReadSpans(deltaRead);
        plexerCumulativeBytes += byteLen(formattedDelta);
        if (turn > 1 && (deltaRead.blocks?.[0]?.delta || formattedDelta.includes("@@ L") || formattedDelta.includes("delta"))) {
            deltaEmitCount++;
        }
    }
    const elapsedMs = roundMs(performance.now() - t0);

    // Explicit unread-line safety shift checks (0 silent unread-line drops!)
    const guardSnaps = new Map();
    const base1500 = buildEngineLines();
    recordReadSnapshot(guardSnaps, "src/engine.js", { lines: base1500, turn: 1, start: 1, end: 200 });
    // Case A: append 100 lines at bottom, ask for unseen L250-L450 -> MUST return null
    const grown1600 = [...base1500, ...Array.from({ length: 100 }, (_, i) => `export const tail_${i + 1} = ${i + 1};`)];
    const growUnseenDelta = computeGuardedReadDelta(guardSnaps.get("src/engine.js"), grown1600, 250, 450, 2);
    // Case B: delete 10 lines inside L50-L59 so original L201-L210 shift UP into L191-L200 -> asking for L1-L200 MUST return null!
    const shrunk1490 = [...base1500.slice(0, 49), ...base1500.slice(59)];
    const shrinkShiftDelta = computeGuardedReadDelta(guardSnaps.get("src/engine.js"), shrunk1490, 1, 200, 2);
    const silentDrops = (growUnseenDelta !== null ? 1 : 0) + (shrinkShiftDelta !== null ? 1 : 0);

    const cumulativeReductionPct = pctReduction(baselineCumulativeBytes, plexerCumulativeBytes);
    const ok = Boolean(
        cumulativeReductionPct >= 85
        && deltaEmitCount === 9
        && silentDrops === 0
        && !foldRes.error
        && foldReductionPct >= 60,
    );

    return {
        id: 6,
        name: "10-Turn read-delta on 1,500-LOC File",
        ok,
        elapsedMs,
        fileLines: 1500,
        turns: 10,
        deltaEmitCount,
        silentDrops,
        baselineCumulativeBytes,
        plexerCumulativeBytes,
        cumulativeReductionPct,
        fullFileBytes,
        foldBytes,
        foldReductionPct,
        summary: `10 turns (${deltaEmitCount}/9 deltas), ${baselineCumulativeBytes}->${plexerCumulativeBytes}B (-${cumulativeReductionPct}%), silentDrops=${silentDrops}, --fold -${foldReductionPct}%`,
    };
}

// ============================================================================
// Pillar 7: Full-Repo Health Triage + Structural Cleanup (`health` + `prune-dead` + `split-file`)
// ============================================================================
async function evalPillar7HealthAndCleanup(baseDir) {
    const dir = join(baseDir, "p7-health-cleanup");
    const files = {};
    files["package.json"] = JSON.stringify({
        name: "peak-p7-health",
        type: "module",
        scripts: { test: "node --test" },
    }, null, 2) + "\n";

    files["src/shared.js"] = [
        "export function liveShared(x) { return Number(x || 0) * 2; }",
        "export function unusedSharedA(x) { return x + 1; }",
        "export function unusedSharedB(x) { return x + 2; }",
        "",
    ].join("\n");

    // 4 files × 5 dead private helpers = 20 dead private helpers + unused imports + slop patterns
    const modNames = ["alpha", "beta", "gamma", "delta"];
    for (const nm of modNames) {
        const deadHelpers = [];
        for (let k = 1; k <= 5; k++) {
            deadHelpers.push(
                `function deadPrivate_${nm}_${k}(v) {`,
                `    try {`,
                `        const tmp = Number(v || 0) + ${k};`,
                `        return tmp * ${k + 1};`,
                `    } catch {}`,
                `    return 0;`,
                `}`,
                "",
            );
        }
        files[`src/${nm}.js`] = [
            'import { liveShared, unusedSharedA, unusedSharedB } from "./shared.js";',
            "",
            ...deadHelpers,
            `export function run_${nm}(x) {`,
            `    return liveShared(x) + 1;`,
            `}`,
            "",
        ].join("\n");
    }

    // 600-LOC god module with 2 cohesive, disjoint clusters (invoice cluster & shipping cluster)
    const buildClusterFns = (clusterName, fnCount, linesPerFn) => {
        const out = [];
        for (let i = 1; i <= fnCount; i++) {
            const prevCall = i > 1 ? `    let acc = ${clusterName}Step${i - 1}(input);` : "    let acc = Number(input || 0);";
            out.push(`export function ${clusterName}Step${i}(input) {`);
            out.push(prevCall);
            for (let l = 1; l <= linesPerFn - 4; l++) {
                out.push(`    if (acc > ${100000 + i * 100 + l}) acc = Math.floor(acc); // ${clusterName} guard ${i}.${l}`);
            }
            out.push(`    return acc + ${i};`);
            out.push("}");
            out.push("");
        }
        return out;
    };

    // 10 invoice functions × 30 lines = ~300 LOC, 10 shipping functions × 30 lines = ~300 LOC -> ~620 LOC
    const monolithLines = [
        ...buildClusterFns("invoice", 10, 30),
        ...buildClusterFns("shipping", 10, 30),
    ];
    files["src/monolith.js"] = monolithLines.join("\n");

    files["src/checkout.js"] = [
        'import { invoiceStep10, shippingStep10 } from "./monolith.js";',
        'import { run_alpha } from "./alpha.js";',
        'import { run_beta } from "./beta.js";',
        'import { run_gamma } from "./gamma.js";',
        'import { run_delta } from "./delta.js";',
        "",
        "export function runCheckout(amount) {",
        "    const inv = invoiceStep10(amount);",
        "    const ship = shippingStep10(amount);",
        "    return inv + ship + run_alpha(1) + run_beta(1) + run_gamma(1) + run_delta(1);",
        "}",
        "",
    ].join("\n");

    files["test/app.test.js"] = [
        'import test from "node:test";',
        'import assert from "node:assert/strict";',
        'import { runCheckout } from "../src/checkout.js";',
        'import { invoiceStep10, shippingStep10 } from "../src/monolith.js";',
        'test("checkout and monolith clusters work before and after cleanup", () => {',
        "    assert.equal(invoiceStep10(10), 65);",
        "    assert.equal(shippingStep10(10), 65);",
        "    assert.equal(runCheckout(10), 142);",
        "});",
        "",
    ].join("\n");

    writeFiles(dir, files);
    await buildGraph(dir, { quiet: true });

    // Baseline: reading every file to audit + manually edit all 4 dead-helper files + split monolith + update checkout/test + run test
    const baselineBytes = Object.values(files).reduce((acc, s) => acc + byteLen(s), 0);
    const baselineCalls = Object.keys(files).length + 7 + 1;

    const t0 = performance.now();
    // 1. Pre-cleanup health scan
    const healthBefore = await runHealthScan(dir, { noCache: true, stateless: true, noGit: true });
    const scoreBefore = healthBefore.score?.objective ?? 0;
    const findingsBefore = (healthBefore.findings ?? []).length;

    // 2. Prune dead helpers + unused imports with test verification
    const pruneRes = await runStructuralRefactor(dir, "prune-dead", [], {
        apply: true,
        test: true,
        timeoutMs: 15_000,
    });

    // 3. Split 600-LOC god module by cluster with test verification
    await buildGraph(dir, { quiet: true, force: true });
    const splitRes = await runStructuralRefactor(dir, "split-file", ["src/monolith.js"], {
        byCluster: true,
        to: "src/monolith-cluster.js",
        apply: true,
        test: true,
        timeoutMs: 15_000,
    });

    // 4. Post-cleanup health scan
    await buildGraph(dir, { quiet: true, force: true });
    const healthAfter = await runHealthScan(dir, { noCache: true, stateless: true, noGit: true });
    const scoreAfter = healthAfter.score?.objective ?? 0;
    const findingsAfter = (healthAfter.findings ?? []).length;
    const elapsedMs = roundMs(performance.now() - t0);

    // Verify 20/20 dead helpers pruned & 0 live exports deleted
    const prunedNames = new Set((pruneRes.prunedSymbols ?? []).map((s) => (typeof s === "string" ? s : (s.symbol ?? s.name ?? ""))));
    let expectedDeadPruned = 0;
    for (const nm of modNames) {
        for (let k = 1; k <= 5; k++) {
            if (prunedNames.has(`deadPrivate_${nm}_${k}`)) expectedDeadPruned++;
        }
    }
    const falsePositivePruned = [...prunedNames].filter((n) => !String(n).startsWith("deadPrivate_")).length;
    const splitCreated = existsSync(join(dir, "src/monolith-cluster.js"));

    // Final independent test run
    const finalTest = spawnSync(process.execPath, ["--test"], { cwd: dir, env: cleanTestEnv(), encoding: "utf8", timeout: 15_000 });
    const testsPassed = finalTest.status === 0;

    const plexerCalls = 4;
    const plexerBytes = byteLen(formatRefactorResult(pruneRes)) + byteLen(formatRefactorResult(splitRes)) + 800;
    const improved = scoreAfter > scoreBefore && findingsAfter < findingsBefore;

    const ok = Boolean(
        pruneRes.ok
        && splitRes.ok
        && splitCreated
        && expectedDeadPruned === 20
        && falsePositivePruned === 0
        && improved
        && testsPassed,
    );

    return {
        id: 7,
        name: "Full-Repo Health Triage + Cleanup",
        ok,
        elapsedMs,
        deadPruned: expectedDeadPruned,
        deadExpected: 20,
        falsePositivePruned,
        unusedImportsPruned: (pruneRes.prunedImports ?? []).reduce((a, x) => a + (x.symbols?.length ?? 0), 0),
        splitCreated,
        splitMovedCount: splitRes.movedSymbols?.length ?? 0,
        scoreBefore,
        scoreAfter,
        findingsBefore,
        findingsAfter,
        testsPassed,
        baselineCalls,
        plexerCalls,
        baselineBytes,
        plexerBytes,
        summary: `dead=${expectedDeadPruned}/20 (FP=${falsePositivePruned}), split=${splitRes.movedSymbols?.length ?? 0} syms, score ${scoreBefore}->${scoreAfter}, findings ${findingsBefore}->${findingsAfter}, tests=${testsPassed}`,
    };
}

// ============================================================================
// Pillar 8: Real LSP-Fused Typed Diagnostics (`luau-lsp` + `plexer diag`)
// ============================================================================
async function evalPillar8RealLspDiagnostics(baseDir, lspPool) {
    const luauBin = resolveBinary("luau-lsp");

    // 1. Always verify `source: 'none'` unavailable message on a dummy unconfigured repo
    const dummyDir = join(baseDir, "p8-unconfigured-dummy");
    writeFiles(dummyDir, {
        "README.md": "# Unconfigured Repo\nNo language server configuration files here.\n",
        "notes.txt": "plain text\n",
    });
    const dummyRes = await lspPool.runDiagnostics(dummyDir, { preferLsp: true, timeoutMs: 5000 });
    const dummyFormatted = formatDiagnostics(dummyRes);
    const unavailableOk = dummyRes.source === "none" && dummyFormatted.includes("unavailable");

    if (!luauBin) {
        return {
            id: 8,
            name: "Real LSP-Fused Typed Diagnostics",
            ok: unavailableOk,
            lspAvailable: false,
            unavailableOk,
            detectedConsumers: 0,
            expectedConsumers: 6,
            grepConsumers: 0,
            elapsedMs: dummyRes.elapsedMs ?? 0,
            note: "luau-lsp not installed on PATH; verified source:'none' fallback",
            summary: `luau-lsp unavailable (CI fallback ok=${unavailableOk})`,
        };
    }

    // 2. Build `--!strict` Luau repo where `LedgerEntry` changes a field type behind an alias
    const luauDir = join(baseDir, "p8-luau-lsp");
    const files = {};
    files[".luaurc"] = JSON.stringify({ languageMode: "strict" }, null, 2) + "\n";

    // Changed `settlementValue` from `number` to `string`!
    files["src/types.luau"] = [
        "--!strict",
        "export type LedgerEntry = {",
        "    id: string,",
        "    settlementValue: string,",
        "}",
        "local function makeEntry(id: string): LedgerEntry",
        '    return { id = id, settlementValue = "100" }',
        "end",
        "return { makeEntry = makeEntry }",
        "",
    ].join("\n");

    // Re-exports under a type alias `SettlementRecord`
    files["src/aliases.luau"] = [
        "--!strict",
        'local Types = require("./types")',
        "export type SettlementRecord = Types.LedgerEntry",
        "local function getRecord(id: string): SettlementRecord",
        "    return Types.makeEntry(id)",
        "end",
        "return { getRecord = getRecord }",
        "",
    ].join("\n");

    // Contract expecting original numeric `settlementValue: number`
    files["src/contracts.luau"] = [
        "--!strict",
        "export type NumericRecord = {",
        "    id: string,",
        "    settlementValue: number,",
        "}",
        "local function summarize(rec: NumericRecord): number",
        "    return rec.settlementValue * 2",
        "end",
        "return { summarize = summarize }",
        "",
    ].join("\n");

    // 6 distant typed consumers: NONE mention `LedgerEntry` or `settlementValue` literally!
    const consumerFiles = [];
    for (let i = 1; i <= 6; i++) {
        const rel = `src/consumers/consumer_${i}.luau`;
        consumerFiles.push(rel);
        files[rel] = [
            "--!strict",
            'local Aliases = require("../aliases")',
            'local Contracts = require("../contracts")',
            "",
            `local function processBatch${i}(): number`,
            `    local rec: Contracts.NumericRecord = Aliases.getRecord("batch-${i}")`,
            "    return Contracts.summarize(rec)",
            "end",
            "",
            `return { processBatch${i} = processBatch${i} }`,
            "",
        ].join("\n");
    }

    writeFiles(luauDir, files);

    // Baseline: literal text search for changed type `LedgerEntry` or changed field `settlementValue` across consumer files
    let grepHitsOnConsumers = 0;
    for (const rel of consumerFiles) {
        const txt = files[rel];
        if (txt.includes("LedgerEntry") || txt.includes("settlementValue")) grepHitsOnConsumers++;
    }

    // Plexer: real `luau-lsp` diagnostics via `lspPool.runDiagnostics` (same engine as `plexer diag` / `blast --lsp`)
    const t0 = performance.now();
    const diagRes = await lspPool.runDiagnostics(luauDir, { preferLsp: true, timeoutMs: 10_000 });
    const elapsedMs = roundMs(performance.now() - t0);

    const errorFiles = new Set(
        (diagRes.diagnostics ?? [])
            .filter((d) => d.severity === "error")
            .map((d) => String(d.file || "").replace(/\\/g, "/")),
    );
    const detectedConsumers = consumerFiles.filter((rel) => errorFiles.has(rel)).length;
    const falseClean = (diagRes.diagnostics ?? []).length === 0;

    const ok = Boolean(
        unavailableOk
        && diagRes.source !== "none"
        && detectedConsumers === 6
        && grepHitsOnConsumers < 6
        && !falseClean
        && elapsedMs < 3000,
    );

    return {
        id: 8,
        name: "Real LSP-Fused Typed Diagnostics",
        ok,
        lspAvailable: true,
        source: diagRes.source,
        langId: diagRes.langId,
        elapsedMs,
        detectedConsumers,
        expectedConsumers: 6,
        grepConsumers: grepHitsOnConsumers,
        totalDiagnostics: (diagRes.diagnostics ?? []).length,
        falseClean,
        unavailableOk,
        summary: `luau-lsp (${diagRes.source}) caught ${detectedConsumers}/6 aliased consumers (text grep=${grepHitsOnConsumers}/6), ${elapsedMs}ms (<3000ms), unconfigured=${dummyRes.source}`,
    };
}

// ============================================================================
// Orchestrator & Formatter
// ============================================================================
function renderTextReport(report) {
    const lines = [];
    lines.push("Plexer Peak-Ceiling $0 Offline Benchmark (8 Pillars)");
    lines.push("=".repeat(96));
    lines.push(`${"Pillar".padEnd(44)} ${"Gate".padEnd(6)} Detail`);
    lines.push("-".repeat(96));
    for (const p of report.pillars) {
        const label = `${p.id}. ${p.name}`.padEnd(44);
        const gate = (p.ok ? "PASS" : "FAIL").padEnd(6);
        lines.push(`${label} ${gate} ${p.summary}`);
    }
    lines.push("-".repeat(96));
    lines.push(`Overall: ${report.passed}/${report.total} pillars passed | total=${report.totalMs}ms | status=${report.ok ? "PASS" : "FAIL"}`);
    return `${lines.join("\n")}\n`;
}

export async function runPeakEval({ gate = false, json = false } = {}) {
    const prevNoDaemon = process.env.PLEXER_NO_DAEMON;
    process.env.PLEXER_NO_DAEMON = "1";

    const rootDir = mkdtempSync(join(tmpdir(), "plexer-peak-eval-"));
    const lspPool = createLspPool({ maxServers: 2, idleMs: 30_000 });
    const tAll0 = performance.now();
    try {
        const p1 = await evalPillar1WideSignatureRefactor(rootDir);
        const p2 = await evalPillar2ImpactTestSuite(rootDir);
        const p3 = await evalPillar3DeepTracePackDag(rootDir);
        const p4 = await evalPillar4WideCrossArtifactMove(rootDir);
        const p5 = await evalPillar5FederatedWorkspace(rootDir);
        const p6 = await evalPillar6ReadDelta1500Loc(rootDir);
        const p7 = await evalPillar7HealthAndCleanup(rootDir);
        const p8 = await evalPillar8RealLspDiagnostics(rootDir, lspPool);

        const pillars = [p1, p2, p3, p4, p5, p6, p7, p8];
        const passed = pillars.filter((p) => p.ok).length;
        const ok = passed === pillars.length;
        const totalMs = roundMs(performance.now() - tAll0);
        const report = { ok, passed, total: pillars.length, totalMs, pillars };

        if (json) {
            process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
        } else {
            process.stdout.write(renderTextReport(report));
        }

        if (gate && !ok) {
            process.exitCode = 1;
        }
        return report;
    } finally {
        await lspPool.shutdownAll().catch(() => {});
        invalidateGraphCaches();
        closeSqliteStores();
        rmSync(rootDir, { recursive: true, force: true });
        if (prevNoDaemon === undefined) delete process.env.PLEXER_NO_DAEMON;
        else process.env.PLEXER_NO_DAEMON = prevNoDaemon;
    }
}

function printHelp() {
    process.stdout.write([
        "Usage: node bench/peak-eval.js [--gate] [--json] [--help]",
        "",
        "Runs Plexer's deterministic $0 offline Peak-Ceiling Benchmark across all 8 pillars.",
        "",
        "Options:",
        "  --gate   Exit with code 1 if any pillar fails its deterministic gate",
        "  --json   Output structured JSON report instead of summary table",
        "  --help   Show this help message",
        "",
    ].join("\n"));
}

const isMain = process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename);
if (isMain) {
    const args = new Set(process.argv.slice(2));
    if (args.has("--help") || args.has("-h")) {
        printHelp();
    } else {
        await runPeakEval({ gate: args.has("--gate"), json: args.has("--json") });
    }
}
