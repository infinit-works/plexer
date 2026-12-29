import "../helpers/surface-helpers.js";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { classifyExecFilterKind, compressCommandOutput } from "../../src/exec/compress.js";
import { runExecCommand } from "../../src/exec/run.js";
import { buildGraph } from "../../src/graph/build.js";

describe("plexer exec hardening: never_worse, failure diagnostics, pytest/cargo/git filters", () => {
    it("enforces never_worse on runExecCommand even when failure localization is available", async () => {
        const repo = mkdtempSync(join(tmpdir(), "plexer-exec-nw-"));
        try {
            mkdirSync(join(repo, "src"), { recursive: true });
            writeFileSync(
                join(repo, "src", "boom.js"),
                "export function explode() {\n  throw new Error('short boom');\n}\nexplode();\n",
                "utf8",
            );
            await buildGraph(repo, { force: true });

            // Short failing command (<6KB): bypassed verbatim, compressedBytes === rawBytes
            let outShort = "";
            const resShort = await runExecCommand(["--cwd", repo, "--", process.execPath, "src/boom.js"], {
                out: (s) => {
                    outShort += s;
                },
                err: () => {},
            });
            assert.notEqual(resShort.exitCode, 0);
            assert.ok(
                resShort.compressedBytes <= resShort.rawBytes,
                `never_worse violated on short failure: ${resShort.compressedBytes} > ${resShort.rawBytes}`,
            );
            assert.match(outShort, /short boom/);

            // Large failing command (>8KB): compressed + spill pointer, strictly <= rawBytes
            let outLarge = "";
            const script = [
                "for (let i = 0; i < 160; i++) console.log('✔ pass ' + i + ' ' + 'a'.repeat(40));",
                "console.error('AssertionError: expected 1 === 2');",
                `console.error('    at explode (${join(repo, "src/boom.js")}:2:9)');`,
                "process.exitCode = 1;",
            ].join(" ");
            const resLarge = await runExecCommand(["--cwd", repo, "--", process.execPath, "-e", script], {
                out: (s) => {
                    outLarge += s;
                },
                err: () => {},
            });
            assert.equal(resLarge.exitCode, 1);
            assert.ok(
                resLarge.compressedBytes <= resLarge.rawBytes,
                `never_worse violated on large failure: ${resLarge.compressedBytes} > ${resLarge.rawBytes}`,
            );
            assert.match(outLarge, /AssertionError: expected 1 === 2/);
            assert.match(outLarge, /src\/boom\.js/);
            const m = /saved: (\S+\.log)/.exec(outLarge);
            assert.ok(m && existsSync(m[1]), `expected spill file pointer in output: ${outLarge}`);
            rmSync(m[1], { force: true });
        } finally {
            rmSync(repo, { recursive: true, force: true });
        }
    });

    it("compresses pytest -v PASSED lines and preserves failing assertions and Rust cargo panic frames", () => {
        assert.equal(classifyExecFilterKind("uv run pytest -v tests/"), "tests");
        assert.equal(classifyExecFilterKind("poetry run pytest tests/"), "tests");
        assert.equal(classifyExecFilterKind("pnpm vitest run"), "tests");

        const pyLines = [];
        for (let i = 1; i <= 120; i++) {
            pyLines.push(`tests/test_auth.py::test_ok_${i} PASSED                                  [${i}%]`);
        }
        pyLines.push("tests/test_auth.py::test_expired_token FAILED                          [100%]");
        pyLines.push("=================================== FAILURES ===================================");
        pyLines.push("______________________________ test_expired_token ______________________________");
        pyLines.push("src/auth.py:42: AssertionError");
        pyLines.push("E       AssertionError: assert 'expired' == 'valid'");
        pyLines.push("1 failed, 120 passed in 0.41s");
        const pyRes = compressCommandOutput("uv run pytest -v", pyLines.join("\n"), { exitCode: 1, maxBytes: 4000 });
        assert.equal(pyRes.kind, "tests");
        assert.ok(pyRes.compressedBytes < pyRes.rawBytes * 0.25);
        assert.doesNotMatch(pyRes.text, /test_ok_50/);
        assert.match(pyRes.text, /test_expired_token/);
        assert.match(pyRes.text, /src\/auth\.py:42/);
        assert.match(pyRes.text, /assert 'expired' == 'valid'/);

        const rustLines = [
            ...Array.from({ length: 80 }, (_, i) => `test parser::tests::ok_${i} ... ok`),
            "test parser::tests::bad_utf8 ... FAILED",
            "failures:",
            "---- parser::tests::bad_utf8 stdout ----",
            "thread 'parser::tests::bad_utf8' panicked at src/parser.rs:88:9:",
            "assertion `left == right` failed",
            "  left: 4",
            " right: 3",
            "test result: FAILED. 80 passed; 1 failed; 0 ignored",
        ];
        const rustRes = compressCommandOutput("cargo test", rustLines.join("\n"), { exitCode: 1, maxBytes: 4000 });
        assert.ok(rustRes.compressedBytes < rustRes.rawBytes * 0.45);
        assert.doesNotMatch(rustRes.text, /ok_40/);
        assert.match(rustRes.text, /parser::tests::bad_utf8/);
        assert.match(rustRes.text, /src\/parser\.rs:88:9/);
        assert.match(rustRes.text, /left: 4/);
        assert.match(rustRes.text, /right: 3/);
    });

    it("compresses git log, git show, and git diff verbose headers & excess context without dropping code changes", () => {
        // git log verbose commits -> compact 1-line headers
        const logBlocks = [];
        for (let i = 1; i <= 50; i++) {
            const sha = `${i.toString(16).padStart(8, "0")}${"a".repeat(32)}`;
            logBlocks.push(
                `commit ${sha}${i === 1 ? " (HEAD -> main)" : ""}`,
                "Author: Jane Doe <jane@example.com>",
                "Date:   Mon Dec 28 14:22:10 2026 -0600",
                "",
                `    fix(core): handle edge case ${i}`,
                "",
            );
        }
        const logRaw = logBlocks.join("\n");
        const logRes = compressCommandOutput("git log -n 50", logRaw, { exitCode: 0, maxBytes: 6000 });
        assert.equal(logRes.kind, "git");
        assert.ok(
            logRes.compressedBytes < logRes.rawBytes * 0.6,
            `expected >40% git log compression: ${logRes.compressedBytes}/${logRes.rawBytes}`,
        );
        assert.match(
            logRes.text,
            /00000001 \(2026-12-28, Jane Doe\) \(HEAD -> main\): fix\(core\): handle edge case 1/,
        );
        assert.doesNotMatch(logRes.text, /Author: Jane Doe/);

        // git show with commit header + verbose diff headers + long unchanged context
        const showLines = [
            "commit 1234567890abcdef1234567890abcdef12345678",
            "Author: Jane Doe <jane@example.com>",
            "Date:   Mon Dec 28 14:22:10 2026 -0600",
            "",
            "    feat(api): add timeout guard",
            "",
            "diff --git a/src/client.js b/src/client.js",
            "index 1111111..2222222 100644",
            "--- a/src/client.js",
            "+++ b/src/client.js",
            "@@ -1,25 +1,26 @@",
            ...Array.from({ length: 20 }, (_, i) => ` const unchanged_${i} = ${i};`),
            "-const timeout = 0;",
            "+const timeout = 5000;",
            " return timeout;",
        ];
        const showRaw = showLines.join("\n");
        const showRes = compressCommandOutput("git show HEAD", showRaw, { exitCode: 0, maxBytes: 6000 });
        assert.equal(showRes.kind, "git");
        assert.ok(showRes.compressedBytes < showRes.rawBytes);
        assert.match(showRes.text, /12345678 \(2026-12-28, Jane Doe\): feat\(api\): add timeout guard/);
        assert.match(showRes.text, /=== src\/client\.js ===/);
        assert.doesNotMatch(showRes.text, /^index 1111111/m);
        assert.match(showRes.text, /-const timeout = 0;/);
        assert.match(showRes.text, /\+const timeout = 5000;/);
        assert.match(showRes.text, /unchanged lines/);
    });

    it("localizes non-zero plexer exec failures >350 B without bypassing and strips compact pytest/cargo boilerplate", async () => {
        const repo = mkdtempSync(join(tmpdir(), "plexer-exec-loc-"));
        try {
            mkdirSync(join(repo, "src"), { recursive: true });
            writeFileSync(
                join(repo, "src", "calc.js"),
                [
                    "export function computeRate(base, factor) {",
                    "  const scaled = base * factor;",
                    "  if (scaled < 0) {",
                    "    throw new Error('invalid negative rate');",
                    "  }",
                    "  return scaled;",
                    "}",
                    "computeRate(10, -2);",
                ].join("\n") + "\n",
                "utf8",
            );
            await buildGraph(repo, { force: true });

            // 1. Failing node script (>350 B due to node:internal stack frames): must NOT bypass, must localize strictly <= rawBytes
            let outFail = "";
            const resFail = await runExecCommand(["--cwd", repo, "--", process.execPath, "src/calc.js"], {
                out: (s) => {
                    outFail += s;
                },
                err: () => {},
            });
            assert.notEqual(resFail.exitCode, 0);
            assert.notEqual(resFail.bypassed, true, "failures >350 B must not take SMALL_RAW_BYPASS");
            assert.ok(resFail.rawBytes > 350, `expected >350 B raw output, got ${resFail.rawBytes}`);
            assert.ok(
                resFail.compressedBytes <= resFail.rawBytes,
                `never_worse violated: ${resFail.compressedBytes} > ${resFail.rawBytes}`,
            );
            assert.match(outFail, /invalid negative rate/);
            assert.match(outFail, /\[plexer root-cause\]/, "failing exec >350 B must attach [plexer root-cause]");
            assert.match(outFail, /src\/calc\.js:4 in computeRate/);

            // 2. Tiny failure (<=350 B && <=10L) still bypasses verbatim
            let outTiny = "";
            const resTiny = await runExecCommand(
                ["--cwd", repo, "--", process.execPath, "-e", "console.error('tiny fail'); process.exit(2);"],
                {
                    out: (s) => {
                        outTiny += s;
                    },
                    err: () => {},
                },
            );
            assert.equal(resTiny.exitCode, 2);
            assert.equal(resTiny.bypassed, true);
            assert.equal(resTiny.compressedBytes, resTiny.rawBytes);
            assert.match(outTiny, /tiny fail/);

            // 3. Compact failing pytest & cargo check strip deterministic boilerplate to create headroom inside rawBytes
            const compactPytest = [
                "============================= test session starts ==============================",
                "platform linux -- Python 3.12.3, pytest-8.3.2, pluggy-1.5.0",
                "rootdir: /workspace/demo-app",
                "configfile: pyproject.toml",
                "plugins: anyio-4.4.0, cov-5.0.0",
                "collected 2 items",
                "",
                "tests/test_auth.py F                                                     [100%]",
                "=================================== FAILURES ===================================",
                "__________________________________ test_login __________________________________",
                "tests/test_auth.py:12: in test_login",
                "    assert verify('bad')",
                "E   AssertionError: assert False",
                "1 failed in 0.08s",
            ].join("\n");
            const pyComp = compressCommandOutput("pytest tests/test_auth.py", compactPytest, {
                exitCode: 1,
                maxBytes: 4000,
            });
            assert.equal(pyComp.filtered, true);
            assert.ok(pyComp.compressedBytes <= pyComp.rawBytes - 200, "pytest boilerplate must free >=200 B headroom");
            assert.doesNotMatch(pyComp.text, /test session starts|platform linux|rootdir:|plugins:/);
            assert.match(pyComp.text, /AssertionError: assert False/);

            const compactCargoCheck = [
                "   Compiling serde v1.0.210",
                "   Compiling demo-core v0.1.0 (/workspace/crates/demo-core)",
                "    Checking demo-cli v0.1.0 (/workspace/crates/demo-cli)",
                "error[E0308]: mismatched types",
                " --> crates/demo-cli/src/main.rs:14:12",
                "  |",
                '14 |     return "bad";',
                "  |            ^^^^^ expected `usize`, found `&str`",
                "",
                "For more information about this error, try `rustc --explain E0308`.",
                "error: could not compile `demo-cli` (bin) due to 1 previous error",
            ].join("\n");
            const cargoComp = compressCommandOutput("cargo check", compactCargoCheck, {
                exitCode: 1,
                maxBytes: 4000,
            });
            assert.equal(cargoComp.kind, "lint");
            assert.equal(cargoComp.filtered, true);
            assert.ok(
                cargoComp.compressedBytes <= cargoComp.rawBytes - 180,
                "cargo check boilerplate must free >=180 B headroom",
            );
            assert.doesNotMatch(cargoComp.text, /Compiling serde|Checking demo-cli|rustc --explain/);
            assert.match(cargoComp.text, /error\[E0308\]: mismatched types/);
            assert.match(cargoComp.text, /crates\/demo-cli\/src\/main\.rs:14:12/);

            // 4. Case-sensitive Cargo progress regex never drops indented Python/JS code inside tracebacks
            const pyCodeLines = [
                "tests/test_cache.py:10: in test_cache",
                "    fresh = get_cache()",
                "    updating = set_state()",
                "    checking = validate_item()",
                "    locking = acquire_lock()",
                "E   AssertionError: cache mismatch",
                "1 failed in 0.05s",
            ].join("\n");
            const pyPreserve = compressCommandOutput("pytest tests/test_cache.py", pyCodeLines, {
                exitCode: 1,
                maxBytes: 4000,
            });
            assert.match(pyPreserve.text, /fresh = get_cache\(\)/);
            assert.match(pyPreserve.text, /updating = set_state\(\)/);
            assert.match(pyPreserve.text, /checking = validate_item\(\)/);
            assert.match(pyPreserve.text, /locking = acquire_lock\(\)/);

            // 5. ~794 B node --test failure with 4 internal stack frames must attach [plexer root-cause] (spill hint must not steal headroom)
            writeFileSync(
                join(repo, "package.json"),
                JSON.stringify({ name: "exec-loc-demo", type: "module" }),
                "utf8",
            );
            mkdirSync(join(repo, "test"), { recursive: true });
            writeFileSync(
                join(repo, "test", "calc.test.js"),
                [
                    'import test from "node:test";',
                    'import { computeRate } from "../src/calc.js";',
                    'test("negative rate fails", () => { computeRate(10, -2); });',
                ].join("\n") + "\n",
                "utf8",
            );
            writeFileSync(
                join(repo, "src", "calc.js"),
                [
                    "export function computeRate(base, factor) {",
                    "  const scaled = base * factor;",
                    "  if (scaled < 0) {",
                    "    throw new Error('invalid negative rate');",
                    "  }",
                    "  return scaled;",
                    "}",
                ].join("\n") + "\n",
                "utf8",
            );
            await buildGraph(repo, { force: true });
            let outNodeTest = "";
            const prevTestCtx = process.env.NODE_TEST_CONTEXT;
            delete process.env.NODE_TEST_CONTEXT;
            let resNodeTest;
            try {
                resNodeTest = await runExecCommand(
                    ["--cwd", repo, "--", process.execPath, "--test", "test/calc.test.js"],
                    {
                        out: (s) => {
                            outNodeTest += s;
                        },
                        err: () => {},
                    },
                );
            } finally {
                if (prevTestCtx !== undefined) process.env.NODE_TEST_CONTEXT = prevTestCtx;
            }
            assert.notEqual(resNodeTest.exitCode, 0);
            assert.ok(resNodeTest.compressedBytes <= resNodeTest.rawBytes, "never_worse on compact node --test fail");
            assert.match(outNodeTest, /\[plexer root-cause\]/, "compact node --test failure must include root-cause");
            assert.match(outNodeTest, /src\/calc\.js:4 in computeRate/);
        } finally {
            rmSync(repo, { recursive: true, force: true });
        }
    });

    it("prepends repo-local node_modules/.bin and .venv/bin to child PATH and refits root-cause on incompressible failures", async () => {
        const repo = mkdtempSync(join(tmpdir(), "plexer-exec-localbin-"));
        try {
            mkdirSync(join(repo, "src"), { recursive: true });
            mkdirSync(join(repo, "node_modules", ".bin"), { recursive: true });
            mkdirSync(join(repo, ".venv", "bin"), { recursive: true });
            writeFileSync(
                join(repo, "src", "ledger.js"),
                [
                    "export function settleBalance(amount, fee) {",
                    "  const net = amount - fee;",
                    "  if (net < 0) throw new Error('negative net balance');",
                    "  return net;",
                    "}",
                    "",
                ].join("\n"),
                "utf8",
            );
            await buildGraph(repo, { force: true });

            if (process.platform !== "win32") {
                const localJsBin = join(repo, "node_modules", ".bin", "demo-local-runner");
                writeFileSync(localJsBin, '#!/bin/sh\necho "local-js-bin-ok:$1"\n', "utf8");
                chmodSync(localJsBin, 0o755);

                const localPyBin = join(repo, ".venv", "bin", "demo-venv-tool");
                writeFileSync(localPyBin, '#!/bin/sh\necho "local-venv-bin-ok:$1"\n', "utf8");
                chmodSync(localPyBin, 0o755);

                let outJs = "";
                const resJs = await runExecCommand(["--cwd", repo, "--", "demo-local-runner", "arg1"], {
                    out: (s) => {
                        outJs += s;
                    },
                    err: () => {},
                });
                assert.equal(resJs.exitCode, 0, `expected local node_modules/.bin to resolve, got: ${outJs}`);
                assert.match(outJs, /local-js-bin-ok:arg1/);

                let outPy = "";
                const resPy = await runExecCommand(["--cwd", repo, "--", "demo-venv-tool", "arg2"], {
                    out: (s) => {
                        outPy += s;
                    },
                    err: () => {},
                });
                assert.equal(resPy.exitCode, 0, `expected local .venv/bin to resolve, got: ${outPy}`);
                assert.match(outPy, /local-venv-bin-ok:arg2/);
            }

            // Incompressible ~520 B non-zero failure (0 bytes saved by compressor -> room < 120): must still refit [plexer root-cause] <= rawBytes
            let outRefit = "";
            const script = [
                "console.error('AssertionError: negative net balance in settleBalance');",
                `console.error('    at settleBalance (${join(repo, "src/ledger.js")}:3:22)');`,
                "for (let i = 0; i < 6; i++) console.error('detail context line ' + i + ': balance check mismatch expected >= 0 got -15');",
                "process.exit(1);",
            ].join(" ");
            const resRefit = await runExecCommand(["--cwd", repo, "--", process.execPath, "-e", script], {
                out: (s) => {
                    outRefit += s;
                },
                err: () => {},
            });
            assert.equal(resRefit.exitCode, 1);
            assert.ok(resRefit.rawBytes > 350 && resRefit.rawBytes < 1200, `unexpected rawBytes=${resRefit.rawBytes}`);
            assert.ok(
                resRefit.compressedBytes <= resRefit.rawBytes,
                `never_worse violated: ${resRefit.compressedBytes} > ${resRefit.rawBytes}`,
            );
            assert.match(outRefit, /AssertionError: negative net balance/, "must preserve primary error message");
            assert.match(outRefit, /\[plexer root-cause\]/, "must refit [plexer root-cause] when room < 120");
            assert.match(outRefit, /src\/ledger\.js:3 in settleBalance/);
        } finally {
            rmSync(repo, { recursive: true, force: true });
        }
    });
});
