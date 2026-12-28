import "../helpers/surface-helpers.js";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { describe, it } from "node:test";
import { parseCliArgv } from "../../src/cli/argv.js";
import { runCli } from "../../src/cli/cli-main.js";
import { buildGraph } from "../../src/graph/build.js";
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
            assert.match(oneLine, /^\[plexer test\] PASS: OK 1\/1 tests passed \(.*\) · node --test · 0 breaks$/);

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
});
