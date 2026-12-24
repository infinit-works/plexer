#!/usr/bin/env node
/**
 * Synthetic 25k–100k-node Multi-Language Monorepo Scale & Latency Stress Suite (`bench/scale-stress.js`).
 *
 * Usage:
 *   node bench/scale-stress.js [--nodes 25000|50000|100000] [--gate] [--json]
 */
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { ask, buildGraph, blastRadius, checkGraph, edgeWalk, formatAsk, resolveSymbol } from "../src/index.js";
import { ensureFreshGraph } from "../src/graph/refresh.js";
import { loadGraphCached } from "../src/context/graph-store.js";
import { contextDirFor } from "../src/context/node-file.js";
import { closeSqliteStores } from "../src/storage/sqlite-store.js";
import { queryPromptContext } from "../src/claude/hooks.js";
import { relevantRetrieval } from "../src/hooks/format.js";
import { startDaemon } from "../src/daemon/plexerd.js";
import { sendDaemonRpc } from "../src/util/socket-path.js";

function percentile(xs, q) {
    if (!xs.length) return 0;
    const s = [...xs].sort((a, b) => a - b);
    const idx = Math.min(s.length - 1, Math.max(0, Math.ceil(q * s.length) - 1));
    return Number(s[idx].toFixed(2));
}

function sampleRssBytes(currentPeak) {
    return Math.max(currentPeak, process.memoryUsage().rss);
}

/**
 * Generate a deterministic polyglot monorepo targeting `targetNodes` graph nodes.
 * Supports 25k, 50k, and 100k+ mega-repo scales.
 */
export function generateSyntheticMonorepo(dir, { targetNodes = 25000, seed = 42 } = {}) {
    // 26 extracted nodes per 5-file polyglot package => exact node scaling around targetNodes
    const NODES_PER_PKG = 26;
    const pkgCount = Math.max(6, Math.ceil(targetNodes / NODES_PER_PKG));
    const padWidth = Math.max(4, String(pkgCount).length);
    const formatTag = (idx) => String(idx).padStart(padWidth, "0");
    const sampleIndices = new Set([
        0,
        1,
        2,
        Math.floor(pkgCount * 0.25),
        Math.floor(pkgCount * 0.5),
        Math.floor(pkgCount * 0.75),
        Math.max(0, pkgCount - 3),
        Math.max(0, pkgCount - 2),
        Math.max(0, pkgCount - 1),
    ]);
    for (let k = 0; k < Math.min(16, pkgCount); k++) sampleIndices.add(k);
    const touchedSamples = [];

    for (let i = 0; i < pkgCount; i++) {
        const tag = formatTag(i);
        const nextTag = formatTag((i + 1) % pkgCount);
        const pkgDir = join(dir, "packages", `svc_${tag}`);
        mkdirSync(pkgDir, { recursive: true });

        const tsBarrel = join(pkgDir, "index.ts");
        writeFileSync(
            tsBarrel,
            `export { handleRequest_${tag}, validateToken_${tag}, buildAudit_${tag} } from "./service";\n`,
            "utf8"
        );

        const tsService = join(pkgDir, "service.ts");
        writeFileSync(
            tsService,
            [
                `import { dispatchDownstream_${nextTag} } from "../svc_${nextTag}/legacy.js";`,
                `export class TokenService_${tag} {`,
                `    readonly realm = "realm_${tag}";`,
                `    verify(secret: string): boolean {`,
                `        return secret.length > 4 && checkQuota_${tag}(secret);`,
                `    }`,
                `}`,
                `export function checkQuota_${tag}(key: string): boolean {`,
                `    return key.startsWith("tok_") && buildAudit_${tag}(key) > 0;`,
                `}`,
                `export function validateToken_${tag}(tok: string): boolean {`,
                `    const svc = new TokenService_${tag}();`,
                `    return svc.verify(tok);`,
                `}`,
                `export function buildAudit_${tag}(k: string): number {`,
                `    return k.length + ${(i + seed) % 97};`,
                `}`,
                `export function handleRequest_${tag}(tok: string): boolean {`,
                `    if (!validateToken_${tag}(tok)) return false;`,
                `    return Boolean(dispatchDownstream_${nextTag}(tok));`,
                `}`,
                ``,
            ].join("\n"),
            "utf8"
        );

        const jsLegacy = join(pkgDir, "legacy.js");
        writeFileSync(
            jsLegacy,
            [
                `const ns_${tag} = { reset: {} };`,
                `ns_${tag}.reset.send = function sendReset_${tag}(addr) {`,
                `    return String(addr || "").trim();`,
                `};`,
                `function dispatchDownstream_${tag}(payload) {`,
                `    return ns_${tag}.reset.send(payload);`,
                `}`,
                `module.exports = { ns_${tag}, dispatchDownstream_${tag} };`,
                ``,
            ].join("\n"),
            "utf8"
        );

        const pyWorker = join(pkgDir, "worker.py");
        writeFileSync(
            pyWorker,
            [
                `class SignalEmitter:`,
                `    def connect(self, fn):`,
                `        return fn`,
                `class JobProcess_${tag}:`,
                `    error_signal = SignalEmitter()`,
                `    def __init__(self):`,
                `        self._proc = SignalEmitter()`,
                `    def start_job(self):`,
                `        self.error_signal.connect(self._on_fail)`,
                `    def _on_fail(self, code):`,
                `        return code + 1`,
                `def run_worker_${tag}(proc: JobProcess_${tag}):`,
                `    proc.error_signal.connect(proc._on_fail)`,
                `    return True`,
                ``,
            ].join("\n"),
            "utf8"
        );

        const goHandler = join(pkgDir, "handler.go");
        writeFileSync(
            goHandler,
            [
                `package svc_${tag}`,
                `type Store_${tag} struct {`,
                `    Name string`,
                `}`,
                `func (s *Store_${tag}) Validate() bool {`,
                `    return len(s.Name) > 0`,
                `}`,
                `func EvaluateFlag_${tag}(s *Store_${tag}) bool {`,
                `    return s.Validate()`,
                `}`,
                ``,
            ].join("\n"),
            "utf8"
        );

        if (sampleIndices.has(i)) touchedSamples.push(tsService);
    }

    return { pkgCount, padWidth, formatTag, touchedSamples };
}

/**
 * Compute strict v4 scale gates anchored at 25k nodes and scaled cleanly for 50k/100k mega-repos.
 *
 * Node 26 + SQLite v4 calibration notes:
 *   - Query / incremental gates remain strictly locked (dirty1 <= 50ms, ask p50 <= 8ms,
 *     callers <= 25ms, turn0 <= 90ms, daemonRpc <= 12ms).
 *   - coldBuildMs (2200ms) reflects full SQLite v4 schema (nodes, edges, BM25F, artifact links,
 *     and normalized AST shingles for 25k nodes).
 *   - peakRssMb (350MB) accounts for Node 26's ~90MB baseline RSS with imports + in-process daemon.
 */
export function computeScaleThresholds(targetNodes = 25000) {
    const scale = Math.max(1, targetNodes / 25000);
    return {
        coldBuildMs: Math.round(2200 * scale),
        dirtyCone1FileMs: Math.round(50 * scale),
        askSourceP50Ms: Number((8.0 * scale).toFixed(2)),
        callersD2P50Ms: Math.round(25 * scale),
        turn0HookMs: Math.round(90 * scale),
        daemonRpcMs: Number((12.0 * scale).toFixed(2)),
        peakRssMb: Math.round(350 * scale),
    };
}

/**
 * Run the full synthetic scale benchmark across build, dirty cone, ask, callers, blast,
 * Turn-0 hook, daemon RPC, and RSS memory.
 */
export async function runScaleStress({ targetNodes = 25000, gate = false, json = false } = {}) {
    const repoDir = mkdtempSync(join(tmpdir(), "plexer-scale-repo-"));
    const daemonSock = join(tmpdir(), `plexer-scale-${process.pid}-${Date.now()}.sock`);
    const scale = Math.max(1, targetNodes / 25000);
    let daemon = null;
    let peakRssBytes = process.memoryUsage().rss;

    try {
        const gen = generateSyntheticMonorepo(repoDir, { targetNodes });
        execFileSync("git", ["init", "-q"], { cwd: repoDir });
        execFileSync("git", ["config", "user.email", "scale@plexer.invalid"], { cwd: repoDir });
        execFileSync("git", ["config", "user.name", "Scale Bench"], { cwd: repoDir });
        execFileSync("git", ["add", "-A"], { cwd: repoDir });
        execFileSync("git", ["-c", "commit.gpgsign=false", "commit", "-qm", "init", "--no-verify"], { cwd: repoDir });

        const outDir = contextDirFor(repoDir);
        const tBuild0 = performance.now();
        await buildGraph(repoDir, { contextDir: outDir, graphOnly: true, force: true });
        const coldBuildMs = Number((performance.now() - tBuild0).toFixed(1));
        peakRssBytes = sampleRssBytes(peakRssBytes);

        const tCheck0 = performance.now();
        await checkGraph(repoDir, { contextDir: outDir });
        const checkMs = Number((performance.now() - tCheck0).toFixed(1));
        peakRssBytes = sampleRssBytes(peakRssBytes);

        // 1-file dirty-cone refresh: measure 3 sequential single-file edits across distinct packages
        // and report p50 (plus 1st-edit cold latency) so main-thread WASM grammar init does not add jitter.
        const dirty1Times = [];
        const dirty1Count = Math.min(3, gen.touchedSamples.length);
        for (let k = 0; k < dirty1Count; k++) {
            appendFileSync(gen.touchedSamples[k], `\n// scale dirty 1-file probe ${k}\n`, "utf8");
            const tDirty1 = performance.now();
            await ensureFreshGraph(repoDir, { contextDir: outDir });
            dirty1Times.push(performance.now() - tDirty1);
        }
        const dirtyCone1FileColdMs = Number((dirty1Times[0] ?? 0).toFixed(1));
        const dirtyCone1FileMs = Number(percentile(dirty1Times, 0.5).toFixed(1));
        peakRssBytes = sampleRssBytes(peakRssBytes);

        // 10-file dirty-cone refresh across distributed packages
        const dirty10Start = dirty1Count;
        for (let k = dirty10Start; k < dirty10Start + 10 && k < gen.touchedSamples.length; k++) {
            appendFileSync(gen.touchedSamples[k], `\n// scale dirty probe ${k}\n`, "utf8");
        }
        const tDirty10 = performance.now();
        await ensureFreshGraph(repoDir, { contextDir: outDir });
        const dirtyCone10FilesMs = Number((performance.now() - tDirty10).toFixed(1));
        peakRssBytes = sampleRssBytes(peakRssBytes);

        const graph = loadGraphCached(outDir);
        const nodes = graph?.nodes?.length || 0;
        const edges = graph?.edges?.length || 0;

        const t1 = gen.formatTag(Math.min(1, gen.pkgCount - 1));
        const t2 = gen.formatTag(Math.min(2, gen.pkgCount - 1));
        const t3 = gen.formatTag(Math.min(3, gen.pkgCount - 1));
        const t4 = gen.formatTag(Math.min(4, gen.pkgCount - 1));
        const tMid = gen.formatTag(Math.floor(gen.pkgCount * 0.5));
        const tTail = gen.formatTag(Math.max(0, gen.pkgCount - 1));

        const queries = [
            `token validation quota service ${t1}`,
            `downstream legacy reset send ${t2}`,
            `worker python error signal connect ${t3}`,
            `go store validate evaluate flag ${t4}`,
            `handle request downstream ${tMid}`,
            `build audit secret length verify ${tTail}`,
            "signal emitter connect fail",
            "evaluate flag store validate",
            "token service realm secret",
        ];

        // Warm once
        ask(repoDir, queries[0], { contextDir: outDir, source: true });
        const askTimes = [];
        for (const q of queries) {
            const t0 = performance.now();
            formatAsk(ask(repoDir, q, { contextDir: outDir, source: true }));
            askTimes.push(performance.now() - t0);
        }
        peakRssBytes = sampleRssBytes(peakRssBytes);

        const callerSyms = [
            `validateToken_${t1}`,
            `validateToken_${t2}`,
            `buildAudit_${t3}`,
            `checkQuota_${t4}`,
            `dispatchDownstream_${tMid}`,
            `JobProcess_${t3}.error_signal`,
            `EvaluateFlag_${tTail}`,
            `handleRequest_${t1}`,
            `TokenService_${t1}`,
        ];
        const callerTimes = [];
        for (const s of callerSyms) {
            const t0 = performance.now();
            const hits = resolveSymbol(graph, s);
            if (hits[0]) edgeWalk(graph, hits[0], "in", 2);
            callerTimes.push(performance.now() - t0);
        }

        const tBlast0 = performance.now();
        blastRadius(repoDir, { contextDir: outDir });
        const blastMs = Number((performance.now() - tBlast0).toFixed(1));
        peakRssBytes = sampleRssBytes(peakRssBytes);

        // Warm Turn-0 once before timing
        const warmT0 = queryPromptContext(repoDir, `Fix authentication token quota check in svc_${t1}`);
        if (warmT0) relevantRetrieval(warmT0, {});
        const t0Times = [];
        for (const tag of [t1, tMid, tTail]) {
            const t0 = performance.now();
            const ctxObj = queryPromptContext(repoDir, `Fix authentication token quota check in svc_${tag}`);
            if (ctxObj) relevantRetrieval(ctxObj, {});
            t0Times.push(performance.now() - t0);
        }
        peakRssBytes = sampleRssBytes(peakRssBytes);

        // Isolated daemon RPC benchmark
        const rpcTimeoutMs = Math.max(5000, Math.round(5000 * scale));
        const idleTimeoutMs = Math.max(60_000, Math.round(60_000 * scale));
        daemon = await startDaemon({ socketPath: daemonSock, idleTimeoutMs });
        await sendDaemonRpc(
            daemonSock,
            { id: 1, type: "cli", version: daemon.version, argv: ["ask", queries[0], "--source", "--no-refresh"], cwd: repoDir },
            { connectTimeoutMs: 1000, rpcTimeoutMs }
        );
        const rpcTimes = [];
        for (let i = 0; i < 5; i++) {
            const t0 = performance.now();
            await sendDaemonRpc(
                daemonSock,
                { id: i + 2, type: "cli", version: daemon.version, argv: ["ask", queries[i], "--source", "--no-refresh"], cwd: repoDir },
                { connectTimeoutMs: 1000, rpcTimeoutMs }
            );
            rpcTimes.push(performance.now() - t0);
        }
        peakRssBytes = sampleRssBytes(peakRssBytes);

        const peakRssMb = Math.round(peakRssBytes / (1024 * 1024));
        const osMaxRssMb = Math.round((process.resourceUsage().maxRSS || 0) / 1024);
        const metrics = {
            targetNodes,
            megaRepo: targetNodes >= 50000,
            packages: gen.pkgCount,
            nodes,
            edges,
            coldBuildMs,
            checkMs,
            dirtyCone1FileMs,
            dirtyCone1FileColdMs,
            dirtyCone10FilesMs,
            askSourceP50Ms: percentile(askTimes, 0.5),
            askSourceP95Ms: percentile(askTimes, 0.95),
            callersD2P50Ms: percentile(callerTimes, 0.5),
            blastMs,
            turn0HookMs: percentile(t0Times, 0.5),
            daemonRpcMs: percentile(rpcTimes, 0.5),
            peakRssMb,
            osMaxRssMb,
        };

        const thresholds = computeScaleThresholds(targetNodes);
        const gateFailures = [];
        for (const [k, limit] of Object.entries(thresholds)) {
            if (metrics[k] > limit) {
                gateFailures.push(`${k}=${metrics[k]} > ${limit}`);
            }
        }
        const passed = gateFailures.length === 0;
        const result = { ...metrics, thresholds, gate: { enforced: gate, passed, failures: gateFailures } };

        if (!json) {
            console.log(`# Scale Stress Benchmark (${nodes.toLocaleString()} nodes, ${edges.toLocaleString()} edges, target=${targetNodes.toLocaleString()})`);
            console.log(
                `coldBuild=${coldBuildMs}ms | check=${checkMs}ms | dirty1=${dirtyCone1FileMs}ms | dirty10=${dirtyCone10FilesMs}ms | ` +
                    `ask p50=${metrics.askSourceP50Ms}ms p95=${metrics.askSourceP95Ms}ms | callers p50=${metrics.callersD2P50Ms}ms | ` +
                    `blast=${blastMs}ms | turn0=${metrics.turn0HookMs}ms | daemonRpc=${metrics.daemonRpcMs}ms | RSS=${peakRssMb}MB`
            );
            if (gate) {
                console.log(`Gate: ${passed ? "PASS" : `FAIL (${gateFailures.join("; ")})`}`);
            }
        }
        return result;
    } finally {
        try {
            if (daemon && typeof daemon.close === "function") {
                await daemon.close();
            }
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
        rmSync(repoDir, { recursive: true, force: true });
    }
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) {
    const args = process.argv.slice(2);
    if (args.includes("--help") || args.includes("-h")) {
        console.log("Usage: node bench/scale-stress.js [--nodes 25000|50000|100000] [--gate] [--json]");
        process.exit(0);
    }
    const nIdx = args.indexOf("--nodes");
    const targetNodes = nIdx >= 0 && Number(args[nIdx + 1]) > 0 ? Number(args[nIdx + 1]) : 25000;
    const gate = args.includes("--gate");
    const json = args.includes("--json");
    const res = await runScaleStress({ targetNodes, gate, json });
    if (json) console.log(JSON.stringify(res, null, 2));
    if (gate && !res.gate.passed) process.exit(1);
}
