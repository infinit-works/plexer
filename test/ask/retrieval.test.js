import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, describe, it } from "node:test";
import http from "node:http";
import { execFileSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { MAX_CONTIGUOUS_SECONDARY_LINES } from "../../src/ask/crux.js";
import { canFastSliceExplicitSpans, readSpans } from "../../src/ask/read-spans.js";
import { inlineSource } from "../../src/ask/source-inline.js";
import { blastRadius, blastRadiusIn, importSpecMatchesPath } from "../../src/blast/blast.js";
import { textReport } from "../../src/blast/render.js";
import { scoreBlastRisk } from "../../src/blast/risk.js";
import { invalidateGraphCaches, loadGraphCached } from "../../src/context/graph-store.js";
import { applyPlexerPatch } from "../../src/edit/patch.js";
import { applyPlexerRename } from "../../src/edit/rename.js";
import { buildGraph } from "../../src/graph/build.js";
import { formatGrepResult, runGrepCommand, runGrepWithRegexFallback, zeroHitNote } from "../../src/search/grep-cli.js";
import { tryRealpath } from "../../src/util/fs.js";
import { fileReader, isHiddenDotPath, isSensitiveOrDotPath, isSensitivePath, resolveSafeRepoFile } from "../../src/util/spans.js";
import { buildFoldedFileView } from "../../src/ask/fold.js";
import { writeAskIndex } from "../../src/ask/write-index.js";
import { ask, askAsync, formatAsk } from "../../src/ask/ask.js";
import { buildAskEmbeddings, buildAskEmbeddingsSync, DEFAULT_SEMANTIC_MODEL, embedTexts, querySemanticCandidates, resolveSemanticQueryVectorSync, tryLoadLocalOnnxEmbedder } from "../../src/ask/semantic.js";
import { contextDirFor } from "../../src/context/node-file.js";
import { grepGraph, grepGraphMany } from "../../src/search/grep.js";
import { compileSafeUserRegex } from "../../src/search/user-regexp.js";
import { closeSqliteStores, getAllAskEmbeddings, openSqliteStore, prepareStmt, sqliteStorePath } from "../../src/storage/sqlite-store.js";
import { extractLiterals, isTokenDroppedByTokenize, stemCounts, stemToken, tokenize } from "../../src/ask/tokenize.js";
import { queryAskPostings } from "../../src/ask/index-file.js";
import { personalizedPageRank } from "../../src/ask/graph-rank.js";
import { combineComparableScopes } from "../../src/ask/fuse.js";
import { isRedundantSnippet } from "../../src/ask/text-helpers.js";
import { formatSkeleton, skeleton } from "../../src/ask/skeleton.js";
import { readSourceFile } from "../../src/util/source.js";
import { edgeWalk, impactOfMany, MAX_CLOSURE_NODES } from "../../src/graph/traverse.js";
import { buildRepoMap, formatRepoMap } from "../../src/graph/map.js";
import { applyHunks, readPreImageFile, readPreImageFilesBatch } from "../../src/blast/diff.js";
import { ownersFor } from "../../src/blast/owners.js";
import { createTempTracker, runPlexerCli, writeFilesAndCommit } from "../helpers/git-fixture.js";

describe("retrieval: ask, search, blast and edit surface", () => {
function withTempDir(prefix, fn) {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    try {
        return fn(dir);
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
}

async function withTempDirAsync(prefix, fn) {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    try {
        return await fn(dir);
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
}

describe("v34 M3: span.js secret enforcement vs allowlisted dotfiles", () => {
    it("blocks all sensitive paths even when allowDot is true, while allowing CI/config dotfiles", () => {
        const sensitivePaths = [
            ".env",
            ".env.local",
            ".env.production",
            ".envrc",
            ".env-staging",
            ".env_prod",
            ".npmrc",
            ".pypirc",
            ".netrc",
            ".htpasswd",
            ".pgpass",
            ".my.cnf",
            ".git-credentials",
            "certs/server.pem",
            "keys/api.key",
            "tls/bundle.p12",
            "tls/bundle.pfx",
            "java/trust.jks",
            "android/release.keystore",
            "vault/passwords.kdbx",
            "ssh/client.ppk",
            "vpn/office.ovpn",
            "secrets/token.gpg",
            "secrets/token.age",
            "id_rsa",
            "keys/id_rsa_deploy",
            "keys/id_ed25519",
            "keys/id_ecdsa.pub",
            "keys/id_dsa",
            ".git/config",
            ".git/hooks/pre-commit",
            ".ssh/authorized_keys",
            ".aws/credentials",
            ".aws/.env.example",
            ".gnupg/secring.gpg",
            ".kube/config",
            ".docker/config.json",
            ".azure/accessTokens.json",
            ".gcloud/credentials.db",
        ];
        for (const p of sensitivePaths) {
            assert.equal(isSensitivePath(p), true, `expected isSensitivePath(${p}) === true`);
            assert.equal(isSensitiveOrDotPath(p), true, `expected isSensitiveOrDotPath(${p}) === true`);
        }

        const allowedConfigPaths = [
            ".env.example",
            ".env.sample",
            ".env.template",
            ".env.defaults",
            ".env.dist",
            ".env.schema",
            ".github/workflows/ci.yml",
            ".gitlab/ci.yml",
            ".circleci/config.yml",
            ".husky/pre-commit",
            ".vscode/settings.json",
            ".luaurc",
            ".eslintrc.cjs",
            ".prettierrc.json",
            ".editorconfig",
            ".gitignore",
            ".ignore",
            ".nvmrc",
            ".node-version",
            ".python-version",
            ".tool-versions",
            ".stylelintrc.json",
            ".babelrc.json",
            ".swcrc",
        ];
        for (const p of allowedConfigPaths) {
            assert.equal(isSensitivePath(p), false, `expected isSensitivePath(${p}) === false`);
            assert.equal(isHiddenDotPath(p), false, `expected isHiddenDotPath(${p}) === false`);
            assert.equal(isSensitiveOrDotPath(p), false, `expected isSensitiveOrDotPath(${p}) === false`);
        }

        assert.equal(isHiddenDotPath(".hidden/secret.txt"), true);
        assert.equal(isHiddenDotPath(".\\env"), true);
        assert.equal(isHiddenDotPath(".\\\\secret"), true);
        assert.equal(isHiddenDotPath(".git/HEAD"), true);
    });

    it("enforces isSensitivePath in resolveSafeRepoFile even with allowDot: true and rejects directories cleanly", () => {
        withTempDir("plexer-m3-span-", (repo) => {
            const outside = mkdtempSync(join(tmpdir(), "plexer-m3-out-"));
            try {
                mkdirSync(join(repo, ".github", "workflows"), { recursive: true });
                mkdirSync(join(repo, ".git", "hooks"), { recursive: true });
                mkdirSync(join(repo, "src"), { recursive: true });
                writeFileSync(join(repo, ".env"), "SECRET=1\n", "utf8");
                writeFileSync(join(repo, ".env.example"), "SECRET=placeholder\n", "utf8");
                writeFileSync(join(repo, ".github", "workflows", "ci.yml"), "name: CI\n", "utf8");
                writeFileSync(join(repo, ".git", "hooks", "pre-commit"), "#!/bin/sh\n", "utf8");
                writeFileSync(join(repo, "src", "app.js"), "export const x = 1;\n", "utf8");
                writeFileSync(join(outside, "leak.js"), "export const leak = 1;\n", "utf8");
                symlinkSync(join(repo, ".env"), join(repo, "src", "env-link.js"));
                symlinkSync(join(outside, "leak.js"), join(repo, "src", "escape-link.js"));

                const absRoot = resolve(repo);
                const realRoot = tryRealpath(absRoot);

                assert.equal(resolveSafeRepoFile(absRoot, realRoot, ".env", { allowDot: true }), null);
                assert.equal(resolveSafeRepoFile(absRoot, realRoot, ".git/hooks/pre-commit", { allowDot: true }), null);
                assert.equal(resolveSafeRepoFile(absRoot, realRoot, "src/env-link.js", { allowDot: true }), null);
                assert.equal(resolveSafeRepoFile(absRoot, realRoot, "src/escape-link.js", { allowDot: true }), null);
                assert.equal(resolveSafeRepoFile(absRoot, realRoot, "."), null);
                assert.equal(resolveSafeRepoFile(absRoot, realRoot, "src"), null);

                const ciSafe = resolveSafeRepoFile(absRoot, realRoot, ".github/workflows/ci.yml");
                assert.ok(ciSafe, "expected .github/workflows/ci.yml to resolve cleanly");
                assert.equal(ciSafe.rel, ".github/workflows/ci.yml");

                const envExSafe = resolveSafeRepoFile(absRoot, realRoot, ".env.example");
                assert.ok(envExSafe, "expected .env.example to resolve cleanly");
            } finally {
                rmSync(outside, { recursive: true, force: true });
            }
        });
    });
});

describe("v34 C5 + H1: patch & rename path jail, custom contextDir, and prose/property guards", () => {
    it("jails applyPlexerPatch against secrets, .git/hooks, directories, symlinks, and refreshes custom contextDir", async () => {
        await withTempDirAsync("plexer-c5-patch-", async (repo) => {
            const customCtx = mkdtempSync(join(tmpdir(), "plexer-c5-ctx-"));
            const outside = mkdtempSync(join(tmpdir(), "plexer-c5-out-"));
            try {
                mkdirSync(join(repo, "src"), { recursive: true });
                mkdirSync(join(repo, ".git", "hooks"), { recursive: true });
                writeFileSync(join(repo, ".env"), "API_KEY=secret\n", "utf8");
                writeFileSync(join(repo, ".git", "hooks", "pre-commit"), "#!/bin/sh\necho ok\n", "utf8");
                writeFileSync(join(outside, "target.js"), "export const z = 1;\n", "utf8");
                symlinkSync(join(repo, ".env"), join(repo, "src", "sneaky-env.js"));
                symlinkSync(join(outside, "target.js"), join(repo, "src", "sneaky-out.js"));
                writeFileSync(
                    join(repo, "src", "math.js"),
                    "export function doubleVal(n) {\n    return n * 2;\n}\n",
                    "utf8",
                );

                await buildGraph(repo, { force: true, contextDir: customCtx });

                for (const badSpec of [
                    ".env:L1-L1",
                    ".git/hooks/pre-commit:L1-L1",
                    ".:L1-L1",
                    "src:L1-L1",
                    "../outside.js:L1-L1",
                    "src/sneaky-env.js:L1-L1",
                    "src/sneaky-out.js:L1-L1",
                ]) {
                    const res = await applyPlexerPatch(repo, badSpec, { body: "hacked", contextDir: customCtx });
                    assert.equal(res.ok, false, `expected patch to reject ${badSpec}`);
                }
                assert.equal(readFileSync(join(repo, ".env"), "utf8"), "API_KEY=secret\n");
                assert.equal(readFileSync(join(outside, "target.js"), "utf8"), "export const z = 1;\n");

                const ok = await applyPlexerPatch(repo, "src/math.js:doubleVal", {
                    body: "export function doubleVal(n) {\n    return n * 3;\n}",
                    contextDir: customCtx,
                });
                assert.equal(ok.ok, true, `expected valid patch with custom contextDir: ${ok.error}`);
                assert.match(readFileSync(join(repo, "src", "math.js"), "utf8"), /n \* 3/);
                assert.ok(loadGraphCached(customCtx), "custom contextDir graph should remain loadable after refresh");
            } finally {
                rmSync(customCtx, { recursive: true, force: true });
                rmSync(outside, { recursive: true, force: true });
            }
        });
    });

    it("guards applyPlexerRename against prose/JSON/YAML mutation and unrelated property/shorthand keys", async () => {
        await withTempDirAsync("plexer-c5-rename-", async (repo) => {
            const customCtx = mkdtempSync(join(tmpdir(), "plexer-c5-rctx-"));
            try {
                mkdirSync(join(repo, "src"), { recursive: true });
                writeFileSync(
                    join(repo, "src", "fees.js"),
                    "export function calcFee(amount) {\n    return amount * 0.05;\n}\n",
                    "utf8",
                );
                writeFileSync(
                    join(repo, "src", "checkout.js"),
                    [
                        "import { calcFee } from './fees.js';",
                        "export function runCheckout(order, meta) {",
                        "    const fee = calcFee(order.total);",
                        "    const fromObj = meta.calcFee;",
                        "    const payload = { calcFee: fee, total: order.total };",
                        "    const { calcFee: extracted } = payload;",
                        "    return { calcFee, fee, fromObj, extracted };",
                        "}",
                    ].join("\n") + "\n",
                    "utf8",
                );
                writeFileSync(join(repo, "README.md"), "# Fees\nCall `calcFee` from `src/fees.js`.\n", "utf8");
                writeFileSync(join(repo, "package.json"), JSON.stringify({ name: "demo", main: "src/fees.js", note: "calcFee" }, null, 2) + "\n", "utf8");

                await buildGraph(repo, { force: true, contextDir: customCtx });

                const res = await applyPlexerRename(repo, "calcFee", "computeServiceFee", { contextDir: customCtx });
                assert.equal(res.ok, true, `rename failed: ${res.error}`);
                assert.equal(res.filesChanged, 2);

                const checkout = readFileSync(join(repo, "src", "checkout.js"), "utf8");
                assert.match(checkout, /import \{ computeServiceFee \} from '\.\/fees\.js';/);
                assert.match(checkout, /const fee = computeServiceFee\(order\.total\);/);
                assert.match(checkout, /const fromObj = meta\.calcFee;/, "unrelated .calcFee property access must stay untouched");
                assert.match(checkout, /const payload = \{ calcFee: fee,/, "object key calcFee: must stay untouched");
                assert.match(checkout, /const \{ calcFee: extracted \} = payload;/, "destructuring key must stay untouched");
                assert.match(checkout, /return \{ calcFee: computeServiceFee, fee,/, "object shorthand property { calcFee } must preserve key while updating value binding");

                assert.match(readFileSync(join(repo, "README.md"), "utf8"), /`calcFee`/, "README.md must NOT be mutated");
                assert.match(readFileSync(join(repo, "package.json"), "utf8"), /"calcFee"/, "package.json must NOT be mutated");
            } finally {
                rmSync(customCtx, { recursive: true, force: true });
            }
        });
    });
});

describe("v34 Phase 4 NC3: grep-cli subdirectory diversification & zeroHitNote", () => {
    it("diversifies grouped hits round-robin across subdirectories so one noisy dir never hides others", () => {
        const groups = [];
        for (let i = 0; i < 18; i++) {
            groups.push({
                path: `src/adapters/adapter${i}.js`,
                symbol: { id: `src/adapters/adapter${i}.js#send${i}`, name: `send${i}`, kind: "function", path: `src/adapters/adapter${i}.js`, span: "L1-L10" },
                inDegree: 50 - i,
                hits: [{ line: 4, text: `export function send${i}() { return settle(); }` }],
                omittedHits: 0,
            });
        }
        groups.push({
            path: "src/clearing/netting.js",
            symbol: { id: "src/clearing/netting.js#netBatch", name: "netBatch", kind: "function", path: "src/clearing/netting.js", span: "L10-L30" },
            inDegree: 12,
            hits: [{ line: 18, text: "return settle(batch);" }],
            omittedHits: 0,
        });
        groups.push({
            path: "src/ledger/journal.js",
            symbol: { id: "src/ledger/journal.js#postEntry", name: "postEntry", kind: "function", path: "src/ledger/journal.js", span: "L5-L20" },
            inDegree: 8,
            hits: [{ line: 9, text: "if (settle) commit();" }],
            omittedHits: 0,
        });

        const formatted = formatGrepResult({
            pattern: "settle",
            filesSearched: 20,
            totalHits: groups.length,
            groups,
            truncated: { files: 0, hits: 0 },
        }, { maxBytes: 1100 });

        assert.ok(formatted.includes("src/adapters/adapter0.js"), "top adapter hit should appear");
        assert.ok(formatted.includes("src/clearing/netting.js"), "src/clearing hit must not be hidden by src/adapters saturation");
        assert.ok(formatted.includes("src/ledger/journal.js"), "src/ledger hit must not be hidden by src/adapters saturation");
    });

    it("suppresses bare-symbol hint for dotted filename/import patterns and scoped searches", () => {
        const jsNote = zeroHitNote({ pattern: "foo.js", filesSearched: 12, truncated: { files: 0 } });
        assert.ok(!jsNote.includes("retry with a bare symbol/substring"), `unexpected hint in: ${jsNote}`);

        const pyNote = zeroHitNote({ pattern: "bar.py", filesSearched: 12, truncated: { files: 0 } });
        assert.ok(!pyNote.includes("retry with a bare symbol/substring"), `unexpected hint in: ${pyNote}`);

        const scopedNote = zeroHitNote({ pattern: "missingFn", filesSearched: 3, scope: "src/clearing", truncated: { files: 0 } });
        assert.ok(!scopedNote.includes("retry with a bare symbol/substring"), `unexpected hint in: ${scopedNote}`);
        assert.ok(scopedNote.includes("src/clearing"), `expected scope path in: ${scopedNote}`);

        const normalNote = zeroHitNote({ pattern: "missingFn", filesSearched: 12, truncated: { files: 0 } });
        assert.ok(normalNote.includes("retry with a bare symbol/substring"), `expected normal hint in: ${normalNote}`);
    });
});

describe("v34 Phase 4: source-inline class+module dedupe, secondary cap 48, and large-file sibling preference", () => {
    it("does not duplicate a class starting at L1 inside a module span starting at L1", () => {
        withTempDir("plexer-inline-dedupe-", (repo) => {
            mkdirSync(join(repo, "src"), { recursive: true });
            const code = [
                "export class LedgerEngine {",
                "    constructor(store) {",
                "        this.store = store;",
                "    }",
                "    post(entry) {",
                "        return this.store.save(entry);",
                "    }",
                "}",
            ].join("\n") + "\n";
            writeFileSync(join(repo, "src", "ledger.js"), code, "utf8");

            const modNode = { id: "src/ledger.js#LedgerModule", name: "LedgerModule", kind: "module", path: "src/ledger.js", span: "L1-L8", exported: true };
            const clsNode = { id: "src/ledger.js#LedgerEngine", name: "LedgerEngine", kind: "class", path: "src/ledger.js", span: "L1-L8", exported: true };
            const graph = {
                nodes: [
                    { id: "src/ledger.js", name: "ledger.js", kind: "file", path: "src/ledger.js", span: "L1-L8" },
                    modNode,
                    clsNode,
                ],
                edges: [
                    { source: modNode.id, target: clsNode.id, relation: "calls" },
                ],
            };
            const askRes = {
                hits: [
                    { kind: "symbol", title: "LedgerModule · module", pointer: "src/ledger.js:L1-L8", score: 1.0 },
                ],
            };
            inlineSource(repo, askRes.hits, graph, false, "LedgerEngine post", { editEnvelope: false });
            const inlined = askRes.hits[0].code ?? "";
            assert.ok(inlined.includes("export class LedgerEngine"), "primary hit should include class body");
            assert.ok(!inlined.includes("// same-file helper: LedgerEngine"), `must not duplicate L1 class as helper:\n${inlined}`);
        });
    });

    it("uses MAX_CONTIGUOUS_SECONDARY_LINES = 48 so small secondary files inline without crux truncation", () => {
        assert.equal(MAX_CONTIGUOUS_SECONDARY_LINES, 48);
        withTempDir("plexer-inline-sec48-", (repo) => {
            mkdirSync(join(repo, "src"), { recursive: true });
            writeFileSync(join(repo, "src", "primary.js"), "export function entryPoint(x) {\n    return x + 1;\n}\n", "utf8");
            const secLines = ["export function writeJournal(entries) {"];
            for (let i = 1; i <= 36; i++) secLines.push(`    const step${i} = entries.length + ${i};`);
            secLines.push("    return step36;");
            secLines.push("}");
            writeFileSync(join(repo, "src", "journal.js"), secLines.join("\n") + "\n", "utf8");

            const graph = {
                nodes: [
                    { id: "src/primary.js", name: "primary.js", kind: "file", path: "src/primary.js", span: "L1-L3" },
                    { id: "src/primary.js#entryPoint", name: "entryPoint", kind: "function", path: "src/primary.js", span: "L1-L3", exported: true },
                    { id: "src/journal.js", name: "journal.js", kind: "file", path: "src/journal.js", span: "L1-L39" },
                    { id: "src/journal.js#writeJournal", name: "writeJournal", kind: "function", path: "src/journal.js", span: "L1-L39", exported: true },
                ],
                edges: [],
            };
            const askRes = {
                hits: [
                    { kind: "symbol", title: "entryPoint · function", pointer: "src/primary.js:L1-L3", score: 1.0 },
                    { kind: "symbol", title: "writeJournal · function", pointer: "src/journal.js:L1-L39", score: 0.9 },
                ],
            };
            inlineSource(repo, askRes.hits, graph, false, "entryPoint writeJournal", { maxSourceBytes: 6000 });
            const secCode = askRes.hits[1].code ?? "";
            assert.ok(secCode.includes("const step36 = entries.length + 36;"), `expected full 39L secondary hit:\n${secCode}`);
            assert.ok(!secCode.includes("… ("), `secondary <48L file should not be crux-truncated:\n${secCode}`);
        });
    });

    it("prefers direct same-file logic method (>=6L) over 1-line interface/property snippet in >200L files", () => {
        withTempDir("plexer-inline-large-", (repo) => {
            mkdirSync(join(repo, "src"), { recursive: true });
            const lines = [
                "export interface SettlementProp { settlementFlag: boolean; }",
                "",
                "export function settleOrder(order) {",
                "    const valid = validateSettlement(order);",
                "    return valid ? order.amount : 0;",
                "}",
                "",
                "function validateSettlement(order) {",
                "    if (!order) return false;",
                "    if (order.amount <= 0) return false;",
                "    if (order.cancelled) return false;",
                "    const limit = 10000;",
                "    if (order.amount > limit) return false;",
                "    return order.currency === 'USD';",
                "}",
            ];
            while (lines.length < 220) lines.push(`// filler line ${lines.length + 1}`);
            writeFileSync(join(repo, "src", "big-engine.ts"), lines.join("\n") + "\n", "utf8");

            const propNode = { id: "src/big-engine.ts#SettlementProp", name: "SettlementProp", kind: "interface", path: "src/big-engine.ts", span: "L1-L1", exported: true };
            const primaryNode = { id: "src/big-engine.ts#settleOrder", name: "settleOrder", kind: "function", path: "src/big-engine.ts", span: "L3-L6", exported: true };
            const calleeNode = { id: "src/big-engine.ts#validateSettlement", name: "validateSettlement", kind: "function", path: "src/big-engine.ts", span: "L8-L15", exported: false };
            const graph = {
                nodes: [
                    { id: "src/big-engine.ts", name: "big-engine.ts", kind: "file", path: "src/big-engine.ts", span: "L1-L220" },
                    propNode,
                    primaryNode,
                    calleeNode,
                ],
                edges: [
                    { source: primaryNode.id, target: propNode.id, relation: "calls" },
                    { source: primaryNode.id, target: calleeNode.id, relation: "calls" },
                ],
            };
            const askRes = {
                hits: [
                    { kind: "symbol", title: "settleOrder · function", pointer: "src/big-engine.ts:L3-L6", score: 1.0 },
                ],
            };
            inlineSource(repo, askRes.hits, graph, false, "settleOrder settlement", { editEnvelope: true });
            const code = askRes.hits[0].code ?? "";
            assert.ok(code.includes("validateSettlement"), `expected 8L logic callee to be inlined:\n${code}`);
            assert.ok(!code.includes("// same-file helper: SettlementProp"), `must prefer logic method over 1L interface:\n${code}`);
        });
    });
});

describe("v34 Phase 3: blast artifact seeds, top-of-report coupled summary, and read --callers artifact links", () => {
    it("treats changed artifact nodes as valid blast seeds (not unindexed) and captures outgoing artifact/schema links", () => {
        const graph = {
            nodes: [
                { id: ".github/workflows/ci.yml", name: "ci.yml", kind: "workflow", path: ".github/workflows/ci.yml", span: "L1-L20", artifact: true },
                { id: "src/deploy.js", name: "deploy.js", kind: "file", path: "src/deploy.js", span: "L1-L10" },
                { id: "src/deploy.js#runDeploy", name: "runDeploy", kind: "function", path: "src/deploy.js", span: "L1-L10", exported: true },
            ],
            edges: [
                { source: ".github/workflows/ci.yml", target: "src/deploy.js", relation: "workflow_link", sites: [12] },
            ],
        };
        const res = blastRadius(graph, [{ path: ".github/workflows/ci.yml", status: "modified", ranges: [{ start: 10, end: 14 }] }]);
        assert.deepEqual(res.unindexed, [], "changed artifact file must not be reported unindexed");
        assert.equal(res.seeds.length, 1);
        assert.equal(res.seeds[0].path, ".github/workflows/ci.yml");
        assert.ok(Array.isArray(res.artifactLinks) && res.artifactLinks.length >= 1, "should include 1-hop outgoing artifact link");
        assert.equal(res.artifactLinks[0].direction, "out");
        assert.equal(res.artifactLinks[0].targetPath, "src/deploy.js");
    });

    it("renders coupled artifact links near the top before large 60+ symbol impact lists and formats via: for hop 2", () => {
        const nodes = [
            { id: "src/core.js", name: "core.js", kind: "file", path: "src/core.js", span: "L1-L10" },
            { id: "src/core.js#coreFn", name: "coreFn", kind: "function", path: "src/core.js", span: "L1-L10", exported: true },
            { id: ".github/workflows/release.yml", name: "release.yml", kind: "workflow", path: ".github/workflows/release.yml", span: "L1-L30", artifact: true },
            { id: "db/schema.sql", name: "schema.sql", kind: "config", path: "db/schema.sql", span: "L1-L20", artifact: true },
        ];
        const edges = [
            { source: ".github/workflows/release.yml", target: "src/core.js", relation: "workflow_link", sites: [14] },
            { source: "db/schema.sql", target: "src/core.js#coreFn", relation: "schema_link", sites: [7] },
        ];
        for (let i = 0; i < 90; i++) {
            const fp = `src/consumers/mod_${String(i).padStart(2, "0")}/very_long_consumer_module_name_${i}.js`;
            const sid = `${fp}#consumeCoreSymbolHandler_${i}`;
            nodes.push(
                { id: fp, name: `very_long_consumer_module_name_${i}.js`, kind: "file", path: fp, span: "L1-L20" },
                { id: sid, name: `consumeCoreSymbolHandler_${i}`, kind: "function", path: fp, span: "L1-L20", exported: true },
            );
            edges.push({ source: sid, target: "src/core.js#coreFn", relation: "calls" });
        }

        const res = blastRadius(
            { nodes, edges },
            [{ path: "src/core.js", status: "modified", ranges: [{ start: 1, end: 10 }] }],
            "working tree",
            { depth: 2 },
        );
        assert.ok(res.artifactLinks.some((l) => l.relation === "workflow_link"));
        assert.ok(res.artifactLinks.some((l) => l.relation === "schema_link"));

        // Add a synthetic hop-2 link to verify `via:` formatting cleanly regardless of traverse.js rollout
        res.artifactLinks.push({
            source: "README.md",
            sourcePath: "README.md",
            target: "src/core.js",
            targetPath: "src/core.js",
            relation: "doc_link",
            sites: [5],
            hop: 2,
            via: "src/barrel.js",
        });

        const text = textReport(res);
        const linkPos = text.indexOf("doc/config links");
        const firstImpactPos = text.indexOf("calls ← consumeCoreSymbolHandler_");
        assert.ok(linkPos > 0, `expected doc/config links in blast report:\n${text}`);
        assert.ok(firstImpactPos > 0, "expected impacted symbols in blast report");
        assert.ok(linkPos < firstImpactPos, "coupled/artifact links must appear BEFORE the 60-symbol impact list so 8KB cap never truncates them");
        assert.ok(text.includes("via: src/barrel.js"), `expected hop-2 via formatting in:\n${text}`);

        const riskWithLinks = scoreBlastRisk({ changed: res.changed, impacted: [], areas: [], artifactLinks: res.artifactLinks });
        const riskWithoutLinks = scoreBlastRisk({ changed: res.changed, impacted: [], areas: [], artifactLinks: [] });
        assert.ok(riskWithLinks.score > riskWithoutLinks.score, `expected artifactLinks to raise risk score (${riskWithLinks.score} vs ${riskWithoutLinks.score})`);
    });

    it("surfaces up to 2 non-test artifact/schema link sources in readSpans --callers", () => {
        withTempDir("plexer-read-callers-", (repo) => {
            mkdirSync(join(repo, "src"), { recursive: true });
            writeFileSync(
                join(repo, "src", "engine.js"),
                "export function runEngine(input) {\n    return input * 2;\n}\n",
                "utf8",
            );
            const graph = {
                nodes: [
                    { id: "src/engine.js", name: "engine.js", kind: "file", path: "src/engine.js", span: "L1-L3" },
                    { id: "src/engine.js#runEngine", name: "runEngine", kind: "function", path: "src/engine.js", span: "L1-L3", exported: true },
                    { id: "src/cli.js#main", name: "main", kind: "function", path: "src/cli.js", span: "L5-L12" },
                    { id: ".github/workflows/ci.yml", name: "ci.yml", kind: "workflow", path: ".github/workflows/ci.yml", span: "L1-L20", artifact: true },
                    { id: "db/schema.sql", name: "schema.sql", kind: "config", path: "db/schema.sql", span: "L1-L10", artifact: true },
                    { id: "docs/guide.md", name: "guide.md", kind: "doc", path: "docs/guide.md", span: "L1-L15", artifact: true },
                    { id: "test/notes.md", name: "notes.md", kind: "doc", path: "test/notes.md", span: "L1-L5", artifact: true },
                ],
                edges: [
                    { source: "src/cli.js#main", target: "src/engine.js#runEngine", relation: "calls", line: 8 },
                    { source: "test/notes.md", target: "src/engine.js", relation: "doc_link", sites: [2] },
                    { source: ".github/workflows/ci.yml", target: "src/engine.js", relation: "workflow_link", sites: [15] },
                    { source: "db/schema.sql", target: "src/engine.js#runEngine", relation: "schema_link", sites: [4] },
                    { source: "docs/guide.md", target: "src/engine.js", relation: "doc_link", sites: [9] },
                ],
            };

            const res = readSpans(repo, ["src/engine.js:runEngine"], { callers: true, graph });
            assert.equal(res.blocks.length, 1);
            const callers = res.blocks[0].callers ?? [];
            assert.ok(callers.some((c) => c.includes("main (src/cli.js:L8)")), `expected code caller in ${JSON.stringify(callers)}`);
            const artCallers = callers.filter((c) => c.includes("[workflow_link]") || c.includes("[schema_link]") || c.includes("[doc_link]"));
            assert.equal(artCallers.length, 2, `expected cap of 2 non-test artifact/schema callers, got: ${JSON.stringify(artCallers)}`);
            assert.ok(!callers.some((c) => c.includes("test/notes.md")), "test artifact link must be excluded");
        });
    });
});
});

describe("retrieval: review fixes", () => {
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
            if (model === "model-missing") {
                throw Object.assign(new Error("model-missing not found locally"), { code: "ENOENT" });
            }
            return {
                pipeline: async (_task, m) => async () => ({ data: m === "model-a" ? [1, 0, 0, 0] : [0, 1, 0, 0] }),
            };
        };

        const pA1 = await tryLoadLocalOnnxEmbedder("model-a", mockLoader);
        const pA2 = await tryLoadLocalOnnxEmbedder("model-a", mockLoader);
        const pB1 = await tryLoadLocalOnnxEmbedder("model-b", mockLoader);
        // RA-106: generic runtime errors propagate instead of silently degrading to offline vectors
        await assert.rejects(tryLoadLocalOnnxEmbedder("model-flaky", mockLoader), /transient load failure/);
        const pFlakyRetry = await tryLoadLocalOnnxEmbedder("model-flaky", mockLoader);
        // A model that simply is not installed locally is an expected miss -> null
        const pMissing = await tryLoadLocalOnnxEmbedder("model-missing", mockLoader);

        assert.ok(pA1 && pA1 === pA2, "same model should hit ONNX cache");
        assert.ok(pB1 && pB1 !== pA1, "different model must not reuse first model's ONNX pipeline");
        assert.equal(pMissing, null, "locally-missing ONNX model should return null");
        assert.ok(typeof pFlakyRetry === "function", "transient ONNX load failure must not be cached permanently");
        assert.deepEqual(loadLog, ["model-a", "model-b", "model-flaky", "model-flaky", "model-missing"]);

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
});

describe("retrieval: tokenize, index, spans, traverse and blast", () => {
const tracker = createTempTracker("plexer-wave2-");
after(() => {
    closeSqliteStores();
    tracker.cleanup();
});

function commitRepo(root, files, message = "update") {
    for (const [rel, content] of Object.entries(files)) {
        const full = join(root, rel);
        mkdirSync(join(full, ".."), { recursive: true });
        writeFileSync(full, content, "utf8");
    }
    execFileSync("git", ["add", "."], { cwd: root });
    execFileSync("git", ["-c", "commit.gpgsign=false", "commit", "-qm", message], { cwd: root });
}

describe("Wave 2: Tokenize, Index, Ask, Spans, Search, Traverse, Map & Blast", () => {
    it("tokenize handles double-consonant -er/-or, compound stems, and tightened structured literals", () => {
        assert.equal(stemToken("logger"), "log");
        assert.equal(stemToken("wrapper"), "wrap");
        assert.equal(stemToken("runner"), "run");
        assert.equal(stemToken("caller"), "call");
        assert.equal(stemToken("processor"), "process");
        assert.equal(stemToken("accessor"), "access");
        assert.ok(!tokenize("logger").includes("logg"));
        const sc = stemCounts(new Map([["mtime", 1], ["bits", 1]]));
        assert.equal(sc.get("modify"), 1);
        assert.equal(sc.get("time"), 1);
        // Q4/RA-044: benchmark-specific synonym expansions (bits -> binary) were purged
        assert.equal(sc.get("bit"), 1);
        assert.equal(sc.has("binary"), false);

        assert.equal(isTokenDroppedByTokenize("a"), true);
        assert.equal(isTokenDroppedByTokenize("from"), true);
        assert.equal(isTokenDroppedByTokenize("compute"), false);

        const lits = extractLiterals([
            "const x = a - 10; // -delta negative expression",
            "-- luau comment line with --not-a-flag",
            "/* block comment path/to/ignored */",
            "const re = /foo/g;",
            "function fn(x:string, n:number, cfg:CustomCfg) {",
            '  run("--dry-run", x);',
            "}",
        ].join("\n"));
        assert.ok(!lits.includes("-10"));
        assert.ok(!lits.includes("-delta"));
        assert.ok(!lits.includes("--not-a-flag"));
        assert.ok(!lits.includes("path/to/ignored"));
        assert.ok(!lits.includes("/foo/g"));
        assert.ok(!lits.includes("x:string"));
        assert.ok(!lits.includes("n:number"));
        assert.ok(lits.includes("cfg:customcfg"));
        assert.ok(lits.includes("--dry-run"));
    });

    it("index-file keeps stem body-only, trims exact_ident, caches docs, prunes vanished nodes, and updates lens_sums_json", async () => {
        const repo = tracker.makeTempDir("w2-index-");
        writeFilesAndCommit(repo, {
            "docs/guide.md": "# Guide\nHow payment settlement works.\n",
            "src/alpha.js": "export function computeOrder() { return fromHelper(); }\n",
            "src/beta.js": "export function otherFn() { return 1; }\n",
        });
        await buildGraph(repo);
        const outDir = contextDirFor(repo);
        const g1 = loadGraphCached(outDir);

        // stem channel must contain body stems only, NOT symbol/path-only tokens like "alpha"
        const alphaPostings = queryAskPostings(outDir, { stem: ["alpha", "comput"] });
        assert.equal(alphaPostings.postings.stem.get("alpha")?.length ?? 0, 0);
        // exact_ident channel skips tokens kept by tokenize() ("otherFn"), keeps dropped tokens ("from")
        const exactPostings = queryAskPostings(outDir, { exact_ident: ["otherFn", "from", "fromHelper"] });
        assert.equal(exactPostings.postings.exact_ident.get("otherFn")?.length ?? 0, 0);
        assert.ok((exactPostings.postings.exact_ident.get("from")?.length ?? 0) > 0);

        const db = new DatabaseSync(sqliteStorePath(outDir), { readOnly: true });
        const beforeDocsVersion = db.prepare("SELECT doc_id FROM ask_docs WHERE kind = 'doc'").all();
        assert.equal(beforeDocsVersion.length, 1);
        const metaRaw = db.prepare("SELECT value FROM meta WHERE key = 'lens_sums_json'").get();
        assert.ok(metaRaw && typeof metaRaw.value === "string");
        const sumsBefore = JSON.parse(metaRaw.value);
        assert.ok(sumsBefore.name > 0 && sumsBefore.stem > 0);
        db.close();

        // Incremental rebuild with deleted src/beta.js passed via deletedPaths omitted (only codeNodes updated)
        const g2 = {
            ...g1,
            nodes: g1.nodes.filter((n) => n.path !== "src/beta.js"),
        };
        writeAskIndex(outDir, g2, { repoRoot: repo });
        const q2 = queryAskPostings(outDir, { stem: ["comput"] });
        assert.ok(q2);
        assert.equal(typeof q2.vocab, "object");
        const db2 = new DatabaseSync(sqliteStorePath(outDir), { readOnly: true });
        const betaLeft = db2.prepare("SELECT doc_id FROM ask_docs WHERE path = 'src/beta.js'").all();
        assert.equal(betaLeft.length, 0);
        db2.close();
        assert.equal(existsSync(sqliteStorePath(outDir)), true);

        // Preloaded markdownDocs uses item.content without reading non-existent absPath
        writeAskIndex(outDir, g2, {
            repoRoot: repo,
            dirtyPaths: ["src/alpha.js"],
            markdownDocs: [{
                relPath: "docs/inmem.md",
                absPath: join(repo, "docs/does-not-exist-on-disk.md"),
                content: "# InMemoryGuide\nPreloaded content token inmemtoken.\n",
                hash: "inmem-hash-1",
            }],
        });
        const inMemPostings = queryAskPostings(outDir, { stem: ["inmemtoken"] });
        assert.ok((inMemPostings.postings.stem.get("inmemtoken")?.length ?? 0) > 0);
    });

    it("ask, graph-rank, fuse, and text-helpers normalize single-scope, prune PPR, and compact output", async () => {
        const repo = tracker.makeTempDir("w2-ask-");
        writeFilesAndCommit(repo, {
            "src/sub/billing.js": [
                "export const TAX_RATE = 0.08;",
                "export function computeInvoiceTotal(items) {",
                "  return items.reduce((s, x) => s + x.price * (1 + TAX_RATE), 0);",
                "}",
            ].join("\n"),
            "src/other/unrelated.js": [
                "export function renderBadge() { return 'ok'; }",
            ].join("\n"),
        });
        await buildGraph(repo);

        const singleScope = ask(repo, "computeInvoiceTotal", { in: "src/sub", source: true });
        assert.ok(singleScope.hits.length >= 1);
        assert.ok(singleScope.hits[0].title.includes("computeInvoiceTotal"));
        const txt = formatAsk(singleScope);
        // 1-line title + pointer without [symbol] tag
        assert.ok(!txt.includes("[symbol]"));
        assert.ok(/1\. computeInvoiceTotal · function — src\/sub\/billing\.js:L2-L4/.test(txt));

        // graph-rank pruning preserves seeds & above-floor neighbors, drops tiny tails
        const pprGraph = {
            nodes: [
                { id: "seed", kind: "function", name: "seed", path: "a.js" },
                { id: "warm", kind: "function", name: "warm", path: "a.js" },
                { id: "cold", kind: "function", name: "cold", path: "b.js" },
            ],
            edges: [
                { source: "seed", target: "warm", relation: "calls" },
                { source: "warm", target: "cold", relation: "calls" },
            ],
        };
        const unpruned = personalizedPageRank(pprGraph, new Map([["seed", 1]]), {});
        const pruned = personalizedPageRank(pprGraph, new Map([["seed", 1]]), { rescueFloor: 0.65 });
        assert.ok((unpruned.get("cold") ?? 0) > 0);
        assert.equal(pruned.has("seed"), true);
        assert.equal(pruned.has("cold"), false);

        // fuse single-scope passthrough normalization to [0, 1]
        const fused = combineComparableScopes([
            { scope: "sub", score: 10, id: "a" },
            { scope: "sub", score: 5, id: "b" },
        ]);
        assert.equal(fused.ranked[0].score, 1);
        assert.equal(fused.ranked[1].score, 0.5);

        // isRedundantSnippet inspects L<start>: line when pointer is passed
        const withConst = [
            "L1: export const TAX_RATE = 0.08;",
            "L2: export function computeInvoiceTotal(items) {",
        ].join("\n");
        assert.equal(
            isRedundantSnippet("export function computeInvoiceTotal(items) {", withConst, "src/sub/billing.js:L2-L4"),
            true,
        );
        assert.equal(
            isRedundantSnippet("export const DIFFERENT = 1;", withConst, "src/sub/billing.js:L2-L4"),
            false,
        );
    });

    it("source, span, read-spans, and skeleton strip BOM/trailing-newline, qualify methods, coalesce transitively, and enforce caps", async () => {
        const repo = tracker.makeTempDir("w2-spans-");
        const bomContent = "\uFEFF" + [
            "class ClassA {",
            "  render() { return 'a'; }",
            "}",
            "class ClassB {",
            "  render() { return 'b'; }",
            "}",
            "",
        ].join("\n");
        const bigLines = Array.from({ length: 45 }, (_, i) => `export function fn${i}() { return ${i}; }\n`).join("");
        const manyFiles = {};
        for (let i = 0; i < 15; i++) {
            manyFiles[`src/many/m${String(i).padStart(2, "0")}.js`] =
                `export function handler_${i}_very_long_name_padding() { return ${i}; }\n`.repeat(12);
        }
        writeFilesAndCommit(repo, {
            "src/view.js": bomContent,
            "src/big.js": bigLines,
            "src/CaseFile.js": "export function upperCaseFn() { return 1; }\n",
            "src/casefile.js": "export function lowerCaseFn() { return 2; }\n",
            ...manyFiles,
        });

        // BOM stripped & trailing empty string popped
        assert.ok(!readSourceFile(join(repo, "src/view.js")).startsWith("\uFEFF"));
        const fr = fileReader(repo);
        const f = fr("src/view.js");
        assert.equal(f.length, 6);

        // Fast-slice check strips rootPrefix
        assert.equal(canFastSliceExplicitSpans(repo, [`${join(repo, "src/view.js")}:1-2`]), true);

        // Error when :symbol requested without graph
        const noGraphRes = readSpans(repo, ["src/view.js:render"]);
        assert.ok(noGraphRes.blocks[0].error);

        await buildGraph(repo);

        // Qualified match prefers ClassB.render over ClassA.render
        const qualRes = readSpans(repo, ["src/view.js:ClassB.render"]);
        assert.equal(qualRes.blocks[0].error, undefined);
        assert.equal(qualRes.blocks[0].startLine, 5);
        assert.ok(qualRes.blocks[0].code.includes("return 'b'"));

        // Out-of-range start line produces explicit error
        const oobRes = readSpans(repo, ["src/view.js:99-100"]);
        assert.ok(/out of range/i.test(oobRes.blocks[0].error));

        // Transitive coalescing: [1-5], [10-15], [4-11] -> single merged span [1-15]
        const coalesced = readSpans(repo, ["src/big.js:1-5", "src/big.js:10-15", "src/big.js:4-11"]);
        assert.equal(coalesced.blocks.length, 1);
        assert.equal(coalesced.blocks[0].startLine, 1);
        assert.equal(coalesced.blocks[0].endLine, 15);

        // Explicit readSpans returns verbatim code by default; allowSeenStub enables edge-trim [seen:] markers
        const explicitFull = readSpans(repo, ["src/big.js:1-45"], {
            seenSpans: { "src/big.js": [[1, 20]] },
        });
        assert.equal(explicitFull.blocks[0].code.includes("[seen:"), false);
        const trimmed = readSpans(repo, ["src/big.js:1-45"], {
            seenSpans: { "src/big.js": [[1, 20]] },
            allowSeenStub: true,
        });
        assert.ok(trimmed.blocks[0].code.includes("[seen:"));

        // Skeleton colliding case files distinct + directory >12 truncation + 8800B cap
        const skelDir = skeleton(repo, "src/many");
        assert.ok(skelDir.omittedFiles > 0);
        const skelDirText = formatSkeleton(skelDir);
        assert.ok(Buffer.byteLength(skelDirText, "utf8") <= 8800);

        const skelUpper = skeleton(repo, "CaseFile.js");
        const skelLower = skeleton(repo, "casefile.js");
        assert.equal(skelUpper.file, "src/CaseFile.js");
        assert.equal(skelLower.file, "src/casefile.js");
        // Different-case non-exact lookup must see ambiguity instead of merging both into one file
        const skelCi = skeleton(repo, "Casefile.js");
        assert.ok(skelCi.error || skelCi.candidates?.length === 2 || skelCi.matches?.length === 2);
    });

    it("grep, grep-cli, and user-regexp support multiline, literal --fixed, inDegree, bounded quantifiers, and multi-pattern dedup", async () => {
        const repo = tracker.makeTempDir("w2-grep-");
        writeFilesAndCommit(repo, {
            "src/a.js": [
                "import { helper } from './b.js';",
                "export function alpha() {",
                "  return helper();",
                "}",
            ].join("\r\n") + "\r\n",
            "src/b.js": "export function helper() { return 1; }\n",
            "src/config.js": 'const val = "a | b";\nexport const onlyA = "a";\n',
        });
        await buildGraph(repo);
        const graph = loadGraphCached(contextDirFor(repo));

        // Multiline ^ / $ over CRLF
        const mRes = grepGraph(graph, repo, "^export function alpha", { in: "src" });
        assert.equal(mRes.groups.length, 1);
        assert.equal(mRes.groups[0].path, "src/a.js");

        // --fixed keeps "|" strictly literal and pops trailing newline so -C doesn't include phantom L+1
        const fRes = grepGraph(graph, repo, "a | b", { fixed: true, context: 2 });
        assert.equal(fRes.groups.length, 1);
        assert.ok(fRes.groups[0].hits[0].text.includes("a | b"));
        assert.ok(fRes.groups[0].contextBlocks[0].lines.every((l) => l.line <= 2));

        // module-level hit gets inDegree from graph
        const modRes = grepGraph(graph, repo, "const val", {});
        assert.equal(modRes.groups.length, 1);
        assert.equal(typeof modRes.groups[0].inDegree, "number");

        // user-regexp: bounded {3} allowed; case-folded (a|A)+ rejected; branch whitespace kept
        assert.ok(compileSafeUserRegex("^(foo|bar){3}$"));
        assert.throws(() => compileSafeUserRegex("(a|A)+", "i"), /catastrophic backtracking/i);
        assert.ok(compileSafeUserRegex(" a | b ").test(" a "));

        // Multi-pattern single-pass scan + cross-pattern dedup + 0 in-edges omitted
        const multi = grepGraphMany(graph, repo, ["helper", "export function helper"], {});
        assert.equal(multi.length, 2);
        const cmdOut = runPlexerCli(repo, ["grep", "helper", "export function helper"]);
        assert.equal(cmdOut.status, 0);
        assert.ok(cmdOut.stdout.includes("helper"));
        assert.ok(!cmdOut.stdout.includes("0 in-edges"));
        const z = zeroHitNote({ pattern: "missing", filesSearched: 3, truncated: { files: 0 } });
        assert.ok(!z.includes("\n"));
    });

    it("traverse, traverse-cli, and map deduplicate edges, detect truncation, surface unlinked calls, and respect caps", async () => {
        const repo = tracker.makeTempDir("w2-trav-");
        writeFilesAndCommit(repo, {
            "src/target.js": [
                "export class Worker {",
                "  runTask() { return 42; }",
                "}",
            ].join("\n"),
            "src/caller.js": [
                "import { Worker } from './target.js';",
                "export function useWorker(w) {",
                "  return w.runTask();",
                "}",
            ].join("\n"),
            "src/string-only.js": [
                "import { Worker } from './target.js';",
                "export function justString(w) {",
                "  const ignored = 'w.runTask()';",
                "  return ignored;",
                "}",
            ].join("\n"),
            "src/orphan.js": "export function neverCalled() { return 0; }\n",
        });
        await buildGraph(repo);
        const graph = loadGraphCached(contextDirFor(repo));

        // Direct traverse dedup & truncation flag check
        const fakeNodes = [
            { id: "n0", kind: "function", name: "root", path: "a.js", startLine: 1, endLine: 2 },
            { id: "n1", kind: "function", name: "child", path: "a.js", startLine: 3, endLine: 4 },
        ];
        const fakeGraph = {
            nodes: fakeNodes,
            edges: [
                { source: "n0", target: "n0", relation: "calls" }, // self-loop skipped
                { source: "n0", target: "n1", relation: "references" },
                { source: "n0", target: "n1", relation: "calls" },
            ],
        };
        const walked = edgeWalk(fakeGraph, fakeNodes[0], "out", 1);
        assert.equal(walked.length, 1);
        assert.equal(walked[0].relation, "calls");

        const exactNodes = Array.from({ length: MAX_CLOSURE_NODES + 1 }, (_, i) => ({
            id: `e${i}`,
            kind: "function",
            name: `ex${i}`,
            path: "exact.js",
            startLine: i + 1,
            endLine: i + 1,
        }));
        const exactEdges = exactNodes.slice(1).map((n) => ({ source: "e0", target: n.id, relation: "calls" }));
        const impExact = impactOfMany({ nodes: exactNodes, edges: exactEdges }, [exactNodes[0]], Number.POSITIVE_INFINITY, "out");
        assert.equal(impExact.length, MAX_CLOSURE_NODES);
        assert.equal(Boolean(impExact.truncated), false);

        const bigNodes = Array.from({ length: MAX_CLOSURE_NODES + 5 }, (_, i) => ({
            id: `b${i}`,
            kind: "function",
            name: `f${i}`,
            path: "big.js",
            startLine: i + 1,
            endLine: i + 1,
        }));
        const bigEdges = bigNodes.slice(1).map((n) => ({ source: "b0", target: n.id, relation: "calls" }));
        const imp = impactOfMany({ nodes: bigNodes, edges: bigEdges }, [bigNodes[0]], Number.POSITIVE_INFINITY, "out");
        assert.equal(imp.truncated, true);

        // Callers output strips strings in unlinked scan, omits "unlinked scan: 0" when callers found, keeps on 0-caller symbols
        const callersHit = runPlexerCli(repo, ["callers", "runTask"]);
        assert.equal(callersHit.status, 0);
        assert.ok(callersHit.stdout.includes("useWorker") || callersHit.stdout.includes("src/caller.js"));
        assert.ok(!callersHit.stdout.includes("unlinked scan: 0 unlinked references"));
        assert.ok(!callersHit.stdout.includes("justString"));

        const zeroHit = runPlexerCli(repo, ["callers", "neverCalled"]);
        assert.equal(zeroHit.status, 0);
        assert.ok(/unlinked scan: 0 unlinked references across \d+ reachable files/.test(zeroHit.stdout));

        const outDirRes = runPlexerCli(repo, ["callers", "useWorker", "--direction", "out"]);
        assert.equal(outDirRes.status, 0);
        assert.ok(outDirRes.stdout.includes("→"));
        assert.ok(!outDirRes.stdout.includes("callers"));

        // Map long directory separator & 8800B cap
        const manyDirsGraph = {
            repoRoot: repo,
            nodes: Array.from({ length: 120 }, (_, i) => ({
                id: `f${i}`,
                kind: "file",
                name: `mod${i}.js`,
                path: `packages/very-long-directory-name-${String(i).padStart(3, "0")}/src/mod${i}.js`,
                startLine: 1,
                endLine: 10,
                language: "javascript",
            })).concat(
                Array.from({ length: 120 }, (_, i) => ({
                    id: `s${i}`,
                    kind: "function",
                    name: `exportedSymbolNumber${i}`,
                    path: `packages/very-long-directory-name-${String(i).padStart(3, "0")}/src/mod${i}.js`,
                    startLine: 2,
                    endLine: 5,
                    exported: true,
                    language: "javascript",
                })),
            ),
            edges: [],
        };
        const map = buildRepoMap(manyDirsGraph);
        const mapText = formatRepoMap(map);
        assert.ok(Buffer.byteLength(mapText, "utf8") <= 8800);
        assert.ok(/packages\/very-long-directory-name-\d+[^\s]*\s+\S/.test(mapText));
    });

    it("blast handles pure deletions, pure insertions, subdir pre-image, cat-file binary/missing, import extensions, private helpers, owners cache, and caveat truncation", async () => {
        const repo = tracker.makeTempDir("w2-blast-");
        writeFilesAndCommit(repo, {
            "pkg/sub/mod.js": [
                "function privateHelper() { return 1; }",
                "export function bar() { return 2; }",
                "",
                "// separator",
                "export function foo() { return 3; }",
            ].join("\n"),
            "pkg/sub/consumer.js": [
                "import { bar, foo } from './mod.js';",
                "export function run() { return bar() + foo(); }",
            ].join("\n"),
            "pkg/utf8.txt": "café 🚀 multibyte line\n",
        });
        writeFileSync(join(repo, "pkg/bin.dat"), Buffer.from([0x00, 0x0a, 0x41, 0x42, 0x00, 0x0d, 0x0a, 0xff]));
        execFileSync("git", ["add", "pkg/bin.dat"], { cwd: repo });
        execFileSync("git", ["-c", "commit.gpgsign=false", "commit", "-qm", "add binary"], { cwd: repo });
        const commit2Sha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).trim();
        commitRepo(repo, { "pkg/utf8.txt": "café 🚀 multibyte line v2\n", "pkg/sub/other.js": "export const o = 1;\n" }, "third commit");

        // Verify subdirectory pre-image + cat-file --batch missing/tree/binary/utf8 handling
        const pre = readPreImageFile(repo, "HEAD", "pkg/sub/mod.js");
        assert.ok(pre && pre.includes("export function foo()"));
        const batch = readPreImageFilesBatch(repo, "HEAD", [
            "pkg/sub/mod.js",
            "pkg/sub/consumer.js",
            "pkg/utf8.txt",
            "pkg/bin.dat",
            "pkg/does-not-exist.js",
            "pkg/sub",
        ]);
        assert.equal(batch.size, 4);
        assert.equal(batch.get("pkg/utf8.txt"), "café 🚀 multibyte line v2\n");
        assert.equal(batch.get("pkg/does-not-exist.js"), undefined);
        assert.equal(batch.get("pkg/sub"), undefined);
        assert.ok(batch.get("pkg/bin.dat")?.includes("AB"));

        // Owners cache does not cache partial/starved results from a capped -n batch (even when commits.length >= 1)
        const starved = ownersFor(repo, ["pkg/utf8.txt", "pkg/sub/other.js"], { maxCommits: 1 });
        assert.equal(starved[0].commits, 1);
        // Uncapped ownersFor must NOT read the partial 1-commit result cached above; must see all 2 commits
        const fullOwners = ownersFor(repo, ["pkg/utf8.txt"]);
        assert.equal(fullOwners.length, 1);
        assert.equal(fullOwners[0].commits, 2);
        void commit2Sha;

        // importSpecMatchesPath strips extensions before replacing dots with slashes
        assert.equal(importSpecMatchesPath("pkg/a.ts", "./sub/widget.ts", "pkg/sub/widget.ts"), true);
        assert.equal(importSpecMatchesPath("pkg/a.ts", "./sub/widget.js", "pkg/sub/widget.ts"), true);
        assert.equal(importSpecMatchesPath("src/a.py", "pkg.sub.widget", "pkg/sub/widget.py"), true);
        // Q4/RA-136: a scoped package spec is not blindly stripped to match any same-named local file
        assert.equal(importSpecMatchesPath("src/a.ts", "@scope/widget.ts", "pkg/sub/widget.ts"), false);

        // applyHunks pure deletion marks pureDeletion, preserves rawStart, and clamps start >= 1
        const hunkFiles = [{ path: "pkg/sub/mod.js", status: "modified", ranges: [], hunks: [], lines: [] }];
        applyHunks(
            hunkFiles,
            [
                "diff --git a/pkg/sub/mod.js b/pkg/sub/mod.js",
                "--- a/pkg/sub/mod.js",
                "+++ b/pkg/sub/mod.js",
                "@@ -1,2 +0,0 @@",
                "-line1",
                "-line2",
            ].join("\n"),
        );
        assert.equal(hunkFiles[0].ranges[0].start, 1);
        assert.equal(hunkFiles[0].ranges[0].pureDeletion, true);

        // Pure-deletion interior anchor (line 2 deleted in 4-line fn L1-4 -> hunk +1,0) seeds foo (API path without rootDir)
        const delGraph = {
            nodes: [
                { id: "a.js", kind: "file", name: "a.js", path: "a.js", span: "L1-L4", exported: true },
                { id: "a.js#foo", kind: "function", name: "foo", path: "a.js", span: "L1-L4", exported: true },
                { id: "a.js#bar", kind: "function", name: "bar", path: "a.js", span: "L5-L8", exported: true },
                { id: "b.js#useFoo", kind: "function", name: "useFoo", path: "b.js", span: "L1-L3", exported: true },
            ],
            edges: [
                { source: "b.js#useFoo", target: "a.js#foo", relation: "calls" },
            ],
        };
        const interiorFiles = [{ path: "a.js", status: "modified", ranges: [], oldRanges: [], hunks: [], lines: [] }];
        applyHunks(interiorFiles, [
            "diff --git a/a.js b/a.js",
            "--- a/a.js",
            "+++ b/a.js",
            "@@ -2,1 +1,0 @@",
            "-  const deletedInsideFoo = 1;",
        ].join("\n"));
        const interiorBlast = blastRadius(delGraph, interiorFiles, "working tree");
        assert.equal(interiorBlast.seeds.some((s) => s.id === "a.js#foo"), true);
        assert.equal(interiorBlast.impacted.some((s) => s.id === "b.js#useFoo"), true);

        // Build graph for private helper check
        await buildGraph(repo);
        const graph = loadGraphCached(contextDirFor(repo));
        writeFileSync(
            join(repo, "pkg/sub/mod.js"),
            [
                "function privateHelper() { return 99; }",
                "export function bar() { return 2; }",
                "",
                "// separator",
                "export function foo() { return 3; }",
            ].join("\n"),
            "utf8",
        );
        const blastPriv = blastRadius(graph, [{
            path: "pkg/sub/mod.js",
            status: "modified",
            ranges: [{ start: 1, end: 1 }],
            lines: ["function privateHelper() { return 99; }"],
        }], "working tree");
        assert.equal(blastPriv.impacted.filter((x) => x.path === "pkg/sub/consumer.js").length, 0);

        // Render textReport caps huge impacted lists <= 8192B AND preserves uncovered deleted/unindexed caveats!
        const makeHugeMods = () => [0, 1, 2].map((mIdx) => ({
            label: `area_${mIdx}`,
            role: "source",
            from: mIdx === 0 ? ["src/core.js"] : [],
            files: Array.from({ length: 25 }, (_, i) => `src/area_${mIdx}/sub_component_${i}/extra_nested_directory_padding_segment/handler_${i}.js`),
            symbols: Array.from({ length: 25 }, (_, i) => ({
                id: `sym_${mIdx}_${i}`,
                kind: "function",
                name: `impactedHandler_${mIdx}_${i}_very_long_descriptive_symbol_name`,
                path: `src/area_${mIdx}/sub_component_${i}/extra_nested_directory_padding_segment/handler_${i}.js`,
                span: "L10-L20",
                startLine: 10,
                endLine: 20,
                depth: 1,
                relation: "calls",
                chain: [],
                exported: true,
            })),
        }));
        const hugeTxt = textReport({
            basis: "main...HEAD",
            depth: 2,
            changed: [{ path: "src/core.js", status: "modified" }],
            deleted: ["src/core.js", "src/uncovered-deleted.js"],
            unindexed: ["src/unindexed.xyz"],
            areas: [{ label: "src", tests: "none", files: ["src/core.js"], reached: 0, behavioural: 1 }],
            seeds: [{ id: "seed", kind: "function", name: "coreFn", path: "src/core.js", span: "L1-L5", startLine: 1, endLine: 5 }],
            modules: makeHugeMods(),
            testModules: [],
            tests: [],
            coupling: [],
            untracked: [],
            reviewers: [],
            coChanges: [],
            layerViolations: [],
            healthHotspots: [],
            truncated: false,
            warnings: [],
        });
        assert.ok(Buffer.byteLength(hugeTxt, "utf8") <= 8192);
        assert.ok(hugeTxt.includes("truncated to 8 KB"));
        assert.ok(hugeTxt.includes("src/uncovered-deleted.js"));
        assert.ok(hugeTxt.includes("src/unindexed.xyz"));
        assert.ok(!hugeTxt.includes("src/core.js, src/uncovered-deleted.js"));
    });

    it("CLI smoke: plexer blast from subdir resolves pre-image and seeds fileNode for deleted exported fn body", () => {
        const repo = tracker.makeTempDir("w2-cli-");
        writeFilesAndCommit(repo, {
            "pkg/lib.js": [
                "export function dropFn() {",
                "  const bodyLine = 1;",
                "  return bodyLine + 2;",
                "}",
            ].join("\n"),
            "pkg/use.js": [
                "import './lib.js';",
                "export function main() { return 1; }",
            ].join("\n"),
        });
        runPlexerCli(repo, ["build"]);
        commitRepo(repo, {
            "pkg/lib.js": [
                "export function dropFn() {",
                "  return 2;",
                "}",
            ].join("\n"),
        }, "delete bodyLine in dropFn");

        const res = runPlexerCli(join(repo, "pkg"), ["blast", "--base", "HEAD~1"]);
        assert.equal(res.status, 0);
        assert.ok(res.stdout.includes("dropFn"));
        assert.ok(res.stdout.includes("pkg/use.js"));
    });
});
});
