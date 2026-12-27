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

/** Passes a stream's text on to `onText`, or keeps its head and tail when there is no callback. */
function createOutputSink(onText, maxCaptureBytes) {
    const capture = onText ? null : createHeadTailCapture(maxCaptureBytes);
    const decoder = onText ? new StringDecoder("utf8") : null;
    let bytes = 0;
    const emit = (text) => {
        if (text) onText(text);
    };
    return {
        write(buf) {
            bytes += buf.length;
            if (capture) capture.append(buf);
            else emit(decoder.write(buf));
        },
        flush() {
            if (decoder) emit(decoder.end());
        },
        text: () => capture?.toString() ?? "",
        get bytes() {
            return bytes;
        },
        get truncated() {
            return Boolean(capture?.truncated);
        },
    };
}

/** Takes the child down with this process. Returns the function that stops doing so. */
function killWithParent(killTree) {
    const handlers = {
        exit: () => killTree("SIGKILL"),
        SIGINT: () => killTree("SIGINT"),
        SIGTERM: () => killTree("SIGTERM"),
    };
    for (const [event, handler] of Object.entries(handlers)) process.on(event, handler);
    return () => {
        for (const [event, handler] of Object.entries(handlers)) process.off(event, handler);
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
        const limitMs = Number(timeoutMs);
        const hasTimeout = Number.isFinite(limitMs) && limitMs > 0;
        const detached = process.platform !== "win32" && (Boolean(killOrphanGroup) || hasTimeout);
        const out = createOutputSink(onStdout, maxCaptureBytes);
        const err = createOutputSink(onStderr, maxCaptureBytes);
        const timers = [];
        let settled = false;
        let timedOut = false;
        let child;
        let releaseParent = () => {};

        const finish = (exitCode, signal, { stdout, stderr, orphanPipesClosed = false } = {}) => {
            if (settled) return;
            settled = true;
            timers.forEach(clearTimeout);
            releaseParent();
            out.flush();
            err.flush();
            resolve({
                exitCode,
                signal,
                stdout: stdout ?? out.text(),
                stderr: stderr ?? err.text(),
                orphanPipesClosed,
                stdoutBytes: out.bytes,
                stderrBytes: err.bytes,
                truncated: out.truncated || err.truncated,
                timedOut,
                durationMs: Date.now() - startedAt,
            });
        };
        const fail = (error) => finish(127, null, { stdout: "", stderr: error.message });
        const startTimer = (ms, fn) => timers.push(setTimeout(fn, ms).unref());
        const killTree = (sig) => killChildProcessTree(child, sig, { detached });
        // After a failed spawn the child may have no pipes at all.
        const closePipes = () => {
            child.stdout?.destroy();
            child.stderr?.destroy();
        };
        const exitCodeOf = (code, signal) => (timedOut ? 124 : (code ?? (signal ? 128 : 1)));

        const launch = buildSpawnCommandArgs({ shString, cmdArgv });
        try {
            child = spawn(launch.cmd, launch.args, {
                cwd,
                env,
                stdio: ["ignore", "pipe", "pipe"],
                windowsHide: true,
                detached,
            });
        } catch (error) {
            fail(error);
            return;
        }
        releaseParent = killWithParent(killTree);

        child.stdout?.on("data", out.write);
        child.stderr?.on("data", err.write);
        child.stdout?.on("error", () => {});
        child.stderr?.on("error", () => {});
        child.on("error", fail);
        child.on("exit", (code, signal) => {
            if (settled) return;
            const exitCode = exitCodeOf(code, signal);
            const graceMs =
                Number.isFinite(orphanPipeGraceMs) && orphanPipeGraceMs >= 0
                    ? orphanPipeGraceMs
                    : DEFAULT_ORPHAN_PIPE_GRACE_MS;
            startTimer(graceMs, () => {
                if (detached) killTree("SIGTERM");
                closePipes();
                finish(exitCode, signal, { orphanPipesClosed: true });
            });
        });
        child.on("close", (code, signal) => finish(exitCodeOf(code, signal), signal));

        if (!hasTimeout) return;
        startTimer(Math.max(100, limitMs), () => {
            timedOut = true;
            killTree("SIGTERM");
            // A failed kill can emit "error" and settle the call right here.
            if (settled) return;
            startTimer(Math.max(50, Number(killEscalationMs) || DEFAULT_KILL_ESCALATION_MS), () => {
                killTree("SIGKILL");
                closePipes();
                finish(124, "SIGKILL", { orphanPipesClosed: true });
            });
        });
    });
}
