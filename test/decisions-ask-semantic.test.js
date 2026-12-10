import assert from "node:assert/strict";
import http from "node:http";
import { after, describe, it } from "node:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { buildGraph } from "../src/graph/build.js";
import { ask, askAsync, buildAskEmbeddings } from "../src/ask/ask.js";
import * as indexFile from "../src/ask/index-file.js";
import { resolveSemanticQueryVectorSync } from "../src/ask/semantic.js";
import { encodeWorkerAskFile } from "../src/ask/worker-encode.js";
import {
    closeSqliteStores,
    sqliteStorePath,
} from "../src/storage/sqlite-store.js";
import { DatabaseSync } from "node:sqlite";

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
