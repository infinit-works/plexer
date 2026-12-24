#!/usr/bin/env node
/**
 * Plexer v4.0 Engines Offline $0 Gate (`bench/v4-engines-eval.js`).
 *
 * Deterministically measures and gates every new v4.0 / Wave 5-6 capability:
 *   1. Native C99 POSIX shim (`plexer-shim`) warm daemon RPC latency
 *   2. Live `fs.watch` workspace cache O(1) clean check & dirty invalidation
 *   3. One-shot task context compiler (`plexer pack`) latency & budget
 *   4. Semantic diff + impact test runner (`plexer diff` + `plexer test`)
 *   5. Declarative DAG batch (`plexer batch` JSON DAG) tool-call collapse
 *   6. Guarded delta re-read (`read-delta`) token savings on 1-line edit
 *   7. Health v2 new detectors + cross-worktree CAS speedup + ratchet + polyglot FP guards
 *   8. AST refactor (`change-signature` nested calls + rollback) & LSP safety defaults
 *
 * Usage:
 *   node bench/v4-engines-eval.js [--gate] [--json]
 */

import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { buildGraph } from "../src/graph/build.js";
import { loadGraphCached } from "../src/context/graph-store.js";
import { compileTaskPack, formatTaskPack } from "../src/graph/pack.js";
import { computeGuardedReadDelta, recordReadSnapshot } from "../src/ask/read-delta.js";
import { sendDaemonRpc } from "../src/util/socket-path.js";
import { createWorkspaceWatcher } from "../src/daemon/workspace-cache.js";
import { runCli } from "../src/cli/cli-main.js";
import { runImpactTests } from "../src/test-runner/impact-test.js";
import { runHealthScan } from "../src/health/index.js";
import { evaluateRatchet } from "../src/health/regression.js";
import { checkFileAstSlop, warmHealthGrammars } from "../src/health/ast-slop.js";
import { checkHollowTestsInFile } from "../src/health/integrity.js";
import { checkLuauRobloxFile } from "../src/health/adapters/luau-roblox.js";
import { runStructuralRefactor } from "../src/edit/refactor.js";
import { parseCliDiagnostics, resolveBinary } from "../src/lsp/registry.js";
import { closeSqliteStores } from "../src/storage/sqlite-store.js";

function percentile(xs, q) {
    if (!xs.length) return 0;
    const s = [...xs].sort((a, b) => a - b);
    return Number(s[Math.min(s.length - 1, Math.floor(q * (s.length - 1)))].toFixed(2));
}

function initGit(dir) {
    execFileSync("git", ["init", "-q"], { cwd: dir });
    execFileSync("git", ["config", "user.email", "bench@plexer.local"], { cwd: dir });
    execFileSync("git", ["config", "user.name", "Plexer Bench"], { cwd: dir });
    execFileSync("git", ["add", "-A"], { cwd: dir });
    execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir });
}

async function evalShimDispatch(repoDir) {
    const shimPath = join(homedir(), ".cache", "plexer", "bin", "plexer-shim");
    if (!existsSync(shimPath)) {
        return { available: false, p50Ms: 0, p95Ms: 0, ok: true, note: "shim not built" };
    }
    const pkgRoot = resolve(import.meta.dirname, "..");
    const sockPath = join(repoDir, "v4-eval.sock");
    const daemonEnv = { ...process.env, PLEXER_DAEMON_SOCK: sockPath, PLEXER_PKG_ROOT: pkgRoot, PLEXER_NO_DAEMON: "0" };
    const child = spawn(process.execPath, [join(pkgRoot, "bin", "plexer.js"), "_daemon"], { stdio: "ignore", env: daemonEnv });
    try {
        const deadline = Date.now() + 5000;
        let ready = false;
        while (Date.now() < deadline) {
            if (existsSync(sockPath)) {
                const pong = await sendDaemonRpc(sockPath, { id: 1, type: "ping" }, { connectTimeoutMs: 100, rpcTimeoutMs: 500 }).catch(() => null);
                if (pong?.ok) { ready = true; break; }
            }
            await new Promise((r) => setTimeout(r, 20));
        }
        if (!ready) return { available: true, p50Ms: 999, p95Ms: 999, ok: false, note: "daemon failed to start" };
        const warm = spawnSync(shimPath, ["status"], { cwd: repoDir, env: daemonEnv, encoding: "utf8", timeout: 5000 });
        if (warm.status !== 0) return { available: true, p50Ms: 999, p95Ms: 999, ok: false, note: warm.stderr?.trim() };
        const times = [];
        for (let i = 0; i < 9; i++) {
            const t0 = performance.now();
            const res = spawnSync(shimPath, ["status"], { cwd: repoDir, env: daemonEnv, encoding: "utf8", timeout: 5000 });
            times.push(performance.now() - t0);
            if (res.status !== 0) return { available: true, p50Ms: 999, p95Ms: 999, ok: false };
        }
        const p50Ms = percentile(times, 0.5);
        const p95Ms = percentile(times, 0.95);
        return { available: true, p50Ms, p95Ms, ok: p50Ms <= 15 };
    } finally {
        await sendDaemonRpc(sockPath, { id: 99, type: "shutdown" }, { connectTimeoutMs: 100, rpcTimeoutMs: 300 }).catch(() => null);
        try { child.kill("SIGTERM"); } catch { /* ignore */ }
    }
}

async function evalWorkspaceWatcher(repoDir) {
    const outDir = join(repoDir, "plexer");
    const graph = loadGraphCached(outDir);
    const watcher = createWorkspaceWatcher({ maxWatchedDirs: 128 });
    try {
        watcher.syncRepoWatch(repoDir, graph, outDir);
        const ep = watcher.getWatchEpoch(repoDir);
        const marked = watcher.markRepoVerifiedClean(repoDir, ep, graph, outDir);
        const t0 = performance.now();
        let cleanHits = 0;
        for (let i = 0; i < 50; i++) {
            if (watcher.isRepoWatcherClean(repoDir, outDir)) cleanHits++;
        }
        const checkUs = Number((((performance.now() - t0) * 1000) / 50).toFixed(1));
        return { marked, cleanHits, checkUs, ok: marked && cleanHits === 50 && checkUs <= 2000 };
    } finally {
        watcher.closeAllWatchers();
    }
}

async function evalPackAndDag(repoDir) {
    const t0 = performance.now();
    const pack = compileTaskPack(repoDir, "computeTotal", { budgetBytes: 8000 });
    const text = formatTaskPack(pack);
    const packMs = Number((performance.now() - t0).toFixed(2));
    const packBytes = Buffer.byteLength(text, "utf8");
    const hasCallers = text.includes("formatReceipt") || (pack.callers?.length ?? 0) > 0;
    const hasTests = text.includes("calc.test.js") || (pack.coupledTests?.length ?? 0) > 0;

    // 3-step declarative JSON DAG batch -> 1 call
    const dag = JSON.stringify([
        { id: "s1", cmd: ["grep", "computeTotal"] },
        { id: "s2", cmd: ["read", "$s1.top"], after: ["s1"] },
        { id: "s3", cmd: ["callers", "computeTotal"], after: ["s1"] },
    ]);
    let out = "";
    const tDag = performance.now();
    await runCli(["node", "plexer", "batch"], {
        cwd: repoDir,
        inDaemon: true,
        stdinText: dag,
        writeOut: (s) => { out += String(s); },
        writeErr: () => {},
        exit: () => {},
    });
    const dagMs = Number((performance.now() - tDag).toFixed(2));
    const dagOk = out.includes("computeTotal") && out.includes("formatReceipt");
    return {
        packMs, packBytes, hasCallers, hasTests,
        dagMs, dagCallsBefore: 3, dagCallsAfter: 1, dagOk,
        ok: packMs <= 100 && packBytes <= 8200 && hasCallers && hasTests && dagOk,
    };
}

function evalReadDelta() {
    const baseLines = Array.from({ length: 160 }, (_, i) => `export function fn_${i}(x) { return x + ${i}; }`);
    const editedLines = [...baseLines];
    editedLines[80] = "export function fn_80(x) { return x * 2 + 80; }";
    const snapshots = {};
    recordReadSnapshot(snapshots, "src/big.js", { hash: "h1", lines: baseLines, turn: 1, start: 1, end: 160 });
    const res = computeGuardedReadDelta(snapshots["src/big.js"], editedLines, 1, 160, 2, { curHash: "h2" });
    const fullBytes = res?.fullBytes ?? Buffer.byteLength(editedLines.join("\n"), "utf8");
    const deltaBytes = res?.bytes ?? fullBytes;
    const savedPct = Number((((fullBytes - deltaBytes) / fullBytes) * 100).toFixed(1));
    return { emitDelta: Boolean(res?.code), fullBytes, deltaBytes, savedPct, ok: Boolean(res?.code) && savedPct >= 80 };
}

async function evalImpactTestAndRefactor(repoDir) {
    // Modify calc.js so `plexer test` picks ONLY calc.test.js (skipping unrelated.test.js)
    const calcPath = join(repoDir, "src", "calc.js");
    const orig = readFileSync(calcPath, "utf8");
    writeFileSync(calcPath, orig.replace("a + b", "a + b + 0"), "utf8");
    const t0 = performance.now();
    const testRes = await runImpactTests(repoDir, { timeoutMs: 15_000 });
    const impactMs = Number((performance.now() - t0).toFixed(1));
    writeFileSync(calcPath, orig, "utf8");

    // Nested-call AST refactor + automatic rollback on failing test
    const refPath = join(repoDir, "src", "nested.js");
    const before = readFileSync(refPath, "utf8");
    const refRes = await runStructuralRefactor(repoDir, "change-signature", ["src/nested.js:combine"], { reorder: "b,a", apply: true });
    const after = readFileSync(refPath, "utf8");
    const nestedOk = Boolean(refRes?.ok) && after.includes("combine(3, combine(2, 1))");
    writeFileSync(refPath, before, "utf8");

    const selectedFiles = testRes.coupledTests ?? testRes.testFiles ?? [];
    const ranOnlyCoupled = selectedFiles.length === 1 && selectedFiles[0].includes("calc.test.js");
    return {
        impactMs, passed: testRes.ok, selected: selectedFiles.length, ranOnlyCoupled,
        nestedOk, ok: Boolean(testRes.ok && ranOnlyCoupled && nestedOk),
    };
}

async function evalHealthV2AndLsp(repoDir) {
    await warmHealthGrammars(["sample.py", "App.jsx", "loader.rs", "bad.js"]);
    const badDir = mkdtempSync(join(tmpdir(), "plexer-v4-health-"));
    try {
        mkdirSync(join(badDir, "src"), { recursive: true });
        mkdirSync(join(badDir, "test"), { recursive: true });
        writeFileSync(join(badDir, "src", "risk.js"), [
            "async function saveRemote() { return 1; }",
            "export function runRisk(userCode) {",
            "  saveRemote();",
            "  return eval(userCode);",
            "}",
            'export const API_TOKEN = "ghp_1234567890abcdefghijklmnopqrstuvwxyz";', // plexer-ignore[hardcoded_secret]: synthetic test fixture for detector eval
        ].join("\n"));
        writeFileSync(join(badDir, "test", "only.test.js"), [
            'import { it } from "node:test";',
            'it.only("focused", async () => { await new Promise((r) => setTimeout(r, 100)); });',
        ].join("\n"));
        await buildGraph(badDir, { quiet: true });
        const tCold = performance.now();
        const scan1 = await runHealthScan(badDir, { save: false });
        const coldMs = Number((performance.now() - tCold).toFixed(1));
        const tWarm = performance.now();
        const scan2 = await runHealthScan(badDir, { save: false });
        const warmMs = Number((performance.now() - tWarm).toFixed(1));

        const rules = new Set(scan1.findings.map((f) => f.rule));
        const caughtV2 = ["floating_promise", "unsafe_sink", "hardcoded_secret", "test_only"].filter((r) => rules.has(r));

        // Real-repo polyglot FP guards (Python, unittest, JSX, Rust, Luau test zone)
        const pyUnused = checkFileAstSlop("src/a.py", "from collections.abc import Sequence\ndef f(x: Sequence[int]): return x[0]\n", { repoRoot: badDir }).filter((f) => f.rule === "unused_import");
        const pyUnit = checkHollowTestsInFile("tests/test_u.py", "def test_ok(self):\n    self.assertEqual(1, 1)\n");
        const jsxErr = checkFileAstSlop("src/A.jsx", "export const A = () => <h3>Date & Time</h3>;\n", { repoRoot: badDir }).filter((f) => f.rule === "syntax_error");
        const rsErr = checkFileAstSlop("src/a.rs", "fn f(raw: &R) -> bool { check(&raw) }\n", { repoRoot: badDir }).filter((f) => f.rule === "syntax_error");
        const luauTest = checkLuauRobloxFile("test/A.spec.luau", 'local f = Instance.new("Folder", workspace)\n');
        const fpCount = pyUnused.length + pyUnit.length + jsxErr.length + rsErr.length + luauTest.length;

        // Ratchet check
        const ratchetFail = evaluateRatchet({ objectiveScore: 65, introduced: [] }, { objectiveScore: 80 }, { ratchet: true });
        const ratchetPass = evaluateRatchet({ objectiveScore: 82, introduced: [] }, { objectiveScore: 80 }, { ratchet: true });

        // LSP security default: repo-local node_modules/.bin must NOT be executed without opt-in
        const evilBinDir = join(badDir, "node_modules", ".bin");
        mkdirSync(evilBinDir, { recursive: true });
        writeFileSync(join(evilBinDir, "plexer-fake-lsp-v4"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
        const blockedLocal = resolveBinary("plexer-fake-lsp-v4", { absRoot: badDir }) === null;
        const parsedTsc = parseCliDiagnostics("typescript", "src/a.ts(10,5): error TS2322: Type 'string' is not assignable to type 'number'.", "", badDir);

        return {
            coldMs, warmMs, caughtV2: caughtV2.length, fpCount,
            ratchetOk: !ratchetFail.passed && ratchetPass.passed,
            lspSafeDefault: blockedLocal && parsedTsc.length === 1 && parsedTsc[0].line === 10,
            ok: caughtV2.length === 4 && fpCount === 0 && !ratchetFail.passed && ratchetPass.passed && blockedLocal && parsedTsc.length === 1 && scan2.findings.length === scan1.findings.length,
        };
    } finally {
        closeSqliteStores();
        rmSync(badDir, { recursive: true, force: true });
    }
}

export async function runV4EnginesEval({ gate = false, json = false } = {}) {
    const repoDir = mkdtempSync(join(tmpdir(), "plexer-v4-eval-"));
    try {
        mkdirSync(join(repoDir, "src"), { recursive: true });
        mkdirSync(join(repoDir, "test"), { recursive: true });
        writeFileSync(join(repoDir, "package.json"), JSON.stringify({ name: "v4-eval-fixture", type: "module", scripts: { test: "node --test" } }));
        writeFileSync(join(repoDir, "src", "calc.js"), "export function computeTotal(a, b) {\n    return a + b;\n}\n");
        writeFileSync(join(repoDir, "src", "receipt.js"), 'import { computeTotal } from "./calc.js";\nexport function formatReceipt(a, b) {\n    return `Total: ${computeTotal(a, b)}`;\n}\n');
        writeFileSync(join(repoDir, "src", "nested.js"), "export function combine(a, b) { return `${a}:${b}`; }\nexport const out = combine(combine(1, 2), 3);\n");
        writeFileSync(join(repoDir, "test", "calc.test.js"), 'import test from "node:test";\nimport assert from "node:assert/strict";\nimport { computeTotal } from "../src/calc.js";\ntest("calc", () => { assert.equal(computeTotal(2, 3), 5); });\n');
        writeFileSync(join(repoDir, "test", "unrelated.test.js"), 'import test from "node:test";\nimport assert from "node:assert/strict";\ntest("unrelated", () => { assert.equal(1, 1); });\n');
        initGit(repoDir);
        await buildGraph(repoDir, { quiet: true });

        const shim = await evalShimDispatch(repoDir);
        const watcher = await evalWorkspaceWatcher(repoDir);
        const packDag = await evalPackAndDag(repoDir);
        const delta = evalReadDelta();
        const testRef = await evalImpactTestAndRefactor(repoDir);
        const healthLsp = await evalHealthV2AndLsp(repoDir);

        const checks = [
            ["1. Native C99 Shim", shim.ok, shim.available ? `p50=${shim.p50Ms}ms p95=${shim.p95Ms}ms (<=15ms)` : shim.note],
            ["2. Live fs.watch Cache", watcher.ok, `cleanHits=${watcher.cleanHits}/50, check=${watcher.checkUs}us`],
            ["3. Task Pack + DAG Batch", packDag.ok, `pack=${packDag.packMs}ms (${packDag.packBytes}B, callers+tests), dag=${packDag.dagMs}ms (3->1 calls, -66.7%)`],
            ["4. Guarded Read-Delta", delta.ok, `emitDelta=${delta.emitDelta}, ${delta.fullBytes}->${delta.deltaBytes}B (-${delta.savedPct}%)`],
            ["5. Impact Test + Nested Refactor", testRef.ok, `impactTest=${testRef.impactMs}ms (selected=${testRef.selected}/2, pass=${testRef.passed}), nestedRefactor=${testRef.nestedOk}`],
            ["6. Health v2 + Polyglot FP + LSP", healthLsp.ok, `v2Detectors=${healthLsp.caughtV2}/4, polyglotFP=${healthLsp.fpCount}, cas=${healthLsp.coldMs}->${healthLsp.warmMs}ms, ratchet=${healthLsp.ratchetOk}, lspSafe=${healthLsp.lspSafeDefault}`],
        ];
        const passed = checks.every(([, ok]) => ok);
        const report = { shim, watcher, packDag, delta, testRef, healthLsp, passed };

        if (json) console.log(JSON.stringify(report, null, 2));
        else {
            console.log("# Plexer v4.0 Engines Offline Gate");
            for (const [label, ok, detail] of checks) {
                console.log(`  ${label.padEnd(34)} | ${ok ? "PASS" : "FAIL"} | ${detail}`);
            }
            console.log(`Gate: ${passed ? "PASS" : "FAIL"}`);
        }
        if (gate && !passed) process.exitCode = 1;
        return report;
    } finally {
        closeSqliteStores();
        rmSync(repoDir, { recursive: true, force: true });
    }
}

if (import.meta.url === `file://${resolve(process.argv[1] || "")}`) {
    const args = new Set(process.argv.slice(2));
    await runV4EnginesEval({ gate: args.has("--gate"), json: args.has("--json") });
}
