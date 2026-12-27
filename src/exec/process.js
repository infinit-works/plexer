/**
 * Shared child-process spawning, process-group termination, and UTF-8-safe
 * head/tail capture helpers (`src/exec/process.js`).
 */
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { StringDecoder } from "node:string_decoder";
import { killChildProcessTree } from "../util/process.js";

export { killChildProcessTree };

const DEFAULT_ORPHAN_PIPE_GRACE_MS = 150;
const DEFAULT_MAX_CAPTURE_BYTES = 4 * 1024 * 1024;
const DEFAULT_KILL_ESCALATION_MS = 500;
const LINUX_PIPE_SH_WRAPPER = 'set -o pipefail; { ( set +o pipefail; eval -- "$1" ) 2>&1 1>&3 | cat >&2; } 3>&1 | cat';
const LINUX_PIPE_ARGV_WRAPPER = 'set -o pipefail; { ( set +o pipefail; exec "$@" ) 2>&1 1>&3 | cat >&2; } 3>&1 | cat';

let cachedLinuxSeccompPipeWrap = null;
function needsLinuxSeccompPipeWrap() {
    if (process.platform !== "linux") return false;
    if (process.env.PLEXER_LINUX_PIPE_WRAP === "1") return true;
    if (process.env.PLEXER_LINUX_PIPE_WRAP === "0") return false;
    if (cachedLinuxSeccompPipeWrap !== null) return cachedLinuxSeccompPipeWrap;
    try {
        cachedLinuxSeccompPipeWrap = /^Seccomp:\s*2\b/m.test(readFileSync("/proc/self/status", "utf8"));
    } catch {
        cachedLinuxSeccompPipeWrap = false;
    }
    return cachedLinuxSeccompPipeWrap;
}

export function buildSpawnCommandArgs({
    shString = null,
    cmdArgv = [],
    platform = process.platform,
    linuxPipeWrap = needsLinuxSeccompPipeWrap(),
} = {}) {
    if (platform === "win32") {
        return shString !== null
            ? { cmd: "cmd.exe", args: ["/d", "/s", "/c", shString] }
            : { cmd: cmdArgv[0], args: cmdArgv.slice(1) };
    }
    if (linuxPipeWrap) {
        return shString !== null
            ? { cmd: "bash", args: ["-c", LINUX_PIPE_SH_WRAPPER, "--", shString] }
            : { cmd: "bash", args: ["-c", LINUX_PIPE_ARGV_WRAPPER, "--", cmdArgv[0], ...cmdArgv.slice(1)] };
    }
    return shString !== null ? { cmd: "bash", args: ["-c", shString] } : { cmd: cmdArgv[0], args: cmdArgv.slice(1) };
}

function snapUtf8HeadEnd(buf, maxEnd) {
    let end = Math.min(buf.length, maxEnd);
    if (end <= 0 || end >= buf.length) return end;
    // Do not split a multi-byte UTF-8 sequence at the end of head.
    while (end > 0 && (buf[end] & 0xc0) === 0x80) end--;
    return end;
}

function snapUtf8TailStart(buf, start) {
    let idx = Math.max(0, start);
    while (idx < buf.length && (buf[idx] & 0xc0) === 0x80) idx++;
    return idx;
}

export function createHeadTailCapture(maxBytes = DEFAULT_MAX_CAPTURE_BYTES) {
    const cap = Math.max(64, Number(maxBytes) || DEFAULT_MAX_CAPTURE_BYTES);
    const headCap = Math.floor(cap / 2);
    const tailCap = cap - headCap;
    const headChunks = [];
    let headBytes = 0;
    let tailChunks = [];
    let tailBytes = 0;
    let droppedBytes = 0;
    let totalBytes = 0;

    const pushTail = (buf) => {
        if (buf.length === 0) return;
        if (buf.length >= tailCap) {
            droppedBytes += tailBytes + (buf.length - tailCap);
            tailChunks = [buf.subarray(buf.length - tailCap)];
            tailBytes = tailCap;
            return;
        }
        tailChunks.push(buf);
        tailBytes += buf.length;
        if (tailBytes > tailCap * 2) {
            const combined = Buffer.concat(tailChunks);
            const excess = combined.length - tailCap;
            droppedBytes += excess;
            tailChunks = [combined.subarray(excess)];
            tailBytes = tailCap;
        }
    };

    const append = (chunk) => {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk ?? ""), "utf8");
        if (buf.length === 0) return;
        totalBytes += buf.length;
        if (headBytes < headCap) {
            const take = Math.min(buf.length, headCap - headBytes);
            headChunks.push(take === buf.length ? buf : buf.subarray(0, take));
            headBytes += take;
            if (take < buf.length) pushTail(buf.subarray(take));
        } else {
            pushTail(buf);
        }
    };

    const toString = () => {
        if (tailBytes === 0 && droppedBytes === 0) {
            return headChunks.length === 0 ? "" : Buffer.concat(headChunks).toString("utf8");
        }
        const headBuf = headChunks.length === 0 ? Buffer.alloc(0) : Buffer.concat(headChunks);
        const rawTail = tailChunks.length === 0 ? Buffer.alloc(0) : Buffer.concat(tailChunks);
        const excess = Math.max(0, rawTail.length - tailCap);
        const headEnd = droppedBytes > 0 || excess > 0 ? snapUtf8HeadEnd(headBuf, headBuf.length) : headBuf.length;
        const tailStart = droppedBytes > 0 || excess > 0 ? snapUtf8TailStart(rawTail, excess) : excess;
        const omitted = droppedBytes + tailStart + (headBuf.length - headEnd);
        const headStr = headBuf.subarray(0, headEnd).toString("utf8");
        const tailStr = rawTail.subarray(tailStart).toString("utf8");
        if (omitted <= 0) return headStr + tailStr;
        return `${headStr}\n... [plexer: ${omitted} bytes omitted from middle] ...\n${tailStr}`;
    };

    return {
        append,
        toString,
        get totalBytes() {
            return totalBytes;
        },
        get truncated() {
            return droppedBytes > 0 || tailBytes > tailCap;
        },
    };
}

export function spawnCaptured({
    shString = null,
    cmdArgv = [],
    cwd = process.cwd(),
    env = process.env,
    orphanPipeGraceMs = DEFAULT_ORPHAN_PIPE_GRACE_MS,
    maxCaptureBytes = DEFAULT_MAX_CAPTURE_BYTES,
    killOrphanGroup = false,
    timeoutMs = 0,
    killEscalationMs = DEFAULT_KILL_ESCALATION_MS,
    onStdout = null,
    onStderr = null,
} = {}) {
    return new Promise((resolve) => {
        const startedAt = Date.now();
        const isWin = process.platform === "win32";
        const hasTimeout = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0;
        const useProcessGroup = !isWin && (Boolean(killOrphanGroup) || hasTimeout);
        const spawnOpts = {
            cwd,
            env,
            stdio: ["ignore", "pipe", "pipe"],
            windowsHide: true,
            ...(useProcessGroup ? { detached: true } : {}),
        };
        const launch = buildSpawnCommandArgs({ shString, cmdArgv });
        let child;
        try {
            child = spawn(launch.cmd, launch.args, spawnOpts);
        } catch (err) {
            resolve({
                exitCode: 127,
                signal: null,
                stdout: "",
                stderr: err instanceof Error ? err.message : String(err),
                stdoutBytes: 0,
                stderrBytes: 0,
                truncated: false,
                timedOut: false,
                orphanPipesClosed: false,
                durationMs: Date.now() - startedAt,
            });
            return;
        }

        const outBuf = onStdout ? null : createHeadTailCapture(maxCaptureBytes);
        const errBuf = onStderr ? null : createHeadTailCapture(maxCaptureBytes);
        const outDec = onStdout ? new StringDecoder("utf8") : null;
        const errDec = onStderr ? new StringDecoder("utf8") : null;
        let stdoutBytes = 0;
        let stderrBytes = 0;
        let exited = false;
        let timedOut = false;
        let exitCode = 0;
        let exitSignal = null;
        let settled = false;
        let orphanTimer = null;
        let timeoutTimer = null;
        let killTimer = null;
        let orphanPipesClosed = false;

        const killTree = (sig) => killChildProcessTree(child, sig, { detached: useProcessGroup });
        const onParentExit = () => killTree("SIGKILL");
        const onSigInt = () => killTree("SIGINT");
        const onSigTerm = () => killTree("SIGTERM");
        process.once("exit", onParentExit);
        process.on("SIGINT", onSigInt);
        process.on("SIGTERM", onSigTerm);

        const clearTimers = () => {
            if (orphanTimer) {
                clearTimeout(orphanTimer);
                orphanTimer = null;
            }
            if (timeoutTimer) {
                clearTimeout(timeoutTimer);
                timeoutTimer = null;
            }
            if (killTimer) {
                clearTimeout(killTimer);
                killTimer = null;
            }
        };
        const flushDecoders = () => {
            if (outDec) {
                const tail = outDec.end();
                if (tail) onStdout(tail);
            }
            if (errDec) {
                const tail = errDec.end();
                if (tail) onStderr(tail);
            }
        };
        const finish = (result) => {
            if (settled) return;
            settled = true;
            clearTimers();
            process.off("exit", onParentExit);
            process.off("SIGINT", onSigInt);
            process.off("SIGTERM", onSigTerm);
            flushDecoders();
            resolve({
                ...result,
                stdoutBytes,
                stderrBytes,
                truncated: Boolean(outBuf?.truncated || errBuf?.truncated),
                timedOut,
                durationMs: Date.now() - startedAt,
            });
        };

        child.stdout?.on("data", (d) => {
            const buf = Buffer.isBuffer(d) ? d : Buffer.from(d);
            stdoutBytes += buf.length;
            if (onStdout) {
                const text = outDec.write(buf);
                if (text) onStdout(text);
            } else outBuf.append(buf);
        });
        child.stderr?.on("data", (d) => {
            const buf = Buffer.isBuffer(d) ? d : Buffer.from(d);
            stderrBytes += buf.length;
            if (onStderr) {
                const text = errDec.write(buf);
                if (text) onStderr(text);
            } else errBuf.append(buf);
        });
        child.stdout?.on("error", () => {});
        child.stderr?.on("error", () => {});

        child.on("error", (err) =>
            finish({
                exitCode: 127,
                signal: null,
                stdout: "",
                stderr: err.message,
                orphanPipesClosed: false,
            }),
        );

        child.on("exit", (code, signal) => {
            exited = true;
            exitCode = timedOut ? 124 : typeof code === "number" ? code : signal ? 128 : 1;
            exitSignal = signal ?? null;
            if (settled) return;
            const graceMs =
                Number.isFinite(orphanPipeGraceMs) && orphanPipeGraceMs >= 0
                    ? orphanPipeGraceMs
                    : DEFAULT_ORPHAN_PIPE_GRACE_MS;
            orphanTimer = setTimeout(() => {
                orphanTimer = null;
                if (settled) return;
                orphanPipesClosed = true;
                if (useProcessGroup) killTree("SIGTERM");
                try {
                    child.stdout?.destroy();
                } catch {
                    /* ignore */
                }
                try {
                    child.stderr?.destroy();
                } catch {
                    /* ignore */
                }
                finish({
                    exitCode,
                    signal: exitSignal,
                    stdout: outBuf ? outBuf.toString() : "",
                    stderr: errBuf ? errBuf.toString() : "",
                    orphanPipesClosed: true,
                });
            }, graceMs);
            if (typeof orphanTimer.unref === "function") orphanTimer.unref();
        });

        child.on("close", (code, signal) => {
            const finalCode = timedOut ? 124 : exited ? exitCode : typeof code === "number" ? code : signal ? 128 : 1;
            const finalSignal = exited ? exitSignal : (signal ?? null);
            finish({
                exitCode: finalCode,
                signal: finalSignal,
                stdout: outBuf ? outBuf.toString() : "",
                stderr: errBuf ? errBuf.toString() : "",
                orphanPipesClosed,
            });
        });

        if (hasTimeout) {
            const limitMs = Math.max(100, Number(timeoutMs));
            timeoutTimer = setTimeout(() => {
                if (settled) return;
                timedOut = true;
                killTree("SIGTERM");
                const escMs = Math.max(50, Number(killEscalationMs) || DEFAULT_KILL_ESCALATION_MS);
                killTimer = setTimeout(() => {
                    if (settled) return;
                    killTree("SIGKILL");
                    try {
                        child.stdout?.destroy();
                    } catch {
                        /* ignore */
                    }
                    try {
                        child.stderr?.destroy();
                    } catch {
                        /* ignore */
                    }
                    finish({
                        exitCode: 124,
                        signal: "SIGKILL",
                        stdout: outBuf ? outBuf.toString() : "",
                        stderr: errBuf ? errBuf.toString() : "",
                        orphanPipesClosed: true,
                    });
                }, escMs);
                if (typeof killTimer.unref === "function") killTimer.unref();
            }, limitMs);
            if (typeof timeoutTimer.unref === "function") timeoutTimer.unref();
        }
    });
}
