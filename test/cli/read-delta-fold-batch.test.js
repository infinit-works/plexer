import "../helpers/surface-helpers.js";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { runCli } from "../../src/cli/cli-main.js";
import { AUTO_SESSION_PREFIX, batchPayloadBypassesDaemon, sessionIdFrom } from "../../src/cli/daemon-rules.js";
import { buildGraph } from "../../src/graph/build.js";

async function runCliCaptured(argv, cwd, extraIo = {}) {
    let stdout = "";
    let stderr = "";
    let exitCode = 0;
    const ExitSig = class extends Error {
        constructor(code) {
            super();
            this.code = code;
        }
    };
    try {
        await runCli(["node", "plexer", ...argv], {
            isCaptured: true,
            cwd,
            writeOut: (s) => {
                stdout += String(s);
            },
            writeErr: (s) => {
                stderr += String(s);
            },
            exit: (c = 0) => {
                throw new ExitSig(Number(c) || 0);
            },
            ...extraIo,
        });
    } catch (err) {
        if (err instanceof ExitSig) exitCode = err.code;
        else throw err;
    }
    return { stdout, stderr, exitCode };
}

describe("Session-aware single-span read dedup, auto session IDs, and folded/skeleton batch reads", () => {
    it("derives deterministic session IDs from host env vars, daemon sock, project dir, or cwd fallback", () => {
        assert.equal(sessionIdFrom({ ANTIGRAVITY_CONVERSATION_ID: "conv-1" }), "conv-1");
        assert.equal(sessionIdFrom({ CLAUDE_CODE_SESSION_ID: "cc-2" }), "cc-2");
        assert.equal(sessionIdFrom({ CODEX_THREAD_ID: "codex-3" }), "codex-3");
        assert.equal(sessionIdFrom({ PLEXER_NO_SESSION: "1", ANTIGRAVITY_CONVERSATION_ID: "conv-1" }, "/repo"), null);

        const sSock1 = sessionIdFrom({ PLEXER_DAEMON_SOCK: "/tmp/plexer-a.sock" });
        const sSock2 = sessionIdFrom({ PLEXER_DAEMON_SOCK: "/tmp/plexer-a.sock" });
        const sSock3 = sessionIdFrom({ PLEXER_DAEMON_SOCK: "/tmp/plexer-b.sock" });
        assert.ok(sSock1?.startsWith(AUTO_SESSION_PREFIX));
        assert.equal(sSock1, sSock2);
        assert.notEqual(sSock1, sSock3);

        const sCwd1 = sessionIdFrom({ HOME: "/home/dev" }, "/repo/alpha");
        const sCwd2 = sessionIdFrom({ HOME: "/home/dev" }, "/repo/alpha");
        const sCwd3 = sessionIdFrom({ HOME: "/home/dev" }, "/repo/beta");
        assert.ok(sCwd1?.startsWith(AUTO_SESSION_PREFIX));
        assert.equal(sCwd1, sCwd2);
        assert.notEqual(sCwd1, sCwd3);

        // Batch with `exec` bypasses daemon cleanly
        assert.equal(batchPayloadBypassesDaemon(["batch", "exec -- git log -n 5"]), true);
        assert.equal(batchPayloadBypassesDaemon(["batch", "read a.js --fold --focus foo"]), false);
    });

    it("keeps single-span read verbatim while deduping batch, multi-span, and --dedup reads via auto-derived session IDs and invalidating on edit", async () => {
        const repo = mkdtempSync(join(tmpdir(), "plexer-read-dedup-"));
        try {
            mkdirSync(join(repo, "src"), { recursive: true });
            const makeFile = (val) =>
                [
                    "export function computeQuote(base) {",
                    ...Array.from({ length: 24 }, (_, i) => `    const step_${i} = base + ${i};`),
                    `    return step_23 + ${val};`,
                    "}",
                    "",
                ].join("\n");
            writeFileSync(join(repo, "src", "quote.js"), makeFile(10), "utf8");
            writeFileSync(join(repo, "src", "other.js"), "export const OTHER = 42;\n", "utf8");
            await buildGraph(repo, { force: true });

            // No explicit --session or sessionId: CLI auto-derives a deterministic session key
            const sessionCache = new Map();
            sessionCache._deferDiskWrite = true;

            // 1. First multi-span read returns complete source and seeds auto-derived session state
            const r1 = await runCliCaptured(["read", "src/quote.js:L1-L27", "src/other.js:L1-L1"], repo, {
                sessionCache,
            });
            assert.equal(r1.exitCode, 0, r1.stderr);
            assert.match(r1.stdout, /return step_23 \+ 10;/);
            assert.doesNotMatch(r1.stdout, /\[seen:/);

            // 2. Standalone single-span read stays verbatim (pre-edit safety contract)
            const rSingle = await runCliCaptured(["read", "src/quote.js:L1-L27"], repo, { sessionCache });
            assert.equal(rSingle.exitCode, 0, rSingle.stderr);
            assert.match(rSingle.stdout, /return step_23 \+ 10;/);
            assert.doesNotMatch(rSingle.stdout, /\[seen:/);

            // 3. Single-span read with explicit --dedup emits 1-line seen stub
            const rDedup = await runCliCaptured(["read", "--dedup", "src/quote.js:L1-L27"], repo, { sessionCache });
            assert.equal(rDedup.exitCode, 0, rDedup.stderr);
            assert.match(rDedup.stdout, /\[seen: src\/quote\.js:L1-L27; --full\]/);
            assert.ok(Buffer.byteLength(rDedup.stdout, "utf8") < 80);

            // 4. Repeated batch read without --session auto-dedups seamlessly
            const rBatch = await runCliCaptured(["batch", "read src/quote.js:L1-L27"], repo, { sessionCache });
            assert.equal(rBatch.exitCode, 0, rBatch.stderr);
            assert.match(rBatch.stdout, /\[seen: src\/quote\.js:L1-L27; --full\]/);

            // 5. --full overrides dedup and returns verbatim output
            const rFull = await runCliCaptured(["read", "--dedup", "--full", "src/quote.js:L1-L27"], repo, {
                sessionCache,
            });
            assert.equal(rFull.exitCode, 0, rFull.stderr);
            assert.match(rFull.stdout, /return step_23 \+ 10;/);
            assert.doesNotMatch(rFull.stdout, /\[seen:/);

            // 6. Editing file on disk immediately invalidates stub and returns fresh/delta content (never stale)
            writeFileSync(join(repo, "src", "quote.js"), makeFile(99), "utf8");
            const rAfterEdit = await runCliCaptured(["read", "--dedup", "src/quote.js:L1-L27"], repo, {
                sessionCache,
            });
            assert.equal(rAfterEdit.exitCode, 0, rAfterEdit.stderr);
            assert.doesNotMatch(rAfterEdit.stdout, /\[seen:/);
            assert.match(rAfterEdit.stdout, /return step_23 \+ 99;/);

            // 7. Re-reading unchanged edited file with --dedup stubs again
            const rAfterEditRepeat = await runCliCaptured(["read", "--dedup", "src/quote.js:L1-L27"], repo, {
                sessionCache,
            });
            assert.equal(rAfterEditRepeat.exitCode, 0, rAfterEditRepeat.stderr);
            assert.match(rAfterEditRepeat.stdout, /\[seen: src\/quote\.js:L1-L27; --full\]/);
        } finally {
            rmSync(repo, { recursive: true, force: true });
        }
    });

    it("supports read --fold --focus <sym> and read --skeleton <file|dir> inside plexer batch", async () => {
        const repo = mkdtempSync(join(tmpdir(), "plexer-batch-fold-"));
        try {
            mkdirSync(join(repo, "src"), { recursive: true });
            const funcs = [];
            for (let i = 1; i <= 10; i++) {
                funcs.push(
                    `export function helper_${i}(x) {\n  const a = x + ${i};\n  const b = a * 2;\n  const c = b + 1;\n  const d = c - 1;\n  return d;\n}\n`,
                );
            }
            funcs.push("export function focusTarget(v) {\n  return v * 42;\n}\n");
            writeFileSync(join(repo, "src", "a.js"), funcs.join("\n"), "utf8");
            writeFileSync(
                join(repo, "src", "b.js"),
                "export function exportOne(n) { return n + 1; }\nexport function exportTwo(n) { return n + 2; }\n",
                "utf8",
            );
            await buildGraph(repo, { force: true });

            const res = await runCliCaptured(
                [
                    "batch",
                    "read src/a.js --fold --focus focusTarget",
                    "read src/b.js --skeleton",
                    "grep focusTarget --in src",
                ],
                repo,
            );
            assert.equal(res.exitCode, 0, res.stderr);
            assert.match(res.stdout, /AST-folded focus=\[focusTarget\]/);
            assert.match(res.stdout, /return v \* 42;/);
            assert.match(res.stdout, /\[folded/);
            assert.match(res.stdout, /# src\/b\.js: 2 signatures/);
            assert.match(res.stdout, /exportOne/);
            assert.match(res.stdout, /exportTwo/);

            // Multi-file `read --fold` binds each bare focus symbol to its preceding file.
            const multiFold = await runCliCaptured(
                ["read", "--fold", "src/a.js", "focusTarget", "src/b.js", "exportTwo"],
                repo,
            );
            assert.equal(multiFold.exitCode, 0, multiFold.stderr);
            assert.match(multiFold.stdout, /src\/a\.js .*focus=\[focusTarget\]/);
            assert.match(multiFold.stdout, /src\/b\.js .*focus=\[exportTwo\]/);
        } finally {
            rmSync(repo, { recursive: true, force: true });
        }
    });
});
