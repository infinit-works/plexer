import "../helpers/surface-helpers.js";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";
import { linkTestsForGraph } from "../../src/context/test-links.js";
import { findParallelSiblingImpls } from "../../src/graph/about.js";
import { buildGraph } from "../../src/graph/build.js";
import { explore } from "../../src/graph/explore.js";
import { loadGraphCached } from "../../src/context/graph-store.js";
import { handleAgyPreInvocation } from "../../src/hooks/engine/agy-prompt.js";
import { handleTurn0Hook } from "../../src/hooks/engine/prompt.js";
import {
    handleAgyPostTool,
    handleAgyStop,
    handleHostPostTool,
    handleHostStopHook,
} from "../../src/hooks/engine/post-tool.js";
import { promptHint } from "../../src/hooks/prompt/hint.js";
import { antigravityPluginRules } from "../../src/hosts/instructions.js";
import { closeSqliteStores } from "../../src/storage/sqlite-store.js";
import { runImpactTests } from "../../src/test-runner/impact-test.js";
import { contextDirFor } from "../../src/util/paths.js";

const REPO_ROOT = resolve(import.meta.dirname, "..", "..");

function withTempRepo(prefix, fn) {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    return Promise.resolve()
        .then(() => fn(dir))
        .finally(() => {
            closeSqliteStores();
            rmSync(dir, { recursive: true, force: true });
        });
}

function writeFiller(repo, count = 18) {
    mkdirSync(join(repo, "src", "filler"), { recursive: true });
    for (let i = 0; i < count; i++) {
        writeFileSync(
            join(repo, "src", "filler", `util_${i}.js`),
            [
                `export function utilAlpha${i}(x) { return x + ${i}; }`,
                `export function utilBeta${i}(x) { return x * ${i}; }`,
                `export function utilGamma${i}(x) { return x - ${i}; }`,
            ].join("\n") + "\n",
            "utf8",
        );
    }
}

describe("Wave 8 Track 8A: Shell Compression, Inline Rust Tests, Candidate Fallback, Siblings & Stop Gate", () => {
    it("Deliverable 1: keeps rules/AGENTS.md <= 11 lines, <= 720B, synced, routing noisy git/build/lint via plexer exec", () => {
        const agents = readFileSync(join(REPO_ROOT, "rules", "AGENTS.md"), "utf8");
        const lines = agents.trim().split(/\r?\n/);
        assert.ok(lines.length <= 11, `rules/AGENTS.md exceeded 11 lines: ${lines.length}`);
        assert.ok(Buffer.byteLength(agents, "utf8") <= 720, `rules/AGENTS.md exceeded 720B`);
        assert.ok(agents.includes("Replace serial reads"), "must preserve 'Replace serial reads' verbatim");
        assert.doesNotMatch(agents, /\(or:\s/i, "must never emit (or: <raw cmd>)");
        assert.match(agents, /plexer exec -- <cmd>/);
        assert.match(agents, /git log\|show\|diff/);
        assert.match(agents, /cargo clippy\|check/);
        assert.match(agents, /\btsc\b/);
        assert.equal(agents.trim(), antigravityPluginRules().trim());
    });

    it("Deliverable 2: emits 1-time >10KB raw shell nudge, tracks test targets with narrow flags, and resets on new prompt", async () => {
        await withTempRepo("plexer-w8-shell-", async (repo) => {
            mkdirSync(join(repo, "src"), { recursive: true });
            mkdirSync(join(repo, "test"), { recursive: true });
            writeFileSync(join(repo, "src", "app.js"), "export function runApp() { return 1; }\n");
            writeFileSync(join(repo, "test", "app.test.js"), "export function testApp() { return true; }\n");
            await buildGraph(repo, { graphOnly: true });

            const store = new Map();
            const opts = { captureStdout: true, sessionStore: store, envFlags: { noDaemon: true } };
            const sid = "w8-shell-sid";

            // 1. Raw >10 KB output on auto-compressible command triggers 1-time nudge (<= 140B)
            await handleAgyPostTool(
                {
                    conversationId: sid,
                    workspacePaths: [repo],
                    toolCall: {
                        name: "run_command",
                        args: { CommandLine: "cargo clippy --all-targets" },
                        output: "w".repeat(10500),
                        exitCode: 0,
                    },
                },
                opts,
            );
            const state = store.get(sid);
            assert.equal(state.rawTruncNudgeSent, true);
            const nudge = state.pendingAdvisory ?? "";
            assert.match(nudge, /Shell output exceeded 10 KB and truncated/);
            assert.ok(Buffer.byteLength(nudge, "utf8") <= 140, `nudge too long: ${Buffer.byteLength(nudge, "utf8")}B`);

            // 2. Second raw >10 KB command does NOT re-emit nudge in same prompt
            state.pendingAdvisory = null;
            await handleAgyPostTool(
                {
                    conversationId: sid,
                    workspacePaths: [repo],
                    toolCall: {
                        name: "run_command",
                        args: { CommandLine: "tsc --noEmit" },
                        output: "<truncated 12000 of 18000 bytes>",
                        exitCode: 1,
                    },
                },
                opts,
            );
            assert.equal(state.pendingAdvisory ?? "", "", "rawTruncNudgeSent must suppress repeat nudges");

            // 3. Test-target tracking records narrow vs whole-file across runners
            for (const cmd of [
                "pytest tests/test_auth.py -k test_login",
                "npx vitest run test/app.test.js -t exact",
                "cargo test -p grep-core -- --exact my_fn",
                "go test ./pkg/router -run TestMount",
                "plexer test test/app.test.js",
            ]) {
                await handleAgyPostTool(
                    {
                        conversationId: sid,
                        workspacePaths: [repo],
                        toolCall: { name: "run_command", args: { CommandLine: cmd }, output: "ok", exitCode: 0 },
                    },
                    opts,
                );
            }
            assert.equal(state.testedInPrompt.length, 5);
            assert.equal(state.testedInPrompt[0].narrow, true);
            assert.deepEqual(state.testedInPrompt[0].targets, ["tests/test_auth.py"]);
            assert.equal(state.testedInPrompt[1].narrow, true);
            assert.equal(state.testedInPrompt[2].narrow, true);
            assert.deepEqual(state.testedInPrompt[2].cargoPkgs, ["grep-core"]);
            assert.equal(state.testedInPrompt[3].narrow, true);
            assert.deepEqual(state.testedInPrompt[3].targets, ["pkg/router"]);
            assert.equal(state.testedInPrompt[4].runner, "plexer");
            assert.equal(state.testedInPrompt[4].narrow, false);
            assert.deepEqual(state.testedInPrompt[4].targets, ["test/app.test.js"]);

            // 4. New prompt on AGY resets testedInPrompt, coupledTestStopContinued, rawTruncNudgeSent
            state.coupledTestStopContinued = true;
            await handleAgyPreInvocation(
                { conversationId: sid, workspacePaths: [repo], cwd: repo, prompt: "New user prompt here" },
                opts,
            );
            assert.deepEqual(state.testedInPrompt, []);
            assert.equal(state.coupledTestStopContinued, false);
            assert.equal(state.rawTruncNudgeSent, false);

            // 5. New prompt on Claude/Codex resets too
            const hostStore = new Map();
            const hostOpts = { captureStdout: true, sessionStore: hostStore, envFlags: { noDaemon: true } };
            hostStore.set("host-s1", {
                testedInPrompt: [{ runner: "pytest", targets: ["t.py"], narrow: false }],
                coupledTestStopContinued: true,
                rawTruncNudgeSent: true,
            });
            await handleTurn0Hook("claude", { session_id: "host-s1", cwd: repo, prompt: "thanks" }, hostOpts);
            assert.deepEqual(hostStore.get("host-s1").testedInPrompt, []);
            assert.equal(hostStore.get("host-s1").coupledTestStopContinued, false);
            assert.equal(hostStore.get("host-s1").rawTruncNudgeSent, false);
        });
    });

    it("Deliverable 3: detects inline Rust #[cfg(test)] & crate tests, defaults Turn-0 Tests: to whole-file or bare plexer test", async () => {
        await withTempRepo("plexer-w8-rust-inline-", async (repo) => {
            mkdirSync(join(repo, "crates", "foo", "src"), { recursive: true });
            mkdirSync(join(repo, "crates", "foo", "tests"), { recursive: true });
            writeFileSync(join(repo, "Cargo.toml"), '[workspace]\nmembers = ["crates/foo"]\n');
            writeFileSync(join(repo, "crates", "foo", "Cargo.toml"), '[package]\nname = "foo"\nversion = "0.1.0"\n');
            writeFileSync(
                join(repo, "crates", "foo", "src", "bar.rs"),
                [
                    "pub fn compute_bar_checksum(input: u64) -> u64 {",
                    "    input.wrapping_mul(31).wrapping_add(7)",
                    "}",
                    "",
                    "#[cfg(test)]",
                    "mod tests {",
                    "    use super::*;",
                    "    #[test]",
                    "    fn checks_bar_checksum() {",
                    "        assert_eq!(compute_bar_checksum(2), 69);",
                    "    }",
                    "}",
                    "",
                ].join("\n"),
                "utf8",
            );
            writeFileSync(
                join(repo, "crates", "foo", "src", "baz.rs"),
                [
                    "pub fn hash_baz_digest(input: u64) -> u64 {",
                    "    input.wrapping_mul(17)",
                    "}",
                    "",
                    "#[cfg(test)]",
                    "mod tests {",
                    "    use super::*;",
                    "    #[test]",
                    "    fn checks_baz_digest() {",
                    "        assert_eq!(hash_baz_digest(2), 34);",
                    "    }",
                    "}",
                    "",
                ].join("\n"),
                "utf8",
            );
            writeFileSync(
                join(repo, "crates", "foo", "src", "qux.rs"),
                "pub fn render_qux_only(x: u64) -> u64 { x + 1 }\n",
                "utf8",
            );
            writeFileSync(
                join(repo, "crates", "foo", "tests", "qux_integration.rs"),
                "#[test]\nfn qux_integ_runs() { assert_eq!(1, 1); }\n",
                "utf8",
            );
            await buildGraph(repo, { graphOnly: true });
            const graph = loadGraphCached(contextDirFor(repo));
            const links = linkTestsForGraph(graph);

            const barTests = links.testsForFile("crates/foo/src/bar.rs");
            assert.ok(
                barTests.some((t) => t.testFile === "crates/foo/src/bar.rs" && t.kind === "inline_rust_test"),
                `expected inline_rust_test for bar.rs, got ${JSON.stringify(barTests)}`,
            );
            const quxTests = links.testsForFile("crates/foo/src/qux.rs");
            assert.ok(
                quxTests.some(
                    (t) => t.testFile === "crates/foo/tests/qux_integration.rs" && t.kind === "stem_companion",
                ),
                `expected crate integration companion for qux.rs, got ${JSON.stringify(quxTests)}`,
            );

            // Turn-0 single inline Rust file emits whole-file `Tests: crates/foo/src/bar.rs -> plexer test crates/foo/src/bar.rs`
            const singleHint = explore(repo, "how does compute_bar_checksum calculate its checksum?", {
                isHint: true,
                budgetBytes: 3200,
            });
            assert.match(
                singleHint.text,
                /Tests: crates\/foo\/src\/bar\.rs -> plexer test crates\/foo\/src\/bar\.rs\b/,
                `expected inline Rust Turn-0 Tests: in:\n${singleHint.text}`,
            );
            assert.doesNotMatch(singleHint.text, /Tests: .* -- /, "Turn-0 must not emit narrow single-test filter");

            // CLI explore (!isHint) STILL keeps filtered single-test filter in Test contracts:
            const cliExplore = explore(repo, "how does compute_bar_checksum calculate its checksum?", {
                budgetBytes: 6000,
            });
            assert.match(
                cliExplore.text,
                /Test contracts \(crates\/foo\/src\/bar\.rs\):[\s\S]*Run: plexer test crates\/foo\/src\/bar\.rs -- checks_bar_checksum/,
                `expected filtered Test contracts in CLI explore:\n${cliExplore.text}`,
            );

            // Multi-companion Turn-0 defaults to bare `plexer test`
            const multiHint = explore(
                repo,
                "how do compute_bar_checksum and hash_baz_digest compute wrapping checksums and digests?",
                {
                    isHint: true,
                    budgetBytes: 3200,
                },
            );
            assert.match(
                multiHint.text,
                /Tests: .*-> plexer test$/m,
                `expected bare 'plexer test' for >=2 inline Rust companions in:\n${multiHint.text}`,
            );

            // `plexer test crates/foo/src/bar.rs --dry-run` resolves runnable cargo test invocation!
            const dry = await runImpactTests(repo, { targets: ["crates/foo/src/bar.rs"], dryRun: true });
            assert.equal(dry.ok, true);
            assert.equal(dry.skipped, false);
            assert.deepEqual(dry.coupledTests, ["crates/foo/src/bar.rs"]);
            assert.match(dry.command, /cargo test -p foo --lib bar/);
        });
    });

    it("Deliverable 4: recovers cross-file split & test->prod bridge via Candidate places (<= 760B) while keeping unrelated silent", async () => {
        await withTempRepo("plexer-w8-candidate-", async (repo) => {
            writeFiller(repo, 20);
            mkdirSync(join(repo, "src", "billing"), { recursive: true });
            mkdirSync(join(repo, "test"), { recursive: true });
            writeFileSync(
                join(repo, "src", "billing", "invoice_ledger.js"),
                "export function computeInvoiceLedger(items) {\n    return items.reduce((acc, x) => acc + x, 0);\n}\n",
            );
            writeFileSync(
                join(repo, "src", "billing", "rebate_policy.js"),
                "export function applyRebatePolicy(amount) {\n    return amount * 0.9;\n}\n",
            );
            writeFileSync(
                join(repo, "test", "billing_workflow.test.js"),
                [
                    'import { computeInvoiceLedger } from "../src/billing/invoice_ledger.js";',
                    'import { applyRebatePolicy } from "../src/billing/rebate_policy.js";',
                    "export function testSeasonalCouponRebateInvoiceWorkflow() {",
                    "    const total = computeInvoiceLedger([10, 20]);",
                    "    return applyRebatePolicy(total);",
                    "}",
                    "",
                ].join("\n"),
            );
            await buildGraph(repo, { graphOnly: true });

            const state = { seenSpans: {} };
            const hit = promptHint(
                state,
                [repo],
                "why does the seasonal coupon workflow mishandle invoice ledger rebate policy totals?",
            );
            assert.ok(hit, "expected Candidate places fallback when terms span 2 prod files + test bridge");
            assert.ok(Buffer.byteLength(hit, "utf8") <= 760, `fallback > 760B: ${Buffer.byteLength(hit, "utf8")}B`);
            assert.match(hit, /invoice_ledger\.js|rebate_policy\.js/);

            // Unrelated prompts stay strictly silent
            assert.equal(promptHint(state, [repo], "how does photosynthesis work in plants"), null);
            assert.equal(promptHint(state, [repo], "how does kubernetes schedule pods onto nodes"), null);
            assert.equal(promptHint(state, [repo], "how is the weather in Paris changing this week"), null);

            // Disconnected 1-word hits across 3 unrelated files with >=2 OOV domain nouns stay silent
            mkdirSync(join(repo, "src", "net"), { recursive: true });
            writeFileSync(
                join(repo, "src", "net", "throttle.js"),
                "export function setRetryAfterHeader(ms) { return ms; }\n",
            );
            writeFileSync(
                join(repo, "src", "net", "auth.js"),
                "export function authFailedResponse() { return 401; }\n",
            );
            writeFileSync(
                join(repo, "src", "net", "params.js"),
                "export function addRouteParam(k, v) { return [k, v]; }\n",
            );
            await buildGraph(repo, { graphOnly: true });
            assert.equal(promptHint(state, [repo], "add a retry to the kafka consumer when a commit fails"), null);
        });
    });

    it("Deliverable 5: finds parallel sibling impls and renders Siblings: strip in explore, Turn-0, and post-edit within Claude 600B cap", async () => {
        await withTempRepo("plexer-w8-siblings-", async (repo) => {
            writeFiller(repo, 18);
            mkdirSync(join(repo, "src", "v4", "classic"), { recursive: true });
            mkdirSync(join(repo, "src", "v4", "mini"), { recursive: true });
            writeFileSync(
                join(repo, "src", "v4", "classic", "schemas.ts"),
                "export function parseStringSchema(val: unknown): string {\n    return String(val);\n}\n",
            );
            writeFileSync(
                join(repo, "src", "v4", "mini", "schemas.ts"),
                "export function parseStringSchema(val: unknown): string {\n    return String(val);\n}\n",
            );
            await buildGraph(repo, { graphOnly: true });
            const graph = loadGraphCached(contextDirFor(repo));
            const classicNode = graph.nodes.find(
                (n) => n.path === "src/v4/classic/schemas.ts" && n.name === "parseStringSchema",
            );
            const sibs = findParallelSiblingImpls(graph, [classicNode], { maxItems: 3 });
            assert.equal(sibs.length, 1);
            assert.equal(sibs[0].path, "src/v4/mini/schemas.ts");
            assert.equal(sibs[0].name, "parseStringSchema");

            // CLI explore renders compact Siblings: a.ts:1#fn when sibling is not already printed inline
            const ex = explore(repo, "how does classic parseStringSchema convert values", {
                in: ["src/v4/classic"],
            });
            assert.match(ex.text, /Siblings: src\/v4\/mini\/schemas\.ts:1#parseStringSchema/);

            // Post-edit on classic/schemas.ts emits unedited sibling under Claude's 600 B cap
            const store = new Map();
            const classicAbs = join(repo, "src", "v4", "classic", "schemas.ts");
            writeFileSync(
                classicAbs,
                "export function parseStringSchema(val: unknown): string {\n    return String(val).trim();\n}\n",
            );
            const claudeOut = await handleHostPostTool(
                "claude",
                {
                    session_id: "sib-claude",
                    cwd: repo,
                    tool_name: "Edit",
                    tool_input: {
                        file_path: classicAbs,
                        old_string: "    return String(val);",
                        new_string: "    return String(val).trim();",
                    },
                },
                { captureStdout: true, sessionStore: store, envFlags: { noDaemon: true } },
            );
            const claudeCtx = JSON.parse(claudeOut).hookSpecificOutput.additionalContext;
            assert.match(claudeCtx, /\[plexer\] Siblings: src\/v4\/mini\/schemas\.ts:1#parseStringSchema/);
            assert.ok(Buffer.byteLength(claudeCtx, "utf8") <= 600, `Claude advisory exceeded 600B: ${claudeCtx}`);

            // Once mini/schemas.ts is also edited in the same session, editing mini does NOT re-flag classic
            const miniAbs = join(repo, "src", "v4", "mini", "schemas.ts");
            writeFileSync(
                miniAbs,
                "export function parseStringSchema(val: unknown): string {\n    return String(val).trim();\n}\n",
            );
            const miniOut = await handleHostPostTool(
                "claude",
                {
                    session_id: "sib-claude",
                    cwd: repo,
                    tool_name: "Edit",
                    tool_input: {
                        file_path: miniAbs,
                        old_string: "    return String(val);",
                        new_string: "    return String(val).trim();",
                    },
                },
                { captureStdout: true, sessionStore: store, envFlags: { noDaemon: true } },
            );
            const miniCtx = miniOut.trim() ? (JSON.parse(miniOut)?.hookSpecificOutput?.additionalContext ?? "") : "";
            assert.doesNotMatch(miniCtx, /classic\/schemas\.ts/, "already-edited sibling must not be flagged");
        });
    });

    it("Deliverable 6: 1-time Stop coupled-test gate enforces whole-file test runs after last edit on AGY & Claude/Codex", async () => {
        await withTempRepo("plexer-w8-stop-gate-", async (repo) => {
            mkdirSync(join(repo, "src"), { recursive: true });
            mkdirSync(join(repo, "test"), { recursive: true });
            writeFileSync(join(repo, "package.json"), JSON.stringify({ name: "stop-demo", type: "module" }));
            const prodPath = join(repo, "src", "billing.js");
            writeFileSync(prodPath, "export function calcTax(n) { return n * 0.1; }\n");
            writeFileSync(
                join(repo, "test", "billing.test.js"),
                'import { calcTax } from "../src/billing.js";\nconsole.log(calcTax(10));\n',
            );
            await buildGraph(repo, { graphOnly: true });

            const store = new Map();
            const opts = { captureStdout: true, sessionStore: store, envFlags: { noDaemon: true } };
            const sid = "stop-agy-1";

            // Edit src/billing.js
            writeFileSync(prodPath, "export function calcTax(n) { return n * 0.2; }\n");
            await handleAgyPostTool(
                {
                    conversationId: sid,
                    workspacePaths: [repo],
                    toolCall: {
                        name: "edit_file",
                        args: { Path: prodPath, Target: "n * 0.1", Replacement: "n * 0.2" },
                    },
                },
                opts,
            );

            // Narrow filter run does NOT satisfy whole-file coupled-test gate
            await handleAgyPostTool(
                {
                    conversationId: sid,
                    workspacePaths: [repo],
                    toolCall: {
                        name: "run_command",
                        args: { CommandLine: "plexer test test/billing.test.js -- -t tax" },
                        output: "ok",
                        exitCode: 0,
                    },
                },
                opts,
            );

            // First Stop fires 1-time continuation
            const stop1 = JSON.parse(
                await handleAgyStop(
                    {
                        conversationId: sid,
                        workspacePaths: [repo],
                        cwd: repo,
                        fullyIdle: true,
                        terminationReason: "NO_TOOL_CALL",
                    },
                    opts,
                ),
            );
            assert.equal(stop1.decision, "continue");
            assert.equal(
                stop1.reason,
                "[plexer] Verify coupled tests before stopping: `plexer test test/billing.test.js`.",
            );
            assert.equal(store.get(sid).coupledTestStopContinued, true);

            // Second Stop is strictly allowed (1-time cap!)
            const stop2 = JSON.parse(
                await handleAgyStop(
                    {
                        conversationId: sid,
                        workspacePaths: [repo],
                        cwd: repo,
                        fullyIdle: true,
                        terminationReason: "NO_TOOL_CALL",
                    },
                    opts,
                ),
            );
            assert.equal(stop2.decision, "allow");

            // New prompt resets gate; whole-file test satisfies gate; re-edit invalidates earlier test run!
            const hostStore = new Map();
            const hostOpts = { captureStdout: true, sessionStore: hostStore, envFlags: { noDaemon: true } };
            const hsid = "stop-claude-1";
            writeFileSync(prodPath, "export function calcTax(n) { return n * 0.3; }\n");
            await handleHostPostTool(
                "claude",
                {
                    session_id: hsid,
                    turn_id: "t1",
                    cwd: repo,
                    tool_name: "Edit",
                    tool_input: { file_path: prodPath, old_string: "n * 0.2", new_string: "n * 0.3" },
                },
                hostOpts,
            );
            await handleHostPostTool(
                "claude",
                {
                    session_id: hsid,
                    turn_id: "t1",
                    cwd: repo,
                    tool_name: "Bash",
                    tool_input: { command: "plexer test test/billing.test.js" },
                    tool_response: { stdout: "ok", exitCode: 0 },
                },
                hostOpts,
            );
            const cleanStop = await handleHostStopHook(
                { session_id: hsid, turn_id: "t1", cwd: repo, stop_hook_active: false },
                hostOpts,
            );
            assert.equal(cleanStop, "", "whole-file test after edit must allow Stop");

            // Edit again after test run -> must now block once on Stop!
            writeFileSync(prodPath, "export function calcTax(n) { return n * 0.4; }\n");
            await handleHostPostTool(
                "claude",
                {
                    session_id: hsid,
                    turn_id: "t1",
                    cwd: repo,
                    tool_name: "Edit",
                    tool_input: { file_path: prodPath, old_string: "n * 0.3", new_string: "n * 0.4" },
                },
                hostOpts,
            );
            const blockStop = JSON.parse(
                await handleHostStopHook(
                    { session_id: hsid, turn_id: "t1", cwd: repo, stop_hook_active: false },
                    hostOpts,
                ),
            );
            assert.equal(blockStop.decision, "block");
            assert.equal(
                blockStop.reason,
                "[plexer] Verify coupled tests before stopping: `plexer test test/billing.test.js`.",
            );
        });
    });

    it("Deliverable 6 regression: AGY prompt + edit + Stop with zero test runs stays silent", async () => {
        await withTempRepo("plexer-w8-stop-notest-", async (repo) => {
            mkdirSync(join(repo, "src"), { recursive: true });
            mkdirSync(join(repo, "test"), { recursive: true });
            writeFileSync(join(repo, "package.json"), JSON.stringify({ name: "stop-notest", type: "module" }));
            const prodPath = join(repo, "src", "billing.js");
            writeFileSync(prodPath, "export function calcTax(n) { return n * 0.1; }\n");
            writeFileSync(
                join(repo, "test", "billing.test.js"),
                'import { calcTax } from "../src/billing.js";\nconsole.log(calcTax(10));\n',
            );
            await buildGraph(repo, { graphOnly: true });

            const store = new Map();
            const opts = { captureStdout: true, sessionStore: store, envFlags: { noDaemon: true } };
            const sid = "stop-agy-notest";

            await handleAgyPreInvocation(
                { conversationId: sid, workspacePaths: [repo], prompt: "Apply the requested edit." },
                opts,
            );
            writeFileSync(prodPath, "export function calcTax(n) { return n * 0.25; }\n");
            await handleAgyPostTool(
                {
                    conversationId: sid,
                    workspacePaths: [repo],
                    toolCall: {
                        name: "edit_file",
                        args: { Path: prodPath, Target: "n * 0.1", Replacement: "n * 0.25" },
                    },
                },
                opts,
            );
            const stop = JSON.parse(
                await handleAgyStop(
                    {
                        conversationId: sid,
                        workspacePaths: [repo],
                        cwd: repo,
                        fullyIdle: true,
                        terminationReason: "NO_TOOL_CALL",
                    },
                    opts,
                ),
            );
            assert.equal(stop.decision, "allow");
            assert.equal(store.get(sid).coupledTestStopContinued, false);
        });
    });
});
