/** The MCP server: one JSON-RPC message per line over stdin and stdout. */
import { StringDecoder } from "node:string_decoder";
import { readCurrentVersion } from "../util/cli-meta.js";
import { fileUriToPath } from "../util/paths.js";
import { mcpInstructions } from "./instructions.js";
import { CODE_MODE_TOOLS, TOOLS, callTool, isMutatingMcpToolCall } from "./tools.js";

const MAX_MCP_LINE_BYTES = 8 * 1024 * 1024;
const advertised = (codeMode = true) => (codeMode ? CODE_MODE_TOOLS : TOOLS);

function createStdoutWriter() {
    let stdoutClosed = false;
    let pendingWrites = 0;
    const flushListeners = new Set();
    const onError = (err) => {
        if (err?.code === "EPIPE" || err?.code === "ERR_STREAM_DESTROYED") {
            stdoutClosed = true;
            process.exitCode = 0;
            return;
        }
        throw err;
    };
    process.stdout.on("error", onError);
    const send = (msg) => {
        if (stdoutClosed || process.stdout.destroyed || process.stdout.writableEnded) return;
        pendingWrites += 1;
        let settled = false;
        const onFlushed = () => {
            if (settled) return;
            settled = true;
            pendingWrites = Math.max(0, pendingWrites - 1);
            if (pendingWrites === 0) for (const fn of [...flushListeners]) fn();
        };
        try {
            process.stdout.write(`${JSON.stringify(msg)}\n`, onFlushed);
        } catch (err) {
            onFlushed();
            if (err?.code === "EPIPE" || err?.code === "ERR_STREAM_DESTROYED") {
                stdoutClosed = true;
                return;
            }
            throw err;
        }
    };
    return {
        send,
        reply: (id, result) => send({ jsonrpc: "2.0", id, result }),
        replyError: (id, code, message) => send({ jsonrpc: "2.0", id, error: { code, message } }),
        isClosed: () => stdoutClosed,
        pendingWrites: () => pendingWrites,
        addFlushListener: (fn) => flushListeners.add(fn),
        removeFlushListener: (fn) => flushListeners.delete(fn),
        detach: () => process.stdout.off("error", onError),
    };
}

function maybeExit(lc, writer) {
    if (!lc.stdinEnded || lc.pendingCalls !== 0 || lc.exiting || writer.pendingWrites() > 0) return;
    lc.exiting = true;
    if (lc.onFlush) writer.removeFlushListener(lc.onFlush);
    writer.detach();
    process.exitCode = 0;
    if (!writer.isClosed() && !process.stdout.destroyed && !process.stdout.writableEnded) {
        process.stdout.end();
    }
}

function createMcpRootsRequester(sessionState, writer) {
    let reqCounter = 0;
    const pendingClientReqs = new Map();
    const requestRoots = () => {
        const reqId = `plexer-roots-${++reqCounter}`;
        let done;
        const p = new Promise((res) => {
            done = res;
        });
        const timer = setTimeout(() => {
            pendingClientReqs.delete(reqId);
            done(sessionState.roots ?? []);
        }, 1000);
        timer.unref?.();
        pendingClientReqs.set(reqId, (msg) => {
            clearTimeout(timer);
            pendingClientReqs.delete(reqId);
            if (!msg.error && msg.result) {
                sessionState.roots = (Array.isArray(msg.result.roots) ? msg.result.roots : [])
                    .map((r) =>
                        typeof r?.uri === "string" && r.uri.startsWith("file://") ? fileUriToPath(r.uri) : null,
                    )
                    .filter(Boolean);
            } else if (sessionState.roots === null) sessionState.roots = [];
            done(sessionState.roots);
        });
        sessionState.pendingRoots = p.finally(() => {
            if (sessionState.pendingRoots === p) sessionState.pendingRoots = null;
        });
        writer.send({ jsonrpc: "2.0", id: reqId, method: "roots/list", params: {} });
    };
    return { requestRoots, pendingClientReqs };
}

const MCP_METHOD_HANDLERS = {
    initialize: (id, params, ctx) => {
        if (id === undefined) return;
        ctx.writer.reply(id, {
            protocolVersion: params?.protocolVersion ?? "2024-11-05",
            capabilities: { tools: {} },
            serverInfo: { name: "plexer", version: ctx.version },
            ...(advertised(ctx.codeMode).length ? { instructions: mcpInstructions({ codeMode: ctx.codeMode }) } : {}),
        });
    },
    "notifications/initialized": (_id, _p, ctx) => ctx.requestRoots(),
    "notifications/roots/list_changed": (_id, _p, ctx) => ctx.requestRoots(),
    "notifications/cancelled": () => {},
    ping: (id, _p, ctx) => {
        if (id !== undefined) ctx.writer.reply(id, {});
    },
    "tools/list": (id, _p, ctx) => {
        if (id !== undefined)
            ctx.writer.reply(id, {
                tools: advertised(ctx.codeMode).map(({ name, description, inputSchema, annotations }) => ({
                    name,
                    description,
                    inputSchema,
                    ...(annotations ? { annotations } : {}),
                })),
            });
    },
    "tools/call": (id, params, ctx) => {
        if (id === undefined) return;
        ctx.lifecycle.pendingCalls += 1;
        const name = String(params?.name ?? "");
        const args = params?.arguments ?? {};
        const run = () =>
            callTool(ctx.root, name, args, ctx.dirOverride, ctx.sessionState)
                .then(
                    (r) => ctx.writer.reply(id, { content: [{ type: "text", text: r.text }], isError: r.isError }),
                    (err) => ctx.writer.replyError(id, -32603, err instanceof Error ? err.message : String(err)),
                )
                .finally(() => {
                    ctx.lifecycle.pendingCalls -= 1;
                    maybeExit(ctx.lifecycle, ctx.writer);
                });
        // Readers-writer barrier: read-only calls run in parallel; mutating calls stay strictly serialized.
        if (isMutatingMcpToolCall(name, args)) {
            const prevWrite = ctx.callChain;
            const prevReads = [...ctx.activeReads];
            ctx.callChain = prevWrite.then(() => Promise.allSettled(prevReads)).then(run, run);
        } else {
            const readPromise = ctx.callChain.then(run, run);
            ctx.activeReads.add(readPromise);
            readPromise.finally(() => ctx.activeReads.delete(readPromise));
        }
    },
};

function handleLine(rawLine, ctx) {
    const { writer } = ctx;
    const text = rawLine.trim();
    if (!text) return;
    let msg;
    try {
        msg = JSON.parse(text);
    } catch {
        return writer.replyError(null, -32700, "parse error");
    }
    if (!msg || typeof msg !== "object" || Array.isArray(msg))
        return writer.replyError(null, -32600, "invalid request");
    const { id, method, params } = msg;
    if (method === undefined && id !== undefined) {
        if (!Object.hasOwn(msg, "result") && !Object.hasOwn(msg, "error"))
            return writer.replyError(id, -32600, "invalid request");
        ctx.pendingClientReqs.get(id)?.(msg);
        return;
    }
    try {
        if (typeof method === "string" && Object.hasOwn(MCP_METHOD_HANDLERS, method))
            MCP_METHOD_HANDLERS[method](id, params, ctx);
        else if (id !== undefined) writer.replyError(id, -32601, `method not found: ${method}`);
    } catch (err) {
        if (id !== undefined) writer.replyError(id, -32603, err instanceof Error ? err.message : String(err));
    }
}

/** Cuts a byte stream into lines, and drops a line that is too long to keep. */
function createLineSplitter(onLine, onOversized) {
    const decoder = new StringDecoder("utf8");
    let buf = "",
        bufBytes = 0,
        droppingOversized = false;
    const takeLine = () => {
        // Ending the decoder drops the first half of a character that a cut left there.
        const line = buf + decoder.end();
        buf = "";
        bufBytes = 0;
        return line;
    };
    return {
        push(chunk) {
            let start = 0;
            while (start < chunk.length) {
                const nl = chunk.indexOf(0x0a, start);
                const end = nl === -1 ? chunk.length : nl;
                if (!droppingOversized) {
                    bufBytes += end - start;
                    if (bufBytes > MAX_MCP_LINE_BYTES) {
                        droppingOversized = true;
                        takeLine();
                        onOversized();
                    } else buf += decoder.write(chunk.subarray(start, end));
                }
                if (nl === -1) return;
                start = nl + 1;
                if (droppingOversized) droppingOversized = false;
                else onLine(takeLine());
            }
        },
        end() {
            const rest = takeLine();
            if (!droppingOversized) onLine(rest);
        },
    };
}

export function startMcpServer(
    root = process.cwd(),
    dirOverride,
    version = readCurrentVersion(import.meta.url),
    opts = {},
) {
    const writer = createStdoutWriter();
    const lifecycle = { pendingCalls: 0, stdinEnded: false, exiting: false, onFlush: null };
    lifecycle.onFlush = () => maybeExit(lifecycle, writer);
    writer.addFlushListener(lifecycle.onFlush);
    const sessionState = { seenSpans: {}, seenSpansByRepo: {}, roots: null, pendingRoots: null };
    const codeMode = opts?.legacyTools === true ? false : opts?.codeMode !== undefined ? Boolean(opts.codeMode) : true;
    const ctx = {
        root,
        dirOverride,
        version,
        codeMode,
        sessionState,
        lifecycle,
        ...createMcpRootsRequester(sessionState, writer),
        writer,
        callChain: Promise.resolve(),
        activeReads: new Set(),
    };

    const splitter = createLineSplitter(
        (line) => handleLine(line, ctx),
        () => writer.replyError(null, -32600, "request exceeds 8MB line limit"),
    );
    const onEnd = () => {
        if (lifecycle.stdinEnded) return;
        splitter.end();
        lifecycle.stdinEnded = true;
        maybeExit(lifecycle, writer);
    };
    process.stdin.on("data", splitter.push);
    process.stdin.on("end", onEnd);
    process.stdin.on("close", onEnd);
}
