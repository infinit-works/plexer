/**
 * Zero-Dependency Content-Length Framed JSON-RPC 2.0 LSP Client (`src/lsp/jsonrpc-client.js`).
 * Handles partial/multi-message Buffer chunks (UTF-8 byte length), per-request timeouts,
 * LSP lifecycle, publishDiagnostics capture, references, implementation, and clean shutdown.
 */
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { killChildProcessTree } from "../util/process.js";
import { fileUriToPath } from "../util/paths.js";

export { killChildProcessTree };

const HEADER_SEP = Buffer.from("\r\n\r\n", "ascii");
const MAX_FRAME_BYTES = 32 * 1024 * 1024;
const MAX_STDERR_BYTES = 4096;
let cachedClientVersion = null;
function getClientVersion() {
    if (cachedClientVersion !== null) return cachedClientVersion;
    try {
        const pkg = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"));
        cachedClientVersion = typeof pkg?.version === "string" && pkg.version ? pkg.version : "4.0.0";
    } catch {
        cachedClientVersion = "4.0.0";
    }
    return cachedClientVersion;
}

const unrefTimer = (t) => {
    if (typeof t?.unref === "function") t.unref();
    return t;
};

/**
 * Derive a safe child environment for spawned LSP / CLI binaries.
 * When `bin` resolves inside `<root>/.rokit/bin/<tool>` and `ROKIT_ROOT` is
 * unset, inject `ROKIT_ROOT=<root>` so Rokit shims cannot recursively invoke
 * themselves on PATH if a caller overrode `HOME` to a sterile directory.
 */
export function buildLspChildEnv(bin, baseEnv = process.env) {
    if (!bin || baseEnv?.ROKIT_ROOT) return baseEnv;
    const binDir = dirname(String(bin));
    const parentDir = dirname(binDir);
    if (basename(binDir) === "bin" && basename(parentDir) === ".rokit") {
        return { ...baseEnv, ROKIT_ROOT: parentDir };
    }
    return baseEnv;
}

export function filePathToUri(absFile) {
    if (!absFile) return "";
    const str = String(absFile);
    if (str.startsWith("file://")) return str;
    return pathToFileURL(resolve(str)).href;
}

function uriToFilePath(uri) {
    return fileUriToPath(uri) || "";
}

export function canonicalUriKey(uri) {
    if (!uri) return "";
    if (uri.startsWith("file://")) {
        try {
            const p = resolve(fileURLToPath(uri));
            return process.platform === "win32" ? p.toLowerCase() : p;
        } catch {
            return uri;
        }
    }
    return resolve(uri);
}

/**
 * Encode a JSON-RPC message with exact UTF-8 byte Content-Length framing.
 */
export function encodeJsonRpcMessage(payload) {
    const body = Buffer.from(JSON.stringify(payload), "utf8");
    const header = Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, "ascii");
    return Buffer.concat([header, body]);
}

/**
 * Incremental Buffer-based JSON-RPC 2.0 Content-Length stream parser.
 * Properly handles multi-byte UTF-8 characters split across chunks and multiple
 * messages coalesced into a single chunk.
 */
export function createJsonRpcParser(onMessage, onError = null) {
    let chunks = [];
    let totalLen = 0;

    const flatten = () => {
        if (chunks.length === 0) return Buffer.alloc(0);
        if (chunks.length === 1) return chunks[0];
        const merged = Buffer.concat(chunks, totalLen);
        chunks = [merged];
        return merged;
    };

    const consume = (n) => {
        if (n <= 0) return;
        if (n >= totalLen) {
            chunks = [];
            totalLen = 0;
            return;
        }
        let rem = n;
        while (rem > 0 && chunks.length > 0) {
            const head = chunks[0];
            if (head.length <= rem) {
                rem -= head.length;
                chunks.shift();
            } else {
                chunks[0] = head.subarray(rem);
                rem = 0;
            }
        }
        totalLen -= n;
    };

    return {
        push(chunk) {
            if (!chunk || chunk.length === 0) return;
            const incoming = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            chunks.push(incoming);
            totalLen += incoming.length;

            while (totalLen > 0) {
                const buf = flatten();
                const headerEnd = buf.indexOf(HEADER_SEP);
                if (headerEnd === -1) {
                    if (totalLen > 64 * 1024) {
                        chunks = [];
                        totalLen = 0;
                        onError?.(new Error("LSP header exceeded 64KB without terminator"));
                    }
                    return;
                }

                const headerText = buf.subarray(0, headerEnd).toString("ascii");
                const match = /^content-length:\s*(\d+)\s*$/im.exec(headerText);
                const bodyStart = headerEnd + HEADER_SEP.length;

                if (!match) {
                    consume(bodyStart);
                    onError?.(new Error(`Missing Content-Length header: ${headerText.slice(0, 120)}`));
                    continue;
                }

                const contentLength = Number.parseInt(match[1], 10);
                if (!Number.isFinite(contentLength) || contentLength < 0 || contentLength > MAX_FRAME_BYTES) {
                    consume(bodyStart);
                    onError?.(new Error(`Invalid Content-Length: ${match[1]}`));
                    continue;
                }

                if (totalLen < bodyStart + contentLength) return;

                const bodyBuf = buf.subarray(bodyStart, bodyStart + contentLength);
                consume(bodyStart + contentLength);

                let msg;
                try {
                    msg = JSON.parse(bodyBuf.toString("utf8"));
                } catch (err) {
                    onError?.(err);
                    continue;
                }
                onMessage(msg);
            }
        },
        reset() {
            chunks = [];
            totalLen = 0;
        },
    };
}

function mapLspSeverity(num) {
    if (num === 1) return "error";
    if (num === 2) return "warning";
    return "info";
}

function normalizeLspDiagnostic(diag, uri, fallbackSource = "lsp") {
    const start = diag?.range?.start || {};
    const end = diag?.range?.end || start;
    const line = Math.max(1, (Number.isInteger(start.line) ? start.line : 0) + 1);
    const col = Math.max(1, (Number.isInteger(start.character) ? start.character : 0) + 1);
    const endLine = Math.max(line, (Number.isInteger(end.line) ? end.line : line - 1) + 1);
    const code = diag?.code != null ? String(diag.code) : null;
    return {
        uri,
        file: uriToFilePath(uri),
        line,
        col,
        endLine,
        severity: mapLspSeverity(diag?.severity),
        code,
        message: String(diag?.message || "")
            .replace(/\s+/g, " ")
            .trim(),
        source: diag?.source ? String(diag.source) : fallbackSource,
    };
}

function normalizeLocations(result) {
    if (!result) return [];
    const items = Array.isArray(result) ? result : [result];
    const out = [];
    for (const item of items) {
        if (!item || typeof item !== "object") continue;
        // Support both Location ({ uri, range }) and LocationLink ({ targetUri, targetSelectionRange, targetRange })
        const uri = item.uri || item.targetUri;
        const range = item.range || item.targetSelectionRange || item.targetRange;
        if (!uri || !range?.start) continue;
        const start = range.start;
        const end = range.end || start;
        const line = Math.max(1, (Number.isInteger(start.line) ? start.line : 0) + 1);
        const col = Math.max(1, (Number.isInteger(start.character) ? start.character : 0) + 1);
        const endLine = Math.max(line, (Number.isInteger(end.line) ? end.line : line - 1) + 1);
        const endCol = Math.max(1, (Number.isInteger(end.character) ? end.character : col - 1) + 1);
        out.push({
            uri,
            file: uriToFilePath(uri),
            line,
            col,
            endLine,
            endCol,
        });
    }
    return out;
}

/**
 * Create a JSON-RPC 2.0 LSP client bound to a spawned language server process.
 */
export function createJsonRpcLspClient({
    bin,
    args = [],
    cwd = process.cwd(),
    env = process.env,
    langId = "lsp",
    onExit = null,
    onDiagnostics = null,
} = {}) {
    if (!bin) throw new Error("createJsonRpcLspClient requires a `bin` executable");

    const useDetachedGroup = process.platform !== "win32";
    const childEnv = buildLspChildEnv(bin, env);
    const child = spawn(bin, args, {
        cwd,
        env: childEnv,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
        detached: useDetachedGroup,
    });

    const onParentExit = () => {
        killChildProcessTree(child, "SIGKILL", { detached: useDetachedGroup });
    };
    process.once("exit", onParentExit);

    let nextId = 1;
    let diagSeq = 0;
    let initialized = false;
    let exited = false;
    let closing = false;
    let exitInfo = null;
    let shutdownPromise = null;
    let serverCapabilities = null;
    let stderrTail = "";

    const pending = new Map(); // id -> { resolve, reject, timer, method }
    const docVersions = new Map(); // canonicalKey -> version
    const docTexts = new Map(); // canonicalKey -> last-sent text
    const diagnosticsByKey = new Map(); // canonicalKey -> { uri, diagnostics, updatedAt, version, seq }
    const diagWaiters = new Map(); // canonicalKey -> Set<{ minVersion, sinceSeq, resolve, timer }>

    let resolveExitWait;
    const exitPromise = new Promise((res) => {
        resolveExitWait = res;
    });

    function sendRaw(payload, { allowClosing = false } = {}) {
        if (exited || (closing && !allowClosing) || !child.stdin || child.stdin.destroyed || !child.stdin.writable) {
            return false;
        }
        try {
            child.stdin.write(encodeJsonRpcMessage(payload));
            return true;
        } catch (err) {
            if (err instanceof Error || typeof err?.code === "string") {
                return false;
            }
            throw err;
        }
    }

    function rejectAllPending(err) {
        for (const [id, entry] of pending) {
            clearTimeout(entry.timer);
            pending.delete(id);
            entry.reject(err);
        }
        for (const [key, set] of diagWaiters) {
            for (const waiter of set) {
                clearTimeout(waiter.timer);
                const cached = diagnosticsByKey.get(key);
                waiter.resolve({
                    diagnostics: cached ? cached.diagnostics : [],
                    updatedAt: cached ? cached.updatedAt : 0,
                    version: cached ? cached.version : null,
                    timedOut: true,
                });
            }
            diagWaiters.delete(key);
        }
    }

    function handleServerRequest(msg) {
        const { id, method, params } = msg;
        if (method === "workspace/configuration") {
            const items = Array.isArray(params?.items) ? params.items : [];
            sendRaw({ jsonrpc: "2.0", id, result: items.map(() => ({})) });
            return;
        }
        sendRaw({ jsonrpc: "2.0", id, result: null });
    }

    function handleNotification(msg) {
        if (msg.method !== "textDocument/publishDiagnostics") return;
        const params = msg.params;
        if (!params || !params.uri) return;

        const uri = String(params.uri);
        const key = canonicalUriKey(uri);
        const rawList = Array.isArray(params.diagnostics) ? params.diagnostics : [];
        const normalized = rawList.map((d) => normalizeLspDiagnostic(d, uri, langId));
        const version = Number.isInteger(params.version) ? params.version : null;
        const seq = ++diagSeq;
        const record = {
            uri,
            diagnostics: normalized,
            updatedAt: Date.now(),
            version,
            seq,
        };
        diagnosticsByKey.set(key, record);

        const waiters = diagWaiters.get(key);
        if (waiters && waiters.size > 0) {
            for (const waiter of [...waiters]) {
                const versionOk =
                    waiter.minVersion <= 0 || (version != null ? version >= waiter.minVersion : seq > waiter.sinceSeq);
                const seqOk = seq > waiter.sinceSeq;
                if (versionOk && seqOk) {
                    clearTimeout(waiter.timer);
                    waiters.delete(waiter);
                    waiter.resolve({
                        diagnostics: record.diagnostics,
                        updatedAt: record.updatedAt,
                        version: record.version,
                        seq: record.seq,
                        timedOut: false,
                    });
                }
            }
            if (waiters.size === 0) diagWaiters.delete(key);
        }

        if (typeof onDiagnostics === "function") {
            try {
                onDiagnostics(record);
            } catch {
                /* ignore listener errors */
            }
        }
    }

    function handleMessage(msg) {
        if (!msg || typeof msg !== "object") return;
        const hasId = Object.prototype.hasOwnProperty.call(msg, "id") && msg.id !== undefined && msg.id !== null;
        const hasMethod = typeof msg.method === "string";

        if (hasId && !hasMethod) {
            const entry = pending.get(msg.id);
            if (!entry) return;
            clearTimeout(entry.timer);
            pending.delete(msg.id);
            if (msg.error) {
                const err = new Error(msg.error.message || `LSP error on ${entry.method}`);
                err.code = msg.error.code;
                err.data = msg.error.data;
                entry.reject(err);
            } else {
                entry.resolve(msg.result);
            }
            return;
        }

        if (hasId && hasMethod) {
            handleServerRequest(msg);
            return;
        }

        if (hasMethod) {
            handleNotification(msg);
        }
    }

    const appendStderr = (text) => {
        stderrTail += text;
        if (stderrTail.length > MAX_STDERR_BYTES) stderrTail = stderrTail.slice(-MAX_STDERR_BYTES);
    };
    const parser = createJsonRpcParser(handleMessage, (err) => {
        appendStderr(`\n[jsonrpc parse error] ${err?.message || err}`);
    });

    child.stdout?.on("data", (chunk) => {
        parser.push(chunk);
    });

    child.stderr?.on("data", (chunk) => {
        appendStderr(chunk.toString("utf8"));
    });

    // Swallow EPIPE on stdin if child exits mid-write
    child.stdin?.on("error", () => {});

    let closed = false;
    let closeGraceTimer = null;
    function finalizeExited(info, killGroup = false) {
        if (closed) return;
        closed = true;
        exited = true;
        exitInfo = info;
        if (closeGraceTimer) {
            clearTimeout(closeGraceTimer);
            closeGraceTimer = null;
        }
        process.off("exit", onParentExit);
        if (killGroup && useDetachedGroup) {
            killChildProcessTree(child, "SIGKILL", { detached: true, groupOnly: true });
        }
        const err =
            info.error instanceof Error
                ? info.error
                : new Error(`LSP server (${langId}) exited (code=${info.code}, signal=${info.signal})`);
        rejectAllPending(err);
        try {
            child.stdin?.destroy();
        } catch {
            /* ignore */
        }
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
        resolveExitWait(info);
        if (typeof onExit === "function") {
            try {
                onExit(info);
            } catch {
                /* ignore */
            }
        }
    }

    child.once("error", (error) => {
        finalizeExited({ code: null, signal: null, error }, false);
    });

    child.once("exit", (code, signal) => {
        exited = true;
        exitInfo = { code, signal, error: null };
        process.off("exit", onParentExit);
        // Wait briefly for 'close' so buffered stdout diagnostics flush cleanly before teardown.
        if (!closed && !closeGraceTimer) {
            closeGraceTimer = unrefTimer(
                setTimeout(() => {
                    finalizeExited(exitInfo, true);
                }, 150),
            );
        }
    });

    child.once("close", (code, signal) => {
        finalizeExited(exitInfo ?? { code, signal, error: null }, false);
    });

    function request(method, params, { timeoutMs = 5000, allowClosing = false } = {}) {
        if (exited || (closing && !allowClosing)) {
            return Promise.reject(new Error(`LSP server (${langId}) unavailable before ${method}`));
        }
        const id = nextId++;
        return new Promise((res, rej) => {
            const timer = unrefTimer(
                setTimeout(() => {
                    if (!pending.has(id)) return;
                    pending.delete(id);
                    rej(new Error(`LSP request ${method} timed out after ${timeoutMs}ms`));
                }, timeoutMs),
            );

            pending.set(id, { resolve: res, reject: rej, timer, method });
            const ok = sendRaw({ jsonrpc: "2.0", id, method, params }, { allowClosing });
            if (!ok) {
                clearTimeout(timer);
                pending.delete(id);
                rej(new Error(`Failed to write LSP request ${method} to stdin`));
            }
        });
    }

    function notify(method, params, { allowClosing = false } = {}) {
        return sendRaw({ jsonrpc: "2.0", method, params }, { allowClosing });
    }

    async function initialize(rootUriOrPath, { timeoutMs = 15_000, initializationOptions = undefined } = {}) {
        const rootUri = filePathToUri(rootUriOrPath);
        const rootPath = uriToFilePath(rootUri);
        const result = await request(
            "initialize",
            {
                processId: process.pid,
                clientInfo: { name: "plexer", version: getClientVersion() },
                rootUri,
                rootPath,
                workspaceFolders: [{ uri: rootUri, name: basename(rootPath) || "workspace" }],
                capabilities: {
                    textDocument: {
                        synchronization: {
                            dynamicRegistration: false,
                            willSave: false,
                            willSaveWaitUntil: false,
                            didSave: true,
                        },
                        publishDiagnostics: {
                            relatedInformation: true,
                            versionSupport: true,
                        },
                        references: { dynamicRegistration: false },
                        implementation: { dynamicRegistration: false },
                    },
                    workspace: {
                        workspaceFolders: true,
                        configuration: true,
                    },
                },
                ...(initializationOptions !== undefined ? { initializationOptions } : {}),
            },
            { timeoutMs },
        );

        serverCapabilities = result?.capabilities || {};
        initialized = true;
        notify("initialized", {});
        return result;
    }

    function openOrUpdateDocument(absFile, text, languageId = langId) {
        const uri = filePathToUri(absFile);
        const key = canonicalUriKey(uri);
        const content = String(text ?? "");
        const prev = docVersions.get(key) || 0;

        if (prev === 0) {
            const version = 1;
            docVersions.set(key, version);
            docTexts.set(key, content);
            notify("textDocument/didOpen", {
                textDocument: { uri, languageId, version, text: content },
            });
            return { uri, version, opened: true, unchanged: false };
        }

        if (docTexts.get(key) === content) {
            return { uri, version: prev, opened: false, unchanged: true };
        }

        const version = prev + 1;
        docVersions.set(key, version);
        docTexts.set(key, content);
        notify("textDocument/didChange", {
            textDocument: { uri, version },
            contentChanges: [{ text: content }],
        });
        return { uri, version, opened: false, unchanged: false };
    }

    function saveDocument(absFile, text) {
        const uri = filePathToUri(absFile);
        const params = { textDocument: { uri } };
        if (typeof text === "string") params.text = text;
        notify("textDocument/didSave", params);
        return { uri };
    }

    function getDiagnostics(absFile = null) {
        if (absFile) {
            const key = canonicalUriKey(filePathToUri(absFile));
            return diagnosticsByKey.get(key) || null;
        }
        const all = [];
        for (const rec of diagnosticsByKey.values()) {
            for (const d of rec.diagnostics) all.push(d);
        }
        return all;
    }

    function getDiagSeq(absFile) {
        const key = canonicalUriKey(filePathToUri(absFile));
        return diagnosticsByKey.get(key)?.seq || 0;
    }

    function hasDocument(absFile) {
        const key = canonicalUriKey(filePathToUri(absFile));
        return docVersions.has(key);
    }

    function waitForDiagnostics(absFile, { timeoutMs = 400, minVersion = 0, sinceSeq = 0 } = {}) {
        const uri = filePathToUri(absFile);
        const key = canonicalUriKey(uri);
        const existing = diagnosticsByKey.get(key);

        if (existing) {
            const versionOk =
                minVersion <= 0 ||
                (existing.version != null ? existing.version >= minVersion : existing.seq > sinceSeq);
            const seqOk = sinceSeq <= 0 || existing.seq > sinceSeq;
            if (versionOk && seqOk) {
                return Promise.resolve({
                    diagnostics: existing.diagnostics,
                    updatedAt: existing.updatedAt,
                    version: existing.version,
                    seq: existing.seq,
                    timedOut: false,
                });
            }
        }

        if (exited || closing) {
            return Promise.resolve({
                diagnostics: existing ? existing.diagnostics : [],
                updatedAt: existing ? existing.updatedAt : 0,
                version: existing ? existing.version : null,
                seq: existing ? existing.seq : 0,
                timedOut: true,
            });
        }

        return new Promise((res) => {
            let set = diagWaiters.get(key);
            if (!set) {
                set = new Set();
                diagWaiters.set(key, set);
            }
            const waiter = {
                minVersion,
                sinceSeq,
                resolve: res,
                timer: null,
            };
            waiter.timer = unrefTimer(
                setTimeout(() => {
                    set.delete(waiter);
                    if (set.size === 0) diagWaiters.delete(key);
                    const latest = diagnosticsByKey.get(key);
                    res({
                        diagnostics: latest ? latest.diagnostics : [],
                        updatedAt: latest ? latest.updatedAt : 0,
                        version: latest ? latest.version : null,
                        seq: latest ? latest.seq : 0,
                        timedOut: true,
                    });
                }, timeoutMs),
            );
            set.add(waiter);
        });
    }

    async function references(absFile, line0, col0, { timeoutMs = 600, includeDeclaration = false } = {}) {
        const uri = filePathToUri(absFile);
        const result = await request(
            "textDocument/references",
            {
                textDocument: { uri },
                position: { line: Math.max(0, line0 | 0), character: Math.max(0, col0 | 0) },
                context: { includeDeclaration: Boolean(includeDeclaration) },
            },
            { timeoutMs },
        );
        return normalizeLocations(result);
    }

    async function implementation(absFile, line0, col0, { timeoutMs = 600 } = {}) {
        const uri = filePathToUri(absFile);
        const result = await request(
            "textDocument/implementation",
            {
                textDocument: { uri },
                position: { line: Math.max(0, line0 | 0), character: Math.max(0, col0 | 0) },
            },
            { timeoutMs },
        );
        return normalizeLocations(result);
    }

    function shutdown({ timeoutMs = 1500 } = {}) {
        if (shutdownPromise) return shutdownPromise;
        closing = true;

        shutdownPromise = (async () => {
            if (exited) return exitInfo;

            if (initialized) {
                try {
                    await request("shutdown", null, { timeoutMs: Math.min(timeoutMs, 700), allowClosing: true });
                } catch {
                    /* proceed to exit/kill */
                }
                notify("exit", null, { allowClosing: true });
            } else {
                killChildProcessTree(child, "SIGTERM", { detached: useDetachedGroup });
            }

            if (exited) return exitInfo;

            const graceMs = Math.max(100, Math.min(timeoutMs, 600));
            let termTimer = null;
            let killTimer = null;

            await Promise.race([
                exitPromise,
                new Promise((res) => {
                    termTimer = unrefTimer(
                        setTimeout(() => {
                            if (!exited) {
                                killChildProcessTree(child, "SIGTERM", { detached: useDetachedGroup });
                            }
                            killTimer = unrefTimer(
                                setTimeout(() => {
                                    if (!exited) {
                                        killChildProcessTree(child, "SIGKILL", { detached: useDetachedGroup });
                                    }
                                    res();
                                }, 300),
                            );
                        }, graceMs),
                    );
                }),
            ]);

            if (termTimer) clearTimeout(termTimer);
            if (killTimer) clearTimeout(killTimer);

            if (!exited) {
                killChildProcessTree(child, "SIGKILL", { detached: useDetachedGroup });
                await Promise.race([
                    exitPromise,
                    new Promise((res) => {
                        unrefTimer(setTimeout(res, 200));
                    }),
                ]);
            }
            if (useDetachedGroup) {
                killChildProcessTree(child, "SIGKILL", { detached: true, groupOnly: true });
            }
            return exitInfo;
        })();

        return shutdownPromise;
    }

    return {
        get pid() {
            return child.pid ?? null;
        },
        get initialized() {
            return initialized;
        },
        get exited() {
            return exited;
        },
        get capabilities() {
            return serverCapabilities;
        },
        get stderr() {
            return stderrTail;
        },
        get cachedFileCount() {
            return diagnosticsByKey.size;
        },
        request,
        notify,
        initialize,
        openOrUpdateDocument,
        saveDocument,
        getDiagnostics,
        getDiagSeq,
        hasDocument,
        waitForDiagnostics,
        references,
        implementation,
        shutdown,
    };
}
