/**
 * Minimal MCP stdio server: newline-delimited JSON-RPC 2.0 (`src/mcp/server.js`).
 */
import { StringDecoder } from "node:string_decoder";
import { readCurrentVersion } from "../util/cli-meta.js";
import { fileUriToPath } from "../util/paths.js";
import { mcpInstructions } from "./instructions.js";
import { CODE_MODE_TOOLS, TOOLS, callTool } from "./tools.js";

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
        const run = () =>
            callTool(ctx.root, String(params?.name ?? ""), params?.arguments ?? {}, ctx.dirOverride, ctx.sessionState)
                .then(
                    (r) => ctx.writer.reply(id, { content: [{ type: "text", text: r.text }], isError: r.isError }),
                    (err) => ctx.writer.replyError(id, -32603, err instanceof Error ? err.message : String(err)),
                )
                .finally(() => {
                    ctx.lifecycle.pendingCalls -= 1;
                    maybeExit(ctx.lifecycle, ctx.writer);
                });
        // Serialize tool calls so pipelined edits and reads never race on disk or sessionState.
        ctx.callChain = ctx.callChain.then(run, run);
    },
};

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
    const { requestRoots, pendingClientReqs } = createMcpRootsRequester(sessionState, writer);
    const codeMode = opts?.legacyTools === true ? false : opts?.codeMode !== undefined ? Boolean(opts.codeMode) : true;
    const ctx = {
        root,
        dirOverride,
        version,
        codeMode,
        sessionState,
        lifecycle,
        requestRoots,
        pendingClientReqs,
        writer,
        callChain: Promise.resolve(),
    };

    const handleLine = (rawLine) => {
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
        if (msg.method === undefined && msg.id !== undefined) {
            if (!Object.hasOwn(msg, "result") && !Object.hasOwn(msg, "error")) {
                return writer.replyError(msg.id, -32600, "invalid request");
            }
            pendingClientReqs.get(msg.id)?.(msg);
            return;
        }
        const isNotif = msg.id === undefined;
        try {
            const h =
                typeof msg.method === "string" && Object.hasOwn(MCP_METHOD_HANDLERS, msg.method)
                    ? MCP_METHOD_HANDLERS[msg.method]
                    : null;
            if (h) h(msg.id, msg.params, ctx);
            else if (!isNotif) writer.replyError(msg.id, -32601, `method not found: ${msg.method}`);
        } catch (err) {
            if (!isNotif) writer.replyError(msg.id ?? null, -32603, err instanceof Error ? err.message : String(err));
        }
    };

    const decoder = new StringDecoder("utf8");
    let buf = "",
        bufBytes = 0,
        droppingOversized = false,
        ended = false;
    const onEnd = () => {
        if (ended) return;
        ended = true;
        buf += decoder.end();
        if (!droppingOversized && buf.trim()) handleLine(buf);
        buf = "";
        bufBytes = 0;
        lifecycle.stdinEnded = true;
        maybeExit(lifecycle, writer);
    };
    process.stdin.on("data", (chunk) => {
        const rawChunk = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8");
        let start = 0;
        while (start < rawChunk.length) {
            const nl = rawChunk.indexOf(0x0a, start);
            if (nl === -1) {
                if (droppingOversized) return;
                const rem = rawChunk.length - start;
                bufBytes += rem;
                if (bufBytes > MAX_MCP_LINE_BYTES) {
                    droppingOversized = true;
                    buf = "";
                    bufBytes = 0;
                    writer.replyError(null, -32600, "request exceeds 8MB line limit");
                    return;
                }
                buf += decoder.write(rawChunk.subarray(start));
                return;
            }
            if (droppingOversized) {
                droppingOversized = false;
                buf = "";
                bufBytes = 0;
                start = nl + 1;
                continue;
            }
            const segLen = nl - start;
            if (bufBytes + segLen > MAX_MCP_LINE_BYTES) {
                buf = "";
                bufBytes = 0;
                writer.replyError(null, -32600, "request exceeds 8MB line limit");
                start = nl + 1;
                continue;
            }
            const line = buf + decoder.write(rawChunk.subarray(start, nl));
            buf = "";
            bufBytes = 0;
            start = nl + 1;
            handleLine(line);
        }
    });
    process.stdin.on("end", onEnd);
    process.stdin.on("close", onEnd);
}
