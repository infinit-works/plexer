import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildFoldedFileView } from "../src/ask/fold.js";
import { writeAskIndex } from "../src/ask/write-index.js";
import { askAsync } from "../src/ask/ask.js";
import {
    DEFAULT_SEMANTIC_MODEL,
    buildAskEmbeddings,
    buildAskEmbeddingsSync,
    embedTexts,
    querySemanticCandidates,
    resolveSemanticQueryVectorSync,
    tryLoadLocalOnnxEmbedder,
} from "../src/ask/semantic.js";
import { blastRadius, blastRadiusIn } from "../src/blast/blast.js";
import { invalidateGraphCaches, loadGraphCached } from "../src/context/graph-store.js";
import { contextDirFor } from "../src/context/node-file.js";
import { buildGraph } from "../src/graph/build.js";
import { grepGraph, grepGraphMany } from "../src/search/grep.js";
import { runGrepCommand, runGrepWithRegexFallback, zeroHitNote } from "../src/search/grep-cli.js";
import { compileSafeUserRegex } from "../src/search/user-regexp.js";
import { getAllAskEmbeddings, openSqliteStore, prepareStmt } from "../src/storage/sqlite-store.js";

const tmpRoots = [];
function makeTmpDir(prefix = "plexer-fix3-") {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tmpRoots.push(dir);
    return dir;
}

after(() => {
    for (const dir of tmpRoots) {
        try {
            rmSync(dir, { recursive: true, force: true });
        }
        catch (err) {
            if (!err || typeof err !== "object" || !("code" in err))
                throw err;
        }
    }
});

describe("Fix Worker 3 regressions: Ask, Search & Blast", () => {
    it("#1 buildFoldedFileView rejects out-of-root, traversal, .env, outbound symlink, and directory paths cleanly", () => {
        const parent = makeTmpDir("plexer-fold-sec-");
        const repo = join(parent, "repo");
        const outside = join(parent, "outside-secret.txt");
        mkdirSync(join(repo, "src"), { recursive: true });
        writeFileSync(outside, "TOP_SECRET_OUTSIDE_DATA\n");
        writeFileSync(join(repo, ".env"), "API_KEY=super_secret_env\n");
        writeFileSync(join(repo, "src", "safe.js"), "export function hello() {\n    return 'ok';\n}\n");
        symlinkSync(outside, join(repo, "src", "escape.js"));

        const graph = {
            meta: { version: 1 },
            nodes: [
                { id: "src/safe.js", kind: "file", path: "src/safe.js", name: "safe.js", span: "L1-L3" },
                { id: "src/safe.js#hello", kind: "function", path: "src/safe.js", name: "hello", span: "L1-L3", exported: true },
            ],
            edges: [],
        };

        const cases = [
            "/etc/passwd",
            "../outside-secret.txt",
            ".env",
            "src/escape.js",
            "src",
        ];
        for (const badPath of cases) {
            const res = buildFoldedFileView(repo, badPath, { graph });
            assert.ok(res && typeof res.error === "string" && res.error.length > 0, `expected error for "${badPath}", got ${JSON.stringify(res)}`);
            assert.equal(res.text, "", `expected empty text for "${badPath}"`);
            assert.ok(!res.error.includes("TOP_SECRET_OUTSIDE_DATA") && !res.error.includes("super_secret_env"));
        }

        const okRes = buildFoldedFileView(repo, "src/safe.js", { graph });
        assert.equal(okRes.error, undefined);
        assert.match(okRes.text, /return 'ok';/);
    });

    it("#14 incremental writeAskIndex handles Float64Array pageranks and preserves 100-term isDoc cap", () => {
        const repo = makeTmpDir("plexer-ask-inc-");
        mkdirSync(join(repo, "src"), { recursive: true });
        mkdirSync(join(repo, "docs"), { recursive: true });
        writeFileSync(join(repo, "src", "a.js"), "export function alphaWorker() { return 1; }\n");
        writeFileSync(join(repo, "src", "b.js"), "export function betaWorker() { return 2; }\n");

        const initialTokens = Array.from({ length: 45 }, (_, i) => `initdocterm${String(i).padStart(2, "0")}`).join(" ");
        writeFileSync(join(repo, "docs", "guide.md"), `# Guide\n\n${initialTokens}\n`);

        const outDir = contextDirFor(repo);
        const graph = {
            meta: { version: 1, root: repo },
            nodes: [
                { id: "src/a.js", kind: "file", path: "src/a.js", name: "a.js", span: "L1-L1" },
                { id: "src/a.js#alphaWorker", kind: "function", path: "src/a.js", name: "alphaWorker", span: "L1-L1", exported: true },
                { id: "src/b.js", kind: "file", path: "src/b.js", name: "b.js", span: "L1-L1" },
                { id: "src/b.js#betaWorker", kind: "function", path: "src/b.js", name: "betaWorker", span: "L1-L1", exported: true },
            ],
            edges: [],
        };

        // Initial full build
        writeAskIndex(outDir, graph, { root: repo, fullRebuild: true, alreadySorted: true });

        // Update both src/a.js and docs/guide.md with 45 distinctive body terms (> MAX_BODY_TERMS_PER_DOC=20)
        writeFileSync(join(repo, "src", "a.js"), "export function alphaWorker() { return 42; }\n");
        const updatedTerms = Array.from({ length: 45 }, (_, i) => `incdoctoken${String(i).padStart(2, "0")}`);
        writeFileSync(join(repo, "docs", "guide.md"), `# Guide\n\n${updatedTerms.join(" ")}\n`);

        const floatPr = new Float64Array([0.12, 0.77, 0.25, 0.88]);
        assert.doesNotThrow(() => {
            writeAskIndex(outDir, graph, {
                root: repo,
                alreadySorted: true,
                dirtyPaths: ["src/a.js"],
                pageranks: floatPr,
            });
        });

        const store = openSqliteStore(outDir, { create: false, readOnly: true });
        const prRows = new Map(
            prepareStmt(store, "SELECT node_id, pagerank FROM ask_docs WHERE kind != 'doc'")
                .all()
                .map((r) => [r.node_id, r.pagerank]),
        );
        assert.ok(Math.abs(prRows.get("src/a.js#alphaWorker") - 0.77) < 1e-6, "dirty node should receive Float64Array pagerank");
        assert.ok(Math.abs(prRows.get("src/b.js#betaWorker") - 0.88) < 1e-6, "unchanged node should also update pagerank from Float64Array");

        const indexedDocTerms = prepareStmt(store, "SELECT term FROM ask_term_postings WHERE channel = 'body' AND term LIKE 'incdoctoken%'")
            .all()
            .map((r) => r.term);
        assert.equal(indexedDocTerms.length, 45, `expected all 45 markdown doc terms to survive incremental update (got ${indexedDocTerms.length}, truncated to 20 if isDoc omitted)`);
    });

    it("#42 grep catches post-cache symlink swaps out of repo and to sensitive dotfiles", () => {
        const parent = makeTmpDir("plexer-grep-sym-");
        const repo = join(parent, "repo");
        const outside = join(parent, "outside.txt");
        mkdirSync(join(repo, "src"), { recursive: true });
        writeFileSync(outside, "OUTSIDE_LEAK_MARKER_999\n");
        writeFileSync(join(repo, ".env"), "DOTENV_SECRET_MARKER_888\n");
        writeFileSync(join(repo, "src", "normal.js"), "export const v = 'INITIAL_SAFE_VALUE';\n");
        writeFileSync(join(repo, "src", "real.js"), "export const r = 'REAL_IN_REPO_VALUE';\n");
        symlinkSync(join(repo, "src", "real.js"), join(repo, "src", "link.js"));

        const graph = {
            meta: { version: 1 },
            nodes: [
                { id: "src/normal.js", kind: "file", path: "src/normal.js", name: "normal.js", span: "L1-L1" },
                { id: "src/link.js", kind: "file", path: "src/link.js", name: "link.js", span: "L1-L1" },
            ],
            edges: [],
        };

        // Warm safePathCache and textCache on graph
        const warm1 = grepGraph(graph, repo, "INITIAL_SAFE_VALUE", { fixed: true, skipIgnoredScan: true });
        assert.equal(warm1.totalHits, 1);
        const warm2 = grepGraph(graph, repo, "REAL_IN_REPO_VALUE", { fixed: true, skipIgnoredScan: true });
        assert.equal(warm2.totalHits, 1);

        // Swap regular cached file to symlink pointing outside repo
        unlinkSync(join(repo, "src", "normal.js"));
        symlinkSync(outside, join(repo, "src", "normal.js"));

        // Re-point cached in-repo symlink to .env
        unlinkSync(join(repo, "src", "link.js"));
        symlinkSync(join(repo, ".env"), join(repo, "src", "link.js"));

        const leakOutside = grepGraph(graph, repo, "OUTSIDE_LEAK_MARKER_999", { fixed: true, skipIgnoredScan: true });
        assert.equal(leakOutside.totalHits, 0, "post-cache symlink to outside file must not be searched");
        const leakEnv = grepGraph(graph, repo, "DOTENV_SECRET_MARKER_888", { fixed: true, skipIgnoredScan: true });
        assert.equal(leakEnv.totalHits, 0, "post-cache symlink repointed to .env must not be searched");
        const staleRead = grepGraph(graph, repo, "INITIAL_SAFE_VALUE", { fixed: true, skipIgnoredScan: true });
        assert.equal(staleRead.totalHits, 0, "stale textCache entry must be evicted after symlink swap");
    });

    it("#43 grep matches $ anchors on CRLF files and counts missing/unreadable files in truncated.files", () => {
        const repo = makeTmpDir("plexer-grep-crlf-");
        mkdirSync(join(repo, "src"), { recursive: true });
        writeFileSync(join(repo, "src", "win.js"), "const x = 1;\r\nreturn crlfTarget;\r\n");
        const unreadablePath = join(repo, "src", "locked.js");
        writeFileSync(unreadablePath, "export const locked = true;\n");

        const graph = {
            meta: { version: 1 },
            nodes: [
                { id: "src/win.js", kind: "file", path: "src/win.js", name: "win.js", span: "L1-L2" },
                { id: "src/missing.js", kind: "file", path: "src/missing.js", name: "missing.js", span: "L1-L1" },
                { id: "src/locked.js", kind: "file", path: "src/locked.js", name: "locked.js", span: "L1-L1" },
            ],
            edges: [],
        };

        // Test CRLF $ anchor
        const crlfRes = grepGraph(graph, repo, "return crlfTarget;$", { skipIgnoredScan: true });
        assert.equal(crlfRes.totalHits, 1, "expected $-anchored pattern to match CRLF line");
        assert.equal(crlfRes.groups[0].hits[0].line, 2);
        assert.ok(crlfRes.truncated.files >= 1, `expected missing file to increment truncated.files, got ${crlfRes.truncated.files}`);

        // Test zero-hit note loudly reports unreadable files
        const zeroRes = grepGraph(graph, repo, "NO_SUCH_SYMBOL_XYZ", { skipIgnoredScan: true });
        assert.equal(zeroRes.totalHits, 0);
        assert.ok(zeroRes.truncated.files >= 1);
        assert.match(zeroHitNote(zeroRes), /unreadable/);

        // Also test chmod 000 if running as non-root
        if (typeof process.getuid === "function" && process.getuid() !== 0) {
            chmodSync(unreadablePath, 0o000);
            try {
                const lockedRes = grepGraph(graph, repo, "NO_SUCH_SYMBOL_XYZ", { skipIgnoredScan: true });
                assert.equal(lockedRes.truncated.files, 2, "both missing and EACCES files must count in truncated.files");
            }
            finally {
                chmodSync(unreadablePath, 0o644);
            }
        }
    });

    it("#75 & #76 grep-cli rejects overlong regex without literal fallback and preserves daemon grep caches", async () => {
        // #75: Overlong pattern (>512 chars) must fail fast without falling back to fixed literal search
        const overlong = "a".repeat(600);
        let calls = 0;
        assert.throws(
            () => runGrepWithRegexFallback((pat, opts) => {
                calls++;
                compileSafeUserRegex(pat, opts.ignoreCase ? "im" : "m");
                return { totalHits: 0 };
            }, overlong, { fixed: false }),
            /exceeds maximum length/i,
        );
        assert.equal(calls, 1, "overlong regex must NOT enter literal fallback");

        // Benign syntax error still falls back to literal search
        let fallbackCalls = 0;
        const fallbackRes = runGrepWithRegexFallback((pat, opts) => {
            fallbackCalls++;
            if (!opts.fixed)
                compileSafeUserRegex(pat, "m");
            return { pattern: pat, totalHits: 1, groups: [] };
        }, "foo(bar", { fixed: false });
        assert.equal(fallbackCalls, 2);
        assert.match(fallbackRes.regexFallbackNote, /matched literal "foo\(bar"/);

        // #76: runGrepCommand preserves daemon caches (_grepSymbolIndex, _grepTextCache, _grepSafePathCache)
        // even when fixtures or minified files exist in the indexed graph
        const repo = makeTmpDir("plexer-grep-cache-");
        mkdirSync(join(repo, "src"), { recursive: true });
        mkdirSync(join(repo, "fixtures"), { recursive: true });
        writeFileSync(join(repo, "src", "app.js"), "export function liveNeedle() { return 1; }\n");
        writeFileSync(join(repo, "src", "bundle.min.js"), "var liveNeedle=1;\n");
        writeFileSync(join(repo, "fixtures", "sample.js"), "export const liveNeedle = 2;\n");

        const outDir = contextDirFor(repo);
        await buildGraph(repo, { outDir });
        invalidateGraphCaches(outDir);
        const cachedGraph = loadGraphCached(outDir);
        assert.ok(cachedGraph, "expected cached graph");

        // Run grep command capturing stdout (JSON mode)
        const origLog = console.log;
        let captured = "";
        console.log = (s) => { captured += String(s); };
        try {
            runGrepCommand("liveNeedle", repo, { json: true, skipIgnoredScan: false });
        }
        finally {
            console.log = origLog;
        }
        const parsed = JSON.parse(captured);
        assert.equal(parsed.totalHits, 1, "minified and fixture files should be skipped by default");
        assert.equal(parsed.files[0].path, "src/app.js");

        // Verify the cached graph object itself now holds all three daemon grep caches!
        assert.ok(cachedGraph._grepSymbolIndex, "graph._grepSymbolIndex must be preserved on daemon graph");
        assert.ok(cachedGraph._grepFileTextCache instanceof Map, "graph._grepFileTextCache must be preserved on daemon graph");
        assert.ok(cachedGraph._grepSafePathCache instanceof Map, "graph._grepSafePathCache must be preserved on daemon graph");
        const symIdxRef = cachedGraph._grepSymbolIndex;
        const textCacheRef = cachedGraph._grepFileTextCache;
        const safeCacheRef = cachedGraph._grepSafePathCache;

        // Second run must reuse the exact same cache objects
        console.log = () => {};
        try {
            runGrepCommand("liveNeedle", repo, { json: true, skipIgnoredScan: false });
        }
        finally {
            console.log = origLog;
        }
        assert.equal(cachedGraph._grepSymbolIndex, symIdxRef);
        assert.equal(cachedGraph._grepFileTextCache, textCacheRef);
        assert.equal(cachedGraph._grepSafePathCache, safeCacheRef);

        // Explicitly scoping --in fixtures searches fixture files
        const scopedFixture = grepGraphMany(cachedGraph, repo, ["liveNeedle"], {
            in: "fixtures",
            skipGeneratedAndFixtures: true,
            skipIgnoredScan: true,
        })[0];
        assert.equal(scopedFixture.totalHits, 1);
        assert.equal(scopedFixture.files[0].path, "fixtures/sample.js");
    });

    it("#59 blastRadiusIn preserves artifactLinks in res.risk", () => {
        const repo = makeTmpDir("plexer-blast-art-");
        mkdirSync(join(repo, "src"), { recursive: true });
        mkdirSync(join(repo, "docs"), { recursive: true });
        writeFileSync(join(repo, "src", "core.js"), "export function computePrice() { return 10; }\n");
        writeFileSync(join(repo, "docs", "arch.md"), "# Architecture\nSee `src/core.js`.\n");

        const graph = {
            meta: { version: 1, root: repo },
            nodes: [
                { id: "src/core.js", kind: "file", path: "src/core.js", name: "core.js", span: "L1-L1" },
                { id: "src/core.js#computePrice", kind: "function", path: "src/core.js", name: "computePrice", span: "L1-L1", exported: true },
                { id: "docs/arch.md", kind: "doc", path: "docs/arch.md", name: "arch.md", span: "L1-L2", artifact: true },
                { id: "package.json", kind: "manifest", path: "package.json", name: "package.json", span: "L1-L5", artifact: true },
            ],
            edges: [
                { source: "docs/arch.md", target: "src/core.js", relation: "doc_link" },
                { source: "package.json", target: "src/core.js", relation: "manifest_link" },
            ],
        };

        const changed = [{ path: "src/core.js", status: "modified", ranges: [{ start: 1, end: 1 }] }];
        const direct = blastRadius(graph, changed, "test");
        const inDir = blastRadiusIn(graph, contextDirFor(repo), changed, { basis: "test", includeHistory: false });

        assert.equal(direct.artifactLinks.length, 2);
        assert.equal(inDir.artifactLinks.length, 2);
        assert.equal(inDir.risk.artifactLinks, 2, "blastRadiusIn must preserve risk.artifactLinks");
        assert.equal(inDir.risk.score, direct.risk.score, "blastRadiusIn risk score must include artifactLinks points");
        assert.ok(inDir.risk.score >= 4, `expected at least 4 risk points from 2 artifactLinks, got ${inDir.risk.score}`);
    });

    it("#13 & #57 semantic.js cache invalidation, force orphan cleanup, model-keyed ONNX cache, batch/HTTP/async guards", async () => {
        // 1. Model-keyed ONNX cache + non-sticky failure
        const loadLog = [];
        let failOnce = true;
        const mockLoader = async (model) => {
            loadLog.push(model);
            if (model === "model-flaky" && failOnce) {
                failOnce = false;
                throw new Error("transient load failure");
            }
            return {
                pipeline: async (_task, m) => async () => ({ data: m === "model-a" ? [1, 0, 0, 0] : [0, 1, 0, 0] }),
            };
        };

        const pA1 = await tryLoadLocalOnnxEmbedder("model-a", mockLoader);
        const pA2 = await tryLoadLocalOnnxEmbedder("model-a", mockLoader);
        const pB1 = await tryLoadLocalOnnxEmbedder("model-b", mockLoader);
        const pFlakyFail = await tryLoadLocalOnnxEmbedder("model-flaky", mockLoader);
        const pFlakyRetry = await tryLoadLocalOnnxEmbedder("model-flaky", mockLoader);

        assert.ok(pA1 && pA1 === pA2, "same model should hit ONNX cache");
        assert.ok(pB1 && pB1 !== pA1, "different model must not reuse first model's ONNX pipeline");
        assert.equal(pFlakyFail, null, "failed ONNX load should return null");
        assert.ok(typeof pFlakyRetry === "function", "transient ONNX load failure must not be cached permanently");
        assert.deepEqual(loadLog, ["model-a", "model-b", "model-flaky", "model-flaky"]);

        // Verify distinct vectors per model
        const vA = await pA1(["hello"]);
        const vB = await pB1(["hello"]);
        assert.ok(vA[0][0] > 0.9 && vB[0][1] > 0.9);

        // 2. Force rebuild cleans orphan rows + embeddingsCache eviction via clearGraphCache(outDir)
        const repo = makeTmpDir("plexer-sem-cache-");
        mkdirSync(join(repo, "src"), { recursive: true });
        writeFileSync(join(repo, "src", "one.js"), "export function tokenVerify() { return 1; }\n");
        writeFileSync(join(repo, "src", "two.js"), "export function oldRemovedFn() { return 2; }\n");
        const outDir = contextDirFor(repo);
        const fullGraph = {
            meta: { version: 1, root: repo },
            nodes: [
                { id: "src/one.js#tokenVerify", kind: "function", path: "src/one.js", name: "tokenVerify", span: "L1-L1" },
                { id: "src/two.js#oldRemovedFn", kind: "function", path: "src/two.js", name: "oldRemovedFn", span: "L1-L1" },
            ],
            edges: [],
        };
        const shrunkGraph = {
            meta: { version: 1, root: repo },
            nodes: [fullGraph.nodes[0]],
            edges: [],
        };

        const r1 = buildAskEmbeddingsSync(repo, { contextDir: outDir, graph: fullGraph });
        assert.equal(r1.embedded, 2);
        // Populate embeddingsCache under composite `${resolve(outDir)}\0${model}` key
        const cands1 = querySemanticCandidates(repo, outDir, "oldRemovedFn", fullGraph, { semanticModel: DEFAULT_SEMANTIC_MODEL });
        assert.ok(cands1.length >= 1);

        // Force rebuild with shrunkGraph must delete orphan row and evict composite cache key
        const r2 = buildAskEmbeddingsSync(repo, { contextDir: outDir, graph: shrunkGraph, force: true });
        assert.equal(r2.deleted, 1, "force rebuild sync must delete orphaned node from ask_embeddings");
        const store = openSqliteStore(outDir, { create: false, readOnly: true });
        const rowsAfterSync = getAllAskEmbeddings(store, null);
        assert.deepEqual(rowsAfterSync.map((r) => r.nodeId), ["src/one.js#tokenVerify"]);

        // Repeat orphan check for async buildAskEmbeddings(..., { force: true })
        buildAskEmbeddingsSync(repo, { contextDir: outDir, graph: fullGraph });
        const r3 = await buildAskEmbeddings(repo, { contextDir: outDir, graph: shrunkGraph, force: true });
        assert.equal(r3.deleted, 1, "force rebuild async must delete orphaned node from ask_embeddings");
        invalidateGraphCaches(outDir);
        const rowsAfterAsync = getAllAskEmbeddings(openSqliteStore(outDir, { create: false, readOnly: true }), null);
        assert.deepEqual(rowsAfterAsync.map((r) => r.nodeId), ["src/one.js#tokenVerify"]);

        // 3. resolveSemanticQueryVectorSync with rejecting async embedFn must NOT leak UnhandledPromiseRejection
        let unhandled = false;
        const onUnhandled = () => { unhandled = true; };
        process.on("unhandledRejection", onUnhandled);
        try {
            const syncVec = resolveSemanticQueryVectorSync("auth token", 128, {
                embedFn: async () => { throw new Error("async embed boom"); },
            });
            assert.equal(syncVec, null, "async embedFn in sync path must return null, not offline vector");
            await new Promise((r) => setTimeout(r, 25));
            assert.equal(unhandled, false, "must not leak UnhandledPromiseRejection");

            assert.throws(
                () => resolveSemanticQueryVectorSync("auth token", 128, {
                    embedFn: async () => [[1, 0, 0, 0]],
                    fallbackOnUnavailable: false,
                }),
                /askAsync/,
            );
        }
        finally {
            process.off("unhandledRejection", onUnhandled);
        }

        // 4. Local HTTP endpoint: redirect rejection, vector-count validation, mid-batch fallback uniformity, askAsync model alignment
        let reqCount = 0;
        const server = http.createServer((req, res) => {
            let body = "";
            req.on("data", (c) => { body += c; });
            req.on("end", () => {
                if (req.url === "/redirect") {
                    res.writeHead(302, { location: "http://127.0.0.1:1/other" });
                    res.end();
                    return;
                }
                if (req.url === "/bad-count") {
                    res.writeHead(200, { "content-type": "application/json" });
                    res.end(JSON.stringify({ embeddings: [[1, 0, 0, 0]] }));
                    return;
                }
                if (req.url === "/flaky-batch") {
                    reqCount++;
                    if (reqCount === 1) {
                        res.writeHead(200, { "content-type": "application/json" });
                        res.end(JSON.stringify({ embeddings: [[1, 0, 0, 0]] }));
                    }
                    else {
                        res.writeHead(503, { "content-type": "application/json" });
                        res.end(JSON.stringify({ error: "down" }));
                    }
                    return;
                }
                res.writeHead(503);
                res.end();
            });
        });
        await new Promise((r) => server.listen(0, "127.0.0.1", r));
        const { port } = server.address();
        const base = `http://127.0.0.1:${port}`;
        try {
            // Redirect rejected when fallback disabled
            await assert.rejects(
                () => embedTexts(["a"], { semanticEndpoint: `${base}/redirect`, semanticModel: "remote-m", fallbackOnUnavailable: false }),
                /redirect|fetch/i,
            );

            // Vector count mismatch rejected when fallback disabled
            await assert.rejects(
                () => embedTexts(["a", "b"], { semanticEndpoint: `${base}/bad-count`, semanticModel: "remote-m", fallbackOnUnavailable: false }),
                /count mismatch/i,
            );

            // Mid-batch fallback must NOT commit mixed-model/mixed-dim rows
            reqCount = 0;
            const resMixed = await buildAskEmbeddings(repo, {
                contextDir: outDir,
                graph: fullGraph,
                force: true,
                batchSize: 1,
                semanticEndpoint: `${base}/flaky-batch`,
                semanticModel: "remote-768",
            });
            assert.equal(resMixed.provider, "offline-fallback");
            assert.equal(resMixed.model, DEFAULT_SEMANTIC_MODEL);
            const committed = getAllAskEmbeddings(openSqliteStore(outDir, { create: false, readOnly: true }), null);
            assert.equal(committed.length, 2);
            const models = new Set(committed.map((r) => r.model));
            const dims = new Set(committed.map((r) => r.dim));
            assert.deepEqual([...models], [DEFAULT_SEMANTIC_MODEL], "all rows must share uniform fallback model");
            assert.equal(dims.size, 1, "all rows must share uniform dimension");

            // askAsync after endpoint fallback must forward res.model (DEFAULT_SEMANTIC_MODEL), matching offline rows
            await buildGraph(repo, { outDir });
            await buildAskEmbeddings(repo, { contextDir: outDir, force: true });
            const askRes = await askAsync(repo, "verify oauth credential", {
                contextDir: outDir,
                semantic: true,
                semanticEndpoint: `${base}/down`,
                semanticModel: "remote-768",
            });
            assert.ok(Array.isArray(askRes.hits) && askRes.hits.length >= 1, "askAsync fallback should match offline embeddings via res.model");
        }
        finally {
            await new Promise((r) => server.close(r));
        }
    });
});
