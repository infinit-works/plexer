#!/usr/bin/env node
/**
 * Full-Spectrum Size & Latency Ladder Benchmark (`bench/latency-ladder.js`).
 *
 * Measures honest end-to-end performance and token efficiency from the **low-end floor**
 * (Tiny 10-file repo where raw reads are cheap and Plexer auto-quiets Turn-0 to 0 B)
 * through **Small (250)**, **Medium (1,000)**, and **Large (2,500)** file repositories:
 *   - Cold zero-dep CLI startup (`bin/plexer.js --version`)
 *   - Cold SQLite v4 graph build & incremental 1-file refresh latency
 *   - Warm daemon RPC latency & git worktree overlay refresh latency
 *   - Realistic `ask --source` and `read <file:sym>` token reduction vs full-file reads
 *
 * Usage:
 *   node bench/latency-ladder.js [--gate] [--json] [--help]
 */
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { ask, buildGraph, formatAsk } from "../src/index.js";
import { readSpans } from "../src/ask/read-spans.js";
import { contextDirFor } from "../src/context/node-file.js";
import { startDaemon } from "../src/daemon/plexerd.js";
import { ensureFreshGraph } from "../src/graph/refresh.js";
import { handleAgyPreInvocation } from "../src/hooks/engine/turn0.js";
import { closeSqliteStores } from "../src/storage/sqlite-store.js";
import { sendDaemonRpc } from "../src/util/socket-path.js";

const REPO_ROOT = resolve(import.meta.dirname, "..");
const CLI_BIN = join(REPO_ROOT, "bin", "plexer.js");

const LADDER_TIERS = Object.freeze([
    { id: "tiny_10", label: "Tiny (10 files)", files: 10, compact: true },
    { id: "small_250", label: "Small (250 files)", files: 250, compact: false },
    { id: "medium_1000", label: "Medium (1,000 files)", files: 1000, compact: false },
    { id: "large_2500", label: "Large (2,500 files)", files: 2500, compact: false },
]);

const DEFAULT_THRESHOLDS = Object.freeze({
    maxCliVersionP50Ms: 120,
    maxDirty1At2500Ms: 60,
    maxDaemonRpcAt2500Ms: 15,
    minLargeReadTokenReductionPct: 75,
    minLargeAskTokenReductionPct: 60,
    maxTotalWallMs: 8000,
});

function percentile(xs, q) {
    if (!xs.length) return 0;
    const s = [...xs].sort((a, b) => a - b);
    const idx = Math.min(s.length - 1, Math.max(0, Math.ceil(q * s.length) - 1));
    return Number(s[idx].toFixed(2));
}

function estimateTokens(text) {
    return Math.ceil(Buffer.byteLength(String(text || ""), "utf8") / 4);
}

function measureCliStartup(runs = 5) {
    const samples = [];
    let version = "";
    for (let i = 0; i < runs; i++) {
        const t0 = performance.now();
        version = execFileSync(process.execPath, [CLI_BIN, "--version"], {
            encoding: "utf8",
            env: { ...process.env, PLEXER_NO_DAEMON: "1" },
        }).trim();
        samples.push(performance.now() - t0);
    }
    return {
        version,
        runs,
        p50Ms: percentile(samples, 0.5),
        p95Ms: percentile(samples, 0.95),
        minMs: Number(Math.min(...samples).toFixed(2)),
    };
}

/**
 * Generate a deterministic git repository of exactly `fileCount` source files.
 * Tiny repos use compact micro-package files (~18 lines); larger tiers use realistic
 * multi-function modules (~85 lines) with cross-module imports.
 */
function generateTierRepo(repoDir, { files, compact }) {
    const pad = Math.max(4, String(files).length);
    const fmt = (i) => String(i).padStart(pad, "0");
    writeFileSync(
        join(repoDir, "package.json"),
        JSON.stringify({ name: `ladder-${files}`, version: "1.0.0", type: "module" }, null, 2) + "\n",
        "utf8",
    );

    const samplePaths = [];
    const targetIdx = Math.floor(files * 0.5);
    const targetTag = fmt(targetIdx);
    const dirsCreated = new Set();

    for (let i = 0; i < files; i++) {
        const tag = fmt(i);
        const prevTag = fmt((i - 1 + files) % files);
        const bucket = `mod_${String(Math.floor(i / 25)).padStart(3, "0")}`;
        const prevBucket = `mod_${String(Math.floor(((i - 1 + files) % files) / 25)).padStart(3, "0")}`;
        const dir = join(repoDir, "src", bucket);
        if (!dirsCreated.has(dir)) {
            mkdirSync(dir, { recursive: true });
            dirsCreated.add(dir);
        }

        const relPath = `src/${bucket}/service_${tag}.js`;
        const absPath = join(repoDir, relPath);
        const importLine =
            i > 0
                ? `import { evaluateQuota_${prevTag} } from "../${prevBucket}/service_${prevTag}.js";\n`
                : "";

        let content;
        if (compact) {
            content = [
                importLine.trimEnd(),
                `export function evaluateQuota_${tag}(amount, rate = 0.08) {`,
                `    return Math.round(amount * (1 + rate) * 100) / 100;`,
                `}`,
                `export function reconcileLedger_${tag}(order) {`,
                i > 0
                    ? `    const prev = evaluateQuota_${prevTag}(order.subtotal || 0);`
                    : `    const prev = order.subtotal || 0;`,
                `    return evaluateQuota_${tag}(prev, 0.05);`,
                `}`,
                "",
            ]
                .filter((line, idx) => !(idx === 0 && line === ""))
                .join("\n");
        } else {
            const lines = [];
            if (importLine) lines.push(importLine.trimEnd());
            lines.push(
                `export const CFG_${tag} = { realm: "r_${tag}", feeBps: ${(i % 50) + 15}, floor: 100 };`,
                `export function evaluateQuota_${tag}(amount, rate = 0.08) {`,
                `    const base = amount > 0 ? amount : 0;`,
                `    return Math.round((base + base * CFG_${tag}.feeBps / 10000) * (1 + rate) * 100) / 100;`,
                `}`,
                `export function reconcileLedger_${tag}(order) {`,
                i > 0
                    ? `    const prev = evaluateQuota_${prevTag}(order.subtotal || 0, 0.04);`
                    : `    const prev = order.subtotal || 0;`,
                `    return { id: order.id, realm: CFG_${tag}.realm, total: evaluateQuota_${tag}(prev, order.taxRate ?? 0.08) };`,
                `}`,
            );
            for (let h = 1; h <= 3; h++) {
                lines.push(
                    `export function formatAuditRow_${tag}_${h}(entry, region) {`,
                    `    const code = String(region || CFG_${tag}.realm).toUpperCase();`,
                    `    const cents = Math.round((Number(entry?.amount) || 0) * 100);`,
                    `    return { code, cents, ok: cents >= CFG_${tag}.floor, seq: ${h} };`,
                    `}`,
                );
            }
            lines.push("");
            content = lines.join("\n");
        }

        writeFileSync(absPath, content, "utf8");
        if (i === 0 || i === 1 || i === 2 || i === targetIdx) {
            samplePaths.push(relPath);
        }
    }

    execFileSync("git", ["init", "-q"], { cwd: repoDir });
    execFileSync("git", ["config", "user.email", "ladder@plexer.invalid"], { cwd: repoDir });
    execFileSync("git", ["config", "user.name", "Latency Ladder"], { cwd: repoDir });
    execFileSync("git", ["add", "-A"], { cwd: repoDir });
    execFileSync("git", ["-c", "commit.gpgsign=false", "commit", "-qm", "init", "--no-verify"], { cwd: repoDir });

    const targetBucket = `mod_${String(Math.floor(targetIdx / 25)).padStart(3, "0")}`;
    const targetRel = `src/${targetBucket}/service_${targetTag}.js`;
    // Realistic grep-candidate fan-out scales with repository size:
    // tiny 10-file repos only need 2 files read raw; 250/1000/2500-file repos fan out across 6/10/12 candidates.
    const candidateCount = files <= 20 ? 2 : files <= 300 ? 6 : files <= 1200 ? 10 : 12;
    const half = Math.floor(candidateCount / 2);
    const candidateRels = [];
    for (let offset = -half; candidateRels.length < candidateCount && offset <= half + 2; offset++) {
        const idx = Math.min(files - 1, Math.max(0, targetIdx + offset));
        const b = `mod_${String(Math.floor(idx / 25)).padStart(3, "0")}`;
        const rel = `src/${b}/service_${fmt(idx)}.js`;
        if (!candidateRels.includes(rel)) candidateRels.push(rel);
    }

    return {
        targetTag,
        targetRel,
        targetSym: `reconcileLedger_${targetTag}`,
        samplePaths,
        candidateRels,
    };
}

/**
 * Run the full-spectrum size & latency ladder benchmark.
 */
export async function runLatencyLadder({ gate = false, json = false, thresholds = DEFAULT_THRESHOLDS } = {}) {
    const suiteT0 = performance.now();
    const rootTmp = mkdtempSync(join(tmpdir(), "plexer-ladder-"));
    const sockDir = tmpdir().length < 50 ? tmpdir() : "/tmp";
    const daemonSock = join(sockDir, `plexer-ladder-${process.pid}-${Date.now()}.sock`);
    let daemon = null;

    try {
        // 1. Cold zero-dep CLI startup (`bin/plexer.js --version`)
        const cliStartup = measureCliStartup(3);

        // 2. Start a single shared warm daemon for RPC measurements across all tiers
        daemon = await startDaemon({ socketPath: daemonSock, idleTimeoutMs: 60_000 });
        let rpcSeq = 1;

        const tiers = [];
        for (const tier of LADDER_TIERS) {
            const repoDir = join(rootTmp, tier.id);
            const wtDir = join(rootTmp, `${tier.id}_wt`);
            mkdirSync(repoDir, { recursive: true });

            const gen = generateTierRepo(repoDir, tier);
            const ctxDir = contextDirFor(repoDir);

            // 2a. Cold SQLite v4 graph build
            const tBuild0 = performance.now();
            const built = await buildGraph(repoDir, { contextDir: ctxDir, graphOnly: true, force: true });
            const coldBuildMs = Number((performance.now() - tBuild0).toFixed(1));

            // 2b. Incremental 1-file refresh latency (p50 of 3 single-file edits, restoring files after)
            const dirty1Times = [];
            const dirtyCount = Math.min(3, gen.samplePaths.length);
            const savedOriginals = [];
            for (let k = 0; k < dirtyCount; k++) {
                const absP = join(repoDir, gen.samplePaths[k]);
                savedOriginals.push([absP, readFileSync(absP, "utf8")]);
                appendFileSync(absP, `\n// ladder dirty probe ${k}\n`, "utf8");
                const tD0 = performance.now();
                await ensureFreshGraph(repoDir, { contextDir: ctxDir });
                dirty1Times.push(performance.now() - tD0);
            }
            const dirty1Ms = percentile(dirty1Times, 0.5);
            for (const [absP, orig] of savedOriginals) writeFileSync(absP, orig, "utf8");
            await ensureFreshGraph(repoDir, { contextDir: ctxDir });

            // 2c. Warm daemon RPC latency (warm once + p50 of 3 calls)
            const askQuery = `reconcileLedger_${gen.targetTag} evaluateQuota settlement`;
            await sendDaemonRpc(
                daemonSock,
                { id: rpcSeq++, type: "cli", version: daemon.version, argv: ["ask", askQuery, "--source", "--no-refresh"], cwd: repoDir },
                { connectTimeoutMs: 1000, rpcTimeoutMs: 5000 },
            );
            const rpcTimes = [];
            for (let r = 0; r < 3; r++) {
                const tR0 = performance.now();
                await sendDaemonRpc(
                    daemonSock,
                    { id: rpcSeq++, type: "cli", version: daemon.version, argv: ["ask", askQuery, "--source", "--no-refresh"], cwd: repoDir },
                    { connectTimeoutMs: 1000, rpcTimeoutMs: 5000 },
                );
                rpcTimes.push(performance.now() - tR0);
            }
            const daemonRpcMs = percentile(rpcTimes, 0.5);

            // 2d. Git worktree overlay refresh (linked worktree from clean HEAD with 1 modified file, zero full rebuild)
            execFileSync("git", ["worktree", "add", "-q", "--detach", wtDir, "HEAD"], { cwd: repoDir });
            appendFileSync(join(wtDir, gen.targetRel), "\n// worktree delta edit\n", "utf8");
            const tWt0 = performance.now();
            await ensureFreshGraph(wtDir, { contextDir: contextDirFor(wtDir) });
            const worktreeOverlayMs = Number((performance.now() - tWt0).toFixed(1));
            execFileSync("git", ["worktree", "remove", "--force", wtDir], { cwd: repoDir });

            // 2e. Turn-0 zero-drag silence check on Tiny 10-file floor
            let turn0Bytes = null;
            if (tier.files < 15) {
                const rawHook = await handleAgyPreInvocation(
                    {
                        conversationId: `ladder-${tier.id}`,
                        cwd: repoDir,
                        workspacePaths: [repoDir],
                        prompt: "how does billing calculate regional tax and settlement quotas",
                        modelName: "gemini-4-neon-high",
                    },
                    { captureStdout: true, sessionStore: new Map(), envFlags: { enableBenchHooks: true, disableHooks: false } },
                );
                const msg = JSON.parse(rawHook || "{}")?.injectSteps?.[0]?.systemMessage?.systemMessage ?? "";
                turn0Bytes = Buffer.byteLength(msg, "utf8");
            }

            // 2f. Realistic `ask --source` & `read <file:sym>` token savings vs full-file baseline
            const askRes = ask(repoDir, askQuery, { contextDir: ctxDir, source: true, limit: 2 });
            const askText = formatAsk(askRes);
            const askTokens = estimateTokens(askText);

            const fullCandidateTokens = gen.candidateRels.reduce(
                (sum, rel) => sum + estimateTokens(readFileSync(join(repoDir, rel), "utf8")),
                0,
            );
            const askReductionPct = Number(
                (((fullCandidateTokens - askTokens) / Math.max(1, fullCandidateTokens)) * 100).toFixed(1),
            );

            const readRes = readSpans(repoDir, [`${gen.targetRel}:${gen.targetSym}`], { contextDir: ctxDir });
            const readSymText = readRes.blocks.map((b) => b.code || "").join("\n");
            const readSymTokens = estimateTokens(readSymText);
            const fullTargetFileTokens = estimateTokens(readFileSync(join(repoDir, gen.targetRel), "utf8"));
            const readReductionPct = Number(
                (((fullTargetFileTokens - readSymTokens) / Math.max(1, fullTargetFileTokens)) * 100).toFixed(1),
            );

            tiers.push({
                id: tier.id,
                label: tier.label,
                files: tier.files,
                nodes: built?.nodes ?? built?.graph?.nodes?.length ?? 0,
                coldBuildMs,
                dirty1Ms,
                daemonRpcMs,
                worktreeOverlayMs,
                turn0AutoQuietBytes: turn0Bytes,
                tokens: {
                    candidateFileCount: gen.candidateRels.length,
                    askSourceTokens: askTokens,
                    baselineCandidateFilesTokens: fullCandidateTokens,
                    askReductionPct,
                    readSymbolTokens: readSymTokens,
                    baselineFullFileTokens: fullTargetFileTokens,
                    readReductionPct,
                },
            });
        }

        const totalWallMs = Number((performance.now() - suiteT0).toFixed(1));
        const tinyTier = tiers.find((t) => t.id === "tiny_10");
        const medTier = tiers.find((t) => t.id === "medium_1000");
        const largeTier = tiers.find((t) => t.id === "large_2500");

        const failures = [];
        if (cliStartup.p50Ms > thresholds.maxCliVersionP50Ms) {
            failures.push(`cliStartupP50=${cliStartup.p50Ms}ms > ${thresholds.maxCliVersionP50Ms}ms`);
        }
        if (tinyTier && tinyTier.turn0AutoQuietBytes !== 0) {
            failures.push(`tiny10 turn0AutoQuietBytes=${tinyTier.turn0AutoQuietBytes} !== 0`);
        }
        if (largeTier && largeTier.dirty1Ms > thresholds.maxDirty1At2500Ms) {
            failures.push(`large2500 dirty1Ms=${largeTier.dirty1Ms}ms > ${thresholds.maxDirty1At2500Ms}ms`);
        }
        if (largeTier && largeTier.daemonRpcMs > thresholds.maxDaemonRpcAt2500Ms) {
            failures.push(`large2500 daemonRpcMs=${largeTier.daemonRpcMs}ms > ${thresholds.maxDaemonRpcAt2500Ms}ms`);
        }
        if (largeTier && largeTier.worktreeOverlayMs >= largeTier.coldBuildMs) {
            failures.push(`large2500 worktreeOverlayMs=${largeTier.worktreeOverlayMs}ms >= coldBuildMs=${largeTier.coldBuildMs}ms`);
        }
        if (medTier && medTier.tokens.readReductionPct < thresholds.minLargeReadTokenReductionPct) {
            failures.push(`medium1000 readReductionPct=${medTier.tokens.readReductionPct}% < ${thresholds.minLargeReadTokenReductionPct}%`);
        }
        if (largeTier && largeTier.tokens.readReductionPct < thresholds.minLargeReadTokenReductionPct) {
            failures.push(`large2500 readReductionPct=${largeTier.tokens.readReductionPct}% < ${thresholds.minLargeReadTokenReductionPct}%`);
        }
        if (largeTier && largeTier.tokens.askReductionPct < thresholds.minLargeAskTokenReductionPct) {
            failures.push(`large2500 askReductionPct=${largeTier.tokens.askReductionPct}% < ${thresholds.minLargeAskTokenReductionPct}%`);
        }
        if (totalWallMs > thresholds.maxTotalWallMs) {
            failures.push(`totalWallMs=${totalWallMs}ms > ${thresholds.maxTotalWallMs}ms`);
        }

        const passed = failures.length === 0;
        const result = {
            cliStartup,
            tiers,
            totalWallMs,
            thresholds,
            gate: { enforced: gate, passed, failures },
        };

        if (!json) {
            console.log("# Full-Spectrum Size & Latency Ladder (10 -> 2,500 files)");
            console.log(
                `Cold CLI (--version): p50=${cliStartup.p50Ms}ms p95=${cliStartup.p95Ms}ms min=${cliStartup.minMs}ms (v${cliStartup.version})`,
            );
            for (const t of tiers) {
                const quietNote = t.turn0AutoQuietBytes !== null ? ` | turn0=${t.turn0AutoQuietBytes}B (auto-quiet)` : "";
                const readDelta = `${t.tokens.readReductionPct >= 0 ? "-" : "+"}${Math.abs(t.tokens.readReductionPct)}%`;
                const askDelta = `${t.tokens.askReductionPct >= 0 ? "-" : "+"}${Math.abs(t.tokens.askReductionPct)}%`;
                console.log(
                    `  ${t.label.padEnd(20)} | build=${String(t.coldBuildMs).padStart(6)}ms | ` +
                        `dirty1=${String(t.dirty1Ms).padStart(5)}ms | rpc=${String(t.daemonRpcMs).padStart(4)}ms | ` +
                        `wt=${String(t.worktreeOverlayMs).padStart(5)}ms | ` +
                        `read ${t.tokens.baselineFullFileTokens}->${t.tokens.readSymbolTokens} tok (${readDelta}) | ` +
                        `ask(${t.tokens.candidateFileCount}f) ${t.tokens.baselineCandidateFilesTokens}->${t.tokens.askSourceTokens} tok (${askDelta})` +
                        quietNote,
                );
            }
            console.log(`Total wall time: ${totalWallMs}ms (<${thresholds.maxTotalWallMs}ms)`);
            if (gate) {
                console.log(`Gate: ${passed ? "PASS" : `FAIL (${failures.join("; ")})`}`);
            }
        }
        return result;
    } finally {
        try {
            if (daemon && typeof daemon.close === "function") await daemon.close();
        } catch {
            // ignore shutdown race
        }
        try {
            closeSqliteStores();
        } catch {
            // ignore sqlite teardown error
        }
        rmSync(daemonSock, { force: true });
        rmSync(`${daemonSock}.lock`, { force: true });
        rmSync(rootTmp, { recursive: true, force: true });
    }
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) {
    const args = process.argv.slice(2);
    if (args.includes("--help") || args.includes("-h")) {
        console.log("Usage: node bench/latency-ladder.js [--gate] [--json] [--help]");
        process.exit(0);
    }
    const gate = args.includes("--gate");
    const json = args.includes("--json");
    const res = await runLatencyLadder({ gate, json });
    if (json) console.log(JSON.stringify(res, null, 2));
    if (gate && !res.gate.passed) process.exit(1);
}
