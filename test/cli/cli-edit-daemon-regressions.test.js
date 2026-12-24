import '../helpers/surface-helpers.js';
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { parseCliArgv } from "../../src/cli/argv.js";
import { decodeBatchPayload } from "../../src/cli/batch.js";
import { runCli } from "../../src/cli/cli-main.js";
import { loadGraphCached } from "../../src/context/graph-store.js";
import {
    isMutatingBatchCli,
    MUTATING_BATCH_OPS,
    runSerializedForRepo,
    runSerializedForSession,
} from "../../src/daemon/plexerd.js";
import { moveFileOrDir } from "../../src/edit/move.js";
import { applyPlexerRename } from "../../src/edit/rename.js";
import { compressExecOutput, FAILURE_BUDGET_FLOOR_BYTES } from "../../src/exec/compress.js";
import { appendSpillHint } from "../../src/exec/filters/ansi.js";
import { runExecCommand } from "../../src/exec/run.js";
import { formatImpactTestResult } from "../../src/test-runner/impact-test.js";
import { buildGraph } from "../../src/graph/build.js";
import { sendDaemonRpc } from "../../src/util/socket-path.js";

const require = createRequire(import.meta.url);
const __dirname = dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = resolve(__dirname, "..", "..");
const BIN_PLEXER = join(PKG_ROOT, "bin", "plexer.js");
const hookClient = require(join(PKG_ROOT, "bin", "plexer-hook-client.cjs"));

function withTmpDir(prefix, fn) {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    try {
        return fn(dir);
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
}

async function withTmpDirAsync(prefix, fn) {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    try {
        return await fn(dir);
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
}

async function captureRunCli(args, cwd) {
    let stdout = "";
    let stderr = "";
    let exitCode = 0;
    try {
        await runCli(["node", "plexer", ...args], {
            isCaptured: true,
            cwd,
            writeOut: (s) => { stdout += String(s); },
            writeErr: (s) => { stderr += String(s); },
            exit: (code = 0) => {
                const err = new Error(`EXIT:${code}`);
                err.exitCode = Number(code) || 0;
                throw err;
            },
        });
    } catch (err) {
        if (err && typeof err.exitCode === "number") exitCode = err.exitCode;
        else throw err;
    }
    return { exitCode, stdout, stderr };
}

describe("Review fixes: CLI argv, health, batch, edit, exec, daemon & hook client", () => {
    it("#15 argv.js: grep -v foo does not print version; variadic --in a b + required pattern; rename --in; build -e <dir>; coalesced grep", async () => {
        await withTmpDirAsync("plexer-rf-argv-", async (repo) => {
            mkdirSync(join(repo, "a"), { recursive: true });
            mkdirSync(join(repo, "b"), { recursive: true });
            mkdirSync(join(repo, "src"), { recursive: true });

            // grep -v foo must NOT trigger version output
            const grepV = parseCliArgv(["node", "plexer", "grep", "-v", "foo"], { cwd: repo, version: "9.9.9" });
            assert.equal(grepV.type, "run");
            assert.equal(grepV.command, "grep");
            assert.deepEqual(grepV.positionals, ["-v", "foo"]);

            // Root -v still returns version
            const rootV = parseCliArgv(["node", "plexer", "-v"], { cwd: repo, version: "9.9.9" });
            assert.equal(rootV.type, "version");
            assert.equal(rootV.version, "9.9.9");

            // Variadic --in a b + required pattern
            const varIn = parseCliArgv(["node", "plexer", "grep", "--in", "a", "b", "myPattern"], { cwd: repo });
            assert.equal(varIn.type, "run");
            assert.deepEqual(varIn.opts.in, ["a", "b"]);
            assert.deepEqual(varIn.positionals, ["myPattern"]);

            // rename --in src/ <old> <new> preserves both required positionals
            const renIn = parseCliArgv(
                ["node", "plexer", "rename", "--in", "src/", "src/foo.js:oldFn", "newFn"],
                { cwd: repo },
            );
            assert.equal(renIn.type, "run");
            assert.deepEqual(renIn.opts.in, ["src/"]);
            assert.deepEqual(renIn.positionals, ["src/foo.js:oldFn", "newFn"]);

            // build -e js ts /tmp/repo stops before directory path token
            const buildExt = parseCliArgv(
                ["node", "plexer", "build", "-e", "js", "ts", "/tmp/some-repo"],
                { cwd: repo },
            );
            assert.equal(buildExt.type, "run");
            assert.deepEqual(buildExt.opts.extensions, ["js", "ts"]);
            assert.deepEqual(buildExt.positionals, ["/tmp/some-repo"]);

            // Coalesced batch greps with --in must not swallow path-like pattern "foo.js" into --in
            writeFileSync(join(repo, "src", "one.js"), 'export const ref1 = "foo.js";\n', "utf8");
            writeFileSync(join(repo, "src", "two.js"), 'export const ref2 = "bar.js";\n', "utf8");
            await buildGraph(repo, { force: true });

            const batchRes = await captureRunCli(
                ["batch", "grep --in src/ foo.js ;; grep --in src/ bar.js"],
                repo,
            );
            assert.equal(batchRes.exitCode, 0, batchRes.stderr);
            assert.match(batchRes.stdout, /foo\.js/);
            assert.match(batchRes.stdout, /bar\.js/);
        });
    });

    it("#18 & #61 move.js: rewrites multi-line ES imports/re-exports, rejects self-descendant dir move, and uses -- in git mv", async () => {
        await withTmpDirAsync("plexer-rf-move-", async (repo) => {
            mkdirSync(join(repo, "src", "dirA"), { recursive: true });
            writeFileSync(
                join(repo, "src", "old.js"),
                "export function alpha() { return 1; }\nexport function beta() { return 2; }\n",
                "utf8",
            );
            writeFileSync(
                join(repo, "src", "consumer.js"),
                [
                    "import {",
                    "  alpha, // comment with (parens) and ; and 'quotes'",
                    "  beta,",
                    '} from "./old.js";',
                    'const literal = "import { alpha } from \'./old.js\'";',
                    "export function run() { return alpha() + beta() + literal.length; }",
                ].join("\n") + "\n",
                "utf8",
            );
            writeFileSync(
                join(repo, "src", "barrel.js"),
                [
                    "export {",
                    "  alpha,",
                    "  beta,",
                    '} from "./old.js";',
                ].join("\n") + "\n",
                "utf8",
            );
            writeFileSync(join(repo, "src", "dirA", "child.js"), "export const x = 1;\n", "utf8");

            await buildGraph(repo, { force: true });
            const graph = loadGraphCached(join(repo, "plexer"));

            // #18: multi-line ES import and re-export rewritten; string literal untouched
            const moveRes = moveFileOrDir(repo, graph, "src/old.js", "src/moved/new.js", { rebuildGraph: false });
            assert.equal(moveRes.files_moved, 1);
            const consumerText = readFileSync(join(repo, "src", "consumer.js"), "utf8");
            assert.match(consumerText, /\} from "\.\/moved\/new\.js";/);
            assert.match(consumerText, /const literal = "import \{ alpha \} from '\.\/old\.js'";/);
            const barrelText = readFileSync(join(repo, "src", "barrel.js"), "utf8");
            assert.match(barrelText, /\} from "\.\/moved\/new\.js";/);

            // #61a: self-descendant directory move rejected BEFORE any mkdirSync mutation
            await buildGraph(repo, { force: true });
            const graph2 = loadGraphCached(join(repo, "plexer"));
            assert.throws(
                () => moveFileOrDir(repo, graph2, "src/dirA", "src/dirA/sub"),
                /Cannot move directory into itself or a descendant/,
            );
            assert.equal(existsSync(join(repo, "src", "dirA", "sub")), false, "must not mutate source dir");

            // Also reject when descendant directory already exists
            mkdirSync(join(repo, "src", "dirA", "nested"), { recursive: true });
            assert.throws(
                () => moveFileOrDir(repo, graph2, "src/dirA", "src/dirA/nested"),
                /Cannot move directory into itself or a descendant/,
            );
        });

        // #61b: dash-prefixed filename in a git worktree uses `git mv --`
        await withTmpDirAsync("plexer-rf-gitmv-", async (repo) => {
            execFileSync("git", ["init", "-q"], { cwd: repo });
            execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repo });
            execFileSync("git", ["config", "user.name", "Test"], { cwd: repo });
            writeFileSync(join(repo, "-dashfile.js"), "export const dash = 1;\n", "utf8");
            execFileSync("git", ["add", "--", "-dashfile.js"], { cwd: repo });
            execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repo });

            await buildGraph(repo, { force: true });
            const graph = loadGraphCached(join(repo, "plexer"));
            const res = moveFileOrDir(repo, graph, "-dashfile.js", "cleanfile.js", { rebuildGraph: false });
            assert.equal(res.files_moved, 1);
            assert.equal(res.move_method, "git_mv");
            assert.equal(existsSync(join(repo, "cleanfile.js")), true);
            assert.equal(existsSync(join(repo, "-dashfile.js")), false);
        });
    });

    it("#19 & #20 rename.js: CJS module.exports/require + object shorthand rename; barrel-reexport protects unrelated locals", async () => {
        await withTmpDirAsync("plexer-rf-rename-cjs-", async (repo) => {
            mkdirSync(join(repo, "src"), { recursive: true });
            writeFileSync(
                join(repo, "src", "mod.cjs"),
                [
                    "function calcTotal(x) {",
                    "    return x * 2;",
                    "}",
                    "module.exports = { calcTotal };",
                ].join("\n") + "\n",
                "utf8",
            );
            writeFileSync(
                join(repo, "src", "use-destruct.cjs"),
                [
                    "const { calcTotal } = require('./mod.cjs');",
                    "function run(n) {",
                    "    const other = { calcTotal: 99 };",
                    "    const { calcTotal: extracted } = other;",
                    "    return { calcTotal, val: calcTotal(n), extracted };",
                    "}",
                    "module.exports = { run };",
                ].join("\n") + "\n",
                "utf8",
            );
            writeFileSync(
                join(repo, "src", "use-ns.cjs"),
                [
                    "const modNs = require('./mod.cjs');",
                    "function callNs(n) { return modNs.calcTotal(n); }",
                    "module.exports = { callNs };",
                ].join("\n") + "\n",
                "utf8",
            );

            await buildGraph(repo, { force: true });
            const res = await applyPlexerRename(repo, "src/mod.cjs:calcTotal", "computeSum");
            assert.equal(res.ok, true, res.error);

            const modText = readFileSync(join(repo, "src", "mod.cjs"), "utf8");
            assert.match(modText, /function computeSum\(x\)/);
            assert.match(modText, /module\.exports = \{ computeSum \};/);

            const destText = readFileSync(join(repo, "src", "use-destruct.cjs"), "utf8");
            assert.match(destText, /const \{ computeSum \} = require\('\.\/mod\.cjs'\);/);
            assert.match(destText, /const other = \{ calcTotal: 99 \};/);
            assert.match(destText, /const \{ calcTotal: extracted \} = other;/);
            assert.match(destText, /return \{ calcTotal: computeSum, val: computeSum\(n\), extracted \};/);

            const nsText = readFileSync(join(repo, "src", "use-ns.cjs"), "utf8");
            assert.match(nsText, /return modNs\.computeSum\(n\);/);

            // Verify renamed CJS code executes cleanly at runtime with zero ReferenceErrors
            const checkOut = execFileSync(
                process.execPath,
                [
                    "-e",
                    `const d = require(${JSON.stringify(join(repo, "src", "use-destruct.cjs"))});` +
                    `const n = require(${JSON.stringify(join(repo, "src", "use-ns.cjs"))});` +
                    `const r = d.run(5);` +
                    `console.log(JSON.stringify({ val: r.val, extracted: r.extracted, fnType: typeof r.calcTotal, ns: n.callNs(7) }));`,
                ],
                { encoding: "utf8" },
            );
            assert.deepEqual(JSON.parse(checkOut.trim()), {
                val: 10,
                extracted: 99,
                fnType: "function",
                ns: 14,
            });
        });

        // #20: barrel re-export must NOT bypass import guard for unrelated locals; multi-line export { ... } from works
        await withTmpDirAsync("plexer-rf-rename-barrel-", async (repo) => {
            mkdirSync(join(repo, "src"), { recursive: true });
            writeFileSync(join(repo, "src", "a.js"), "export function foo() { return 1; }\n", "utf8");
            writeFileSync(join(repo, "src", "b.js"), "export function bar() { return 2; }\n", "utf8");
            writeFileSync(
                join(repo, "src", "index.js"),
                "export * from './a.js';\nexport * from './b.js';\n",
                "utf8",
            );
            writeFileSync(
                join(repo, "src", "named-barrel.js"),
                "export {\n  foo,\n} from './a.js';\n",
                "utf8",
            );
            writeFileSync(
                join(repo, "src", "consumer.js"),
                "import { bar } from './index.js';\nexport function work(foo) { return foo + bar(); }\n",
                "utf8",
            );

            await buildGraph(repo, { force: true });
            const res = await applyPlexerRename(repo, "src/a.js:foo", "baz");
            assert.equal(res.ok, true, res.error);

            assert.match(readFileSync(join(repo, "src", "a.js"), "utf8"), /export function baz\(\)/);
            assert.match(readFileSync(join(repo, "src", "named-barrel.js"), "utf8"), /export \{\n  baz,\n\} from '\.\/a\.js';/);
            const consumerAfter = readFileSync(join(repo, "src", "consumer.js"), "utf8");
            assert.equal(
                consumerAfter,
                "import { bar } from './index.js';\nexport function work(foo) { return foo + bar(); }\n",
                "unrelated local parameter 'foo' in barrel consumer must NOT be renamed",
            );
        });
    });

    it("reports exit status without claiming success for hidden failures and empty test runs", () => {
        const noise = Array.from({ length: 100 }, (_, i) => `✔ passing case ${i}`);
        for (const marker of ["  ✖ broken invoice", "  --- FAIL: TestInvoice", "No tests found", "collected 0 items", "4 pending", "ℹ skipped 19", "ok 1 - invoice # SKIP", "AssertionError: mismatch"]) {
            const raw = [...noise, marker, ...noise, "wrapper complete"].join("\n");
            const result = compressExecOutput("npm test", raw, { exitCode: 0, maxBytes: 1500 });
            assert.ok(result.text.includes(marker), result.text);
            assert.doesNotMatch(result.text, /test PASS|test FAIL \(exit 0\)/);
            assert.ok(result.compressedBytes <= 1500 && result.truncated);
            assert.match(formatImpactTestResult({ ok: true, output: result.text }), /\[plexer test\] exit 0/);
            assert.match(formatImpactTestResult({ ok: true, output: "1 passed", rawOutput: raw + "\n1 passed" }), /\[plexer test\] exit 0/);
        }
        const go = compressExecOutput("go test -v", [...noise, "PASS"].join("\n"));
        assert.match(go.text, /^PASS$/m);
        const tap = "ok 1 - handles pending changes\n  duration_ms: 1\n# pass 1\n# fail 0\n# todo 0\n# duration_ms 2";
        assert.match(formatImpactTestResult({ ok: true, output: tap }), /\[plexer test\] PASS/);
        const summary = compressExecOutput("node --test", [...noise, tap].join("\n")).text;
        assert.doesNotMatch(summary, /handles pending changes|duration_ms:/);
        assert.match(summary, /# pass 1\n# fail 0\n# todo 0\n# duration_ms 2/);
        const flood = Array.from({ length: 500 }, (_, i) => "  ✖ failure " + i).join("\n");
        const capped = compressExecOutput("npm test", flood, { maxBytes: 1500, spillPath: "full.log" });
        assert.ok(capped.compressedBytes <= 1500 && capped.truncated);
        assert.match(capped.text, /full\.log/);
    });

    it("#21 & #22 exec/compress.js & exec/run.js: tail-preserving truncation with spillHint, failure floor, and boilerplate tail", async () => {
        // #21a: failing output > 12KB with spillPath preserves final 25 tail lines and summary
        const manyErrors = [];
        for (let i = 1; i <= 300; i++) {
            manyErrors.push(`FAIL test/suite-${i}.test.js`);
            manyErrors.push(`  AssertionError: expected ${i} to equal ${i + 1} (${"x".repeat(40)})`);
        }
        for (let i = 1; i <= 24; i++) {
            manyErrors.push(`FINAL_TAIL_MARKER_${i}`);
        }
        manyErrors.push("ℹ fail 300");

        const comp = compressExecOutput("node --test", manyErrors.join("\n"), {
            exitCode: 1,
            maxBytes: 6000,
            spillPath: "/tmp/fake-spill.log",
        });
        assert.equal(comp.truncated, true);
        assert.ok(comp.compressedBytes <= FAILURE_BUDGET_FLOOR_BYTES, `expected <= ${FAILURE_BUDGET_FLOOR_BYTES}, got ${comp.compressedBytes}`);
        assert.match(comp.text, /FINAL_TAIL_MARKER_24/);
        assert.match(comp.text, /ℹ fail 300/);
        assert.match(comp.text, /\/tmp\/fake-spill\.log/);

        // #21b: failing output with unrecognized error followed by 30+ boilerplate lines must NOT return empty body
        const boilerFail = [
            "unrecognized custom crash: kaboom in worker 7",
            ...Array.from({ length: 40 }, (_, i) => `✔ passing step ${i + 1}`),
        ];
        const compBoiler = compressExecOutput("npm test", boilerFail.join("\n"), {
            exitCode: 1,
            maxBytes: 6000,
        });
        assert.match(compBoiler.text, /unrecognized custom crash: kaboom in worker 7/);
        assert.match(compBoiler.text, /40 passing\/setup lines collapsed/);

        // Pure boilerplate tail on exit 1 also keeps raw tail lines
        const pureBoiler = Array.from({ length: 100 }, (_, i) => `✔ passing step ${i + 1}`);
        const compPure = compressExecOutput("npm test", pureBoiler.join("\n"), {
            exitCode: 1,
            maxBytes: 6000,
        });
        assert.match(compPure.text, /100 passing\/setup lines collapsed/);

        // #22: appendSpillHint trims from middle, preserving head AND tail
        const bigText = [
            "HEAD_LINE_001",
            ...Array.from({ length: 200 }, (_, i) => `middle line ${i} ${"z".repeat(40)}`),
            "TAIL_SUMMARY_999",
        ].join("\n");
        const hinted = appendSpillHint(bigText, "[full 99999B saved: /tmp/x.log — inspect with read_file]", 1500);
        assert.match(hinted, /HEAD_LINE_001/);
        assert.match(hinted, /TAIL_SUMMARY_999/);
        assert.match(hinted, /\/tmp\/x\.log/);

        // #22 end-to-end: runExecCommand on failing >14KB output with maxBytes=6000 preserves tail + summary + spill hint
        let capturedOut = "";
        const script = [
            "for (let i = 1; i <= 260; i++) console.log('FAIL case-' + i + ' AssertionError: ' + 'y'.repeat(50));",
            "for (let i = 1; i <= 24; i++) console.log('EXEC_TAIL_SENTINEL_' + i);",
            "console.log('Summary: 260 failed');",
            // process.exit() would truncate Node's own piped output under load.
            "process.exitCode = 1;",
        ].join(" ");
        const execRes = await runExecCommand(
            ["--max-bytes", "6000", "--no-cache", "--", process.execPath, "-e", script],
            {
                out: (s) => { capturedOut += s; },
                err: () => {},
            },
        );
        assert.equal(execRes.exitCode, 1);
        assert.match(capturedOut, /EXEC_TAIL_SENTINEL_24/);
        assert.match(capturedOut, /Summary: 260 failed/);
        assert.match(capturedOut, /inspect with read_file/);
    });

    it("#16 & #17 plexerd.js: rejected serialized tasks do not trigger unhandledRejection; MUTATING_BATCH_OPS includes move & skips --json", async () => {
        // #16: rejection in runSerializedForRepo and runSerializedForSession must NOT fire unhandledRejection
        const unhandled = [];
        const onUnhandled = (reason) => unhandled.push(reason);
        process.on("unhandledRejection", onUnhandled);
        try {
            const state = {
                repoRefreshChains: new Map(),
                sessionChains: new Map(),
            };

            await assert.rejects(
                () => runSerializedForRepo(state, "/tmp/demo-repo", async () => {
                    throw new Error("boom-repo");
                }),
                /boom-repo/,
            );
            const repoAfter = await runSerializedForRepo(state, "/tmp/demo-repo", async () => "ok-repo");
            assert.equal(repoAfter, "ok-repo");

            await assert.rejects(
                () => runSerializedForSession(state, "sess-1", async () => {
                    throw new Error("boom-session");
                }),
                /boom-session/,
            );
            const sessAfter = await runSerializedForSession(state, "sess-1", async () => "ok-session");
            assert.equal(sessAfter, "ok-session");

            // Flush microtasks/timers so any unhandledRejection would surface
            await new Promise((r) => setTimeout(r, 20));
            assert.equal(unhandled.length, 0, `unexpected unhandledRejection: ${unhandled.join(", ")}`);
            assert.equal(state.repoRefreshChains.size, 0);
            assert.equal(state.sessionChains.size, 0);
        } finally {
            process.off("unhandledRejection", onUnhandled);
        }

        // #17: MUTATING_BATCH_OPS includes 'move' and isMutatingBatchCli skips --json/--stdin/--max-bytes
        assert.equal(MUTATING_BATCH_OPS.has("move"), true);
        assert.equal(MUTATING_BATCH_OPS.has("patch"), true);
        assert.equal(MUTATING_BATCH_OPS.has("rename"), true);

        const rt = { decodeBatchPayload };
        assert.equal(isMutatingBatchCli(rt, "batch", ["batch", "move src/a.js src/b.js", "callers foo"]), true);
        assert.equal(isMutatingBatchCli(rt, "batch", ["batch", "--json", "patch src/a.js:foo --body x"]), true);
        assert.equal(isMutatingBatchCli(rt, "batch", ["batch", "--max-bytes", "4096", "--json", "rename foo bar"]), true);
        assert.equal(isMutatingBatchCli(rt, "batch", ["batch", "--stdin"], "move src/a.js src/b.js\n"), true);
        assert.equal(isMutatingBatchCli(rt, "batch", ["batch", "--json", "ask foo ;; grep bar"]), false);
    });

    it("#10 & #51 plexer-hook-client.cjs: TURN0_EVENTS includes 'prompt' and forwards all PLEXER_* enable overrides + TTL", () => {
        assert.equal(hookClient.TURN0_EVENTS.has("prompt"), true);

        const reqEnable = hookClient.buildHookRequest({
            event: "prompt",
            parsedInput: { prompt: "hi" },
            version: "1.0.0",
            pkgRoot: PKG_ROOT,
            env: {
                PLEXER_EXEC_COMPRESS: "1",
                PLEXER_EXEC_CACHE: "1",
                PLEXER_EXEC_CACHE_TTL_MS: "15000",
                PLEXER_SYNTAX_GUARD: "1",
                PLEXER_DOSSIER: "1",
                PLEXER_TURN2_STARVATION: "1",
                PLEXER_ANTI_DOUBLE_PAY: "1",
                PLEXER_TERSE: "0",
            },
        });
        assert.equal(reqEnable.envFlags.execCompress, true);
        assert.equal(reqEnable.envFlags.execCache, true);
        assert.equal(reqEnable.envFlags.execCacheTtlMs, 15000);
        assert.equal(reqEnable.envFlags.syntaxGuard, true);
        assert.equal(reqEnable.envFlags.dossier, true);
        assert.equal(reqEnable.envFlags.turn2Starvation, true);
        assert.equal(reqEnable.envFlags.antiDoublePayTurn0, true);
        assert.equal(reqEnable.envFlags.terse, false);
        assert.equal(reqEnable.envFlags.middlewareEnv.PLEXER_SYNTAX_GUARD, "1");
        assert.equal(reqEnable.envFlags.middlewareEnv.PLEXER_EXEC_CACHE_TTL_MS, "15000");

        // Disable env takes precedence over enable env
        const reqDisableWins = hookClient.buildHookRequest({
            event: "prompt",
            parsedInput: {},
            version: "1.0.0",
            pkgRoot: PKG_ROOT,
            env: {
                PLEXER_SYNTAX_GUARD: "1",
                PLEXER_NO_SYNTAX_GUARD: "1",
            },
        });
        assert.equal(reqDisableWins.envFlags.noSyntaxGuard, true);
        assert.equal(reqDisableWins.envFlags.syntaxGuard, false);
    });

    it("#60 admin.js & argv.js: plexer health forwards global --dir and strips trailing --no-daemon/--session", async () => {
        await withTmpDirAsync("plexer-rf-health-", async (repo) => {
            const customCtx = mkdtempSync(join(tmpdir(), "plexer-rf-hctx-"));
            try {
                execFileSync("git", ["init", "-q"], { cwd: repo });
                execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repo });
                execFileSync("git", ["config", "user.name", "Test"], { cwd: repo });
                mkdirSync(join(repo, "src"), { recursive: true });
                writeFileSync(join(repo, "src", "ok.js"), "export function greet(x) { return x; }\n", "utf8");
                execFileSync("git", ["add", "."], { cwd: repo });
                execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repo });
                await buildGraph(repo, { force: true, contextDir: customCtx });

                // Verify argv parsing with trailing global flags
                const parsedTrailing = parseCliArgv(
                    ["node", "plexer", "health", "check", "--dir", customCtx, "--no-daemon", "--session", "s-99"],
                    { cwd: repo },
                );
                assert.equal(parsedTrailing.type, "run");
                assert.equal(parsedTrailing.command, "health");
                assert.equal(parsedTrailing.globalOpts.dir, customCtx);
                assert.equal(parsedTrailing.globalOpts.daemon, false);
                assert.equal(parsedTrailing.globalOpts.session, "s-99");
                assert.deepEqual(parsedTrailing.restArgs, ["check"]);

                // Run end-to-end with global --dir BEFORE health AND trailing --no-daemon/--session
                const resBefore = await captureRunCli(
                    ["--dir", customCtx, "health", "check", "--no-daemon", "--session", "s-99"],
                    repo,
                );
                assert.equal(resBefore.exitCode, 0, `stderr=${resBefore.stderr} stdout=${resBefore.stdout}`);
                assert.doesNotMatch(resBefore.stderr, /Unknown health option/);

                // Run end-to-end with --dir AFTER health AND trailing --no-daemon
                const resAfter = await captureRunCli(
                    ["health", "--dir", customCtx, "--no-daemon"],
                    repo,
                );
                assert.equal(resAfter.exitCode, 0, `stderr=${resAfter.stderr} stdout=${resAfter.stdout}`);
                assert.doesNotMatch(resAfter.stderr, /Unknown health option/);
            } finally {
                rmSync(customCtx, { recursive: true, force: true });
            }
        });
    });

    it("#11 & #52 bin/plexer.js + plexerd: batch --stdin and >64KB piped stdout succeed through active daemon", async () => {
        await withTmpDirAsync("plexer-rf-daemon-batch-", async (repo) => {
            mkdirSync(join(repo, "src"), { recursive: true });
            // Create a >80KB file so `plexer read --full` exceeds the 64KB OS pipe buffer
            const bigLines = Array.from({ length: 1600 }, (_, i) => `export const BIG_CONST_${i} = "${"a".repeat(45)}_${i}";`);
            writeFileSync(join(repo, "src", "big.js"), `${bigLines.join("\n")}\nexport const SENTINEL_END = 42;\n`, "utf8");
            writeFileSync(join(repo, "src", "small.js"), "export function helloBatch() { return 'ok'; }\n", "utf8");
            await buildGraph(repo, { force: true });

            const sockDir = mkdtempSync(join(tmpdir(), "plexer-rf-sock-"));
            const sockPath = join(sockDir, "plexerd.sock");
            const daemonEnv = { ...process.env, PLEXER_DAEMON_SOCK: sockPath };
            delete daemonEnv.PLEXER_NO_DAEMON;

            const daemon = spawn(process.execPath, [BIN_PLEXER, "_daemon"], {
                cwd: repo,
                env: daemonEnv,
                stdio: "ignore",
            });
            try {
                // Wait for daemon socket to become ready
                const deadline = Date.now() + 5000;
                let ready = false;
                while (Date.now() < deadline) {
                    if (existsSync(sockPath)) {
                        const ping = await sendDaemonRpc(sockPath, { id: 1, type: "ping" }, { connectTimeoutMs: 100, rpcTimeoutMs: 300 }).catch(() => null);
                        if (ping?.ok) {
                            ready = true;
                            break;
                        }
                    }
                    await new Promise((r) => setTimeout(r, 30));
                }
                assert.equal(ready, true, "plexerd test daemon did not become ready");

                // #11a: `plexer batch --stdin` with active daemon
                const batchStdin = spawnSync(
                    process.execPath,
                    [BIN_PLEXER, "batch", "--stdin"],
                    {
                        cwd: repo,
                        env: daemonEnv,
                        input: "ask helloBatch\ngrep SENTINEL_END\n",
                        encoding: "utf8",
                    },
                );
                assert.equal(batchStdin.status, 0, `stderr=${batchStdin.stderr}`);
                assert.match(batchStdin.stdout, /helloBatch/);
                assert.match(batchStdin.stdout, /SENTINEL_END/);

                // #11b: piped `plexer batch` without --stdin flag
                const batchPiped = spawnSync(
                    process.execPath,
                    [BIN_PLEXER, "batch"],
                    {
                        cwd: repo,
                        env: daemonEnv,
                        input: "ask helloBatch\n",
                        encoding: "utf8",
                    },
                );
                assert.equal(batchPiped.status, 0, `stderr=${batchPiped.stderr}`);
                assert.match(batchPiped.stdout, /helloBatch/);

                // #52: >64KB piped output served by plexerd must not truncate
                const bigRead = spawnSync(
                    process.execPath,
                    [BIN_PLEXER, "read", "src/big.js:L1-L1605", "--full", "--limit", "2000"],
                    {
                        cwd: repo,
                        env: daemonEnv,
                        encoding: "utf8",
                        maxBuffer: 10 * 1024 * 1024,
                    },
                );
                assert.equal(bigRead.status, 0, `stderr=${bigRead.stderr}`);
                assert.ok(Buffer.byteLength(bigRead.stdout, "utf8") > 70000, `expected >70KB, got ${Buffer.byteLength(bigRead.stdout, "utf8")}`);
                assert.match(bigRead.stdout, /SENTINEL_END = 42/);
            } finally {
                await sendDaemonRpc(sockPath, { id: 99, type: "shutdown" }, { connectTimeoutMs: 100, rpcTimeoutMs: 300 }).catch(() => null);
                daemon.kill("SIGTERM");
                rmSync(sockDir, { recursive: true, force: true });
            }
        });
    });
});
