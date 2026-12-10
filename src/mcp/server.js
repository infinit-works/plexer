/**
 * Minimal MCP stdio server: newline-delimited JSON-RPC 2.0 (`src/mcp/server.js`).
 */
import { createInterface } from "node:readline";
import { readCurrentVersion } from "../util/cli-meta.js";
import { fileUriToPath } from "../util/paths.js";
import { mcpInstructions } from "./instructions.js";
import { CODE_MODE_TOOLS, TOOLS, callTool } from "./tools.js";

let stdoutClosed = false;
let pendingWrites = 0;
const flushListeners = new Set();
process.stdout.on("error", (err) => {
    if (err?.code === "EPIPE" || err?.code === "ERR_STREAM_DESTROYED") { stdoutClosed = true; process.exitCode = 0; return; }
    throw err;
});

function send(msg) {
    if (stdoutClosed || process.stdout.destroyed || process.stdout.writableEnded) return;
    pendingWrites += 1;
    let settled = false;
    const onFlushed = () => {
        if (settled) return;
        settled = true;
        pendingWrites = Math.max(0, pendingWrites - 1);
        if (pendingWrites === 0) for (const fn of [...flushListeners]) fn();
    };
    try { process.stdout.write(`${JSON.stringify(msg)}\n`, onFlushed); }
    catch (err) {
        onFlushed();
        if (err?.code === "EPIPE" || err?.code === "ERR_STREAM_DESTROYED") { stdoutClosed = true; return; }
        throw err;
    }
}
const reply = (id, result) => send({ jsonrpc: "2.0", id, result });
const replyError = (id, code, message) => send({ jsonrpc: "2.0", id, error: { code, message } });
const advertised = (codeMode = true) => (codeMode ? CODE_MODE_TOOLS : TOOLS);
function maybeExit(lc) {
    if (!lc.stdinEnded || lc.pendingCalls !== 0 || lc.exiting || pendingWrites > 0) return;
    lc.exiting = true;
    if (lc.onFlush) flushListeners.delete(lc.onFlush);
    process.exitCode = 0;
    if (!stdoutClosed && !process.stdout.destroyed && !process.stdout.writableEnded) {
        process.stdout.end();
    }
}

function createMcpRootsRequester(sessionState) {
    let reqCounter = 0;
    const pendingClientReqs = new Map();
    const requestRoots = () => {
        const reqId = `plexer-roots-${++reqCounter}`;
        let done;
        const p = new Promise((res) => { done = res; });
        const timer = setTimeout(() => { pendingClientReqs.delete(reqId); done(sessionState.roots ?? []); }, 1000);
        timer.unref?.();
        pendingClientReqs.set(reqId, (msg) => {
            clearTimeout(timer); pendingClientReqs.delete(reqId);
            if (!msg.error && msg.result) {
                sessionState.roots = (Array.isArray(msg.result.roots) ? msg.result.roots : [])
                    .map((r) => (typeof r?.uri === "string" && r.uri.startsWith("file://") ? fileUriToPath(r.uri) : null)).filter(Boolean);
            } else if (sessionState.roots === null) sessionState.roots = [];
            done(sessionState.roots);
        });
        sessionState.pendingRoots = p.finally(() => { if (sessionState.pendingRoots === p) sessionState.pendingRoots = null; });
        send({ jsonrpc: "2.0", id: reqId, method: "roots/list", params: {} });
    };
    return { requestRoots, pendingClientReqs };
}

const MCP_METHOD_HANDLERS = {
    initialize: (id, params, ctx) => {
        if (id === undefined) return;
        reply(id, {
            protocolVersion: params?.protocolVersion ?? "2024-11-05",
            capabilities: { tools: {} },
            serverInfo: { name: "plexer", version: ctx.version },
            ...(advertised(ctx.codeMode).length ? { instructions: mcpInstructions({ codeMode: ctx.codeMode }) } : {}),
        });
    },
    "notifications/initialized": (_id, _p, ctx) => ctx.requestRoots(),
    "notifications/roots/list_changed": (_id, _p, ctx) => ctx.requestRoots(),
    "notifications/cancelled": () => {},
    ping: (id) => { if (id !== undefined) reply(id, {}); },
    "tools/list": (id, _p, ctx) => {
        if (id !== undefined) reply(id, { tools: advertised(ctx.codeMode).map(({ name, description, inputSchema, annotations }) => ({ name, description, inputSchema, ...(annotations ? { annotations } : {}) })) });
    },
    "tools/call": (id, params, ctx) => {
        if (id === undefined) return;
        ctx.lifecycle.pendingCalls += 1;
        callTool(ctx.root, String(params?.name ?? ""), params?.arguments ?? {}, ctx.dirOverride, ctx.sessionState)
            .then((r) => reply(id, { content: [{ type: "text", text: r.text }], isError: r.isError }), (err) => replyError(id, -32603, err instanceof Error ? err.message : String(err)))
            .finally(() => { ctx.lifecycle.pendingCalls -= 1; maybeExit(ctx.lifecycle); });
    },
};

export function startMcpServer(root = process.cwd(), dirOverride, version = readCurrentVersion(import.meta.url), opts = {}) {
    const lifecycle = { pendingCalls: 0, stdinEnded: false, exiting: false, onFlush: null };
    lifecycle.onFlush = () => maybeExit(lifecycle);
    flushListeners.add(lifecycle.onFlush);
    const sessionState = { seenSpans: {}, seenSpansByRepo: {}, roots: null, pendingRoots: null };
    const { requestRoots, pendingClientReqs } = createMcpRootsRequester(sessionState);
    const codeMode = opts?.legacyTools === true ? false : (opts?.codeMode !== undefined ? Boolean(opts.codeMode) : true);
    const ctx = { root, dirOverride, version, codeMode, sessionState, lifecycle, requestRoots, pendingClientReqs };
    const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
    rl.on("line", (line) => {
        const text = line.trim();
        if (!text) return;
        let msg;
        try { msg = JSON.parse(text); } catch { return replyError(null, -32700, "parse error"); }
        if (!msg || typeof msg !== "object" || Array.isArray(msg)) return replyError(null, -32600, "invalid request");
        if (msg.method === undefined && msg.id !== undefined) { pendingClientReqs.get(msg.id)?.(msg); return; }
        const isNotif = msg.id === undefined;
        try {
            const h = MCP_METHOD_HANDLERS[msg.method];
            if (h) h(msg.id, msg.params, ctx);
            else if (!isNotif) replyError(msg.id, -32601, `method not found: ${msg.method}`);
        } catch (err) {
            if (!isNotif) replyError(msg.id ?? null, -32603, err instanceof Error ? err.message : String(err));
        }
    });
    const onEnd = () => { lifecycle.stdinEnded = true; maybeExit(lifecycle); };
    rl.on("close", onEnd);
    process.stdin.on("end", () => { rl.close(); onEnd(); });
}
