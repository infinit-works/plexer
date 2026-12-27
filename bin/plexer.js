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
const resolveEnvSessionId = (env = process.env) =>
    env.PLEXER_SESSION_ID ||
    env.ANTIGRAVITY_CONVERSATION_ID ||
    env.CLAUDE_CODE_SESSION_ID ||
    env.CLAUDE_SESSION_ID ||
    env.CODEX_THREAD_ID ||
    env.CODEX_SESSION_ID ||
    env.CURSOR_TRACE_ID ||
    null;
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

const BATCH_DAEMON_BYPASS_SUBS = new Set(["patch", "edit", "rename", "move", "refactor", "test", "health"]);
const BATCH_VALUE_FLAGS = new Set([
    "--max-bytes",
    "--max-lines",
    "--session",
    "--dir",
    "--read",
    "--view",
    "--grep",
    "--callers",
    "--blast",
    "--files",
]);
const BATCH_FLAG_OP_FLAGS = new Set(["--read", "--view", "--grep", "--callers", "--blast", "--files"]);

function isBatchFlagEquals(tok, set) {
    const eq = tok.indexOf("=");
    return eq > 0 && set.has(tok.slice(0, eq));
}

function isMutatingHealthArgs(argv) {
    let verb = null,
        stateless = false;
    for (let i = 3; i < argv.length; i++) {
        const tok = argv[i];
        if (tok === "--") break;
        if (tok === "--apply" || tok === "--import" || tok.startsWith("--import=") || tok === "--save") return true;
        if (tok === "--stateless" || tok === "--no-save") stateless = true;
        if (!verb && !tok.startsWith("-")) verb = tok;
    }
    if (stateless || verb === "trend" || verb === "next") return false;
    return true;
}

function batchSegmentBypassesDaemon(raw) {
    if (typeof raw !== "string") return false;
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith("#")) return false;
    const parts = trimmed.split(/\s+/);
    const first = parts[0] === "plexer" ? parts[1] : parts[0];
    if (!first) return false;
    const colonIdx = first.indexOf(":");
    const op = colonIdx > 0 ? first.slice(0, colonIdx) : first;
    return BATCH_DAEMON_BYPASS_SUBS.has(op);
}

function batchCommandLineBypassesDaemon(raw) {
    if (typeof raw !== "string" || !raw) return false;
    let segStart = 0;
    let segBlank = true;
    let quote = null;
    for (let i = 0; i < raw.length; ) {
        const ch = raw[i];
        if (quote) {
            if (quote === '"' && ch === "\\" && i + 1 < raw.length) {
                i += 2;
                continue;
            }
            if (ch === quote) quote = null;
            i++;
            continue;
        }
        if (ch === "'" || ch === '"') {
            quote = ch;
            segBlank = false;
            i++;
            continue;
        }
        if (ch === "\\" && i + 1 < raw.length) {
            segBlank = false;
            i += 2;
            continue;
        }
        if (ch === "#" && segBlank) {
            while (i < raw.length && raw[i] !== "\n") i++;
            if (i < raw.length) i++;
            segStart = i;
            segBlank = true;
            continue;
        }
        if (ch === "\r" || ch === "\n") {
            if (batchSegmentBypassesDaemon(raw.slice(segStart, i))) return true;
            i++;
            segStart = i;
            segBlank = true;
            continue;
        }
        if (ch === ";" && raw[i + 1] === ";") {
            if (batchSegmentBypassesDaemon(raw.slice(segStart, i))) return true;
            i += 2;
            segStart = i;
            segBlank = true;
            continue;
        }
        if (!/\s/.test(ch)) segBlank = false;
        i++;
    }
    return segStart < raw.length && batchSegmentBypassesDaemon(raw.slice(segStart));
}

function batchJsonValueBypassesDaemon(val, expectCmd = false) {
    if (typeof val === "string") return expectCmd && batchCommandLineBypassesDaemon(val);
    if (Array.isArray(val)) return val.some((el) => batchJsonValueBypassesDaemon(el, true));
    if (val && typeof val === "object") {
        for (const [k, v] of Object.entries(val)) {
            if (batchJsonValueBypassesDaemon(v, k === "cmd" || k === "op" || k === "command" || k === "tool"))
                return true;
        }
    }
    return false;
}

function batchTextPayloadBypassesDaemon(raw) {
    if (typeof raw !== "string") return false;
    const trimmed = raw.trim();
    if (!trimmed) return false;
    if (
        !trimmed.includes(" ") &&
        !trimmed.includes("\n") &&
        !trimmed.startsWith("{") &&
        !trimmed.startsWith("[") &&
        /^[A-Za-z0-9_-]+=*$/.test(trimmed)
    ) {
        try {
            const decoded = Buffer.from(trimmed, "base64url").toString("utf8").trim();
            if (decoded.startsWith("{") || decoded.startsWith("[")) {
                const parsed = JSON.parse(decoded);
                if (parsed && typeof parsed === "object" && batchJsonValueBypassesDaemon(parsed)) return true;
            }
        } catch {
            /* not a base64url JSON payload */
        }
    }
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
        try {
            if (batchJsonValueBypassesDaemon(JSON.parse(trimmed))) return true;
            return false;
        } catch {
            if (
                /"(?:cmd|op|command|tool)"\s*:\s*"(?:[^"]*;;)?\s*(?:plexer\s+)?(?:patch|edit|rename|move|refactor|test|health)(?:[^A-Za-z0-9_]|$)/.test(
                    trimmed,
                )
            )
                return true;
            return batchCommandLineBypassesDaemon(trimmed);
        }
    }
    return batchCommandLineBypassesDaemon(raw);
}

function batchPayloadBypassesDaemon(argv, stdinText) {
    const rest = argv.slice(3);
    let afterDd = false;
    for (let i = 0; i < rest.length; i++) {
        const tok = rest[i];
        if (!afterDd) {
            if (tok === "--") {
                afterDd = true;
                continue;
            }
            if (BATCH_VALUE_FLAGS.has(tok)) {
                i++;
                continue;
            }
            if (isBatchFlagEquals(tok, BATCH_VALUE_FLAGS)) continue;
            if (tok.startsWith("-")) continue;
        }
        if (batchTextPayloadBypassesDaemon(tok)) return true;
    }
    if (typeof stdinText === "string" && batchTextPayloadBypassesDaemon(stdinText)) return true;
    return false;
}

function resolveCliRpcTimeoutMs(sub) {
    const custom = Number(process.env.PLEXER_CLI_RPC_TIMEOUT_MS);
    if (Number.isFinite(custom) && custom >= 50 && custom <= 120000) return Math.floor(custom);
    if (sub === "batch" || sub === "_batch") return 60000;
    return sub === "health" || sub === "diag" ? 30000 : 15000;
}

function batchNeedsStdin(argv) {
    const rest = argv.slice(3);
    let hasPositional = false,
        explicitStdin = false;
    for (let i = 0; i < rest.length; i++) {
        const tok = rest[i];
        if (tok === "--") {
            if (i + 1 < rest.length) hasPositional = true;
            break;
        }
        if (tok === "--stdin") {
            explicitStdin = true;
            continue;
        }
        if (BATCH_FLAG_OP_FLAGS.has(tok)) {
            hasPositional = true;
            i++;
            continue;
        }
        if (isBatchFlagEquals(tok, BATCH_FLAG_OP_FLAGS)) {
            hasPositional = true;
            continue;
        }
        if (BATCH_VALUE_FLAGS.has(tok)) {
            i++;
            continue;
        }
        if (isBatchFlagEquals(tok, BATCH_VALUE_FLAGS)) continue;
        if (tok.startsWith("-")) continue;
        hasPositional = true;
    }
    return explicitStdin || (!hasPositional && !process.stdin.isTTY);
}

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
        process.exit((await runExecCommand(process.argv.slice(3), io)).exitCode);
    }

    const READ_FAST_SUBCOMMANDS = new Set([
        "read",
        "view",
        "explore",
        "callers",
        "callees",
        "impact",
        "grep",
        "map",
        "tree",
        "ls",
        "files",
        "overview",
        "blast",
        "diff",
        "batch",
        "_batch",
        "status",
        "check",
        "health",
        "diag",
    ]);
    const isMutatingHealth = sub === "health" && isMutatingHealthArgs(process.argv);
    const hasDirArg = (() => {
        for (let i = 2; i < process.argv.length; i++) {
            const a = process.argv[i];
            if (a === "--") break;
            if (a === "--dir" || a.startsWith("--dir=")) return true;
        }
        return false;
    })();
    const canTryDaemon =
        READ_FAST_SUBCOMMANDS.has(sub) &&
        !isMutatingHealth &&
        process.env.PLEXER_NO_DAEMON !== "1" &&
        !process.env.PLEXER_DIR &&
        !hasDirArg &&
        !process.argv.includes("--no-daemon") &&
        !process.argv.includes("--help") &&
        !process.argv.includes("-h");

    let handledByDaemon = false,
        preReadStdinText;
    const isBatchSub = sub === "batch" || sub === "_batch";
    if (canTryDaemon && isBatchSub && batchNeedsStdin(process.argv)) {
        try {
            preReadStdinText = (await import("node:fs")).readFileSync(0, "utf8");
        } catch {
            preReadStdinText = "";
        }
    }
    const bypassDaemonForBatch = isBatchSub && batchPayloadBypassesDaemon(process.argv, preReadStdinText);
    if (canTryDaemon && !bypassDaemonForBatch) {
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
                const req = {
                    id: 1,
                    type: "cli",
                    version,
                    codeStamp,
                    argv: process.argv.slice(2),
                    cwd: process.cwd(),
                    sessionId: resolveEnvSessionId(),
                    ...(preReadStdinText !== undefined ? { stdinText: preReadStdinText } : {}),
                };
                const rpcTimeoutMs = resolveCliRpcTimeoutMs(sub);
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
