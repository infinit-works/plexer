import "../helpers/surface-helpers.js";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, it } from "node:test";
import { extractFailureFrames, formatLocalizedFailure, localizeFailureToSymbols } from "../../src/blast/localize.js";
import { computeSemanticDiff, formatSemanticDiff } from "../../src/blast/semantic-diff.js";
import { loadGraphCached } from "../../src/context/graph-store.js";
import { contextDirFor } from "../../src/util/paths.js";
import { applyMultiFilePatch, applyPlexerPatch } from "../../src/edit/patch.js";
import { buildGraph } from "../../src/graph/build.js";
import { detectTestRunner, formatImpactTestResult, runImpactTests } from "../../src/test-runner/impact-test.js";
import { createTempTracker, writeFilesAndCommit } from "../helpers/git-fixture.js";

function withTempRepo(prefix, fn) {
    const tracker = createTempTracker(prefix);
    const repo = tracker.makeTempDir(prefix);
    return Promise.resolve()
        .then(() => fn(repo))
        .finally(() => tracker.cleanup());
}

describe("Pillar 1 — Turn-Count Assassins", () => {
    describe("1. Failure / Stack-Trace-to-Symbol Auto-Localizer (localize.js)", () => {
        it("parses JS/TS/Node, Python, Go, Rust, Luau frames and ignores node_modules/internal/external paths", async () => {
            await withTempRepo("plexer-p1-loc-", async (repo) => {
                writeFilesAndCommit(repo, {
                    "src/calc.js":
                        [
                            "export function computeTotal(price, qty) {",
                            "    if (qty < 0) {",
                            "        throw new Error('negative qty');",
                            "    }",
                            "    return price * qty;",
                            "}",
                        ].join("\n") + "\n",
                    "src/billing.js":
                        [
                            "import { computeTotal } from './calc.js';",
                            "export function buildInvoice(order) {",
                            "    return computeTotal(order.price, order.qty);",
                            "}",
                        ].join("\n") + "\n",
                    "src/checkout.js":
                        [
                            "import { computeTotal } from './calc.js';",
                            "export function runCheckout(cart) {",
                            "    return computeTotal(cart.unitPrice, cart.count);",
                            "}",
                        ].join("\n") + "\n",
                    "src/py_calc.py":
                        [
                            "def compute_ratio(a, b):",
                            "    return a / b",
                            "",
                            "def run_report(x):",
                            "    return compute_ratio(x, 0)",
                        ].join("\n") + "\n",
                });

                await buildGraph(repo, { force: true });
                const graph = loadGraphCached(contextDirFor(repo));

                const calcUrl = pathToFileURL(join(repo, "src/calc.js")).href;
                const billingPath = join(repo, "src/billing.js");
                const jsStack = [
                    "Error: negative qty",
                    "    at assertInternal (node:internal/assert:12:5)",
                    `    at depHelper (${join(repo, "node_modules/some-dep/index.js")}:44:9)`,
                    "    at externalLib (/definitely/outside/repo/lib.js:99:1)",
                    `    at computeTotal (${calcUrl}:3:15)`,
                    `    at buildInvoice (${billingPath}:3:12)`,
                ].join("\n");

                const frames = extractFailureFrames(jsStack, repo);
                assert.equal(frames.length, 2, "must keep only repo-local non-node_modules frames");
                assert.equal(frames[0].file, "src/calc.js");
                assert.equal(frames[0].line, 3);
                assert.equal(frames[1].file, "src/billing.js");
                assert.equal(frames[1].line, 3);

                const loc = localizeFailureToSymbols(repo, graph, jsStack, {
                    maxFrames: 3,
                    maxBytes: 1400,
                    contextLines: 2,
                });
                assert.equal(loc.ok, true);
                assert.equal(loc.frames.length, 2);
                assert.equal(loc.frames[0].symbol?.name, "computeTotal");
                assert.equal(loc.frames[0].symbol?.kind, "function");
                assert.match(loc.frames[0].symbol?.span || "", /^L1-L6$/);
                assert.ok(loc.frames[0].callers.length >= 2, "must attach top 2 direct callers from graph");
                assert.deepEqual(loc.frames[0].callers.map((c) => c.name).sort(), ["buildInvoice", "runCheckout"]);
                assert.match(loc.frames[0].snippet, />\s*3\s*\|\s*throw new Error\('negative qty'\);/);

                const formatted = formatLocalizedFailure(loc);
                assert.match(formatted, /^\[plexer root-cause\]/);
                assert.match(formatted, /src\/calc\.js:3 in computeTotal/);
                assert.match(formatted, /callers:/);
                assert.ok(Buffer.byteLength(formatted, "utf8") <= 1400);

                // Tight maxBytes budgets (120/140/180/220 B) must emit #1 via bare mode and never emit a frameless header
                for (const cap of [120, 140, 180, 220]) {
                    const tight = formatLocalizedFailure(loc, { maxBytes: cap });
                    assert.match(tight, /^\[plexer root-cause\]/, `expected root-cause at ${cap}B`);
                    assert.match(tight, /#1 src\/calc\.js:3 in computeTotal/, `expected #1 frame at ${cap}B`);
                    assert.ok(
                        Buffer.byteLength(tight, "utf8") <= cap,
                        `expected <= ${cap}B, got ${Buffer.byteLength(tight, "utf8")}B`,
                    );
                }
                // Budget too tight to fit header + bare #1 returns empty string instead of a frameless header
                const longPathLoc = {
                    ...loc,
                    frames: [{ ...loc.frames[0], file: "src/very/deeply/nested/workspace/crate/module/calc.js" }],
                };
                assert.equal(formatLocalizedFailure(longPathLoc, { maxBytes: 80 }), "");

                // Python traceback: innermost frame (bottom of traceback) becomes #1
                const pyTrace = [
                    "Traceback (most recent call last):",
                    `  File "${join(repo, "src/py_calc.py")}", line 5, in run_report`,
                    "    return compute_ratio(x, 0)",
                    '  File "/usr/lib/python3.12/site-packages/pkg/util.py", line 88, in wrap',
                    "    return fn()",
                    `  File "${join(repo, "src/py_calc.py")}", line 2, in compute_ratio`,
                    "    return a / b",
                    "ZeroDivisionError: division by zero",
                ].join("\n");
                const pyLoc = localizeFailureToSymbols(repo, graph, pyTrace, {
                    maxFrames: 3,
                    maxBytes: 1200,
                    contextLines: 1,
                });
                assert.equal(pyLoc.frames.length, 2);
                assert.equal(pyLoc.frames[0].file, "src/py_calc.py");
                assert.equal(pyLoc.frames[0].line, 2);
                assert.equal(pyLoc.frames[0].symbol?.name, "compute_ratio");
                assert.equal(pyLoc.frames[0].callers[0]?.name, "run_report");

                // Go, Rust, Luau frame extraction
                const polyglot = [
                    "pkg/server.go:18:4: undefined: handleReq",
                    "--> src/engine.rs:42:9",
                    "src/combat.luau:14: attempt to index nil",
                ].join("\n");
                const polyFrames = extractFailureFrames(polyglot, repo);
                assert.deepEqual(
                    polyFrames.map((f) => `${f.file}:${f.line}`),
                    ["pkg/server.go:18", "src/engine.rs:42", "src/combat.luau:14"],
                );
            });
        });

        it("parses pytest short-tb, Rust panics, Go test/panic, graph suffix paths, ranks mixed prod+test frames, and renders enclosing symbol body", async () => {
            await withTempRepo("plexer-w5-loc-", async (repo) => {
                const longBodyLines = [
                    "export function longPipeline(input) {",
                    "    const normalized = String(input).trim();",
                    "    const step0 = normalized.length;",
                    ...Array.from({ length: 24 }, (_, i) => `    const mid_${i} = step0 + ${i};`),
                    "    if (mid_23 > 0) {",
                    "        throw new Error('deep pipeline boom');",
                    "    }",
                    "    return mid_0;",
                    "}",
                ];
                writeFilesAndCommit(repo, {
                    "src/pipe.js": `${longBodyLines.join("\n")}\n`,
                    "test/pipe.test.js":
                        [
                            "import { longPipeline } from '../src/pipe.js';",
                            "export function testPipe() {",
                            "    return longPipeline('abc');",
                            "}",
                        ].join("\n") + "\n",
                    "crates/parser/Cargo.toml": '[package]\nname = "parser"\nversion = "0.1.0"\n',
                    "crates/parser/src/decoder.rs":
                        [
                            "pub fn decode_header(buf: &[u8]) -> usize {",
                            "    let magic = buf[0];",
                            "    assert_eq!(magic, 42);",
                            "    buf.len()",
                            "}",
                        ].join("\n") + "\n",
                    "pkg/net/handler.go":
                        [
                            "package net",
                            "func HandleReq(x int) int {",
                            "    if x < 0 {",
                            '        panic("neg")',
                            "    }",
                            "    return x",
                            "}",
                        ].join("\n") + "\n",
                    "pkg/net/handler_test.go":
                        ["package net", "func TestHandleReq() {", "    HandleReq(-1)", "}"].join("\n") + "\n",
                    "src/auth.py":
                        [
                            "def verify_token(tok):",
                            "    if not tok:",
                            "        raise ValueError('empty')",
                            "    return True",
                        ].join("\n") + "\n",
                    "tests/test_auth.py":
                        ["from src.auth import verify_token", "def test_login():", "    assert verify_token('')"].join(
                            "\n",
                        ) + "\n",
                });
                await buildGraph(repo, { force: true });
                const graph = loadGraphCached(contextDirFor(repo));

                // 1. Pytest short-tb preserves bottom-up innermost-first order + ranks prod #1, test #2 + full <=24L symbol body
                const pyShort = [
                    "tests/test_auth.py:3: in test_login",
                    "    assert verify_token('')",
                    "src/auth.py:3: in verify_token",
                    "    raise ValueError('empty')",
                    "E   ValueError: empty",
                ].join("\n");
                const pyLoc = localizeFailureToSymbols(repo, graph, pyShort, { maxFrames: 2, maxBytes: 1400 });
                assert.equal(pyLoc.frames.length, 2);
                assert.equal(pyLoc.frames[0].file, "src/auth.py");
                assert.equal(pyLoc.frames[0].symbol?.name, "verify_token");
                assert.equal(pyLoc.frames[1].file, "tests/test_auth.py");
                assert.equal(pyLoc.frames[0].symbolLines.length, 4, "full enclosing <=24L body captured");
                const pyFmt = formatLocalizedFailure(pyLoc, { maxBytes: 1400 });
                assert.match(pyFmt, /1 \| def verify_token\(tok\):/);
                assert.match(pyFmt, /> 3 \|         raise ValueError\('empty'\)/);
                assert.match(pyFmt, /4 \|     return True/);

                // 2. Rust panic (both new & legacy syntax) + crate-relative suffix lookup via graph._nodesByPath
                const rustPanic = [
                    "thread 'tests::bad_magic' panicked at src/decoder.rs:3:5:",
                    "assertion `left == right` failed",
                ].join("\n");
                const rustLoc = localizeFailureToSymbols(repo, graph, rustPanic, { maxFrames: 2, maxBytes: 1400 });
                assert.equal(rustLoc.frames[0].file, "crates/parser/src/decoder.rs");
                assert.equal(rustLoc.frames[0].line, 3);
                assert.equal(rustLoc.frames[0].symbol?.name, "decode_header");

                const rustLegacy = "thread 'main' panicked at 'boom', src/decoder.rs:3:5";
                const rustLegacyFrames = extractFailureFrames(rustLegacy, repo, { graph });
                assert.equal(rustLegacyFrames[0].file, "crates/parser/src/decoder.rs");
                assert.equal(rustLegacyFrames[0].line, 3);

                // 3. Go test/panic frames + unique suffix lookup for basename-only Go test frame
                const goOut = [
                    "panic: neg",
                    "goroutine 1 [running]:",
                    `\t${join(repo, "pkg/net/handler.go")}:4 +0x38`,
                    "    handler_test.go:3: unexpected panic",
                ].join("\n");
                const goLoc = localizeFailureToSymbols(repo, graph, goOut, { maxFrames: 2, maxBytes: 1400 });
                assert.equal(goLoc.frames[0].file, "pkg/net/handler.go");
                assert.equal(goLoc.frames[0].symbol?.name, "HandleReq");
                assert.equal(goLoc.frames[1].file, "pkg/net/handler_test.go");

                // 4. Mixed test-first stack ranks innermost prod #1 and deepest failing test #2, and >24L symbol uses sig + ellipsis + [line-4..line+4]
                const mixedStack = [
                    "Error: deep pipeline boom",
                    `    at testPipe (${join(repo, "test/pipe.test.js")}:3:12)`,
                    `    at longPipeline (${join(repo, "src/pipe.js")}:29:15)`,
                ].join("\n");
                const mixedLoc = localizeFailureToSymbols(repo, graph, mixedStack, { maxFrames: 2, maxBytes: 1800 });
                assert.equal(mixedLoc.frames[0].file, "src/pipe.js", "innermost prod frame must rank #1");
                assert.equal(mixedLoc.frames[1].file, "test/pipe.test.js", "deepest failing test frame must rank #2");
                assert.ok(
                    mixedLoc.frames[0].symbolLines.some((s) => s.ellipsis),
                    ">24L symbol must include ellipsis between signature and failing window",
                );
                const mixedFmt = formatLocalizedFailure(mixedLoc, { maxBytes: 1800 });
                assert.match(mixedFmt, /1 \| export function longPipeline\(input\)/);
                assert.match(mixedFmt, /\.\.\. \(\d+ lines omitted\)/);
                assert.match(mixedFmt, /> 29 \|         throw new Error\('deep pipeline boom'\);/);
            });
        });
    });

    describe("2. AST-Semantic Diff (semantic-diff.js)", () => {
        it("categorizes added/removed/modified symbols, signature & export deltas, callers, uncovered prod files, and drift links", async () => {
            await withTempRepo("plexer-p1-diff-", async (repo) => {
                const padLines = Array.from({ length: 30 }, (_, i) => `    const step${i} = amount + ${i};`).join("\n");
                writeFilesAndCommit(repo, {
                    "package.json":
                        JSON.stringify(
                            { name: "diff-demo", type: "module", scripts: { test: "node --test" } },
                            null,
                            2,
                        ) + "\n",
                    "README.md": "# Demo\n\nTax logic lives in `src/tax.js`.\n",
                    "src/tax.js":
                        [
                            "export function calcTax(amount) {",
                            padLines,
                            "    return amount * 0.1 + step0;",
                            "}",
                            "",
                            "export function deprecatedTax(x) {",
                            "    return x * 0.05;",
                            "}",
                            "",
                            "function internalHelper(v) {",
                            "    return v + 1;",
                            "}",
                        ].join("\n") + "\n",
                    "src/orphan.js": ["export function lonelyFn(v) {", "    return v * 2;", "}"].join("\n") + "\n",
                    "src/checkout.js":
                        [
                            "import { calcTax } from './tax.js';",
                            "export function checkout(total) {",
                            "    return total + calcTax(total);",
                            "}",
                        ].join("\n") + "\n",
                    "test/tax.test.js":
                        [
                            "import test from 'node:test';",
                            "import assert from 'node:assert/strict';",
                            "import { calcTax } from '../src/tax.js';",
                            "test('calcTax', () => { assert.equal(calcTax(100), 110); });",
                        ].join("\n") + "\n",
                });

                await buildGraph(repo, { force: true });

                // Edit src/tax.js (sig delta on calcTax, remove deprecatedTax, export internalHelper, add calcDiscount)
                // and edit src/orphan.js (0 coupled tests)
                const padAfter = Array.from(
                    { length: 30 },
                    (_, i) => `    const step${i} = amount * rate + ${i};`,
                ).join("\n");
                writeFileSync(
                    join(repo, "src/tax.js"),
                    [
                        "export function calcTax(amount, rate = 0.1) {",
                        padAfter,
                        "    return amount * rate + step0;",
                        "}",
                        "",
                        "export function internalHelper(v) {",
                        "    return v + 2;",
                        "}",
                        "",
                        "export function calcDiscount(amount, pct) {",
                        "    return amount * pct;",
                        "}",
                    ].join("\n") + "\n",
                    "utf8",
                );
                writeFileSync(
                    join(repo, "src/orphan.js"),
                    ["export function lonelyFn(v) {", "    return v * 3;", "}"].join("\n") + "\n",
                    "utf8",
                );

                const res = await computeSemanticDiff(repo, { depth: 1 });
                assert.equal(res.ok, true);
                assert.equal(res.summary.filesChanged, 2);

                const taxFile = res.files.find((f) => f.path === "src/tax.js");
                assert.ok(taxFile, "src/tax.js must be in semantic diff");
                assert.deepEqual(
                    taxFile.added.map((s) => s.name),
                    ["calcDiscount"],
                );
                assert.deepEqual(
                    taxFile.removed.map((s) => s.name),
                    ["deprecatedTax"],
                );

                const modCalcTax = taxFile.modified.find((s) => s.name === "calcTax");
                assert.ok(modCalcTax, "calcTax must be marked modified");
                assert.equal(modCalcTax.signatureChanged, true);
                assert.equal(modCalcTax.sigDelta, "(amount) -> (amount, rate = 0.1)");

                const modHelper = taxFile.modified.find((s) => s.name === "internalHelper");
                assert.ok(modHelper, "internalHelper must be marked modified");
                assert.equal(modHelper.exportChanged, true);
                assert.equal(modHelper.exportDelta, "private -> exported");

                assert.ok(taxFile.directCallerCount >= 1, "calcTax must have direct caller blast");
                assert.ok(
                    taxFile.callers.some((c) => c.name === "checkout"),
                    "checkout caller must be attached",
                );
                assert.deepEqual(taxFile.coupledTests, ["test/tax.test.js"]);
                assert.equal(taxFile.uncovered, false);
                assert.ok(
                    res.driftLinks.some((l) => l.source === "README.md" && l.target === "src/tax.js"),
                    "README doc_link drift must attach",
                );

                const orphanFile = res.files.find((f) => f.path === "src/orphan.js");
                assert.ok(orphanFile);
                assert.equal(orphanFile.uncovered, true);
                assert.deepEqual(res.uncoveredProdFiles, ["src/orphan.js"]);

                const formatted = formatSemanticDiff(res, { maxBytes: 6000 });
                const formattedAgain = formatSemanticDiff(res, { maxBytes: 6000 });
                assert.equal(formatted, formattedAgain, "formatSemanticDiff must be deterministic");
                assert.match(formatted, /^\[plexer diff\]/);
                assert.match(formatted, /sig: \(amount\) -> \(amount, rate = 0\.1\)/);
                assert.match(formatted, /export: private -> exported/);
                assert.match(formatted, /uncovered prod files \(0 coupled tests\): src\/orphan\.js/);
                assert.match(formatted, /linked files:.*README\.md/);
                assert.ok(Buffer.byteLength(formatted, "utf8") <= 6000);

                // Must be dramatically smaller than raw unified git diff
                const rawGitDiff = execFileSync("git", ["diff"], { cwd: repo, encoding: "utf8" });
                assert.ok(
                    Buffer.byteLength(formatted, "utf8") < Buffer.byteLength(rawGitDiff, "utf8"),
                    `semantic diff (${Buffer.byteLength(formatted, "utf8")}B) should be smaller than raw git diff (${Buffer.byteLength(rawGitDiff, "utf8")}B)`,
                );

                // Respects strict small maxBytes
                const tiny = formatSemanticDiff(res, { maxBytes: 350 });
                assert.ok(Buffer.byteLength(tiny, "utf8") <= 350);
            });
        });
    });

    describe("3. Graph-Selected Impact Test Runner (impact-test.js)", () => {
        it("auto-detects vitest, jest, bun test, node --test, npm test, pytest, go test, cargo test, and lune", async () => {
            const cases = [
                { files: { "package.json": JSON.stringify({ scripts: { test: "vitest run" } }) }, kind: "vitest" },
                { files: { "package.json": JSON.stringify({ scripts: { test: "jest" } }) }, kind: "jest" },
                { files: { "package.json": JSON.stringify({ scripts: { test: "bun test" } }) }, kind: "bun" },
                { files: { "package.json": JSON.stringify({ scripts: { test: "node --test" } }) }, kind: "node-test" },
                {
                    files: { "package.json": JSON.stringify({ scripts: { test: "PLEXER_NO_DAEMON=1 node --test" } }) },
                    kind: "npm-test",
                },
                { files: { "package.json": JSON.stringify({ scripts: { test: "mocha" } }) }, kind: "npm-test" },
                { files: { "pyproject.toml": "[tool.pytest.ini_options]\n" }, kind: "pytest" },
                { files: { "pytest.ini": "[pytest]\n" }, kind: "pytest" },
                { files: { "go.mod": "module example.com/demo\n" }, kind: "go-test" },
                { files: { "Cargo.toml": '[package]\nname = "demo"\n' }, kind: "cargo-test" },
                { files: { "src/main.luau": "return 1\n" }, kind: "lune" },
            ];
            for (const c of cases) {
                await withTempRepo("plexer-p1-det-", async (dir) => {
                    for (const [rel, content] of Object.entries(c.files)) {
                        const full = join(dir, rel);
                        mkdirSync(join(full, ".."), { recursive: true });
                        writeFileSync(full, content, "utf8");
                    }
                    const det = detectTestRunner(dir);
                    assert.equal(
                        det.kind,
                        c.kind,
                        `expected ${c.kind} for ${Object.keys(c.files).join(",")}, got ${det.kind}`,
                    );
                });
            }
        });

        it("runs graph-coupled node --test directly, localizes failures inline, and fails loud when 0 coupled tests match", async () => {
            await withTempRepo("plexer-p1-test-", async (repo) => {
                writeFilesAndCommit(repo, {
                    "package.json":
                        JSON.stringify(
                            { name: "runner-demo", type: "module", scripts: { test: "node --test" } },
                            null,
                            2,
                        ) + "\n",
                    "src/math.js": ["export function add(a, b) {", "    return a + b;", "}"].join("\n") + "\n",
                    "src/untested.js": ["export function tag(s) {", "    return `[${s}]`;", "}"].join("\n") + "\n",
                    "test/math.test.js":
                        [
                            "import test from 'node:test';",
                            "import assert from 'node:assert/strict';",
                            "import { add } from '../src/math.js';",
                            "test('adds numbers', () => {",
                            "    assert.equal(add(2, 3), 5);",
                            "});",
                        ].join("\n") + "\n",
                    "test/other.test.js":
                        [
                            "import test from 'node:test';",
                            "import assert from 'node:assert/strict';",
                            "test('unrelated passes', () => { assert.equal(1, 1); });",
                        ].join("\n") + "\n",
                });

                await buildGraph(repo, { force: true });

                // 1) Modify src/math.js validly -> only coupled test/math.test.js runs and passes
                writeFileSync(
                    join(repo, "src/math.js"),
                    "export function add(a, b) {\n    return Number(a) + Number(b);\n}\n",
                    "utf8",
                );
                const passRes = await runImpactTests(repo);
                assert.equal(passRes.ok, true);
                assert.equal(passRes.skipped, false);
                assert.equal(passRes.exitCode, 0);
                assert.deepEqual(passRes.coupledTests, ["test/math.test.js"]);
                assert.equal(passRes.command, "node --test test/math.test.js");
                assert.match(formatImpactTestResult(passRes), /\[plexer test\] PASS/);

                // 2) Break src/math.js with runtime error -> fails and attaches [plexer root-cause] inline
                writeFileSync(
                    join(repo, "src/math.js"),
                    "export function add(a, b) {\n    throw new Error('broken add implementation');\n}\n",
                    "utf8",
                );
                const failRes = await runImpactTests(repo);
                assert.equal(failRes.ok, false);
                assert.equal(failRes.skipped, false);
                assert.notEqual(failRes.exitCode, 0);
                assert.ok(failRes.localized?.ok, "failing run must populate localized root cause");
                assert.equal(failRes.localized.frames[0].file, "src/math.js");
                assert.equal(failRes.localized.frames[0].symbol?.name, "add");
                assert.match(failRes.rootCause || "", /\[plexer root-cause\]/);
                const failFormatted = formatImpactTestResult(failRes);
                assert.match(failFormatted, /\[plexer test\] FAIL/);
                assert.match(failFormatted, /\[plexer root-cause\]/);
                assert.match(failFormatted, /src\/math\.js:2 in add/);

                // 3) Revert src/math.js, modify src/untested.js -> FAIL-LOUD (0 coupled tests)
                writeFileSync(join(repo, "src/math.js"), "export function add(a, b) {\n    return a + b;\n}\n", "utf8");
                writeFileSync(
                    join(repo, "src/untested.js"),
                    "export function tag(s) {\n    return `<${s}>`;\n}\n",
                    "utf8",
                );

                const skippedDefault = await runImpactTests(repo);
                assert.equal(skippedDefault.ok, true);
                assert.equal(skippedDefault.skipped, true);
                assert.equal(skippedDefault.reason, "no_coupled_tests");
                assert.equal(skippedDefault.exitCode, 0);
                assert.deepEqual(skippedDefault.coupledTests, []);
                assert.deepEqual(skippedDefault.changedFiles, ["src/untested.js"]);
                assert.match(skippedDefault.hint, /plexer test --all/);
                assert.match(skippedDefault.hint, /node --test/);
                assert.match(formatImpactTestResult(skippedDefault), /SKIPPED \(no_coupled_tests/);

                const skippedStrict = await runImpactTests(repo, { strict: true });
                assert.equal(skippedStrict.ok, false);
                assert.equal(skippedStrict.skipped, true);
                assert.equal(skippedStrict.reason, "no_coupled_tests");
                assert.equal(skippedStrict.exitCode, 2);

                // 4) Explicit target symbol resolves coupled test
                const targetRes = await runImpactTests(repo, { targets: ["add"] });
                assert.equal(targetRes.ok, true);
                assert.deepEqual(targetRes.coupledTests, ["test/math.test.js"]);
            });
        });

        it("enforces timeout kill and orphan-pipe safety so hanging tests or detached grandchildren never hang", async () => {
            await withTempRepo("plexer-p1-timeout-", async (repo) => {
                writeFilesAndCommit(repo, {
                    "package.json":
                        JSON.stringify(
                            { name: "timeout-demo", type: "module", scripts: { test: "node --test" } },
                            null,
                            2,
                        ) + "\n",
                    "test/hang.test.js":
                        [
                            "import test from 'node:test';",
                            "test('hangs until timeout', async () => {",
                            "    await new Promise((r) => setTimeout(r, 15000));",
                            "});",
                        ].join("\n") + "\n",
                });

                const t0 = Date.now();
                const res = await runImpactTests(repo, { targets: ["test/hang.test.js"], timeoutMs: 400 });
                const elapsed = Date.now() - t0;
                assert.equal(res.ok, false);
                assert.equal(res.timedOut, true);
                assert.equal(res.exitCode, 124);
                assert.ok(elapsed < 3000, `timeout should kill hanging test promptly, took ${elapsed}ms`);
            });

            await withTempRepo("plexer-p1-orphan-", async (repo) => {
                // Runner whose direct child exits immediately while leaving a detached grandchild holding stdout/stderr open
                writeFilesAndCommit(repo, {
                    "package.json":
                        JSON.stringify(
                            {
                                name: "orphan-demo",
                                type: "module",
                                scripts: {
                                    test: "node -e \"import('node:child_process').then(({spawn})=>{const c=spawn(process.execPath,['-e','setTimeout(()=>{},3000)'],{detached:true,stdio:['ignore',1,2]});c.unref();})\"",
                                },
                            },
                            null,
                            2,
                        ) + "\n",
                });

                const t0 = Date.now();
                const res = await runImpactTests(repo, { all: true, timeoutMs: 8000 });
                const elapsed = Date.now() - t0;
                assert.equal(res.ok, true);
                assert.equal(res.timedOut, false);
                assert.ok(
                    elapsed < 1500,
                    `orphan-pipe exit+150ms safety should resolve well before 3s sleeper, took ${elapsed}ms`,
                );
            });
        });
    });

    describe("4. Atomic Multi-File Transactional Patching (patch.js)", () => {
        it("applies multi-file & same-file multi-op patches atomically and preserves applyPlexerPatch compatibility", async () => {
            await withTempRepo("plexer-p1-patch-ok-", async (repo) => {
                writeFilesAndCommit(repo, {
                    "package.json":
                        JSON.stringify(
                            { name: "patch-demo", type: "module", scripts: { test: "node --test" } },
                            null,
                            2,
                        ) + "\n",
                    "src/a.js":
                        [
                            "export function first(x) {",
                            "    return x + 1;",
                            "}",
                            "",
                            "export function second(y) {",
                            "    return y * 2;",
                            "}",
                        ].join("\n") + "\n",
                    "src/b.js":
                        [
                            "import { first, second } from './a.js';",
                            "export function combined(n) {",
                            "    return first(n) + second(n);",
                            "}",
                        ].join("\n") + "\n",
                    "test/b.test.js":
                        [
                            "import test from 'node:test';",
                            "import assert from 'node:assert/strict';",
                            "import { combined } from '../src/b.js';",
                            "test('combined', () => { assert.equal(combined(5), 35); });",
                        ].join("\n") + "\n",
                });

                await buildGraph(repo, { force: true });

                // Two ops on src/a.js (first expands line count, second shifts) + one op on src/b.js
                const res = await applyMultiFilePatch(
                    repo,
                    [
                        {
                            target: "src/a.js:first",
                            body: "export function first(x) {\n    const base = x + 5;\n    return base;\n}",
                        },
                        { target: "src/a.js:second", body: "export function second(y) {\n    return y * 5;\n}" },
                        {
                            target: "src/b.js:combined",
                            body: "export function combined(n) {\n    return first(n) + second(n);\n}",
                        },
                    ],
                    { test: true },
                );
                assert.equal(res.ok, true, res.error);
                assert.equal(res.rolledBack, false);
                assert.equal(res.filesChanged, 2);
                assert.equal(res.testResult?.ok, true);
                assert.match(readFileSync(join(repo, "src/a.js"), "utf8"), /const base = x \+ 5;/);
                assert.match(readFileSync(join(repo, "src/a.js"), "utf8"), /return y \* 5;/);

                // Backwards-compatible single-target applyPlexerPatch still works
                const single = await applyPlexerPatch(repo, "src/a.js:second", {
                    body: "export function second(y) {\n    return y * 6;\n}",
                });
                assert.equal(single.ok, true);
                assert.match(readFileSync(join(repo, "src/a.js"), "utf8"), /return y \* 6;/);
            });
        });

        it("blocks ALL writes when file 2 fails AST syntax guard and rolls back on midway write error", async () => {
            await withTempRepo("plexer-p1-patch-guard-", async (repo) => {
                const origA = "export function alpha() {\n    return 1;\n}\n";
                const origB = "export function beta() {\n    return 2;\n}\n";
                writeFilesAndCommit(repo, {
                    "src/a.js": origA,
                    "src/b.js": origB,
                });
                await buildGraph(repo, { force: true });

                // Syntax error in file 2 MUST prevent writing file 1
                const bad = await applyMultiFilePatch(repo, [
                    { target: "src/a.js:alpha", body: "export function alpha() {\n    return 100;\n}" },
                    { target: "src/b.js:beta", body: "export function beta( {\n    return (((200;\n}" },
                ]);
                assert.equal(bad.ok, false);
                assert.equal(bad.rolledBack, false);
                assert.equal(bad.syntaxFailures?.length, 1);
                assert.equal(bad.syntaxFailures[0].file, "src/b.js");
                assert.equal(
                    readFileSync(join(repo, "src/a.js"), "utf8"),
                    origA,
                    "file 1 must remain completely untouched",
                );
                assert.equal(
                    readFileSync(join(repo, "src/b.js"), "utf8"),
                    origB,
                    "file 2 must remain completely untouched",
                );

                // Midway write failure after writing file 1 must roll back file 1 to exact pre-image bytes
                let writeCount = 0;
                const midwayFail = await applyMultiFilePatch(
                    repo,
                    [
                        { target: "src/a.js:alpha", body: "export function alpha() {\n    return 42;\n}" },
                        { target: "src/b.js:beta", body: "export function beta() {\n    return 84;\n}" },
                    ],
                    {
                        _writeFile: (absPath, content) => {
                            writeCount++;
                            if (writeCount === 2) throw new Error("simulated ENOSPC on file 2");
                            writeFileSync(absPath, content, "utf8");
                        },
                    },
                );
                assert.equal(midwayFail.ok, false);
                assert.equal(midwayFail.rolledBack, true);
                assert.equal(midwayFail.failedFile, "src/b.js");
                assert.equal(
                    readFileSync(join(repo, "src/a.js"), "utf8"),
                    origA,
                    "file 1 must be rolled back to exact original bytes",
                );
                assert.equal(readFileSync(join(repo, "src/b.js"), "utf8"), origB);
            });
        });

        it("preserves WIP edits on --test failure by default, and restores exact original bytes only when rollbackOnFail is true", async () => {
            await withTempRepo("plexer-p1-patch-test-", async (repo) => {
                const origCalc = "export function doubleVal(x) {\n    return x * 2;\n}\n";
                const origFmt =
                    "import { doubleVal } from './calc.js';\nexport function labelDouble(x) {\n    return `val=${doubleVal(x)}`;\n}\n";
                writeFilesAndCommit(repo, {
                    "package.json":
                        JSON.stringify({ name: "rb-demo", type: "module", scripts: { test: "node --test" } }, null, 2) +
                        "\n",
                    "src/calc.js": origCalc,
                    "src/fmt.js": origFmt,
                    "test/fmt.test.js":
                        [
                            "import test from 'node:test';",
                            "import assert from 'node:assert/strict';",
                            "import { labelDouble } from '../src/fmt.js';",
                            "test('labelDouble', () => { assert.equal(labelDouble(4), 'val=8'); });",
                        ].join("\n") + "\n",
                });
                await buildGraph(repo, { force: true });

                const origCalcBytes = readFileSync(join(repo, "src/calc.js"));
                const origFmtBytes = readFileSync(join(repo, "src/fmt.js"));

                // 1) --test WITHOUT rollbackOnFail: NEVER destroy WIP edits
                const wip = await applyMultiFilePatch(
                    repo,
                    [
                        {
                            target: "src/calc.js:doubleVal",
                            body: "export function doubleVal(x) {\n    return x * 3;\n}",
                        },
                        {
                            target: "src/fmt.js:labelDouble",
                            body: "export function labelDouble(x) {\n    return `val=${doubleVal(x)}`;\n}",
                        },
                    ],
                    { test: true },
                );
                assert.equal(wip.ok, false);
                assert.equal(wip.testsFailed, true);
                assert.equal(wip.rolledBack, false);
                assert.equal(wip.testResult?.ok, false);
                assert.match(wip.testResult?.rootCause || "", /\[plexer root-cause\]/);
                assert.match(
                    readFileSync(join(repo, "src/calc.js"), "utf8"),
                    /return x \* 3;/,
                    "WIP edit must be preserved on disk",
                );

                // Restore clean baseline for rollbackOnFail test
                writeFileSync(join(repo, "src/calc.js"), origCalcBytes);
                writeFileSync(join(repo, "src/fmt.js"), origFmtBytes);
                await buildGraph(repo, { force: true });

                // 2) --test WITH rollbackOnFail: true -> restores exact original bytes and re-refreshes graph
                const rb = await applyMultiFilePatch(
                    repo,
                    [
                        {
                            target: "src/calc.js:doubleVal",
                            body: "export function doubleVal(x) {\n    return x * 9;\n}",
                        },
                        {
                            target: "src/fmt.js:labelDouble",
                            body: "export function labelDouble(x) {\n    return `broken=${doubleVal(x)}`;\n}",
                        },
                    ],
                    { test: true, rollbackOnFail: true },
                );
                assert.equal(rb.ok, false);
                assert.equal(rb.testsFailed, true);
                assert.equal(rb.rolledBack, true);
                assert.equal(rb.testResult?.ok, false);
                assert.equal(
                    Buffer.compare(readFileSync(join(repo, "src/calc.js")), origCalcBytes),
                    0,
                    "calc.js must match exact original bytes",
                );
                assert.equal(
                    Buffer.compare(readFileSync(join(repo, "src/fmt.js")), origFmtBytes),
                    0,
                    "fmt.js must match exact original bytes",
                );
                const refreshedGraph = loadGraphCached(contextDirFor(repo));
                assert.ok(
                    refreshedGraph?.nodes?.some((n) => n.name === "doubleVal"),
                    "graph must remain valid after rollback refresh",
                );
            });
        });
    });
});
