/** Minimal language-server client over stdio, for building frozen answers. */
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

export class LanguageServer {
    #next = 1;
    #pending = new Map();
    #buffer = Buffer.alloc(0);
    diagnostics = new Map();

    constructor(command, args, root, settings = {}) {
        this.root = root;
        this.settings = settings;
        this.process = spawn(command, args, { cwd: root, stdio: ["pipe", "pipe", "ignore"] });
        this.process.stdout.on("data", (chunk) => this.#read(chunk));
        this.process.on("exit", (code) => {
            for (const { reject } of this.#pending.values()) reject(new Error(`${command} exited with ${code}`));
        });
    }

    #read(chunk) {
        this.#buffer = Buffer.concat([this.#buffer, chunk]);
        for (;;) {
            const header = this.#buffer.indexOf("\r\n\r\n");
            if (header < 0) return;
            const length = Number(/Content-Length: (\d+)/i.exec(this.#buffer.subarray(0, header))[1]);
            if (this.#buffer.length < header + 4 + length) return;
            this.#receive(JSON.parse(this.#buffer.subarray(header + 4, header + 4 + length)));
            this.#buffer = this.#buffer.subarray(header + 4 + length);
        }
    }

    #receive(message) {
        if (message.method === "textDocument/publishDiagnostics")
            this.diagnostics.set(message.params.uri, message.params.diagnostics);
        if (message.method && message.id !== undefined) {
            const items = message.params?.items;
            const result =
                message.method === "workspace/configuration"
                    ? items.map((item) => (item.section ? (this.settings[item.section] ?? null) : this.settings))
                    : null;
            this.#send({ id: message.id, result });
        } else if (this.#pending.has(message.id)) {
            const { resolve, reject } = this.#pending.get(message.id);
            this.#pending.delete(message.id);
            if (message.error) reject(new Error(message.error.message));
            else resolve(message.result);
        }
    }

    #send(message) {
        const body = JSON.stringify({ jsonrpc: "2.0", ...message });
        this.process.stdin.write(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
    }

    notify(method, params) {
        this.#send({ method, params });
    }

    request(method, params) {
        const id = this.#next++;
        this.#send({ id, method, params });
        return new Promise((resolve, reject) => this.#pending.set(id, { resolve, reject }));
    }

    uri(file) {
        return pathToFileURL(join(this.root, file)).href;
    }

    async start(capabilities = {}) {
        const rootUri = pathToFileURL(this.root).href;
        const result = await this.request("initialize", {
            processId: process.pid,
            rootUri,
            workspaceFolders: [{ uri: rootUri, name: "project" }],
            capabilities,
        });
        this.notify("initialized", {});
        return result;
    }

    open(file, languageId) {
        this.notify("textDocument/didOpen", {
            textDocument: {
                uri: this.uri(file),
                languageId,
                version: 1,
                text: readFileSync(join(this.root, file), "utf8"),
            },
        });
    }

    stop() {
        this.process.removeAllListeners("exit");
        this.process.kill();
    }
}
