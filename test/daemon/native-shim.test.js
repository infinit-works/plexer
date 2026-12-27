import "../helpers/surface-helpers.js";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import net from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { runGlobalSetup } from "../../src/hosts/setup.js";
import { buildNativeShim, computeShimHash, detectCompiler, isShimFresh, resolveShimPath } from "../../src/util/shim.js";

const require = createRequire(import.meta.url);
const ipc = require("../../src/util/ipc.cjs");
const hookClientMod = require("../../bin/plexer-hook-client.cjs");

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, "..", "..");
const BIN_WRAPPER = join(REPO_ROOT, "bin", "plexer");
const BIN_NODE_CLI = join(REPO_ROOT, "bin", "plexer.js");
const HOOK_RUNNER = join(REPO_ROOT, "bin", "plexer-hook-run.sh");
const HOOK_CLIENT = join(REPO_ROOT, "bin", "plexer-hook-client.cjs");
const BUILD_SHIM_SCRIPT = join(REPO_ROOT, "scripts", "build-shim.js");

const IS_WIN = process.platform === "win32";
const HAS_CC = !IS_WIN && Boolean(detectCompiler());

function makeTempDir(prefix) {
    return mkdtempSync(join(tmpdir(), prefix));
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
        child.stdout.on("data", (d) => {
            stdout += d;
        });
        child.stderr.on("data", (d) => {
            stderr += d;
        });
        child.on("error", rejectProc);
        // A program may exit before it reads its input.
        child.stdin.on("error", (err) => {
            if (err.code !== "EPIPE") rejectProc(err);
        });
        child.on("close", (status, signal) => resolveProc({ status, signal, stdout, stderr }));
        if (opts.input !== undefined) child.stdin.end(opts.input);
        else child.stdin.end();
    });
}

async function startLiveDaemon(sockPath) {
    const child = spawn(process.execPath, [BIN_NODE_CLI, "_daemon"], {
        stdio: "ignore",
        env: ipc.buildCleanDaemonEnv(sockPath, { pkgRoot: REPO_ROOT }),
    });
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
        if (existsSync(sockPath)) {
            const pong = await ipc
                .sendRpc(sockPath, { id: 1, type: "ping" }, { connectTimeoutMs: 100, rpcTimeoutMs: 500 })
                .catch(() => null);
            if (pong?.ok) return child;
        }
        await new Promise((r) => setTimeout(r, 25));
    }
    try {
        child.kill("SIGKILL");
    } catch {
        /* ignore */
    }
    throw new Error(`plexerd failed to listen at ${sockPath}`);
}

async function stopLiveDaemon(child, sockPath) {
    await ipc
        .sendRpc(sockPath, { id: 99, type: "shutdown" }, { connectTimeoutMs: 100, rpcTimeoutMs: 300 })
        .catch(() => null);
    await new Promise((r) => setTimeout(r, 60));
    try {
        child.kill("SIGTERM");
    } catch {
        /* ignore */
    }
    await ipc.waitForSocketTeardown(sockPath, 500);
}

function startMockUnixServer(sockPath, handler) {
    return new Promise((resolveServer, rejectServer) => {
        const received = [];
        const server = net.createServer((conn) => {
            let buf = "";
            conn.on("data", (chunk) => {
                buf += chunk.toString("utf8");
                const nl = buf.indexOf("\n");
                if (nl === -1) return;
                const rawLine = buf.slice(0, nl);
                buf = buf.slice(nl + 1);
                let msg;
                try {
                    msg = JSON.parse(rawLine);
                } catch {
                    msg = { _raw: rawLine };
                }
                received.push(msg);
                const reply = handler(msg, conn);
                if (reply !== undefined) {
                    conn.end(`${JSON.stringify(reply)}\n`);
                }
            });
        });
        server.on("error", rejectServer);
        server.listen(sockPath, () => {
            resolveServer({
                server,
                received,
                close: () => new Promise((r) => server.close(() => r())),
            });
        });
    });
}

describe("C99 native shim (plexer-shim)", () => {
    it("handles unsupported platform and missing compiler gracefully without throwing", () => {
        const tmp = makeTempDir("plexer-shim-skip-");
        try {
            const winRes = buildNativeShim({ pkgRoot: REPO_ROOT, xdgCacheHome: tmp, platform: "win32" });
            assert.equal(winRes.ok, false);
            assert.equal(winRes.skipped, true);

            const noCcRes = buildNativeShim({
                pkgRoot: REPO_ROOT,
                xdgCacheHome: tmp,
                platform: "linux",
                env: { PATH: tmp },
            });
            assert.equal(noCcRes.ok, false);
            assert.equal(noCcRes.skipped, true);
        } finally {
            rmSync(tmp, { recursive: true, force: true });
        }
    });

    it("compiles cleanly with -Wall -Wextra -Werror, caches SHA-256 freshness, and matches codeStamp byte-for-byte", {
        skip: !HAS_CC,
    }, () => {
        const tmp = makeTempDir("plexer-shim-build-");
        try {
            const outPath = resolveShimPath({ xdgCacheHome: tmp });
            assert.equal(isShimFresh({ pkgRoot: REPO_ROOT, xdgCacheHome: tmp }), false);

            const first = buildNativeShim({ pkgRoot: REPO_ROOT, xdgCacheHome: tmp });
            assert.equal(first.ok, true, `build failed: ${first.reason}`);
            assert.equal(first.built, true);
            assert.equal(first.path, outPath);
            assert.equal(first.hash, computeShimHash(REPO_ROOT));
            assert.equal(isShimFresh({ pkgRoot: REPO_ROOT, xdgCacheHome: tmp }), true);

            const second = buildNativeShim({ pkgRoot: REPO_ROOT, xdgCacheHome: tmp });
            assert.equal(second.ok, true);
            assert.equal(second.built, false);
            assert.equal(second.fresh, true);

            // CLI build script works and reports fresh on second run
            const cliRun = spawnSync(process.execPath, [BUILD_SHIM_SCRIPT, "--out", outPath], { encoding: "utf8" });
            assert.equal(cliRun.status, 0);
            assert.match(cliRun.stdout, /fresh/);

            // Exact codeStamp parity on real repo root
            const nodeStamp = ipc.computeCodeStamp(REPO_ROOT);
            const shimStamp = spawnSync(outPath, ["--print-code-stamp", REPO_ROOT], { encoding: "utf8" });
            assert.equal(shimStamp.status, 0);
            assert.equal(
                shimStamp.stdout.trim(),
                nodeStamp,
                "shim codeStamp must match src/util/ipc.cjs byte-for-byte",
            );

            // Exact codeStamp parity on synthetic tree with nested dirs, symlinks, and varied sub-ms mtimes
            const syn = join(tmp, "syn-pkg");
            mkdirSync(join(syn, "bin"), { recursive: true });
            mkdirSync(join(syn, "src", "nested"), { recursive: true });
            writeFileSync(join(syn, "package.json"), JSON.stringify({ name: "syn", version: "9.8.7-rc.1" }), "utf8");
            writeFileSync(join(syn, "bin", "a.js"), "console.log(1);\n", "utf8");
            writeFileSync(join(syn, "src", "nested", "b.js"), "export const x = 42;\n", "utf8");
            symlinkSync(join(syn, "bin", "a.js"), join(syn, "src", "link.js"));
            utimesSync(join(syn, "src", "nested", "b.js"), 1730000123.456789, 1730000123.456789);

            const synNode = ipc.computeCodeStamp(syn);
            const synShim = spawnSync(outPath, ["--print-code-stamp", syn], { encoding: "utf8" });
            assert.equal(synShim.status, 0);
            assert.equal(synShim.stdout.trim(), synNode);
        } finally {
            rmSync(tmp, { recursive: true, force: true });
        }
    });

    it("handles fast version, disabled env flags (exit 127), and JSON UTF-16 surrogate unescaping", {
        skip: !HAS_CC,
    }, async () => {
        const tmp = makeTempDir("plexer-shim-cli-unit-");
        try {
            const built = buildNativeShim({ pkgRoot: REPO_ROOT, xdgCacheHome: tmp });
            assert.equal(built.ok, true);
            const shimBin = built.path;
            const pkgVer = JSON.parse(require("node:fs").readFileSync(join(REPO_ROOT, "package.json"), "utf8")).version;

            // Fast version checks
            const v1 = spawnSync(shimBin, ["version"], { encoding: "utf8" });
            assert.equal(v1.status, 0);
            assert.equal(v1.stdout, `plexer ${pkgVer}\n`);

            for (const flag of ["-v", "-V", "--version"]) {
                const vf = spawnSync(shimBin, [flag], { encoding: "utf8" });
                assert.equal(vf.status, 0);
                assert.equal(vf.stdout, `${pkgVer}\n`);
            }

            // Disabled environment flags -> exact stderr + exit 127
            for (const envPair of [{ PLEXER_DISABLED: "1" }]) {
                const dis = spawnSync(shimBin, ["version"], {
                    encoding: "utf8",
                    env: { ...process.env, ...envPair },
                });
                assert.equal(dis.status, 127);
                assert.equal(dis.stderr, "plexer: command not available in this environment\n");
            }

            // Unicode + surrogate pair + control char unescaping from daemon RPC response
            const sockPath = join(tmp, "mock-unicode.sock");
            const mock = await startMockUnixServer(sockPath, (msg) => ({
                id: msg.id,
                ok: true,
                exitCode: 0,
                version: msg.version,
                codeStamp: msg.codeStamp,
                stdout: 'rocket:\uD83D\uDE80 tab:\t quote:" slash:\\ bmp:\u00E9\n',
                stderr: "warn:\u2713\n",
            }));
            try {
                const res = await spawnAsync(shimBin, ["status"], {
                    env: {
                        ...process.env,
                        PLEXER_DAEMON_SOCK: sockPath,
                        PLEXER_NO_DAEMON: "",
                        PLEXER_DIR: "",
                        PLEXER_DISABLED: "",
                    },
                });
                assert.equal(res.status, 0);
                assert.equal(res.stdout, 'rocket:🚀 tab:\t quote:" slash:\\ bmp:é\n');
                assert.equal(res.stderr, "warn:✓\n");
                assert.equal(mock.received.length, 1);
                assert.equal(mock.received[0].type, "cli");
                assert.deepEqual(mock.received[0].argv, ["status"]);
            } finally {
                await mock.close();
            }
        } finally {
            rmSync(tmp, { recursive: true, force: true });
        }
    });

    it("runs CLI fast-path (status, read, batch --stdin) and hook RPC against a live plexerd daemon", {
        skip: !HAS_CC,
    }, async () => {
        const tmp = makeTempDir("plexer-shim-live-");
        const sockPath = join(tmp, "live.sock");
        const built = buildNativeShim({ pkgRoot: REPO_ROOT, xdgCacheHome: tmp });
        assert.equal(built.ok, true);
        const shimBin = built.path;

        // Build a tiny isolated project repo with a graph
        const proj = join(tmp, "proj");
        mkdirSync(join(proj, "src"), { recursive: true });
        writeFileSync(
            join(proj, "src", "hello.js"),
            "export function greet(name) {\n  return `hi ${name}`;\n}\n",
            "utf8",
        );
        const initBuild = spawnSync(process.execPath, [BIN_NODE_CLI, "build"], {
            cwd: proj,
            encoding: "utf8",
            env: { ...process.env, PLEXER_NO_DAEMON: "1" },
        });
        assert.equal(initBuild.status, 0, initBuild.stderr);

        const daemon = await startLiveDaemon(sockPath);
        try {
            const baseEnv = {
                ...process.env,
                XDG_CACHE_HOME: tmp,
                PLEXER_DAEMON_SOCK: sockPath,
                PLEXER_NO_DAEMON: "",
                PLEXER_DISABLED: "",
                PLEXER_DISABLE_HOOKS: "",
            };

            // 1. status via bin/plexer wrapper (uses cached shim) vs PLEXER_NO_SHIM=1 (Node)
            const stShim = spawnSync(BIN_WRAPPER, ["status"], { cwd: proj, encoding: "utf8", env: baseEnv });
            assert.equal(stShim.status, 0, stShim.stderr);
            const stNode = spawnSync(BIN_WRAPPER, ["status"], {
                cwd: proj,
                encoding: "utf8",
                env: { ...baseEnv, PLEXER_NO_SHIM: "1" },
            });
            assert.equal(stNode.status, 0, stNode.stderr);
            assert.equal(stShim.stdout, stNode.stdout);

            // 2. read via shim
            const rdShim = spawnSync(shimBin, ["read", "src/hello.js"], { cwd: proj, encoding: "utf8", env: baseEnv });
            assert.equal(rdShim.status, 0, rdShim.stderr);
            assert.match(rdShim.stdout, /export function greet/);

            // 3. batch --stdin via shim
            const batchIn = "read src/hello.js\nstatus\n";
            const btShim = spawnSync(shimBin, ["batch", "--stdin"], {
                cwd: proj,
                input: batchIn,
                encoding: "utf8",
                env: baseEnv,
            });
            assert.equal(btShim.status, 0, btShim.stderr);
            assert.match(btShim.stdout, /export function greet/);

            // 4. PLEXER_NO_DAEMON=1 falls back transparently to Node
            const ndRes = spawnSync(shimBin, ["read", "src/hello.js"], {
                cwd: proj,
                encoding: "utf8",
                env: { ...baseEnv, PLEXER_NO_DAEMON: "1" },
            });
            assert.equal(ndRes.status, 0, ndRes.stderr);
            assert.match(ndRes.stdout, /export function greet/);

            // 5. Live hook RPC parity via plexer-hook-run.sh (shim vs PLEXER_HOOK_NO_SHIM=1)
            const hookPayload = JSON.stringify({
                toolCall: { name: "list_dir", args: { DirectoryPath: proj } },
                workspacePaths: [proj],
            });
            const hkShim = spawnSync("sh", [HOOK_RUNNER, HOOK_CLIENT, "agy-pre-tool"], {
                cwd: proj,
                input: hookPayload,
                encoding: "utf8",
                env: baseEnv,
            });
            assert.equal(hkShim.status, 0, hkShim.stderr);
            const hkNode = spawnSync("sh", [HOOK_RUNNER, HOOK_CLIENT, "agy-pre-tool"], {
                cwd: proj,
                input: hookPayload,
                encoding: "utf8",
                env: { ...baseEnv, PLEXER_HOOK_NO_SHIM: "1", PLEXER_HOOK_NO_BUN: "1" },
            });
            assert.equal(hkNode.status, 0, hkNode.stderr);
            assert.deepEqual(JSON.parse(hkShim.stdout), JSON.parse(hkNode.stdout));
        } finally {
            await stopLiveDaemon(daemon, sockPath);
            rmSync(tmp, { recursive: true, force: true });
        }
    });

    it("preserves stdin losslessly on missing socket AND stale daemon fallback for both CLI and hook modes", {
        skip: !HAS_CC,
    }, async () => {
        const tmp = makeTempDir("plexer-shim-stdin-");
        try {
            const built = buildNativeShim({ pkgRoot: REPO_ROOT, xdgCacheHome: tmp });
            assert.equal(built.ok, true);
            const shimBin = built.path;

            const proj = join(tmp, "proj");
            mkdirSync(join(proj, "src"), { recursive: true });
            writeFileSync(join(proj, "src", "a.js"), "export const answer = 1337;\n", "utf8");
            const b = spawnSync(process.execPath, [BIN_NODE_CLI, "build"], {
                cwd: proj,
                encoding: "utf8",
                env: { ...process.env, PLEXER_NO_DAEMON: "1" },
            });
            assert.equal(b.status, 0);

            // 1. CLI batch --stdin when socket is missing -> falls back to Node with untouched stdin
            const missingCliSock = join(tmp, "cli-does-not-exist.sock");
            const cliMiss = spawnSync(shimBin, ["batch", "--stdin"], {
                cwd: proj,
                input: "read src/a.js\n",
                encoding: "utf8",
                env: {
                    ...process.env,
                    PLEXER_DAEMON_SOCK: missingCliSock,
                    PLEXER_NO_DAEMON: "",
                    PLEXER_DIR: "",
                    PLEXER_DISABLED: "",
                },
            });
            assert.equal(cliMiss.status, 0, cliMiss.stderr);
            assert.match(cliMiss.stdout, /export const answer = 1337/);
            // Clean up any daemon auto-spawned by bin/plexer.js during fallback
            await ipc
                .sendRpc(missingCliSock, { id: 99, type: "shutdown" }, { connectTimeoutMs: 60, rpcTimeoutMs: 200 })
                .catch(() => null);

            // 2. CLI batch --stdin when daemon reports stale -> rewinds stdin via unlinked mkstemp & execs Node
            const staleSock = join(tmp, "stale.sock");
            const staleMock = await startMockUnixServer(staleSock, (msg) => {
                if (msg.type === "shutdown") return { id: msg.id, ok: true };
                return { id: msg.id, ok: false, restartRequired: true, version: "0.0.0", codeStamp: "stale:0:0:0" };
            });
            try {
                const cliStale = await spawnAsync(shimBin, ["batch", "--stdin"], {
                    cwd: proj,
                    input: "read src/a.js\n",
                    env: {
                        ...process.env,
                        PLEXER_DAEMON_SOCK: staleSock,
                        PLEXER_NO_DAEMON: "",
                        PLEXER_DIR: "",
                        PLEXER_DISABLED: "",
                    },
                });
                assert.equal(cliStale.status, 0, cliStale.stderr);
                assert.match(cliStale.stdout, /export const answer = 1337/);
                assert.ok(staleMock.received.some((m) => m.type === "cli" && m.stdinText === "read src/a.js\n"));
            } finally {
                await staleMock.close();
            }

            // 3. Hook mode: missing socket on non-bypass event exits 125 BEFORE touching stdin
            const missingHookSock = join(tmp, "hook-does-not-exist.sock");
            const hkMiss = spawnSync(shimBin, ["--hook", "agy-pre-invocation", HOOK_CLIENT], {
                input: '{"hello":"world"}',
                encoding: "utf8",
                env: {
                    ...process.env,
                    PLEXER_DAEMON_SOCK: missingHookSock,
                    PLEXER_DISABLED: "",
                    PLEXER_DISABLE_HOOKS: "",
                    PLEXER_NO_DAEMON: "",
                },
            });
            assert.equal(hkMiss.status, 125);

            // 3b. Hook mode: non-watched pre-tool-use (`git status`) fast-bypasses without connecting to socket
            const hkBypass = spawnSync(shimBin, ["--hook", "pre-tool-use", HOOK_CLIENT], {
                input: JSON.stringify({ tool_name: "Bash", tool_input: { command: "git status" } }),
                encoding: "utf8",
                env: {
                    ...process.env,
                    PLEXER_DAEMON_SOCK: missingHookSock,
                    PLEXER_DISABLED: "",
                    PLEXER_DISABLE_HOOKS: "",
                    PLEXER_NO_DAEMON: "",
                },
            });
            assert.equal(hkBypass.status, 0);
            assert.equal(hkBypass.stdout.trim(), "{}");

            // 4. Hook mode: stale daemon rewinds stdin and execs fallback script which sees EXACT stdin
            const echoClient = join(tmp, "plexer-hook-client.cjs");
            writeFileSync(
                echoClient,
                'const fs = require("node:fs"); const raw = fs.readFileSync(0, "utf8"); process.stdout.write(JSON.stringify({ fallbackEvent: process.argv[2], raw }) + "\\n");\n',
                "utf8",
            );
            const staleHookSock = join(tmp, "stale-hook.sock");
            const staleHookMock = await startMockUnixServer(staleHookSock, (msg) => ({
                id: msg.id,
                ok: false,
                restartRequired: true,
                version: "0.0.0",
            }));
            try {
                const multilineInput = '{\n  "toolCall": {\n    "name": "read_file"\n  }\n}';
                const hkStale = await spawnAsync("sh", [HOOK_RUNNER, echoClient, "agy-post-tool"], {
                    input: multilineInput,
                    env: {
                        ...process.env,
                        XDG_CACHE_HOME: tmp,
                        PLEXER_DAEMON_SOCK: staleHookSock,
                        PLEXER_NO_DAEMON: "",
                    },
                });
                assert.equal(hkStale.status, 0, hkStale.stderr);
                const parsed = JSON.parse(hkStale.stdout);
                assert.equal(parsed.fallbackEvent, "agy-post-tool");
                assert.equal(parsed.raw, multilineInput, "fallback script must receive exact rewound stdin");
            } finally {
                await staleHookMock.close();
            }
        } finally {
            rmSync(tmp, { recursive: true, force: true });
        }
    });

    it("matches buildHookRequest envFlags parity and preserves 126/127 fail-open in plexer-hook-run.sh", {
        skip: !HAS_CC,
    }, async () => {
        const tmp = makeTempDir("plexer-shim-hook-env-");
        try {
            const built = buildNativeShim({ pkgRoot: REPO_ROOT, xdgCacheHome: tmp });
            assert.equal(built.ok, true);
            const shimBin = built.path;

            const sockPath = join(tmp, "hook-inspect.sock");
            const mock = await startMockUnixServer(sockPath, (msg) => ({
                id: msg.id,
                ok: true,
                version: msg.version,
                stdout: '{"decision":"allow"}\n',
            }));
            try {
                const envOverrides = {
                    ANTIGRAVITY_AGENT: "1",
                    PLEXER_NO_TERSE: "1",
                    PLEXER_EXEC_COMPRESS: "true",
                    PLEXER_EXEC_MAX_BYTES: "8192",
                    PLEXER_EXEC_CACHE_TTL_MS: "45000",
                    PLEXER_QUALITY_PROFILE: "strict",
                    PLEXER_SESSION_ID: "sess-parity-1",
                    CLAUDE_PROJECT_DIR: tmp,
                };
                const rawInput = '{\n  "tool_name": "Bash",\n  "tool_input": { "command": "git diff" }\n}';
                const res = await spawnAsync(shimBin, ["--hook", "pre-tool-use", HOOK_CLIENT], {
                    cwd: tmp,
                    input: rawInput,
                    env: {
                        ...process.env,
                        ...envOverrides,
                        PLEXER_DAEMON_SOCK: sockPath,
                        PLEXER_DISABLED: "",
                        PLEXER_DISABLE_HOOKS: "",
                        PLEXER_NO_DAEMON: "",
                        PLUGIN_ROOT: REPO_ROOT,
                    },
                });
                assert.equal(res.status, 0, res.stderr);
                assert.equal(mock.received.length, 1);

                const got = mock.received[0];
                const prevCwd = process.cwd();
                process.chdir(tmp);
                let expected;
                try {
                    expected = hookClientMod.buildHookRequest({
                        event: "pre-tool-use",
                        parsedInput: JSON.parse(rawInput),
                        version: got.version,
                        pkgRoot: REPO_ROOT,
                        env: {
                            ...process.env,
                            ...envOverrides,
                            PLEXER_DISABLED: "",
                            PLEXER_DISABLE_HOOKS: "",
                            PLUGIN_ROOT: REPO_ROOT,
                        },
                    });
                } finally {
                    process.chdir(prevCwd);
                }
                // Strip undefined keys from JS object just as JSON.stringify does
                assert.deepEqual(got, JSON.parse(JSON.stringify(expected)));
            } finally {
                await mock.close();
            }

            // Fail-open 126/127 when shim hits stale daemon AND fallback node binary is broken/non-executable
            const badNode = join(tmp, "non-exec-node");
            writeFileSync(badNode, "#!/bin/sh\nexit 0\n", "utf8");
            chmodSync(badNode, 0o644);
            const staleSock = join(tmp, "stale-126.sock");
            const staleServer = await startMockUnixServer(staleSock, (msg) => ({
                id: msg.id,
                ok: false,
                restartRequired: true,
            }));
            try {
                const failOpen = await spawnAsync("sh", [HOOK_RUNNER, HOOK_CLIENT, "agy-pre-tool"], {
                    input: "{}",
                    env: {
                        ...process.env,
                        XDG_CACHE_HOME: tmp,
                        PLEXER_DAEMON_SOCK: staleSock,
                        AGENT_HOOK_NODE: badNode,
                        PLEXER_NO_DAEMON: "",
                        PLEXER_DISABLED: "",
                        PLEXER_DISABLE_HOOKS: "",
                    },
                });
                assert.equal(failOpen.status, 0);
                assert.deepEqual(JSON.parse(failOpen.stdout), { decision: "allow" });
                assert.match(failOpen.stderr, /failing open/);
            } finally {
                await staleServer.close();
            }

            // runGlobalSetup best-effort shim hook builds into isolated home
            const fakeHome = join(tmp, "fake-home");
            mkdirSync(fakeHome, { recursive: true });
            const setupRes = runGlobalSetup({
                home: fakeHome,
                binDir: join(fakeHome, ".local", "bin"),
                bin: true,
                skills: false,
                hooks: false,
                mcp: false,
                pkgRoot: REPO_ROOT,
            });
            assert.ok(setupRes.shim?.ok, "runGlobalSetup should build native shim when compiler is present");
            assert.equal(existsSync(setupRes.shim.path), true);
        } finally {
            rmSync(tmp, { recursive: true, force: true });
        }
    });
});
