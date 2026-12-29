import "../helpers/surface-helpers.js";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { extractFailureFrames, formatLocalizedFailure, localizeFailureToSymbols } from "../../src/blast/localize.js";
import { loadGraphCached } from "../../src/context/graph-store.js";
import { buildGraph } from "../../src/graph/build.js";
import { contextDirFor } from "../../src/util/paths.js";

function withTempRepo(prefix, fn) {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    return Promise.resolve()
        .then(() => fn(dir))
        .finally(() => rmSync(dir, { recursive: true, force: true }));
}

describe("Failure localization: Biome, ESLint stylish, tsc, and monorepo cwd paths", () => {
    it("extracts exact frames and enclosing symbols from Biome format/lint and ESLint stylish output", async () => {
        await withTempRepo("plexer-loc-diag-", async (repo) => {
            mkdirSync(join(repo, "src"), { recursive: true });
            writeFileSync(
                join(repo, "src", "ledger.js"),
                ["export function computeBalance(a, b) {", "    let total = a + b;", "    return total;", "}", ""].join(
                    "\n",
                ),
                "utf8",
            );
            writeFileSync(
                join(repo, "src", "service.js"),
                [
                    'import { computeBalance } from "./ledger.js";',
                    "export function settleOrder(a, b) {",
                    "    return computeBalance(a, b);",
                    "}",
                    "",
                ].join("\n"),
                "utf8",
            );
            await buildGraph(repo, { force: true });
            const graph = loadGraphCached(contextDirFor(repo));

            // 1. Biome format failure (no :line on header; line numbers only on diff rows)
            const biomeFormat = [
                `src/ledger.js format ${"━".repeat(70)}`,
                "",
                "  ✖ File content differs from formatting output",
                "",
                "    1 1 │ export function computeBalance(a, b) {",
                "    2   │ -     let total = a + b;",
                "      2 │ +     let total=a+b;",
                "    3 3 │     return total;",
                "",
                "Checked 2 files in 4ms. No fixes applied.",
                "Found 1 error.",
            ].join("\n");
            const biomeLoc = localizeFailureToSymbols(repo, graph, biomeFormat, { maxFrames: 2, maxBytes: 1200 });
            assert.equal(biomeLoc.ok, true);
            assert.equal(biomeLoc.frames[0].file, "src/ledger.js");
            assert.equal(biomeLoc.frames[0].line, 2);
            assert.equal(biomeLoc.frames[0].symbol?.name, "computeBalance");
            assert.equal(biomeLoc.frames[0].callers[0]?.name, "settleOrder");
            const biomeFmt = formatLocalizedFailure(biomeLoc, { maxBytes: 1200 });
            assert.match(biomeFmt, /^\[plexer root-cause\] ✖ File content differs from formatting output/);
            assert.match(biomeFmt, /#1 src\/ledger\.js:2 in computeBalance/);

            // 1b. Biome gutter context/diff lines mentioning another file:line must NOT flush pendingBiome or inject bogus frames
            const biomeWithCommentPath = [
                `src/ledger.js format ${"━".repeat(70)}`,
                "",
                "  ✖ File content differs from formatting output",
                "",
                "    1 1 │ export function computeBalance(a, b) {",
                "    2 2 │     // see src/service.js:2 for caller contract",
                "    3   │ -     return total;",
                "      3 │ +     return total; // ref src/service.js:1",
                "    4 4 │ } // end src/service.js:3",
                "",
                "Checked 1 file in 2ms. No fixes applied.",
            ].join("\n");
            const gutterFrames = extractFailureFrames(biomeWithCommentPath, repo, { graph });
            assert.deepEqual(
                gutterFrames.map((f) => `${f.file}:${f.line}`),
                ["src/ledger.js:3"],
                "Biome gutter lines must not inject referenced comment paths or lose the real diff line",
            );

            // 2. ESLint stylish multi-line output (file header + indented line:col error)
            const eslintOut = [
                join(repo, "src", "ledger.js"),
                "  2:5  error  'total' is never reassigned. Use 'const' instead  prefer-const",
                "",
                "✖ 1 problem (1 error, 0 warnings)",
            ].join("\n");
            const eslintLoc = localizeFailureToSymbols(repo, graph, eslintOut, { maxFrames: 2, maxBytes: 1200 });
            assert.equal(eslintLoc.ok, true);
            assert.equal(eslintLoc.frames[0].file, "src/ledger.js");
            assert.equal(eslintLoc.frames[0].line, 2);
            assert.equal(eslintLoc.frames[0].col, 5);
            assert.equal(eslintLoc.frames[0].symbol?.name, "computeBalance");

            // Standalone file path without indented diagnostic lines must NOT produce a false frame
            const plainList = ["src/ledger.js", "src/service.js", "done"].join("\n");
            assert.deepEqual(extractFailureFrames(plainList, repo, { graph }), []);

            // 3. tsc both --pretty false (paren) and --pretty true (colon) emit error TS summary
            const tscPretty = "src/ledger.js:2:9 - error TS2322: Type 'string' is not assignable to type 'number'.";
            const tscLoc = localizeFailureToSymbols(repo, graph, tscPretty, { maxFrames: 2, maxBytes: 1200 });
            assert.equal(tscLoc.ok, true);
            assert.equal(tscLoc.frames[0].file, "src/ledger.js");
            assert.equal(tscLoc.frames[0].line, 2);
            assert.match(tscLoc.errorSummary, /error TS2322:/);
        });
    });

    it("resolves subdir-relative and ../ sibling paths against cwd inside monorepo workspaces", async () => {
        await withTempRepo("plexer-loc-cwd-", async (repo) => {
            mkdirSync(join(repo, "packages", "app", "src"), { recursive: true });
            mkdirSync(join(repo, "packages", "other", "src"), { recursive: true });
            mkdirSync(join(repo, "packages", "shared", "src"), { recursive: true });
            writeFileSync(
                join(repo, "packages", "app", "src", "index.js"),
                "export function startApp() {\n    return 1;\n}\n",
                "utf8",
            );
            writeFileSync(
                join(repo, "packages", "other", "src", "index.js"),
                "export function startOther() {\n    return 2;\n}\n",
                "utf8",
            );
            writeFileSync(
                join(repo, "packages", "shared", "src", "util.js"),
                "export function parseAmount(v) {\n    return Number(v);\n}\n",
                "utf8",
            );
            await buildGraph(repo, { force: true });
            const graph = loadGraphCached(contextDirFor(repo));

            const subCwd = join(repo, "packages", "app");
            const out = [
                "../shared/src/util.js(2,12): error TS2322: Type 'unknown' is not assignable to type 'number'.",
                "src/index.js(2,5): error TS2345: Argument of type 'string' is not assignable.",
                "../../../outside/secret.js:9:1: should be ignored",
            ].join("\n");

            const loc = localizeFailureToSymbols(repo, graph, out, { cwd: subCwd, maxFrames: 3, maxBytes: 1400 });
            assert.equal(loc.ok, true);
            assert.deepEqual(
                loc.frames.map((f) => `${f.file}:${f.line}:${f.symbol?.name}`),
                ["packages/shared/src/util.js:2:parseAmount", "packages/app/src/index.js:2:startApp"],
            );
        });
    });

    it("preserves structured assertion mismatches (Expected/Received, left/right, pytest E assert, Go want/got) and tags session-edited frames + 1-hop callees", async () => {
        await withTempRepo("plexer-loc-diff-", async (repo) => {
            const runGit = (...args) =>
                execFileSync("git", args, {
                    cwd: repo,
                    encoding: "utf8",
                    env: {
                        ...process.env,
                        GIT_AUTHOR_NAME: "Dev",
                        GIT_AUTHOR_EMAIL: "dev@example.com",
                        GIT_COMMITTER_NAME: "Dev",
                        GIT_COMMITTER_EMAIL: "dev@example.com",
                    },
                });
            runGit("init", "-q");
            mkdirSync(join(repo, "src"), { recursive: true });
            mkdirSync(join(repo, "test"), { recursive: true });
            writeFileSync(
                join(repo, "src", "calc.js"),
                ["export function computeTotal(a, b) {", "    return a + b;", "}", ""].join("\n"),
                "utf8",
            );
            writeFileSync(
                join(repo, "test", "calc.test.js"),
                [
                    'import { computeTotal } from "../src/calc.js";',
                    "export function runCalcCase() {",
                    "    const got = computeTotal(4, 5);",
                    "    if (got !== 9) throw new Error('mismatch');",
                    "}",
                    "",
                ].join("\n"),
                "utf8",
            );
            runGit("add", ".");
            runGit("commit", "-q", "-m", "initial");

            // Introduce an uncommitted bug in src/calc.js
            writeFileSync(
                join(repo, "src", "calc.js"),
                ["export function computeTotal(a, b) {", "    return a - b;", "}", ""].join("\n"),
                "utf8",
            );
            await buildGraph(repo, { force: true });
            const graph = loadGraphCached(contextDirFor(repo));

            // 1. Vitest Expected/Received + direct edited frame tagging
            const vitestOut = [
                "AssertionError: expected -1 to deeply equal 9",
                "Expected: 9",
                "Received: -1",
                "    at computeTotal (src/calc.js:2:5)",
                "    at runCalcCase (test/calc.test.js:3:17)",
            ].join("\n");
            const vLoc = localizeFailureToSymbols(repo, graph, vitestOut, { maxFrames: 2, maxBytes: 1600 });
            assert.equal(vLoc.assertionMismatch, "Expected: 9 | Received: -1");
            assert.equal(vLoc.frames[0].editedThisSession, true);
            assert.ok(vLoc.frames[0].diffSnippet.some((l) => l.includes("-    return a + b;")));
            assert.ok(vLoc.frames[0].diffSnippet.some((l) => l.includes("+    return a - b;")));
            const vFmt = formatLocalizedFailure(vLoc, { maxBytes: 1600 });
            assert.match(vFmt, /mismatch: Expected: 9 \| Received: -1/);
            assert.match(vFmt, /#1 src\/calc\.js:2 in computeTotal .* \[edited this session\]/);
            assert.match(vFmt, /\+ {4}return a - b;/);

            // 2. Test-only frame cross-references 1-hop edited callee `computeTotal`
            const testOnlyOut = [
                "AssertionError: mismatch",
                "Expected: 9",
                "Received: -1",
                "    at runCalcCase (test/calc.test.js:4:5)",
            ].join("\n");
            const tLoc = localizeFailureToSymbols(repo, graph, testOnlyOut, { maxFrames: 1, maxBytes: 1600 });
            assert.equal(tLoc.frames[0].editedThisSession, false);
            assert.equal(tLoc.frames[0].editedCallee?.name, "computeTotal");
            const tFmt = formatLocalizedFailure(tLoc, { maxBytes: 1600 });
            assert.match(tFmt, /callee computeTotal \(src\/calc\.js:L1-L3\) \[edited this session\]:/);
            assert.match(tFmt, /\+ {4}return a - b;/);

            // 3. Tight budget strictly enforces maxBytes (never_worse) without dropping #1 frame
            for (const cap of [180, 260, 380]) {
                const tight = formatLocalizedFailure(vLoc, { maxBytes: cap });
                assert.ok(
                    Buffer.byteLength(tight, "utf8") <= cap,
                    `exceeded ${cap}B: ${Buffer.byteLength(tight, "utf8")}B`,
                );
                assert.match(tight, /#1 src\/calc\.js:2 in computeTotal/);
            }

            // 4. Rust left/right, Pytest E assert, and Go want/got structured mismatch extraction
            const rustOut = [
                "thread 'calc::tests::adds' panicked at src/calc.js:2:5:",
                "assertion `left == right` failed",
                "  left: 42",
                " right: 99",
            ].join("\n");
            const rLoc = localizeFailureToSymbols(repo, graph, rustOut, { maxFrames: 1, maxBytes: 1200 });
            assert.equal(rLoc.assertionMismatch, "left: 42 | right: 99");
            assert.match(formatLocalizedFailure(rLoc, { maxBytes: 1200 }), /left: 42 \| right: 99/);

            const pyOut = [
                "src/calc.js:2: in computeTotal",
                "E       assert {'status': 'err'} == {'status': 'ok'}",
                "E       + where {'status': 'err'} = computeTotal(4, 5)",
            ].join("\n");
            const pLoc = localizeFailureToSymbols(repo, graph, pyOut, { maxFrames: 1, maxBytes: 1200 });
            assert.match(pLoc.assertionMismatch, /assert \{'status': 'err'\} == \{'status': 'ok'\}/);
            assert.match(
                formatLocalizedFailure(pLoc, { maxBytes: 1200 }),
                /assert \{'status': 'err'\} == \{'status': 'ok'\}/,
            );

            const goOut = ['src/calc.js:2: Parse("raw") = 4, want 5'].join("\n");
            const gLoc = localizeFailureToSymbols(repo, graph, goOut, { maxFrames: 1, maxBytes: 1200 });
            assert.match(gLoc.assertionMismatch, /Parse\("raw"\) = 4, want 5/);
        });
    });
});
