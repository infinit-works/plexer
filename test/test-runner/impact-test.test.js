import "../helpers/surface-helpers.js";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { describe, it } from "node:test";
import { parseCliArgv } from "../../src/cli/argv.js";
import { runCli } from "../../src/cli/cli-main.js";
import { buildGraph } from "../../src/graph/build.js";
import {
    formatTargetedTestCommand,
    resolveCargoTestTarget,
    resolveCargoWorkspacePackage,
} from "../../src/config/test-runner.js";
import { detectTestRunner, formatImpactTestResult, runImpactTests } from "../../src/test-runner/impact-test.js";

function withTmpRepo(prefix, fn) {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    try {
        return fn(dir);
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
}

async function withTmpRepoAsync(prefix, fn) {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    try {
        return await fn(dir);
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
}

async function runCliCaptured(argv, cwd) {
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
        });
    } catch (err) {
        if (err instanceof ExitSig) exitCode = err.code;
        else throw err;
    }
    return { stdout, stderr, exitCode };
}

describe("plexer test: pass-through flags, runner detection, 1-line pass, failure never_worse & spill", () => {
    it("parses pass-through runner flags after -- and direct filter flags on `plexer test`", () => {
        const p1 = parseCliArgv(["node", "plexer", "test", "--", "-k", "retry", "-v"]);
        assert.equal(p1.type, "run");
        assert.deepEqual(p1.positionals, []);
        assert.deepEqual(p1.extraArgs, ["-k", "retry", "-v"]);

        const p2 = parseCliArgv(["node", "plexer", "test", "tests/test_x.py", "--", "-v", "--maxfail=1"]);
        assert.equal(p2.type, "run");
        assert.deepEqual(p2.positionals, ["tests/test_x.py"]);
        assert.deepEqual(p2.extraArgs, ["-v", "--maxfail=1"]);

        const p3 = parseCliArgv(["node", "plexer", "test", "-k", "auth", "-v"]);
        assert.equal(p3.type, "run");
        assert.equal(p3.opts.filter, "auth");
        assert.equal(p3.opts.verbose, true);

        const p4 = parseCliArgv(["node", "plexer", "test", "-run", "TestRetry"]);
        assert.equal(p4.type, "run");
        assert.equal(p4.opts.goRun, "TestRetry");

        const p5 = parseCliArgv(["node", "plexer", "test", "--grep", "invoice"]);
        assert.equal(p5.type, "run");
        assert.equal(p5.opts.grep, "invoice");
    });

    it("detects uv run pytest, poetry run pytest, and delegated/pnpm package.json test scripts", () => {
        const fakeBinDir = mkdtempSync(join(tmpdir(), "plexer-fake-bins-"));
        const prevPath = process.env.PATH;
        try {
            for (const name of ["uv", "poetry"]) {
                const p = join(fakeBinDir, name);
                writeFileSync(p, "#!/bin/sh\nexit 0\n", "utf8");
                chmodSync(p, 0o755);
            }
            process.env.PATH = `${fakeBinDir}${delimiter}${prevPath || ""}`;

            // uv.lock -> uv run pytest
            withTmpRepo("plexer-uv-", (repo) => {
                writeFileSync(join(repo, "pyproject.toml"), '[project]\nname = "demo"\n', "utf8");
                writeFileSync(join(repo, "uv.lock"), "version = 1\n", "utf8");
                const det = detectTestRunner(repo);
                assert.equal(det.kind, "pytest");
                assert.equal(det.name, "uv run pytest");
                assert.equal(det.fullCommand, "uv run pytest");
                assert.deepEqual(det.baseArgs, ["run", "pytest"]);
                assert.equal(det.supportsFileArgs, true);
            });

            // poetry.lock -> poetry run pytest
            withTmpRepo("plexer-poetry-", (repo) => {
                writeFileSync(join(repo, "pyproject.toml"), '[tool.poetry]\nname = "demo"\n', "utf8");
                writeFileSync(join(repo, "poetry.lock"), "", "utf8");
                const det = detectTestRunner(repo);
                assert.equal(det.kind, "pytest");
                assert.equal(det.name, "poetry run pytest");
                assert.deepEqual(det.baseArgs, ["run", "pytest"]);
                assert.equal(det.supportsFileArgs, true);
            });

            // Local .venv/bin/pytest takes priority over uv.lock
            withTmpRepo("plexer-uv-venv-", (repo) => {
                mkdirSync(join(repo, ".venv", "bin"), { recursive: true });
                const venvPytest = join(repo, ".venv", "bin", "pytest");
                writeFileSync(venvPytest, "#!/bin/sh\nexit 0\n", "utf8");
                chmodSync(venvPytest, 0o755);
                writeFileSync(join(repo, "pyproject.toml"), '[project]\nname = "demo"\n', "utf8");
                writeFileSync(join(repo, "uv.lock"), "version = 1\n", "utf8");
                const det = detectTestRunner(repo);
                assert.equal(det.kind, "pytest");
                assert.ok(det.cmd.endsWith(".venv/bin/pytest"));
            });

            // Delegated package.json scripts and pnpm/bunx/yarn wrappers keep supportsFileArgs: true
            for (const pkg of [
                { scripts: { test: "npm run test:unit", "test:unit": "vitest run" } },
                { scripts: { test: "pnpm vitest run" } },
                { scripts: { test: "bunx vitest run" } },
            ]) {
                withTmpRepo("plexer-pkg-vitest-", (repo) => {
                    writeFileSync(join(repo, "package.json"), JSON.stringify(pkg), "utf8");
                    const det = detectTestRunner(repo);
                    assert.equal(det.kind, "vitest");
                    assert.equal(det.supportsFileArgs, true);
                });
            }

            withTmpRepo("plexer-pkg-node-delegated-", (repo) => {
                writeFileSync(
                    join(repo, "package.json"),
                    JSON.stringify({ scripts: { test: "pnpm run test:node", "test:node": "node --test" } }),
                    "utf8",
                );
                const det = detectTestRunner(repo);
                assert.equal(det.kind, "node-test");
                assert.equal(det.supportsFileArgs, true);
            });

            withTmpRepo("plexer-pkg-jest-yarn-", (repo) => {
                writeFileSync(join(repo, "package.json"), JSON.stringify({ scripts: { test: "yarn jest" } }), "utf8");
                const det = detectTestRunner(repo);
                assert.equal(det.kind, "jest");
                assert.equal(det.supportsFileArgs, true);
            });
        } finally {
            process.env.PATH = prevPath;
            rmSync(fakeBinDir, { recursive: true, force: true });
        }
    });

    it("runs explicit targets, directories, and pass-through filters; emits 1-line pass and never_worse spill on fail", async () => {
        await withTmpRepoAsync("plexer-impact-run-", async (repo) => {
            mkdirSync(join(repo, "src"), { recursive: true });
            mkdirSync(join(repo, "test", "unit"), { recursive: true });
            writeFileSync(
                join(repo, "package.json"),
                JSON.stringify({ name: "impact-demo", type: "module", scripts: { test: "node --test" } }),
                "utf8",
            );
            writeFileSync(join(repo, "src", "calc.js"), "export function sum(a, b) { return a + b; }\n", "utf8");
            writeFileSync(
                join(repo, "test", "unit", "calc.test.js"),
                [
                    'import test from "node:test";',
                    'import assert from "node:assert/strict";',
                    'import { sum } from "../../src/calc.js";',
                    'test("adds positive numbers", () => { assert.equal(sum(2, 3), 5); });',
                    'test("adds negative numbers", () => { assert.equal(sum(-1, -2), -3); });',
                    "",
                ].join("\n"),
                "utf8",
            );
            await buildGraph(repo, { force: true });

            // 1. Explicit file target + filter flag -> 1-line green-light stopping signal
            const filteredPass = await runImpactTests(repo, {
                targets: ["test/unit/calc.test.js"],
                filter: "positive",
            });
            assert.equal(filteredPass.ok, true, filteredPass.output);
            assert.match(filteredPass.command, /--test-name-pattern positive/);
            const oneLine = formatImpactTestResult(filteredPass);
            assert.equal(oneLine.split("\n").length, 1, `expected 1-line clean pass, got:\n${oneLine}`);
            assert.match(
                oneLine,
                /^\[plexer test\] PASS: OK 1\/1 tests passed \(1\/1 coupled · .*\) · node --test · 0 breaks · coupled checks green$/,
            );

            // 2. Explicit directory target discovers runnable tests inside it
            const dirRun = await runImpactTests(repo, { targets: ["test/unit"], dryRun: true });
            assert.equal(dirRun.ok, true);
            assert.deepEqual(dirRun.coupledTests, ["test/unit/calc.test.js"]);

            // 3. Pass-through flags without explicit file targets still run instead of skipping
            const flagOnly = await runImpactTests(repo, { runnerArgs: ["--test-name-pattern", "negative"] });
            assert.equal(flagOnly.ok, true, flagOnly.output);
            assert.match(formatImpactTestResult(flagOnly), /PASS: OK 1\/1 tests passed/);

            // 4. Failure with noisy output obeys never_worse, preserves assertion + local frame, and spills to disk
            writeFileSync(
                join(repo, "test", "unit", "noisy.test.js"),
                [
                    'import test from "node:test";',
                    'import assert from "node:assert/strict";',
                    'import { sum } from "../../src/calc.js";',
                    'for (let i = 0; i < 40; i++) test("passing_case_" + i, () => assert.equal(sum(i, 1), i + 1));',
                    'test("broken_assertion_case", () => { assert.equal(sum(2, 2), 999); });',
                    "",
                ].join("\n"),
                "utf8",
            );
            const failRes = await runImpactTests(repo, { targets: ["test/unit/noisy.test.js"] });
            assert.equal(failRes.ok, false);
            assert.ok(failRes.spillPath && existsSync(failRes.spillPath), "noisy failure must spill raw log to disk");
            const rawBytes = Buffer.byteLength(failRes.rawOutput, "utf8");
            const formattedFail = formatImpactTestResult(failRes);
            assert.ok(
                Buffer.byteLength(formattedFail, "utf8") <= rawBytes,
                `never_worse violated: ${Buffer.byteLength(formattedFail, "utf8")} > ${rawBytes}`,
            );
            assert.match(formattedFail, /broken_assertion_case/);
            assert.match(formattedFail, /999/);
            assert.ok(
                formattedFail.includes(failRes.spillPath),
                "failure output must include 1-line spill path pointer",
            );
            assert.ok(readFileSync(failRes.spillPath, "utf8").includes("passing_case_39"));
            rmSync(failRes.spillPath, { force: true });

            // 5. plexer test and plexer exec work seamlessly inside plexer batch
            const batchRes = await runCliCaptured(
                [
                    "batch",
                    "test test/unit/calc.test.js -- --test-name-pattern positive",
                    `exec -- ${process.execPath} -e "console.log('batch-exec-ok')"`,
                ],
                repo,
            );
            assert.equal(batchRes.exitCode, 0, batchRes.stderr);
            assert.match(batchRes.stdout, /\[plexer test\] PASS: OK 1\/1 tests passed/);
            assert.match(batchRes.stdout, /batch-exec-ok/);
        });
    });

    it("supports pytest nodeid targets (tests/test_x.py::test_foo) with uv run pytest", async () => {
        const fakeBinDir = mkdtempSync(join(tmpdir(), "plexer-uv-nodeid-bin-"));
        const prevPath = process.env.PATH;
        try {
            const uvPath = join(fakeBinDir, "uv");
            writeFileSync(uvPath, "#!/bin/sh\nexit 0\n", "utf8");
            chmodSync(uvPath, 0o755);
            process.env.PATH = `${fakeBinDir}${delimiter}${prevPath || ""}`;

            await withTmpRepoAsync("plexer-nodeid-", async (repo) => {
                mkdirSync(join(repo, "tests"), { recursive: true });
                writeFileSync(join(repo, "pyproject.toml"), '[project]\nname = "pydemo"\n', "utf8");
                writeFileSync(join(repo, "uv.lock"), "version = 1\n", "utf8");
                writeFileSync(join(repo, "tests", "test_retry.py"), "def test_backoff():\n    assert True\n", "utf8");
                const dry = await runImpactTests(repo, {
                    targets: ["tests/test_retry.py::test_backoff"],
                    runnerArgs: ["-v"],
                    dryRun: true,
                });
                assert.equal(dry.ok, true);
                assert.equal(dry.command, "uv run pytest tests/test_retry.py::test_backoff -v");
            });
        } finally {
            process.env.PATH = prevPath;
            rmSync(fakeBinDir, { recursive: true, force: true });
        }
    });

    it("resolves multi-crate Cargo workspace targets, skips tests/ helper modules, and groups invocations by package", async () => {
        await withTmpRepoAsync("plexer-cargo-ws-", async (repo) => {
            mkdirSync(join(repo, "crates", "foo", "src"), { recursive: true });
            mkdirSync(join(repo, "crates", "foo", "tests", "common"), { recursive: true });
            mkdirSync(join(repo, "crates", "foo", "tests", "suite"), { recursive: true });
            mkdirSync(join(repo, "pkg", "src"), { recursive: true });
            mkdirSync(join(repo, "pkg", "tests", "common"), { recursive: true });

            writeFileSync(
                join(repo, "Cargo.toml"),
                '[workspace]\nmembers = ["crates/foo", "pkg"]\nresolver = "2"\n',
                "utf8",
            );
            writeFileSync(
                join(repo, "crates", "foo", "Cargo.toml"),
                '[package]\nname = "foo-core"\nversion = "0.1.0"\n',
                "utf8",
            );
            writeFileSync(join(repo, "crates", "foo", "src", "parser.rs"), "pub fn parse() -> usize { 1 }\n", "utf8");
            writeFileSync(join(repo, "crates", "foo", "tests", "bar.rs"), "#[test] fn t_bar() {}\n", "utf8");
            writeFileSync(
                join(repo, "crates", "foo", "tests", "suite", "main.rs"),
                "#[test] fn t_suite() {}\n",
                "utf8",
            );
            writeFileSync(join(repo, "crates", "foo", "tests", "suite", "helper.rs"), "pub fn help() {}\n", "utf8");
            writeFileSync(join(repo, "crates", "foo", "tests", "common", "mod.rs"), "pub fn setup() {}\n", "utf8");

            writeFileSync(join(repo, "pkg", "Cargo.toml"), '[package]\nname = "my-pkg"\nversion = "0.1.0"\n', "utf8");
            writeFileSync(join(repo, "pkg", "src", "lib.rs"), "pub fn run() {}\n", "utf8");
            writeFileSync(join(repo, "pkg", "tests", "baz.rs"), "#[test] fn t_baz() {}\n", "utf8");
            writeFileSync(join(repo, "pkg", "tests", "common", "mod.rs"), "pub fn helper() {}\n", "utf8");

            assert.deepEqual(resolveCargoWorkspacePackage(repo, "crates/foo/tests/bar.rs"), {
                pkg: "foo-core",
                crateRelDir: "crates/foo",
                isWorkspaceMember: true,
            });
            assert.deepEqual(resolveCargoWorkspacePackage(repo, "pkg/tests/baz.rs"), {
                pkg: "my-pkg",
                crateRelDir: "pkg",
                isWorkspaceMember: true,
            });

            assert.deepEqual(resolveCargoTestTarget(repo, "crates/foo/tests/bar.rs"), {
                kind: "test",
                pkg: "foo-core",
                crateRelDir: "crates/foo",
                isWorkspaceMember: true,
                target: "bar",
                runnable: true,
            });
            assert.deepEqual(resolveCargoTestTarget(repo, "crates/foo/tests/suite/main.rs"), {
                kind: "test",
                pkg: "foo-core",
                crateRelDir: "crates/foo",
                isWorkspaceMember: true,
                target: "suite",
                runnable: true,
            });
            assert.equal(resolveCargoTestTarget(repo, "crates/foo/tests/suite/helper.rs")?.runnable, false);
            assert.equal(resolveCargoTestTarget(repo, "crates/foo/tests/common/mod.rs")?.runnable, false);
            assert.equal(resolveCargoTestTarget(repo, "pkg/tests/common/mod.rs")?.runnable, false);
            assert.deepEqual(resolveCargoTestTarget(repo, "crates/foo/src/parser.rs"), {
                kind: "lib",
                pkg: "foo-core",
                crateRelDir: "crates/foo",
                isWorkspaceMember: true,
                filter: "parser",
                runnable: true,
            });

            const runner = detectTestRunner(repo);
            assert.equal(runner.kind, "cargo-test");
            assert.equal(
                formatTargetedTestCommand(
                    runner,
                    [
                        "crates/foo/tests/bar.rs",
                        "crates/foo/tests/suite/main.rs",
                        "crates/foo/tests/common/mod.rs",
                        "pkg/tests/baz.rs",
                        "pkg/tests/common/mod.rs",
                    ],
                    repo,
                ),
                "cargo test -p foo-core --test bar --test suite && cargo test -p my-pkg --test baz",
            );

            // Directory dry-run skips non-runnable Rust helper modules and groups invocations by package
            const dry = await runImpactTests(repo, {
                targets: ["crates/foo/tests", "pkg/tests"],
                dryRun: true,
            });
            assert.equal(dry.ok, true);
            assert.deepEqual(dry.coupledTests, [
                "crates/foo/tests/bar.rs",
                "crates/foo/tests/suite/main.rs",
                "pkg/tests/baz.rs",
            ]);
            assert.equal(
                dry.command,
                "cargo test -p foo-core --test bar --test suite && cargo test -p my-pkg --test baz",
            );

            // Convention fallback when absRoot is null + bin-only crate & src/bin/<name>.rs targets
            assert.equal(
                formatTargetedTestCommand(runner, ["crates/alpha/tests/integ.rs", "crates/alpha/tests/suite/main.rs"]),
                "cargo test -p alpha --test integ --test suite",
            );
            mkdirSync(join(repo, "crates", "cli", "src", "bin"), { recursive: true });
            writeFileSync(
                join(repo, "crates", "cli", "Cargo.toml"),
                '[package]\nname = "cli-bin"\nversion = "0.1.0"\n',
                "utf8",
            );
            writeFileSync(join(repo, "crates", "cli", "src", "main.rs"), "fn main() {}\n", "utf8");
            writeFileSync(join(repo, "crates", "cli", "src", "helper.rs"), "pub fn h() {}\n", "utf8");
            writeFileSync(join(repo, "crates", "cli", "src", "bin", "tool.rs"), "fn main() {}\n", "utf8");
            assert.equal(
                formatTargetedTestCommand(runner, ["crates/cli/src/bin/tool.rs"], repo),
                "cargo test -p cli-bin --bin tool",
            );
            assert.equal(
                formatTargetedTestCommand(runner, ["crates/cli/src/main.rs"], repo),
                "cargo test -p cli-bin --bins",
            );
            assert.equal(
                formatTargetedTestCommand(runner, ["crates/cli/src/helper.rs"], repo),
                "cargo test -p cli-bin --bins helper",
            );
        });
    });

    it("dynamically re-formats res.localized inside small-byte failures (>=220 B) instead of dropping [plexer root-cause]", () => {
        const rawOutput = [
            "FAIL test/calc.test.js",
            "AssertionError: Expected 5 to strictly equal 999 in computeTotal",
            "    at computeTotal (src/calc.js:4:9)",
            "    at test/calc.test.js:12:5",
            "1 failed, 0 passed in 0.04s",
            "extra verbose padding line for realistic compact failure size around 420 bytes",
            "more runner tail context line that can be trimmed to fit rawBytes",
        ].join("\n");
        const rawBytes = Buffer.byteLength(rawOutput, "utf8");
        assert.ok(rawBytes >= 220 && rawBytes < 500, `expected compact failure ~350-450B, got ${rawBytes}B`);

        // Simulate a pre-rendered rootCause that was rendered too large (> rawBytes)
        const localized = {
            ok: true,
            errorSummary: "AssertionError: Expected 5 to strictly equal 999 in computeTotal",
            maxBytes: 1400,
            totalFrames: 2,
            frames: [
                {
                    file: "src/calc.js",
                    line: 4,
                    col: 9,
                    fn: "computeTotal",
                    symbol: { id: "src/calc.js#computeTotal", name: "computeTotal", kind: "function", span: "L1-L7" },
                    callers: [{ name: "bill", path: "src/billing.js", line: 10, span: "L8-L12" }],
                    snippet: "> 4 |   return a + b;",
                    snippetLines: [
                        { line: 3, text: "  const x = a;", isFailing: false },
                        { line: 4, text: "  return x + b;", isFailing: true },
                        { line: 5, text: "}", isFailing: false },
                    ],
                    symbolLines: [
                        { line: 1, text: "export function computeTotal(a, b) {", isFailing: false },
                        { line: 2, text: "  if (b < 0) throw new Error('neg');", isFailing: false },
                        { line: 3, text: "  const x = a;", isFailing: false },
                        { line: 4, text: "  return x + b;", isFailing: true },
                        { line: 5, text: "}", isFailing: false },
                    ],
                },
            ],
        };
        const oversizedRootCause = `[plexer root-cause] ${"x".repeat(rawBytes + 100)}`;

        const rendered = formatImpactTestResult({
            ok: false,
            skipped: false,
            dryRun: false,
            exitCode: 1,
            timedOut: false,
            durationMs: 42,
            runner: { name: "node --test" },
            command: "node --test test/calc.test.js",
            coupledTests: ["test/calc.test.js"],
            output: "AssertionError: Expected 5 to strictly equal 999\n1 failed",
            rawOutput,
            maxBytes: 6000,
            localized,
            rootCause: oversizedRootCause,
        });

        assert.ok(
            Buffer.byteLength(rendered, "utf8") <= rawBytes,
            `never_worse violated: ${Buffer.byteLength(rendered, "utf8")} > ${rawBytes}`,
        );
        assert.match(rendered, /\[plexer root-cause\]/, "must retain [plexer root-cause] via dynamic re-fit");
        assert.match(rendered, /src\/calc\.js:4 in computeTotal/, "must keep localized symbol frame");

        // Also verify tightest 240/275/325/385 B failures retain [plexer root-cause] + #1 frame (never frameless)
        for (const targetSize of [240, 275, 325, 385]) {
            const sizedRaw = rawOutput.slice(0, targetSize).padEnd(targetSize, " ");
            const sizedBytes = Buffer.byteLength(sizedRaw, "utf8");
            const renderedSized = formatImpactTestResult({
                ok: false,
                skipped: false,
                dryRun: false,
                exitCode: 1,
                timedOut: false,
                durationMs: 12,
                runner: { name: "node --test" },
                command: "node --test test/calc.test.js",
                coupledTests: ["test/calc.test.js"],
                output: "AssertionError: Expected 5 to strictly equal 999",
                rawOutput: sizedRaw,
                maxBytes: 6000,
                localized,
                rootCause: oversizedRootCause,
            });
            assert.ok(Buffer.byteLength(renderedSized, "utf8") <= sizedBytes, `never_worse violated at ${sizedBytes}B`);
            assert.match(renderedSized, /\[plexer root-cause\]/, `missing root-cause at ${sizedBytes}B`);
            assert.match(renderedSized, /#1 src\/calc\.js:4 in computeTotal/, `missing #1 frame at ${sizedBytes}B`);
        }
    });

    it("prefers local node_modules/.bin/vitest or workspace devDependencies over npm test fallback on monorepo wrapper scripts", async () => {
        // 1. Monorepo wrapper script (e.g. turbo/pnpm -r) with local node_modules/.bin/vitest -> vitest with supportsFileArgs: true
        await withTmpRepoAsync("plexer-monorepo-vitest-", async (repo) => {
            mkdirSync(join(repo, "node_modules", ".bin"), { recursive: true });
            mkdirSync(join(repo, "packages", "core", "tests"), { recursive: true });
            const fakeVitest = join(repo, "node_modules", ".bin", "vitest");
            writeFileSync(fakeVitest, '#!/bin/sh\necho vitest-ok "$@"\n', "utf8");
            chmodSync(fakeVitest, 0o755);
            writeFileSync(
                join(repo, "package.json"),
                JSON.stringify({
                    name: "mono-demo",
                    scripts: { test: "turbo run test" },
                    devDependencies: { vitest: "^3.0.0" },
                }),
                "utf8",
            );
            writeFileSync(join(repo, "packages", "core", "tests", "math.test.ts"), "test('ok', () => {});\n", "utf8");

            const det = detectTestRunner(repo);
            assert.equal(det.kind, "vitest");
            assert.equal(det.supportsFileArgs, true);
            if (process.platform !== "win32") assert.equal(det.cmd, fakeVitest);

            const dry = await runImpactTests(repo, {
                targets: ["packages/core/tests/math.test.ts"],
                dryRun: true,
            });
            assert.equal(dry.ok, true);
            assert.equal(dry.command, "vitest run packages/core/tests/math.test.ts");
        });

        // 2. pnpm wrapper script with vitest in devDependencies (even without node_modules installed) -> vitest, not npm test
        await withTmpRepoAsync("plexer-pnpm-vitest-", async (repo) => {
            writeFileSync(
                join(repo, "package.json"),
                JSON.stringify({
                    name: "pnpm-demo",
                    scripts: { test: "pnpm -r test" },
                    devDependencies: { vitest: "^3.0.0" },
                }),
                "utf8",
            );
            const det = detectTestRunner(repo);
            assert.equal(det.kind, "vitest");
            assert.equal(det.supportsFileArgs, true);
        });

        // 3. Explicit non-vitest runner (mocha) still falls back to npm-test even if vitest binary happens to exist
        await withTmpRepoAsync("plexer-mocha-keep-", async (repo) => {
            mkdirSync(join(repo, "node_modules", ".bin"), { recursive: true });
            const fakeVitest = join(repo, "node_modules", ".bin", "vitest");
            writeFileSync(fakeVitest, "#!/bin/sh\nexit 0\n", "utf8");
            chmodSync(fakeVitest, 0o755);
            writeFileSync(
                join(repo, "package.json"),
                JSON.stringify({
                    name: "mocha-demo",
                    scripts: { test: "mocha" },
                    devDependencies: { vitest: "^3.0.0" },
                }),
                "utf8",
            );
            const det = detectTestRunner(repo);
            assert.equal(det.kind, "npm-test");
            assert.equal(det.supportsFileArgs, false);
        });
    });

    it("detects JS runners in apps/NODE_PATH/parent worktrees and Python pytest in VIRTUAL_ENV/site-packages", async () => {
        const binSub = process.platform === "win32" ? "Scripts" : "bin";
        const extNodePath = mkdtempSync(join(tmpdir(), "plexer-tr-nodepath-"));
        const virtEnv = mkdtempSync(join(tmpdir(), "plexer-tr-venv-"));
        const prevNodePath = process.env.NODE_PATH;
        const prevVirtEnv = process.env.VIRTUAL_ENV;
        try {
            // 1. JS runner provided via NODE_PATH (without local node_modules)
            mkdirSync(join(extNodePath, ".bin"), { recursive: true });
            const npVitest = join(extNodePath, ".bin", "vitest");
            writeFileSync(npVitest, "#!/bin/sh\nexit 0\n", "utf8");
            chmodSync(npVitest, 0o755);
            process.env.NODE_PATH = extNodePath;

            withTmpRepo("plexer-tr-np-", (repo) => {
                writeFileSync(
                    join(repo, "package.json"),
                    JSON.stringify({ name: "np-demo", scripts: { test: "vitest run" } }),
                    "utf8",
                );
                const det = detectTestRunner(repo);
                assert.equal(det.kind, "vitest");
                if (process.platform !== "win32") assert.equal(det.cmd, npVitest);
            });

            // 1b. Ancestor / NODE_PATH vitest must NOT hijack non-vitest JS scripts or Python repos with a docs package.json
            withTmpRepo("plexer-tr-nohijack-parent-", (parentDir) => {
                mkdirSync(join(parentDir, "node_modules", ".bin"), { recursive: true });
                const parentVitest = join(parentDir, "node_modules", ".bin", "vitest");
                writeFileSync(parentVitest, "#!/bin/sh\nexit 0\n", "utf8");
                chmodSync(parentVitest, 0o755);

                const tsxRepo = join(parentDir, "tsx-app");
                mkdirSync(tsxRepo, { recursive: true });
                writeFileSync(
                    join(tsxRepo, "package.json"),
                    JSON.stringify({ name: "tsx-app", scripts: { test: "tsx test/run.ts" } }),
                    "utf8",
                );
                const detTsx = detectTestRunner(tsxRepo);
                assert.equal(detTsx.kind, "npm-test", "parent/NODE_PATH vitest must not hijack tsx test script");

                const pyDocsRepo = join(parentDir, "py-app");
                mkdirSync(pyDocsRepo, { recursive: true });
                writeFileSync(
                    join(pyDocsRepo, "package.json"),
                    JSON.stringify({ name: "py-docs", devDependencies: { prettier: "^3.0.0" } }),
                    "utf8",
                );
                writeFileSync(join(pyDocsRepo, "pyproject.toml"), "[tool.pytest.ini_options]\n", "utf8");
                const detPy = detectTestRunner(pyDocsRepo);
                assert.equal(
                    detPy.kind,
                    "pytest",
                    "parent/NODE_PATH vitest must not hijack Python repo with a docs package.json",
                );
            });

            // 2. Python pytest resolved via active VIRTUAL_ENV
            delete process.env.NODE_PATH;
            mkdirSync(join(virtEnv, binSub), { recursive: true });
            const envPytest = join(virtEnv, binSub, process.platform === "win32" ? "pytest.exe" : "pytest");
            writeFileSync(envPytest, "#!/bin/sh\nexit 0\n", "utf8");
            chmodSync(envPytest, 0o755);
            process.env.VIRTUAL_ENV = virtEnv;

            withTmpRepo("plexer-tr-ve-", (repo) => {
                writeFileSync(join(repo, "pyproject.toml"), "[tool.pytest.ini_options]\n", "utf8");
                const det = detectTestRunner(repo);
                assert.equal(det.kind, "pytest");
                assert.equal(det.cmd, envPytest);
            });

            // 3. Python venv with site-packages/pytest but no console script -> python -m pytest
            delete process.env.VIRTUAL_ENV;
            withTmpRepo("plexer-tr-pymod-", (repo) => {
                mkdirSync(join(repo, ".venv", binSub), { recursive: true });
                mkdirSync(join(repo, ".venv", "lib", "python3.12", "site-packages", "pytest"), { recursive: true });
                const pyBin = join(repo, ".venv", binSub, process.platform === "win32" ? "python.exe" : "python3");
                writeFileSync(pyBin, "#!/bin/sh\nexit 0\n", "utf8");
                chmodSync(pyBin, 0o755);
                writeFileSync(join(repo, "pyproject.toml"), "[tool.pytest.ini_options]\n", "utf8");
                const det = detectTestRunner(repo);
                assert.equal(det.kind, "pytest");
                assert.equal(det.cmd, pyBin);
                assert.deepEqual(det.baseArgs, ["-m", "pytest"]);
            });
        } finally {
            if (prevNodePath === undefined) delete process.env.NODE_PATH;
            else process.env.NODE_PATH = prevNodePath;
            if (prevVirtEnv === undefined) delete process.env.VIRTUAL_ENV;
            else process.env.VIRTUAL_ENV = prevVirtEnv;
            rmSync(extNodePath, { recursive: true, force: true });
            rmSync(virtEnv, { recursive: true, force: true });
        }
    });

    it("suppresses distant --all nudge on clean low-fanout edits and keeps targeted reminder on high-fanout (>=10) or --strict edits", async () => {
        await withTmpRepoAsync("plexer-w6a-fanout-", async (repo) => {
            mkdirSync(join(repo, "src"), { recursive: true });
            mkdirSync(join(repo, "test"), { recursive: true });
            writeFileSync(
                join(repo, "package.json"),
                JSON.stringify({ name: "fanout-demo", type: "module", scripts: { test: "node --test" } }),
                "utf8",
            );
            writeFileSync(
                join(repo, "src", "core.js"),
                "export function sharedHelper(x) { return x + 1; }\nexport function localHelper(x) { return x * 2; }\n",
                "utf8",
            );
            for (let i = 0; i < 11; i++) {
                writeFileSync(
                    join(repo, "src", `caller_${i}.js`),
                    `import { sharedHelper } from "./core.js";\nexport function useShared_${i}(v) { return sharedHelper(v + ${i}); }\n`,
                    "utf8",
                );
            }
            writeFileSync(
                join(repo, "src", "local_caller.js"),
                'import { localHelper } from "./core.js";\nexport function useLocal(v) { return localHelper(v); }\n',
                "utf8",
            );
            writeFileSync(
                join(repo, "test", "core.test.js"),
                [
                    'import test from "node:test";',
                    'import assert from "node:assert/strict";',
                    'import { sharedHelper, localHelper } from "../src/core.js";',
                    'test("helpers work", () => { assert.equal(sharedHelper(1), 2); assert.equal(localHelper(2), 4); });',
                    "",
                ].join("\n"),
                "utf8",
            );
            await buildGraph(repo, { force: true });

            // 1. Low-fanout clean pass with distant tests: suppresses `not run: ... --all` nudge
            const lowRes = await runImpactTests(repo, { targets: ["localHelper"] });
            assert.equal(lowRes.ok, true);
            assert.ok(lowRes.maxExportedFanout < 10, `expected <10 fanout, got ${lowRes.maxExportedFanout}`);
            const lowFormatted = formatImpactTestResult({ ...lowRes, distantTests: ["test/far.test.js"] });
            assert.equal(lowFormatted.split("\n").length, 1, `expected crisp 1-line closure:\n${lowFormatted}`);
            assert.match(
                lowFormatted,
                /PASS: OK 1\/1 tests passed \(1\/1 coupled · .*\) · node --test · 0 breaks · coupled checks green/,
            );
            assert.doesNotMatch(lowFormatted, /plexer test --all|not run:/);

            // 2. High-fanout (>=10 external callers) exported edit: keeps targeted reminder
            const highRes = await runImpactTests(repo, { targets: ["sharedHelper"] });
            assert.equal(highRes.ok, true);
            assert.ok(highRes.maxExportedFanout >= 10, `expected >=10 fanout, got ${highRes.maxExportedFanout}`);
            const highFormatted = formatImpactTestResult({ ...highRes, distantTests: ["test/far.test.js"] });
            assert.match(highFormatted, /high-fanout edit \(\d+ callers on sharedHelper\)/);
            assert.match(highFormatted, /consider `plexer test --all`/);

            // 3. --strict preserves distant test reminder even on low-fanout pass
            const strictFormatted = formatImpactTestResult({
                ...lowRes,
                strict: true,
                distantTests: ["test/far.test.js"],
            });
            assert.match(strictFormatted, /not run: 1 test file further away \(test\/far\.test\.js\)/);

            // 4. Static contract break or syntax error disables green closure cue
            const brokenFormatted = formatImpactTestResult({
                ...lowRes,
                contractBreakCount: 2,
                distantTests: ["test/far.test.js"],
            });
            assert.doesNotMatch(brokenFormatted, /0 breaks · coupled checks green/);
            assert.match(brokenFormatted, /2 breaks/);
            assert.match(brokenFormatted, /not run: 1 test file further away/);
        });
    });

    it("appends a terse 1-line reminder of unrun high-tier coupled tests for editedFilesInPrompt on passing narrow runs only", async () => {
        await withTmpRepoAsync("plexer-w7-unrun-nudge-", async (repo) => {
            mkdirSync(join(repo, "src"), { recursive: true });
            mkdirSync(join(repo, "test"), { recursive: true });
            writeFileSync(
                join(repo, "package.json"),
                JSON.stringify({ name: "nudge-demo", type: "module", scripts: { test: "node --test" } }),
                "utf8",
            );
            writeFileSync(
                join(repo, "src", "billing.js"),
                "export function computeTotal(x) { return x * 2; }\n",
                "utf8",
            );
            writeFileSync(
                join(repo, "test", "billing.test.js"),
                [
                    'import test from "node:test";',
                    'import assert from "node:assert/strict";',
                    'import { computeTotal } from "../src/billing.js";',
                    'test("billing stem", () => assert.equal(computeTotal(2), 4));',
                ].join("\n") + "\n",
                "utf8",
            );
            writeFileSync(
                join(repo, "test", "checkout.test.js"),
                [
                    'import test from "node:test";',
                    'import assert from "node:assert/strict";',
                    'import { computeTotal } from "../src/billing.js";',
                    'test("checkout calls billing", () => assert.equal(computeTotal(3), 6));',
                ].join("\n") + "\n",
                "utf8",
            );
            writeFileSync(
                join(repo, "test", "other.test.js"),
                [
                    'import test from "node:test";',
                    'import assert from "node:assert/strict";',
                    'test("other", () => assert.equal(1, 1));',
                ].join("\n") + "\n",
                "utf8",
            );
            await buildGraph(repo, { force: true });

            // 1. Narrow single-file pass on test/other.test.js while src/billing.js was edited -> reminds top 1-2 unrun coupled tests
            const narrowPass = await runImpactTests(repo, {
                targets: ["test/other.test.js"],
                editedFilesInPrompt: [`${repo}::src/billing.js`],
            });
            assert.equal(narrowPass.ok, true);
            assert.deepEqual(narrowPass.unrunCoupledTests, ["test/billing.test.js", "test/checkout.test.js"]);
            const narrowText = formatImpactTestResult(narrowPass);
            assert.equal(narrowText.split("\n").length, 2, `expected pass + terse 1-line nudge:\n${narrowText}`);
            assert.match(
                narrowText,
                /unrun coupled tests for edited files: test\/billing\.test\.js, test\/checkout\.test\.js — run `plexer test test\/billing\.test\.js test\/checkout\.test\.js`/,
            );

            // 2. Running BOTH coupled tests leaves no unrun coupled tests -> crisp 1-line PASS
            const completePass = await runImpactTests(repo, {
                targets: ["test/billing.test.js", "test/checkout.test.js"],
                editedFilesInPrompt: [`${repo}::src/billing.js`],
            });
            assert.equal(completePass.ok, true);
            assert.equal(completePass.unrunCoupledTests, undefined);
            assert.equal(formatImpactTestResult(completePass).split("\n").length, 1);

            // 3. Full suite (--all) never emits unrun reminder
            const fullPass = await runImpactTests(repo, {
                all: true,
                editedFilesInPrompt: [`${repo}::src/billing.js`],
            });
            assert.equal(fullPass.ok, true);
            assert.equal(fullPass.unrunCoupledTests, undefined);
            assert.equal(formatImpactTestResult(fullPass).split("\n").length, 1);
        });
    });
});
