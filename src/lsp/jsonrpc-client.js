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
const EXIT_FLUSH_MS = 150;
const CLIENT_CAPABILITIES = {
    textDocument: {
        synchronization: { dynamicRegistration: false, willSave: false, willSaveWaitUntil: false, didSave: true },
        publishDiagnostics: { relatedInformation: true, versionSupport: true },
        references: { dynamicRegistration: false },
        implementation: { dynamicRegistration: false },
    },
    workspace: { workspaceFolders: true, configuration: true },
};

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

/** Turns a 0-based LSP range into 1-based positions. Bad or missing numbers count as the start. */
function toOneBasedRange({ start, end = start }) {
    const line = Math.max(1, (Number.isInteger(start.line) ? start.line : 0) + 1);
    const col = Math.max(1, (Number.isInteger(start.character) ? start.character : 0) + 1);
    const endLine = Math.max(line, (Number.isInteger(end?.line) ? end.line : line - 1) + 1);
    const endCol = Math.max(1, (Number.isInteger(end?.character) ? end.character : col - 1) + 1);
    return { line, col, endLine, endCol };
}

function normalizeLspDiagnostic(diag, uri, fallbackSource) {
    const { line, col, endLine } = toOneBasedRange({ start: diag?.range?.start || {}, end: diag?.range?.end });
    return {
        uri,
        file: uriToFilePath(uri),
        line,
        col,
        endLine,
        severity: mapLspSeverity(diag?.severity),
        code: diag?.code != null ? String(diag.code) : null,
        message: String(diag?.message || "")
            .replace(/\s+/g, " ")
            .trim(),
        source: diag?.source ? String(diag.source) : fallbackSource,
    };
}

function normalizeLocations(result) {
    if (!result) return [];
    const out = [];
    for (const item of Array.isArray(result) ? result : [result]) {
        if (!item || typeof item !== "object") continue;
        // Support both Location ({ uri, range }) and LocationLink ({ targetUri, targetSelectionRange, targetRange })
        const uri = item.uri || item.targetUri;
        const range = item.range || item.targetSelectionRange || item.targetRange;
        if (!uri || !range?.start) continue;
        out.push({ uri, file: uriToFilePath(uri), ...toOneBasedRange(range) });
    }
    return out;
}

const docKeyOf = (absFile) => canonicalUriKey(filePathToUri(absFile));

/** The last published diagnostics of each file, and the callers that wait for newer ones. */
class DiagnosticStore {
    #records = new Map(); // docKey -> { uri, diagnostics, updatedAt, version, seq }
    #waiters = new Map(); // docKey -> Set<{ minVersion, sinceSeq, finish }>
    #seq = 0;

    get size() {
        return this.#records.size;
    }

    get(key) {
        return this.#records.get(key) || null;
    }

    all() {
        return [...this.#records.values()].flatMap((rec) => rec.diagnostics);
    }

    publish(uri, diagnostics, version) {
        const key = canonicalUriKey(uri);
        this.#records.set(key, { uri, diagnostics, updatedAt: Date.now(), version, seq: ++this.#seq });
        for (const waiter of this.#waiters.get(key) ?? []) {
            if (this.#isFresh(key, waiter)) waiter.finish(false);
        }
    }

    /** Resolves with the first diagnostics that are fresh enough, or with the latest known ones after `timeoutMs`. 0 means do not wait. */
    wait(key, { timeoutMs, minVersion, sinceSeq }) {
        if (this.#isFresh(key, { minVersion, sinceSeq })) return Promise.resolve(this.#result(key, false));
        if (timeoutMs === 0) return Promise.resolve(this.#result(key, true));
        return new Promise((res) => {
            if (!this.#waiters.has(key)) this.#waiters.set(key, new Set());
            const waiters = this.#waiters.get(key);
            const finish = (timedOut) => {
                clearTimeout(timer);
                waiters.delete(waiter);
                if (waiters.size === 0) this.#waiters.delete(key);
                res(this.#result(key, timedOut));
            };
            const timer = unrefTimer(setTimeout(finish, timeoutMs, true));
            const waiter = { minVersion, sinceSeq, finish };
            waiters.add(waiter);
        });
    }

    releaseWaiters() {
        for (const waiters of this.#waiters.values()) {
            for (const waiter of waiters) waiter.finish(true);
        }
    }

    #isFresh(key, { minVersion, sinceSeq }) {
        const rec = this.#records.get(key);
        if (!rec || rec.seq <= sinceSeq) return false;
        return minVersion <= 0 || rec.version == null || rec.version >= minVersion;
    }

    #result(key, timedOut) {
        const { diagnostics = [], updatedAt = 0, version = null, seq = 0 } = this.#records.get(key) ?? {};
        return { diagnostics, updatedAt, version, seq, timedOut };
    }
}

/** A JSON-RPC 2.0 LSP client bound to a spawned language server process. */
class JsonRpcLspClient {
    #child;
    #langId;
    #onExit;
    #nextId = 1;
    #pending = new Map(); // id -> { resolve, reject, timer, method }
    #documents = new Map(); // docKey -> { version, text }
    #diagnostics = new DiagnosticStore();
    #capabilities = null;
    #initialized = false;
    #closing = false;
    #exitInfo = null;
    #closed = false;
    #closeGraceTimer = null;
    #closePromise;
    #resolveClosed;
    #shutdownPromise = null;
    #onParentExit = () => this.#kill("SIGKILL");

    constructor({ bin, args = [], cwd = process.cwd(), langId = "lsp", onExit = null }) {
        this.#langId = langId;
        this.#onExit = onExit;
        this.#closePromise = new Promise((res) => {
            this.#resolveClosed = res;
        });
        this.#child = spawn(bin, args, {
            cwd,
            env: buildLspChildEnv(bin),
            stdio: ["pipe", "pipe", "pipe"],
            windowsHide: true,
            detached: process.platform !== "win32",
        });
        process.once("exit", this.#onParentExit);
        this.#listen();
    }

    get pid() {
        return this.#child.pid ?? null;
    }
    get initialized() {
        return this.#initialized;
    }
    get exited() {
        return this.#exitInfo !== null;
    }
    get capabilities() {
        return this.#capabilities;
    }
    get cachedFileCount() {
        return this.#diagnostics.size;
    }

    #listen() {
        const child = this.#child;
        const parser = createJsonRpcParser((msg) => this.#handleMessage(msg));
        child.stdout?.on("data", (chunk) => parser.push(chunk));
        // Nobody reads stderr, but a full pipe would block the server.
        child.stderr?.resume();
        // Swallow EPIPE on stdin if child exits mid-write
        child.stdin?.on("error", () => {});

        child.once("error", (error) => this.#finalizeExit({ code: null, signal: null, error }));
        child.once("exit", (code, signal) => {
            this.#exitInfo = { code, signal, error: null };
            process.off("exit", this.#onParentExit);
            if (this.#closed) return;
            // Wait briefly for 'close' so buffered stdout diagnostics flush cleanly before teardown.
            this.#closeGraceTimer = unrefTimer(
                setTimeout(() => {
                    this.#killGroup();
                    this.#finalizeExit(this.#exitInfo);
                }, EXIT_FLUSH_MS),
            );
        });
        child.once("close", (code, signal) => this.#finalizeExit(this.#exitInfo ?? { code, signal, error: null }));
    }

    #kill(signal) {
        killChildProcessTree(this.#child, signal, { detached: true });
    }

    #killGroup() {
        killChildProcessTree(this.#child, "SIGKILL", { detached: true, groupOnly: true });
    }

    #finalizeExit(info) {
        if (this.#closed) return;
        this.#closed = true;
        this.#exitInfo = info;
        clearTimeout(this.#closeGraceTimer);
        process.off("exit", this.#onParentExit);
        const err =
            info.error ?? new Error(`LSP server (${this.#langId}) exited (code=${info.code}, signal=${info.signal})`);
        for (const entry of this.#pending.values()) {
            clearTimeout(entry.timer);
            entry.reject(err);
        }
        this.#pending.clear();
        this.#diagnostics.releaseWaiters();
        const { stdin, stdout, stderr } = this.#child;
        for (const stream of [stdin, stdout, stderr]) stream?.destroy();
        this.#resolveClosed();
        this.#onExit?.();
    }

    #send(payload) {
        if (this.exited || !this.#child.stdin?.writable) return false;
        try {
            this.#child.stdin.write(encodeJsonRpcMessage(payload));
            return true;
        } catch {
            return false;
        }
    }

    #handleMessage(msg) {
        if (!msg || typeof msg !== "object") return;
        const hasId = msg.id != null;
        if (typeof msg.method !== "string") {
            if (hasId) this.#handleResponse(msg);
        } else if (hasId) {
            this.#handleServerRequest(msg);
        } else if (msg.method === "textDocument/publishDiagnostics" && msg.params?.uri) {
            const { uri: rawUri, diagnostics, version } = msg.params;
            const uri = String(rawUri);
            this.#diagnostics.publish(
                uri,
                (Array.isArray(diagnostics) ? diagnostics : []).map((d) =>
                    normalizeLspDiagnostic(d, uri, this.#langId),
                ),
                Number.isInteger(version) ? version : null,
            );
        }
    }

    #handleResponse({ id, result, error }) {
        const entry = this.#pending.get(id);
        if (!entry) return;
        clearTimeout(entry.timer);
        this.#pending.delete(id);
        if (!error) {
            entry.resolve(result);
            return;
        }
        const err = new Error(error.message || `LSP error on ${entry.method}`);
        err.code = error.code;
        err.data = error.data;
        entry.reject(err);
    }

    #handleServerRequest({ id, method, params }) {
        const items = Array.isArray(params?.items) ? params.items : [];
        const result = method === "workspace/configuration" ? items.map(() => ({})) : null;
        if (!this.#closing) this.#send({ jsonrpc: "2.0", id, result });
    }

    #request(method, params, { timeoutMs = 5000, allowClosing = false } = {}) {
        if (this.exited || (this.#closing && !allowClosing)) {
            return Promise.reject(new Error(`LSP server (${this.#langId}) unavailable before ${method}`));
        }
        const id = this.#nextId++;
        return new Promise((resolve, reject) => {
            const fail = (message) => {
                clearTimeout(timer);
                this.#pending.delete(id);
                reject(new Error(message));
            };
            const timer = unrefTimer(
                setTimeout(fail, timeoutMs, `LSP request ${method} timed out after ${timeoutMs}ms`),
            );
            this.#pending.set(id, { resolve, reject, timer, method });
            if (!this.#send({ jsonrpc: "2.0", id, method, params })) {
                fail(`Failed to write LSP request ${method} to stdin`);
            }
        });
    }

    #notify(method, params) {
        if (!this.#closing) this.#send({ jsonrpc: "2.0", method, params });
    }

    async initialize(rootUriOrPath, { timeoutMs = 15_000 } = {}) {
        const rootUri = filePathToUri(rootUriOrPath);
        const rootPath = uriToFilePath(rootUri);
        const params = {
            processId: process.pid,
            clientInfo: { name: "plexer", version: getClientVersion() },
            rootUri,
            rootPath,
            workspaceFolders: [{ uri: rootUri, name: basename(rootPath) || "workspace" }],
            capabilities: CLIENT_CAPABILITIES,
        };
        const result = await this.#request("initialize", params, { timeoutMs });
        this.#capabilities = result?.capabilities || {};
        this.#initialized = true;
        this.#notify("initialized", {});
        return result;
    }

    openOrUpdateDocument(absFile, text, languageId = this.#langId) {
        const uri = filePathToUri(absFile);
        const key = canonicalUriKey(uri);
        const content = String(text ?? "");
        const prev = this.#documents.get(key);
        if (prev?.text === content) return { uri, version: prev.version, opened: false, unchanged: true };

        const version = (prev?.version ?? 0) + 1;
        this.#documents.set(key, { version, text: content });
        if (prev) {
            const contentChanges = [{ text: content }];
            this.#notify("textDocument/didChange", { textDocument: { uri, version }, contentChanges });
        } else {
            this.#notify("textDocument/didOpen", { textDocument: { uri, languageId, version, text: content } });
        }
        return { uri, version, opened: !prev, unchanged: false };
    }

    saveDocument(absFile, text) {
        this.#notify("textDocument/didSave", { textDocument: { uri: filePathToUri(absFile) }, text });
    }

    hasDocument(absFile) {
        return this.#documents.has(docKeyOf(absFile));
    }

    /** The last record of one file, or the diagnostics of all files. */
    getDiagnostics(absFile = null) {
        return absFile ? this.#diagnostics.get(docKeyOf(absFile)) : this.#diagnostics.all();
    }

    getDiagSeq(absFile) {
        return this.getDiagnostics(absFile)?.seq || 0;
    }

    waitForDiagnostics(absFile, { timeoutMs = 400, minVersion = 0, sinceSeq = 0 } = {}) {
        const isUp = !this.exited && !this.#closing;
        return this.#diagnostics.wait(docKeyOf(absFile), { timeoutMs: isUp ? timeoutMs : 0, minVersion, sinceSeq });
    }

    async #locate(method, absFile, { line, character }, { timeoutMs = 600, context } = {}) {
        const params = {
            textDocument: { uri: filePathToUri(absFile) },
            position: { line: Math.max(0, line | 0), character: Math.max(0, character | 0) },
            context,
        };
        return normalizeLocations(await this.#request(method, params, { timeoutMs }));
    }

    references(absFile, line, character, { timeoutMs } = {}) {
        const context = { includeDeclaration: false };
        return this.#locate("textDocument/references", absFile, { line, character }, { timeoutMs, context });
    }

    implementation(absFile, line, character, { timeoutMs } = {}) {
        return this.#locate("textDocument/implementation", absFile, { line, character }, { timeoutMs });
    }

    shutdown({ timeoutMs = 1500 } = {}) {
        return (this.#shutdownPromise ??= this.#stop(timeoutMs));
    }

    async #stop(timeoutMs) {
        this.#closing = true;
        if (this.exited) return;
        if (this.#initialized) {
            try {
                await this.#request("shutdown", null, { timeoutMs: Math.min(timeoutMs, 700), allowClosing: true });
            } catch {
                /* proceed to exit/kill */
            }
            this.#send({ jsonrpc: "2.0", method: "exit", params: null });
        } else {
            this.#kill("SIGTERM");
        }
        if (this.exited) return;

        if (!(await this.#closesWithin(Math.max(100, Math.min(timeoutMs, 600))))) {
            if (!this.exited) this.#kill("SIGTERM");
            await this.#closesWithin(300);
            if (!this.exited) {
                this.#kill("SIGKILL");
                await this.#closesWithin(200);
            }
        }
        this.#killGroup();
    }

    async #closesWithin(ms) {
        let timer;
        await Promise.race([
            this.#closePromise,
            new Promise((res) => {
                timer = unrefTimer(setTimeout(res, ms));
            }),
        ]);
        clearTimeout(timer);
        return this.#closed;
    }
}

export function createJsonRpcLspClient(options) {
    if (!options?.bin) throw new Error("createJsonRpcLspClient requires a `bin` executable");
    return new JsonRpcLspClient(options);
}
