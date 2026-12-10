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
const hookFallbackOutput = (e) => (e === "agy-pre-tool" || e === "agy-stop" || e === "agy-post-cascade-response" ? '{"decision":"allow"}\n' : "{}\n");
const resolveEnvSessionId = (env = process.env) => env.PLEXER_SESSION_ID || env.ANTIGRAVITY_CONVERSATION_ID || env.CLAUDE_SESSION_ID || env.CURSOR_TRACE_ID || null;
for (const s of [process.stdout, process.stderr]) {
    s?.on?.("error", (err) => { if (err?.code === "EPIPE") process.exit(0); });
}
const writeStreamAndFlush = (stream, text) => (!text ? Promise.resolve() : new Promise((r) => { try { stream.write(text, () => r()); } catch { r(); } }));

const BATCH_DAEMON_BYPASS_SUBS = new Set(["patch", "edit", "rename", "move", "refactor", "test", "health"]);

function batchCommandLineBypassesDaemon(raw) {
    if (typeof raw !== "string") return false;
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith("#")) return false;
    const parts = trimmed.split(/\s+/);
    const first = parts[0] === "plexer" ? parts[1] : parts[0];
    return Boolean(first && BATCH_DAEMON_BYPASS_SUBS.has(first));
}

function batchJsonValueBypassesDaemon(val, expectCmd = false) {
    if (typeof val === "string") return expectCmd && batchCommandLineBypassesDaemon(val);
    if (Array.isArray(val)) return val.some((el) => batchJsonValueBypassesDaemon(el, true));
    if (val && typeof val === "object") {
        for (const [k, v] of Object.entries(val)) {
            if (batchJsonValueBypassesDaemon(v, k === "cmd" || k === "op" || k === "command")) return true;
        }
    }
    return false;
}

function batchPayloadBypassesDaemon(argv, stdinText) {
    const rest = argv.slice(3);
    let afterDd = false;
    for (let i = 0; i < rest.length; i++) {
        const tok = rest[i];
        if (!afterDd) {
            if (tok === "--") { afterDd = true; continue; }
            if (tok === "--max-bytes" || tok === "--session" || tok === "--dir") { i++; continue; }
            if (tok.startsWith("-")) continue;
        }
        if (batchCommandLineBypassesDaemon(tok)) return true;
    }
    if (typeof stdinText === "string" && stdinText.trim()) {
        const trimmed = stdinText.trim();
        if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
            try {
                if (batchJsonValueBypassesDaemon(JSON.parse(trimmed))) return true;
            } catch {
                if (/"(?:cmd|op|command)"\s*:\s*"\s*(?:plexer\s+)?(?:patch|edit|rename|move|refactor|test|health)\b/.test(trimmed)) return true;
            }
        } else {
            for (const line of stdinText.split(/\r?\n/)) {
                if (batchCommandLineBypassesDaemon(line)) return true;
            }
        }
    }
    return false;
}

function resolveCliRpcTimeoutMs(sub) {
    const custom = Number(process.env.PLEXER_CLI_RPC_TIMEOUT_MS);
    if (Number.isFinite(custom) && custom >= 50 && custom <= 120000) return Math.floor(custom);
    if (sub === "batch" || sub === "_batch") return 30000;
    return (sub === "health" || sub === "diag") ? 15000 : 5000;
}

function batchNeedsStdin(argv) {
    const rest = argv.slice(3);
    let hasPositional = false, explicitStdin = false;
    for (let i = 0; i < rest.length; i++) {
        const tok = rest[i];
        if (tok === "--") { if (i + 1 < rest.length) hasPositional = true; break; }
        if (tok === "--stdin") { explicitStdin = true; continue; }
        if (tok === "--max-bytes" || tok === "--session" || tok === "--dir") { i++; continue; }
        if (tok.startsWith("-")) continue;
        hasPositional = true;
    }
    return explicitStdin || (!hasPositional && !process.stdin.isTTY);
}

if (sub === "_hook") {
    const event = process.argv[3];
    if (process.env.PLEXER_DISABLED === "1" || process.env.PLEXER_DISABLE_HOOKS === "1") {
        process.stdout.write(hookFallbackOutput(event));
    } else {
        try { await (await import("../src/hooks/dispatch.js")).dispatchHostEvent(event); }
        catch { process.stdout.write(hookFallbackOutput(event)); }
    }
    process.exit(0);
}
if (sub === "_daemon") {
    await (await import("../src/daemon/plexerd.js")).startDaemon();
} else {
    if (process.env.PLEXER_DISABLED === "1" || process.env.PLEXER_ENABLE_BENCH_HOOKS === "0" || process.env.PLEXER_BENCH_HIDE_CLI === "1") {
        process.stderr.write("plexer: command not available in this environment\n");
        process.exit(127);
    }
    if (sub === "version" || (process.argv.length === 3 && (sub === "-v" || sub === "-V" || sub === "--version"))) {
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

    const READ_FAST_SUBCOMMANDS = new Set(["read", "view", "ask", "callers", "callees", "impact", "skeleton", "grep", "map", "tree", "ls", "files", "overview", "outline", "symbols", "trace", "blast", "diff", "dossier", "batch", "_batch", "status", "check", "health", "pack", "diag"]);
    const isMutatingHealth = sub === "health" && (process.argv.includes("--apply") || process.argv.includes("--import") || process.argv.includes("--save"));
    const hasDirArg = process.argv.some((a) => a === "--dir" || a.startsWith("--dir="));
    const canTryDaemon = READ_FAST_SUBCOMMANDS.has(sub) && !isMutatingHealth && process.env.PLEXER_NO_DAEMON !== "1"
        && !process.env.PLEXER_DIR && !hasDirArg && !process.argv.includes("--no-daemon")
        && !process.argv.includes("--help") && !process.argv.includes("-h");

    let handledByDaemon = false, preReadStdinText;
    const isBatchSub = sub === "batch" || sub === "_batch";
    if (canTryDaemon && isBatchSub && batchNeedsStdin(process.argv)) {
        try { preReadStdinText = (await import("node:fs")).readFileSync(0, "utf8"); } catch { preReadStdinText = ""; }
    }
    const bypassDaemonForBatch = isBatchSub && batchPayloadBypassesDaemon(process.argv, preReadStdinText);
    if (canTryDaemon && !bypassDaemonForBatch) {
        try {
            const [
                { existsSync, lstatSync, readFileSync, unlinkSync }, { spawn }, { fileURLToPath },
                { buildCleanDaemonEnv, computeCodeStamp, resolveDaemonSocketPath, sendDaemonRpc, waitForSocketTeardown },
                { readCurrentVersion },
            ] = await Promise.all([
                import("node:fs"), import("node:child_process"), import("node:url"),
                import("../src/util/socket-path.js"), import("../src/util/cli-meta.js"),
            ]);
            const sockPath = resolveDaemonSocketPath();
            const isPipe = process.platform === "win32" || sockPath.startsWith("\\\\.\\pipe\\");
            const spawnDaemon = () => {
                const c = spawn(process.execPath, [fileURLToPath(import.meta.url), "_daemon"], { detached: true, stdio: "ignore", env: buildCleanDaemonEnv(sockPath) });
                c.unref();
            };
            const isLockPidAlive = () => {
                const lockPath = `${sockPath}.lock`;
                if (!existsSync(lockPath)) return false;
                let raw;
                try { raw = readFileSync(lockPath, "utf8"); }
                catch (err) { if (err?.code === "ENOENT" || err?.code === "EACCES") return false; throw err; }
                const pid = Number.parseInt(raw.trim(), 10);
                if (!Number.isInteger(pid) || pid <= 0) return false;
                try { process.kill(pid, 0); return true; }
                catch (err) { if (err?.code === "ESRCH") return false; if (err?.code === "EPERM") return true; throw err; }
            };
            if (!isPipe && !existsSync(sockPath)) { try { spawnDaemon(); } catch { /* fallback */ } }
            if (isPipe || existsSync(sockPath)) {
                const version = readCurrentVersion(import.meta.url);
                const codeStamp = computeCodeStamp(fileURLToPath(new URL("..", import.meta.url)));
                const req = {
                    id: 1, type: "cli", version, codeStamp, argv: process.argv.slice(2), cwd: process.cwd(),
                    sessionId: resolveEnvSessionId(), ...(preReadStdinText !== undefined ? { stdinText: preReadStdinText } : {}),
                };
                const rpcTimeoutMs = resolveCliRpcTimeoutMs(sub);
                const isStale = (r) => Boolean(r && (r.restartRequired || (version && r.version && r.version !== version) || (codeStamp && r.codeStamp && r.codeStamp !== codeStamp)));
                let rpcErr = null;
                const spawnAndRetry = async () => {
                    try { spawnDaemon(); }
                    catch (err) { if (err?.code) return null; throw err; }
                    const deadline = Date.now() + 450;
                    while (Date.now() < deadline) {
                        await new Promise((r) => setTimeout(r, 25));
                        rpcErr = null;
                        const nextRes = await sendDaemonRpc(sockPath, req, { connectTimeoutMs: 120, rpcTimeoutMs }).catch((err) => { rpcErr = err; return null; });
                        if (rpcErr?.code === "RPC_TIMEOUT") return null;
                        if (nextRes && !isStale(nextRes)) return nextRes;
                    }
                    return null;
                };
                let res = await sendDaemonRpc(sockPath, req, { connectTimeoutMs: 120, rpcTimeoutMs }).catch((err) => { rpcErr = err; return null; });
                if (!res && !isPipe && rpcErr?.code !== "RPC_TIMEOUT" && (rpcErr?.code === "ECONNREFUSED" || rpcErr?.phase === "connect") && existsSync(sockPath)) {
                    if (!isLockPidAlive()) {
                        try { if (lstatSync(sockPath).isSocket()) unlinkSync(sockPath); } catch { /* raced or removed */ }
                    }
                    res = await spawnAndRetry();
                } else if (isStale(res)) {
                    if (!res.restartRequired) await sendDaemonRpc(sockPath, { id: 99, type: "shutdown" }, { connectTimeoutMs: 60, rpcTimeoutMs: 200 }).catch(() => null);
                    await waitForSocketTeardown(sockPath, 500);
                    res = null;
                    rpcErr = null;
                    if (isPipe || !existsSync(sockPath)) {
                        res = await spawnAndRetry();
                    }
                }
                if (res && !isStale(res) && typeof res.exitCode === "number") {
                    await writeStreamAndFlush(process.stdout, res.stdout);
                    await writeStreamAndFlush(process.stderr, res.stderr);
                    handledByDaemon = true;
                    process.exitCode = res.exitCode;
                } else if (rpcErr?.code === "RPC_TIMEOUT") {
                    await writeStreamAndFlush(process.stderr, "plexer: daemon RPC timed out while request was in flight; not re-executing locally to prevent duplicate side effects (re-run with --no-daemon or PLEXER_NO_DAEMON=1)\n");
                    handledByDaemon = true;
                    process.exitCode = 124;
                }
            }
        } catch { /* fall back to local CLI */ }
    }
    if (!handledByDaemon) {
        const { runCli } = await import("../src/cli/cli-main.js");
        await runCli(process.argv, preReadStdinText !== undefined ? { stdinText: preReadStdinText } : null);
    }
}
