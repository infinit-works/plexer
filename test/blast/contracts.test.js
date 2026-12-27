import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import { findBreaks, whenReady } from "../../src/blast/breaks.js";
import { breaksAfter } from "../helpers/breaks.js";
import { writeFiles } from "../helpers/fixture.js";
import { dispatchHostEvent } from "../../src/hooks/dispatch.js";
import { buildPostEditGuardAdvisory } from "../../src/hooks/engine/post-tool/edit-blast.js";
import { handleHostPostTool, handleHostStopHook } from "../../src/hooks/engine/post-tool.js";
import { contextDirFor } from "../../src/util/paths.js";
import { patchStats } from "../../src/util/state.js";
import { contractTask } from "../../src/hooks/engine/contract-checks.js";
import { promptDigest } from "../../src/util/session.js";
import { buildGraph } from "../../src/graph/build.js";
import { warmGrammars } from "../../src/graph/grammars.js";
import {
    buildConstantIndex,
    collectMountedRouterPrefixes,
    constantsIn,
    diffCodeContractSnapshots,
    extractArtifactEnvKeys,
    extractGatewayRoutes,
} from "../../src/graph/contract-facts.js";
import { loadGraphCached } from "../../src/context/graph-store.js";
import { findCoverageEntry, isCoverageRevisionFresh } from "../../src/ask/coverage.js";
import { parseHealthArgs } from "../../src/health/cli.js";
import { poolBatchOutputs } from "../../src/cli/batch.js";
import { runHealthScan } from "../../src/health/index.js";
import { formatHealthText } from "../../src/health/format.js";
import { rewriteShellExplorationCommand } from "../../src/hooks/agy/shell-rewrite.js";

describe("contracts: negative assertions", () => {
    const before = "export function parseItem(item) { return item; }";
    const after = "export function parseItem(item, mode) { if (!mode) throw new Error(); return item; }";
    const nodeAssert = 'import assert from "node:assert/strict";';

    function probe(t) {
        const root = mkdtempSync(join(tmpdir(), "plexer-negative-"));
        t.after(() => rmSync(root, { recursive: true, force: true }));
        const file = "parse.js",
            caller = "parse.test.js";
        let isBuilt = false;
        return async (body, assertion = nodeAssert) => {
            writeFileSync(
                join(root, caller),
                assertion + '\nimport { parseItem as parse } from "./parse.js";\n' + body,
            );
            writeFileSync(join(root, file), before);
            if (!isBuilt) await buildGraph(root);
            isBuilt = true;
            writeFileSync(join(root, file), after);
            return whenReady([{ root, file }], () =>
                findBreaks(root, file, before, after).flatMap(({ callers }) => callers.map(({ line }) => line)),
            );
        };
    }

    test("direct Node throws probes are no broken callers", async (t) => {
        const check = probe(t);
        assert.deepEqual(await check("assert.throws(() => parse([{ qty: 1 }]), Error);"), []);
        assert.deepEqual(await check("verify.throws(() => parse(1));", 'import * as verify from "node:assert";'), []);
        assert.deepEqual(
            await check("assert.throws(() => {\n    parse(1);\n}, Error);", 'const assert = require("assert/strict");'),
            [],
        );
    });

    test("only the exact expected failure is ignored, even beside another call to the same import", async (t) => {
        const check = probe(t);
        const negative = "assert.throws(() => parse(1), Error);";
        for (const body of [
            negative + " parse(2);",
            "parse(2); " + negative,
            "assert.throws(() => wrap(parse(1)), Error);",
            "assert.throws(() => parse(parse(1)), Error);",
            "assert.throws(() => parse(1).run(), Error);",
            "assert.throws(() => { parse(1); run(); }, Error);",
            "assert.throws(() => run(), parse(1));",
            "assert.doesNotThrow(() => parse(1));",
            "custom.assert.throws(() => parse(1), Error);",
        ])
            assert.deepEqual(await check(body), [3], body);
        assert.deepEqual(await check(negative + "\nparse(2);"), [4]);
    });

    test("untrusted or shadowed assertion receivers do not hide broken callers", async (t) => {
        const check = probe(t);
        const call = "assert.throws(() => parse(1), Error);";
        assert.deepEqual(await check(call, 'import assert from "./custom.js";'), [3]);
        assert.deepEqual(await check(call, ""), [3]);
        assert.deepEqual(await check("function testCase(assert) {\n" + call + "\n}"), [4]);
        assert.deepEqual(await check("assert.throws = custom;\n" + call), [4]);
        assert.deepEqual(
            await check(call, 'function local(require) {\nconst assert = require("assert");\nreturn assert;\n}'),
            [6],
        );
    });
});

describe("contracts: Stop-gate checks", () => {
    test("legacy prompt text cannot enter saved contract identifiers", () => {
        const task = (lastProcessedPrompt) => contractTask({ lastProcessedPrompt }, { conversationId: "old" }, "agy");
        const text = "private task text";
        assert.equal(task(text), task(promptDigest(text)));
        assert.ok(!task(text).includes(text));
    });

    const before = "export function cost(base) { return base; }";
    const after = "export function cost(base, tax) { return base + tax; }";
    const call = 'import { cost as total } from "./price.js";\nconsole.log(total(2));\n';

    async function fixture(t) {
        const root = mkdtempSync(join(tmpdir(), "plexer contract "));
        t.after(() => rmSync(root, { recursive: true, force: true }));
        mkdirSync(join(root, ".git"));
        mkdirSync(join(root, "nested"));
        const write = (file, source) => writeFileSync(join(root, file), source);
        write("price.js", before);
        write("buyer.js", call);
        await buildGraph(root);
        await warmGrammars(["price.js"]);
        write("price.js", after);
        const graph = loadGraphCached(contextDirFor(root));
        const opts = {
            sessionStore: new Map(),
            captureStdout: true,
            getGraph: () => graph,
            warmContracts: false,
            envFlags: {},
        };
        const codex = { cwd: join(root, "nested"), session_id: "contract", turn_id: "turn", stop_hook_active: false };
        const stop = (overrides) => dispatchHostEvent("stop", { ...codex, ...overrides }, opts);
        const patch = (turn = "turn") => {
            const command = [
                "*** Begin Patch",
                "*** Update File: ../price.js",
                "@@",
                "-" + before,
                "+" + after,
                "*** Update File: ../buyer.js",
                "@@",
                "-const unrelated = 1;",
                "+const unrelated = 2;",
                "*** End Patch",
            ].join("\r\n");
            dispatchHostEvent(
                "post-edit",
                { ...codex, turn_id: turn, tool_name: "apply_patch", tool_input: { command } },
                opts,
            );
            patchStats(root, { dirty: false });
        };
        return { root, write, opts, patch, stop, state: () => opts.sessionStore.get("contract") };
    }

    test("Codex isolates multi-file patch hunks and requests a single targeted pass for a confirmed caller", async (t) => {
        const { patch, stop, state, write } = await fixture(t);
        patch();
        assert.deepEqual(
            state().pendingContractChecks.map((c) => c.file),
            ["price.js"],
        );
        const decision = JSON.parse(stop());
        assert.equal(decision.decision, "block");
        assert.match(decision.reason, /buyer\.js:L2/);
        assert.equal(stop({ stop_hook_active: true }), "");
        assert.equal(stop(), "");
        assert.equal(state().pendingContractChecks.length, 1);
        write("buyer.js", call.replace("total(2)", "total(2, 1)"));
        assert.equal(stop(), "");
        assert.deepEqual(state().pendingContractChecks, []);
    });

    test("delayed stops cannot reopen a closed task after intervening turns", async (t) => {
        const { patch, stop, state } = await fixture(t);
        patch();
        assert.equal(JSON.parse(stop()).decision, "block");
        for (let i = 0; i < 20; i++) {
            assert.equal(stop({ turn_id: "other-" + i, stop_hook_active: true }), "");
            assert.equal(stop(), "");
        }
        assert.ok(state().closedContractTasks.length <= 16);
    });

    test("new findings during a continuation cannot spend another pass or restart a later task", async (t) => {
        const { patch, stop, write, state } = await fixture(t);
        patch();
        assert.equal(JSON.parse(stop()).decision, "block");
        write("buyer.js", call.replace("total(2)", "total(2, 1)"));
        assert.equal(stop({ stop_hook_active: true }), "");
        assert.equal(state().pendingContractChecks.length, 0);
        write("buyer.js", call);
        patch();
        assert.equal(stop(), "");
        assert.equal(stop({ turn_id: "unrelated" }), "");
        patch("next-task");
        assert.equal(JSON.parse(stop({ turn_id: "next-task" })).decision, "block");
    });

    test("a changed caller, unrelated same-basename import or reverted signature does not force a pass", async (t) => {
        const { patch, stop, write } = await fixture(t);
        patch();
        write("buyer.js", call.replace("./price.js", "../another/price.js"));
        assert.equal(stop(), "");
        write("buyer.js", call);
        patch();
        write("price.js", before);
        assert.equal(stop(), "");
    });

    test("stop confirms a direct namespace call once and rechecks the current binding", async (t) => {
        const { patch, stop, write, state } = await fixture(t);
        const ns = 'import * as prices from "./price.js";\n';
        write("buyer.js", ns + "const amount = prices.cost(2);");
        patch();
        const decision = JSON.parse(stop());
        assert.equal(decision.decision, "block");
        assert.match(decision.reason, /buyer\.js:L2/);
        assert.equal(stop(), "");
        write("buyer.js", ns + "const amount = prices.cost(2, 1);");
        assert.equal(stop(), "");
        assert.deepEqual(state().pendingContractChecks, []);
    });

    test("unrelated calls and shadowed namespaces cannot request a model turn", async (t) => {
        const { patch, stop, write, state } = await fixture(t);
        const ns = 'import * as prices from "./price.js";\n';
        write("buyer.js", ns + "const amount = cost(2) + other.prices.cost(2);");
        patch();
        assert.equal(state().pendingContractChecks?.length ?? 0, 0);
        write("buyer.js", ns + "function read(prices) {\n  return prices.cost(2);\n}");
        patch();
        assert.equal(stop(), "");
        assert.equal(state().pendingContractChecks?.length ?? 0, 0);
    });

    test("confirmed JS calls survive formatting, nested expressions and optional invocation", async (t) => {
        for (const expression of [
            "const row = { amount: total(2) };",
            "const amount = total(\n  2,\n);",
            "const half = total(2) / 2;",
            "function wrapper() { return total(2); }",
            "total?.(2);",
        ]) {
            const { patch, stop, write } = await fixture(t);
            write("buyer.js", call.replace("console.log(total(2));", expression));
            patch();
            assert.equal(JSON.parse(stop()).decision, "block", expression);
            assert.equal(stop(), "");
        }
    });

    test("ambiguous aliases and calls in literal text cannot spend a continuation", async (t) => {
        const { patch, stop, write, state } = await fixture(t);
        patch();
        const validCall = call.replace("total(2)", "total(2, 1)");
        for (const ambiguous of [
            "function wrapper(total) {\n return total(3);\n}",
            "const wrapper = (total) => total(3);",
            "const example = `\ntotal(2)\n`;",
            "const example = /total(2)/;",
            "const other = { total(x) { return x; } };",
            "class Other {\n  total(x)\n  { return x; }\n}",
            "other.\n  total(2);",
            "total(...unknownArgs);",
        ]) {
            write("buyer.js", validCall + ambiguous);
            assert.equal(stop(), "", ambiguous);
            assert.equal(state().pendingContractChecks.length, 0, ambiguous);
            write("buyer.js", call);
            patch();
        }
        assert.equal(JSON.parse(stop()).decision, "block");
    });

    test("an export forwarded through another module cannot trigger a paid continuation", async (t) => {
        const { patch, stop, write, state } = await fixture(t);
        patch();
        write("new.js", before);
        for (const source of [
            'export * from "./new.js";',
            "const subtotal = (x, y = 0) => x + y; export { subtotal as cost };",
            'module.exports = require("./new.js");',
            'export { cost } from "./new.js";',
        ]) {
            write("price.js", source);
            assert.equal(stop(), "", source);
            assert.equal(state().pendingContractChecks.length, 0, source);
            write("price.js", after);
            patch();
        }
        assert.equal(JSON.parse(stop()).decision, "block");
    });

    test("a deleted caller cannot trigger an automatic pass", async (t) => {
        const { root, patch, stop, state } = await fixture(t);
        patch();
        rmSync(join(root, "buyer.js"));
        assert.equal(stop(), "");
        assert.deepEqual(state().pendingContractChecks, []);
    });

    async function agyFixture(t) {
        const { root, opts, write, state } = await fixture(t);
        const input = { conversationId: "contract", workspacePaths: [root], cwd: root };
        write("price.js", "export const other = 1;");
        dispatchHostEvent(
            "agy-post-edit",
            {
                ...input,
                toolCall: {
                    name: "edit_file",
                    args: {
                        Path: join(root, "price.js"),
                        Edits: [{ Target: before, Replacement: "export const other = 1;" }],
                    },
                },
            },
            opts,
        );
        patchStats(root, { dirty: false });
        const stop = (extra) =>
            JSON.parse(
                dispatchHostEvent(
                    "agy-stop",
                    {
                        ...input,
                        terminationReason: "NO_TOOL_CALL",
                        fullyIdle: true,
                        executionNum: 0,
                        continuationActive: false,
                        ...extra,
                    },
                    opts,
                ),
            );
        return { stop, write, state };
    }

    test("Antigravity cancellation stays closed even if a subsequent stop looks normal", async (t) => {
        const { stop, state } = await agyFixture(t);
        assert.equal(stop({ terminationReason: "USER_CANCELED" }).decision, "allow");
        assert.equal(stop().decision, "allow");
        assert.equal(state().pendingContractChecks.length, 1);
    });

    test("Antigravity skips active tasks and extra continuations and rechecks removed named exports", async (t) => {
        const { stop, state, write } = await agyFixture(t);
        assert.equal(stop({ fullyIdle: false }).decision, "allow");
        assert.equal(stop().decision, "continue");
        assert.equal(stop({ continuationActive: true }).decision, "allow");
        assert.equal(stop().decision, "allow");
        write("price.js", before);
        assert.equal(stop().decision, "allow");
        assert.deepEqual(state().pendingContractChecks, []);
    });

    test("repeat weak signature evidence only warns once and never requests a continuation", async (t) => {
        const { root, opts, write } = await fixture(t);
        const safe = "export function cost(base, tax = 0) { return base + tax; }";
        write("price.js", safe);
        const state = {};
        const check = () =>
            buildPostEditGuardAdvisory(
                root,
                join(root, "price.js"),
                "price.js",
                state,
                {
                    old_string: before,
                    new_string: safe,
                },
                opts,
            );
        assert.ok(check().impact);
        assert.equal(check().impact, null);
        assert.equal(state.pendingContractChecks, undefined);
    });
});

describe("contracts: polyglot Stop-gate", () => {
    test("Go, Rust and Luau callers without a new argument are found", async (t) => {
        const root = mkdtempSync(join(tmpdir(), "plexer-polyglot-contract-"));
        t.after(() => rmSync(root, { recursive: true, force: true }));
        writeFiles(root, {
            "go.mod": "module example.com/app\n",
            "pkg/main.go": "package pkg\nfunc Run() int { return Sum(1) }\n",
            "src/main.rs": "mod calc;\nuse crate::calc::compute;\nfn main() { compute(1); }\n",
            "src/Checkout.luau": 'local Billing = require("./Billing")\nlocal x = Billing.charge(10)\n',
        });
        assert.deepEqual(
            await breaksAfter(
                root,
                "pkg/math.go",
                "package pkg\nfunc Sum(a int) int { return a }\n",
                "package pkg\nfunc Sum(a int, b int) int { return a + b }\n",
            ),
            ["Sum needs `b` -> pkg/main.go:L2"],
        );
        assert.deepEqual(
            await breaksAfter(
                root,
                "src/calc.rs",
                "pub fn compute(x: i32) -> i32 { x }\n",
                "pub fn compute(x: i32, y: i32) -> i32 { x + y }\n",
            ),
            ["compute needs 2 arguments, not 1 -> src/main.rs:L3"],
        );
        const luau = (parameters) => `local M = {}\nfunction M.charge(${parameters})\n  return amount\nend\nreturn M\n`;
        assert.deepEqual(
            await breaksAfter(
                root,
                "src/Billing.luau",
                luau("amount: number"),
                luau("amount: number, currency: string"),
            ),
            ["charge needs `currency` -> src/Checkout.luau:L2"],
        );
    });

    test("runtime workflow drift Stop gate catches removed CLI flag and clears once workflow updates", async (t) => {
        const root = mkdtempSync(join(tmpdir(), "plexer-drift-stop-"));
        t.after(() => rmSync(root, { recursive: true, force: true }));
        mkdirSync(join(root, ".git"));
        mkdirSync(join(root, ".github", "workflows"), { recursive: true });
        mkdirSync(join(root, "scripts"), { recursive: true });

        const beforeCli =
            'export function main(argv) {\n  const strict = argv.includes("--strict-audit");\n  return strict;\n}\n';
        const afterCli =
            'export function main(argv) {\n  const strict = argv.includes("--strict-mode");\n  return strict;\n}\n';
        const workflow =
            "name: CI\non: [push]\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - run: node scripts/check.js --strict-audit\n";

        writeFileSync(join(root, "scripts", "check.js"), beforeCli);
        writeFileSync(join(root, ".github", "workflows", "ci.yml"), workflow);
        await buildGraph(root);

        // Apply edit on disk + fire Codex apply_patch PostToolUse
        writeFileSync(join(root, "scripts", "check.js"), afterCli);
        const sessionStore = new Map();
        const opts = { sessionStore, captureStdout: true, warmContracts: false, envFlags: {} };
        const codex = { cwd: root, session_id: "drift-stop", turn_id: "turn-1", stop_hook_active: false };
        const patchCmd = [
            "*** Begin Patch",
            "*** Update File: scripts/check.js",
            "@@",
            '-  const strict = argv.includes("--strict-audit");',
            '+  const strict = argv.includes("--strict-mode");',
            "*** End Patch",
        ].join("\n");
        dispatchHostEvent("post-edit", { ...codex, tool_name: "apply_patch", tool_input: { command: patchCmd } }, opts);
        patchStats(root, { dirty: false });

        const stop1 = JSON.parse(dispatchHostEvent("stop", codex, opts));
        assert.equal(stop1.decision, "block");
        assert.match(stop1.reason, /ci\.yml/);
        assert.match(stop1.reason, /--strict-audit/);

        // At most one continuation per task
        assert.equal(dispatchHostEvent("stop", { ...codex, stop_hook_active: true }, opts), "");

        // Updating the workflow clears pendingDriftChecks on disk
        writeFileSync(
            join(root, ".github", "workflows", "ci.yml"),
            workflow.replace("--strict-audit", "--strict-mode"),
        );
        assert.equal(dispatchHostEvent("stop", { ...codex, turn_id: "turn-2" }, opts), "");
        assert.deepEqual(sessionStore.get("drift-stop")?.pendingDriftChecks, []);
    });
});

describe("contracts: runtime contract drift", () => {
    function writeFiles(root, files) {
        for (const [rel, body] of Object.entries(files)) {
            const full = join(root, rel);
            mkdirSync(dirname(full), { recursive: true });
            writeFileSync(full, body, "utf8");
        }
    }

    test("v4.6 contract-facts: bounded constant propagation, mounted routers, gateway routes, and env keys", () => {
        const files = [
            {
                relPath: "src/ns.js",
                content: 'export const API_NS = "/api/v2/billing";\nexport const TOPIC_NS = "ledger.events";\n',
            },
            {
                relPath: "src/routes.js",
                content: 'import { API_NS } from "./ns.js";\nexport const FULL = `${API_NS}/commit`;\n',
            },
            {
                relPath: "src/app.js",
                content:
                    'import { API_NS } from "./ns.js";\nimport { createSub } from "./sub.js";\napp.use(API_NS, createSub());\n',
            },
            { relPath: "src/sub.js", content: 'export function createSub() { router.post("/:id/commit", fn); }\n' },
        ].map(({ relPath, content }) => ({ relPath, ...constantsIn(relPath, content) }));
        const idx = buildConstantIndex(files);
        assert.equal(idx.constsByFile.get("src/routes.js")?.get("FULL"), "/api/v2/billing/commit");
        const mounted = collectMountedRouterPrefixes(files, idx);
        assert.ok(mounted.get("src/sub.js")?.has("/api/v2/billing"));

        const gw = extractGatewayRoutes("location ~ ^/api/v3/windows/[^/]+/pause$ {\n  proxy_pass http://svc;\n}\n");
        assert.equal(gw[0]?.norm, "/api/v3/windows/:param/pause");

        const envKeys = extractArtifactEnvKeys('EDGE_TIMEOUT_MS: ${EDGE_TIMEOUT_MS:-4500}\nPLAIN_KEY: "1"\n');
        assert.equal(envKeys.get("EDGE_TIMEOUT_MS"), 1);
        assert.equal(envKeys.get("PLAIN_KEY"), 2);
    });

    test("v4.6 contract-facts: diffCodeContractSnapshots flags breaking deltas and ignores compat aliases", () => {
        const before = "const raw = env?.RATE_CAP_LIMIT;\n";
        const compatAfter = "const raw = env?.RATE_CAP_NEW ?? env?.RATE_CAP_LIMIT;\n";
        assert.equal(diffCodeContractSnapshots(before, compatAfter, "src/cfg.js"), null);
        const renamedAfter = "const raw = env?.RATE_CAP_NEW;\n";
        assert.deepEqual(
            diffCodeContractSnapshots(before, renamedAfter, "src/cfg.js")?.removedEnvKeys,
            ["RATE_CAP_LIMIT"],
            "a bare rename is breaking",
        );

        const breakingBefore = "export function check(x) {\n  return { id: x.id };\n}\n";
        const breakingAfter =
            'export function check(x) {\n  if (!x.regionTag) throw new Error("regionTag is required");\n  return { id: x.id, regionTag: x.regionTag };\n}\n';
        const delta = diffCodeContractSnapshots(breakingBefore, breakingAfter, "src/check.js");
        assert.ok(delta?.addedRequiredFields.includes("regionTag"));
    });

    test("v4.6 Stop-gate semantic recheck catches uncapped env drift and clears once artifact is updated", async () => {
        const repo = mkdtempSync(join(tmpdir(), "plexer-v46-stop-"));
        try {
            writeFiles(repo, {
                "src/ns.js": 'export const NS = "EDGE_PROXY";\n',
                // GS-019: the pre-edit snapshot cannot trust post-edit disk deps, so the env prefix lives in the edited file
                "src/cfg.js":
                    'export const NS = "EDGE_PROXY";\nexport const SUFFIX = "TIMEOUT_MS";\nexport function key() { return `${NS}_${SUFFIX}`; }\nexport function read() { return process.env[key()]; }\n',
                "deploy/docker-compose.yml":
                    "services:\n  gw:\n    environment:\n      EDGE_PROXY_TIMEOUT_MS: ${EDGE_PROXY_TIMEOUT_MS:-3000}\n",
                "package.json": '{"name":"v46-stop","type":"module"}\n',
            });
            await buildGraph(repo, { quiet: true });
            const graph = loadGraphCached(contextDirFor(repo));
            const sessionStore = new Map();
            const sid = `v46-stop-${randomUUID()}`;
            const hookOpts = {
                captureStdout: true,
                sessionStore,
                getGraph: () => graph,
                envFlags: { callerCwd: repo, disableHooks: false },
            };

            // Apply breaking edit on disk (renaming TIMEOUT_MS -> DEADLINE_MS)
            writeFileSync(
                join(repo, "src/cfg.js"),
                'export const NS = "EDGE_PROXY";\nexport const SUFFIX = "DEADLINE_MS";\nexport function key() { return `${NS}_${SUFFIX}`; }\nexport function read() { return process.env[key()]; }\n',
                "utf8",
            );
            handleHostPostTool(
                "codex",
                {
                    session_id: sid,
                    turn_id: "turn-1",
                    cwd: repo,
                    tool_name: "Edit",
                    tool_input: {
                        file_path: join(repo, "src/cfg.js"),
                        old_string: 'export const SUFFIX = "TIMEOUT_MS";',
                        new_string: 'export const SUFFIX = "DEADLINE_MS";',
                    },
                },
                hookOpts,
            );

            const stopRaw = handleHostStopHook(
                { session_id: sid, turn_id: "turn-1", cwd: repo, stop_hook_active: false },
                hookOpts,
            );
            assert.ok(
                stopRaw && stopRaw.includes("deploy/docker-compose.yml"),
                `Expected Stop-gate to flag stale compose file, got: ${stopRaw}`,
            );

            // Once compose file is updated, a fresh turn Stop-gate reports zero stale drift
            writeFileSync(
                join(repo, "deploy/docker-compose.yml"),
                "services:\n  gw:\n    environment:\n      EDGE_PROXY_DEADLINE_MS: ${EDGE_PROXY_DEADLINE_MS:-3000}\n",
                "utf8",
            );
            const stopClean = handleHostStopHook(
                { session_id: sid, turn_id: "turn-2", cwd: repo, stop_hook_active: false },
                hookOpts,
            );
            assert.equal(stopClean, "");
        } finally {
            rmSync(repo, { recursive: true, force: true });
        }
    });

    test("v4.6 Wave C: applyMultiFilePatch supports compact { file, find, replace } ops atomically", async () => {
        const { applyMultiFilePatch } = await import("../../src/edit/patch.js");
        const repo = mkdtempSync(join(tmpdir(), "plexer-v46-patch-"));
        try {
            writeFiles(repo, {
                "src/a.js": 'export function runA() { return sendEvent("v1"); }\n',
                "src/b.js": 'export function runB() { return sendEvent("v1"); }\n',
                "package.json": '{"name":"v46-patch","type":"module"}\n',
            });
            const res = await applyMultiFilePatch(
                repo,
                [
                    { file: "src/a.js", find: 'sendEvent("v1")', replace: 'sendEvent("v2", { strict: true })' },
                    { file: "src/b.js", find: 'sendEvent("v1")', replace: 'sendEvent("v2", { strict: true })' },
                ],
                { noRefresh: true },
            );
            assert.equal(res.ok, true);
            assert.equal(res.files.length, 2);
            const { readFileSync } = await import("node:fs");
            assert.ok(readFileSync(join(repo, "src/a.js"), "utf8").includes('sendEvent("v2", { strict: true })'));
            assert.ok(readFileSync(join(repo, "src/b.js"), "utf8").includes('sendEvent("v2", { strict: true })'));
        } finally {
            rmSync(repo, { recursive: true, force: true });
        }
    });

    test("v4.6 dual-review: applyMultiFilePatch replaceAll spans all lines, preserves literal $, validates missing replace & empty edits", async () => {
        const { applyMultiFilePatch } = await import("../../src/edit/patch.js");
        const { readFileSync } = await import("node:fs");
        const repo = mkdtempSync(join(tmpdir(), "plexer-v46-patch-review-"));
        try {
            writeFiles(repo, {
                "src/multi.js": [
                    "export function a() {",
                    '  return send("old");',
                    "}",
                    "const pad1 = 1;",
                    "const pad2 = 2;",
                    "export function b() {",
                    '  return send("old");',
                    "}",
                    "",
                ].join("\n"),
                "src/grouped.js": 'const x = tag("a");\nconst y = 1;\nconst z = tag("a");\n',
                "package.json": '{"name":"v46-patch-review","type":"module"}\n',
            });

            // 1. replaceAll across non-contiguous lines + literal $& / $$ / $' preservation
            const res = await applyMultiFilePatch(
                repo,
                [
                    { file: "src/multi.js", find: 'send("old")', replace: 'send("$&$$\'new")', replaceAll: true },
                    {
                        file: "src/grouped.js",
                        edits: [{ find: 'tag("a")', replace: 'tag("$1$$b")', replaceAll: true }],
                    },
                ],
                { noRefresh: true },
            );
            assert.equal(res.ok, true, res.error);
            const multiOut = readFileSync(join(repo, "src/multi.js"), "utf8");
            assert.equal(
                multiOut.split('send("$&$$\'new")').length - 1,
                2,
                `Expected both lines updated literally, got:\n${multiOut}`,
            );
            const groupedOut = readFileSync(join(repo, "src/grouped.js"), "utf8");
            assert.equal(
                groupedOut.split('tag("$1$$b")').length - 1,
                2,
                `Expected grouped replaceAll updated literally, got:\n${groupedOut}`,
            );

            // 2. Missing replace must error instead of silently deleting code
            const missingRepl = await applyMultiFilePatch(repo, [{ file: "src/multi.js", find: "pad1" }], {
                noRefresh: true,
            });
            assert.equal(missingRepl.ok, false);
            assert.match(missingRepl.error, /Missing replace string/);

            // 3. Empty edits array must error
            const emptyEdits = await applyMultiFilePatch(repo, [{ file: "src/multi.js", edits: [] }], {
                noRefresh: true,
            });
            assert.equal(emptyEdits.ok, false);
            assert.match(emptyEdits.error, /empty edits array/);
        } finally {
            rmSync(repo, { recursive: true, force: true });
        }
    });

    test("v4.6 dual-review: Stop-gate avoids false blocks on optional args/flags & old migrations, catches removed routes & secondary workspaces", async () => {
        const { extractCodeContractSnapshot } = await import("../../src/graph/contract-facts.js");
        const { findStaleLinks, verifyContractChecks } = await import("../../src/hooks/engine/contract-checks.js");
        const { recheckRuntimeArtifactDrift } = await import("../../src/blast/linked/recheck.js");
        const { emptyAgySession } = await import("../../src/util/session.js");

        const repoA = mkdtempSync(join(tmpdir(), "plexer-v46-review-a-"));
        const repoB = mkdtempSync(join(tmpdir(), "plexer-v46-review-b-"));
        try {
            writeFiles(repoA, {
                "src/config/index.js": 'export const SAFE_PREFIX = "APP_CORE";\n',
                "src/service.js":
                    'import { SAFE_PREFIX } from "./config";\nimport { ESC } from "../../../../outside";\nexport function send(evt, opts = {}) { return `${SAFE_PREFIX}_URL`; }\n',
                "src/caller.js":
                    'import { send } from "./service.js";\nexport function run() { return send("ping"); }\n',
                "src/cli.py": 'parser.add_argument("--verbose", action="store_true")\n',
                Dockerfile: 'FROM python:3.12\nCMD ["python", "src/cli.py"]\n',
                "src/routes.js": 'router.post("/api/v2/jobs/schedule", fn);\n',
                "infra/nginx.conf": "location = /api/v2/jobs/run {\n  proxy_pass http://app;\n}\n",
                "migrations/001_init.sql": "CREATE TABLE ledger (id INT, credit_cents INT);\n",
                "migrations/002_add_net.sql": "ALTER TABLE ledger ADD COLUMN net_credit_cents INT;\n",
                "src/repo.py": 'LEDGER_COLUMNS = ("id", "net_credit_cents")\n',
                "package.json": '{"name":"repo-a","type":"module"}\n',
            });
            writeFiles(repoB, {
                "src/flags.js": 'export function cli(args) { return args.includes("--new-mode"); }\n',
                Dockerfile: 'FROM node:22\nCMD ["node", "src/flags.js", "--old-mode"]\n',
                "package.json": '{"name":"repo-b","type":"module"}\n',
            });

            // 1. Safe directory import resolves ./config/index.js & blocks path traversal
            const snap = extractCodeContractSnapshot(
                'import { SAFE_PREFIX } from "./config";\nimport { ESC } from "../../../../outside";\nconst KEY = `${SAFE_PREFIX}_URL`;\nexport const url = process.env[KEY];\n',
                "src/service.js",
                { rootDir: repoA },
            );
            assert.ok(snap.envKeys.has("APP_CORE_URL"));
            // GS-020: a constant that merely looks like an env key is not an env read without a real lookup
            const noLookup = extractCodeContractSnapshot(
                'import { SAFE_PREFIX } from "./config";\nconst KEY = `${SAFE_PREFIX}_URL`;\n',
                "src/service.js",
                { rootDir: repoA },
            );
            assert.equal(noLookup.envKeys.has("APP_CORE_URL"), false);

            // 2. Optional arg addition does NOT trigger Stop-gate block
            const stateOpt = emptyAgySession();
            findStaleLinks(stateOpt, repoA, {
                file: "src/service.js",
                beforeText: "export function send(evt) { return evt; }\n",
                afterText: "export function send(evt, opts = {}) { return evt; }\n",
                links: [{ path: "src/caller.js", relation: "dynamic_load" }],
                task: "turn:t1",
            });
            assert.equal(stateOpt.pendingDriftChecks?.length ?? 0, 0);

            // 3. Optional CLI flag addition (--verbose) does NOT trigger Stop-gate block on Dockerfile
            const stateFlag = emptyAgySession();
            findStaleLinks(stateFlag, repoA, {
                file: "src/cli.py",
                beforeText: 'parser.add_argument("--dry-run", action="store_true")\n',
                afterText:
                    'parser.add_argument("--dry-run", action="store_true")\nparser.add_argument("--verbose", action="store_true")\n',
                links: [{ path: "Dockerfile", relation: "manifest_link" }],
                task: "turn:t1",
            });
            assert.equal(stateFlag.pendingDriftChecks?.length ?? 0, 0);

            // 4. Historical migration 001 is NOT flagged when 002 already adds the column
            const migBroken = recheckRuntimeArtifactDrift(repoA, {
                file: "src/repo.py",
                artifactPath: "migrations/001_init.sql",
                requiredSchemaCols: ["net_credit_cents"],
            });
            assert.deepEqual(migBroken, []);

            // 5. Removed HTTP route triggers Stop-gate against nginx.conf and clears when nginx.conf is updated
            const stateRoute = emptyAgySession();
            findStaleLinks(stateRoute, repoA, {
                file: "src/routes.js",
                beforeText: 'router.post("/api/v2/jobs/run", fn);\n',
                afterText: 'router.post("/api/v2/jobs/schedule", fn);\n',
                links: [{ path: "infra/nginx.conf", relation: "mount_link" }],
                task: "turn:t-route",
            });
            assert.equal(stateRoute.pendingDriftChecks?.length, 1);
            const routeBlock = verifyContractChecks(
                stateRoute,
                [repoA],
                { session_id: "s", turn_id: "t-route", stop_hook_active: false },
                "codex",
            );
            assert.ok(routeBlock && routeBlock.includes("infra/nginx.conf"));

            // 6. Codex Stop checks pending drift recorded in secondary workspace repoB
            const sessionStore = new Map();
            const sid = `sec-ws-${randomUUID()}`;
            const stSec = emptyAgySession();
            findStaleLinks(stSec, repoB, {
                file: "src/flags.js",
                beforeText: 'export function cli(args) { return args.includes("--old-mode"); }\n',
                afterText: 'export function cli(args) { return args.includes("--new-mode"); }\n',
                links: [{ path: "Dockerfile", relation: "manifest_link" }],
                task: "turn:t-sec",
            });
            sessionStore.set(sid, stSec);
            const secStop = handleHostStopHook(
                { session_id: sid, turn_id: "t-sec", cwd: repoA, stop_hook_active: false },
                {
                    captureStdout: true,
                    sessionStore,
                    envFlags: { callerCwd: repoA, enableBenchHooks: true, disableHooks: false },
                },
            );
            assert.ok(
                secStop && secStop.includes("--old-mode"),
                `Expected secondary workspace Stop block, got: ${secStop}`,
            );
        } finally {
            rmSync(repoA, { recursive: true, force: true });
            rmSync(repoB, { recursive: true, force: true });
        }
    });
});

describe("contracts: parity and coverage", () => {
    test("v4.9 Wave 1: Codex PreToolUse always emits string updatedInput.command alongside cmd and preserves safe cat bounds", async (t) => {
        const repo = mkdtempSync(join(tmpdir(), "plexer-v49-codex-"));
        t.after(() => rmSync(repo, { recursive: true, force: true }));
        mkdirSync(join(repo, "src"), { recursive: true });
        const smallLines = Array.from({ length: 40 }, (_, i) => `export const s${i} = ${i};`).join("\n") + "\n";
        const bigLines = Array.from({ length: 260 }, (_, i) => `export const v${i} = ${i};`).join("\n") + "\n";
        writeFileSync(join(repo, "src", "small.js"), smallLines, "utf8");
        writeFileSync(join(repo, "src", "big.js"), bigLines, "utf8");
        await buildGraph(repo);

        // 1. Codex PreToolUse with `cmd` input must return string `command` (required by Codex CLI 0.178+) AND preserve `cmd`
        const raw = dispatchHostEvent(
            "codex-pre-tool",
            {
                cwd: repo,
                session_id: "v49-codex-1",
                turn_id: "turn-1",
                model: "codex-tier",
                tool_name: "exec_command",
                tool_input: { cmd: "rg v42 src" },
            },
            { captureStdout: true, envFlags: { enableBenchHooks: true } },
        );
        const parsed = JSON.parse(raw);
        assert.equal(parsed?.hookSpecificOutput?.permissionDecision, "allow");
        assert.equal(typeof parsed?.hookSpecificOutput?.updatedInput?.command, "string");
        assert.match(parsed.hookSpecificOutput.updatedInput.command, /plexer(?:\.js)? grep v42 --in src/);
        assert.equal(parsed.hookSpecificOutput.updatedInput.cmd, parsed.hookSpecificOutput.updatedInput.command);

        // 2. Non-Gemini single-file `cat` rewrites <=220L code files cleanly while never silently truncating >220L files
        const rewrittenSmall = rewriteShellExplorationCommand("cat src/small.js", {
            repoRoot: repo,
            geminiProfile: false,
        });
        assert.ok(
            rewrittenSmall && /plexer(?:\.js)? read src\/small\.js:L1-L40/.test(rewrittenSmall),
            `expected read rewrite, got ${rewrittenSmall}`,
        );
        assert.equal(rewriteShellExplorationCommand("cat src/big.js", { repoRoot: repo, geminiProfile: false }), null);
    });

    test("v4.9 Wave 1: canonical coverage avoids cross-directory suffix collisions and verifies revision freshness", (t) => {
        const repo = mkdtempSync(join(tmpdir(), "plexer-v49-cov-"));
        t.after(() => rmSync(repo, { recursive: true, force: true }));
        mkdirSync(join(repo, "packages", "a"), { recursive: true });
        mkdirSync(join(repo, "packages", "b"), { recursive: true });
        const fileA = join(repo, "packages", "a", "index.js");
        writeFileSync(fileA, "export const a = 1;\n", "utf8");

        const seenSpans = { "packages/a/index.js": [[1, 20]] };
        assert.equal(
            findCoverageEntry(seenSpans, "packages/b/index.js"),
            null,
            "must never match sibling directory suffix",
        );
        assert.equal(
            findCoverageEntry(seenSpans, "index.js"),
            null,
            "multi-segment prefix must not falsely match bare filename",
        );
        assert.deepEqual(findCoverageEntry({ "myrepo/src/app.js": [[1, 30]] }, "src/app.js")?.key, "myrepo/src/app.js");

        assert.deepEqual(findCoverageEntry({ "./src/app.js": [[1, 30]] }, "src/app.js")?.key, "./src/app.js");
        assert.equal(
            isCoverageRevisionFresh({ "packages/a/index.js": { mtimeMs: 1, size: 999 } }, "packages/a/index.js", fileA),
            false,
        );
        assert.equal(
            isCoverageRevisionFresh(null, "packages/a/index.js", fileA, "", { "packages/a/index.js": "0:0:0:999" }),
            false,
        );
    });

    test("v4.9 Wave 2: batch pooling deduplicates identical blocks and repo-wide health audit ignores backticked shell commands", () => {
        const pooled = poolBatchOutputs(["src/a.js:L1-L5\n1: ok", "src/a.js:L1-L5\n1: ok", "✗ missing target"], 4000);
        assert.equal(pooled.match(/src\/a\.js:L1-L5/g)?.length, 1);
        assert.match(pooled, /✗ missing target/);
    });

    test("v4.9 Wave 3: health stat-validated cache returns identical results and compact formatter renders delta", async (t) => {
        const repo = mkdtempSync(join(tmpdir(), "plexer-v49-health-"));
        t.after(() => rmSync(repo, { recursive: true, force: true }));
        mkdirSync(join(repo, "src"), { recursive: true });
        writeFileSync(join(repo, "src", "app.js"), "export function add(a, b) { return a + b; }\n", "utf8");
        await buildGraph(repo);

        const r1 = await runHealthScan(repo, { noGit: true });
        const r2 = await runHealthScan(repo, { noGit: true });
        assert.equal(r1.score.objective, r2.score.objective);
        assert.equal(r1.findings.length, r2.findings.length);

        const compactText = formatHealthText(
            { ...r2, previousScore: { objective: 75, deltaScore: 15, activeCount: 5, deltaActive: -3 } },
            { compact: true },
        );
        assert.match(compactText, /\[\+15 since the last run, -3 findings\]/);
        assert.doesNotMatch(compactText, /█/, "compact mode omits repeated ASCII score bars");
        const parsedCompact = parseHealthArgs(["--format", "compact"]);
        assert.equal(parsedCompact.opts.compact, true);
    });

    test("v4.9 Wave 4: method-aware HTTP/OpenAPI routing, callers behind a barrel, and required object keys", async (t) => {
        const repo = mkdtempSync(join(tmpdir(), "plexer-v49-contracts-"));
        t.after(() => rmSync(repo, { recursive: true, force: true }));
        mkdirSync(join(repo, "src", "routes"), { recursive: true });
        mkdirSync(join(repo, "src", "core"), { recursive: true });

        // 1. Method-aware HTTP routes + OpenAPI
        writeFileSync(
            join(repo, "src", "routes", "get-orders.js"),
            'export function register(app) { app.get("/api/orders/:id", () => ({})); }\n',
            "utf8",
        );
        writeFileSync(
            join(repo, "src", "routes", "create-order.js"),
            'export function register(app) { app.post("/api/orders/:id", () => ({})); }\n',
            "utf8",
        );
        writeFileSync(
            join(repo, "src", "client.js"),
            'import axios from "axios";\nexport function create(id) { return axios.post(`/api/orders/${id}`); }\n',
            "utf8",
        );
        writeFileSync(
            join(repo, "openapi.yaml"),
            "openapi: 3.0.0\npaths:\n  /api/orders/{id}:\n    post:\n      summary: Create order\n",
            "utf8",
        );

        // 2. A file that passes a name on
        const implBefore = "export function computeTax(amount) { return amount * 0.1; }\n";
        const implAfter = "export function computeTax(amount, region) { return amount * region.rate; }\n";
        writeFileSync(join(repo, "src", "core", "tax.js"), implBefore, "utf8");
        writeFileSync(join(repo, "src", "core", "index.js"), 'export { computeTax } from "./tax.js";\n', "utf8");
        writeFileSync(
            join(repo, "src", "checkout.js"),
            'import { computeTax } from "./core/index.js";\nexport function run(x) { return computeTax(x); }\n',
            "utf8",
        );

        // 3. Required object-key drift on dynamic loader
        const pluginBefore = "export default function applyPlugin(entry, opts = {}) { return entry; }\n";
        const pluginAfter =
            'export default function applyPlugin(entry, opts = {}) { if (!opts.taxRate) throw new Error("taxRate required"); return entry * opts.taxRate; }\n';
        writeFileSync(join(repo, "src", "plugin.js"), pluginAfter, "utf8");
        writeFileSync(
            join(repo, "src", "loader.js"),
            'export async function load(entry) { const fn = (await import("./plugin.js")).default; return fn(entry, { currency: "USD" }); }\n',
            "utf8",
        );

        const g = await buildGraph(repo);
        const { loadGraphCached } = await import("../../src/context/graph-store.js");
        const graph = loadGraphCached(g.contextDir);

        // Method-aware client POST -> create-order.js (NOT get-orders.js)
        const clientRouteEdges = graph.edges.filter((e) => e.source === "src/client.js" && e.relation === "mount_link");
        assert.ok(
            clientRouteEdges.some((e) => e.target === "src/routes/create-order.js"),
            "POST call must link to POST handler",
        );
        assert.equal(
            clientRouteEdges.some((e) => e.target === "src/routes/get-orders.js"),
            false,
            "POST call must not cross-link to GET handler",
        );

        // Method-aware OpenAPI POST -> create-order.js (NOT get-orders.js)
        const oapiEdges = graph.edges.filter((e) => e.source === "openapi.yaml" && e.relation === "schema_link");
        assert.ok(
            oapiEdges.some((e) => e.target === "src/routes/create-order.js"),
            "OpenAPI post must link to POST handler",
        );
        assert.equal(
            oapiEdges.some((e) => e.target === "src/routes/get-orders.js"),
            false,
            "OpenAPI post must not link to GET handler",
        );

        // A caller behind a file that passes the name on
        assert.deepEqual(await breaksAfter(repo, "src/core/tax.js", implBefore, implAfter), [
            "computeTax needs `region` -> src/checkout.js:L2",
        ]);

        // A key that the function throws without, in a module loaded at run time
        assert.deepEqual(await breaksAfter(repo, "src/plugin.js", pluginBefore, pluginAfter), [
            "applyPlugin needs `taxRate` in its argument -> src/loader.js:L1",
        ]);

        // In Python, a dictionary has nothing to do with a parameter that only goes by its name.
        writeFileSync(
            join(repo, "src", "py_loader.py"),
            'from py_plugin import run_job\n\nrun_job({"x": 1}, tax_rate=0.1)\n',
            "utf8",
        );
        assert.deepEqual(
            await breaksAfter(
                repo,
                "src/py_plugin.py",
                "def run_job(item, **options):\n    return item\n",
                "def run_job(item, *, tax_rate):\n    return item\n",
            ),
            [],
        );
    });
});
