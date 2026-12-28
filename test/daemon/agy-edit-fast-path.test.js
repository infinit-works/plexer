import "../helpers/surface-helpers.js";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";
import { startDaemon } from "../../src/daemon/plexerd.js";
import { buildGraph } from "../../src/graph/build.js";
import { findStaleLinks } from "../../src/hooks/engine/contract-checks.js";
import { recordReadPostTool } from "../../src/hooks/engine/post-tool/shell-read.js";
import { closeSqliteStores } from "../../src/storage/sqlite-store.js";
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
});
