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

            // B-1: --focus without --fold auto-routes to folded view (while --full/--hashes/--json stay non-folded).
            const autoFocus = await runCliCaptured(["read", "src/a.js", "--focus", "focusTarget"], repo);
            assert.equal(autoFocus.exitCode, 0, autoFocus.stderr);
            assert.match(autoFocus.stdout, /AST-folded focus=\[focusTarget\]/);
            assert.match(autoFocus.stdout, /return v \* 42;/);

            const focusFull = await runCliCaptured(["read", "src/a.js", "--focus", "focusTarget", "--full"], repo);
            assert.equal(focusFull.exitCode, 0, focusFull.stderr);
            assert.doesNotMatch(focusFull.stdout, /AST-folded/);
            assert.match(focusFull.stdout, /helper_1/);

            // B-1: --start / --end aliases and multi-file --lines work standalone and inside batch.
            const startEnd = await runCliCaptured(["read", "src/a.js", "--start", "1", "--end", "7"], repo);
            assert.equal(startEnd.exitCode, 0, startEnd.stderr);
            assert.match(startEnd.stdout, /src\/a\.js:L1-L7/);
            assert.match(startEnd.stdout, /export function helper_1/);

            const endOnly = await runCliCaptured(["read", "src/a.js", "--end", "5"], repo);
            assert.equal(endOnly.exitCode, 0, endOnly.stderr);
            assert.match(endOnly.stdout, /src\/a\.js:L1-L5/);

            const multiLines = await runCliCaptured(
                ["batch", "read src/a.js src/b.js --lines 1-2", "read src/a.js --start 8 --end 14"],
                repo,
            );
            assert.equal(multiLines.exitCode, 0, multiLines.stderr);
            assert.match(multiLines.stdout, /src\/a\.js:L1-L2/);
            assert.match(multiLines.stdout, /src\/b\.js:L1-L2/);
            assert.match(multiLines.stdout, /src\/a\.js:L8-L14/);
            assert.doesNotMatch(multiLines.stderr, /requires a single file target/);
        } finally {
            rmSync(repo, { recursive: true, force: true });
        }
    });

    it("auto-folds oversized bare files (>160L) and wide spans (>=220L) in batch while keeping standalone and narrow spans verbatim", async () => {
        const repo = mkdtempSync(join(tmpdir(), "plexer-batch-autofold-"));
        try {
            mkdirSync(join(repo, "src"), { recursive: true });
            const bigLines = [
                "// Header comment",
                "export const SMALL_CONST = 42;",
                "export function tinyHelper(v) { return v + 1; }",
                "",
            ];
            for (let i = 1; i <= 14; i++) {
                bigLines.push(`export function bigWorker_${i}(input) {`);
                for (let j = 1; j <= 16; j++) {
                    bigLines.push(`    const step_${i}_${j} = input + ${i * 100 + j};`);
                }
                bigLines.push(`    return step_${i}_16;`);
                bigLines.push("}");
                bigLines.push("");
            }
            writeFileSync(join(repo, "src", "big.js"), `${bigLines.join("\n")}\n`, "utf8");
            await buildGraph(repo, { force: true });

            const sessionCache = new Map();
            sessionCache._deferDiskWrite = true;

            // 1. Bare >160L file inside `plexer batch` auto-folds into AST outline + footer.
            const batchBare = await runCliCaptured(["batch", "read src/big.js"], repo, { sessionCache });
            assert.equal(batchBare.exitCode, 0, batchBare.stderr);
            assert.match(batchBare.stdout, /AST-folded outline/);
            assert.match(batchBare.stdout, /bigWorker_14/);
            assert.match(batchBare.stdout, /\(auto-folded in batch; use :Lx-Ly or --full for verbatim\)/);

            // 2. Subsequent batch narrow span on a folded function returns verbatim lines (NOT seen-stubbed).
            const narrowAfter = await runCliCaptured(["batch", "read src/big.js:L5-L24"], repo, { sessionCache });
            assert.equal(narrowAfter.exitCode, 0, narrowAfter.stderr);
            assert.doesNotMatch(narrowAfter.stdout, /AST-folded/);
            assert.doesNotMatch(narrowAfter.stdout, /\[seen:/);
            assert.match(narrowAfter.stdout, /const step_1_16 = input \+ 116;/);

            // 3. Wide >=220L span inside `plexer batch` auto-folds >12L functions via :Lx-Ly, --lines, or --start/--end.
            for (const wideCmd of [
                "read src/big.js:L1-L240",
                "read src/big.js --lines 1-240",
                "read src/big.js --lines l1-l240",
                "read src/big.js --start 1 --end 240",
            ]) {
                const batchWide = await runCliCaptured(["batch", wideCmd], repo);
                assert.equal(batchWide.exitCode, 0, `${wideCmd}: ${batchWide.stderr}`);
                assert.match(batchWide.stdout, /AST-folded range=L1-L240/, `${wideCmd} must auto-fold`);
                assert.match(batchWide.stdout, /export const SMALL_CONST = 42;/);
                assert.match(batchWide.stdout, /export function tinyHelper/);
                assert.match(batchWide.stdout, /\/\/ \[folded 19L\]/);
                assert.match(batchWide.stdout, /\(auto-folded in batch; use :Lx-Ly or --full for verbatim\)/);
            }

            // 3b. Multi-file wide --lines in batch auto-folds both files; narrow --lines (<220L) and standalone stay verbatim.
            writeFileSync(join(repo, "src", "big2.js"), `${bigLines.join("\n")}\n`, "utf8");
            await buildGraph(repo, { force: true });
            const multiWide = await runCliCaptured(["batch", "read src/big.js src/big2.js --lines 1-240"], repo);
            assert.equal(multiWide.exitCode, 0, multiWide.stderr);
            assert.match(multiWide.stdout, /src\/big\.js:L1-L240 .*AST-folded range=L1-L240/);
            assert.match(multiWide.stdout, /src\/big2\.js:L1-L240 .*AST-folded range=L1-L240/);

            const batchNarrowLines = await runCliCaptured(["batch", "read src/big.js --lines 1-60"], repo);
            assert.equal(batchNarrowLines.exitCode, 0, batchNarrowLines.stderr);
            assert.doesNotMatch(batchNarrowLines.stdout, /AST-folded/);
            assert.match(batchNarrowLines.stdout, /const step_1_16 = input \+ 116;/);

            const standaloneWideLines = await runCliCaptured(["read", "src/big.js", "--lines", "1-240"], repo);
            assert.equal(standaloneWideLines.exitCode, 0, standaloneWideLines.stderr);
            assert.doesNotMatch(standaloneWideLines.stdout, /AST-folded/);
            assert.match(standaloneWideLines.stdout, /const step_1_1 = input \+ 101;/);

            const standaloneStartEnd = await runCliCaptured(
                ["read", "src/big.js", "--start", "1", "--end", "240"],
                repo,
            );
            assert.equal(standaloneStartEnd.exitCode, 0, standaloneStartEnd.stderr);
            assert.doesNotMatch(standaloneStartEnd.stdout, /AST-folded/);
            assert.match(standaloneStartEnd.stdout, /const step_1_1 = input \+ 101;/);

            // 4. In-batch --full, --hashes, --json, :symbol, and standalone reads stay 100% verbatim.
            for (const [idx, fullCmd] of [
                "read src/big.js:L1-L240 --full",
                "read src/big.js --lines 1-240 --full",
                "read src/big.js --lines 1-240 --hashes",
            ].entries()) {
                const freshFullSession = new Map();
                freshFullSession._deferDiskWrite = true;
                const batchFull = await runCliCaptured(["batch", fullCmd], repo, {
                    sessionId: `fresh-full-${idx}-${process.pid}`,
                    sessionCache: freshFullSession,
                });
                assert.equal(batchFull.exitCode, 0, `${fullCmd}: ${batchFull.stderr}`);
                assert.doesNotMatch(batchFull.stdout, /AST-folded/, `${fullCmd} must stay verbatim`);
                assert.match(batchFull.stdout, /const step_1_1 = input \+ 101;/);
            }
            const batchJsonLines = await runCliCaptured(["batch", "read src/big.js --lines 1-240 --json"], repo);
            assert.equal(batchJsonLines.exitCode, 0, batchJsonLines.stderr);
            assert.doesNotMatch(batchJsonLines.stdout, /AST-folded/);

            const freshSession = new Map();
            freshSession._deferDiskWrite = true;
            const batchSym = await runCliCaptured(["batch", "read src/big.js:bigWorker_2"], repo, {
                sessionId: `fresh-sym-${process.pid}`,
                sessionCache: freshSession,
            });
            assert.equal(batchSym.exitCode, 0, batchSym.stderr);
            assert.doesNotMatch(batchSym.stdout, /AST-folded/);
            assert.match(batchSym.stdout, /const step_2_16 = input \+ 216;/);

            const standaloneBare = await runCliCaptured(["read", "src/big.js"], repo);
            assert.equal(standaloneBare.exitCode, 0, standaloneBare.stderr);
            assert.doesNotMatch(standaloneBare.stdout, /AST-folded/);
            assert.match(standaloneBare.stdout, /const step_1_1 = input \+ 101;/);

            const standaloneWide = await runCliCaptured(["read", "src/big.js:L1-L240"], repo);
            assert.equal(standaloneWide.exitCode, 0, standaloneWide.stderr);
            assert.doesNotMatch(standaloneWide.stdout, /AST-folded/);
            assert.match(standaloneWide.stdout, /const step_1_1 = input \+ 101;/);

            // 5. Tight --max-bytes preserves the auto-fold footer strictly within budget.
            const tightBare = await runCliCaptured(["batch", "read src/big.js --max-bytes 600"], repo);
            assert.equal(tightBare.exitCode, 0, tightBare.stderr);
            assert.ok(
                Buffer.byteLength(tightBare.stdout, "utf8") <= 600,
                `expected <= 600B, got ${Buffer.byteLength(tightBare.stdout, "utf8")}B`,
            );
            assert.match(tightBare.stdout, /AST-folded outline/);
            assert.match(tightBare.stdout, /\(auto-folded in batch; use :Lx-Ly or --full for verbatim\)/);

            // 6. Running from a subdirectory CWD (repo/src) auto-folds bare and wide spans (including ./ prefix).
            const srcCwd = join(repo, "src");
            for (const cmd of ["read big.js", "read ./big.js", "read big.js:L1-L240", "read ./big.js:L1-L240"]) {
                const subRes = await runCliCaptured(["batch", cmd], srcCwd);
                assert.equal(subRes.exitCode, 0, `${cmd}: ${subRes.stderr}`);
                assert.match(subRes.stdout, /AST-folded/, `${cmd} from src/ cwd must auto-fold:\n${subRes.stdout}`);
                assert.match(
                    subRes.stdout,
                    /\(auto-folded in batch; use :Lx-Ly or --full for verbatim\)/,
                    `${cmd} from src/ cwd must keep auto-fold footer`,
                );
            }
        } finally {
            rmSync(repo, { recursive: true, force: true });
        }
    });
});
