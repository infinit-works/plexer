import "../helpers/surface-helpers.js";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { subscribe, unsubscribe } from "node:diagnostics_channel";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { hasActiveDirtyRefresh, startDaemon } from "../../src/daemon/plexerd.js";
import { buildGraph } from "../../src/graph/build.js";
import { isClean } from "../../src/graph/fingerprint.js";
import { contextDirFor } from "../../src/util/paths.js";
import { closeSqliteStores } from "../../src/storage/sqlite-store.js";
import { sendDaemonRpc } from "../../src/util/socket-path.js";

const require = createRequire(import.meta.url);
const ROOT = join(import.meta.dirname, "..", "..");
const HOOK_CLIENT = join(ROOT, "bin", "plexer-hook-client.cjs");
const { readDaemonTokenFast } = require(HOOK_CLIENT);

function makeRepo(t) {
    const tmp = mkdtempSync(join(tmpdir(), "plexer-turn0-cold-"));
    const repo = join(tmp, "repo");
    t.after(() => {
        closeSqliteStores();
        rmSync(tmp, { recursive: true, force: true });
    });
    mkdirSync(join(repo, "src"), { recursive: true });
    writeFileSync(join(repo, "package.json"), JSON.stringify({ name: "turn0-cold-demo", type: "module" }));
    const lines = ["export function computeLedgerChecksum(entries) {"];
    for (let i = 0; i < 30; i++) lines.push(`  const v${i} = entries[${i}] ?? 0;`);
    lines.push("  return v0 + v1;\n}\n");
    writeFileSync(join(repo, "src", "checksum.js"), lines.join("\n"));
    return { tmp, repo };
}

function runHookClient(event, payload, env = {}) {
    return new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [HOOK_CLIENT, event], {
            cwd: ROOT,
            env: { ...process.env, ...env },
            stdio: ["pipe", "pipe", "pipe"],
        });
        let stdout = "",
            stderr = "";
        child.stdout.on("data", (c) => {
            stdout += c.toString("utf8");
        });
        child.stderr.on("data", (c) => {
            stderr += c.toString("utf8");
        });
        child.on("error", reject);
        child.on("close", (code) => resolve({ code, stdout, stderr }));
        child.stdin.end(JSON.stringify(payload));
    });
}

describe("AGY Turn-0 cold-start reliability", { skip: process.platform === "win32" && "POSIX only" }, () => {
    it("never drops Turn-0 when agy-pre-invocation follows agy-session-start across debounce windows", async (t) => {
        const { tmp, repo } = makeRepo(t);
        await buildGraph(repo, { quiet: true });
        const socketPath = join(tmp, "plexerd.sock");
        const spawnedWorkers = [];
        const onChild = ({ process: child }) => {
            if (child?.spawnargs?.some((arg) => arg.endsWith("refresh-worker.js"))) spawnedWorkers.push(child);
        };
        subscribe("child_process", onChild);
        const daemon = await startDaemon({ socketPath, idleTimeoutMs: 15_000 });
        try {
            // Test delays spanning the old 40ms debounce + 200-400ms refresh-worker window.
            for (const [idx, delayMs] of [0, 35, 65, 110].entries()) {
                const sid = `turn0-race-${idx}-${Date.now()}`;
                const startRes = await sendDaemonRpc(
                    socketPath,
                    {
                        id: idx * 2 + 1,
                        type: "hook",
                        event: "agy-session-start",
                        input: { conversationId: sid, cwd: repo, workspacePaths: [repo] },
                        envFlags: { callerCwd: repo, pluginRoot: ROOT },
                    },
                    { connectTimeoutMs: 1000, rpcTimeoutMs: 5000 },
                );
                assert.equal(startRes.ok, true, startRes.stderr);
                if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
                const preRes = await sendDaemonRpc(
                    socketPath,
                    {
                        id: idx * 2 + 2,
                        type: "hook",
                        event: "agy-pre-invocation",
                        input: {
                            conversationId: sid,
                            cwd: repo,
                            workspacePaths: [repo],
                            prompt: "Fix computeLedgerChecksum in src/checksum.js",
                        },
                        envFlags: { callerCwd: repo, pluginRoot: ROOT },
                    },
                    { connectTimeoutMs: 1000, rpcTimeoutMs: 10_000 },
                );
                assert.equal(preRes.ok, true, preRes.stderr);
                const parsed = JSON.parse(preRes.stdout || "{}");
                const msg = parsed?.injectSteps?.[0]?.systemMessage?.systemMessage || "";
                assert.match(
                    msg,
                    /computeLedgerChecksum/,
                    `Turn-0 must not drop to 0 B at delay=${delayMs}ms (got ${JSON.stringify(preRes.stdout)})`,
                );
            }
            assert.equal(
                spawnedWorkers.length,
                0,
                "clean pre-built repo must not fork refresh-worker.js on agy-session-start",
            );
        } finally {
            unsubscribe("child_process", onChild);
            await daemon.close();
        }
    });

    it("delivers Turn-0 via cold-spawned daemon without falling back to empty output", async (t) => {
        const { tmp, repo } = makeRepo(t);
        await buildGraph(repo, { quiet: true });
        const sockDir = join(tmp, "sock");
        mkdirSync(sockDir, { recursive: true });
        const socketPath = join(sockDir, "plexerd.sock");
        const fakeHome = join(tmp, "home");
        mkdirSync(join(fakeHome, ".cache", "plexer"), { recursive: true });
        // Seed a bogus global daemon token in HOME/.cache/plexer to verify Unix socket isolation.
        writeFileSync(join(fakeHome, ".cache", "plexer", "daemon.token"), "wrong-global-token\n");
        assert.equal(
            readDaemonTokenFast(socketPath, { HOME: fakeHome }),
            null,
            "Unix socket token lookup must not fall back to HOME/.cache/plexer/daemon.token",
        );

        const sid = `cold-spawn-${Date.now()}`;
        const hookEnv = {
            HOME: fakeHome,
            XDG_CACHE_HOME: join(fakeHome, ".cache"),
            PLEXER_DAEMON_SOCK: socketPath,
            PLEXER_NO_DAEMON: "0",
            PLEXER_DISABLE_HOOKS: "0",
            PLEXER_NO_AUTO_SHIM: "1",
        };
        try {
            const startOut = await runHookClient(
                "agy-session-start",
                { conversationId: sid, cwd: repo, workspacePaths: [repo] },
                hookEnv,
            );
            assert.equal(startOut.code, 0, startOut.stderr);
            await new Promise((r) => setTimeout(r, 60));
            const preOut = await runHookClient(
                "agy-pre-invocation",
                {
                    conversationId: sid,
                    cwd: repo,
                    workspacePaths: [repo],
                    prompt: "Fix computeLedgerChecksum in src/checksum.js",
                },
                hookEnv,
            );
            assert.equal(preOut.code, 0, preOut.stderr);
            const parsed = JSON.parse(preOut.stdout || "{}");
            assert.match(
                parsed?.injectSteps?.[0]?.systemMessage?.systemMessage || "",
                /computeLedgerChecksum/,
                `cold-spawned Turn-0 must emit note (got ${JSON.stringify(preOut.stdout)})`,
            );
        } finally {
            await sendDaemonRpc(
                socketPath,
                { id: 999, type: "shutdown" },
                { connectTimeoutMs: 200, rpcTimeoutMs: 500 },
            ).catch(() => null);
        }
    });

    it("retries token TOCTOU and falls back locally instead of dropping Turn-0 on unauthorized daemon replies", async (t) => {
        const { tmp, repo } = makeRepo(t);
        await buildGraph(repo, { quiet: true });
        const sockDir = join(tmp, "mock");
        mkdirSync(sockDir, { recursive: true });
        const sockPath = join(sockDir, "plexerd.sock");
        const tokPath = join(sockDir, "daemon.token");

        // 1. Transient unauthorized on first attempt (token written right after first check) -> retry succeeds.
        let calls = 0;
        const expectedMsg = "[plexer] recovered after token rotation";
        const server = createServer((conn) => {
            let buf = "";
            conn.on("data", (chunk) => {
                buf += chunk.toString("utf8");
                const nl = buf.indexOf("\n");
                if (nl === -1) return;
                const req = JSON.parse(buf.slice(0, nl));
                calls += 1;
                if (calls === 1 || req.token !== "fresh-secret-token") {
                    writeFileSync(tokPath, "fresh-secret-token\n", { mode: 0o600 });
                    conn.end(`${JSON.stringify({ id: req.id, ok: false, unauthorized: true })}\n`);
                    return;
                }
                const out = `${JSON.stringify({ injectSteps: [{ systemMessage: { systemMessage: expectedMsg } }] })}\n`;
                conn.end(`${JSON.stringify({ id: req.id, ok: true, exitCode: 0, stdout: out })}\n`);
            });
        });
        await new Promise((r) => server.listen(sockPath, r));
        try {
            const recovered = await runHookClient(
                "agy-pre-invocation",
                {
                    conversationId: `tok-retry-${Date.now()}`,
                    cwd: repo,
                    workspacePaths: [repo],
                    prompt: "Fix computeLedgerChecksum in src/checksum.js",
                },
                { PLEXER_DAEMON_SOCK: sockPath, PLEXER_NO_DAEMON: "0", PLEXER_DISABLE_HOOKS: "0" },
            );
            assert.equal(recovered.code, 0);
            assert.equal(calls, 2, "client must re-read daemon.token and retry once on unauthorized");
            assert.match(recovered.stdout, /recovered after token rotation/);
        } finally {
            await new Promise((r) => server.close(r));
            rmSync(sockPath, { force: true });
        }

        // 2. Persistent unauthorized on agy-pre-invocation -> falls back locally instead of printing {}.
        const denyServer = createServer((conn) => {
            conn.on("data", () => {
                conn.end(`${JSON.stringify({ id: 1, ok: false, unauthorized: true })}\n`);
            });
        });
        await new Promise((r) => denyServer.listen(sockPath, r));
        try {
            const fallback = await runHookClient(
                "agy-pre-invocation",
                {
                    conversationId: `tok-fallback-${Date.now()}`,
                    cwd: repo,
                    workspacePaths: [repo],
                    prompt: "Fix computeLedgerChecksum in src/checksum.js",
                },
                { PLEXER_DAEMON_SOCK: sockPath, PLEXER_NO_DAEMON: "0", PLEXER_DISABLE_HOOKS: "0" },
            );
            assert.equal(fallback.code, 0, fallback.stderr);
            const parsed = JSON.parse(fallback.stdout || "{}");
            assert.match(
                parsed?.injectSteps?.[0]?.systemMessage?.systemMessage || "",
                /computeLedgerChecksum/,
                "persistent unauthorized must fall back locally to deliver Turn-0",
            );
        } finally {
            await new Promise((r) => denyServer.close(r));
        }
    });

    it("treats in-flight refreshes as blocking only when repo is not already verified clean", () => {
        const repo = "/tmp/plexer-clean-vs-dirty-repo";
        const outDir = contextDirFor(repo);
        const rt = { isClean };
        const cleanDrift = { changed: [], added: [], removed: [] };
        const dirtyDrift = { changed: ["src/a.js"], added: [], removed: [] };

        // 1. Not in repoRefreshChains -> false
        assert.equal(hasActiveDirtyRefresh({ repoRefreshChains: new Map(), driftCache: new Map() }, rt, repo), false);

        // 2. In repoRefreshChains, watcher already verified clean -> false
        assert.equal(
            hasActiveDirtyRefresh(
                {
                    repoRefreshChains: new Map([[repo, Promise.resolve()]]),
                    driftCache: new Map(),
                    workspaceWatcher: { isRepoWatcherClean: () => true },
                },
                rt,
                repo,
            ),
            false,
        );

        // 3. In repoRefreshChains, watcher unavailable, fresh clean driftCache -> false
        assert.equal(
            hasActiveDirtyRefresh(
                {
                    repoRefreshChains: new Map([[repo, Promise.resolve()]]),
                    driftCache: new Map([[`${repo}::${outDir}`, { drift: cleanDrift, ts: Date.now() }]]),
                },
                rt,
                repo,
            ),
            false,
        );

        // 4. In repoRefreshChains, dirty or stale or missing driftCache -> true
        assert.equal(
            hasActiveDirtyRefresh(
                {
                    repoRefreshChains: new Map([[repo, Promise.resolve()]]),
                    driftCache: new Map([[`${repo}::${outDir}`, { drift: dirtyDrift, ts: Date.now() }]]),
                },
                rt,
                repo,
            ),
            true,
        );
        assert.equal(
            hasActiveDirtyRefresh(
                {
                    repoRefreshChains: new Map([[repo, Promise.resolve()]]),
                    driftCache: new Map([[`${repo}::${outDir}`, { drift: cleanDrift, ts: Date.now() - 10_000 }]]),
                },
                rt,
                repo,
            ),
            true,
        );
    });
});
