import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";
import { MAX_CONTIGUOUS_SECONDARY_LINES } from "../src/ask/crux.js";
import { readSpans } from "../src/ask/read-spans.js";
import { inlineSource } from "../src/ask/source-inline.js";
import { blastRadius } from "../src/blast/blast.js";
import { textReport } from "../src/blast/render.js";
import { scoreBlastRisk } from "../src/blast/risk.js";
import { loadGraphCached } from "../src/context/graph-store.js";
import { applyPlexerPatch } from "../src/edit/patch.js";
import { applyPlexerRename } from "../src/edit/rename.js";
import { buildGraph } from "../src/graph/build.js";
import { formatGrepResult, zeroHitNote } from "../src/search/grep-cli.js";
import { tryRealpath } from "../src/util/fs.js";
import { isHiddenDotPath, isSensitiveOrDotPath, isSensitivePath, resolveSafeRepoFile } from "../src/util/spans.js";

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
