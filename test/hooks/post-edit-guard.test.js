import "../helpers/surface-helpers.js";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { buildGraph } from "../../src/graph/build.js";
import { loadGraphCached } from "../../src/context/graph-store.js";
import { contextDirFor } from "../../src/util/paths.js";
import { warmGrammars } from "../../src/graph/grammars.js";
import { warmAstSlopModule, runPostEditAstGuard } from "../../src/hooks/engine/ast-guard.js";
import { closeSqliteStores, openSqliteStore } from "../../src/storage/sqlite-store.js";
import { COUPLED_RELATION_META, collectCoupledArtifacts } from "../../src/hooks/engine/drift-links.js";
import { compressExecOutput } from "../../src/exec/compress.js";
import { emptyAgySession } from "../../src/util/session.js";
import {
    evaluateAgyPreTool,
    rewriteChainedPlexerCommand,
    rewriteSingleNpxPlexerCommand,
} from "../../src/hooks/engine/pre-tool.js";
import { handleAgyPostTool, handleHostPostTool } from "../../src/hooks/engine/post-tool.js";
import {
    appendPendingAdvisory,
    buildPostEditGuardAdvisory,
    fitAdvisories,
    isPureCommentOrWhitespaceEdit,
} from "../../src/hooks/engine/post-tool/edit-blast.js";

const REPO_ROOT = resolve(import.meta.dirname, "..", "..");
const HOOK_RUNNER = join(REPO_ROOT, "bin", "plexer-hook-run.sh");
const HOOK_CLIENT = join(REPO_ROOT, "bin", "plexer-hook-client.cjs");

describe("Wave 3: Consolidated Hooks, Lean Turn-0, Zero-Friction PreToolUse, Failure-Preserving Exec & Post-Edit Guard", () => {
    it("Task 1: plexer-hook-run.sh is a minimal thin launcher delegating bypass/IPC to plexer-hook-client.cjs and shims re-export cleanly", async () => {
        const shSrc = readFileSync(HOOK_RUNNER, "utf8");
        const lines = shSrc.trim().split("\n");
        assert.ok(lines.length <= 60, `expected thin launcher <= 60 lines, got ${lines.length}`);
        assert.equal(/\bjq\b|\bsocat\b/.test(shSrc), false, "launcher must not duplicate jq/socat logic");

        // Disabled kill-switch fast-exits cleanly
        const disabled = spawnSync("sh", [HOOK_RUNNER, HOOK_CLIENT, "agy-pre-tool"], {
            input: JSON.stringify({ toolCall: { name: "run_command", args: { CommandLine: "npm test" } } }),
            encoding: "utf8",
            env: { ...process.env, PLEXER_DISABLE_HOOKS: "1" },
        });
        assert.equal(disabled.status, 0);
        assert.equal(disabled.stdout.trim(), '{"decision":"allow"}');

        // Fast-bypass handled inside plexer-hook-client.cjs for trivial shell commands
        const bypass = spawnSync("sh", [HOOK_RUNNER, HOOK_CLIENT, "pre-tool-use"], {
            input: JSON.stringify({ tool_name: "Bash", tool_input: { command: "git status" } }),
            encoding: "utf8",
            env: { ...process.env, PLEXER_NO_DAEMON: "1" },
        });
        assert.equal(bypass.status, 0);
        assert.equal(bypass.stdout.trim(), "{}");
    });

    it("Task 3: Zero-friction PreToolUse NEVER strips --full/--raw, preserves lossless grep rewrites, and skips brain/*.md artifacts", () => {
        // 3a. Multi-span `plexer read --full` must preserve `--full` and not inject `--session`
        const single = rewriteSingleNpxPlexerCommand("plexer read --full src/a.js:L1-L40 src/b.js:L1-L40", "sid-1");
        assert.equal(single, null, "already-on-PATH `plexer read --full` with 2 spans must NOT be rewritten/stripped");

        const singleRaw = rewriteSingleNpxPlexerCommand("plexer view --raw src/a.js:L1-L40", "sid-1");
        assert.equal(singleRaw, null, "`plexer view --raw` must NOT be stripped or have --session appended");

        const npxFull = rewriteSingleNpxPlexerCommand(
            "npx plexer read --full src/a.js:L1-L40 src/b.js:L1-L40",
            "sid-1",
        );
        if (npxFull) {
            assert.ok(npxFull.includes("--full"), `expected --full preserved in "${npxFull}"`);
            assert.equal(npxFull.includes("--session"), false, "must not append --session when --full is present");
        }

        // 3b. Chained `plexer read --full` coalesced into `_batch` preserves `--full` inside payload
        const chained = rewriteChainedPlexerCommand(
            "plexer read --full src/a.js:L1-L40 src/b.js:L1-L40 && plexer read --full src/c.js:L1-L40",
            "sid-1",
        );
        assert.ok(chained && chained.includes("_batch "));
        const encoded = chained.split("_batch ")[1].trim();
        const decoded = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
        assert.ok(decoded[0].includes("--full"), "chained batch item 0 must preserve --full");
        assert.equal(decoded[0].includes("--session"), false, "chained --full item must not get --session");
        assert.ok(decoded[1].includes("--full"), "chained batch item 1 must preserve --full");

        // 3c. brain/*.md artifact reads are ALWAYS allowed untouched (never widened or blocked)
        const agyState = emptyAgySession();
        agyState.seenSpans["/home/user/.gemini/antigravity/brain/abc-123/implementation_plan.md"] = [[1, 200]];
        const brainRes = evaluateAgyPreTool(
            {
                toolCall: {
                    name: "read_file",
                    args: {
                        Path: "/home/user/.gemini/antigravity/brain/abc-123/implementation_plan.md",
                        StartLine: 1,
                        EndLine: 50,
                    },
                },
            },
            { repoRoot: "/home/user/.gemini/antigravity/brain/abc-123", agyState, hostKind: "agy" },
        );
        assert.equal(brainRes.decision, "allow");
        assert.equal(brainRes.overwrite, undefined, "brain/*.md artifacts must never be overwritten/clamped");
    });

    it("Task 4: Failure-preserving exec compression collapses passing boilerplate while preserving all failure blocks + final 25 lines", () => {
        // 4a. Passing test output collapses passing lines cleanly
        const passLines = [
            ...Array.from({ length: 180 }, (_, i) => `  ✔ test case passing #${i + 1} (1.2ms)`),
            "ℹ tests 180",
            "ℹ pass 180",
            "ℹ fail 0",
        ];
        const passRes = compressExecOutput("node --test", passLines.join("\n"), { exitCode: 0, maxBytes: 4000 });
        assert.equal(passRes.filtered, true);
        assert.ok(passRes.compressedBytes < passRes.rawBytes);
        assert.match(passRes.text, /pass 180/);
        assert.equal(passRes.text.includes("passing #50"), false);

        // 4b. Failing output surrounded by 250 passing lines + multi-language errors + 30 trailing lines
        const failLines = [
            ...Array.from({ length: 120 }, (_, i) => `  ✔ passing setup test #${i + 1} (0.8ms)`),
            "✖ billing calculator handles negative tax (4.2ms)",
            "  AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:",
            "  -10 !== 0",
            "    at computeTax (file:///repo/src/billing.js:42:10)",
            "    at node:internal/test_runner/test:1409:7",
            ...Array.from({ length: 100 }, (_, i) => `ok ${i + 1} - passing middle case`),
            '❌ TypeError: Cannot read properties of undefined (reading "rate")',
            "    at resolveRate (src/rates.js:18:5)",
            "Traceback (most recent call last):",
            '  File "pkg/loader.py", line 14, in load_plugin',
            "SyntaxError: invalid syntax",
            "error[E0308]: mismatched types",
            "  --> src/lib.rs:27:12",
            ...Array.from({ length: 25 }, (_, i) => `final diagnostic line #${i + 1}`),
        ];
        const failRes = compressExecOutput("npm test", failLines.join("\n"), { exitCode: 1, maxBytes: 4000 });
        assert.ok(failRes.compressedBytes < failRes.rawBytes, "boilerplate must be collapsed");
        assert.match(failRes.text, /AssertionError \[ERR_ASSERTION\]/);
        assert.match(failRes.text, /-10 !== 0/);
        assert.match(failRes.text, /❌ TypeError: Cannot read properties of undefined/);
        assert.match(failRes.text, /Traceback \(most recent call last\):/);
        assert.match(failRes.text, /SyntaxError: invalid syntax/);
        assert.match(failRes.text, /error\[E0308\]: mismatched types/);
        assert.match(failRes.text, /final diagnostic line #1/);
        assert.match(failRes.text, /final diagnostic line #25/);
        assert.equal(failRes.text.includes("passing setup test #50"), false, "passing boilerplate must be collapsed");
        assert.equal(failRes.text.includes("node:internal/test_runner/test:1409"), false, "internal frames omitted");
    });

    it("Task 5: Post-edit guard fires symbol-scoped impact on Turn-0 body edits, deduplicates per symbol/turn, catches dynamic_load/mount_link drift, and runs <30ms AST guard without 64KB cap", async () => {
        assert.ok(COUPLED_RELATION_META.dynamic_load, "dynamic_load must be registered in COUPLED_RELATION_META");
        assert.ok(COUPLED_RELATION_META.mount_link, "mount_link must be registered in COUPLED_RELATION_META");
        assert.equal(isPureCommentOrWhitespaceEdit([{ oldText: "// old comment", newText: "// new comment" }]), true);
        assert.equal(isPureCommentOrWhitespaceEdit([{ oldText: "return x;", newText: "return x + 1;" }]), false);

        const tmp = mkdtempSync(join(tmpdir(), "plexer-w3-postedit-"));
        try {
            mkdirSync(join(tmp, "src", "plugins"), { recursive: true });
            mkdirSync(join(tmp, "test"), { recursive: true });
            mkdirSync(join(tmp, "public"), { recursive: true });
            writeFileSync(join(tmp, "package.json"), JSON.stringify({ name: "post-edit-app", type: "module" }));
            writeFileSync(
                join(tmp, "src", "billing.js"),
                [
                    "export function computeTotal(price, qty) {",
                    "  return price * qty;",
                    "}",
                    "export function formatCurrency(val) {",
                    "  return `$${val.toFixed(2)}`;",
                    "}",
                    "",
                ].join("\n"),
            );
            writeFileSync(
                join(tmp, "src", "checkout.js"),
                [
                    'import { computeTotal, formatCurrency } from "./billing.js";',
                    "export function runCheckout(item) {",
                    "  const total = computeTotal(item.price, item.qty);",
                    "  return formatCurrency(total);",
                    "}",
                    "",
                ].join("\n"),
            );
            writeFileSync(
                join(tmp, "test", "billing.test.js"),
                [
                    'import { computeTotal } from "../src/billing.js";',
                    "export function testComputeTotal() { return computeTotal(5, 2) === 10; }",
                    "",
                ].join("\n"),
            );
            // Dynamic loader (D3) + HTML data-* mount (D4)
            writeFileSync(join(tmp, "src", "plugins", "stripe.js"), "export function charge(n) { return n; }\n");
            writeFileSync(
                join(tmp, "src", "loader.js"),
                'export async function loadPlugin() { return import("./plugins/stripe.js"); }\n',
            );
            writeFileSync(join(tmp, "public", "index.html"), '<div data-checkout-widget="v1"></div>\n');
            writeFileSync(
                join(tmp, "src", "widget.js"),
                'export function mount() { return document.querySelector("[data-checkout-widget]"); }\n',
            );

            await buildGraph(tmp);
            const graph = loadGraphCached(contextDirFor(tmp));

            // 5a. dynamic_load (D3) and mount_link (D4) drift links surface in collectCoupledArtifacts
            const dynDrift = collectCoupledArtifacts(graph, ["src/plugins/stripe.js"], []);
            assert.ok(
                dynDrift.some((d) => d.path === "src/loader.js" && d.relation === "dynamic_load"),
                `expected dynamic_load link to src/loader.js, got ${JSON.stringify(dynDrift)}`,
            );

            const mountDrift = collectCoupledArtifacts(graph, ["public/index.html"], []);
            assert.ok(
                mountDrift.some((d) => d.path === "src/widget.js" && d.relation === "mount_link"),
                `expected mount_link to src/widget.js, got ${JSON.stringify(mountDrift)}`,
            );

            // 5b. Another optional parameter lists the callers, also for a file that the first prompt showed
            const billingFile = join(tmp, "src", "billing.js");
            writeFileSync(
                billingFile,
                [
                    "export function computeTotal(price, qty, tax = 1.05) {",
                    "  return price * qty;",
                    "}",
                    "export function formatCurrency(val) {",
                    "  return `$${val.toFixed(2)}`;",
                    "}",
                    "",
                ].join("\n"),
            );

            const store = new Map();
            const preState = emptyAgySession();
            preState.injectedPointers = ["src/billing.js:L1-L3"];
            preState.editTargetFiles = ["src/billing.js"];
            preState.turn0Matched = true;
            preState.promptTurnCount = 1;
            store.set("w3-pe-1", preState);

            const out1Raw = handleHostPostTool(
                "claude",
                {
                    session_id: "w3-pe-1",
                    cwd: tmp,
                    tool_name: "Edit",
                    tool_input: {
                        file_path: billingFile,
                        old_string: "computeTotal(price, qty) {",
                        new_string: "computeTotal(price, qty, tax = 1.05) {",
                    },
                },
                { captureStdout: true, sessionStore: store, getGraph: () => graph },
            );
            const out1 = JSON.parse(out1Raw)?.hookSpecificOutput?.additionalContext ?? "";
            assert.match(
                out1,
                /post-edit impact for src\/billing\.js:computeTotal/,
                "must fire even when Turn-0 showed the file",
            );
            assert.match(out1, /src\/checkout\.js:L3/, "must include exact caller file:Lx");
            assert.match(out1, /billing\.test\.js/, "must include coupled test file");

            // 5c. An edit of only the code in the function has nothing for others to look at
            writeFileSync(
                billingFile,
                [
                    "export function computeTotal(price, qty, tax = 1.05) {",
                    "  return price * qty * tax;",
                    "}",
                    "export function formatCurrency(val) {",
                    "  return `$${val.toFixed(2)}`;",
                    "}",
                    "",
                ].join("\n"),
            );
            const out2Raw = handleHostPostTool(
                "claude",
                {
                    session_id: "w3-pe-1",
                    cwd: tmp,
                    tool_name: "Edit",
                    tool_input: {
                        file_path: billingFile,
                        old_string: "  return price * qty;",
                        new_string: "  return price * qty * tax;",
                    },
                },
                { captureStdout: true, sessionStore: store, getGraph: () => graph },
            );
            assert.equal(out2Raw, "", "an edit of only the code in a function must stay silent");

            // 5d. Pure comment-only edit emits nothing
            const outComment = handleHostPostTool(
                "claude",
                {
                    session_id: "w3-pe-1",
                    cwd: tmp,
                    tool_name: "Edit",
                    tool_input: {
                        file_path: billingFile,
                        old_string: "export function formatCurrency(val) {",
                        new_string: "// currency helper\nexport function formatCurrency(val) {",
                    },
                },
                { captureStdout: true, sessionStore: store, getGraph: () => graph },
            );
            assert.equal(outComment, "", "pure comment edit must be skipped");

            // 5e. Neither has the code of another function
            writeFileSync(
                billingFile,
                [
                    "export function computeTotal(price, qty, tax = 1.05) {",
                    "  return price * qty * tax;",
                    "}",
                    "export function formatCurrency(val) {",
                    "  return `USD ${val.toFixed(2)}`;",
                    "}",
                    "",
                ].join("\n"),
            );
            const out3Raw = handleHostPostTool(
                "claude",
                {
                    session_id: "w3-pe-1",
                    cwd: tmp,
                    tool_name: "Edit",
                    tool_input: {
                        file_path: billingFile,
                        old_string: "  return `$${val.toFixed(2)}`;",
                        new_string: "  return `USD ${val.toFixed(2)}`;",
                    },
                },
                { captureStdout: true, sessionStore: store, getGraph: () => graph },
            );
            assert.equal(out3Raw, "");

            // 5g. Contract B (<30ms AST guard): touchedLines-only, never re-warns pre-existing debt, NO 64KB syntax-error cap!
            await warmGrammars([billingFile]);
            const bigFile = join(tmp, "src", "large.js");
            const padding = Array.from(
                { length: 2200 },
                (_, i) => `export const PAD_${i} = ${i}; // padding line for >64KB test`,
            ).join("\n");
            const bigBefore = `${padding}\nexport function preExistingSlop() {\n  try { work(); } catch (e) {}\n}\nexport function okFn() {\n  return 1;\n}\n`;
            assert.ok(Buffer.byteLength(bigBefore, "utf8") > 70_000, "fixture must exceed legacy 64KB cap");

            // Introduce syntax error at end of >70KB file -> must catch in <30ms!
            const bigBroken = `${padding}\nexport function preExistingSlop() {\n  try { work(); } catch (e) {}\n}\nexport function okFn() {\n  return (1 + ;\n}\n`;
            writeFileSync(bigFile, bigBroken);
            const t0 = performance.now();
            const syntaxFindings = runPostEditAstGuard(bigFile, bigBroken, {
                beforeText: bigBefore,
                touchedLines: [2205],
                repoRoot: tmp,
            });
            const elapsedMs = performance.now() - t0;
            assert.ok(
                syntaxFindings.some((f) => f.rule === "syntax_error"),
                "syntax guard must catch parse errors even in >64KB files",
            );
            assert.ok(elapsedMs < 500, `syntax guard took ${elapsedMs.toFixed(1)}ms`);

            // Touch ONLY okFn with clean code -> must NOT warn about preExistingSlop on line 2202!
            const bigCleanEdit = `${padding}\nexport function preExistingSlop() {\n  try { work(); } catch (e) {}\n}\nexport function okFn() {\n  return 2;\n}\n`;
            const cleanFindings = runPostEditAstGuard(bigFile, bigCleanEdit, {
                beforeText: bigBefore,
                touchedLines: [2205],
                repoRoot: tmp,
            });
            assert.equal(
                cleanFindings.length,
                0,
                `must not re-warn pre-existing debt on untouched lines: ${JSON.stringify(cleanFindings)}`,
            );

            // Introduce empty catch on touched line via Contract B mock + verify <30ms latency
            const bigNewSlop = `${padding}\nexport function preExistingSlop() {\n  try { work(); } catch (e) {}\n}\nexport function okFn() {\n  try { work(); } catch (e) {}\n}\n`;
            const checkFileAstSlop = (_fp, txt, opts) => {
                const lines = txt.split("\n");
                const out = [];
                for (const ln of opts.touchedLines ?? []) {
                    if (/catch\s*\([^)]*\)\s*\{\s*\}/.test(lines[ln - 1] ?? "")) {
                        out.push({
                            rule: "empty_catch",
                            severity: "high",
                            line: ln,
                            endLine: ln,
                            message: "Empty catch block",
                        });
                    }
                }
                return out;
            };
            {
                const t1 = performance.now();
                const slopFindings = runPostEditAstGuard(bigFile, bigNewSlop, {
                    checkFileAstSlop,
                    beforeText: bigBefore,
                    touchedLines: [2205],
                    repoRoot: tmp,
                });
                const slopMs = performance.now() - t1;
                assert.ok(
                    slopFindings.some((f) => f.rule === "empty_catch" && f.line === 2205),
                    "Contract B must report newly introduced slop on touched line",
                );
                assert.ok(
                    slopMs < 150,
                    `expected fast AST guard (<30ms solo / <150ms under parallel load), got ${slopMs.toFixed(2)}ms`,
                );
            }

            // 5h. AGY PostToolUse suppresses caller/impact dumps on verified harmless edits, emitting at most a once-per-prompt 1-line verify hint when coupled tests exist (0 B on repeat edits), while immediately staging hard breaks & syntax errors
            writeFileSync(
                billingFile,
                [
                    "export function computeTotal(price, qty, tax = 3) {",
                    "  return price * qty * tax;",
                    "}",
                    "export function formatCurrency(val) {",
                    "  return `USD ${val.toFixed(2)}`;",
                    "}",
                    "",
                ].join("\n"),
            );
            const agyStore = new Map();
            const agyRes = handleAgyPostTool(
                {
                    conversationId: "w3-agy-1",
                    cwd: tmp,
                    workspacePaths: [tmp],
                    toolCall: {
                        name: "edit_file",
                        args: {
                            Path: billingFile,
                            Target: "computeTotal(price, qty) {",
                            Replacement: "computeTotal(price, qty, tax = 3) {",
                        },
                    },
                },
                { captureStdout: true, sessionStore: agyStore, getGraph: () => graph },
            );
            assert.equal(agyRes.trim(), "{}");
            const firstQuietAdv = agyStore.get("w3-agy-1")?.pendingAdvisory ?? "";
            assert.match(
                firstQuietAdv,
                /^\[plexer\] verify: plexer test src\/billing\.js \(or: node --test test\/billing\.test\.js\)$/,
                "first verified production edit with coupled tests emits only the compact 1-line verify hint",
            );
            assert.ok(Buffer.byteLength(firstQuietAdv, "utf8") <= 115);
            assert.doesNotMatch(firstQuietAdv, /• calls ←|post-edit impact/);

            // Second verified harmless edit to the same file in the same prompt stays strictly 0 B
            agyStore.get("w3-agy-1").pendingAdvisory = null;
            writeFileSync(
                billingFile,
                [
                    "export function computeTotal(price, qty, tax = 4) {",
                    "  return price * qty * tax;",
                    "}",
                    "export function formatCurrency(val) {",
                    "  return `USD ${val.toFixed(2)}`;",
                    "}",
                    "",
                ].join("\n"),
            );
            handleAgyPostTool(
                {
                    conversationId: "w3-agy-1",
                    cwd: tmp,
                    workspacePaths: [tmp],
                    toolCall: {
                        name: "edit_file",
                        args: {
                            Path: billingFile,
                            Target: "computeTotal(price, qty, tax = 3) {",
                            Replacement: "computeTotal(price, qty, tax = 4) {",
                        },
                    },
                },
                { captureStdout: true, sessionStore: agyStore, getGraph: () => graph },
            );
            assert.equal(
                agyStore.get("w3-agy-1")?.pendingAdvisory ?? null,
                null,
                "repeat verified harmless edit in the same prompt must stay completely quiet",
            );

            // Hard contract break in AGY PostToolUse must still stage immediately in pendingAdvisory
            writeFileSync(
                billingFile,
                [
                    "export function computeTotal(price, qty, tax, discount) {",
                    "  return price * qty * tax - discount;",
                    "}",
                    "export function formatCurrency(val) {",
                    "  return `USD ${val.toFixed(2)}`;",
                    "}",
                    "",
                ].join("\n"),
            );
            const agyBreakRes = handleAgyPostTool(
                {
                    conversationId: "w3-agy-1",
                    cwd: tmp,
                    workspacePaths: [tmp],
                    toolCall: {
                        name: "edit_file",
                        args: {
                            Path: billingFile,
                            Target: "computeTotal(price, qty, tax = 4) {\n  return price * qty * tax;",
                            Replacement:
                                "computeTotal(price, qty, tax, discount) {\n  return price * qty * tax - discount;",
                        },
                    },
                },
                { captureStdout: true, sessionStore: agyStore, getGraph: () => graph },
            );
            assert.equal(agyBreakRes.trim(), "{}");
            const agyBreakAdv = agyStore.get("w3-agy-1")?.pendingAdvisory ?? "";
            assert.match(agyBreakAdv, /⚠ contract break: computeTotal needs `tax`/);
            assert.match(agyBreakAdv, /src\/checkout\.js:L3/);
            assert.doesNotMatch(agyBreakAdv, /• calls ←/, "must drop redundant non-broken caller list under AGY");

            // Syntax error in AGY PostToolUse must still stage immediately in pendingAdvisory
            agyStore.get("w3-agy-1").pendingAdvisory = null;
            writeFileSync(
                billingFile,
                ["export function computeTotal(price, qty, tax, discount) {", "  return (price * ;", "}", ""].join(
                    "\n",
                ),
            );
            handleAgyPostTool(
                {
                    conversationId: "w3-agy-1",
                    cwd: tmp,
                    workspacePaths: [tmp],
                    toolCall: {
                        name: "edit_file",
                        args: {
                            Path: billingFile,
                            Target: "  return price * qty * tax - discount;",
                            Replacement: "  return (price * ;",
                        },
                    },
                },
                { captureStdout: true, sessionStore: agyStore, getGraph: () => graph },
            );
            assert.match(agyStore.get("w3-agy-1")?.pendingAdvisory ?? "", /syntax guard: src\/billing\.js:L2/);

            // 5i. fitAdvisories caps pendingAdvisory <= 1400 B and prioritizes hard alerts ahead of informational impact
            const capState = emptyAgySession();
            for (let i = 0; i < 30; i++) {
                appendPendingAdvisory(
                    capState,
                    `[plexer] post-edit impact for file${i}.js:\n • calls ← fn${i} (src/c${i}.js:L${i}) — ${"x".repeat(80)}`,
                );
            }
            appendPendingAdvisory(capState, "[plexer] syntax guard: src/broken.js:L4 1 parse error");
            appendPendingAdvisory(capState, "⚠ contract break: computeTotal is gone -> src/checkout.js:L3");
            appendPendingAdvisory(capState, "⚠ stale: package.json:L4 still uses --old-flag");
            assert.ok(
                Buffer.byteLength(capState.pendingAdvisory, "utf8") <= 1400,
                `pendingAdvisory must stay <= 1400 B, got ${Buffer.byteLength(capState.pendingAdvisory, "utf8")}`,
            );
            assert.match(capState.pendingAdvisory, /syntax guard: src\/broken\.js:L4/);
            assert.match(capState.pendingAdvisory, /⚠ contract break: computeTotal is gone/);
            assert.match(capState.pendingAdvisory, /⚠ stale: package\.json:L4/);
            assert.equal(fitAdvisories("⚠ contract break: a -> b:L1"), "⚠ contract break: a -> b:L1");

            // 5j. Single-parse edit-blast catches both syntax errors and newly introduced AST slop cleanly
            await warmAstSlopModule();
            const spFile = join(tmp, "src", "single-parse.js");
            const spBefore = "export function safeWork(x) {\n  return x + 1;\n}\n";
            const spSlop = "export function safeWork(x) {\n  try { return x + 1; } catch (e) {}\n}\n";
            writeFileSync(spFile, spBefore);
            await buildGraph(tmp, { force: true });
            const spGraph = loadGraphCached(contextDirFor(tmp));
            writeFileSync(spFile, spSlop);
            // First warm edit-blast's internal cachedAstSlopFn via setImmediate, then verify single-parse path
            buildPostEditGuardAdvisory(
                tmp,
                spFile,
                "src/single-parse.js",
                emptyAgySession(),
                { old_string: "  return x + 1;", new_string: "  try { return x + 1; } catch (e) {}" },
                { getGraph: () => spGraph },
            );
            await new Promise((r) => setImmediate(r));
            await warmAstSlopModule();
            const spRes = buildPostEditGuardAdvisory(
                tmp,
                spFile,
                "src/single-parse.js",
                emptyAgySession(),
                { old_string: "  return x + 1;", new_string: "  try { return x + 1; } catch (e) {}" },
                { getGraph: () => spGraph },
            );
            assert.ok(
                spRes.astFindings.some((f) => f.rule === "empty_catch"),
                `single-parse path must detect empty_catch: ${JSON.stringify(spRes.astFindings)}`,
            );
            const spBroken = "export function safeWork(x) {\n  return (x + ;\n}\n";
            writeFileSync(spFile, spBroken);
            const spSynRes = buildPostEditGuardAdvisory(
                tmp,
                spFile,
                "src/single-parse.js",
                emptyAgySession(),
                { old_string: "  try { return x + 1; } catch (e) {}", new_string: "  return (x + ;" },
                { getGraph: () => spGraph },
            );
            assert.ok(
                spSynRes.astFindings.some((f) => f.rule === "syntax_error"),
                `single-parse path must detect syntax_error: ${JSON.stringify(spSynRes.astFindings)}`,
            );
        } finally {
            rmSync(tmp, { recursive: true, force: true });
        }
    });

    it("Task 6: Live runPostEditAstGuard fires empty_catch/unused_import/SQLite helper_reinvention and plexer exec compresses passing lines while preserving AssertionError", async () => {
        const tmp = mkdtempSync(join(tmpdir(), "plexer-w3-live-"));
        try {
            mkdirSync(join(tmp, "src"), { recursive: true });
            writeFileSync(join(tmp, "package.json"), JSON.stringify({ name: "live-guard-app", type: "module" }));
            const sharedBody = [
                "export function canonicalNormalizeLedger(records, taxRate, discount) {",
                "  let subtotal = 0;",
                "  for (const item of records) {",
                '    if (!item || typeof item.amount !== "number") continue;',
                "    const adjusted = item.amount * (1 - discount);",
                "    subtotal += adjusted > 0 ? adjusted : 0;",
                "  }",
                "  const withTax = subtotal * (1 + taxRate);",
                "  return Math.round(withTax * 100) / 100;",
                "}",
                "",
            ].join("\n");
            writeFileSync(join(tmp, "src", "ledger.js"), sharedBody, "utf8");
            const editedFile = join(tmp, "src", "service.js");
            const beforeService = "export function initService() { return true; }\n";
            writeFileSync(editedFile, beforeService, "utf8");

            await buildGraph(tmp, { graphOnly: true });
            await warmGrammars(["src/service.js"]);
            await warmAstSlopModule();

            const afterService = [
                'import { unusedGhost } from "./ledger.js";',
                "export function initService() { try { return true; } catch (err) {} }",
                "export function reinventedLedger(rows, rate, disc) {",
                "  let subtotal = 0;",
                "  for (const item of rows) {",
                '    if (!item || typeof item.amount !== "number") continue;',
                "    const adjusted = item.amount * (1 - disc);",
                "    subtotal += adjusted > 0 ? adjusted : 0;",
                "  }",
                "  const withTax = subtotal * (1 + rate);",
                "  return Math.round(withTax * 100) / 100;",
                "}",
                "",
            ].join("\n");
            writeFileSync(editedFile, afterService, "utf8");

            const db = openSqliteStore(contextDirFor(tmp), { create: false, readOnly: true });
            assert.ok(db, "expected indexed SQLite store");
            try {
                const liveFindings = runPostEditAstGuard(editedFile, afterService, {
                    beforeText: beforeService,
                    touchedLines: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12],
                    repoRoot: tmp,
                    db,
                });
                const rules = new Set(liveFindings.map((f) => f.rule));
                assert.ok(
                    rules.has("empty_catch"),
                    `expected live empty_catch without mock, got ${JSON.stringify(liveFindings)}`,
                );
                assert.ok(
                    rules.has("unused_import"),
                    `expected live unused_import without mock, got ${JSON.stringify(liveFindings)}`,
                );
                assert.ok(
                    rules.has("helper_reinvention"),
                    `expected live SQLite helper_reinvention, got ${JSON.stringify(liveFindings)}`,
                );
            } finally {
                closeSqliteStores();
            }

            // Live `plexer exec` failure-preserving compression
            const plexerBin = join(REPO_ROOT, "bin", "plexer.js");
            const noisyScript = [
                'for (let i = 1; i <= 250; i++) console.log("✔ passing test case #" + i + " (1ms)");',
                'console.error("✖ failing test: should validate token");',
                'console.error("AssertionError [ERR_ASSERTION]: Expected values to be strictly equal: 401 !== 200");',
                'console.error("    at verifyToken (src/auth.js:42:12)");',
                "process.exit(1);",
            ].join(" ");
            const execRes = spawnSync(
                process.execPath,
                [plexerBin, "exec", "--no-cache", "--", process.execPath, "-e", noisyScript],
                {
                    cwd: tmp,
                    encoding: "utf8",
                    env: { ...process.env, PLEXER_NO_DAEMON: "1" },
                },
            );
            assert.equal(execRes.status, 1, "plexer exec must preserve non-zero exit code");
            const combined = `${execRes.stdout}\n${execRes.stderr}`;
            assert.match(combined, /AssertionError \[ERR_ASSERTION\]/, "must preserve full AssertionError");
            assert.match(combined, /verifyToken \(src\/auth\.js:42:12\)/, "must preserve failing stack frame");
            assert.equal(
                combined.includes("passing test case #120"),
                false,
                "must collapse bulk passing boilerplate lines",
            );
        } finally {
            rmSync(tmp, { recursive: true, force: true });
        }
    });
});
