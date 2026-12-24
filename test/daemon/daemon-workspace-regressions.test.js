import '../helpers/surface-helpers.js';
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { runCli } from "../../src/cli/cli-main.js";
import { computeRefreshDebounceMs, startDaemon } from "../../src/daemon/plexerd.js";
import { buildGraph } from "../../src/graph/build.js";
import { ensureFreshGraph } from "../../src/graph/refresh.js";
import { closeSqliteStores } from "../../src/storage/sqlite-store.js";
import { sendDaemonRpc } from "../../src/util/socket-path.js";
import { acquireLockIn, releaseLockIn } from "../../src/util/state.js";
import { buildNativeShim, detectCompiler } from "../../src/util/shim.js";

const REPO_ROOT = resolve(import.meta.dirname, "..", "..");
const BIN_NODE_CLI = join(REPO_ROOT, "bin", "plexer.js");
const HAS_SHIM_CC = process.platform !== "win32" && Boolean(detectCompiler());

function makeTempDir(prefix) {
    return mkdtempSync(join(tmpdir(), `plexer-w4-${prefix}-`));
}

function spawnAsync(cmd, args, opts = {}) {
    return new Promise((resolveProc, rejectProc) => {
        const child = spawn(cmd, args, {
            cwd: opts.cwd,
            env: opts.env,
            stdio: ["pipe", "pipe", "pipe"],
        });
        let stdout = "";
        let stderr = "";
        child.stdout.setEncoding("utf8");
        child.stderr.setEncoding("utf8");
        child.stdout.on("data", (d) => { stdout += d; });
        child.stderr.on("data", (d) => { stderr += d; });
        const timer = opts.timeout ? setTimeout(() => { try { child.kill("SIGKILL"); } catch { /* ignore */ } }, opts.timeout) : null;
        child.on("error", (err) => { if (timer) clearTimeout(timer); rejectProc(err); });
        child.on("close", (status, signal) => {
            if (timer) clearTimeout(timer);
            resolveProc({ status, signal, stdout, stderr });
        });
        if (opts.input !== undefined) child.stdin.end(opts.input);
        else child.stdin.end();
    });
}

function initGitRepo(dir) {
    execFileSync("git", ["init", "-q"], { cwd: dir });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
    execFileSync("git", ["config", "user.name", "Test User"], { cwd: dir });
    execFileSync("git", ["add", "-A"], { cwd: dir });
    execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir });
}

class TestCliExitSignal extends Error {
    constructor(code = 0) {
        super(`CLI exit ${code}`);
        this.code = code;
    }
}

async function runCliCaptured(args, { cwd, sessionId = null, sessionCache = null, inDaemon = false } = {}) {
    let stdout = "";
    let stderr = "";
    let exitCode = 0;
    try {
        await runCli(["node", "plexer", ...args], {
            cwd,
            isCaptured: true,
            inDaemon,
            sessionId,
            sessionCache,
            writeOut: (c) => { stdout += String(c ?? ""); },
            writeErr: (c) => { stderr += String(c ?? ""); },
            exit: (code = 0) => { throw new TestCliExitSignal(Number(code) || 0); },
        });
    } catch (err) {
        if (err instanceof TestCliExitSignal) exitCode = err.code;
        else throw err;
    }
    return { stdout, stderr, exitCode };
}

async function createWorkspaceFixture(wsRoot, wsMetaDir) {
    const repoA = join(wsRoot, "repoA");
    const repoB = join(wsRoot, "repoB");
    mkdirSync(join(repoA, "src"), { recursive: true });
    mkdirSync(join(repoB, "src"), { recursive: true });
    mkdirSync(join(repoA, "test"), { recursive: true });
    mkdirSync(wsMetaDir, { recursive: true });

    writeFileSync(join(repoA, "package.json"), JSON.stringify({ name: "repoA", type: "module" }), "utf8");
    writeFileSync(join(repoA, "src", "a.js"), "export function alphaHelper(x) {\n  return x + 1;\n}\n", "utf8");
    writeFileSync(join(repoA, "src", "useA.js"), "import { alphaHelper } from './a.js';\nexport function runAlpha() {\n  return alphaHelper(41);\n}\n", "utf8");
    writeFileSync(join(repoA, "test", "a.test.js"), "import { alphaHelper } from '../src/a.js';\nexport const ok = alphaHelper(1) === 2;\n", "utf8");

    writeFileSync(join(repoB, "package.json"), JSON.stringify({ name: "repoB", type: "module" }), "utf8");
    writeFileSync(join(repoB, "src", "b.js"), "export function betaHelper(y) {\n  return y * 2;\n}\n", "utf8");
    writeFileSync(join(repoB, "src", "useB.js"), "import { betaHelper } from './b.js';\nexport function runBeta() {\n  return betaHelper(21);\n}\n", "utf8");

    initGitRepo(repoA);
    initGitRepo(repoB);

    await buildGraph(repoA);
    await buildGraph(repoB);

    writeFileSync(
        join(wsMetaDir, "workspace.json"),
        JSON.stringify({ version: 1, children: ["repoA", "repoB"] }, null, 2),
        "utf8",
    );

    return { repoA, repoB };
}

test("Finding #4 + Q4: plexerd imports createSpeculativeOracle from blast/oracle/speculative.js and wires onError", { skip: process.platform === 'win32' && 'POSIX only' }, async () => {
    const src = readFileSync(join(REPO_ROOT, "src", "daemon", "plexerd.js"), "utf8");
    assert.match(src, /from ['"]\.\.\/blast\/oracle\/speculative\.js['"]/);
    assert.doesNotMatch(src, /from ['"]\.\.\/blast\/contract-oracle\.js['"]/);
    assert.match(src, /createSpeculativeOracle\(\{\s*onError:\s*\(err\)\s*=>\s*debugDaemonError\(['"]speculative['"],\s*err\)/);


    const tmp = makeTempDir("daemon-boot");
    const sockPath = join(tmp, "plexerd.sock");
    let daemon = null;
    try {
        daemon = await startDaemon({ socketPath: sockPath, idleTimeoutMs: 10_000 });
        assert.equal(daemon.socketPath, sockPath);
        assert.equal(daemon.alreadyRunning, false);
    } finally {
        if (daemon) await daemon.close();
        rmSync(tmp, { recursive: true, force: true });
    }
});

test(
    "Finding #5: batchPayloadBypassesDaemon in bin/plexer.js and plexer-shim.c bypasses ;; chains, positional JSON/DAGs, and op: shorthands",
    { skip: !HAS_SHIM_CC },
    async () => {
        const tmp = makeTempDir("batch-bypass");
        const repoDir = join(tmp, "repo");
        mkdirSync(join(repoDir, "src"), { recursive: true });
        writeFileSync(join(repoDir, "src", "a.js"), "export function foo() { return 1; }\n", "utf8");
        await buildGraph(repoDir);

        const built = buildNativeShim({ pkgRoot: REPO_ROOT, xdgCacheHome: tmp });
        assert.equal(built.ok, true, `buildNativeShim failed: ${built.reason || "unknown"}`);
        const shimBin = built.path;

        const sockPath = join(tmp, "mock-daemon.sock");
        const rpcRequests = [];
        const srv = createServer((conn) => {
            let buf = "";
            conn.setEncoding("utf8");
            conn.on("data", (chunk) => {
                buf += chunk;
                const nl = buf.indexOf("\n");
                if (nl === -1) return;
                const line = buf.slice(0, nl);
                buf = buf.slice(nl + 1);
                try {
                    const req = JSON.parse(line);
                    rpcRequests.push(req);
                    conn.end(`${JSON.stringify({ ok: true, id: req.id ?? 1, stdout: "FROM_MOCK_DAEMON\n", stderr: "", exitCode: 0 })}\n`);
                } catch {
                    conn.end(`${JSON.stringify({ ok: false, error: "bad json" })}\n`);
                }
            });
        });
        await new Promise((r) => srv.listen(sockPath, r));

        const env = {
            ...process.env,
            PLEXER_NO_DAEMON: "0",
            PLEXER_DAEMON_SOCK: sockPath,
            PLEXER_CLI_RPC_TIMEOUT_MS: "2000",
        };

        const runBoth = async (label, args, stdinInput = undefined) => {
            const runners = [
                { name: "js", cmd: process.execPath, argv: [BIN_NODE_CLI, ...args] },
                { name: "shim", cmd: shimBin, argv: args },
            ];
            const out = {};
            for (const runner of runners) {
                const before = rpcRequests.length;
                const res = await spawnAsync(runner.cmd, runner.argv, {
                    cwd: repoDir,
                    env,
                    input: stdinInput,
                    timeout: 15_000,
                });
                const hitDaemon = rpcRequests.length > before;
                out[runner.name] = { res, hitDaemon };
            }
            return out;
        };

        try {
            // 1) Read-only batch MUST hit mock daemon in both JS and C shim
            for (const [label, args] of [
                ["read-only ;; chain", ["batch", "map ;; status"]],
                ["quoted ;; test inside grep", ["batch", "grep ';; test' ;; map"]],
                ["test/ file path colon span", ["batch", "test/foo.js:L1-L10"]],
            ]) {
                const { js, shim } = await runBoth(label, args);
                assert.equal(js.hitDaemon, true, `JS should route ${label} to daemon (stderr=${js.res.stderr})`);
                assert.equal(shim.hitDaemon, true, `shim should route ${label} to daemon (stderr=${shim.res.stderr})`);
                assert.match(js.res.stdout, /FROM_MOCK_DAEMON/);
                assert.match(shim.res.stdout, /FROM_MOCK_DAEMON/);
            }

            // 2) Mutating/long-running batch forms MUST bypass daemon in both JS and C shim
            const bypassCases = [
                [";; chain with test", ["batch", "map ;; test --dry-run"]],
                ["positional JSON DAG array", ["batch", '[{"id":"a","cmd":"ask foo"},{"id":"b","cmd":"test --dry-run","after":"a"}]']],
                ["positional JSON object with ;; health", ["batch", '{"steps":[{"id":"a","cmd":"map ;; health"}]}']],
                ["patch: shorthand", ["batch", "patch:src/a.js:foo --dry-run"]],
                ["edit: shorthand", ["batch", "edit:src/a.js:foo --dry-run"]],
                ["rename: shorthand", ["batch", "rename:foo bar --dry-run"]],
                ["move: shorthand", ["batch", "move:src/a.js src/b.js --dry-run"]],
                ["refactor: shorthand", ["batch", "refactor:split-file src/a.js --dry-run"]],
                ["test: shorthand", ["batch", "test:src/a.js --dry-run"]],
                ["health: shorthand", ["batch", "health:check"]],
                ["stdin ;; chain with test", ["batch", "--stdin"], "map ;; test --dry-run\n"],
                ["stdin op: shorthand", ["batch", "--stdin"], "patch:src/a.js:foo --dry-run\n"],
            ];
            for (const [label, args, stdinInput] of bypassCases) {
                const { js, shim } = await runBoth(label, args, stdinInput);
                assert.equal(js.hitDaemon, false, `JS must bypass daemon for ${label}`);
                assert.equal(shim.hitDaemon, false, `shim must bypass daemon for ${label}`);
            }
        } finally {
            await new Promise((r) => srv.close(r));
            closeSqliteStores();
            rmSync(tmp, { recursive: true, force: true });
        }
    },
);

test(
    "Finding #6: plexer-shim can_fast_bypass_tool does NOT fast-bypass non-exec plexer commands on agy-post-tool",
    { skip: !HAS_SHIM_CC },
    () => {
        const tmp = makeTempDir("post-bypass");
        try {
            const built = buildNativeShim({ pkgRoot: REPO_ROOT, xdgCacheHome: tmp });
            assert.equal(built.ok, true, `buildNativeShim failed: ${built.reason || "unknown"}`);
            const shimBin = built.path;

            const fallbackClient = join(tmp, "fallback-client.cjs");
            writeFileSync(fallbackClient, 'process.stdout.write(JSON.stringify({ fallback: true }) + "\\n");\n', "utf8");

            const env = {
                ...process.env,
                PLEXER_NO_DAEMON: "0",
                PLEXER_DAEMON_SOCK: join(tmp, "missing.sock"),
            };

            const nonBypassCmds = [
                "plexer read src/a.js:L1-L10",
                "plexer grep foo",
                'plexer batch "map ;; status"',
                "plexer status",
            ];
            for (const cmd of nonBypassCmds) {
                const res = spawnSync(shimBin, ["--hook", "agy-post-tool", fallbackClient], {
                    input: JSON.stringify({ toolCall: { name: "run_command", args: { CommandLine: cmd } } }),
                    encoding: "utf8",
                    timeout: 5000,
                    env,
                });
                assert.equal(res.status, 0, `unexpected status for ${cmd}: ${res.status} ${res.stderr}`);
                assert.equal(res.stdout.trim(), '{"fallback":true}', `agy-post-tool must NOT fast-bypass "${cmd}"`);
            }

            // Unrelated safe shell command should still fast-bypass to {}
            const safeRes = spawnSync(shimBin, ["--hook", "agy-post-tool", fallbackClient], {
                input: JSON.stringify({ toolCall: { name: "run_command", args: { CommandLine: "echo hello" } } }),
                encoding: "utf8",
                timeout: 5000,
                env,
            });
            assert.equal(safeRes.status, 0);
            assert.equal(safeRes.stdout.trim(), "{}", "safe non-plexer shell command should still fast-bypass");
        } finally {
            rmSync(tmp, { recursive: true, force: true });
        }
    },
);

test("Finding #8: executeReadOrViewAction invalidates stale seenSpans after external file edits before emitting // [seen] stubs", async () => {
    const tmp = makeTempDir("read-seen-mtime");
    try {
        mkdirSync(join(tmp, "src"), { recursive: true });
        const fooPath = join(tmp, "src", "foo.js");
        const barPath = join(tmp, "src", "bar.js");
        writeFileSync(fooPath, "export function foo() {\n  return 'OLD_VERSION';\n}\n", "utf8");
        writeFileSync(barPath, "export function bar() {\n  return 'BAR_VALUE';\n}\n", "utf8");
        await buildGraph(tmp);

        const sessionId = `w4-read-mtime-${Date.now()}`;
        const sessionCache = new Map();

        // 1) Initial read stamps seenSpans and seenMtimes for src/foo.js
        const first = await runCliCaptured(["read", "src/foo.js:L1-L3", "--no-refresh"], {
            cwd: tmp,
            sessionId,
            sessionCache,
        });
        assert.equal(first.exitCode, 0, first.stderr);
        assert.match(first.stdout, /OLD_VERSION/);

        // 2) External edit modifies src/foo.js on disk with a strictly newer mtime
        writeFileSync(fooPath, "export function foo() {\n  return 'NEW_UPDATED_VERSION';\n}\n", "utf8");
        const future = new Date(Date.now() + 5000);
        utimesSync(fooPath, future, future);

        // 3) Multi-span read (where allowSeenStub is true) must invalidate stale seenSpans first and show updated source
        const second = await runCliCaptured(["read", "src/foo.js:L1-L3", "src/bar.js:L1-L3", "--no-refresh"], {
            cwd: tmp,
            sessionId,
            sessionCache,
        });
        assert.equal(second.exitCode, 0, second.stderr);
        assert.match(second.stdout, /NEW_UPDATED_VERSION/, `expected updated code, got:\n${second.stdout}`);
        assert.doesNotMatch(second.stdout, /\[seen: src\/foo\.js/, "must NOT return stale // [seen] stub after external edit");
    } finally {
        closeSqliteStores();
        rmSync(tmp, { recursive: true, force: true });
    }
});

test("Findings #13 + #28 + Q10: custom --dir workspace fan-out uses child default plexer/ dirs, and multi-file workspace blast resolves all targets", async () => {
    const tmp = makeTempDir("ws-custom-dir");
    const wsRoot = join(tmp, "ws");
    const wsMetaDir = join(tmp, "ws-meta");
    try {
        const { repoA } = await createWorkspaceFixture(wsRoot, wsMetaDir);

        // Finding #28: multi-file workspace blast on a CLEAN git tree must resolve both repoA and repoB files
        const multiBlast = await runCliCaptured(
            ["--dir", wsMetaDir, "blast", "repoA/src/a.js", "repoB/src/b.js", "--json", "--no-refresh", "--no-lsp"],
            { cwd: wsRoot },
        );
        assert.equal(multiBlast.exitCode, 0, multiBlast.stderr);
        const multiJson = JSON.parse(multiBlast.stdout);
        assert.equal(multiJson.workspace, true);
        assert.deepEqual(
            multiJson.files.map((f) => f.file),
            ["repoA/src/a.js", "repoB/src/b.js"],
            "multi-file workspace blast must resolve both files instead of falling back to git diff",
        );

        const multiBlastText = await runCliCaptured(
            ["--dir", wsMetaDir, "blast", "repoA/src/a.js", "repoB/src/b.js", "--no-refresh", "--no-lsp"],
            { cwd: wsRoot },
        );
        assert.equal(multiBlastText.exitCode, 0, multiBlastText.stderr);
        assert.doesNotMatch(multiBlastText.stdout, /No changed files/);
        assert.match(multiBlastText.stdout, /## repoA\//);
        assert.match(multiBlastText.stdout, /## repoB\//);

        // Finding #13: single-file blast, pack, trace, test, and diff with custom --dir pointing to wsMetaDir
        const singleBlast = await runCliCaptured(
            ["--dir", wsMetaDir, "blast", "--file", "repoA/src/a.js", "--json", "--no-refresh", "--no-lsp"],
            { cwd: wsRoot },
        );
        assert.equal(singleBlast.exitCode, 0, singleBlast.stderr);
        assert.equal(JSON.parse(singleBlast.stdout).file, "repoA/src/a.js");

        const packRes = await runCliCaptured(
            ["--dir", wsMetaDir, "pack", "repoA/src/a.js:alphaHelper", "--json", "--no-refresh"],
            { cwd: wsRoot },
        );
        assert.equal(packRes.exitCode, 0, packRes.stderr);
        const packJson = JSON.parse(packRes.stdout);
        assert.equal(packJson.repo, "repoA");
        assert.ok((packJson.targets?.length ?? 0) > 0, "pack must resolve target from child default plexer/ dir");

        const traceRes = await runCliCaptured(
            ["--dir", wsMetaDir, "trace", "repoA/src/a.js:alphaHelper", "--json", "--no-refresh"],
            { cwd: wsRoot },
        );
        assert.equal(traceRes.exitCode, 0, traceRes.stderr);
        const traceJson = JSON.parse(traceRes.stdout);
        assert.equal(traceJson.repo, "repoA");
        assert.equal(traceJson.ok, true, "trace must load child graph from default plexer/ dir");

        const testRes = await runCliCaptured(
            ["--dir", wsMetaDir, "test", "repoA/src/a.js", "--dry-run", "--json", "--no-refresh"],
            { cwd: wsRoot },
        );
        assert.equal(testRes.exitCode, 0, testRes.stderr);
        const testJson = JSON.parse(testRes.stdout);
        assert.equal(testJson.workspace, true);
        assert.equal(testJson.repos.length, 1);
        assert.equal(testJson.repos[0].repo, "repoA");

        // Make a working-tree edit in repoA so workspace diff and workspace diff-blast exercise child graph lookup
        writeFileSync(join(repoA, "src", "a.js"), "export function alphaHelper(x) {\n  return x + 2;\n}\n", "utf8");

        const diffRes = await runCliCaptured(
            ["--dir", wsMetaDir, "diff", "--json", "--no-refresh"],
            { cwd: wsRoot },
        );
        assert.equal(diffRes.exitCode, 0, diffRes.stderr);
        const diffJson = JSON.parse(diffRes.stdout);
        assert.equal(diffJson.workspace, true);
        const repoADiff = diffJson.repos.find((r) => r.repo === "repoA");
        assert.ok(repoADiff && !repoADiff.error, `workspace diff failed for repoA: ${JSON.stringify(repoADiff)}`);

        const diffBlastRes = await runCliCaptured(
            ["--dir", wsMetaDir, "blast", "--diff", "--json", "--no-refresh", "--no-lsp"],
            { cwd: wsRoot },
        );
        assert.equal(diffBlastRes.exitCode, 0, diffBlastRes.stderr);
        const diffBlastJson = JSON.parse(diffBlastRes.stdout);
        assert.equal(diffBlastJson.workspace, true);
        assert.equal(diffBlastJson.repos.length, 1);
        assert.equal(diffBlastJson.repos[0].repo, "repoA");
        assert.equal(diffBlastJson.repos[0].files[0].file, "repoA/src/a.js");
    } finally {
        closeSqliteStores();
        rmSync(tmp, { recursive: true, force: true });
    }
});

test("Finding #29: workspace ask under captured daemon/batch does not swallow exit signal or emit spurious cli exit 1", async () => {
    const tmp = makeTempDir("ws-ask-exit");
    const wsRoot = join(tmp, "ws");
    const wsMetaDir = join(wsRoot, "plexer");
    try {
        await createWorkspaceFixture(wsRoot, wsMetaDir);

        // 1) Captured daemon-style run (io.exit throws CliExitSignal)
        const daemonAsk = await runCliCaptured(["ask", "alphaHelper", "--in", "nonexistent/", "--no-refresh"], {
            cwd: wsRoot,
            inDaemon: true,
        });
        assert.equal(daemonAsk.exitCode, 1);
        assert.match(daemonAsk.stderr, /✗/);
        assert.doesNotMatch(daemonAsk.stderr, /✗\s*(?:CLI|cli) exit 1/i, `unexpected duplicate exit error: ${daemonAsk.stderr}`);

        // 2) Inside plexer batch (io.exit throws BatchExitSignal)
        const batchAsk = await runCliCaptured(["batch", "ask alphaHelper --in nonexistent/ --no-refresh"], {
            cwd: wsRoot,
        });
        assert.doesNotMatch(batchAsk.stdout + batchAsk.stderr, /✗\s*batch subcommand exit 1/i, `unexpected duplicate batch exit error:\n${batchAsk.stdout}\n${batchAsk.stderr}`);
    } finally {
        closeSqliteStores();
        rmSync(tmp, { recursive: true, force: true });
    }
});

test("daemon RPC timeout hardening: adaptive refresh backoff, non-blocking lockWaitMs=0, out-of-process refresh, and JS/C timeout parity", { skip: process.platform === "win32" && "POSIX only" }, async () => {
    // 1) Adaptive backoff damps rapid edit churn while keeping single edits at 40ms
    const now = 100_000;
    assert.equal(computeRefreshDebounceMs(null, now), 40);
    assert.equal(computeRefreshDebounceMs({ lastFinishMs: now - 5000, burstCount: 5 }, now), 40);
    assert.equal(computeRefreshDebounceMs({ lastFinishMs: now - 500, burstCount: 1 }, now), 400);
    assert.equal(computeRefreshDebounceMs({ lastFinishMs: now - 500, burstCount: 2 }, now), 800);
    assert.equal(computeRefreshDebounceMs({ lastFinishMs: now - 500, burstCount: 3 }, now), 1600);
    assert.equal(computeRefreshDebounceMs({ lastFinishMs: now - 500, burstCount: 4 }, now), 3200);
    assert.equal(computeRefreshDebounceMs({ lastFinishMs: now - 500, burstCount: 9 }, now), 4000);

    // 2) JS and C99 shim default CLI RPC timeouts stay in parity
    const jsSrc = readFileSync(BIN_NODE_CLI, "utf8");
    const cSrc = readFileSync(join(REPO_ROOT, "src", "native", "plexer-shim.c"), "utf8");
    assert.match(jsSrc, /if \(sub === "batch" \|\| sub === "_batch"\) return 60000;/);
    assert.match(jsSrc, /return \(sub === "health" \|\| sub === "diag"\) \? 30000 : 15000;/);
    assert.match(cSrc, /#define CLI_RPC_TIMEOUT_MS\s+15000/);
    assert.match(cSrc, /#define CLI_HEALTH_TIMEOUT_MS\s+30000/);
    assert.match(cSrc, /#define CLI_BATCH_TIMEOUT_MS\s+60000/);

    // 3) ensureFreshGraph with lockWaitMs: 0 returns immediately instead of waiting 2000ms when lock is held
    const tmp = makeTempDir("rpc-timeout-hardening");
    const repo = join(tmp, "repo");
    const sockPath = join(tmp, "daemon.sock");
    let daemon = null;
    try {
        mkdirSync(join(repo, "src"), { recursive: true });
        writeFileSync(join(repo, "src", "a.js"), "export function alpha() { return 1; }\n", "utf8");
        await buildGraph(repo, { graphOnly: true });

        writeFileSync(join(repo, "src", "a.js"), "export function alpha() { return 2; }\n", "utf8");
        const cacheDir = join(repo, "plexer", ".cache");
        const lockTok = "test-busy-lock";
        assert.equal(acquireLockIn(cacheDir, lockTok), lockTok);
        try {
            const t0 = performance.now();
            const res = await ensureFreshGraph(repo, { lockWaitMs: 0 });
            const elapsed = performance.now() - t0;
            assert.equal(res.refreshed, false);
            assert.match(String(res.note ?? ""), /already in flight/i);
            assert.ok(elapsed < 500, `lockWaitMs: 0 should not stall on busy lock, took ${elapsed.toFixed(1)}ms`);
        } finally {
            releaseLockIn(cacheDir, process.pid, lockTok);
        }

        // 4) Out-of-process refresh worker refreshes dirty repo while daemon stays responsive to ping/CLI RPC
        daemon = await startDaemon({ socketPath: sockPath, idleTimeoutMs: 15_000 });
        const warmRes = await sendDaemonRpc(sockPath, { id: 1, type: "cli", argv: ["symbols", "src/a.js"], cwd: repo }, { connectTimeoutMs: 500, rpcTimeoutMs: 10_000 });
        assert.equal(warmRes.ok, true, warmRes.stderr);

        writeFileSync(join(repo, "src", "a.js"), "export function alpha() { return 3; }\nexport function beta() { return 4; }\n", "utf8");
        const pingRes = await sendDaemonRpc(sockPath, { id: 2, type: "ping" }, { connectTimeoutMs: 500, rpcTimeoutMs: 2000 });
        assert.equal(pingRes.ok, true);

        const afterRes = await sendDaemonRpc(sockPath, { id: 3, type: "cli", argv: ["symbols", "src/a.js"], cwd: repo }, { connectTimeoutMs: 500, rpcTimeoutMs: 10_000 });
        assert.equal(afterRes.ok, true, afterRes.stderr);
        assert.match(afterRes.stdout, /beta/);
    } finally {
        if (daemon) await daemon.close();
        closeSqliteStores();
        rmSync(tmp, { recursive: true, force: true });
    }
});
