import { after, afterEach, describe, it, test } from "node:test";
import assert from "node:assert/strict";
import http, { createServer } from "node:http";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { buildGraph } from "../../src/index.js";
import { contextDirFor } from "../../src/context/node-file.js";
import { closeSqliteStores, getAllAskEmbeddings, openSqliteStore, replaceArtifactsInSqlite, sqliteStorePath, updateGraphConeInSqlite, writeGraphToSqlite } from "../../src/storage/sqlite-store.js";
import { ask, askAsync, buildAskEmbeddings, DEFAULT_SEMANTIC_MODEL, formatAsk } from "../../src/ask/ask.js";
import { loadGraphCached } from "../../src/context/graph-store.js";
import { lexical } from "../../src/ask/bm25f.js";
import { writeAskIndex } from "../../src/ask/write-index.js";
import { buildAskEmbeddingsSync, querySemanticCandidates, resolveSemanticQueryVectorSync } from "../../src/ask/semantic.js";
import * as indexFile from "../../src/ask/index-file.js";
import { encodeWorkerAskFile } from "../../src/ask/worker-encode.js";

describe("semantic: hybrid ranking", () => {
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

        // Q19: Sync ask() never blocks the event loop with an Atomics.wait Worker for HTTP endpoints
        assert.throws(
            () => ask(dir, "password credential hashing", {
                semantic: true,
                semanticEndpoint: `${srv.baseUrl}/api/embed`,
                semanticModel: "nomic-embed-local",
                fallbackOnUnavailable: false,
            }),
            /use askAsync\(\) instead/,
        );
        const syncFallbackRes = ask(dir, "password credential hashing", {
            semantic: true,
            semanticEndpoint: `${srv.baseUrl}/api/embed`,
            semanticModel: "nomic-embed-local",
        });
        assert.equal(Array.isArray(syncFallbackRes.hits), true);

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
});

describe("semantic: cache invalidation", () => {
function fixture(t) {
    const root = mkdtempSync(join(tmpdir(), "plexer-search-refresh-"));
    const outDir = join(root, "plexer");
    t.after(() => {
        closeSqliteStores(outDir);
        rmSync(root, { recursive: true, force: true });
    });
    const nodes = ["a", "b", "c"].map((id) => ({
        id, kind: "function", path: id + ".js", name: id, span: "L1-L1", body_text: "umbrellas magenta polar bears",
    }));
    const graph = { meta: { root, version: 1 }, nodes, edges: [] };
    const store = openSqliteStore(outDir, { create: true });
    return { root, outDir, graph, nodes, store, rows: () => getAllAskEmbeddings(store, null) };
}

test("related symbols refresh after a same-size edge replacement", () => {
    const nodes = ["parseInvoice", "oldValidator", "newValidator"].map(name =>
        ({ id: name, name, path: "src/" + name + ".js", kind: "function", span: "L1-L2" }));
    const edge = target => ({ source: "parseInvoice", target, relation: "calls" });
    const graph = { nodes, edges: [edge("oldValidator")] };
    const lookup = () => lexical("parseInvoice", { graph }, 5, true, "src", false).candidateMap[0].related;
    assert.deepEqual(lookup(), ["→ oldValidator"]);
    const before = graph._inPrefixCsrCache.byPrefix.get("src");
    graph.edges = [edge("newValidator")];
    assert.deepEqual(lookup(), ["→ newValidator"]);
    assert.notEqual(graph._inPrefixCsrCache.byPrefix.get("src"), before);
});

test("packed BM25F filters by exact path or directory before the global ranking cutoff", (t) => {
    const { root, outDir, graph } = fixture(t);
    mkdirSync(join(root, "selected"));
    writeFileSync(join(root, "selected", "one.js"), "function target() { return tangerine; }");
    graph.nodes = [{ id: "target", path: "selected/one.js", name: "target", span: "L1-L1", kind: "function" }];
    for (let i = 0; i < 2401; i++) {
        graph.nodes.push({ id: "other" + i, path: "selected-extra/" + i + ".js", name: "tangerine", kind: "function", span: "L1-L1", body_text: "" });
    }
    writeAskIndex(outDir, graph, { root });
    const search = (prefix) => lexical("tangerine", { root, outDir, graph }, 5, null, prefix, false).hits;
    assert.equal(search("selected")[0]?.pointer, "selected/one.js:L1-L1");
    assert.match(search(null)[0].pointer, /^selected-extra\//);
    assert.equal(search(["missing", "selected/one.js"])[0]?.pointer, "selected/one.js:L1-L1");
    assert.deepEqual(search("select%"), []);
});

test("ordinary graph rebuilds refresh body-only edits on the next offline semantic lookup", async (t) => {
    const { root, outDir } = fixture(t);
    const edit = (words) => writeFileSync(join(root, "fn.js"), `export function thing(){ return "${words}"; }`);
    const lookup = (words, opts = { autoBuildEmbeddings: true }) => querySemanticCandidates(root, outDir, words, loadGraphCached(outDir), opts)
        .some((r) => r.id === "fn.js#thing");
    for (let i = 0; i < 16; i++) writeFileSync(join(root, `extra${i}.js`), `export function stable${i}(){ return 1; }`);
    const before = "umbrellas magenta polar bears", after = "crabs cucumber cabbage";
    edit(before);
    await buildGraph(root, { contextDir: outDir });
    // Q9/RA-047: lookups are read-only by default and never build embeddings implicitly
    assert.equal(lookup(before, {}), false);
    assert.equal(getAllAskEmbeddings(openSqliteStore(outDir), null).length, 0, "default lookup must not write vectors");
    assert.equal(lookup(before), true);
    edit(after);
    await buildGraph(root, { contextDir: outDir });
    assert.equal(lookup(before), false);
    assert.equal(lookup(after), true);
});

test("replacing source, artifacts and full graphs evicts vectors even when IDs survive", (t) => {
    const { root, outDir, graph, nodes, store, rows } = fixture(t);
    nodes[2].kind = "doc";
    writeGraphToSqlite(store, graph);
    buildAskEmbeddingsSync(root, { graph, contextDir: outDir });
    const score = () => querySemanticCandidates(root, outDir, "umbrellas magenta polar bears", graph, { semanticMinSim: -1, autoBuildEmbeddings: true })
        .find((r) => r.id === "a")?.sim;
    const original = score();
    nodes[0].body_text = "crabs cucumber cabbage";
    updateGraphConeInSqlite(store, {
        meta: graph.meta, dirtyNodes: [nodes[0]], dirtyPaths: new Set(["a.js"]), conePaths: new Set(["a.js"]),
        deletedPaths: new Set(), newConeEdges: [],
    });
    assert.deepEqual(rows().map((r) => r.nodeId).sort(), ["b", "c"]);
    assert.ok(score() < original);
    nodes[2].body_text = "new document";
    replaceArtifactsInSqlite(store, [nodes[2]], []);
    assert.deepEqual(rows().map((r) => r.nodeId).sort(), ["a", "b"]);
    nodes[0].body_text = "umbrellas magenta polar bears";
    writeGraphToSqlite(store, graph);
    assert.equal(rows().length, 0);
    assert.equal(score(), original);
});

test("equal-sized vectors from different models cannot be mixed, including incremental fallback", async (t) => {
    const { root, outDir, graph, nodes, rows } = fixture(t);
    const opts = { graph, contextDir: outDir, semanticModel: "model-a", batchSize: 1 };
    await buildAskEmbeddings(root, { ...opts, embedFn: (texts) => texts.map(() => [1, 0]) });
    const query = (semanticModel) => querySemanticCandidates(root, outDir, "polar", graph, { semanticModel, semanticQueryVector: [1, 0] });
    assert.equal(query("model-a").length, 3);
    assert.deepEqual(query("model-b"), []);
    nodes[0].body_text = "new content";
    nodes[1].body_text = "more changes";
    let count = 0;
    t.mock.method(globalThis, "fetch", async () => {
        if (++count > 1) throw new Error("provider unavailable");
        return Response.json({ embeddings: [[1, 0]] });
    });
    const result = await buildAskEmbeddings(root, { ...opts, semanticEndpoint: "http://127.0.0.1:1/api/embed" });
    assert.equal(count, 2);
    assert.equal(result.embedded, 3);
    assert.deepEqual(new Set(rows().map((r) => r.model)), new Set([DEFAULT_SEMANTIC_MODEL]));
    assert.deepEqual(query("model-a"), []);
});

test("a stale asynchronous provider response cannot restore invalidated vectors", async (t) => {
    const { root, outDir, graph, store, rows } = fixture(t);
    writeGraphToSqlite(store, graph);
    const pending = buildAskEmbeddings(root, { graph, contextDir: outDir, embedFn: async (texts) => texts.map(() => [1, 0]) });
    writeGraphToSqlite(store, graph);
    await assert.rejects(pending, /Graph changed/);
    assert.equal(rows().length, 0);
});
});

describe("semantic: design decisions", () => {
const TMP_DIRS = [];

function makeTempDir(prefix) {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    TMP_DIRS.push(dir);
    return dir;
}

after(() => {
    closeSqliteStores();
    for (const dir of TMP_DIRS) {
        rmSync(dir, { recursive: true, force: true });
    }
});

describe("Decisions Q13b / Q17 / Q19 — Ask exports, terms_blob full build, and non-blocking sync semantic", () => {
    it("Q13b: src/ask/index-file.js prunes unreferenced internal re-exports while keeping active facade API", () => {
        const pruned = [
            "ASK_CHANNELS",
            "ASK_INDEX_FILE",
            "ASK_INDEX_VERSION",
            "DEFAULT_SEMANTIC_MODEL",
            "askIndexPath",
            "buildAskEmbeddings",
            "buildAskEmbeddingsSync",
            "computeMarkdownDocsDigest",
            "encodeWorkerAskFile",
        ];
        for (const name of pruned) {
            assert.equal(name in indexFile, false, `pruned internal re-export ${name} should not be exported by index-file.js`);
        }
        const retained = [
            "writeAskIndex",
            "readAskIndex",
            "queryAskPostings",
            "queryAskPostingsFast",
            "loadAskIndexCached",
            "loadAskVocabCached",
            "tokenize",
            "stemToken",
            "extractLiterals",
            "collectMarkdownDocFiles",
        ];
        for (const name of retained) {
            assert.equal(typeof indexFile[name], "function", `active facade export ${name} must remain exported`);
        }
    });

    it("Q17: full writeAskIndex populates terms_blob (fallback + pre-encoded paths) and first incremental update stays consistent", async () => {
        const repo = makeTempDir("plexer-q17-");
        mkdirSync(join(repo, "src"), { recursive: true });
        writeFileSync(
            join(repo, "src", "alpha.js"),
            [
                "export function alphaLedgerBalance(entries) {",
                "    return entries.reduce((sum, item) => sum + item.amount, 0);",
                "}",
                "",
            ].join("\n"),
            "utf8",
        );
        writeFileSync(
            join(repo, "src", "beta.js"),
            [
                "export function betaInvoiceTotal(lines) {",
                "    return lines.reduce((sum, item) => sum + item.subtotal, 0);",
                "}",
                "",
            ].join("\n"),
            "utf8",
        );

        const outDir = join(repo, "plexer");
        await buildGraph(repo, { contextDir: outDir });

        // 1. Verify every row written by full buildGraph -> writeAskIndex has non-null terms_blob
        closeSqliteStores();
        const db1 = new DatabaseSync(sqliteStorePath(outDir), { readOnly: true });
        const rowsAfterFull = db1.prepare("SELECT doc_id, node_id, path, terms_blob FROM ask_docs").all();
        db1.close();
        assert.ok(rowsAfterFull.length >= 2, "full build must write ask_docs rows");
        for (const row of rowsAfterFull) {
            assert.ok(
                row.terms_blob && row.terms_blob.byteLength >= 4,
                `expected non-null terms_blob on full build for ${row.node_id}`,
            );
        }

        // 2. Also verify pre-encoded askNodeMeta full-build path populates terms_blob
        const preOutDir = join(repo, "plexer-pre");
        mkdirSync(preOutDir, { recursive: true });
        const preNodes = [
            {
                id: "src/alpha.js#alphaLedgerBalance",
                path: "src/alpha.js",
                kind: "function",
                name: "alphaLedgerBalance",
                span: "L1-L3",
                signature: "function alphaLedgerBalance(entries)",
                summary: "Sums ledger entry amounts",
                exported: true,
                body_text: "return entries.reduce((sum, item) => sum + item.amount, 0);",
            },
        ];
        const offsets = [];
        const rawBuf = encodeWorkerAskFile(preNodes, null, offsets, null);
        const copiedBuf = new Uint8Array(rawBuf);
        const askNodeMeta = new Map([[preNodes[0], { buf: copiedBuf, off: offsets[0] }]]);
        indexFile.writeAskIndex(preOutDir, { nodes: preNodes, edges: [] }, { root: repo, includeDocs: false, askNodeMeta });
        closeSqliteStores();
        const dbPre = new DatabaseSync(sqliteStorePath(preOutDir), { readOnly: true });
        const preRows = dbPre.prepare("SELECT node_id, terms_blob FROM ask_docs").all();
        dbPre.close();
        assert.equal(preRows.length, 1);
        assert.ok(preRows[0].terms_blob && preRows[0].terms_blob.byteLength >= 4, "pre-encoded full build must populate terms_blob");

        // 3. First incremental edit after full build: replace alphaLedgerBalance with gammaSettlementCheck
        writeFileSync(
            join(repo, "src", "alpha.js"),
            [
                "export function gammaSettlementCheck(records) {",
                "    return records.every((rec) => rec.settled === true);",
                "}",
                "",
            ].join("\n"),
            "utf8",
        );
        await buildGraph(repo, { contextDir: outDir });

        // Verify stale term is gone and new term is indexed, matching a fresh full build
        const afterIncOld = indexFile.queryAskPostings(outDir, { name: ["ledger", "alpha", "balance"], body: ["ledger"] });
        const afterIncNew = indexFile.queryAskPostings(outDir, { name: ["gamma", "settlement", "check"], body: ["settled"] });
        const incOldIds = [...afterIncOld.docs.values()].map((d) => d.nodeId);
        const incNewIds = [...afterIncNew.docs.values()].map((d) => d.nodeId).sort();
        assert.equal(
            incOldIds.some((id) => id.includes("alphaLedgerBalance")),
            false,
            "incremental update using full-build terms_blob must remove stale symbol postings",
        );
        assert.equal(
            incNewIds.some((id) => id.includes("gammaSettlementCheck")),
            true,
            "incremental update must index newly added symbol postings",
        );

        // Compare against a brand-new full build on the same edited repo
        const freshOutDir = join(repo, "plexer-fresh");
        await buildGraph(repo, { contextDir: freshOutDir });
        const freshNew = indexFile.queryAskPostings(freshOutDir, { name: ["gamma", "settlement", "check"], body: ["settled"] });
        const freshIds = [...freshNew.docs.values()].map((d) => d.nodeId).sort();
        assert.deepEqual(incNewIds, freshIds, "incremental postings after full build must match fresh full build");

        // Verify all rows after incremental update still have populated terms_blob
        closeSqliteStores();
        const db2 = new DatabaseSync(sqliteStorePath(outDir), { readOnly: true });
        const rowsAfterInc = db2.prepare("SELECT node_id, terms_blob FROM ask_docs").all();
        db2.close();
        assert.ok(rowsAfterInc.length >= 2);
        for (const row of rowsAfterInc) {
            assert.ok(
                row.terms_blob && row.terms_blob.byteLength >= 4,
                `expected non-null terms_blob after incremental update for ${row.node_id}`,
            );
        }
    });

    it("Q19: resolveSemanticQueryVectorSync never blocks on HTTP semanticEndpoint while askAsync still works", async () => {
        let httpHits = 0;
        const server = http.createServer((req, res) => {
            httpHits++;
            let body = "";
            req.on("data", (chunk) => { body += chunk; });
            req.on("end", () => {
                const parsed = JSON.parse(body || "{}");
                const count = Array.isArray(parsed.input) ? parsed.input.length : 1;
                const embeddings = Array.from({ length: count }, (_, idx) => {
                    const text = Array.isArray(parsed.input) ? String(parsed.input[idx]) : String(parsed.prompt ?? "");
                    return text.toLowerCase().includes("password") || text.toLowerCase().includes("digest")
                        ? [0.95, 0.31, 0, 0]
                        : [0, 0, 0.95, 0.31];
                });
                res.writeHead(200, { "content-type": "application/json" });
                res.end(JSON.stringify({ embeddings }));
            });
        });
        await new Promise((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
        const { port } = server.address();
        const endpoint = `http://127.0.0.1:${port}/api/embed`;

        try {
            // 1. Non-loopback endpoint still fails SSRF guard loudly
            assert.throws(
                () => resolveSemanticQueryVectorSync("password hashing", 4, {
                    semanticEndpoint: "https://evil.example.com/api/embed",
                }),
                /non-loopback/,
            );

            // 2. Loopback HTTP endpoint with fallbackOnUnavailable: false throws immediately without hitting HTTP
            assert.throws(
                () => resolveSemanticQueryVectorSync("password hashing", 4, {
                    semanticEndpoint: endpoint,
                    fallbackOnUnavailable: false,
                }),
                /HTTP semanticEndpoint cannot be used with synchronous ask\(\); use askAsync\(\) instead/,
            );
            assert.equal(httpHits, 0, "sync path must NOT spawn worker or contact HTTP server when throwing");

            // 3. Loopback HTTP endpoint with fallback allowed returns null without hitting HTTP
            const fallbackVec = resolveSemanticQueryVectorSync("password hashing", 4, {
                semanticEndpoint: endpoint,
                fallbackOnUnavailable: true,
            });
            assert.equal(fallbackVec, null, "sync path with HTTP semanticEndpoint and fallback allowed must return null");
            assert.equal(httpHits, 0, "sync path must NOT spawn worker or contact HTTP server when falling back");

            // 4. Synchronous precomputed vector, sync embedFn, and offline latent vector still work
            const preVec = resolveSemanticQueryVectorSync("anything", 4, { semanticQueryVector: [3, 4, 0, 0] });
            assert.ok(preVec instanceof Float32Array && Math.abs(preVec[0] - 0.6) < 1e-5);
            const syncFnVec = resolveSemanticQueryVectorSync("anything", 4, { embedFn: () => [[0, 5, 0, 0]] });
            assert.ok(syncFnVec instanceof Float32Array && Math.abs(syncFnVec[1] - 1) < 1e-5);
            const offlineVec = resolveSemanticQueryVectorSync("password hashing", 16, {});
            assert.ok(offlineVec instanceof Float32Array && offlineVec.length === 16);

            // 5. askAsync still resolves loopback HTTP embeddings cleanly
            const repo = makeTempDir("plexer-q19-");
            mkdirSync(join(repo, "src"), { recursive: true });
            writeFileSync(
                join(repo, "src", "digest.js"),
                "export function computeSaltedDigest(raw) { return raw.split('').reverse().join(''); }\n",
                "utf8",
            );
            writeFileSync(
                join(repo, "src", "billing.js"),
                "export function formatCurrency(cents) { return '$' + (cents / 100).toFixed(2); }\n",
                "utf8",
            );
            await buildGraph(repo);
            const buildRes = await buildAskEmbeddings(repo, {
                semanticEndpoint: endpoint,
                semanticModel: "local-test-embed",
            });
            assert.equal(buildRes.provider, "http-local");
            assert.ok(httpHits >= 1, "buildAskEmbeddings should contact loopback HTTP server");

            const asyncRes = await askAsync(repo, "password credential hashing", {
                semantic: true,
                semanticEndpoint: endpoint,
                semanticModel: "local-test-embed",
            });
            assert.equal(asyncRes.semantic?.enabled, true);
            assert.ok(asyncRes.hits.some((h) => h.pointer.startsWith("src/digest.js:")));

            // Synchronous ask() with HTTP endpoint + fallback allowed degrades gracefully to lexical without throwing
            const hitsBeforeSyncAsk = httpHits;
            const syncAskRes = ask(repo, "computeSaltedDigest", {
                semantic: true,
                semanticEndpoint: endpoint,
                semanticModel: "local-test-embed",
            });
            assert.equal(httpHits, hitsBeforeSyncAsk, "synchronous ask() must not make HTTP calls");
            assert.ok(syncAskRes.hits.some((h) => h.pointer.startsWith("src/digest.js:")));
        } finally {
            await new Promise((resolveClose) => server.close(resolveClose));
        }
    });
});
});
