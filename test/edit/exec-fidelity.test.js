import "../helpers/surface-helpers.js";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import {
    compressCommandOutput,
    FAILURE_BUDGET_FLOOR_BYTES,
    shouldAutoCompressCommand,
} from "../../src/exec/compress.js";
import { checkSyntaxDeltaSync } from "../../src/graph/ast-guard.js";
import { warmGrammars } from "../../src/graph/grammars.js";
import { handleAgyPreTool } from "../../src/hooks/adapters/agy.js";
import { handleHostPreTool } from "../../src/hooks/adapters/claude.js";
import { handleAgyPostTool } from "../../src/hooks/engine/post-tool.js";
import { makeRepo } from "../helpers/hook-repo.js";

const lines = (count, line) => Array.from({ length: count }, (_, i) => line(i + 1));
const text = (...parts) => `${parts.flat().join("\n")}\n`;

// Each function below prints what the real tool prints for `passed` quiet items plus the given failures.

const nodeTest = (passed, failures = []) =>
    text(
        "TAP version 13",
        lines(passed, (i) => `ok ${i} - case_${i}_standard_path\n  ---\n  duration_ms: 0.4\n  ...`),
        failures.map(({ name, at, error, values }, i) =>
            text(
                `not ok ${passed + i + 1} - ${name}`,
                "  ---",
                "  duration_ms: 1.420",
                `  location: '${at}:5'`,
                "  failureType: 'testCodeFailure'",
                `  error: '${error}'`,
                "  code: 'ERR_ASSERTION'",
                values.map((value) => `  ${value}`),
                "  stack: |-",
                `    TestContext.<anonymous> (${at}:5)`,
                "  ...",
            ).trimEnd(),
        ),
        `1..${passed + failures.length}`,
        `# tests ${passed + failures.length}`,
        `# pass ${passed}`,
        `# fail ${failures.length}`,
    );

const colored = (output) =>
    output.replace(/^ok .*$/gm, "\x1b[32m$&\x1b[0m").replace(/^not ok .*$/gm, "\x1b[31m$&\x1b[0m");

const pytest = (passed, failures = []) =>
    text(
        "============================= test session starts ==============================",
        `collected ${passed + failures.length} items`,
        "",
        lines(passed, (i) => `tests/test_suite_${i % 6}.py::test_case_${i}_nominal PASSED [ 50%]`),
        failures.map(({ name, at }) => `${at.split(":")[0]}::${name} FAILED [ 99%]`),
        failures.length
            ? [
                  "",
                  "=================================== FAILURES ===================================",
                  ...failures.map(
                      ({ name, at, error }) =>
                          `_____________________________ ${name} _____________________________\n\n    def ${name}():\nE       ${error}\n\n${at}: ${error.split(":")[0]}`,
                  ),
                  "=========================== short test summary info ============================",
                  ...failures.map(({ name, at, error }) => `FAILED ${at.split(":")[0]}::${name} - ${error}`),
              ]
            : "",
        `=================== ${failures.length ? `${failures.length} failed, ` : ""}${passed} passed in 1.84s ===================`,
    );

const pytestSetupError = (passed, [{ name, at, error }]) =>
    text(
        `collected ${passed + 1} items`,
        "",
        lines(passed, (i) => `tests/test_suite_${i % 6}.py::test_case_${i}_nominal PASSED [ 50%]`),
        `${at.split(":")[0]}::${name} ERROR [100%]`,
        "",
        "==================================== ERRORS ====================================",
        `_______________________ ERROR at setup of ${name} _______________________`,
        `${at}: ${error}`,
        "=========================== short test summary info ============================",
        `ERROR ${at.split(":")[0]}::${name} - ${error}`,
        `=================== ${passed} passed, 1 error in 1.84s ===================`,
    );

const unittest = (passed, failures = []) =>
    text(
        lines(passed, (i) => `test_case_${i}_nominal (tests.test_app.TestApp) ... ok`),
        failures.map(({ kind = "FAIL", name }) => `${name} (tests.test_app.TestApp) ... ${kind}`),
        "",
        failures.map(({ kind = "FAIL", name, at, error }) =>
            text(
                "=".repeat(70),
                `${kind}: ${name} (tests.test_app.TestApp)`,
                "-".repeat(70),
                "Traceback (most recent call last):",
                `  ${at}, in ${name}`,
                "    self.assertEqual(actual, expected)",
                error,
            ),
        ),
        "-".repeat(70),
        `Ran ${passed + failures.length} tests in 0.412s`,
        "",
        failures.length ? `FAILED (failures=${failures.length})` : "OK",
    );

const goTest = (passed, failures = []) =>
    text(
        lines(passed, (i) => `=== RUN   TestCase_${i}\n--- PASS: TestCase_${i} (0.00s)`),
        failures.map(({ name, at, error }) => `=== RUN   ${name}\n    ${at}: ${error}\n--- FAIL: ${name} (0.01s)`),
        failures.length ? "FAIL\nFAIL\texample.com/flags/eval\t0.318s" : "PASS\nok  \texample.com/flags/eval\t0.214s",
    );

const cargoTest = (passed, failures = []) =>
    text(
        "   Compiling engine v0.4.0 (/work/repo)",
        "",
        `running ${passed + failures.length} tests`,
        lines(passed, (i) => `test engine::tests::case_${i}_ok ... ok`),
        failures.map(({ name }) => `test ${name} ... FAILED`),
        failures.length ? "\nfailures:\n" : "",
        failures.map(({ name, at, error }) =>
            text(`---- ${name} stdout ----`, `thread '${name}' panicked at ${at}:9:`, error),
        ),
        failures.length ? ["failures:", failures.map(({ name }) => `    ${name}`).join("\n"), ""] : [],
        `test result: ${failures.length ? "FAILED" : "ok"}. ${passed} passed; ${failures.length} failed; 0 ignored; finished in 0.14s`,
    );

const tsc = (count, [{ at, error }]) =>
    text(
        `${at}: ${error}`,
        lines(
            count,
            (i) =>
                `src/modules/mod_${i % 18}.ts(${10 + i},14): error TS2345: Argument of type 'string | undefined' is not assignable to parameter of type 'string'.`,
        ),
        "",
        `Found ${count + 1} errors in 19 files.`,
    );

const eslint = (count, failures) =>
    text(
        failures.map(({ file, at, error, rule }) => `/work/repo/${file}\n  ${at}  error  ${error}  ${rule}\n`),
        lines(16, (file) =>
            text(
                `/work/repo/src/adapters/adapter_${file}.js`,
                lines(count / 10, (i) => `  ${i * 3}:7  warning  Unused variable 'tmp_${i}'  no-unused-vars`),
            ),
        ),
        `✖ ${failures.length} errors, ${count} warnings`,
    );

const make = (count, [{ at, error, stop }]) =>
    text(
        lines(count, (i) => `g++ -O2 -Wall -c src/unit_${i}.cpp -o build/unit_${i}.o`),
        `${at}:15: error: ${error}`,
        `make: *** [Makefile:42: build/app] ${stop}`,
    );

const cmake = (count, [{ at, error, stop }]) =>
    text(
        lines(count, (i) => `[ 50%] Building CXX object CMakeFiles/app.dir/src/unit_${i}.cpp.o`),
        `${at}:15: error: ${error}`,
        `make: *** [Makefile:42: build/app] ${stop}`,
    );

const gitDiff = (files) =>
    text(
        lines(files, (file) =>
            text(
                `diff --git a/src/module_${file}/handler.js b/src/module_${file}/handler.js`,
                "index 1111111..2222222 100644",
                `--- a/src/module_${file}/handler.js`,
                `+++ b/src/module_${file}/handler.js`,
                "@@ -1,50 +1,51 @@",
                lines(50, (i) => ` const row_${file}_${i} = computeStep(${i});`),
                `-return row_${file}_1;`,
                `+return row_${file}_1 + 1;`,
            ),
        ),
    );

const gitLog = (commits) =>
    text(
        lines(commits, (i) =>
            text(
                `commit ${String(i).padStart(40, "a")}`,
                "Author: Dev <dev@example.invalid>",
                "Date:   Mon Dec 01 12:00:00 2025 +0000",
                "",
                `    feat(module-${i}): update step ${i}`,
            ),
        ),
    );

const rg = (matches) =>
    text(
        lines(
            matches,
            (i) => `src/adapters/rail_${i % 25}.js:${10 + (i % 90)}:    return validateRecord(payload_${i});`,
        ),
    );

const FAILING_RUNS = [
    [
        nodeTest,
        "node --test test/settlement.test.js",
        340,
        [
            {
                name: "uneven_fee_split",
                at: "test/settlement.test.js:1192",
                error: "Expected values to be strictly equal: 24 !== 25",
                values: ["actual: 24", "expected: 25"],
            },
            {
                name: "kwd_exponent",
                at: "src/core/money.js:97",
                error: "Expected values to be strictly equal: 2 !== 3",
                values: ["actual: 2", "expected: 3"],
            },
        ],
    ],
    [
        nodeTest,
        "node --test test/batch.test.js",
        250,
        [
            {
                name: "partial_batch_velocity",
                at: "src/clearing/batch.js:394",
                error: "TypeError: Cannot read properties of undefined",
                values: ["actual: undefined", "expected: true"],
            },
        ],
    ],
    [
        nodeTest,
        "npm test",
        280,
        [
            {
                name: "idempotency_grace_replay",
                at: "src/core/idempotency.js:149",
                error: "Expected grace status",
                values: ['actual: "expired"', 'expected: "grace"'],
            },
        ],
    ],
    [
        nodeTest,
        "node --test test/all.test.js",
        220,
        [
            {
                name: "webhook_event_id_a",
                at: "src/webhooks/notifier.js:12",
                error: "missing eventId",
                values: ["actual: undefined", 'expected: "tx:1"'],
            },
            {
                name: "webhook_event_id_b",
                at: "src/webhooks/notifier.js:14",
                error: "bad type",
                values: ['actual: "cleared"', 'expected: "replayed"'],
            },
            {
                name: "webhook_event_id_c",
                at: "src/clearing/dispatcher.js:55",
                error: "not emitted",
                values: ["actual: 1", "expected: 2"],
            },
        ],
    ],
    [
        (...args) => colored(nodeTest(...args)),
        "node --test --test-reporter=tap test/clearing.test.js",
        360,
        [
            {
                name: "bhd_reconcile_balance",
                at: "src/ledger/journal.js:224",
                error: "Unbalanced journal posting",
                values: ["actual: -1", "expected: 0"],
            },
        ],
    ],
    [
        nodeTest,
        "node --test test/settlement.test.js | tee /var/tmp/node.log",
        340,
        [
            {
                name: "bhd_fee_conservation",
                at: "test/settlement.test.js:1204",
                error: "Expected 439 === 440",
                values: ["actual: 439", "expected: 440"],
            },
        ],
    ],

    [
        pytest,
        "pytest -v tests/test_backoff.py",
        300,
        [
            {
                name: "test_backoff_cap_overflow",
                at: "tests/test_backoff.py:84",
                error: "AssertionError: assert 12500 == 10000",
            },
            {
                name: "test_dlq_attempt_four_retries",
                at: "tests/test_dlq.py:41",
                error: 'AssertionError: assert "dead_letter" == "retry"',
            },
        ],
    ],
    [
        pytest,
        "pytest -vv tests/",
        280,
        [
            {
                name: "test_preempt_lowest_priority",
                at: "tests/test_preempt.py:67",
                error: 'AssertionError: assert ["j-mid"] == ["j-low1"]',
            },
        ],
    ],
    [
        pytest,
        "pytest tests/test_mesh.py",
        400,
        [
            {
                name: "test_monotonic_epoch",
                at: "kestrel/leases/fencing.py:19",
                error: "AssertionError: assert True == False",
            },
        ],
    ],
    [
        pytest,
        "pytest -v tests/test_all.py",
        290,
        [
            { name: "test_alpha_step", at: "tests/test_a.py:15", error: "AssertionError: assert 4 == 3" },
            { name: "test_beta_clamp", at: "tests/test_b.py:28", error: "AssertionError: assert 11 == 10" },
            {
                name: "test_gamma_fence",
                at: "tests/test_c.py:92",
                error: 'AssertionError: assert "ok" == "stale_fence"',
            },
        ],
    ],
    [
        pytestSetupError,
        "python3 -m pytest tests/",
        260,
        [{ name: "test_lease_renewal", at: "tests/conftest.py:29", error: "RuntimeError: lease active" }],
    ],
    [
        pytest,
        "pytest -v tests/ | tee /var/tmp/pytest.log",
        310,
        [
            {
                name: "test_piped_cap_overflow",
                at: "tests/test_backoff.py:72",
                error: "AssertionError: assert 12500 == 10000",
            },
            {
                name: "test_piped_dlq_threshold",
                at: "tests/test_dlq.py:54",
                error: 'AssertionError: assert "dead_letter" == "retry"',
            },
        ],
    ],
    [
        pytest,
        "python3 -m pytest tests/test_mesh.py 2>&1 | tee /var/tmp/mesh.log",
        280,
        [
            {
                name: "test_jitter_upper_bound",
                at: "kestrel/policies/backoff.py:18",
                error: "AssertionError: assert 11200 == 10000",
            },
        ],
    ],

    [
        unittest,
        "python3 -m unittest -v tests/test_backoff.py",
        300,
        [
            {
                name: "test_backoff_respects_max_delay_cap",
                at: 'File "tests/test_backoff.py", line 118',
                error: "AssertionError: 12500 not less than or equal to 10000",
            },
            {
                name: "test_deadletter_does_not_quarantine",
                at: 'File "tests/test_backoff.py", line 123',
                error: "AssertionError: 'dead_letter' != 'retry'",
            },
        ],
    ],
    [
        unittest,
        "python3 -m unittest discover -v -s tests",
        260,
        [
            {
                kind: "ERROR",
                name: "test_revoke_missing_lease",
                at: 'File "kestrel/leases/coordinator.py", line 52',
                error: "KeyError: 'job-missing'",
            },
        ],
    ],
    [
        unittest,
        "python3 -m unittest -v tests/test_all.py",
        240,
        [
            { name: "test_step_origin", at: 'File "tests/test_coercers.py", line 34', error: "AssertionError: 6 != 4" },
            {
                name: "test_step_negative",
                at: 'File "tests/test_coercers.py", line 48',
                error: "AssertionError: ValueError not raised",
            },
            { name: "test_info_dict_step", at: 'File "tests/test_coercers.py", line 61', error: "KeyError: 'step'" },
        ],
    ],
    [
        unittest,
        "python -m unittest discover -s tests -v",
        250,
        [
            {
                name: "test_telemetry_counters",
                at: 'File "kestrel/workers/executor.py", line 27',
                error: "AssertionError: 0 != 1",
            },
        ],
    ],

    [
        goTest,
        "go test -v ./internal/eval/...",
        260,
        [
            { name: "TestFetchRuleSegments", at: "storage_test.go:88", error: "got 4 segments, want 5" },
            { name: "TestSnapshotConsistency", at: "snapshot_test.go:142", error: "unexpected hash mismatch" },
        ],
    ],
    [
        goTest,
        "go test -v -race ./...",
        240,
        [{ name: "TestEval/edge_case_19", at: "eval_test.go:64", error: "expected true, got false" }],
    ],
    [
        goTest,
        "go test -v ./internal/server/...",
        230,
        [{ name: "TestNilSegmentPanic", at: "server.go:142", error: "panic: runtime error: invalid memory address" }],
    ],
    [
        goTest,
        "go test -v ./pkg/...",
        220,
        [
            { name: "TestWalFrameCrc", at: "wal_test.go:31", error: "crc mismatch: got 0xaa want 0xbb" },
            { name: "TestRaftQuorum", at: "raft_test.go:77", error: "term did not advance" },
            { name: "TestTlsDialAuth", at: "tls_test.go:53", error: "cert rejected" },
        ],
    ],

    [
        cargoTest,
        "cargo test",
        270,
        [
            {
                name: "varint::tests::encode_overflow",
                at: "src/varint.rs:47",
                error: "assertion `left == right` failed\n  left: 128\n right: 127",
            },
            {
                name: "lexer::tests::utf8_span_width",
                at: "src/lexer_span.rs:89",
                error: "assertion `left == right` failed\n  left: 4\n right: 3",
            },
        ],
    ],
    [
        cargoTest,
        "cargo test --workspace",
        250,
        [{ name: "typecheck::tests::detects_cycle", at: "src/typecheck.rs:93", error: "explicit panic: cycle missed" }],
    ],
    [
        cargoTest,
        "cargo test -- --nocapture",
        240,
        [
            {
                name: "emit::tests::luau_buffer_pack",
                at: "src/emit_luau.rs:112",
                error: "assertion `left == right` failed\n  left: 16\n right: 8",
            },
        ],
    ],
    [
        cargoTest,
        "cargo test --all-targets",
        220,
        [
            { name: "bus::tests::publish_a", at: "src/bus.rs:21", error: "left: 1 right: 2" },
            { name: "bus::tests::publish_b", at: "src/bus.rs:44", error: "left: 3 right: 4" },
            { name: "bus::tests::publish_c", at: "src/bus.rs:68", error: "left: 5 right: 6" },
        ],
    ],
    [
        cargoTest,
        "cargo test | tee /var/tmp/cargo.log",
        270,
        [
            {
                name: "varint::tests::piped_leb128_roundtrip",
                at: "src/varint.rs:61",
                error: "assertion `left == right` failed\n  left: 255\n right: 254",
            },
        ],
    ],

    [
        tsc,
        "npx tsc --noEmit",
        120,
        [
            {
                at: "src/common/KeyringFacade.ts(54,12)",
                error: "error TS2345: Argument of type 'CipherMode' is not assignable.",
            },
        ],
    ],
    [
        tsc,
        "tsc --noEmit -p tsconfig.json",
        80,
        [
            {
                at: "packages/prism/src/node/live_reload.ts(188,5)",
                error: "error TS2322: Type 'null' is not assignable to type 'Boundary'.",
            },
        ],
    ],
    [
        tsc,
        "tsc --noEmit",
        60,
        [
            {
                at: "src/login/LoginListener.ts(73,9)",
                error: "error TS7006: Parameter 'mode' implicitly has an 'any' type.",
            },
        ],
    ],
    [
        tsc,
        "pnpm exec tsc --noEmit",
        95,
        [
            {
                at: "src/misc/DeviceConfig.ts(119,3)",
                error: "error TS2339: Property 'installKeyringMasterSecret' does not exist.",
            },
        ],
    ],

    [
        eslint,
        "npx eslint src/",
        160,
        [{ file: "src/clearing/dispatcher.js", at: "42:10", error: "'emitWebhook' is not defined", rule: "no-undef" }],
    ],
    [
        eslint,
        "eslint src/ test/",
        200,
        [
            {
                file: "src/core/money.js",
                at: "88:5",
                error: "Unexpected constant condition",
                rule: "no-constant-condition",
            },
        ],
    ],
    [
        eslint,
        "eslint --format stylish src/",
        140,
        [{ file: "src/clearing/batch.js", at: "27:12", error: "Unreachable code", rule: "no-unreachable" }],
    ],
    [
        eslint,
        "npx eslint packages/",
        150,
        [
            { file: "src/a.js", at: "11:3", error: "Missing return", rule: "consistent-return" },
            { file: "src/b.js", at: "22:8", error: "Duplicate key", rule: "no-dupe-keys" },
        ],
    ],

    [
        make,
        "make -j8",
        220,
        [{ at: "src/ring_buffer.cpp:81", error: "expected ';' before '}' token", stop: "Error 2" }],
    ],
    [make, "make all", 200, [{ at: "include/frame.h:29", error: "'uint64_t' does not name a type", stop: "Error 2" }]],
    [
        cmake,
        "cmake --build build -j8",
        250,
        [{ at: "src/engine.cpp:112", error: "no matching function for call to 'pushFrame'", stop: "Error 2" }],
    ],
    [
        cmake,
        "cmake --build build --target unit_tests",
        230,
        [{ at: "tests/ring_test.cpp:55", error: "static assertion failed", stop: "Error 2" }],
    ],
];

const PASSING_RUNS = [
    [nodeTest, "node --test test/stress.test.js", 300, ["# tests 300", "# pass 300", "# fail 0"]],
    [pytest, "pytest -v tests/", 320, ["320 passed"]],
    [pytest, "pytest -vv tests/ | tee -a /var/tmp/pass.log", 340, ["340 passed"]],
    [unittest, "python3 -m unittest -v tests/test_stress.py", 300, ["Ran 300 tests", "OK"]],
    [goTest, "go test -v ./...", 280, ["PASS"]],
    [cargoTest, "cargo test", 280, ["280 passed"]],
    [gitDiff, "git diff", 10, ["src/module_1/handler.js"]],
    [gitDiff, "git diff HEAD~1", 12, ["src/module_1/handler.js"]],
    [gitDiff, "git diff src/", 8, ["src/module_1/handler.js"]],
    [gitDiff, "git diff --cached", 9, ["src/module_1/handler.js"]],
    [gitLog, "git log -n 140", 140, ["feat(module-1):"]],
    [gitLog, "git log -n 200", 200, ["feat(module-1):"]],
    [gitLog, "git log --stat -n 120", 120, ["feat(module-1):"]],
    [gitLog, "git log main -n 160", 160, ["feat(module-1):"]],
    [rg, 'rg -n "validateRecord" src/', 300, ["src/adapters/rail_1.js"]],
    [rg, 'rg "validateRecord" src/', 350, ["validateRecord"]],
    [rg, 'rg --no-heading -n "payload_" src/', 400, ["payload_1"]],
];

function assertKeeps(command, raw, exitCode, facts) {
    const {
        text: output,
        rawBytes,
        compressedBytes,
    } = compressCommandOutput(command, raw, { exitCode, maxBytes: 6000 });
    assert.deepEqual(
        facts.filter((fact) => !output.includes(fact)),
        [],
        output,
    );
    const limit = Math.min(rawBytes - 1, exitCode ? FAILURE_BUDGET_FLOOR_BYTES : 6000);
    assert.ok(compressedBytes <= limit, `${compressedBytes} of ${rawBytes} bytes, limit ${limit}`);
}

describe("compressed command output keeps every failure", () => {
    for (const [print, command, count, failures] of FAILING_RUNS) {
        it(`${command} (${failures.length} failed)`, () => {
            assertKeeps(
                command,
                print(count, failures),
                1,
                failures.flatMap((failure) => Object.values(failure).flat()),
            );
        });
    }
});

describe("compressed output of a successful command keeps its result", () => {
    for (const [print, command, count, facts] of PASSING_RUNS) {
        it(command, () => assertKeeps(command, print(count), 0, facts));
    }
});

describe("compressed test output leaves out the results of passing tests", () => {
    const failure = { name: "late_failure", at: "src/total.js:9", error: "Error: wrong total", values: [] };
    for (const [command, print, todo] of [
        ["node --test", nodeTest],
        ["python3 -m unittest -v", unittest],
        ["go test -v ./...", goTest],
        ["cargo test", cargoTest],
        ["pytest -v", pytest, "pytest prints PASSED after the test name, where the filter does not look for it"],
    ]) {
        for (const failures of [[], [failure]]) {
            it(`${command} (${failures.length} failed)`, { todo }, () => {
                assert.doesNotMatch(
                    compressCommandOutput(command, print(300, failures), { exitCode: failures.length }).text,
                    /^(?!=== RUN).*case_\d+/im,
                );
            });
        }
    }
});

describe("commands that must run unwrapped", () => {
    for (const command of [
        "ls -la src/",
        "git status -sb",
        "git branch",
        "git branch -vv",
        "cat package.json",
        "git add -A",
        "git push origin main",
        "sed -i 's/foo/bar/g' src/a.js",
        "rm -rf dist",
        "mkdir -p build/out",
        "git log | head -n 20",
        'rg "foo" src/ | tail -n 25',
        "pytest tests/ | wc -l",
        "node server.js &",
        "python3 -m http.server 8080 &",
        "vim src/index.js",
        "less README.md",
        "node",
        "plexer exec -- npm test",
    ]) {
        it(command, () => assert.equal(shouldAutoCompressCommand(command), false));
    }
    it("npm test started as a daemon", () =>
        assert.equal(shouldAutoCompressCommand("npm test", { isDaemon: true }), false));
});

describe("noisy commands that must be wrapped", () => {
    for (const command of ["go test -v ./...", "npx tsc --noEmit", "npx eslint src/"]) {
        it(command, () => assert.equal(shouldAutoCompressCommand(command), true));
    }
});

describe("file reads are never blocked or cut short by mistake", async () => {
    const SMALL = "src/small.js",
        LARGE = "src/large.js",
        EDITED = "src/edited.js";
    const largeSource = text(
        lines(8, (f) =>
            text(
                `export function computeStage_${f}(x) {`,
                lines(28, (i) => `  const v_${f}_${i} = x + ${f * 100 + i};`),
                `  return v_${f}_1;`,
                "}",
            ),
        ),
    );
    const repo = await makeRepo(
        { after },
        {
            [SMALL]: text(lines(24, (i) => `export const SMALL_${i} = ${i};`)),
            [LARGE]: largeSource,
            [EDITED]: largeSource,
        },
    );

    const call = (handler, fields, name, args, toolResult) => {
        const response = JSON.parse(
            handler(
                {
                    cwd: repo.root,
                    workspacePaths: [repo.root],
                    conversationId: "reads",
                    toolCall: { name, args },
                    toolResult,
                },
                repo.opts,
            ),
        );
        assert.deepEqual(
            Object.keys(response).filter((key) => !fields.includes(key)),
            [],
            "unknown response field",
        );
        return response;
    };
    const finish = (name, args, result) =>
        call(handleAgyPostTool, ["injectSteps", "decision", "reason"], name, args, result);
    const assertAllowed = (name, args) => {
        const { decision, reason, overwrite } = call(
            handleAgyPreTool,
            ["decision", "reason", "permissionOverrides", "overwrite"],
            name,
            args,
        );
        assert.equal(decision, "allow", reason);
        return overwrite ?? {};
    };
    const range = (file, StartLine, EndLine) => ({ Path: join(repo.root, file), StartLine, EndLine });
    const read = (args) => {
        const source = readFileSync(args.Path, "utf8").split("\n");
        const { StartLine = 1, EndLine = source.length } = args;
        const served = { StartLine, EndLine, ...assertAllowed("read_file", args) };
        assert.ok(
            served.StartLine <= StartLine && served.EndLine >= EndLine,
            `asked for ${StartLine}-${EndLine}, got ${served.StartLine}-${served.EndLine}`,
        );
        finish("read_file", args, source.slice(StartLine - 1, EndLine).join("\n"));
    };

    it("a small file can be read twice", () => {
        read({ Path: join(repo.root, SMALL) });
        read({ Path: join(repo.root, SMALL) });
    });

    it("a second, separate range of a large file can be read", () => {
        read(range(LARGE, 1, 60));
        read(range(LARGE, 120, 180));
    });

    it("lines read before an edit are served again after it", () => {
        const Target = "const v_1_1 = x + 101;",
            Replacement = "const v_1_1 = x + 201;";
        const path = join(repo.root, EDITED);
        read(range(EDITED, 1, 60));
        assert.deepEqual(assertAllowed("read_file", { Path: path }), {}, "unbounded read is left untouched");
        writeFileSync(path, readFileSync(path, "utf8").replace(Target, Replacement));
        finish("edit_file", { Path: path, Target, Replacement }, "Made 1 replacement");
        assert.deepEqual(assertAllowed("read_file", { Path: path }), {}, "post-edit read is left untouched");
        read(range(EDITED, 1, 60));
    });

    it("a test command is allowed", () =>
        assertAllowed("run_command", { CommandLine: "node --test test/clearing.test.js" }));

    for (const [host, tool_name, key] of [
        ["claude", "Read", "file_path"],
        ["gemini", "read_file", "path"],
    ]) {
        it(`${host} reads a small file as asked`, () => {
            const input = {
                cwd: repo.root,
                session_id: host,
                tool_name,
                tool_input: { [key]: join(repo.root, SMALL) },
            };
            assert.deepEqual(JSON.parse(handleHostPreTool(host, input, { ...repo.opts, sessionStore: new Map() })), {});
        });
    }
});

describe("syntax check of an edit", () => {
    before(() => warmGrammars(["a.js", "a.ts", "a.py", "a.go"]));

    for (const [name, file, original, edited] of [
        [
            "a missing closing brace in JavaScript",
            "a.js",
            "export function calc(x) {\n  return x + 1;\n}\n",
            "export function calc(x) {\n  return x + 1;\n",
        ],
        [
            "a broken array in JavaScript",
            "a.js",
            "export const items = [1, 2, 3];\n",
            "export const items = [1, 2, ;\n",
        ],
        [
            "a broken signature in TypeScript",
            "a.ts",
            "export function add(a: number, b: number): number { return a + b; }\n",
            "export function add(a: number, b: number: number { return a + b; }\n",
        ],
        [
            "an unclosed parameter list in Python",
            "a.py",
            "def compute(x, y):\n    return x + y\n",
            "def compute(x, y\n    return x + y\n",
        ],
        [
            "an unclosed parameter list in Go",
            "a.go",
            "package p\nfunc Sum(a int, b int) int { return a + b }\n",
            "package p\nfunc Sum(a int, b int int { return a + b }\n",
        ],
    ]) {
        it(`reports ${name}`, () => {
            const { checked, ok, delta } = checkSyntaxDeltaSync(file, original, edited);
            assert.deepEqual({ checked, ok }, { checked: true, ok: false });
            assert.ok(delta > 0);
        });
    }

    for (const [name, file, original, edited] of [
        [
            "a new default parameter in JavaScript",
            "a.js",
            "export function calc(x) {\n  return x + 1;\n}\n",
            "export function calc(x, step = 1) {\n  if (x < 0) return 0;\n  return x + step;\n}\n",
        ],
        [
            "new optional fields in TypeScript",
            "a.ts",
            "export interface Cfg { ttlMs: number; }\n",
            'export interface Cfg { ttlMs: number; graceMs?: number; mode?: "active" | "grace"; }\n',
        ],
        [
            "a new keyword argument in Python",
            "a.py",
            "def compute(x: int, y: int) -> int:\n    return x + y\n",
            "def compute(x: int, y: int, cap: int = 100) -> int:\n    return min(x + y, cap)\n",
        ],
        [
            "a new guard in Go",
            "a.go",
            "package p\nfunc Sum(a int, b int) int {\n\treturn a + b\n}\n",
            "package p\nfunc Sum(a int, b int) int {\n\tif a < 0 {\n\t\treturn b\n\t}\n\treturn a + b\n}\n",
        ],
    ]) {
        it(`accepts ${name}`, () => {
            const { checked, ok } = checkSyntaxDeltaSync(file, original, edited);
            assert.deepEqual({ checked, ok }, { checked: true, ok: true });
        });
    }
});
