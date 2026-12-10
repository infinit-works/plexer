import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { buildGraph } from "../src/graph/build.js";
import { contextDirFor } from "../src/util/paths.js";
import { checkFileAstSlop, warmHealthGrammars } from "../src/health/ast-slop.js";
import { computeHealthCasKey } from "../src/health/health-cas.js";
import { runHealthCheck, runHealthScan } from "../src/health/index.js";
import { runHealthCli } from "../src/health/cli.js";
import { evaluateRatchet } from "../src/health/regression.js";
import { saveHealthRun } from "../src/health/store.js";
import { ensureAllVizWatchers, healthRevStamp } from "../src/viz/serve.js";
import { createSidecarHandlers } from "../sidecars/viz/main.mjs";
import { antigravityPluginRules, canonicalCoreRules, instructionBody } from "../src/hosts/instructions.js";
import { formatOrientation } from "../src/hooks/format.js";
import { handleAgyPreInvocation, handleTurn0Hook } from "../src/hooks/engine/turn0.js";
import { evaluateAgyPreTool, evaluateSearchAndGatePreTool } from "../src/hooks/engine/pre-tool.js";
import { editedFilePaths, handleAgyPostTool, handleHostPostTool } from "../src/hooks/engine/post-tool.js";
import { collectPostEditLspAdvisoryAsync } from "../src/hooks/engine/lsp-delta.js";
import { callTool } from "../src/mcp/tools.js";
import { WORKSPACE_BATCH_OP_TO_TOOL } from "../src/mcp/workspace-tools.js";
import { mcpInstructions } from "../src/mcp/instructions.js";
import { buildNativeShim } from "../src/util/shim.js";

const REPO_ROOT = resolve(import.meta.dirname, "..");
const CLI_BIN = join(REPO_ROOT, "bin", "plexer.js");

function makeTempDir(prefix) {
    return mkdtempSync(join(tmpdir(), prefix));
}

function initGitRepo(dir) {
    execFileSync("git", ["init", "-q"], { cwd: dir });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
}

function gitCommitAll(dir, msg) {
    execFileSync("git", ["add", "-A"], { cwd: dir });
    execFileSync("git", ["commit", "-q", "-m", msg], { cwd: dir });
}

function runProcess(bin, args, { cwd = REPO_ROOT, env = {}, input = undefined, timeout = 15000 } = {}) {
    return new Promise((resolveRun, rejectRun) => {
        const child = spawn(bin, args, {
            cwd,
            env: { ...process.env, ...env },
            stdio: ["pipe", "pipe", "pipe"],
        });
        let stdout = "";
        let stderr = "";
        const timer = setTimeout(() => {
            child.kill("SIGKILL");
            rejectRun(new Error(`process timeout: ${bin} ${args.join(" ")}`));
        }, timeout);
        child.stdout.on("data", (d) => { stdout += d.toString("utf8"); });
        child.stderr.on("data", (d) => { stderr += d.toString("utf8"); });
        child.on("error", (err) => { clearTimeout(timer); rejectRun(err); });
        child.on("close", (code) => { clearTimeout(timer); resolveRun({ code, stdout, stderr }); });
        if (input !== undefined) child.stdin.write(input);
        child.stdin.end();
    });
}

describe("Phase 2B — Health v2 fixes", () => {
    it("computes distinct Health CAS keys for index vs non-index files with identical content", () => {
        const base = { version: "v4.6", zone: "production", robloxActive: false, contentHash: "samehash1234" };
        const kIndex = computeHealthCasKey({ ...base, relPath: "src/pkg/index.js" });
        const kBarrel = computeHealthCasKey({ ...base, relPath: "src/pkg/barrel.js" });
        const kOtherIndex = computeHealthCasKey({ ...base, relPath: "src/other/index.js" });
        const kOtherBarrel = computeHealthCasKey({ ...base, relPath: "src/other/reexport.js" });

        assert.notEqual(kIndex, kBarrel, "index.js and barrel.js with identical content must not share a CAS key");
        assert.equal(kIndex, kOtherIndex, "two index.js files with identical content should share a CAS key");
        assert.equal(kBarrel, kOtherBarrel, "two non-index files with identical content should share a CAS key");
        assert.notEqual(
            computeHealthCasKey({ ...base, relPath: "src/pkg/barrel.js", isIndexFile: true }),
            kBarrel,
            "explicit isIndexFile override must affect CAS key",
        );
    });

    it("keeps checkGraphFileAbstractions outside per-file AST/CAS cache so cross-file graph changes take effect immediately", async () => {
        const repo = makeTempDir("plexer-h-graph-abs-");
        const casDir = makeTempDir("plexer-h-cas-");
        const prevCasDir = process.env.PLEXER_HEALTH_CAS_DIR;
        process.env.PLEXER_HEALTH_CAS_DIR = casDir;
        try {
            initGitRepo(repo);
            mkdirSync(join(repo, "src"), { recursive: true });
            const ifaceSrc = "export interface Transport {\n    send(payload: string): void;\n}\n";
            writeFileSync(join(repo, "src", "transport.ts"), ifaceSrc, "utf8");
            gitCommitAll(repo, "init");
            await buildGraph(repo, { graphOnly: true });

            await warmHealthGrammars(["src/transport.ts"]);
            const rawAstOnly = checkFileAstSlop("src/transport.ts", ifaceSrc, {
                graph: { nodes: [{ id: "src/transport.ts#Transport", path: "src/transport.ts", name: "Transport", kind: "interface", span: "L1-L3" }], edges: [] },
            });
            assert.equal(
                rawAstOnly.some((f) => f.rule === "speculative_interface"),
                false,
                "checkFileAstSlop must remain pure file-local and not emit graph-dependent speculative_interface",
            );

            const scan1 = await runHealthScan(repo, { save: true, noGit: true });
            assert.ok(
                scan1.findings.some((f) => f.rule === "speculative_interface" && f.file === "src/transport.ts"),
                "initial scan with 0 implementers should flag speculative_interface",
            );

            // Add 2 concrete implementers in separate files without touching src/transport.ts
            writeFileSync(join(repo, "src", "http-transport.ts"), 'import { Transport } from "./transport.ts";\nexport class HttpTransport implements Transport { send(payload: string) { return payload; } }\n', "utf8");
            writeFileSync(join(repo, "src", "ws-transport.ts"), 'import { Transport } from "./transport.ts";\nexport class WsTransport implements Transport { send(payload: string) { return payload; } }\n', "utf8");
            await buildGraph(repo, { graphOnly: true, force: true });

            const scan2 = await runHealthScan(repo, { save: false, noGit: true });
            assert.equal(
                scan2.findings.some((f) => f.rule === "speculative_interface" && f.file === "src/transport.ts"),
                false,
                "cached scan after adding 2 implementers must re-evaluate checkGraphFileAbstractions post-hydration",
            );
        } finally {
            if (prevCasDir === undefined) delete process.env.PLEXER_HEALTH_CAS_DIR;
            else process.env.PLEXER_HEALTH_CAS_DIR = prevCasDir;
            rmSync(repo, { recursive: true, force: true });
            rmSync(casDir, { recursive: true, force: true });
        }
    });

    it("aligns pre-image file detectors and prevents apples-to-oranges diff ratchet failure & recomputes ratchet after triage filters", async () => {
        // 1. Unit check: diff-scoped evaluateRatchet must not fail against repo-scoped baseline when introducedCount === 0
        const diffRatchet = evaluateRatchet(
            {
                scope: "diff",
                score: { objective: 62.0 },
                findings: [{ rule: "empty_catch", severity: "high", introduced: false }],
            },
            { scope: "repo", objectiveScore: 98.5 },
            { ratchet: true },
        );
        assert.equal(diffRatchet.active, true);
        assert.equal(diffRatchet.passed, true, "diff ratchet with 0 introduced must pass even when diffScore < repoBaselineScore");
        assert.equal(diffRatchet.scoreDelta, null);

        // 2. End-to-end git repo: pre-existing unsafe_sink + repo baseline score 99 + triage filter on --ratchet
        const repo = makeTempDir("plexer-h-preimage-");
        try {
            initGitRepo(repo);
            mkdirSync(join(repo, "src"), { recursive: true });
            writeFileSync(
                join(repo, "src", "runner.js"),
                [
                    "export function runDynamic(code) {",
                    "    return eval(code);",
                    "}",
                    "export function helper(x) {",
                    "    return x + 1;",
                    "}",
                ].join("\n") + "\n",
                "utf8",
            );
            gitCommitAll(repo, "init with pre-existing eval");
            await buildGraph(repo, { graphOnly: true });

            // Save a high repo-scoped baseline run
            saveHealthRun(contextDirFor(repo), {
                gitSha: "abc",
                scope: "repo",
                objectiveScore: 99.0,
                dimScores: {},
                findings: [],
                waivedCount: 0,
            });

            // Edit runner.js touching line 2 slightly without introducing a new unsafe_sink
            writeFileSync(
                join(repo, "src", "runner.js"),
                [
                    "export function runDynamic(code) {",
                    "    const out = eval(code);",
                    "    return out;",
                    "}",
                    "export function helper(x) {",
                    "    return x + 2;",
                    "}",
                ].join("\n") + "\n",
                "utf8",
            );

            const checkRes = await runHealthCheck(repo, { ratchet: true, noGit: true });
            const evalFinding = checkRes.findings.find((f) => f.rule === "unsafe_eval");
            if (evalFinding) {
                assert.equal(evalFinding.introduced, false, "pre-existing unsafe_eval must be classified introduced: false");
            }
            assert.equal(checkRes.introducedCount, 0);
            assert.equal(checkRes.ratchet.passed, true, "diff-mode --ratchet with 0 introduced must pass despite 99.0 repo baseline");

            // Now introduce a new debug_log and verify CLI --ratchet fails unfiltered, but passes when filtered out by --rule
            writeFileSync(
                join(repo, "src", "runner.js"),
                [
                    "export function runDynamic(code) {",
                    "    return eval(code);",
                    "}",
                    "export function helper(x) {",
                    "    console.log(x);",
                    "    return x + 2;",
                    "}",
                ].join("\n") + "\n",
                "utf8",
            );
            let outUnfiltered = "";
            const rcUnfiltered = await runHealthCli(["check", "--ratchet", "--json"], {
                repoRoot: repo,
                stdout: (s) => { outUnfiltered += s; },
                stderr: () => {},
            });
            assert.equal(rcUnfiltered, 1, "unfiltered --ratchet should fail on newly introduced debug_log");
            assert.equal(JSON.parse(outUnfiltered).ratchet.passed, false);

            let outFiltered = "";
            const rcFiltered = await runHealthCli(["check", "--ratchet", "--rule", "empty_catch", "--json"], {
                repoRoot: repo,
                stdout: (s) => { outFiltered += s; },
                stderr: () => {},
            });
            assert.equal(rcFiltered, 0, "recomputed --ratchet after --rule triage filter must pass when no matching introduced findings remain");
            const parsedFiltered = JSON.parse(outFiltered);
            assert.equal(parsedFiltered.ratchet.passed, true);
            assert.equal(parsedFiltered.ratchet.introducedCount, 0);
        } finally {
            rmSync(repo, { recursive: true, force: true });
        }
    });

    it("documents all 8 fixers and new health verbs/flags in skills/plexer-health/SKILL.md and fixes cli.js header", () => {
        const skill = readFileSync(join(REPO_ROOT, "skills", "plexer-health", "SKILL.md"), "utf8");
        for (const token of [
            "debug-logs", "unused-imports", "dead-exports", "commented-code",
            "unreachable-code", "identical-branch", "dead-private-symbol", "test-only",
            "plexer health trend", "--new-only", "--ratchet", "--include-preexisting",
            "--test", "--rollback-on-fail", "--format sarif",
        ]) {
            assert.ok(skill.includes(token), `skills/plexer-health/SKILL.md must document ${token}`);
        }
        const cliSrc = readFileSync(join(REPO_ROOT, "src", "health", "cli.js"), "utf8");
        assert.equal(cliSrc.includes("5-verb"), false, "src/health/cli.js must not have stale 5-verb comment");
        assert.ok(cliSrc.includes("6-verb"));
    });
});

describe("Phase 2B — Viz & Sidecar fixes", () => {
    it("scopes healthRevStamp to repo runs, watches .plexerignore cleanly, and short-circuits 304 in sidecar APIs", async () => {
        const repo = makeTempDir("plexer-viz-fixes-");
        try {
            initGitRepo(repo);
            mkdirSync(join(repo, "src"), { recursive: true });
            writeFileSync(join(repo, "src", "app.js"), "export function main() { return 1; }\n", "utf8");
            writeFileSync(join(repo, ".plexerignore"), "# empty\n", "utf8");
            gitCommitAll(repo, "init");
            await buildGraph(repo, { graphOnly: true });
            const ctxDir = contextDirFor(repo);

            // 1. healthRevStamp ignores non-repo scope runs and reacts to repo scope runs
            const stamp0 = healthRevStamp(repo, ctxDir);
            saveHealthRun(ctxDir, { gitSha: "aaa", scope: "diff", objectiveScore: 80, dimScores: {}, findings: [], waivedCount: 0 });
            const stampAfterDiff = healthRevStamp(repo, ctxDir);
            assert.equal(stampAfterDiff, stamp0, "healthRevStamp must scope to repo runs like /api/health");

            saveHealthRun(ctxDir, { gitSha: "bbb", scope: "repo", objectiveScore: 95, dimScores: {}, findings: [], waivedCount: 0 });
            const stampAfterRepo = healthRevStamp(repo, ctxDir);
            assert.notEqual(stampAfterRepo, stamp0, "healthRevStamp must change when a repo-scoped health run is saved");

            // 2. ensureAllVizWatchers watches .plexerignore without keeping repoRoot fallback watcher
            const watchers = new Map();
            ensureAllVizWatchers(ctxDir, watchers, () => {}, repo);
            assert.equal(watchers.has(resolve(repo)), false, "fallback repoRoot watcher key must remain absent when ctxDir exists");
            assert.equal(watchers.has(join(resolve(repo), ".plexerignore")), true, ".plexerignore must be watched directly");
            for (const entry of watchers.values()) { try { entry.watcher.close(); } catch { /* ignore */ } }
            watchers.clear();

            // 3. Sidecar /api/code-graph and /api/treemap-data return 304 on matching if-none-match
            class MockResponse {
                constructor(body, init = {}) {
                    this.body = body;
                    this.status = init.status ?? 200;
                    this.headers = init.headers ?? {};
                }
            }
            const handlers = createSidecarHandlers({ ResponseClass: MockResponse, allowedRoots: [repo], strictWs: true });
            const cg1 = handlers.apis["/api/code-graph"]({ ws: repo });
            assert.equal(cg1.status, 200);
            assert.ok(cg1.headers.etag, "code-graph response must include etag");
            const cg304 = handlers.apis["/api/code-graph"]({ ws: repo }, { headers: { "if-none-match": cg1.headers.etag } });
            assert.equal(cg304.status, 304, "matching if-none-match on /api/code-graph must return 304");

            const tm1 = handlers.apis["/api/treemap-data"]({ ws: repo });
            assert.equal(tm1.status, 200);
            assert.ok(tm1.headers.etag, "treemap-data response must include etag");
            const tm304 = handlers.apis["/api/treemap-data"]({ ws: repo, headers: { "If-None-Match": `W/${tm1.headers.etag}` } });
            assert.equal(tm304.status, 304, "matching weak if-none-match on /api/treemap-data must return 304");
        } finally {
            rmSync(repo, { recursive: true, force: true });
        }
    });
});

describe("Phase 3 — Native Shim, Daemon & Admin CLI P0 fixes", () => {
    it("prevents concurrent local double-execution on in-flight RPC timeout and bypasses daemon for mutating/slow batch payloads", async () => {
        const tmp = makeTempDir("plexer-shim-p0-");
        const sockPath = join(tmp, "hang.sock");
        const repo = join(tmp, "repo");
        mkdirSync(join(repo, "src"), { recursive: true });
        writeFileSync(join(repo, "src", "a.js"), "export function alpha() { return 1; }\n", "utf8");
        await buildGraph(repo, { graphOnly: true });

        let receivedCount = 0;
        const openSockets = new Set();
        const server = createServer((sock) => {
            openSockets.add(sock);
            sock.on("data", () => { receivedCount += 1; });
            sock.on("close", () => openSockets.delete(sock));
            // Deliberately never respond to simulate >timeout in-flight daemon RPC
        });
        await new Promise((r) => server.listen(sockPath, r));

        try {
            // 1. bin/plexer.js must NOT fall back locally on RPC_TIMEOUT (exit 124)
            const jsTimeout = await runProcess(process.execPath, [CLI_BIN, "status"], {
                cwd: repo,
                env: { PLEXER_DAEMON_SOCK: sockPath, PLEXER_CLI_RPC_TIMEOUT_MS: "150", PLEXER_NO_DAEMON: "0" },
            });
            assert.equal(jsTimeout.code, 124, `bin/plexer.js must exit 124 on in-flight RPC timeout, got ${jsTimeout.code} (${jsTimeout.stderr})`);
            assert.match(jsTimeout.stderr, /timed out while request was in flight/i);
            assert.ok(receivedCount >= 1, "hanging daemon should have received the status RPC");

            // 2. bin/plexer.js bypasses daemon for mutating/test/diag/health batch payloads (0 hits to hanging daemon)
            const countBeforeBypass = receivedCount;
            const jsBatchBypass = await runProcess(process.execPath, [CLI_BIN, "batch", "read src/a.js:L1-L1", "health --help"], {
                cwd: repo,
                env: { PLEXER_DAEMON_SOCK: sockPath, PLEXER_CLI_RPC_TIMEOUT_MS: "150", PLEXER_NO_DAEMON: "0" },
            });
            assert.equal(receivedCount, countBeforeBypass, "mutating/health batch payload must bypass daemon completely");
            assert.notEqual(jsBatchBypass.code, 124);

            // 3. C99 native shim matches parity: exits 124 on in-flight RPC timeout and bypasses daemon for JSON DAG mutating batch
            const built = buildNativeShim({ pkgRoot: REPO_ROOT, xdgCacheHome: tmp });
            if (built.ok && existsSync(built.path)) {
                const countBeforeShimTimeout = receivedCount;
                const shimTimeout = await runProcess(built.path, ["status"], {
                    cwd: repo,
                    env: { PLEXER_DAEMON_SOCK: sockPath, PLEXER_CLI_RPC_TIMEOUT_MS: "150", PLEXER_NO_DAEMON: "0" },
                });
                assert.equal(shimTimeout.code, 124, `native shim must exit 124 on in-flight RPC timeout, got ${shimTimeout.code} (${shimTimeout.stderr})`);
                assert.match(shimTimeout.stderr, /timed out while request was in flight/i);
                assert.ok(receivedCount > countBeforeShimTimeout, "shim should have sent request before timing out");

                const countBeforeShimBypass = receivedCount;
                const dagPayload = JSON.stringify({ steps: [{ id: "s1", cmd: "health --help" }] });
                const shimBypass = await runProcess(built.path, ["batch", "--stdin"], {
                    cwd: repo,
                    input: dagPayload,
                    env: { PLEXER_DAEMON_SOCK: sockPath, PLEXER_CLI_RPC_TIMEOUT_MS: "150", PLEXER_NO_DAEMON: "0" },
                });
                assert.equal(receivedCount, countBeforeShimBypass, "native shim must bypass daemon for JSON DAG with health/mutating step");
                assert.notEqual(shimBypass.code, 124);
            }
        } finally {
            for (const s of openSockets) s.destroy();
            await new Promise((r) => server.close(r));
            rmSync(tmp, { recursive: true, force: true });
        }
    });

    it("includes trace/tree/ls/files/outline/symbols in plexerd READ_ONLY_CLI_SUBS and trace/edit in admin.js batch sets", () => {
        const daemonSrc = readFileSync(join(REPO_ROOT, "src", "daemon", "plexerd.js"), "utf8");
        const roLine = /const READ_ONLY_CLI_SUBS = new Set\(\[([^\]]+)\]\)/.exec(daemonSrc)?.[1] ?? "";
        for (const sub of ["trace", "tree", "ls", "files", "outline", "symbols"]) {
            assert.ok(roLine.includes(`'${sub}'`), `READ_ONLY_CLI_SUBS must include '${sub}'`);
        }

        const adminSrc = readFileSync(join(REPO_ROOT, "src", "cli", "commands", "admin.js"), "utf8");
        const mutLine = /const BATCH_MUTATING_SUBCOMMANDS = new Set\(\[([^\]]+)\]\)/.exec(adminSrc)?.[1] ?? "";
        const nrLine = /const BATCH_NO_REFRESH_SUPPORTED = new Set\(\[([^\]]+)\]\)/.exec(adminSrc)?.[1] ?? "";
        assert.ok(mutLine.includes('"edit"'), "BATCH_MUTATING_SUBCOMMANDS must include edit");
        assert.ok(nrLine.includes('"trace"'), "BATCH_NO_REFRESH_SUPPORTED must include trace");
    });
});

describe("Phase 3 — Autonomous Activation, Hooks & LSP fixes", () => {
    it("keeps rules/AGENTS.md synchronized with canonicalCoreRules/antigravityPluginRules and updates formatOrientation", () => {
        const rulesText = readFileSync(join(REPO_ROOT, "rules", "AGENTS.md"), "utf8").trim();
        assert.equal(rulesText, antigravityPluginRules().trim());
        const core = canonicalCoreRules();
        for (const phrase of [
            "plexer pack <sym>",
            'plexer pack --for-bug "<symptom>"',
            "trace <sym> [--depth <n>]",
            "JSON DAG",
            "plexer test",
            "plexer diag [file]",
            "refactor <change-signature|extract|prune-dead|split-file>",
        ]) {
            assert.ok(core.includes(phrase), `canonicalCoreRules must include ${phrase}`);
        }
        assert.equal(instructionBody().includes("exit_plan_mode"), false);
        assert.equal(instructionBody().includes("write_file"), false);

        const orient = formatOrientation("", 1200);
        for (const cmd of ["batch", "pack", "trace", "test", "diag"]) {
            assert.ok(orient.includes(cmd), `formatOrientation must mention ${cmd}`);
        }
    });

    it("emits impact-test in Turn-0 dossier, keeps NC1-NC4 at 0 B, fixes dead orientation check, resets capsule flag, and supports multi-root handleTurn0Hook", async () => {
        const base = makeTempDir("plexer-turn0-peak-");
        const repoA = join(base, "repo-a");
        const repoB = join(base, "repo-b");
        try {
            mkdirSync(join(repoA, "src"), { recursive: true });
            mkdirSync(join(repoB, "src"), { recursive: true });
            writeFileSync(join(repoA, "package.json"), JSON.stringify({ name: "repo-a", scripts: { test: "node --test" } }), "utf8");
            writeFileSync(join(repoA, "src", "billing.js"), "export function computeInvoiceTotal(items) { return items.reduce((a, b) => a + b, 0); }\n", "utf8");
            writeFileSync(join(repoB, "src", "shipping.js"), "export function estimateFreightCost(weightKg) { return weightKg * 4; }\n", "utf8");
            await buildGraph(repoA, { graphOnly: true });
            await buildGraph(repoB, { graphOnly: true });

            // Turn-0 dossier includes impact-test=`plexer test`
            const store = new Map();
            let capsuleCalls = 0;
            const workingCapsule = {
                formatCapsule() { capsuleCalls += 1; return "[plexer capsule] active"; },
            };
            const turn1Raw = await handleAgyPreInvocation(
                { conversationId: "t0-dossier", cwd: repoA, workspacePaths: [repoA], prompt: "Fix computeInvoiceTotal in src/billing.js to ignore negative items" },
                { sessionStore: store, captureStdout: true, workingCapsule },
            );
            const turn1Msg = JSON.parse(turn1Raw).injectSteps?.[0]?.systemMessage?.systemMessage ?? "";
            assert.ok(turn1Msg.includes("impact-test=`plexer test`"), `Turn-0 dossier should include impact-test=\`plexer test\`, got:\n${turn1Msg}`);
            assert.equal(capsuleCalls, 1);

            // Second new prompt resets _capsuleEmittedForTurn so capsule can emit again
            await handleAgyPreInvocation(
                { conversationId: "t0-dossier", cwd: repoA, workspacePaths: [repoA], prompt: "Refactor computeInvoiceTotal validation in src/billing.js" },
                { sessionStore: store, captureStdout: true, workingCapsule },
            );
            assert.equal(capsuleCalls, 2, "_capsuleEmittedForTurn must reset on a new prompt");

            // Negative controls (NC1-NC4) stay 0 B emitted
            for (const ncPrompt of ["hello", "thanks!", "/commit", "Explain how recursion works in general."]) {
                const ncStore = new Map();
                const ncRaw = await handleAgyPreInvocation(
                    { conversationId: `nc-${ncPrompt}`, cwd: repoA, workspacePaths: [repoA], prompt: ncPrompt },
                    { sessionStore: ncStore, captureStdout: true },
                );
                assert.equal(ncRaw.trim(), "{}", `Negative control "${ncPrompt}" must emit 0B ({})`);
            }

            // Dead orientation check fix: pendingBlastRadius captured before collectPendingMessages
            const orientStore = new Map();
            orientStore.set("orient-blast", {
                pendingBlastRadius: "[plexer] blast radius for src/billing.js, 1 caller",
                orientedDirs: [],
            });
            const orientRaw = await handleAgyPreInvocation(
                { conversationId: "orient-blast", cwd: repoA, workspacePaths: [repoA], prompt: "hello" },
                { sessionStore: orientStore, captureStdout: true },
            );
            const orientMsg = JSON.parse(orientRaw).injectSteps?.[0]?.systemMessage?.systemMessage ?? "";
            assert.ok(orientMsg.includes("This repo is indexed by plexer"), "pendingBlastRadius should allow orientation emission on unoriented repo");

            // Multi-root handleTurn0Hook via .code-workspace
            const wsFile = join(base, "multi.code-workspace");
            writeFileSync(wsFile, JSON.stringify({ folders: [{ path: "repo-a" }, { path: "repo-b" }] }), "utf8");
            const wsOut = await handleTurn0Hook(
                "claude",
                { session_id: "ws-multi-1", cwd: repoA, prompt: "Where is estimateFreightCost implemented in src/shipping.js?" },
                { sessionStore: new Map(), captureStdout: true, workspaceFile: wsFile },
            );
            assert.ok(wsOut.includes("estimateFreightCost"), "handleTurn0Hook should resolve multi-root .code-workspace folders");

            // Multi-root handleTurn0Hook via ANTIGRAVITY_WORKSPACE_PATHS
            const envOut = await handleTurn0Hook(
                "claude",
                { session_id: "ws-multi-2", cwd: repoA, prompt: "Where is estimateFreightCost implemented in src/shipping.js?" },
                { sessionStore: new Map(), captureStdout: true, envFlags: { antigravityWorkspacePaths: `${repoA},${repoB}` } },
            );
            assert.ok(envOut.includes("estimateFreightCost"), "handleTurn0Hook should resolve ANTIGRAVITY_WORKSPACE_PATHS");
        } finally {
            rmSync(base, { recursive: true, force: true });
        }
    });

    it("emits one-time soft tips for plexer test / plexer diag / read-delta, suggests refactor on >=3 shell-edit files, gates midLoop, parses multi-file apply_patch, and awaits/drains warm LSP", async () => {
        const repo = makeTempDir("plexer-hooks-peak-");
        try {
            mkdirSync(join(repo, "src"), { recursive: true });
            const bigLines = Array.from({ length: 270 }, (_, i) => `export const line_${i + 1} = ${i + 1};`).join("\n") + "\n";
            writeFileSync(join(repo, "src", "big.js"), bigLines, "utf8");
            writeFileSync(join(repo, "src", "a.js"), "export function fa() { return 1; }\n", "utf8");
            writeFileSync(join(repo, "src", "b.js"), "import { fa } from './a.js';\nexport function fb() { return fa(); }\n", "utf8");
            writeFileSync(join(repo, "src", "c.js"), "export function fc() { return 3; }\n", "utf8");
            await buildGraph(repo, { graphOnly: true });

            // 1. PreTool: editedInPrompt + npm test / tsc --noEmit -> one-time soft tips
            const tipState = { editedInPrompt: true };
            const testRes1 = evaluateAgyPreTool(
                { toolCall: { name: "run_command", args: { CommandLine: "npm test" } } },
                { repoRoot: repo, agyState: tipState, geminiProfile: true },
            );
            assert.equal(testRes1.decision, "allow");
            assert.match(testRes1.additionalContext || "", /plexer test/);
            const testRes2 = evaluateAgyPreTool(
                { toolCall: { name: "run_command", args: { CommandLine: "pytest" } } },
                { repoRoot: repo, agyState: tipState, geminiProfile: true },
            );
            assert.doesNotMatch(testRes2.additionalContext || "", /plexer test/, "plexer test tip must be one-time");

            const diagRes1 = evaluateAgyPreTool(
                { toolCall: { name: "run_command", args: { CommandLine: "npx tsc --noEmit" } } },
                { repoRoot: repo, agyState: tipState, geminiProfile: true },
            );
            assert.match(diagRes1.additionalContext || "", /plexer diag/);
            const diagRes2 = evaluateAgyPreTool(
                { toolCall: { name: "run_command", args: { CommandLine: "pyright" } } },
                { repoRoot: repo, agyState: tipState, geminiProfile: true },
            );
            assert.doesNotMatch(diagRes2.additionalContext || "", /plexer diag/, "plexer diag tip must be one-time");

            // 2. Shell rewrite: >= 3 indexed source files suggests plexer rename/move/refactor
            const denyMulti = evaluateSearchAndGatePreTool({
                toolName: "run_command",
                toolArgs: { CommandLine: "sed -i 's/1/2/' src/a.js src/b.js src/c.js" },
                repoRoot: repo,
                agyState: {},
                geminiProfile: true,
            });
            assert.equal(denyMulti?.decision, "deny");
            assert.match(denyMulti?.reason || "", /plexer rename.*move.*refactor/);

            // 3. Native read_file bridge on >=250L file edited in session -> one-time read-delta tip
            const agyStore = new Map();
            handleAgyPostTool({
                conversationId: "read-bridge-1",
                cwd: repo,
                workspacePaths: [repo],
                toolCall: { name: "edit_file", args: { Path: join(repo, "src", "big.js"), Target: "line_1 = 1;", Replacement: "line_1 = 99;" } },
            }, { sessionStore: agyStore, captureStdout: true });
            const readTipState = agyStore.get("read-bridge-1");
            assert.ok(readTipState?.editedFilesInSession?.includes("src/big.js"), "handleAgyPostTool must record editedFilesInSession");
            const readRes1 = evaluateAgyPreTool(
                { toolCall: { name: "read_file", args: { Path: join(repo, "src", "big.js"), StartLine: 1, EndLine: 270 } } },
                { repoRoot: repo, agyState: readTipState, geminiProfile: true },
            );
            assert.equal(readRes1.decision, "allow");
            assert.match(readRes1.additionalContext || "", /plexer read src\/big\.js:Lx-Ly/);
            const readRes2 = evaluateAgyPreTool(
                { toolCall: { name: "read_file", args: { Path: join(repo, "src", "big.js"), StartLine: 50, EndLine: 100 } } },
                { repoRoot: repo, agyState: readTipState, geminiProfile: true },
            );
            assert.doesNotMatch(readRes2.additionalContext || "", /read-delta/, "read-delta tip must be one-time");

            // 4. handleHostPostTool gates midLoop on loadMiddlewareConfig (default false -> empty; envFlags.midLoop: true -> emits hint)
            const mlStoreOff = new Map();
            const mlOff = handleHostPostTool("claude", {
                session_id: "ml-off", cwd: repo, tool_name: "Read", tool_input: { file_path: join(repo, "src", "a.js") },
            }, { sessionStore: mlStoreOff, captureStdout: true });
            assert.equal(mlOff.trim(), "", "midLoop defaults to false so handleHostPostTool should not emit mid-loop hint");

            const mlStoreOn = new Map();
            const mlOn = handleHostPostTool("claude", {
                session_id: "ml-on", cwd: repo, tool_name: "Read", tool_input: { file_path: join(repo, "src", "a.js") },
            }, { sessionStore: mlStoreOn, captureStdout: true, envFlags: { midLoop: true } });
            assert.ok(mlOn.includes("src/a.js"), "when midLoop is enabled, handleHostPostTool should emit mid-loop hint");

            // 5. Multi-file apply_patch target parsing (Add / Update / Delete)
            const patchCmd = [
                "*** Begin Patch",
                "*** Update File: src/a.js",
                "@@",
                "-export function fa() { return 1; }",
                "+export function fa() { return 2; }",
                "*** Add File: src/d.js",
                "+export const fd = 4;",
                "*** Delete File: src/c.js",
                "*** End Patch",
            ].join("\n");
            const parsedPaths = editedFilePaths({ tool_input: { command: patchCmd } }, repo);
            assert.deepEqual(parsedPaths, [join(repo, "src", "a.js"), join(repo, "src", "d.js"), join(repo, "src", "c.js")]);

            // 6. Bounded warm LSP await (200ms) + pendingLspFiles drain in handleHostPostTool & evaluateAgyPreTool
            let snap = { warm: true, version: 1, updatedAt: Date.now() - 1000, diagnostics: [] };
            const delayedWarmPool = {
                notifyFileChanged() {
                    setTimeout(() => {
                        snap = {
                            warm: true,
                            version: 2,
                            updatedAt: Date.now(),
                            diagnostics: [{ file: "src/a.js", line: 1, col: 1, severity: "error", code: "TS2322", message: "Type mismatch" }],
                        };
                    }, 35);
                    return { warm: true, version: 2, queued: false };
                },
                getCachedDiagnostics() { return snap; },
            };
            const asyncLine = await collectPostEditLspAdvisoryAsync({
                repoRoot: repo, absRoot: repo, rel: "src/a.js", afterText: "export function fa() { return 'bad'; }\n",
                touchedLines: [1], agyState: {}, opts: { lspPool: delayedWarmPool, warmLspWaitMs: 200 },
            });
            assert.match(asyncLine || "", /TS2322/, "bounded warm LSP await should capture diagnostics arriving within 200ms");

            // Immediate handleHostPostTool with warm LSP returns Promise carrying fresh diagnostics
            snap = { warm: true, version: 2, updatedAt: Date.now() - 1000, diagnostics: [] };
            const hostPool = {
                notifyFileChanged() {
                    setTimeout(() => {
                        snap = {
                            warm: true,
                            version: 3,
                            updatedAt: Date.now(),
                            diagnostics: [{ file: "src/a.js", line: 1, col: 1, severity: "error", code: "TS2304", message: "Cannot find name foo" }],
                        };
                    }, 30);
                    return { warm: true, version: 3, queued: false };
                },
                getCachedDiagnostics() { return snap; },
            };
            const hostPostOut = await handleHostPostTool("claude", {
                session_id: "lsp-host-1",
                cwd: repo,
                tool_name: "Edit",
                tool_input: { file_path: join(repo, "src", "a.js"), old_string: "return 1;", new_string: "return foo;" },
            }, { sessionStore: new Map(), captureStdout: true, lspPool: hostPool, warmLspWaitMs: 200 });
            assert.match(hostPostOut, /TS2304/, "handleHostPostTool should include warm LSP diagnostics after bounded await");

            // Pending LSP drain on non-Agy PreTool (evaluateAgyPreTool) and PostTool (Read)
            const drainState = {
                pendingLspFiles: [{ absRoot: resolve(repo), rel: "src/a.js", touchedLines: [1], afterTs: Date.now() - 10, prevUpdatedAt: 0, prevVersion: 1, targetVersion: 3, warm: true }],
            };
            const preDrain = evaluateAgyPreTool(
                { tool_name: "Read", tool_input: { file_path: join(repo, "src", "b.js") } },
                { repoRoot: repo, agyState: drainState, lspPool: hostPool, hostKind: "claude" },
            );
            assert.match(preDrain.additionalContext || "", /TS2304/, "evaluateAgyPreTool must drain pendingLspFiles when lspPool is provided");
            assert.equal(drainState.pendingLspFiles.length, 0);
        } finally {
            rmSync(repo, { recursive: true, force: true });
        }
    });
});

describe("Phase 3 — MCP & Types fixes", () => {
    it("wires trace in workspace MCP batch/handlers, passes readSnapshots/sessionTurn in plexer_read, keeps mcpInstructions <= 1000 chars, and syncs src/index.d.ts", async () => {
        // 1. Instructions length & trace op
        assert.ok(mcpInstructions().length <= 1000);
        assert.ok(mcpInstructions({ codeMode: true }).length <= 1000);
        assert.ok(mcpInstructions({ codeMode: true }).includes("trace"));
        assert.equal(WORKSPACE_BATCH_OP_TO_TOOL.trace, "plexer_trace");

        // 2. src/index.d.ts ReadOptions & ReadSpanBlock sync
        const dts = readFileSync(join(REPO_ROOT, "src", "index.d.ts"), "utf8");
        const readOptsBlock = /export interface ReadOptions \{([\s\S]*?)\n\}/.exec(dts)?.[1] ?? "";
        for (const field of ["callers", "limit", "graph", "readSnapshots", "sessionTurn", "maxTurnGap", "contextLines", "maxDeltaRatio"]) {
            assert.ok(readOptsBlock.includes(`${field}?:`), `ReadOptions must declare ${field}`);
        }
        const readBlockDef = /export interface ReadSpanBlock \{([\s\S]*?)\n\}/.exec(dts)?.[1] ?? "";
        for (const field of ["startLine", "endLine", "alreadySeen", "continues", "delta"]) {
            assert.ok(readBlockDef.includes(`${field}?:`), `ReadSpanBlock must declare ${field}`);
        }

        // 3. Workspace MCP plexer_batch with op: "trace" + MCP plexer_read read-delta
        const base = makeTempDir("plexer-mcp-peak-");
        const child = join(base, "svc");
        try {
            mkdirSync(join(child, "src"), { recursive: true });
            const lines = [
                "export function leafCalc(x) { return x * 2; }",
                "export function entryCalc(x) { return leafCalc(x) + 1; }",
                ...Array.from({ length: 45 }, (_, i) => `export const pad_${i} = ${i};`),
            ];
            writeFileSync(join(child, "src", "calc.js"), lines.join("\n") + "\n", "utf8");
            await buildGraph(child, { graphOnly: true });

            // Write workspace.json in base/plexer
            mkdirSync(join(base, "plexer"), { recursive: true });
            writeFileSync(join(base, "plexer", "workspace.json"), JSON.stringify({ version: 1, children: ["svc"] }), "utf8");

            const traceBatch = await callTool(base, "plexer_batch", {
                ops: [{ op: "trace", target: "entryCalc" }],
            }, undefined, {});
            assert.equal(traceBatch.isError, false, `workspace plexer_batch trace should succeed: ${traceBatch.text}`);
            assert.ok(traceBatch.text.includes("entryCalc") && traceBatch.text.includes("leafCalc"));

            // MCP plexer_read read-delta (single-repo): read once -> edit 1 line -> read again -> compact diff!
            const singleRepo = makeTempDir("plexer-mcp-delta-");
            try {
                mkdirSync(join(singleRepo, "src"), { recursive: true });
                writeFileSync(join(singleRepo, "src", "calc.js"), lines.join("\n") + "\n", "utf8");
                await buildGraph(singleRepo, { graphOnly: true });

                const sessionState = {};
                const r1 = await callTool(singleRepo, "plexer_read", { spans: "src/calc.js:L1-L45" }, undefined, sessionState);
                assert.equal(r1.isError, false, `initial plexer_read failed: ${r1.text}`);
                assert.ok(r1.text.includes("return x * 2;"));

                const editedLines = [...lines];
                editedLines[0] = "export function leafCalc(x) { return x * 3; }";
                writeFileSync(join(singleRepo, "src", "calc.js"), editedLines.join("\n") + "\n", "utf8");

                const r2 = await callTool(singleRepo, "plexer_read", { spans: "src/calc.js:L1-L45" }, undefined, sessionState);
                assert.equal(r2.isError, false, `second plexer_read failed: ${r2.text}`);
                assert.ok(r2.text.includes("return x * 3;"), "re-read after edit must reflect updated line");
                assert.ok(
                    r2.text.includes("unchanged") || r2.text.includes("delta") || r2.text.includes("-1:") || r2.text.length < r1.text.length,
                    `MCP plexer_read should emit compact read-delta diff after small edit (len ${r2.text.length} vs ${r1.text.length}):\n${r2.text}`,
                );
            } finally {
                rmSync(singleRepo, { recursive: true, force: true });
            }
        } finally {
            rmSync(base, { recursive: true, force: true });
        }
    });

    it("exempts Python __all__ and pure relative re-export facades from unused_import while flagging dead stdlib imports", async () => {
        const { checkFileAstSlop, warmHealthGrammars } = await import("../src/health/ast-slop.js");
        await warmHealthGrammars(["python"]);
        const repo = makeTempDir("plexer-py-facade-");
        try {
            const facadeCode = [
                "import json",
                "from .cli_fmt import format_flag_table, build_banner",
                "from .env_ops import parse_duration_ms as parse_duration_ms",
                "",
                '__all__ = ["format_flag_table", "build_banner", "parse_duration_ms"]',
                "",
            ].join("\n");
            const findings = checkFileAstSlop("src/pkg/facade.py", facadeCode, { repoRoot: repo });
            const unused = findings.filter((f) => f.rule === "unused_import").map((f) => f.symbol);
            assert.deepEqual(unused, ["json"], `only genuinely unused stdlib import should be flagged, got ${JSON.stringify(unused)}`);
        } finally {
            rmSync(repo, { recursive: true, force: true });
        }
    });

    it("resolveAgyWorkspaceDirs expands plexer/workspace.json child repos from a parent workspace root", async () => {
        const { resolveAgyWorkspaceDirs } = await import("../src/hooks/agy/multi-workspace.js");
        const base = makeTempDir("plexer-ws-expand-");
        try {
            const subA = join(base, "svc-a");
            const subB = join(base, "svc-b");
            mkdirSync(join(base, "plexer"), { recursive: true });
            mkdirSync(subA, { recursive: true });
            mkdirSync(subB, { recursive: true });
            writeFileSync(join(base, "plexer", "workspace.json"), JSON.stringify({ version: 1, children: ["svc-a", "svc-b"] }), "utf8");

            const dirs = resolveAgyWorkspaceDirs({ workspacePaths: [base] });
            assert.equal(dirs.length, 2, `expected 2 expanded child repos, got ${JSON.stringify(dirs)}`);
            assert.ok(dirs.some((d) => d.endsWith("svc-a")));
            assert.ok(dirs.some((d) => d.endsWith("svc-b")));
        } finally {
            rmSync(base, { recursive: true, force: true });
        }
    });

    it("does not suppress Turn-0 on narrow write exclusions like 'without modifying existing test files' and appends CLI syntax hints for refactor/move", async () => {
        const { hasNegativeRepoAccessConstraint } = await import("../src/hooks/prompt/intent.js");
        const { relevantRetrieval } = await import("../src/hooks/format.js");
        const { parseCliArgv } = await import("../src/cli/argv.js");

        assert.equal(hasNegativeRepoAccessConstraint("Explain recursion without reading any repo files"), true);
        assert.equal(hasNegativeRepoAccessConstraint("Summarize without inspecting the codebase"), true);
        assert.equal(hasNegativeRepoAccessConstraint("Answer without touching the repo"), true);
        assert.equal(hasNegativeRepoAccessConstraint("Explain without modifying any files"), true);
        assert.equal(hasNegativeRepoAccessConstraint("Fix the bug without modifying existing test files"), false);
        assert.equal(hasNegativeRepoAccessConstraint("Refactor handler without touching unrelated files"), false);

        const syntheticAsk = {
            query: "envelope sink keys order audit chain stream",
            confidenceTier: "high",
            coverage: 0.15,
            coverageStrong: 0.115,
            isEditPrompt: true,
            hits: [
                { pointer: "src/pipeline/hop6.js:L1-L12", title: "commitSink · function", score: 1.0, snippet: "function commitSink(x)" },
                { pointer: "src/pipeline/hop2.js:L3-L10", title: "routeEnvelope · function", score: 0.92, snippet: "function routeEnvelope(x)" },
            ],
        };
        const emitted = relevantRetrieval(syntheticAsk, {}, 4, {
            leanTurn0: true,
            geminiProfile: true,
            prompt: "Trace the execution chain and fix the root cause without modifying existing test files.",
        });
        assert.ok(emitted && emitted.includes("commitSink"), "high-confidence co-located symptom hits must emit Turn-0 pointers");

        const badOpt = parseCliArgv(["node", "plexer", "refactor", "change-signature", "foo", "--bogus-flag"]);
        assert.equal(badOpt.type, "error");
        assert.match(badOpt.message, /hint: plexer refactor change-signature/);

        const badMove = parseCliArgv(["node", "plexer", "move", "src/a.js"]);
        assert.equal(badMove.type, "error");
        assert.match(badMove.message, /hint: plexer move <src> <dst>/);
    });
});
