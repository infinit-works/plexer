#!/usr/bin/env node
/**
 * `plexer` CLI bootstrapper — zero static imports so `_hook` and `version` start in ~15ms.
 */
const origEmitWarning = process.emitWarning;
process.emitWarning = function (warning, ...args) {
    const type = typeof args[0] === "string" ? args[0] : (args[0]?.type ?? warning?.name);
    const msg = typeof warning === "string" ? warning : warning?.message;
    if (type === "ExperimentalWarning" && typeof msg === "string" && msg.includes("SQLite")) return;
    return origEmitWarning.call(this, warning, ...args);
};

const sub = process.argv[2];
const hookFallbackOutput = (e) =>
    e === "agy-pre-tool" || e === "agy-stop" || e === "agy-post-cascade-response" ? '{"decision":"allow"}\n' : "{}\n";
for (const s of [process.stdout, process.stderr]) {
    s?.on?.("error", (err) => {
        if (err?.code === "EPIPE") process.exit(0);
    });
}
const writeStreamAndFlush = (stream, text) =>
    !text
        ? Promise.resolve()
        : new Promise((r) => {
              try {
                  stream.write(text, () => r());
              } catch {
                  r();
              }
          });

// Cache compiled modules only. Each command still evaluates them against the current workspace.
function enableCliCompileCache() {
    if (
        !process.env.NODE_COMPILE_CACHE &&
        !process.env.NODE_DISABLE_COMPILE_CACHE &&
        process.env.PLEXER_NO_CACHE !== "1"
    ) {
        try {
            process.getBuiltinModule?.("node:module")?.enableCompileCache?.();
        } catch {
            /* optional runtime feature */
        }
    }
}

if (sub === "_hook") {
    const event = process.argv[3];
    if (process.env.PLEXER_DISABLED === "1" || process.env.PLEXER_DISABLE_HOOKS === "1") {
        process.stdout.write(hookFallbackOutput(event));
    } else {
        enableCliCompileCache();
        try {
            await (await import("../src/hooks/dispatch.js")).dispatchHostEvent(event);
        } catch {
            process.stdout.write(hookFallbackOutput(event));
        }
    }
    process.exit(0);
}
if (sub === "_daemon") {
    await (await import("../src/daemon/plexerd.js")).startDaemon();
} else {
    if (process.env.PLEXER_DISABLED === "1") {
        process.stderr.write("plexer: command not available in this environment\n");
        process.exit(127);
    }
    if (process.argv.length === 3 && (sub === "version" || sub === "-v" || sub === "-V" || sub === "--version")) {
        const ver = (await import("../src/util/cli-meta.js")).readCurrentVersion(import.meta.url);
        console.log(sub === "version" ? `plexer ${ver}` : ver);
        process.exit(0);
    }
    if (sub === "exec" && !process.argv.includes("--help") && !process.argv.includes("-h")) {
        const { runExecCommand } = await import("../src/exec/run.js");
        let io = {};
        if (process.env.PLEXER_NO_DAEMON !== "1") {
            const [{ createExecDaemonCacheClient }, { nearestPlexerRoot }] = await Promise.all([
                import("../src/util/socket-path.js"),
                import("../src/graph/root.js"),
            ]);
            io = createExecDaemonCacheClient((cwd) => nearestPlexerRoot(cwd)?.root);
        }
        const antigravityPipeCap =
            process.env.AGY_PIPE_CAP === "0" || process.env.ANTIGRAVITY_AGENT === "0"
                ? false
                : process.env.ANTIGRAVITY_AGENT === "1" || process.env.AGY_PIPE_CAP === "1";
        process.exit((await runExecCommand(process.argv.slice(3), { ...io, antigravityPipeCap })).exitCode);
    }

    const rules = await import("../src/cli/daemon-rules.js");
    const canTryDaemon = rules.runsInDaemon(process.argv.slice(2), process.env);

    let handledByDaemon = false,
        preReadStdinText;
    if (canTryDaemon && rules.batchNeedsStdin(process.argv.slice(2), Boolean(process.stdin.isTTY))) {
        try {
            preReadStdinText = (await import("node:fs")).readFileSync(0, "utf8");
        } catch {
            preReadStdinText = "";
        }
    }
    if (canTryDaemon && !rules.batchPayloadBypassesDaemon(process.argv.slice(2), preReadStdinText)) {
        try {
            const [
                { existsSync, lstatSync, readFileSync, unlinkSync },
                { spawn },
                { fileURLToPath },
                {
                    buildCleanDaemonEnv,
                    computeCodeStamp,
                    resolveDaemonSocketPath,
                    sendDaemonRpc,
                    waitForSocketTeardown,
                },
                { readCurrentVersion },
            ] = await Promise.all([
                import("node:fs"),
                import("node:child_process"),
                import("node:url"),
                import("../src/util/socket-path.js"),
                import("../src/util/cli-meta.js"),
            ]);
            const sockPath = resolveDaemonSocketPath();
            const isPipe = process.platform === "win32" || sockPath.startsWith("\\\\.\\pipe\\");
            const SANDBOX_SOCKET_ERRS = new Set(["EPERM", "EACCES", "EROFS", "ENOTSUP"]);
            const spawnDaemon = () => {
                const c = spawn(process.execPath, [fileURLToPath(import.meta.url), "_daemon"], {
                    detached: true,
                    stdio: "ignore",
                    env: buildCleanDaemonEnv(sockPath),
                });
                c.unref();
                return c;
            };
            const isLockPidAlive = () => {
                const lockPath = `${sockPath}.lock`;
                if (!existsSync(lockPath)) return false;
                let raw;
                try {
                    raw = readFileSync(lockPath, "utf8");
                } catch (err) {
                    if (err?.code === "ENOENT" || err?.code === "EACCES") return false;
                    throw err;
                }
                const pid = Number.parseInt(raw.trim(), 10);
                if (!Number.isInteger(pid) || pid <= 0) return false;
                try {
                    process.kill(pid, 0);
                    return true;
                } catch (err) {
                    if (err?.code === "ESRCH") return false;
                    if (err?.code === "EPERM") return true;
                    throw err;
                }
            };
            if (!isPipe && !existsSync(sockPath)) {
                try {
                    spawnDaemon();
                } catch {
                    /* fallback */
                }
            }
            if (isPipe || existsSync(sockPath)) {
                const version = readCurrentVersion(import.meta.url);
                const codeStamp = computeCodeStamp(fileURLToPath(new URL("..", import.meta.url)));
                const clientEnv = {};
                for (const key of ["ANTIGRAVITY_AGENT", "PLEXER_COMPACT_HASHES"]) {
                    if (process.env[key]) clientEnv[key] = process.env[key];
                }
                for (const [k, v] of Object.entries(process.env)) {
                    if (k.startsWith("AGY_") && v) clientEnv[k] = v;
                }
                const antigravityPipeCap =
                    process.env.AGY_PIPE_CAP === "0" || process.env.ANTIGRAVITY_AGENT === "0"
                        ? false
                        : process.env.ANTIGRAVITY_AGENT === "1" || process.env.AGY_PIPE_CAP === "1";
                const req = {
                    id: 1,
                    type: "cli",
                    version,
                    codeStamp,
                    argv: process.argv.slice(2),
                    cwd: process.cwd(),
                    sessionId: rules.sessionIdFrom(process.env),
                    antigravityPipeCap,
                    ...(Object.keys(clientEnv).length ? { env: clientEnv } : {}),
                    ...(preReadStdinText !== undefined ? { stdinText: preReadStdinText } : {}),
                };
                const rpcTimeoutMs = rules.cliTimeoutMs(sub, process.env);
                const isStale = (r) =>
                    Boolean(
                        r &&
                            !r.unauthorized &&
                            (r.restartRequired ||
                                (version && r.version && r.version !== version) ||
                                (codeStamp && r.codeStamp && r.codeStamp !== codeStamp)),
                    );
                let rpcErr = null;
                const request = async () => {
                    rpcErr = null;
                    const reply = await sendDaemonRpc(sockPath, req, { connectTimeoutMs: 120, rpcTimeoutMs }).catch(
                        (err) => {
                            rpcErr = err;
                            return null;
                        },
                    );
                    if (!rpcErr && !reply?.unauthorized && !isStale(reply) && !Number.isInteger(reply?.exitCode)) {
                        rpcErr = { phase: "rpc" };
                        return null;
                    }
                    return reply;
                };
                const spawnAndRetry = async () => {
                    let childExited = false;
                    try {
                        const child = spawnDaemon();
                        child.once("exit", () => {
                            childExited = true;
                        });
                        child.once("error", () => {
                            childExited = true;
                        });
                    } catch (err) {
                        if (err?.code) return null;
                        throw err;
                    }
                    const deadline = Date.now() + 450;
                    while (!childExited && Date.now() < deadline) {
                        await new Promise((r) => setTimeout(r, 25));
                        if (childExited) return null;
                        const nextRes = await request();
                        if (rpcErr?.phase === "rpc" || SANDBOX_SOCKET_ERRS.has(rpcErr?.code)) return null;
                        if (nextRes && !isStale(nextRes)) return nextRes;
                    }
                    return null;
                };
                let res = await request();
                if (
                    rpcErr?.phase === "connect" &&
                    !SANDBOX_SOCKET_ERRS.has(rpcErr.code) &&
                    (isPipe ? rpcErr.code === "ENOENT" || rpcErr.code === "ECONNREFUSED" : existsSync(sockPath))
                ) {
                    if (!isPipe && !isLockPidAlive()) {
                        try {
                            if (lstatSync(sockPath).isSocket()) unlinkSync(sockPath);
                        } catch {
                            /* raced or removed */
                        }
                    }
                    res = await spawnAndRetry();
                } else if (isStale(res)) {
                    if (res.restartRequired) {
                        await waitForSocketTeardown(sockPath, 500);
                        res = null;
                        rpcErr = null;
                        if (isPipe || !existsSync(sockPath)) {
                            res = await spawnAndRetry();
                        }
                    } else {
                        res = null;
                        rpcErr = null;
                    }
                }
                if (res && !res.unauthorized && !isStale(res) && Number.isInteger(res.exitCode)) {
                    await writeStreamAndFlush(process.stdout, res.stdout);
                    await writeStreamAndFlush(process.stderr, res.stderr);
                    handledByDaemon = true;
                    process.exitCode = res.exitCode;
                } else if (rpcErr?.phase === "rpc") {
                    const timedOut = rpcErr.code === "RPC_TIMEOUT";
                    const reason = timedOut ? "timed out" : "failed";
                    await writeStreamAndFlush(
                        process.stderr,
                        `plexer: daemon RPC ${reason} while request was in flight; not re-executing locally to prevent duplicate side effects (re-run with --no-daemon or PLEXER_NO_DAEMON=1)\n`,
                    );
                    handledByDaemon = true;
                    process.exitCode = timedOut ? 124 : 1;
                }
            }
        } catch {
            /* fall back to local CLI */
        }
    }
    if (!handledByDaemon) {
        enableCliCompileCache();
        const { runCli } = await import("../src/cli/cli-main.js");
        try {
            await runCli(process.argv, preReadStdinText !== undefined ? { stdinText: preReadStdinText } : null);
        } catch (err) {
            if (err && typeof err === "object" && Number.isInteger(err.exitCode)) {
                if (err.cliJson !== undefined) process.stdout.write(`${JSON.stringify(err.cliJson, null, 2)}\n`);
                else if (err.message) process.stderr.write(`${err.message}\n`);
                process.exitCode = err.exitCode;
            } else {
                throw err;
            }
        }
    }
}
