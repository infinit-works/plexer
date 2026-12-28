import "../helpers/surface-helpers.js";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
});
