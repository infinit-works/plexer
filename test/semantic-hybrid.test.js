import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { Worker } from "node:worker_threads";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildGraph } from "../src/index.js";
import { contextDirFor } from "../src/context/node-file.js";
import { getAllAskEmbeddings, openSqliteStore } from "../src/storage/sqlite-store.js";
import {
    DEFAULT_SEMANTIC_MODEL,
    ask,
    askAsync,
    buildAskEmbeddings,
    formatAsk,
} from "../src/ask/ask.js";

const tmpDirs = [];
const servers = [];

function makeTempRepo() {
    const dir = mkdtempSync(join(tmpdir(), "plexer-semantic-test-"));
    tmpDirs.push(dir);
    mkdirSync(join(dir, "src/crypto"), { recursive: true });
    mkdirSync(join(dir, "src/auth"), { recursive: true });
    mkdirSync(join(dir, "src/billing"), { recursive: true });

    writeFileSync(
        join(dir, "src/crypto/digest.js"),
        [
            "/**",
            " * Verify salted verifier output against raw user input.",
            " */",
            "export function argon2VerifyDigest(storedVerifier, rawInput) {",
            "    if (!storedVerifier || !rawInput) return false;",
            "    return storedVerifier.endsWith(String(rawInput.length));",
            "}",
            "",
        ].join("\n"),
    );

    writeFileSync(
        join(dir, "src/auth/middleware.js"),
        [
            "import { argon2VerifyDigest } from '../crypto/digest.js';",
            "// Note: comment mentioning argon2VerifyDigest('fake', 'comment') should NOT be quoted as a call site.",
            "export function attachSessionMiddleware(req) {",
            "    const label = 'argon2VerifyDigest(in, string)';",
            "    if (!req?.secret || !req?.verifier) return Boolean(label && false);",
            "    return argon2VerifyDigest(req.verifier, req.secret);",
            "}",
            "",
        ].join("\n"),
    );

    writeFileSync(
        join(dir, "src/billing/invoice.js"),
        [
            "export function reconcileMonthlyLedger(entries) {",
            "    let sum = 0;",
            "    for (const item of entries) sum += Number(item?.cents ?? 0);",
            "    return sum;",
            "}",
            "",
        ].join("\n"),
    );

    return dir;
}

const workers = [];

function deterministicMockVec(text) {
    const t = String(text).toLowerCase();
    if (/(argon2|digest|verify|credential|password|cryptographic|hashing|verifier)/.test(t))
        return [1, 0, 0, 0, 0, 0, 0, 0];
    if (/(reconcile|invoice|ledger|billing|cents)/.test(t))
        return [0, 1, 0, 0, 0, 0, 0, 0];
    if (/(middleware|session|attach)/.test(t))
        return [0, 0, 1, 0, 0, 0, 0, 0];
    return [0, 0, 0, 0, 0, 0, 0, 1];
}

async function startMockEmbeddingServer() {
    const hits = [];
    const srv = createServer((req, res) => {
        const chunks = [];
        req.on("data", (c) => chunks.push(c));
        req.on("end", () => {
            const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
            hits.push({ url: req.url, body });
            if (req.url === "/api/embed") {
                const inputs = Array.isArray(body.input) ? body.input : [body.input];
                res.writeHead(200, { "content-type": "application/json" });
                res.end(JSON.stringify({
                    model: body.model,
                    embeddings: inputs.map(deterministicMockVec),
                }));
                return;
            }
            if (req.url === "/v1/embeddings") {
                const inputs = Array.isArray(body.input) ? body.input : [body.input];
                res.writeHead(200, { "content-type": "application/json" });
                res.end(JSON.stringify({
                    data: inputs.map((txt, index) => ({
                        index,
                        embedding: deterministicMockVec(txt),
                    })),
                }));
                return;
            }
            res.writeHead(404);
            res.end();
        });
    });
    await new Promise((resolveListen) => srv.listen(0, "127.0.0.1", resolveListen));
    servers.push(srv);
    const addr = srv.address();
    return { baseUrl: `http://127.0.0.1:${addr.port}`, hits };
}

async function startThreadedMockEmbeddingServer() {
    const serverWorker = new Worker(`
        const { createServer } = require("node:http");
        const { parentPort } = require("node:worker_threads");
        function vec(text) {
            const t = String(text).toLowerCase();
            if (/(argon2|digest|verify|credential|password|cryptographic|hashing|verifier)/.test(t))
                return [1, 0, 0, 0, 0, 0, 0, 0];
            if (/(reconcile|invoice|ledger|billing|cents)/.test(t))
                return [0, 1, 0, 0, 0, 0, 0, 0];
            return [0, 0, 0, 0, 0, 0, 0, 1];
        }
        const srv = createServer((req, res) => {
            const chunks = [];
            req.on("data", (c) => chunks.push(c));
            req.on("end", () => {
                const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
                const inputs = Array.isArray(body.input) ? body.input : [body.input];
                res.writeHead(200, { "content-type": "application/json" });
                if (req.url === "/api/embed") {
                    res.end(JSON.stringify({ model: body.model, embeddings: inputs.map(vec) }));
                } else {
                    res.end(JSON.stringify({ data: inputs.map((txt, index) => ({ index, embedding: vec(txt) })) }));
                }
            });
        });
        srv.listen(0, "127.0.0.1", () => parentPort.postMessage({ port: srv.address().port }));
    `, { eval: true });
    workers.push(serverWorker);
    const { port } = await new Promise((r) => serverWorker.once("message", r));
    return { baseUrl: `http://127.0.0.1:${port}` };
}

function makeMonorepo() {
    const dir = mkdtempSync(join(tmpdir(), "plexer-semantic-mono-"));
    tmpDirs.push(dir);
    mkdirSync(join(dir, "packages/auth/src"), { recursive: true });
    mkdirSync(join(dir, "packages/billing/src"), { recursive: true });
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "mono", workspaces: ["packages/*"] }));
    writeFileSync(
        join(dir, "packages/auth/src/digest.js"),
        "export function argon2VerifyDigest(storedVerifier, rawInput) {\n    return Boolean(storedVerifier && rawInput);\n}\n",
    );
    writeFileSync(
        join(dir, "packages/billing/src/invoice.js"),
        "export function reconcileMonthlyLedger(entries) {\n    return Array.isArray(entries) ? entries.length : 0;\n}\n",
    );
    return dir;
}

afterEach(async () => {
    while (workers.length > 0) {
        await workers.pop().terminate();
    }
    while (servers.length > 0) {
        const s = servers.pop();
        await new Promise((r) => s.close(() => r()));
    }
    while (tmpDirs.length > 0) {
        const d = tmpDirs.pop();
        rmSync(d, { recursive: true, force: true });
    }
});

describe("semantic hybrid retrieval + direct SQLite v4 call-sites", () => {
    it("quotes real AST EdgeV1.sites call-sites without false comment or string matches", async () => {
        const dir = makeTempRepo();
        await buildGraph(dir);

        const res = ask(dir, "where is argon2VerifyDigest used", { source: true });
        assert.ok(res.hits.length > 0, "expected hits for argon2VerifyDigest");
        const top = res.hits[0];
        assert.ok(Array.isArray(top.callSites) && top.callSites.length > 0, "expected direct callSites on top hit");
        const joined = top.callSites.join("\n");
        assert.match(joined, /return argon2VerifyDigest\(req\.verifier, req\.secret\)/, "expected real AST call line");
        assert.doesNotMatch(joined, /comment mentioning/, "must NOT quote commented-out call site");
        assert.doesNotMatch(joined, /const label =/, "must NOT quote string literal mention");
        const formatted = formatAsk(res);
        assert.ok(formatted.includes("call sites ("));
    });

    it("persists quantized int8 ask_embeddings incrementally offline and rescues vocabulary-mismatched queries", async () => {
        const dir = makeTempRepo();
        await buildGraph(dir);

        const first = await buildAskEmbeddings(dir);
        assert.equal(first.model, DEFAULT_SEMANTIC_MODEL);
        assert.equal(first.provider, "offline-fallback");
        assert.ok(first.embedded > 0 && first.embedded === first.totalNodes);

        const second = await buildAskEmbeddings(dir);
        assert.equal(second.embedded, 0, "incremental run with unchanged body_hash should skip re-embedding");
        assert.equal(second.skipped, second.totalNodes);

        const store = openSqliteStore(contextDirFor(dir), { create: false, readOnly: true });
        const rows = getAllAskEmbeddings(store, DEFAULT_SEMANTIC_MODEL);
        assert.equal(rows.length, first.embedded);
        assert.equal(rows[0].dim, 128);
        assert.ok(rows[0].vector instanceof Int8Array);
        assert.ok(rows[0].scale > 0);

        const semRes = ask(dir, "cryptographic password hashing verifier", { semantic: true });
        assert.equal(semRes.semantic?.enabled, true);
        assert.ok(semRes.hits.length > 0);
        assert.equal(semRes.hits[0].pointer.startsWith("src/crypto/digest.js:"), true);

        const negRes = ask(dir, "xylophone frobnicate quantumFlux nonexistentSymbol", { semantic: true });
        assert.equal(negRes.confidenceTier, "exploratory", "negative control with --semantic must stay exploratory (0% FP)");
    });

    it("supports mocked loopback Ollama and OpenAI local endpoints across build, askAsync, and sync ask while blocking non-loopback SSRF", async () => {
        const dir = makeTempRepo();
        await buildGraph(dir);
        const srv = await startMockEmbeddingServer();

        const ollamaBuild = await buildAskEmbeddings(dir, {
            semanticEndpoint: `${srv.baseUrl}/api/embed`,
            semanticModel: "nomic-embed-local",
        });
        assert.equal(ollamaBuild.provider, "http-local");
        assert.equal(ollamaBuild.model, "nomic-embed-local");
        assert.ok(ollamaBuild.embedded > 0);

        // Zero lexical overlap query ("verify user credential") rescued via mocked semantic endpoint
        const asyncRes = await askAsync(dir, "password credential hashing", {
            semantic: true,
            semanticEndpoint: `${srv.baseUrl}/api/embed`,
            semanticModel: "nomic-embed-local",
        });
        assert.equal(asyncRes.semantic?.enabled, true);
        assert.equal(asyncRes.semantic?.model, "nomic-embed-local");
        assert.ok(asyncRes.hits.some((h) => h.pointer.startsWith("src/crypto/digest.js:")));

        const threadedSrv = await startThreadedMockEmbeddingServer();
        const syncHttpRes = ask(dir, "password credential hashing", {
            semantic: true,
            semanticEndpoint: `${threadedSrv.baseUrl}/api/embed`,
            semanticModel: "nomic-embed-local",
            fallbackOnUnavailable: false,
        });
        assert.equal(syncHttpRes.semantic?.enabled, true);
        assert.ok(syncHttpRes.hits.some((h) => h.pointer.startsWith("src/crypto/digest.js:")), "sync ask must resolve loopback HTTP vector via MessageChannel without timing out");

        const openaiBuild = await buildAskEmbeddings(dir, {
            semanticEndpoint: `${srv.baseUrl}/v1/embeddings`,
            semanticModel: "local-openai-embed",
        });
        assert.equal(openaiBuild.provider, "http-local");

        const openaiAsk = await askAsync(dir, "password credential hashing", {
            semantic: true,
            semanticEndpoint: `${srv.baseUrl}/v1/embeddings`,
            semanticModel: "local-openai-embed",
        });
        assert.ok(openaiAsk.hits.some((h) => h.pointer.startsWith("src/crypto/digest.js:")));

        // Orthogonal negative control via mocked endpoint stays exploratory
        const negMockRes = await askAsync(dir, "quantum flux xylophone unrelated", {
            semantic: true,
            semanticEndpoint: `${srv.baseUrl}/v1/embeddings`,
            semanticModel: "local-openai-embed",
        });
        assert.equal(negMockRes.confidenceTier, "exploratory");

        // Non-loopback SSRF guard must fail loudly even without fallbackOnUnavailable: false
        await assert.rejects(
            () => buildAskEmbeddings(dir, {
                semanticEndpoint: "https://api.example.com/v1/embeddings",
            }),
            /non-loopback/,
        );
        await assert.rejects(
            () => askAsync(dir, "password credential hashing", {
                semantic: true,
                semanticEndpoint: "https://evil.example.com/v1/embeddings",
            }),
            /non-loopback/,
        );

        // --in prefix filtering must constrain semantic rescue strictly to matching paths
        const scopedRes = await askAsync(dir, "password credential hashing", {
            in: "src/billing",
            semantic: true,
            semanticEndpoint: `${srv.baseUrl}/v1/embeddings`,
            semanticModel: "local-openai-embed",
        });
        assert.ok(scopedRes.hits.every((h) => h.pointer.startsWith("src/billing/")), "--in must exclude out-of-prefix semantic hits");

        // Closed/unreachable local port gracefully falls back offline
        const fallbackBuild = await buildAskEmbeddings(dir, {
            semanticEndpoint: "http://127.0.0.1:1/api/embed",
            fallbackOnUnavailable: true,
        });
        assert.equal(fallbackBuild.provider, "offline-fallback");
        assert.ok(fallbackBuild.fallbackReason);
    });

    it("fuses semantic candidates across multi-scope monorepos while honoring --in prefix filtering", async () => {
        const monoDir = makeMonorepo();
        await buildGraph(monoDir);
        const srv = await startMockEmbeddingServer();

        await buildAskEmbeddings(monoDir, {
            semanticEndpoint: `${srv.baseUrl}/api/embed`,
            semanticModel: "mono-embed",
        });

        const multiRes = await askAsync(monoDir, "password credential hashing", {
            semantic: true,
            semanticEndpoint: `${srv.baseUrl}/api/embed`,
            semanticModel: "mono-embed",
        });
        assert.ok(multiRes.hits.some((h) => h.pointer.startsWith("packages/auth/")), "multi-scope askAsync should rescue semantic hit");

        const multiScoped = await askAsync(monoDir, "password credential hashing", {
            in: "packages/billing",
            semantic: true,
            semanticEndpoint: `${srv.baseUrl}/api/embed`,
            semanticModel: "mono-embed",
        });
        assert.ok(multiScoped.hits.every((h) => h.pointer.startsWith("packages/billing/")), "multi-scope --in must filter semantic rescues");
    });
});
