#!/usr/bin/env node
"use strict";
/**
 * Zero-dependency thin CJS hook client for all Plexer-integrated coding hosts.
 * Connects to hot `plexerd` over a Unix socket / named pipe (auto-spawning only on
 * connect miss) and falls back to `bin/plexer.js _hook <event>` with remaining budget.
 */
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const rules = require("../src/hooks/client-rules.cjs");

let childProcMod = null;
let ipcMod = null;
const getChildProc = () => (childProcMod ??= require("node:child_process"));
const getIpc = () => (ipcMod ??= require("../src/util/ipc.cjs"));
const IS_BUN = Boolean(process.versions?.bun && typeof Bun !== "undefined" && typeof Bun.connect === "function");
const resolveNodeRuntime = () => (IS_BUN ? process.env.PLEXER_NODE_BIN || "node" : process.execPath);
const MAX_RPC_RESPONSE_BYTES = 16 * 1024 * 1024;
/** The usual path, without loading `ipc.cjs`, which costs Bun time. */
function resolveSocketPathFast(env = process.env) {
    const given = env.PLEXER_DAEMON_SOCK?.trim();
    if (given) return given;
    const usual = process.platform !== "win32" && !env.XDG_RUNTIME_DIR && env.HOME;
    const file = usual && path.join(usual, ".cache", "plexer", "daemon.sock");
    return file && Buffer.byteLength(file) <= 100 ? file : getIpc().resolveSocketPath(env);
}

function sendRpcFastBun(sockPath, reqObj, opts = {}) {
    if (!IS_BUN || process.platform === "win32" || sockPath.startsWith("\\\\.\\pipe\\")) {
        return getIpc().sendRpc(sockPath, reqObj, opts);
    }
    const connectTimeoutMs = Math.max(10, Number(opts.connectTimeoutMs) || 120);
    const rpcTimeoutMs = Math.max(50, Number(opts.rpcTimeoutMs) || 7500);
    const payload = Buffer.from(`${JSON.stringify(reqObj)}\n`, "utf8");
    return new Promise((resolve, reject) => {
        let settled = false,
            connected = false,
            writeOffset = 0,
            buf = "",
            sockRef = null,
            rpcTimer = null;
        const finishErr = (err, phase) => {
            if (settled) return;
            settled = true;
            clearTimeout(connectTimer);
            if (rpcTimer) clearTimeout(rpcTimer);
            try {
                sockRef?.end?.();
            } catch {
                /* ignore */
            }
            if (err && typeof err === "object" && !err.phase) err.phase = phase;
            reject(err);
        };
        const flushPayload = (socket) => {
            while (!settled && writeOffset < payload.length) {
                let written;
                try {
                    written = socket.write(writeOffset === 0 ? payload : payload.subarray(writeOffset));
                } catch (err) {
                    finishErr(err, "rpc");
                    return;
                }
                if (typeof written !== "number" || written <= 0) break;
                writeOffset += written;
            }
        };
        const connectTimer = setTimeout(() => {
            if (!settled && !connected)
                finishErr(Object.assign(new Error("connect timeout"), { code: "CONNECT_TIMEOUT" }), "connect");
        }, connectTimeoutMs);
        Bun.connect({
            unix: sockPath,
            socket: {
                open(socket) {
                    sockRef = socket;
                    connected = true;
                    clearTimeout(connectTimer);
                    rpcTimer = setTimeout(() => {
                        if (!settled)
                            finishErr(Object.assign(new Error("rpc timeout"), { code: "RPC_TIMEOUT" }), "rpc");
                    }, rpcTimeoutMs);
                    flushPayload(socket);
                },
                drain(socket) {
                    flushPayload(socket);
                },
                data(socket, chunk) {
                    if (settled) return;
                    buf += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
                    if (buf.length > MAX_RPC_RESPONSE_BYTES) {
                        finishErr(
                            Object.assign(new Error("rpc response too large"), { code: "ERR_RESPONSE_TOO_LARGE" }),
                            "rpc",
                        );
                        return;
                    }
                    const nl = buf.indexOf("\n");
                    if (nl === -1) return;
                    let parsed;
                    try {
                        parsed = JSON.parse(buf.slice(0, nl));
                    } catch (err) {
                        finishErr(err, "rpc");
                        return;
                    }
                    settled = true;
                    clearTimeout(connectTimer);
                    if (rpcTimer) clearTimeout(rpcTimer);
                    try {
                        socket.end();
                    } catch {
                        /* ignore */
                    }
                    resolve(parsed);
                },
                error(_s, err) {
                    finishErr(err || new Error("socket error"), connected ? "rpc" : "connect");
                },
                connectError(_s, err) {
                    finishErr(err || Object.assign(new Error("connect error"), { code: "ENOENT" }), "connect");
                },
                close() {
                    if (!settled)
                        finishErr(
                            Object.assign(new Error("socket closed before response"), { code: "ECONNRESET" }),
                            connected ? "rpc" : "connect",
                        );
                },
            },
        }).catch((err) => finishErr(err, connected ? "rpc" : "connect"));
    });
}

const SANDBOX_SOCKET_ERRS = new Set(["EPERM", "EACCES", "EROFS", "ENOTSUP"]);
const isConnectMiss = (err) =>
    Boolean(
        err &&
            !SANDBOX_SOCKET_ERRS.has(err.code) &&
            (err.phase === "connect" ||
                err.code === "ENOENT" ||
                err.code === "ECONNREFUSED" ||
                err.code === "CONNECT_TIMEOUT"),
    );
const isSocketGoneOrPipe = (p) => process.platform === "win32" || p.startsWith("\\\\.\\pipe\\") || !fs.existsSync(p);

function writeAll(str) {
    const buf = Buffer.from(str, "utf8");
    for (let off = 0; off < buf.length; ) {
        try {
            off += fs.writeSync(1, buf, off, buf.length - off);
        } catch (err) {
            if (err?.code === "EAGAIN") continue;
            break;
        }
    }
}

function readRawStdin() {
    if (process.env.PLEXER_TEST_STDIN !== undefined) return process.env.PLEXER_TEST_STDIN;
    try {
        return fs.readFileSync(0, "utf8");
    } catch {
        return "";
    }
}

function runDirectFallback({ event, rawStdin, pkgRoot, fallbackOut, timeoutMs }) {
    if (timeoutMs !== undefined && timeoutMs < 200) {
        writeAll(fallbackOut);
        return;
    }
    try {
        const out = getChildProc().execFileSync(
            resolveNodeRuntime(),
            [path.join(__dirname, "plexer.js"), "_hook", event],
            {
                input: rawStdin,
                encoding: "utf8",
                timeout: timeoutMs,
                env: { ...process.env, PLUGIN_ROOT: process.env.PLUGIN_ROOT || pkgRoot },
            },
        );
        writeAll(out || fallbackOut);
    } catch {
        writeAll(fallbackOut);
    }
}

function readPkgVersion(pkgRoot) {
    try {
        return /"version"\s*:\s*"([^"]+)"/.exec(fs.readFileSync(path.join(pkgRoot, "package.json"), "utf8"))?.[1] || "";
    } catch {
        return "";
    }
}

/** Spawn detached `plexerd` via `ipc.buildCleanDaemonEnv` (strips `PLEXER_SESSION_ID`, `ANTIGRAVITY_CONVERSATION_ID`, `ANTIGRAVITY_SIDECAR_WEB_PORT`, `ANTIGRAVITY_AGENT`). */
function spawnDaemonProcess(pkgRoot, sockPath) {
    const child = getChildProc().spawn(resolveNodeRuntime(), [path.join(__dirname, "plexer.js"), "_daemon"], {
        detached: true,
        stdio: "ignore",
        env: getIpc().buildCleanDaemonEnv(sockPath, { pkgRoot }),
    });
    child.unref();
    return child;
}

function readDaemonTokenFast(sockPath, env = process.env) {
    const isPipe = process.platform === "win32" || String(sockPath || "").startsWith("\\\\.\\pipe\\");
    const candidates = [];
    if (!isPipe && sockPath) {
        candidates.push(path.join(path.dirname(sockPath), "daemon.token"));
    } else {
        if (env.XDG_CACHE_HOME?.trim()) candidates.push(path.join(env.XDG_CACHE_HOME.trim(), "plexer", "daemon.token"));
        if (process.platform === "win32" && env.LOCALAPPDATA?.trim())
            candidates.push(path.join(env.LOCALAPPDATA.trim(), "plexer", "daemon.token"));
        candidates.push(path.join(env.HOME || os.homedir(), ".cache", "plexer", "daemon.token"));
    }
    for (const tokPath of candidates) {
        try {
            const st = fs.lstatSync(tokPath);
            if (!st.isFile() || st.isSymbolicLink() || st.size <= 0 || st.size > 256) continue;
            if (process.platform !== "win32" && typeof process.getuid === "function" && st.uid !== process.getuid())
                continue;
            const tok = fs.readFileSync(tokPath, "utf8").trim();
            if (tok) return tok;
        } catch {
            /* absent or unreadable */
        }
    }
    return null;
}

function withDaemonToken(sockPath, reqObj, env = process.env) {
    const token = readDaemonTokenFast(sockPath, env);
    return token ? { ...reqObj, token } : reqObj;
}

async function tryExistingDaemon(ctx) {
    const { sockPath, req, version, connectTimeoutMs, rpcTimeoutMs, fallbackOut, event } = ctx;
    try {
        let res = await sendRpcFastBun(sockPath, withDaemonToken(sockPath, req), { connectTimeoutMs, rpcTimeoutMs });
        if (res?.unauthorized) {
            res = await sendRpcFastBun(sockPath, withDaemonToken(sockPath, req), { connectTimeoutMs, rpcTimeoutMs });
        }
        const versionOk = !version || !res?.version || res.version === version;
        if (res && (res.restartRequired || !versionOk)) {
            if (!res.restartRequired && !res.unauthorized)
                await sendRpcFastBun(sockPath, withDaemonToken(sockPath, { id: 99, type: "shutdown" }), {
                    connectTimeoutMs: 60,
                    rpcTimeoutMs: 200,
                }).catch(() => null);
            await getIpc().waitForSocketTeardown(sockPath, 500);
            return { handled: false, shouldSpawn: isSocketGoneOrPipe(sockPath) };
        }
        if (res?.unauthorized || (!res?.ok && rules.PROMPT_EVENTS.has(event))) {
            return { handled: false, shouldSpawn: false };
        }
        writeAll((res?.ok && res.stdout) || fallbackOut);
        return { handled: true, shouldSpawn: false };
    } catch (err) {
        if (err?.phase !== "rpc") return { handled: false, shouldSpawn: isConnectMiss(err) };
        writeAll(fallbackOut);
        return { handled: true, shouldSpawn: false };
    }
}

async function spawnAndRetryDaemon(ctx) {
    const {
        pkgRoot,
        sockPath,
        req,
        version,
        connectTimeoutMs,
        rpcTimeoutMs,
        startedAt,
        totalBudgetMs,
        fallbackOut,
        event,
    } = ctx;
    const { sendRpc } = getIpc();
    let childFailed = false;
    let childExitedClean = false;
    const child = spawnDaemonProcess(pkgRoot, sockPath);
    if (child && typeof child.once === "function") {
        child.once("exit", (code) => {
            if (code === 0) childExitedClean = true;
            else childFailed = true;
        });
        child.once("error", () => {
            childFailed = true;
        });
    }
    const deadline = Date.now() + 900;
    while (!childFailed && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 25));
        if (childFailed) return false;
        const exitedClean = childExitedClean;
        const rem = Math.max(200, totalBudgetMs - (Date.now() - startedAt));
        try {
            const res = await sendRpc(sockPath, withDaemonToken(sockPath, req), {
                connectTimeoutMs,
                rpcTimeoutMs: Math.min(rpcTimeoutMs, rem),
            });
            if (res?.unauthorized) continue;
            if (res?.restartRequired || (version && res?.version && res.version !== version)) return false;
            if (!res?.ok && rules.PROMPT_EVENTS.has(event)) return false;
            writeAll((res?.ok && res.stdout) || fallbackOut);
            return true;
        } catch (err) {
            if (err?.phase === "rpc") {
                writeAll(fallbackOut);
                return true;
            }
            if (!isConnectMiss(err) || exitedClean) return false;
        }
    }
    return false;
}

async function main({ script = __filename } = {}) {
    const startedAt = Date.now();
    const event = process.argv[2] || "agy-pre-invocation";
    const fallbackOut = rules.neutralAnswer(event);
    if (process.env.PLEXER_DISABLE_HOOKS === "1" || process.env.PLEXER_DISABLED === "1") {
        writeAll(fallbackOut);
        return;
    }
    const rawStdin = readRawStdin();
    let parsedInput = {};
    try {
        if (rawStdin.trim()) parsedInput = JSON.parse(rawStdin);
    } catch {
        /* default {} */
    }
    const forTest = process.env.PLEXER_TEST_STDIN !== undefined;
    if (
        (!forTest && rules.isDuplicateSetup({ event, script, input: parsedInput })) ||
        rules.isUnwatchedTool(event, parsedInput)
    ) {
        writeAll(fallbackOut);
        return;
    }
    const pkgRoot = path.resolve(__dirname, "..");
    const connectTimeoutMs = Math.max(10, Number(process.env.PLEXER_HOOK_CONNECT_TIMEOUT_MS) || 120);
    const rpcTimeoutMs = Math.max(
        50,
        Number(process.env.PLEXER_HOOK_RPC_TIMEOUT_MS) || (rules.PROMPT_EVENTS.has(event) ? 12000 : 7500),
    );
    const totalBudgetMs = Math.max(rpcTimeoutMs + 500, rules.PROMPT_EVENTS.has(event) ? 14000 : 8500);
    if (process.env.PLEXER_NO_DAEMON === "1") {
        runDirectFallback({ event, rawStdin, pkgRoot, fallbackOut, timeoutMs: totalBudgetMs });
        return;
    }
    const version = readPkgVersion(pkgRoot);
    const ctx = {
        startedAt,
        event,
        fallbackOut,
        rawStdin,
        pkgRoot,
        version,
        sockPath: resolveSocketPathFast(),
        req: rules.buildHookRequest({ event, parsedInput, version, pkgRoot }),
        connectTimeoutMs,
        rpcTimeoutMs,
        totalBudgetMs,
    };
    const probe = await tryExistingDaemon(ctx);
    if (probe.handled) return;
    if (probe.shouldSpawn) {
        try {
            if (await spawnAndRetryDaemon(ctx)) return;
        } catch {
            /* fall through */
        }
    }
    runDirectFallback({
        event,
        rawStdin,
        pkgRoot,
        fallbackOut,
        timeoutMs: Math.max(0, totalBudgetMs - (Date.now() - startedAt)),
    });
}

if (require.main === module) {
    main().then(
        () => process.exit(0),
        () => {
            writeAll(rules.neutralAnswer(process.argv[2] || "agy-pre-invocation"));
            process.exit(0);
        },
    );
}

module.exports = {
    computeCodeStamp: (...a) => getIpc().computeCodeStamp(...a),
    main,
    readDaemonTokenFast,
    resolveSocketPath: (...a) => getIpc().resolveSocketPath(...a),
    sendRpc: (...a) => getIpc().sendRpc(...a),
    sendRpcFastBun,
    waitForSocketTeardown: (...a) => getIpc().waitForSocketTeardown(...a),
};
