import "../helpers/surface-helpers.js";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";
import { computeRefreshDebounceMs, createBackgroundEditRunner, startDaemon } from "../../src/daemon/plexerd.js";
import { buildGraph } from "../../src/graph/build.js";
import { findStaleLinks } from "../../src/hooks/engine/contract-checks.js";
import {
    analyzeAgyEditSnapshotForWorker,
    coalesceEditSnapshots,
    prepareAgyEditSnapshot,
    resetEditBurstState,
} from "../../src/hooks/engine/post-tool/edit-blast.js";
import { handleAgyPostTool } from "../../src/hooks/engine/post-tool.js";
import { filterFindingsToTouchedNewDebt } from "../../src/hooks/engine/ast-guard.js";
import { recordReadPostTool } from "../../src/hooks/engine/post-tool/shell-read.js";
import { closeSqliteStores } from "../../src/storage/sqlite-store.js";
import { agySessionPath, readAgySession } from "../../src/util/session.js";
import { buildNativeShim, detectCompiler } from "../../src/util/shim.js";
import { makeShortSocketDir, makeTempDir } from "../helpers/surface-helpers.js";

const ipc = createRequire(import.meta.url)("../../src/util/ipc.cjs");
const ROOT = resolve(import.meta.dirname, "..", "..");
const RUNNER = join(ROOT, "bin", "plexer-hook-run.sh");
const HOOK_CLIENT = join(ROOT, "bin", "plexer-hook-client.cjs");

function runCmd(cmd, args, { input = "", ...options }) {
    return new Promise((done, fail) => {
        const child = spawn(cmd, args, options);
        const result = { stdout: "", stderr: "" };
        for (const stream of ["stdout", "stderr"]) {
            child[stream].setEncoding("utf8").on("data", (chunk) => {
                result[stream] += chunk;
            });
        }
        child.on("error", fail);
        child.stdin.on("error", () => {});
        child.on("close", (status) => done({ status, ...result }));
        child.stdin.end(input);
    });
}

function makeContractRepo(t) {
    const repo = makeTempDir(t);
    mkdirSync(join(repo, "src"), { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd: repo });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repo });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: repo });
    writeFileSync(
        join(repo, "src", "billing.js"),
        "export function computeInvoiceTotal(amount) {\n    return amount;\n}\n",
    );
    writeFileSync(
        join(repo, "src", "cart.js"),
        'import { computeInvoiceTotal } from "./billing.js";\nexport const total = computeInvoiceTotal(42);\n',
    );
    execFileSync("git", ["add", "."], { cwd: repo });
    execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repo });
    return repo;
}

describe("Wave 4 AGY hook latency and daemon fast-path", () => {
    it("omits read_file|view_file from Antigravity hooks.json PostToolUse matcher", () => {
        const hooks = JSON.parse(readFileSync(join(ROOT, "hooks.json"), "utf8")).plexer;
        const postMatcher = hooks.PostToolUse?.[0]?.matcher ?? "";
        assert.doesNotMatch(postMatcher, /\b(?:read_file|view_file)\b/);
        for (const required of ["edit_file", "write_file", "replace_file_content", "run_command", "exit_plan_mode"]) {
            assert.match(postMatcher, new RegExp(`\\b${required}\\b`));
        }
        assert.equal(hooks.PreToolUse?.[0]?.matcher, "run_command");
    });

    it("runs agy-post-tool edit_file off-thread in plexerd and drains losslessly on PreInvocation and Stop", async (t) => {
        for (const noWorkers of [false, true]) {
            const repo = makeContractRepo(t);
            await buildGraph(repo, { graphOnly: true });
            const sockDir = makeShortSocketDir(t, "w4-edit-");
            const sockPath = join(sockDir, "d.sock");
            const prevNoWorkers = process.env.PLEXER_NO_WORKERS;
            if (noWorkers) process.env.PLEXER_NO_WORKERS = "1";
            else delete process.env.PLEXER_NO_WORKERS;

            const daemon = await startDaemon({ socketPath: sockPath, pkgRoot: ROOT, codeStamp: "w4-test" });
            t.after(async () => {
                if (prevNoWorkers === undefined) delete process.env.PLEXER_NO_WORKERS;
                else process.env.PLEXER_NO_WORKERS = prevNoWorkers;
                await daemon.close();
                closeSqliteStores();
            });

            const sid = `w4-agy-worker-${noWorkers ? "inproc" : "thread"}-${Date.now()}`;
            const sendHook = async (event, input) => {
                const res = await ipc.sendRpc(
                    sockPath,
                    {
                        id: 1,
                        type: "hook",
                        event,
                        input: { conversationId: sid, workspacePaths: [repo], cwd: repo, ...input },
                    },
                    { rpcTimeoutMs: 10_000 },
                );
                assert.equal(res.ok, true, `${event} failed: ${res.stderr}`);
                return JSON.parse(res.stdout);
            };

            // 1. Prompt establishes contract task
            await sendHook("agy-pre-invocation", {
                prompt: "Require a tax argument on computeInvoiceTotal in src/billing.js",
            });

            // 2. Edit 1 breaks src/cart.js; Edit 2 immediately adds a comment on the SAME file
            const billingPath = join(repo, "src", "billing.js");
            const v1 = "export function computeInvoiceTotal(amount, tax) {\n    return amount + tax;\n}\n";
            const v2 = `${v1}// trailing note\n`;
            writeFileSync(billingPath, v1);
            const post1 = await sendHook("agy-post-tool", {
                toolCall: {
                    name: "edit_file",
                    args: {
                        Path: billingPath,
                        Target: "export function computeInvoiceTotal(amount) {\n    return amount;\n}",
                        Replacement: "export function computeInvoiceTotal(amount, tax) {\n    return amount + tax;\n}",
                    },
                },
            });
            assert.deepEqual(post1, {});

            writeFileSync(billingPath, v2);
            const post2 = await sendHook("agy-post-tool", {
                toolCall: {
                    name: "edit_file",
                    args: {
                        Path: billingPath,
                        Target: "return amount + tax;\n}",
                        Replacement: "return amount + tax;\n}\n// trailing note",
                    },
                },
            });
            assert.deepEqual(post2, {});

            // 3. PreToolUse for run_command stays non-blocking and allows immediately
            const preCmd = await sendHook("agy-pre-tool", {
                toolCall: { name: "run_command", args: { CommandLine: "node --version" } },
            });
            assert.equal(preCmd.decision, "allow");

            // 4. PreInvocation drains deferred edit analysis and delivers the contract break
            const inv = await sendHook("agy-pre-invocation", {});
            const msg = inv.injectSteps?.[0]?.systemMessage?.systemMessage ?? "";
            assert.match(
                msg,
                /contract break: computeInvoiceTotal/,
                `noWorkers=${noWorkers}: missing PreInvocation break`,
            );
            assert.match(msg, /src\/cart\.js:L2/, `noWorkers=${noWorkers}: missing broken caller`);

            // 5. Stop drains and blocks once with contract check
            const stop = await sendHook("agy-stop", {
                fullyIdle: true,
                terminationReason: "NO_TOOL_CALL",
                executionNum: 0,
                continuationActive: false,
            });
            assert.equal(stop.decision, "continue");
            assert.match(stop.reason ?? "", /cart\.js:L2/);

            // Second stop allows without repeating
            const stop2 = await sendHook("agy-stop", {
                fullyIdle: true,
                terminationReason: "NO_TOOL_CALL",
                executionNum: 1,
                continuationActive: true,
            });
            assert.equal(stop2.decision, "allow");
        }
    });

    it("auto-builds a private per-socket native shim on pkgRoot hash mismatch and routes subsequent hooks natively", {
        skip: process.platform === "win32" || !detectCompiler() ? "needs POSIX + C compiler" : false,
    }, async (t) => {
        const sockDir = makeShortSocketDir(t, "w4-shim-");
        const sockPath = join(sockDir, "d.sock");
        const otherCache = makeTempDir(t);
        const mismatchedShim = join(otherCache, "plexer", "bin", "plexer-shim");
        const built = buildNativeShim({ pkgRoot: join(ROOT, "src"), outPath: mismatchedShim, force: true });
        // buildNativeShim expects src/native/plexer-shim.c under pkgRoot; simulate another pkgRoot by copying shim source
        assert.equal(built.ok, false);

        const fakeOtherPkg = makeTempDir(t);
        mkdirSync(join(fakeOtherPkg, "src", "native"), { recursive: true });
        writeFileSync(
            join(fakeOtherPkg, "src", "native", "plexer-shim.c"),
            readFileSync(join(ROOT, "src", "native", "plexer-shim.c")),
        );
        const mis = buildNativeShim({ pkgRoot: fakeOtherPkg, outPath: mismatchedShim, force: true });
        assert.equal(mis.ok, true, mis.reason);

        const daemon = await startDaemon({ socketPath: sockPath, pkgRoot: ROOT, codeStamp: "w4-shim" });
        t.after(async () => {
            await daemon.close();
            closeSqliteStores();
        });

        const hookEnv = {
            ...process.env,
            XDG_CACHE_HOME: otherCache,
            PLEXER_DAEMON_SOCK: sockPath,
            PLEXER_PKG_ROOT: ROOT,
            PLEXER_NO_DAEMON: "0",
            PLEXER_HOOK_NO_BUN: "1",
        };
        delete hookEnv.PLEXER_SHIM_BIN;

        // Hook #1 hits mismatched shim -> falls back cleanly AND triggers async private shim build in sockDir
        const first = await runCmd("sh", [RUNNER, HOOK_CLIENT, "agy-stop"], {
            cwd: ROOT,
            env: hookEnv,
            input: "{}",
        });
        assert.equal(first.status, 0, first.stderr);
        assert.deepEqual(JSON.parse(first.stdout), { decision: "allow" });

        const privateShim = join(sockDir, "plexer-shim");
        const deadline = Date.now() + 5000;
        while (!existsSync(privateShim) && Date.now() < deadline) {
            await new Promise((r) => setTimeout(r, 25));
        }
        assert.equal(existsSync(privateShim), true, "plexerd must build private socket-dir plexer-shim on mismatch");

        // Hook #2 runs with NO node/bun in PATH — succeeds purely via private native shim!
        const emptyBin = makeTempDir(t);
        symlinkSync("/bin/sh", join(emptyBin, "sh"));
        const nativeOnlyEnv = {
            ...hookEnv,
            PATH: emptyBin,
            PLEXER_HOOK_NO_BUN: "1",
        };
        const second = await runCmd("sh", [RUNNER, HOOK_CLIENT, "agy-stop"], {
            cwd: ROOT,
            env: nativeOnlyEnv,
            input: "{}",
        });
        assert.equal(second.status, 0, second.stderr);
        assert.deepEqual(JSON.parse(second.stdout), { decision: "allow" });
        assert.equal(second.stderr, "", "private native shim must not fall back to node");
    });

    it("preserves text-contract drift detection for config keys, CLI flags, and package.json while fast-pathing ordinary reads", (t) => {
        const repo = makeTempDir(t);
        mkdirSync(join(repo, "plexer"), { recursive: true });
        mkdirSync(join(repo, "docs"), { recursive: true });
        mkdirSync(join(repo, "src"), { recursive: true });
        writeFileSync(join(repo, "docs", "config.md"), "Set `MY_RETRY_LIMIT` or pass `--max-retries`.\n");
        const beforePy = 'DEFAULT_CONFIG = {\n    "MY_RETRY_LIMIT": 3,\n    "KEEP_KEY": 1,\n}\n';
        const afterPy = 'DEFAULT_CONFIG = {\n    "KEEP_KEY": 1,\n}\n';
        writeFileSync(join(repo, "src", "cfg.py"), afterPy);
        const cfgFindings = findStaleLinks({}, repo, {
            file: "src/cfg.py",
            beforeText: beforePy,
            afterText: afterPy,
            links: [{ path: "docs/config.md", relation: "doc_link" }],
        });
        assert.ok(
            cfgFindings.some((f) => f.path === "docs/config.md" && f.ref === "MY_RETRY_LIMIT"),
            "config key removal must still trigger findTextContractDrift",
        );

        writeFileSync(join(repo, "package.json"), '{"exports":{"./a":"./a.js"}}\n');
        writeFileSync(join(repo, "jsr.json"), '{"exports":{"./a":"./a.js","./b":"./b.js"}}\n');
        const pkgFindings = findStaleLinks({}, repo, {
            file: "package.json",
            beforeText: '{"exports":{"./a":"./a.js","./b":"./b.js"}}\n',
            afterText: '{"exports":{"./a":"./a.js"}}\n',
            links: [],
        });
        assert.ok(
            pkgFindings.some((f) => f.path === "jsr.json" && f.ref === "./b"),
            "package.json export removal must still detect sibling jsr.json drift",
        );

        const smallFile = join(repo, "src", "small.js");
        writeFileSync(smallFile, "line1\nline2\nline3\nline4\nline5\n");
        const state = { seenSpans: {}, seenMtimes: {} };
        recordReadPostTool({
            agyState: state,
            workspaceDirs: [repo],
            repoRoot: repo,
            targetPath: smallFile,
            toolArgs: { Path: smallFile, StartLine: 1, EndLine: 5 },
            input: { tool_response: "Showing lines 1-5 of 5" },
        });
        assert.deepEqual(state.seenSpans["src/small.js"], [[1, 5]]);
    });

    it("coalesces parallel same-file k=4 burst preserving earliest before, raises burst refresh debounce to 250ms, and flushes session on drain", async (t) => {
        // 1. Refresh debounce raises 40ms -> 250ms when editBurstCount >= 2 without breaking cooldown backoff
        const now = 500_000;
        assert.equal(computeRefreshDebounceMs(null, now), 40);
        assert.equal(computeRefreshDebounceMs(null, now, { editBurstCount: 1 }), 40);
        assert.equal(computeRefreshDebounceMs(null, now, { editBurstCount: 2 }), 250);
        assert.equal(computeRefreshDebounceMs(null, now, { editBurstCount: 5 }), 250);
        assert.equal(
            computeRefreshDebounceMs({ lastFinishMs: now - 500, burstCount: 1 }, now, { editBurstCount: 4 }),
            400,
        );

        // 2. Canonical filterFindingsToTouchedNewDebt dedupes pre-existing and filters to touched lines
        const filtered = filterFindingsToTouchedNewDebt(
            [
                { rule: "empty_catch", severity: "high", line: 2, endLine: 2, message: "old" },
                { rule: "empty_catch", severity: "high", line: 10, endLine: 10, message: "new" },
                { rule: "stray_debug_log", severity: "low", line: 20, endLine: 20, message: "untouched" },
            ],
            new Set([2, 10]),
            [{ rule: "empty_catch", severity: "high", line: 2, endLine: 2, message: "old" }],
        );
        assert.equal(filtered.length, 1);
        assert.equal(filtered[0].line, 10);

        // 3. Direct coalesceEditSnapshots preserves earliest before snapshot across 4 edits to the same file
        const repo = makeContractRepo(t);
        await buildGraph(repo, { graphOnly: true });
        resetEditBurstState();
        const billingPath = join(repo, "src", "billing.js");
        const v0 = readFileSync(billingPath, "utf8");
        const v1 = "export function computeInvoiceTotal(amount, tax) {\n    return amount + tax;\n}\n";
        const v2 = `${v1}// edit 2\n`;
        const v3 = `${v2}// edit 3\n`;
        const v4 = `${v3}// edit 4\n`;
        const agyState = { promptTurnCount: 1 };
        const snaps = [];
        for (const [prev, next] of [
            [v0, v1],
            [v1, v2],
            [v2, v3],
            [v3, v4],
        ]) {
            writeFileSync(billingPath, next);
            snaps.push(
                prepareAgyEditSnapshot(
                    [repo],
                    repo,
                    billingPath,
                    agyState,
                    { sessionId: "coal-1" },
                    {
                        Target: prev.trimEnd(),
                        Replacement: next.trimEnd(),
                    },
                ),
            );
        }
        assert.equal(snaps[0].coalescedBurst, false);
        assert.equal(snaps[1].coalescedBurst, true, "EDIT_BURST_THRESHOLD=2 should activate on edit #2");
        const coalesced = coalesceEditSnapshots(snaps);
        assert.equal(coalesced.length, 1);
        assert.equal(coalesced[0].beforeText, v0);
        assert.equal(coalesced[0].diskLines.join("\n"), v4);
        assert.equal(coalesced[0].coalescedCount, 4);

        // 4. End-to-end k=4 parallel burst over plexerd socket: lossless break detection + reliable disk flush on drain
        writeFileSync(billingPath, v0);
        const sockDir = makeShortSocketDir(t, "w7-k4-");
        const sockPath = join(sockDir, "d.sock");
        const daemon = await startDaemon({ socketPath: sockPath, pkgRoot: ROOT, codeStamp: "w7-k4" });
        t.after(async () => {
            await daemon.close();
            closeSqliteStores();
        });

        const sid = `w7-k4-burst-${Date.now()}`;
        const sendHook = async (event, input) => {
            const res = await ipc.sendRpc(
                sockPath,
                {
                    id: 1,
                    type: "hook",
                    event,
                    input: { conversationId: sid, workspacePaths: [repo], cwd: repo, ...input },
                },
                { rpcTimeoutMs: 10_000 },
            );
            assert.equal(res.ok, true, `${event} failed: ${res.stderr}`);
            return JSON.parse(res.stdout);
        };

        await sendHook("agy-pre-invocation", { prompt: "Add required tax parameter to computeInvoiceTotal" });
        const writes = [
            [v0, v1],
            [v1, v2],
            [v2, v3],
            [v3, v4],
        ];
        const burstPromises = [];
        for (const [prev, next] of writes) {
            writeFileSync(billingPath, next);
            burstPromises.push(
                sendHook("agy-post-tool", {
                    toolCall: {
                        name: "edit_file",
                        args: { Path: billingPath, Target: prev.trimEnd(), Replacement: next.trimEnd() },
                    },
                }),
            );
        }
        await Promise.all(burstPromises);

        // Drain on PreInvocation must deliver the contract break from v0 -> v4 AND flush session to disk
        const inv = await sendHook("agy-pre-invocation", {});
        const msg = inv.injectSteps?.[0]?.systemMessage?.systemMessage ?? "";
        assert.match(msg, /contract break: computeInvoiceTotal/);
        assert.match(msg, /src\/cart\.js:L2/);
        const flushed = readAgySession(sid);
        assert.ok(flushed.editedFilesInSession?.includes("src/billing.js"), "session must be flushed to disk on drain");

        // 5. BackgroundEditRunner hasInFlight and worker warm-graph cache reuse across consecutive calls
        const runner = createBackgroundEditRunner({ inProcessRefresh: false });
        t.after(() => runner.close());
        assert.equal(runner.hasInFlight(), false);
        const r1 = await runner.run({ snapshots: [coalesced[0]], stateSlice: {}, callOpts: { sessionId: "w7-r" } });
        assert.equal(r1?.ok, true);
        assert.match(r1.results[0]?.advisory ?? "", /src\/cart\.js:L2/);
        assert.equal(runner.hasInFlight(), false);
    });

    it("coalesceEditSnapshots recovers full beforeText when 2+ concurrent hooks read the same final disk state, and worker-failure fallback preserves absorbed snaps", async (t) => {
        const repo = makeTempDir(t);
        mkdirSync(join(repo, "src"), { recursive: true });
        execFileSync("git", ["init", "-q"], { cwd: repo });
        execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repo });
        execFileSync("git", ["config", "user.name", "Test"], { cwd: repo });
        const apiPath = join(repo, "src", "api.js");
        const callerPath = join(repo, "src", "caller.js");
        const v0 = [
            "export function keep(x) { return x; }",
            "export function target(a) { return a; }",
            "export function third(z) { return z; }",
            "",
        ].join("\n");
        writeFileSync(apiPath, v0);
        writeFileSync(
            callerPath,
            'import { target, third } from "./api.js";\nexport const out = target(1) + third(2);\n',
        );
        execFileSync("git", ["add", "."], { cwd: repo });
        execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repo });
        await buildGraph(repo, { graphOnly: true });
        t.after(() => closeSqliteStores());

        // Simulate 3 parallel edits all landing on disk BEFORE any of the 3 hooks read diskLines (all read v2)
        const v2 = [
            "export function keep(x) { return x + 1; }",
            "export function target(a, b) { return a + b; }",
            "export function third(z, extra) { return z + extra; }",
            "",
        ].join("\n");
        writeFileSync(apiPath, v2);
        resetEditBurstState();
        const st = { promptTurnCount: 1 };
        const snap1 = prepareAgyEditSnapshot(
            [repo],
            repo,
            apiPath,
            st,
            { sessionId: "conc-1" },
            {
                Target: "export function keep(x) { return x; }",
                Replacement: "export function keep(x) { return x + 1; }",
            },
        );
        const snap2 = prepareAgyEditSnapshot(
            [repo],
            repo,
            apiPath,
            st,
            { sessionId: "conc-1" },
            {
                Target: "export function target(a) { return a; }",
                Replacement: "export function target(a, b) { return a + b; }",
            },
        );
        const snap3 = prepareAgyEditSnapshot(
            [repo],
            repo,
            apiPath,
            st,
            { sessionId: "conc-1" },
            {
                Target: "export function third(z) { return z; }",
                Replacement: "export function third(z, extra) { return z + extra; }",
            },
        );

        // Both 2-way and 3-way concurrent merges must undo ALL chunks against v2 and recover v0
        const merged2 = coalesceEditSnapshots([snap1, snap2]);
        assert.equal(merged2.length, 1);
        assert.match(merged2[0].beforeText, /export function keep\(x\) \{ return x; \}/);
        assert.match(merged2[0].beforeText, /export function target\(a\) \{ return a; \}/);
        const analyzed2 = analyzeAgyEditSnapshotForWorker(merged2[0], {}, { sessionId: "conc-1" });
        assert.ok(
            analyzed2.contractBreakMsgs.some((m) => /target/.test(m)),
            `Edit #2 signature break must be detected on concurrent same-disk v2: ${JSON.stringify(analyzed2)}`,
        );

        const merged3 = coalesceEditSnapshots([snap1, snap2, snap3]);
        assert.equal(merged3.length, 1);
        assert.equal(merged3[0].beforeText, v0, "3-way concurrent same-disk coalesce must recover exact v0");
        const analyzed3 = analyzeAgyEditSnapshotForWorker(merged3[0], {}, { sessionId: "conc-1" });
        assert.ok(analyzed3.contractBreakMsgs.some((m) => /target/.test(m)));
        assert.ok(analyzed3.contractBreakMsgs.some((m) => /third/.test(m)));

        // Worker failure returning { ok: false, snapshots: absorbedCombined } must fall back using ALL absorbed snaps
        const store = new Map();
        const sid = "worker-fail-fallback";
        const tasks = [];
        handleAgyPostTool(
            {
                conversationId: sid,
                workspacePaths: [repo],
                cwd: repo,
                toolCall: {
                    name: "edit_file",
                    args: {
                        Path: apiPath,
                        Target: "export function keep(x) { return x; }",
                        Replacement: "export function keep(x) { return x + 1; }",
                    },
                },
            },
            {
                captureStdout: true,
                sessionStore: store,
                deferSessionTask: (fn) => tasks.push(fn),
                // Simulate BackgroundEditRunner absorbing snap2+snap3 then failing on timeout/crash
                runEditInWorker: async () => ({ ok: false, snapshots: merged3 }),
            },
        );
        for (const fn of tasks) await fn();
        assert.match(
            store.get(sid)?.pendingAdvisory ?? "",
            /contract break:.*(?:target|third)/,
            "in-process fallback must analyze absorbed snapshots returned on worker failure",
        );
    });

    it("surfaces coupled-test nudge via plexer test immediately after coalesced agy-post-tool edit (daemon sessionCache + pre-tool shell flush)", async (t) => {
        const repo = makeTempDir(t, "w7-gate8-nudge-");
        mkdirSync(join(repo, "src"), { recursive: true });
        mkdirSync(join(repo, "test"), { recursive: true });
        writeFileSync(join(repo, "package.json"), JSON.stringify({ name: "w7-gate8-nudge", type: "module" }), "utf8");
        const corePath = join(repo, "src", "core.js");
        const v0 = "export function computeTotal(x) {\n    return x * 2;\n}\n";
        const v1 = "export function computeTotal(x) {\n    const factor = 2;\n    return x * factor;\n}\n";
        writeFileSync(corePath, v0, "utf8");
        writeFileSync(
            join(repo, "test", "a.test.js"),
            'import test from "node:test";\nimport assert from "node:assert/strict";\nimport { computeTotal } from "../src/core.js";\ntest("a", () => assert.equal(computeTotal(2), 4));\n',
            "utf8",
        );
        writeFileSync(
            join(repo, "test", "b.test.js"),
            'import test from "node:test";\nimport assert from "node:assert/strict";\nimport { computeTotal } from "../src/core.js";\ntest("b", () => assert.equal(computeTotal(3), 6));\n',
            "utf8",
        );
        execFileSync("git", ["init", "-q"], { cwd: repo });
        execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repo });
        execFileSync("git", ["config", "user.name", "Test"], { cwd: repo });
        execFileSync("git", ["add", "."], { cwd: repo });
        execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repo });
        await buildGraph(repo, { force: true, quiet: true });

        const sockDir = makeShortSocketDir(t, "w7-g8-");
        const sockPath = join(sockDir, "d.sock");
        const sid = `w7-gate8-${process.pid}-${Date.now()}`;
        const daemon = await startDaemon({ socketPath: sockPath, pkgRoot: ROOT, codeStamp: "w7-g8" });
        t.after(async () => {
            await daemon.close();
            closeSqliteStores();
            rmSync(agySessionPath(sid), { force: true });
        });

        const sendHook = async (event, input) => {
            const res = await ipc.sendRpc(
                sockPath,
                {
                    id: 1,
                    type: "hook",
                    event,
                    input: { conversationId: sid, workspacePaths: [repo], cwd: repo, ...input },
                },
                { rpcTimeoutMs: 10_000 },
            );
            assert.equal(res.ok, true, `${event} failed: ${res.stderr}`);
            return res;
        };

        await sendHook("agy-pre-invocation", { prompt: "Refactor computeTotal in src/core.js" });
        writeFileSync(corePath, v1, "utf8");
        await sendHook("agy-post-tool", {
            toolCall: {
                name: "edit_file",
                args: { Path: corePath, Target: v0.trimEnd(), Replacement: v1.trimEnd() },
            },
        });

        // 1. Daemon-IPC `plexer test` reads editedFilesInPrompt immediately from daemon sessionCache before 150ms disk flush
        const cliRes = await ipc.sendRpc(
            sockPath,
            {
                id: 2,
                type: "cli",
                argv: ["test", "test/a.test.js"],
                cwd: repo,
                sessionId: sid,
            },
            { rpcTimeoutMs: 15_000 },
        );
        assert.equal(cliRes.exitCode, 0, cliRes.stderr || cliRes.stdout);
        assert.match(
            cliRes.stdout,
            /unrun coupled tests for edited files: test\/b\.test\.js — run `plexer test test\/b\.test\.js`/,
        );

        // 2. Out-of-process shell `run_command` triggers agy-pre-tool flush so disk session immediately reflects editedFilesInPrompt
        await sendHook("agy-pre-tool", {
            toolCall: {
                name: "run_command",
                args: { CommandLine: "plexer test test/a.test.js" },
            },
        });
        const onDisk = readAgySession(sid);
        assert.ok(
            Array.isArray(onDisk?.editedFilesInPrompt) &&
                onDisk.editedFilesInPrompt.some((entry) => String(entry).endsWith("src/core.js")),
            `expected agy-pre-tool(run_command) to flush editedFilesInPrompt to disk, got: ${JSON.stringify(onDisk?.editedFilesInPrompt)}`,
        );
    });
});
