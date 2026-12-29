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

    it("handles mixed bare/ranged lists, 160-219L spans, dense 120-159L spans, huge :Symbol containers, and large --fold --focus files without losing focused code", async () => {
        const repo = mkdtempSync(join(tmpdir(), "plexer-batch-tail2-"));
        try {
            mkdirSync(join(repo, "src"), { recursive: true });
            const bigLines = ["// Header", "export const BASE = 1;", ""];
            for (let i = 1; i <= 14; i++) {
                bigLines.push(`export function worker_${i}(x) {`);
                for (let j = 1; j <= 15; j++) bigLines.push(`    const s_${i}_${j} = x + ${i * 10 + j};`);
                bigLines.push(`    return s_${i}_15;`);
                bigLines.push("}");
                bigLines.push("");
            }
            writeFileSync(join(repo, "src", "big.js"), `${bigLines.join("\n")}\n`, "utf8");
            writeFileSync(
                join(repo, "src", "small.js"),
                "export function smallAdd(a, b) {\n    return a + b;\n}\n",
                "utf8",
            );

            // Dense 135L file (>4800B) vs sparse 135L file (<=4800B)
            const denseLines = [];
            const sparseLines = [];
            for (let i = 1; i <= 9; i++) {
                denseLines.push(`export function denseFn_${i}(payloadRecord, extraConfig) {`);
                sparseLines.push(`export function sp_${i}(x) {`);
                for (let j = 1; j <= 12; j++) {
                    denseLines.push(
                        `    const denseIntermediateValue_${i}_${j} = payloadRecord.field_${j} + extraConfig.offset_${j} + ${i * 100 + j};`,
                    );
                    sparseLines.push(`    const a${j} = x + ${j};`);
                }
                denseLines.push(`    return denseIntermediateValue_${i}_12;`, "}", "");
                sparseLines.push("    return a12;", "}", "");
            }
            writeFileSync(join(repo, "src", "dense.js"), `${denseLines.join("\n")}\n`, "utf8");
            writeFileSync(join(repo, "src", "sparse.js"), `${sparseLines.join("\n")}\n`, "utf8");

            // Huge :Symbol container (>160L class with 12 methods)
            const engineLines = ["export class LedgerEngine {", "    constructor(rate) { this.rate = rate; }", ""];
            for (let i = 1; i <= 12; i++) {
                engineLines.push(`    computeStage_${i}(amount) {`);
                for (let j = 1; j <= 12; j++) engineLines.push(`        const v_${j} = amount * this.rate + ${i + j};`);
                engineLines.push("        return v_12;", "    }", "");
            }
            engineLines.push("}", "");
            writeFileSync(join(repo, "src", "engine.js"), engineLines.join("\n"), "utf8");

            // Mega 90-function file (~1800L) where focused target is near the bottom
            const megaLines = Array.from({ length: 28 }, (_, i) => `// license header line ${i + 1}`);
            megaLines.push("");
            for (let i = 1; i <= 88; i++) {
                megaLines.push(`export function fillerHandler_${i}(inputPayload, configOpts) {`);
                for (let j = 1; j <= 16; j++)
                    megaLines.push(`    const step_${j} = inputPayload + configOpts.scale + ${i * 100 + j};`);
                megaLines.push("    return step_16;", "}", "");
            }
            megaLines.push(
                "export function targetBottomHandler(orderValue) {",
                "    const normalized = Math.max(0, orderValue);",
                "    return normalized * 17 + 3;",
                "}",
                "",
                "export function trailingHelper(x) { return x + 1; }",
                "",
            );
            writeFileSync(join(repo, "src", "mega.js"), megaLines.join("\n"), "utf8");
            await buildGraph(repo, { force: true });

            // 1. Mixed multi-bare (large + small) auto-folds ONLY the large file and keeps the small file verbatim.
            const mixedBare = await runCliCaptured(["batch", "read src/big.js src/small.js"], repo, {
                sessionId: `tail2-mixed-bare-${process.pid}`,
                sessionCache: Object.assign(new Map(), { _deferDiskWrite: true }),
            });
            assert.equal(mixedBare.exitCode, 0, mixedBare.stderr);
            assert.match(mixedBare.stdout, /src\/big\.js .*AST-folded outline/);
            assert.match(mixedBare.stdout, /src\/small\.js:L1-L3/);
            assert.match(mixedBare.stdout, /return a \+ b;/);

            // 2. 160-219L explicit range auto-folds in batch (both :Lx-Ly and --lines), while <120L and standalone stay verbatim.
            for (const cmd of ["read src/big.js:L1-L180", "read src/big.js --lines 1-180"]) {
                const res180 = await runCliCaptured(["batch", cmd], repo, {
                    sessionId: `tail2-180-${cmd}-${process.pid}`,
                    sessionCache: Object.assign(new Map(), { _deferDiskWrite: true }),
                });
                assert.equal(res180.exitCode, 0, res180.stderr);
                assert.match(res180.stdout, /AST-folded range=L1-L180/);
                assert.match(res180.stdout, /\(auto-folded in batch; use :Lx-Ly or --full for verbatim\)/);
            }
            const res110 = await runCliCaptured(["batch", "read src/big.js:L1-L110"], repo, {
                sessionId: `tail2-110-${process.pid}`,
                sessionCache: Object.assign(new Map(), { _deferDiskWrite: true }),
            });
            assert.equal(res110.exitCode, 0, res110.stderr);
            assert.doesNotMatch(res110.stdout, /AST-folded/);
            assert.match(res110.stdout, /const s_1_15 = x \+ 25;/);

            const standalone180 = await runCliCaptured(["read", "src/big.js:L1-L180"], repo);
            assert.equal(standalone180.exitCode, 0, standalone180.stderr);
            assert.doesNotMatch(standalone180.stdout, /AST-folded/);

            // 3. Dense 120-159L span (>4800B) auto-folds in batch; sparse 120-159L span (<=4800B) stays verbatim.
            const denseRes = await runCliCaptured(["batch", "read src/dense.js:L1-L135"], repo, {
                sessionId: `tail2-dense-${process.pid}`,
                sessionCache: Object.assign(new Map(), { _deferDiskWrite: true }),
            });
            assert.equal(denseRes.exitCode, 0, denseRes.stderr);
            assert.match(denseRes.stdout, /AST-folded range=L1-L135/);

            const sparseRes = await runCliCaptured(["batch", "read src/sparse.js:L1-L135"], repo, {
                sessionId: `tail2-sparse-${process.pid}`,
                sessionCache: Object.assign(new Map(), { _deferDiskWrite: true }),
            });
            assert.equal(sparseRes.exitCode, 0, sparseRes.stderr);
            assert.doesNotMatch(sparseRes.stdout, /AST-folded/);
            assert.match(sparseRes.stdout, /const a12 = x \+ 12;/);

            // 4. Huge :Symbol container auto-folds in batch, while standalone :Symbol stays verbatim.
            const hugeSymBatch = await runCliCaptured(["batch", "read src/engine.js:LedgerEngine"], repo, {
                sessionId: `tail2-sym-${process.pid}`,
                sessionCache: Object.assign(new Map(), { _deferDiskWrite: true }),
            });
            assert.equal(hugeSymBatch.exitCode, 0, hugeSymBatch.stderr);
            assert.match(hugeSymBatch.stdout, /AST-folded/);
            assert.match(hugeSymBatch.stdout, /computeStage_12/);
            assert.match(hugeSymBatch.stdout, /\(auto-folded in batch; use :Lx-Ly or --full for verbatim\)/);

            const hugeSymStandalone = await runCliCaptured(["read", "src/engine.js:LedgerEngine"], repo);
            assert.equal(hugeSymStandalone.exitCode, 0, hugeSymStandalone.stderr);
            assert.doesNotMatch(hugeSymStandalone.stdout, /AST-folded/);
            assert.match(hugeSymStandalone.stdout, /const v_12 = amount \* this\.rate/);

            // 5. Repeat of an already-seen wide span emits compact [seen:] stub instead of re-folding.
            const seenCache = Object.assign(new Map(), { _deferDiskWrite: true });
            const seenSid = `tail2-seen-${process.pid}`;
            const firstFull = await runCliCaptured(["batch", "read src/big.js:L1-L180 --full"], repo, {
                sessionId: seenSid,
                sessionCache: seenCache,
            });
            assert.equal(firstFull.exitCode, 0, firstFull.stderr);
            const secondWide = await runCliCaptured(["batch", "read src/big.js:L1-L180"], repo, {
                sessionId: seenSid,
                sessionCache: seenCache,
            });
            assert.equal(secondWide.exitCode, 0, secondWide.stderr);
            assert.match(secondWide.stdout, /\[seen: src\/big\.js:L1-L180; --full\]/);

            // 6. `read --fold --focus` on a mega file near EOF stays compact (<8800B), preserves the focused symbol
            //    verbatim, collapses distant unfocused symbols, and leaves sibling grep intact with zero truncation.
            const megaBatch = await runCliCaptured(
                ["batch", "read src/mega.js --fold --focus targetBottomHandler", "grep targetBottomHandler --in src"],
                repo,
                {
                    sessionId: `tail2-mega-${process.pid}`,
                    sessionCache: Object.assign(new Map(), { _deferDiskWrite: true }),
                },
            );
            assert.equal(megaBatch.exitCode, 0, megaBatch.stderr);
            const megaBytes = Buffer.byteLength(megaBatch.stdout, "utf8");
            assert.ok(megaBytes < 8800, `expected compact <8800B mega fold batch, got ${megaBytes}B`);
            assert.doesNotMatch(megaBatch.stdout, /truncated in batch/);
            assert.doesNotMatch(megaBatch.stdout, /… \[truncated\]/);
            assert.match(megaBatch.stdout, /return normalized \* 17 \+ 3;/);
            assert.match(megaBatch.stdout, /symbols folded/);
            assert.match(megaBatch.stdout, /src\/mega\.js:L\d+/);

            // 7. Audit #3: Explicit --lines overlapping the file header stay verbatim under tight compactTargetBytes.
            const { buildFoldedFileView } = await import("../../src/ask/fold.js");
            const hdrLines = Array.from({ length: 24 }, (_, i) => `// header import/comment line ${i + 1}`);
            for (let i = 1; i <= 25; i++) {
                hdrLines.push(`export function hdrWorker_${i}(v) {`);
                for (let j = 1; j <= 10; j++) hdrLines.push(`    const step_${j} = v + ${i * 10 + j};`);
                hdrLines.push("    return step_10;", "}", "");
            }
            writeFileSync(join(repo, "src", "hdr.js"), hdrLines.join("\n"), "utf8");
            await buildGraph(repo, { force: true });
            const hdrFolded = buildFoldedFileView(repo, "src/hdr.js", {
                lines: ["L1-L20"],
                compactTargetBytes: 1200,
            });
            assert.ok(!hdrFolded.error, hdrFolded.error);
            assert.match(hdrFolded.text, /^15: \/\/ header import\/comment line 15$/m);
            assert.match(hdrFolded.text, /^20: \/\/ header import\/comment line 20$/m);
            assert.doesNotMatch(hdrFolded.text, /header folded/);

            // 8. Audit #4: Internal truncation of one folded view does NOT cancel seenSpans for an intact sibling file.
            const medLines = Array.from({ length: 18 }, (_, i) => `export const medVal_${i + 1} = ${i + 1};`);
            writeFileSync(join(repo, "src", "medium.js"), `${medLines.join("\n")}\n`, "utf8");
            await buildGraph(repo, { force: true });
            const mixedSeenCache = Object.assign(new Map(), { _deferDiskWrite: true });
            const mixedSeenSid = `tail2-mixed-seen-${process.pid}`;
            const mixedTight = await runCliCaptured(["batch", "read src/big.js src/medium.js --max-bytes 1100"], repo, {
                sessionId: mixedSeenSid,
                sessionCache: mixedSeenCache,
            });
            assert.equal(mixedTight.exitCode, 0, mixedTight.stderr);
            assert.match(mixedTight.stdout, /medVal_18 = 18;/);
            const medRepeat = await runCliCaptured(["batch", "read src/medium.js:L1-L18"], repo, {
                sessionId: mixedSeenSid,
                sessionCache: mixedSeenCache,
            });
            assert.equal(medRepeat.exitCode, 0, medRepeat.stderr);
            assert.match(medRepeat.stdout, /\[seen: src\/medium\.js:L1-L18; --full\]/);

            // 9. Audit #5: Coalesced spans in a mixed read preserve original argument order ([small, big, notes]).
            writeFileSync(join(repo, "notes.txt"), "note line 1\nnote line 2\n", "utf8");
            const coalescedOrder = await runCliCaptured(
                ["batch", "read src/small.js:L1-L2 src/small.js:L2-L3 src/big.js notes.txt"],
                repo,
                {
                    sessionId: `tail2-order-${process.pid}`,
                    sessionCache: Object.assign(new Map(), { _deferDiskWrite: true }),
                },
            );
            assert.equal(coalescedOrder.exitCode, 0, coalescedOrder.stderr);
            const posSmall = coalescedOrder.stdout.indexOf("src/small.js:L1-L3");
            const posBig = coalescedOrder.stdout.indexOf("src/big.js (");
            const posNotes = coalescedOrder.stdout.indexOf("notes.txt:L1-L2");
            assert.ok(
                posSmall >= 0 && posBig > posSmall && posNotes > posBig,
                `wrong order:\n${coalescedOrder.stdout}`,
            );
        } finally {
            rmSync(repo, { recursive: true, force: true });
        }
    });
});
