#!/usr/bin/env node
/**
 * Zero-cost deterministic middleware & exec-compression fidelity suite (`bench/eval-middleware.js`).
 *
 * Verifies 5 middleware pillars at $0 API cost:
 *   1. Exec compression fidelity across 56 noisy command outputs (12 tool families):
 *      - 100% critical invariant preservation (exit/failure markers, failing test names,
 *        expected/actual diffs, `file:line` stack frames)
 *      - >= 60% bytes saved across noisy test suites, 0 output inflation
 *   2. `shouldAutoCompressCommand` classification precision:
 *      - 0 false-positive wraps on trivial/interactive/mutating/bounded/background/daemon commands
 *      - 0 false-negative misses on eligible noisy commands
 *   3. Multi-turn hook replay (`handleAgyPreTool`, `handleHostPreTool`, `handleAgyPostTool`):
 *      - 100% AGY protojson schema validity
 *      - 0% false-positive blocks on small files, disjoint line ranges, and post-edit rereads
 *   4. Tree-sitter AST syntax delta guard (`checkSyntaxDeltaSync`):
 *      - 100% detection of injected syntax errors across JS/TS/Python/Go
 *      - 0% false positives on valid partial edits & non-regressing deltas
 *   5. AGY Working-Set Compaction Cliff Guard (`readLatestContextMetricsFast` + `evaluateCompactionCliffGuard`):
 *      - Triggers accurately at `input_tokens + cache_read_tokens >= 140K` (warn) and `>= 180K` (urgent)
 *      - Single-shot per stage (0 duplicate nagging)
 *
 * Usage:
 *   TMPDIR=/var/tmp node bench/eval-middleware.js [--gate] [--json] [--verbose]
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compressCommandOutput, shouldAutoCompressCommand } from '../src/exec/compress.js';
import { buildGraph } from '../src/index.js';
import { handleAgyPreTool, handleHostPreTool } from '../src/hosts/engine/dispatcher.js';
import { handleAgyPostTool } from '../src/hosts/engine/post-tool.js';
import { checkSyntaxDeltaSync, warmAstGuardGrammars } from '../src/util/ast-guard.js';
import { evaluateCompactionCliffGuard, readLatestContextMetricsFast } from '../src/agy/working-set.js';
import { emptyAgySession } from '../src/agy/session.js';

const TMP_ROOT = process.env.TMPDIR || '/var/tmp';
const AGY_PRE_TOOL_ALLOWED_KEYS = new Set(['decision', 'reason', 'permissionOverrides', 'overwrite']);
const AGY_POST_TOOL_ALLOWED_KEYS = new Set(['injectSteps', 'decision', 'reason']);

// ============================================================================
// 1. Synthetic / realistic noisy command output generators (56 cases, 12 tools)
// ============================================================================

function makeNodeTestOutput({ passCount = 300, failures = [], ansi = false } = {}) {
    const g = ansi ? '\x1b[32m' : '';
    const r = ansi ? '\x1b[31m' : '';
    const z = ansi ? '\x1b[0m' : '';
    const lines = ['TAP version 13'];
    for (let i = 1; i <= passCount; i++) {
        lines.push(`${g}ok ${i} - case_${String(i).padStart(3, '0')}_standard_path_validation${z}`);
        lines.push('  ---');
        lines.push(`  duration_ms: ${(0.2 + (i % 7) * 0.1).toFixed(3)}`);
        lines.push('  ...');
    }
    let idx = passCount;
    for (const f of failures) {
        idx += 1;
        lines.push(`${r}not ok ${idx} - ${f.name}${z}`);
        lines.push('  ---');
        lines.push('  duration_ms: 1.420');
        lines.push(`  location: '${f.location}'`);
        lines.push(`  failureType: 'testCodeFailure'`);
        lines.push(`  error: '${f.error}'`);
        lines.push(`  code: 'ERR_ASSERTION'`);
        lines.push(`  actual: ${f.actual}`);
        lines.push(`  expected: ${f.expected}`);
        lines.push(`  stack: |-`);
        lines.push(`    TestContext.<anonymous> (${f.location})`);
        lines.push('  ...');
    }
    lines.push(`1..${idx}`);
    lines.push(`# tests ${idx}`);
    lines.push(`# pass ${passCount}`);
    lines.push(`# fail ${failures.length}`);
    return lines.join('\n') + '\n';
}

function makePytestOutput({ passCount = 300, failures = [], errors = [] } = {}) {
    const lines = ['============================= test session starts ==============================', 'platform linux -- Python 3.12.3, pytest-8.2.0', `collected ${passCount + failures.length + errors.length} items`, ''];
    for (let i = 1; i <= passCount; i++) {
        lines.push(`tests/test_suite_${i % 6}.py::test_case_${String(i).padStart(3, '0')}_nominal PASSED [${String(Math.floor((i * 100) / Math.max(1, passCount))).padStart(3)}%]`);
    }
    for (const f of failures) {
        lines.push(`${f.file}::${f.name} FAILED [ 99%]`);
    }
    for (const e of errors) {
        lines.push(`${e.file}::${e.name} ERROR [100%]`);
    }
    if (failures.length > 0) {
        lines.push('', '=================================== FAILURES ===================================');
        for (const f of failures) {
            lines.push(`_____________________________ ${f.name} _____________________________`, '');
            lines.push(`    def ${f.name}():`);
            lines.push(`>       assert ${f.actual} == ${f.expected}`);
            lines.push(`E       AssertionError: assert ${f.actual} == ${f.expected}`);
            lines.push('');
            lines.push(`${f.file}:${f.line}: AssertionError`);
        }
    }
    if (errors.length > 0) {
        lines.push('', '==================================== ERRORS ====================================');
        for (const e of errors) {
            lines.push(`_______________________ ERROR at setup of ${e.name} _______________________`);
            lines.push(`${e.file}:${e.line}: ${e.error}`);
        }
    }
    lines.push('=========================== short test summary info ============================');
    for (const f of failures) lines.push(`FAILED ${f.file}::${f.name} - AssertionError: assert ${f.actual} == ${f.expected}`);
    for (const e of errors) lines.push(`ERROR ${e.file}::${e.name} - ${e.error}`);
    lines.push(`=================== ${failures.length} failed, ${passCount} passed${errors.length ? `, ${errors.length} error` : ''} in 1.84s ===================`);
    return lines.join('\n') + '\n';
}

function makeUnittestOutput({ passCount = 280, failures = [] } = {}) {
    const lines = [];
    for (let i = 1; i <= passCount; i++) {
        lines.push(`test_case_${String(i).padStart(3, '0')}_nominal (tests.test_stress_backoff.TestStressBackoff) ... ok`);
    }
    for (const f of failures) {
        lines.push(`${f.name} (${f.suite}) ... ${f.kind || 'FAIL'}`);
    }
    lines.push('');
    for (const f of failures) {
        lines.push('======================================================================');
        lines.push(`${f.kind || 'FAIL'}: ${f.name} (${f.suite})`);
        lines.push('----------------------------------------------------------------------');
        lines.push('Traceback (most recent call last):');
        lines.push(`  File "${f.file}", line ${f.line}, in ${f.name}`);
        lines.push(`    ${f.stmt}`);
        lines.push(`${f.exc}`);
        lines.push('');
    }
    lines.push('----------------------------------------------------------------------');
    lines.push(`Ran ${passCount + failures.length} tests in 0.412s`, '');
    lines.push(failures.length > 0 ? `FAILED (failures=${failures.length})` : 'OK');
    return lines.join('\n') + '\n';
}

function makeGoTestOutput({ passCount = 250, failures = [] } = {}) {
    const lines = [];
    for (let i = 1; i <= passCount; i++) {
        lines.push(`=== RUN   TestCase_${String(i).padStart(3, '0')}_Eval`);
        lines.push(`--- PASS: TestCase_${String(i).padStart(3, '0')}_Eval (0.00s)`);
    }
    for (const f of failures) {
        lines.push(`=== RUN   ${f.name}`);
        lines.push(`    ${f.file}:${f.line}: ${f.msg}`);
        lines.push(`--- FAIL: ${f.name} (0.01s)`);
    }
    if (failures.length > 0) {
        lines.push('FAIL');
        lines.push(`FAIL\tgithub.com/acme/flags/internal/eval\t0.318s`);
    } else {
        lines.push('PASS');
        lines.push(`ok  \tgithub.com/acme/flags/internal/eval\t0.214s`);
    }
    return lines.join('\n') + '\n';
}

function makeCargoTestOutput({ passCount = 260, failures = [] } = {}) {
    const lines = ['   Compiling core_engine v0.4.0 (/work/repo)', '    Finished test [unoptimized + debuginfo] target(s) in 0.82s', `     Running unittests src/lib.rs (target/debug/deps/core_engine-abc123)`, '', `running ${passCount + failures.length} tests`];
    for (let i = 1; i <= passCount; i++) {
        lines.push(`test engine::tests::case_${String(i).padStart(3, '0')}_ok ... ok`);
    }
    for (const f of failures) {
        lines.push(`test ${f.name} ... FAILED`);
    }
    if (failures.length > 0) {
        lines.push('', 'failures:', '');
        for (const f of failures) {
            lines.push(`---- ${f.name} stdout ----`);
            lines.push(`thread '${f.name}' panicked at ${f.file}:${f.line}:9:`);
            lines.push(f.msg);
            lines.push('');
        }
        lines.push('failures:');
        for (const f of failures) lines.push(`    ${f.name}`);
        lines.push('', `test result: FAILED. ${passCount} passed; ${failures.length} failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.14s`);
    } else {
        lines.push('', `test result: ok. ${passCount} passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.09s`);
    }
    return lines.join('\n') + '\n';
}

function makeTscOutput({ count = 120, anchor } = {}) {
    const lines = [];
    if (anchor) lines.push(anchor);
    for (let i = 1; i <= count; i++) {
        lines.push(`src/modules/mod_${String(i % 18).padStart(2, '0')}.ts(${10 + i},14): error TS2345: Argument of type 'string | undefined' is not assignable to parameter of type 'string'.`);
    }
    lines.push('', `Found ${count + (anchor ? 1 : 0)} errors in 19 files.`);
    return lines.join('\n') + '\n';
}

function makeEslintOutput({ warnCount = 160, errors = [] } = {}) {
    const lines = [];
    for (const e of errors) {
        lines.push(`/work/repo/${e.file}`);
        lines.push(`  ${e.line}:${e.col}  error  ${e.msg}  ${e.rule}`);
        lines.push('');
    }
    for (let f = 1; f <= 16; f++) {
        lines.push(`/work/repo/src/adapters/adapter_${String(f).padStart(2, '0')}.js`);
        for (let w = 1; w <= Math.ceil(warnCount / 16); w++) {
            lines.push(`  ${w * 3}:7  warning  Unused variable 'tmp_${w}'  no-unused-vars`);
        }
        lines.push('');
    }
    lines.push(`✖ ${warnCount + errors.length} problems (${errors.length} errors, ${warnCount} warnings)`);
    return lines.join('\n') + '\n';
}

function makeBuildOutput({ objCount = 220, errFile, errLine, errMsg, tool = 'make' } = {}) {
    const lines = [];
    for (let i = 1; i <= objCount; i++) {
        const pct = Math.min(99, Math.floor((i * 100) / (objCount + 2)));
        lines.push(tool === 'cmake'
            ? `[${String(pct).padStart(3)}%] Building CXX object CMakeFiles/app.dir/src/unit_${String(i).padStart(3, '0')}.cpp.o`
            : `g++ -O2 -Wall -c src/unit_${String(i).padStart(3, '0')}.cpp -o build/unit_${String(i).padStart(3, '0')}.o`);
    }
    lines.push(`${errFile}:${errLine}:15: error: ${errMsg}`);
    lines.push(`make: *** [Makefile:42: build/app] Error 2`);
    return lines.join('\n') + '\n';
}

function makeGitDiffOutput({ fileCount = 10, linesPerFile = 45 } = {}) {
    const lines = [];
    for (let f = 1; f <= fileCount; f++) {
        const rel = `src/module_${String(f).padStart(2, '0')}/handler.js`;
        lines.push(`diff --git a/${rel} b/${rel}`);
        lines.push(`index 1111111..2222222 100644`);
        lines.push(`--- a/${rel}`);
        lines.push(`+++ b/${rel}`);
        lines.push(`@@ -1,${linesPerFile} +1,${linesPerFile + 1} @@`);
        for (let k = 1; k <= linesPerFile; k++) {
            lines.push(` const row_${f}_${k} = computeStep(${k});`);
        }
        lines.push(`-return row_${f}_1;`);
        lines.push(`+return row_${f}_1 + 1;`);
    }
    return lines.join('\n') + '\n';
}

function makeGitLogOutput({ commits = 140 } = {}) {
    const lines = [];
    for (let i = 1; i <= commits; i++) {
        const sha = String(i).padStart(40, 'a');
        lines.push(`commit ${sha}`);
        lines.push(`Author: Dev <dev@example.invalid>`);
        lines.push(`Date:   Mon Dec 01 12:00:00 2026 +0000`);
        lines.push('');
        lines.push(`    feat(module-${i}): update clearing batch step ${i}`);
        lines.push('');
    }
    return lines.join('\n') + '\n';
}

function makeRgOutput({ matches = 300 } = {}) {
    const lines = [];
    for (let i = 1; i <= matches; i++) {
        const f = `src/adapters/rail_${String((i % 25) + 1).padStart(2, '0')}.js`;
        lines.push(`${f}:${10 + (i % 90)}:    return validateRecord(payload_${i});`);
    }
    return lines.join('\n') + '\n';
}

function buildCompressionCases() {
    const cases = [];
    const add = (id, family, cmd, raw, { exitCode = 0, isNoisyTest = false, requiredTokens = [] } = {}) => {
        cases.push({ id, family, cmd, raw, exitCode, isNoisyTest, requiredTokens });
    };

    // --- node --test (6 cases) ---
    add('node-pass-300', 'node_test', 'node --test test/stress.test.js', makeNodeTestOutput({ passCount: 300 }), { exitCode: 0, isNoisyTest: true, requiredTokens: ['# tests 300', '# pass 300', '# fail 0'] });
    add('node-fail-2', 'node_test', 'node --test test/stress-settlement.test.js', makeNodeTestOutput({
        passCount: 340,
        failures: [
            { name: 'case_398_uneven_fee_split', location: 'test/stress-settlement.test.js:1192:5', error: 'Expected values to be strictly equal: 24 !== 25', actual: 24, expected: 25 },
            { name: 'case_400_kwd_exponent', location: 'src/core/money.js:97:12', error: 'Expected values to be strictly equal: 2 !== 3', actual: 2, expected: 3 },
        ],
    }), { exitCode: 1, isNoisyTest: true, requiredTokens: ['case_398_uneven_fee_split', 'case_400_kwd_exponent', 'actual: 24', 'expected: 25', 'test/stress-settlement.test.js:1192', 'src/core/money.js:97'] });
    add('node-ansi-fail', 'node_test', 'node --test test/clearing.test.js', makeNodeTestOutput({
        passCount: 360,
        ansi: true,
        failures: [{ name: 'bhd_reconcile_balance', location: 'src/ledger/journal.js:224:9', error: 'Unbalanced journal posting', actual: -1, expected: 0 }],
    }), { exitCode: 1, isNoisyTest: true, requiredTokens: ['bhd_reconcile_balance', 'src/ledger/journal.js:224', 'Unbalanced journal posting'] });
    add('node-typeerr', 'node_test', 'node --test test/batch.test.js', makeNodeTestOutput({
        passCount: 250,
        failures: [{ name: 'partial_batch_velocity', location: 'src/clearing/batch.js:394:11', error: 'TypeError: Cannot read properties of undefined', actual: 'undefined', expected: 'true' }],
    }), { exitCode: 1, isNoisyTest: true, requiredTokens: ['partial_batch_velocity', 'src/clearing/batch.js:394', 'TypeError'] });
    add('npm-test-fail', 'node_test', 'npm test', makeNodeTestOutput({
        passCount: 280,
        failures: [{ name: 'idempotency_grace_replay', location: 'src/core/idempotency.js:149:7', error: 'Expected grace status', actual: '"expired"', expected: '"grace"' }],
    }), { exitCode: 1, isNoisyTest: true, requiredTokens: ['idempotency_grace_replay', 'src/core/idempotency.js:149', '"grace"'] });
    add('node-3-fails', 'node_test', 'node --test test/all.test.js', makeNodeTestOutput({
        passCount: 220,
        failures: [
            { name: 'webhook_event_id_a', location: 'src/webhooks/notifier.js:12:5', error: 'missing eventId', actual: 'undefined', expected: '"tx:1"' },
            { name: 'webhook_event_id_b', location: 'src/webhooks/notifier.js:14:5', error: 'bad type', actual: '"cleared"', expected: '"replayed"' },
            { name: 'webhook_event_id_c', location: 'src/clearing/dispatcher.js:55:9', error: 'not emitted', actual: 1, expected: 2 },
        ],
    }), { exitCode: 1, isNoisyTest: true, requiredTokens: ['webhook_event_id_a', 'webhook_event_id_b', 'webhook_event_id_c', 'src/webhooks/notifier.js:12', 'src/clearing/dispatcher.js:55'] });

    // --- pytest (6 cases) ---
    add('pytest-pass-320', 'pytest', 'pytest -v tests/', makePytestOutput({ passCount: 320 }), { exitCode: 0, isNoisyTest: true, requiredTokens: ['320 passed'] });
    add('pytest-fail-2', 'pytest', 'pytest -v tests/test_backoff.py', makePytestOutput({
        passCount: 300,
        failures: [
            { file: 'tests/test_backoff.py', line: 84, name: 'test_backoff_cap_overflow', actual: 12500, expected: 10000 },
            { file: 'tests/test_dlq.py', line: 41, name: 'test_dlq_attempt_four_retries', actual: '"dead_letter"', expected: '"retry"' },
        ],
    }), { exitCode: 1, isNoisyTest: true, requiredTokens: ['test_backoff_cap_overflow', 'test_dlq_attempt_four_retries', '12500 == 10000', 'tests/test_backoff.py:84', 'tests/test_dlq.py:41'] });
    add('pytest-param-fail', 'pytest', 'pytest -vv tests/', makePytestOutput({
        passCount: 280,
        failures: [{ file: 'tests/test_preempt.py', line: 67, name: 'test_preempt_lowest_priority', actual: '["j-mid"]', expected: '["j-low1"]' }],
    }), { exitCode: 1, isNoisyTest: true, requiredTokens: ['test_preempt_lowest_priority', 'tests/test_preempt.py:67', '["j-low1"]'] });
    add('pytest-setup-err', 'pytest', 'python3 -m pytest tests/', makePytestOutput({
        passCount: 260,
        errors: [{ file: 'tests/conftest.py', line: 29, name: 'test_lease_renewal', error: 'RuntimeError: lease active' }],
    }), { exitCode: 1, isNoisyTest: true, requiredTokens: ['test_lease_renewal', 'tests/conftest.py:29', 'RuntimeError'] });
    add('pytest-400-fail', 'pytest', 'pytest tests/test_mesh.py', makePytestOutput({
        passCount: 400,
        failures: [{ file: 'kestrel/leases/fencing.py', line: 19, name: 'test_monotonic_epoch', actual: 'True', expected: 'False' }],
    }), { exitCode: 1, isNoisyTest: true, requiredTokens: ['test_monotonic_epoch', 'kestrel/leases/fencing.py:19', 'True == False'] });
    add('pytest-3-fails', 'pytest', 'pytest -v tests/test_all.py', makePytestOutput({
        passCount: 290,
        failures: [
            { file: 'tests/test_a.py', line: 15, name: 'test_alpha_step', actual: 4, expected: 3 },
            { file: 'tests/test_b.py', line: 28, name: 'test_beta_clamp', actual: 11, expected: 10 },
            { file: 'tests/test_c.py', line: 92, name: 'test_gamma_fence', actual: '"ok"', expected: '"stale_fence"' },
        ],
    }), { exitCode: 1, isNoisyTest: true, requiredTokens: ['test_alpha_step', 'test_beta_clamp', 'test_gamma_fence', 'tests/test_a.py:15', 'tests/test_c.py:92'] });

    // --- unittest (5 cases) ---
    add('unittest-pass-300', 'unittest', 'python3 -m unittest -v tests/test_stress_backoff.py', makeUnittestOutput({ passCount: 300 }), { exitCode: 0, isNoisyTest: true, requiredTokens: ['Ran 300 tests', 'OK'] });
    add('unittest-fail-2', 'unittest', 'python3 -m unittest -v tests/test_stress_backoff.py', makeUnittestOutput({
        passCount: 300,
        failures: [
            { name: 'test_case_301_backoff_respects_max_delay_cap', suite: 'tests.test_stress_backoff.TestStressBackoff', file: 'tests/test_stress_backoff.py', line: 118, stmt: 'self.assertLessEqual(delay, 10_000)', exc: 'AssertionError: 12500 not less than or equal to 10000' },
            { name: 'test_case_302_deadletter_does_not_quarantine', suite: 'tests.test_stress_backoff.TestStressBackoff', file: 'tests/test_stress_backoff.py', line: 123, stmt: 'self.assertEqual(res["action"], "retry")', exc: "AssertionError: 'dead_letter' != 'retry'" },
        ],
    }), { exitCode: 1, isNoisyTest: true, requiredTokens: ['test_case_301_backoff_respects_max_delay_cap', 'test_case_302_deadletter_does_not_quarantine', '12500 not less than or equal to 10000', 'tests/test_stress_backoff.py', 'line 118'] });
    add('unittest-err', 'unittest', 'python3 -m unittest discover -v -s tests', makeUnittestOutput({
        passCount: 260,
        failures: [{ kind: 'ERROR', name: 'test_revoke_missing_lease', suite: 'tests.test_leases.TestLeases', file: 'kestrel/leases/coordinator.py', line: 52, stmt: 'del self._leases[job_id]', exc: "KeyError: 'job-missing'" }],
    }), { exitCode: 1, isNoisyTest: true, requiredTokens: ['test_revoke_missing_lease', 'kestrel/leases/coordinator.py', 'line 52', "KeyError: 'job-missing'"] });
    add('unittest-3-fails', 'unittest', 'python3 -m unittest -v tests/test_all.py', makeUnittestOutput({
        passCount: 240,
        failures: [
            { name: 'test_step_origin', suite: 'tests.test_coercers.TestCodec', file: 'tests/test_coercers.py', line: 34, stmt: 'self.assertEqual(got, 4)', exc: 'AssertionError: 6 != 4' },
            { name: 'test_step_negative', suite: 'tests.test_coercers.TestCodec', file: 'tests/test_coercers.py', line: 48, stmt: 'self.assertRaises(ValueError)', exc: 'AssertionError: ValueError not raised' },
            { name: 'test_info_dict_step', suite: 'tests.test_coercers.TestCodec', file: 'tests/test_coercers.py', line: 61, stmt: 'self.assertEqual(d["step"], 3)', exc: "KeyError: 'step'" },
        ],
    }), { exitCode: 1, isNoisyTest: true, requiredTokens: ['test_step_origin', 'test_step_negative', 'test_info_dict_step', '6 != 4'] });
    add('unittest-py-short', 'unittest', 'python -m unittest discover -s tests -v', makeUnittestOutput({
        passCount: 250,
        failures: [{ name: 'test_telemetry_counters', suite: 'tests.test_exec.TestExec', file: 'kestrel/workers/executor.py', line: 27, stmt: 'self.assertEqual(cnt, 1)', exc: 'AssertionError: 0 != 1' }],
    }), { exitCode: 1, isNoisyTest: true, requiredTokens: ['test_telemetry_counters', 'kestrel/workers/executor.py', '0 != 1'] });

    // --- go test (5 cases) ---
    add('go-pass-280', 'go_test', 'go test -v ./...', makeGoTestOutput({ passCount: 280 }), { exitCode: 0, isNoisyTest: true, requiredTokens: ['PASS'] });
    add('go-fail-2', 'go_test', 'go test -v ./internal/eval/...', makeGoTestOutput({
        passCount: 260,
        failures: [
            { name: 'TestFetchRuleSegments', file: 'storage_test.go', line: 88, msg: 'got 4 segments, want 5' },
            { name: 'TestSnapshotConsistency', file: 'snapshot_test.go', line: 142, msg: 'unexpected hash mismatch' },
        ],
    }), { exitCode: 1, isNoisyTest: true, requiredTokens: ['TestFetchRuleSegments', 'TestSnapshotConsistency', 'storage_test.go:88', 'got 4 segments, want 5'] });
    add('go-subtest-fail', 'go_test', 'go test -v -race ./...', makeGoTestOutput({
        passCount: 240,
        failures: [{ name: 'TestEval/edge_case_19', file: 'eval_test.go', line: 64, msg: 'expected true, got false' }],
    }), { exitCode: 1, isNoisyTest: true, requiredTokens: ['TestEval/edge_case_19', 'eval_test.go:64', 'expected true, got false'] });
    add('go-panic', 'go_test', 'go test -v ./internal/server/...', makeGoTestOutput({
        passCount: 230,
        failures: [{ name: 'TestNilSegmentPanic', file: 'server.go', line: 142, msg: 'panic: runtime error: invalid memory address' }],
    }), { exitCode: 1, isNoisyTest: true, requiredTokens: ['TestNilSegmentPanic', 'server.go:142', 'panic:'] });
    add('go-fail-3', 'go_test', 'go test -v ./pkg/...', makeGoTestOutput({
        passCount: 220,
        failures: [
            { name: 'TestWalFrameCrc', file: 'wal_test.go', line: 31, msg: 'crc mismatch: got 0xaa want 0xbb' },
            { name: 'TestRaftQuorum', file: 'raft_test.go', line: 77, msg: 'term did not advance' },
            { name: 'TestTlsDialAuth', file: 'tls_test.go', line: 53, msg: 'cert rejected' },
        ],
    }), { exitCode: 1, isNoisyTest: true, requiredTokens: ['TestWalFrameCrc', 'TestRaftQuorum', 'TestTlsDialAuth', 'wal_test.go:31'] });

    // --- cargo test (5 cases) ---
    add('cargo-pass-280', 'cargo_test', 'cargo test', makeCargoTestOutput({ passCount: 280 }), { exitCode: 0, isNoisyTest: true, requiredTokens: ['280 passed'] });
    add('cargo-fail-2', 'cargo_test', 'cargo test', makeCargoTestOutput({
        passCount: 270,
        failures: [
            { name: 'varint::tests::encode_overflow', file: 'src/varint.rs', line: 47, msg: 'assertion `left == right` failed\n  left: 128\n right: 127' },
            { name: 'lexer::tests::utf8_span_width', file: 'src/lexer_span.rs', line: 89, msg: 'assertion `left == right` failed\n  left: 4\n right: 3' },
        ],
    }), { exitCode: 1, isNoisyTest: true, requiredTokens: ['varint::tests::encode_overflow', 'lexer::tests::utf8_span_width', 'src/varint.rs:47', 'left: 128', 'right: 127'] });
    add('cargo-cycle-panic', 'cargo_test', 'cargo test --workspace', makeCargoTestOutput({
        passCount: 250,
        failures: [{ name: 'typecheck::tests::detects_cycle', file: 'src/typecheck.rs', line: 93, msg: 'explicit panic: cycle missed' }],
    }), { exitCode: 1, isNoisyTest: true, requiredTokens: ['typecheck::tests::detects_cycle', 'src/typecheck.rs:93', 'cycle missed'] });
    add('cargo-nocapture', 'cargo_test', 'cargo test -- --nocapture', makeCargoTestOutput({
        passCount: 240,
        failures: [{ name: 'emit::tests::luau_buffer_pack', file: 'src/emit_luau.rs', line: 112, msg: 'assertion `left == right` failed\n  left: 16\n right: 8' }],
    }), { exitCode: 1, isNoisyTest: true, requiredTokens: ['emit::tests::luau_buffer_pack', 'src/emit_luau.rs:112', 'left: 16'] });
    add('cargo-3-fails', 'cargo_test', 'cargo test --all-targets', makeCargoTestOutput({
        passCount: 220,
        failures: [
            { name: 'bus::tests::publish_a', file: 'src/bus.rs', line: 21, msg: 'left: 1 right: 2' },
            { name: 'bus::tests::publish_b', file: 'src/bus.rs', line: 44, msg: 'left: 3 right: 4' },
            { name: 'bus::tests::publish_c', file: 'src/bus.rs', line: 68, msg: 'left: 5 right: 6' },
        ],
    }), { exitCode: 1, isNoisyTest: true, requiredTokens: ['bus::tests::publish_a', 'bus::tests::publish_b', 'bus::tests::publish_c', 'src/bus.rs:21'] });

    // --- tsc (4 cases) ---
    add('tsc-120', 'tsc', 'npx tsc --noEmit', makeTscOutput({ count: 120, anchor: "src/common/KeyringFacade.ts(54,12): error TS2345: Argument of type 'CipherMode' is not assignable." }), { exitCode: 2, requiredTokens: ['src/common/KeyringFacade.ts(54,12)', 'TS2345'] });
    add('tsc-80', 'tsc', 'tsc --noEmit -p tsconfig.json', makeTscOutput({ count: 80, anchor: "packages/prism/src/node/live_reload.ts(188,5): error TS2322: Type 'null' is not assignable to type 'Boundary'." }), { exitCode: 2, requiredTokens: ['live_reload.ts(188,5)', 'TS2322'] });
    add('tsc-60', 'tsc', 'tsc --noEmit', makeTscOutput({ count: 60, anchor: "src/login/LoginListener.ts(73,9): error TS7006: Parameter 'mode' implicitly has an 'any' type." }), { exitCode: 2, requiredTokens: ['LoginListener.ts(73,9)', 'TS7006'] });
    add('tsc-95', 'tsc', 'pnpm exec tsc --noEmit', makeTscOutput({ count: 95, anchor: "src/misc/DeviceConfig.ts(119,3): error TS2339: Property 'installKeyringMasterSecret' does not exist." }), { exitCode: 2, requiredTokens: ['DeviceConfig.ts(119,3)', 'TS2339'] });

    // --- eslint (4 cases) ---
    add('eslint-160', 'eslint', 'npx eslint src/', makeEslintOutput({ warnCount: 160, errors: [{ file: 'src/clearing/dispatcher.js', line: 42, col: 10, msg: "'emitWebhook' is not defined", rule: 'no-undef' }] }), { exitCode: 1, requiredTokens: ['src/clearing/dispatcher.js', '42:10', 'no-undef'] });
    add('eslint-200', 'eslint', 'eslint src/ test/', makeEslintOutput({ warnCount: 200, errors: [{ file: 'src/core/money.js', line: 88, col: 5, msg: 'Unexpected constant condition', rule: 'no-constant-condition' }] }), { exitCode: 1, requiredTokens: ['src/core/money.js', '88:5', 'no-constant-condition'] });
    add('eslint-stylish', 'eslint', 'eslint --format stylish src/', makeEslintOutput({ warnCount: 140, errors: [{ file: 'src/clearing/batch.js', line: 27, col: 12, msg: 'Unreachable code', rule: 'no-unreachable' }] }), { exitCode: 1, requiredTokens: ['src/clearing/batch.js', '27:12', 'no-unreachable'] });
    add('eslint-multi', 'eslint', 'npx eslint packages/', makeEslintOutput({
        warnCount: 150,
        errors: [
            { file: 'src/a.js', line: 11, col: 3, msg: 'Missing return', rule: 'consistent-return' },
            { file: 'src/b.js', line: 22, col: 8, msg: 'Duplicate key', rule: 'no-dupe-keys' },
        ],
    }), { exitCode: 1, requiredTokens: ['src/a.js', '11:3', 'src/b.js', '22:8'] });

    // --- make / cmake (4 cases) ---
    add('make-cxx-err', 'make_cmake', 'make -j8', makeBuildOutput({ objCount: 220, errFile: 'src/ring_buffer.cpp', errLine: 81, errMsg: "expected ';' before '}' token", tool: 'make' }), { exitCode: 2, requiredTokens: ['src/ring_buffer.cpp:81', "expected ';'", 'Error 2'] });
    add('cmake-build-err', 'make_cmake', 'cmake --build build -j8', makeBuildOutput({ objCount: 250, errFile: 'src/engine.cpp', errLine: 112, errMsg: "no matching function for call to 'pushFrame'", tool: 'cmake' }), { exitCode: 2, requiredTokens: ['src/engine.cpp:112', 'pushFrame'] });
    add('make-header-err', 'make_cmake', 'make all', makeBuildOutput({ objCount: 200, errFile: 'include/frame.h', errLine: 29, errMsg: "'uint64_t' does not name a type", tool: 'make' }), { exitCode: 2, requiredTokens: ['include/frame.h:29', 'uint64_t'] });
    add('cmake-target-err', 'make_cmake', 'cmake --build build --target unit_tests', makeBuildOutput({ objCount: 230, errFile: 'tests/ring_test.cpp', errLine: 55, errMsg: 'static assertion failed', tool: 'cmake' }), { exitCode: 2, requiredTokens: ['tests/ring_test.cpp:55', 'static assertion failed'] });

    // --- git diff (4 cases) ---
    add('git-diff-10', 'git_diff', 'git diff', makeGitDiffOutput({ fileCount: 10, linesPerFile: 45 }), { exitCode: 0, requiredTokens: ['src/module_01/handler.js'] });
    add('git-diff-head', 'git_diff', 'git diff HEAD~1', makeGitDiffOutput({ fileCount: 12, linesPerFile: 50 }), { exitCode: 0, requiredTokens: ['src/module_01/handler.js'] });
    add('git-diff-src', 'git_diff', 'git diff src/', makeGitDiffOutput({ fileCount: 8, linesPerFile: 60 }), { exitCode: 0, requiredTokens: ['src/module_01/handler.js'] });
    add('git-diff-cached', 'git_diff', 'git diff --cached', makeGitDiffOutput({ fileCount: 9, linesPerFile: 55 }), { exitCode: 0, requiredTokens: ['src/module_01/handler.js'] });

    // --- git log (4 cases) ---
    add('git-log-140', 'git_log', 'git log -n 140', makeGitLogOutput({ commits: 140 }), { exitCode: 0, requiredTokens: ['feat(module-1):'] });
    add('git-log-200', 'git_log', 'git log -n 200', makeGitLogOutput({ commits: 200 }), { exitCode: 0, requiredTokens: ['feat(module-1):'] });
    add('git-log-stat', 'git_log', 'git log --stat -n 120', makeGitLogOutput({ commits: 120 }), { exitCode: 0, requiredTokens: ['feat(module-1):'] });
    add('git-log-branch', 'git_log', 'git log main -n 160', makeGitLogOutput({ commits: 160 }), { exitCode: 0, requiredTokens: ['feat(module-1):'] });

    // --- rg (4 cases) ---
    add('rg-300', 'rg', 'rg -n "validateRecord" src/', makeRgOutput({ matches: 300 }), { exitCode: 0, requiredTokens: ['src/adapters/rail_02.js'] });
    add('rg-350', 'rg', 'rg "validateRecord" src/', makeRgOutput({ matches: 350 }), { exitCode: 0, requiredTokens: ['validateRecord'] });
    add('rg-260', 'rg', 'rg -n "computeStep" src/', makeRgOutput({ matches: 260 }), { exitCode: 0, requiredTokens: ['src/adapters/'] });
    add('rg-400', 'rg', 'rg --no-heading -n "payload_" src/', makeRgOutput({ matches: 400 }), { exitCode: 0, requiredTokens: ['payload_1'] });

    // --- piped pytest / test runner | tee (5 cases) ---
    add('pipe-pytest-tee-1', 'piped_tee', 'pytest -v tests/ | tee /var/tmp/pytest.log', makePytestOutput({
        passCount: 310,
        failures: [
            { file: 'tests/test_backoff.py', line: 72, name: 'test_piped_cap_overflow', actual: 12500, expected: 10000 },
            { file: 'tests/test_dlq.py', line: 54, name: 'test_piped_dlq_threshold', actual: '"dead_letter"', expected: '"retry"' },
        ],
    }), { exitCode: 1, isNoisyTest: true, requiredTokens: ['test_piped_cap_overflow', 'test_piped_dlq_threshold', '12500 == 10000', 'tests/test_backoff.py:72', 'tests/test_dlq.py:54'] });
    add('pipe-pytest-tee-2', 'piped_tee', 'python3 -m pytest tests/test_mesh.py 2>&1 | tee /var/tmp/mesh.log', makePytestOutput({
        passCount: 280,
        failures: [{ file: 'kestrel/policies/backoff.py', line: 18, name: 'test_jitter_upper_bound', actual: 11200, expected: 10000 }],
    }), { exitCode: 1, isNoisyTest: true, requiredTokens: ['test_jitter_upper_bound', 'kestrel/policies/backoff.py:18', '11200 == 10000'] });
    add('pipe-pytest-tee-pass', 'piped_tee', 'pytest -vv tests/ | tee -a /var/tmp/pass.log', makePytestOutput({ passCount: 340 }), { exitCode: 0, isNoisyTest: true, requiredTokens: ['340 passed'] });
    add('pipe-node-tee', 'piped_tee', 'node --test test/stress-settlement.test.js | tee /var/tmp/node.log', makeNodeTestOutput({
        passCount: 340,
        failures: [{ name: 'case_399_bhd_fee_conservation', location: 'test/stress-settlement.test.js:1204:5', error: 'Expected 439 === 440', actual: 439, expected: 440 }],
    }), { exitCode: 1, isNoisyTest: true, requiredTokens: ['case_399_bhd_fee_conservation', 'test/stress-settlement.test.js:1204', 'actual: 439', 'expected: 440'] });
    add('pipe-cargo-tee', 'piped_tee', 'cargo test | tee /var/tmp/cargo.log', makeCargoTestOutput({
        passCount: 270,
        failures: [{ name: 'varint::tests::piped_leb128_roundtrip', file: 'src/varint.rs', line: 61, msg: 'assertion `left == right` failed\n  left: 255\n right: 254' }],
    }), { exitCode: 1, isNoisyTest: true, requiredTokens: ['varint::tests::piped_leb128_roundtrip', 'src/varint.rs:61', 'left: 255'] });

    return cases;
}

function evalExecCompression() {
    const cases = buildCompressionCases();
    let totalRawBytes = 0;
    let totalCompBytes = 0;
    let noisyTestRawBytes = 0;
    let noisyTestCompBytes = 0;
    let inflatedCount = 0;
    let invariantCasesPassed = 0;
    const failures = [];

    for (const c of cases) {
        const res = compressCommandOutput(c.cmd, c.raw, { exitCode: c.exitCode, maxBytes: 6000 });
        totalRawBytes += res.rawBytes;
        totalCompBytes += res.compressedBytes;
        if (c.isNoisyTest) {
            noisyTestRawBytes += res.rawBytes;
            noisyTestCompBytes += res.compressedBytes;
        }
        if (res.compressedBytes > res.rawBytes) {
            inflatedCount += 1;
            failures.push({ id: c.id, kind: 'inflated', detail: `comp=${res.compressedBytes} > raw=${res.rawBytes}` });
            continue;
        }
        const missing = c.requiredTokens.filter((tok) => !res.text.includes(tok));
        if (missing.length === 0) {
            invariantCasesPassed += 1;
        } else {
            failures.push({
                id: c.id,
                family: c.family,
                filterKind: res.kind,
                kind: 'missing_invariants',
                missing,
                rawBytes: res.rawBytes,
                compressedBytes: res.compressedBytes,
            });
        }
    }

    const overallSavedPct = totalRawBytes > 0 ? Number((((totalRawBytes - totalCompBytes) / totalRawBytes) * 100).toFixed(2)) : 0;
    const noisyTestSavedPct = noisyTestRawBytes > 0 ? Number((((noisyTestRawBytes - noisyTestCompBytes) / noisyTestRawBytes) * 100).toFixed(2)) : 0;
    const invariantPassPct = Number(((invariantCasesPassed / cases.length) * 100).toFixed(2));
    const passed = invariantCasesPassed === cases.length && inflatedCount === 0 && noisyTestSavedPct >= 60;

    return {
        passed,
        totalCases: cases.length,
        invariantCasesPassed,
        invariantPassPct,
        inflatedCount,
        overallSavedPct,
        noisyTestSavedPct,
        noisyTestTargetPct: 60,
        failures,
    };
}

// ============================================================================
// 2. `shouldAutoCompressCommand` false-positive & recall audit
// ============================================================================

function evalAutoCompressClassifier() {
    const mustNotWrap = [
        { cmd: 'ls', reason: 'trivial ls' },
        { cmd: 'ls -la', reason: 'trivial ls -la' },
        { cmd: 'ls -la src/', reason: 'trivial ls dir' },
        { cmd: 'git status', reason: 'trivial git status' },
        { cmd: 'git status -sb', reason: 'short git status' },
        { cmd: 'git branch', reason: 'trivial git branch' },
        { cmd: 'git branch -vv', reason: 'short git branch' },
        { cmd: 'git commit -m "fix bug"', reason: 'mutating git commit' },
        { cmd: 'git add -A', reason: 'mutating git add' },
        { cmd: 'git push origin main', reason: 'mutating git push' },
        { cmd: "sed -i 's/foo/bar/g' src/a.js", reason: 'mutating sed -i' },
        { cmd: 'cat package.json', reason: 'plain cat' },
        { cmd: 'cat README.md', reason: 'plain cat README' },
        { cmd: 'npm test | head -n 20', reason: 'already bounded | head -n 20' },
        { cmd: 'git log | head -n 20', reason: 'already bounded git log | head -n 20' },
        { cmd: 'rg "foo" src/ | tail -n 25', reason: 'already bounded | tail -n 25' },
        { cmd: 'pytest tests/ | wc -l', reason: 'already bounded | wc -l' },
        { cmd: 'node server.js &', reason: 'background &' },
        { cmd: 'python3 -m http.server 8080 &', reason: 'background python &' },
        { cmd: 'npm test', opts: { isDaemon: true }, reason: 'daemon mode' },
        { cmd: 'vim src/index.js', reason: 'interactive vim' },
        { cmd: 'less README.md', reason: 'interactive less' },
        { cmd: 'node', reason: 'bare REPL' },
        { cmd: 'plexer exec -- npm test', reason: 'already plexer exec' },
        { cmd: 'rm -rf dist', reason: 'mutating rm' },
        { cmd: 'mkdir -p build/out', reason: 'mutating mkdir' },
        { cmd: 'find src -name "*.js"', reason: 'fast file discovery find' },
        { cmd: 'rg -n "computeSettlementFeeSplit" src/', reason: 'fast ripgrep search' },
        { cmd: 'git log -n 20', reason: 'bounded git log -n 20' },
        { cmd: 'git log -n 50', reason: 'bounded git log -n 50' },
    ];

    const mustWrap = [
        'node --test test/stress-settlement.test.js',
        'npm test',
        'pytest -v tests/',
        'python3 -m unittest -v tests/test_stress_backoff.py',
        'go test -v ./...',
        'cargo test',
        'tsc --noEmit',
        'npx tsc --noEmit',
        'npx webpack',
        'npx eslint src/',
        'git diff',
        'git log',
    ];

    const falsePositives = [];
    for (const item of mustNotWrap) {
        if (shouldAutoCompressCommand(item.cmd, item.opts || {})) {
            falsePositives.push({ cmd: item.cmd, reason: item.reason });
        }
    }
    const falseNegatives = [];
    for (const cmd of mustWrap) {
        if (!shouldAutoCompressCommand(cmd)) {
            falseNegatives.push(cmd);
        }
    }

    return {
        passed: falsePositives.length === 0 && falseNegatives.length === 0,
        negativeCases: mustNotWrap.length,
        positiveCases: mustWrap.length,
        falsePositives,
        falseNegatives,
    };
}

// ============================================================================
// 3. Multi-turn Hook Replay (AGY + Host PreTool/PostTool)
// ============================================================================

async function evalMultiTurnHooks() {
    const repoDir = mkdtempSync(join(TMP_ROOT, 'plexer-eval-mw-repo-'));
    try {
        mkdirSync(join(repoDir, 'src'), { recursive: true });
        const smallPath = join(repoDir, 'src', 'small.js');
        const largePath = join(repoDir, 'src', 'large.js');

        const smallBody = Array.from({ length: 24 }, (_, i) => `export const SMALL_${i + 1} = ${i + 1};`).join('\n') + '\n';
        const largeLines = ['// Large multi-function module for hook replay'];
        for (let f = 1; f <= 8; f++) {
            largeLines.push(`export function computeStage_${f}(x) {`);
            for (let k = 1; k <= 28; k++) {
                largeLines.push(`  const v_${f}_${k} = x + ${f * 100 + k};`);
            }
            largeLines.push(`  return v_${f}_1;`);
            largeLines.push('}');
            largeLines.push('');
        }
        const largeBody = largeLines.join('\n') + '\n';
        writeFileSync(smallPath, smallBody, 'utf8');
        writeFileSync(largePath, largeBody, 'utf8');

        await buildGraph(repoDir, { force: true, graphOnly: true });

        const sessionStore = new Map();
        const cid = `eval-mw-hooks-${process.pid}`;
        const hookOpts = {
            captureStdout: true,
            sessionStore,
            envFlags: { enableBenchHooks: true, disableHooks: false },
        };

        let protojsonChecks = 0;
        let protojsonValid = 0;
        const schemaErrors = [];
        let falsePositiveBlocks = 0;
        const blockDetails = [];

        const checkAgyPre = (label, toolName, args, { expectAllow = false } = {}) => {
            const raw = handleAgyPreTool({
                cwd: repoDir,
                workspacePaths: [repoDir],
                conversationId: cid,
                toolCall: { name: toolName, args },
            }, hookOpts);
            protojsonChecks += 1;
            let obj = null;
            try {
                obj = JSON.parse(String(raw || '').trim());
            } catch (err) {
                schemaErrors.push(`${label}: invalid JSON (${err.message})`);
                return null;
            }
            const badKeys = Object.keys(obj).filter((k) => !AGY_PRE_TOOL_ALLOWED_KEYS.has(k));
            const validDecision = obj.decision === 'allow' || obj.decision === 'deny';
            if (badKeys.length === 0 && validDecision) {
                protojsonValid += 1;
            } else {
                schemaErrors.push(`${label}: invalid AGY PreToolResponse keys=[${badKeys.join(',')}] decision=${obj.decision}`);
            }
            if (expectAllow && obj.decision !== 'allow') {
                falsePositiveBlocks += 1;
                blockDetails.push(`${label}: unexpectedly blocked (${obj.reason || obj.decision})`);
            }
            return obj;
        };

        const checkAgyPost = (label, toolName, args, resultText = '') => {
            const raw = handleAgyPostTool({
                cwd: repoDir,
                workspacePaths: [repoDir],
                conversationId: cid,
                toolCall: { name: toolName, args },
                toolResult: resultText,
            }, hookOpts);
            protojsonChecks += 1;
            let obj = null;
            try {
                obj = JSON.parse(String(raw || '').trim());
            } catch (err) {
                schemaErrors.push(`${label}: invalid PostTool JSON (${err.message})`);
                return null;
            }
            const badKeys = Object.keys(obj).filter((k) => !AGY_POST_TOOL_ALLOWED_KEYS.has(k));
            if (badKeys.length === 0) protojsonValid += 1;
            else schemaErrors.push(`${label}: invalid AGY PostTool keys=[${badKeys.join(',')}]`);
            return obj;
        };

        // Turn 1: Read small file (must NEVER block)
        checkAgyPre('t1-small-read-1', 'read_file', { Path: smallPath }, { expectAllow: true });
        checkAgyPost('t1-small-post', 'read_file', { Path: smallPath }, smallBody);
        checkAgyPre('t1-small-read-2', 'read_file', { Path: smallPath }, { expectAllow: true });

        // Turn 2: Read slice L1-L60 of large file -> record post-tool -> read disjoint slice L120-L180 (must allow!)
        checkAgyPre('t2-large-slice1', 'read_file', { Path: largePath, StartLine: 1, EndLine: 60 }, { expectAllow: true });
        checkAgyPost('t2-large-slice1-post', 'read_file', { Path: largePath, StartLine: 1, EndLine: 60 }, largeLines.slice(0, 60).join('\n'));
        checkAgyPre('t2-large-disjoint-slice2', 'read_file', { Path: largePath, StartLine: 120, EndLine: 180 }, { expectAllow: true });
        checkAgyPost('t2-large-slice2-post', 'read_file', { Path: largePath, StartLine: 120, EndLine: 180 }, largeLines.slice(119, 180).join('\n'));

        // Turn 3: Edit large file -> post-tool edit invalidates seenSpans -> re-reading L1-L60 MUST allow!
        const updatedLarge = largeBody.replace('const v_1_1 = x + 101;', 'const v_1_1 = x + 201;');
        writeFileSync(largePath, updatedLarge, 'utf8');
        checkAgyPost('t3-edit-post', 'edit_file', { Path: largePath, Target: 'const v_1_1 = x + 101;', Replacement: 'const v_1_1 = x + 201;' }, 'Made 1 replacement');
        checkAgyPre('t3-post-edit-reread', 'read_file', { Path: largePath, StartLine: 1, EndLine: 60 }, { expectAllow: true });

        // Turn 4: Safe command check + Host PreTool (Claude & Gemini)
        checkAgyPre('t4-cmd-test', 'run_command', { CommandLine: 'node --test test/clearing.test.js' }, { expectAllow: true });

        let hostSchemaErrors = 0;
        const claudeOut = handleHostPreTool('claude', {
            cwd: repoDir,
            session_id: `${cid}-claude`,
            tool_name: 'Read',
            tool_input: { file_path: smallPath },
        }, { captureStdout: true, sessionStore: new Map(), envFlags: { enableBenchHooks: true, disableHooks: false } });
        try {
            const cObj = JSON.parse(String(claudeOut || '').trim());
            if (cObj?.hookSpecificOutput?.permissionDecision === 'deny') {
                falsePositiveBlocks += 1;
                blockDetails.push('claude-small-read: unexpectedly denied');
            }
        } catch {
            hostSchemaErrors += 1;
        }

        const geminiOut = handleHostPreTool('gemini', {
            cwd: repoDir,
            session_id: `${cid}-gemini`,
            tool_name: 'read_file',
            tool_input: { path: smallPath },
        }, { captureStdout: true, sessionStore: new Map(), envFlags: { enableBenchHooks: true, disableHooks: false } });
        try {
            const gObj = JSON.parse(String(geminiOut || '').trim());
            if (gObj?.decision === 'deny') {
                falsePositiveBlocks += 1;
                blockDetails.push('gemini-small-read: unexpectedly denied');
            }
        } catch {
            hostSchemaErrors += 1;
        }

        const protojsonValidPct = protojsonChecks > 0 ? Number(((protojsonValid / protojsonChecks) * 100).toFixed(2)) : 100;
        const passed = schemaErrors.length === 0 && hostSchemaErrors === 0 && falsePositiveBlocks === 0;
        return {
            passed,
            protojsonChecks,
            protojsonValid,
            protojsonValidPct,
            hostSchemaErrors,
            falsePositiveBlocks,
            schemaErrors,
            blockDetails,
        };
    } finally {
        rmSync(repoDir, { recursive: true, force: true });
    }
}

// ============================================================================
// 4. AST Syntax Delta Guard (`checkSyntaxDeltaSync`)
// ============================================================================

async function evalSyntaxGuard() {
    await warmAstGuardGrammars(['sample.js', 'sample.ts', 'sample.py', 'sample.go']);

    const injectedErrorCases = [
        {
            id: 'js-unclosed-brace',
            file: 'sample.js',
            before: 'export function calc(x) {\n  return x + 1;\n}\n',
            after: 'export function calc(x) {\n  return x + 1;\n',
        },
        {
            id: 'js-broken-array',
            file: 'sample.js',
            before: 'export const items = [1, 2, 3];\n',
            after: 'export const items = [1, 2, ;\n',
        },
        {
            id: 'ts-broken-sig',
            file: 'sample.ts',
            before: 'export function add(a: number, b: number): number { return a + b; }\n',
            after: 'export function add(a: number, b: number: number { return a + b; }\n',
        },
        {
            id: 'py-missing-colon',
            file: 'sample.py',
            before: 'def compute(x, y):\n    return x + y\n',
            after: 'def compute(x, y\n    return x + y\n',
        },
        {
            id: 'go-missing-paren',
            file: 'sample.go',
            before: 'package p\nfunc Sum(a int, b int) int { return a + b }\n',
            after: 'package p\nfunc Sum(a int, b int int { return a + b }\n',
        },
    ];

    const validPartialEditCases = [
        {
            id: 'js-valid-edit',
            file: 'sample.js',
            before: 'export function calc(x) {\n  return x + 1;\n}\n',
            after: 'export function calc(x, step = 1) {\n  if (x < 0) return 0;\n  return x + step;\n}\n',
        },
        {
            id: 'ts-valid-union',
            file: 'sample.ts',
            before: 'export interface Cfg { ttlMs: number; }\n',
            after: 'export interface Cfg { ttlMs: number; graceMs?: number; mode?: "active" | "grace"; }\n',
        },
        {
            id: 'py-valid-kwarg',
            file: 'sample.py',
            before: 'def compute(x: int, y: int) -> int:\n    return x + y\n',
            after: 'def compute(x: int, y: int, cap: int = 100) -> int:\n    return min(x + y, cap)\n',
        },
        {
            id: 'go-valid-guard',
            file: 'sample.go',
            before: 'package p\nfunc Sum(a int, b int) int {\n\treturn a + b\n}\n',
            after: 'package p\nfunc Sum(a int, b int) int {\n\tif a < 0 {\n\t\treturn b\n\t}\n\treturn a + b\n}\n',
        },
        {
            id: 'js-preexisting-non-regressing',
            file: 'sample.js',
            before: 'export const broken = [1, ;\nexport function ok(x) { return x; }\n',
            after: 'export const broken = [1, ;\nexport function ok(x) { return x + 2; }\n',
        },
    ];

    let errorsCaught = 0;
    const missedErrors = [];
    for (const c of injectedErrorCases) {
        const res = checkSyntaxDeltaSync(c.file, c.before, c.after);
        if (res && res.checked && res.ok === false && res.delta > 0) {
            errorsCaught += 1;
        } else {
            missedErrors.push({ id: c.id, res });
        }
    }

    let validFalsePositives = 0;
    const fpDetails = [];
    for (const c of validPartialEditCases) {
        const res = checkSyntaxDeltaSync(c.file, c.before, c.after);
        if (!res || !res.checked || res.ok !== true) {
            validFalsePositives += 1;
            fpDetails.push({ id: c.id, res });
        }
    }

    return {
        passed: errorsCaught === injectedErrorCases.length && validFalsePositives === 0,
        injectedTotal: injectedErrorCases.length,
        errorsCaught,
        validTotal: validPartialEditCases.length,
        validFalsePositives,
        missedErrors,
        fpDetails,
    };
}

// ============================================================================
// 5. AGY Working-Set Compaction Cliff Guard (input_tokens + cache_read_tokens)
// ============================================================================

function evalCompactionCliffGuard() {
    const tmpDir = mkdtempSync(join(TMP_ROOT, 'plexer-eval-cliff-'));
    try {
        const txPath = join(tmpDir, 'transcript.jsonl');
        const cfg = { compactGuard: true, compactWarnTokens: 140_000, compactUrgentTokens: 180_000 };
        const state = emptyAgySession();
        const failures = [];

        const writePlannerStep = (stepIndex, inputTokens, cacheReadTokens, outputTokens = 300) => {
            const line = JSON.stringify({
                step_index: stepIndex,
                type: 'PLANNER_RESPONSE',
                model: 'gemini-4-neon-high',
                input_tokens: inputTokens,
                cache_read_tokens: cacheReadTokens,
                output_tokens: outputTokens,
            });
            writeFileSync(txPath, `${line}\n`, { flag: 'a', encoding: 'utf8' });
        };

        // Step 1: 1.5K uncached + 80K cache_read = 81.5K total -> MUST NOT trigger
        writePlannerStep(1, 1_500, 80_000);
        const m1 = readLatestContextMetricsFast(txPath);
        const adv1 = evaluateCompactionCliffGuard(state, txPath, cfg);
        if (adv1 !== null) failures.push(`step1 (81.5K) triggered unexpectedly: ${adv1}`);

        // Step 2: 2.5K uncached + 142K cache_read = 144.5K total -> MUST trigger warn (>= 140K)!
        writePlannerStep(2, 2_500, 142_000);
        const m2 = readLatestContextMetricsFast(txPath);
        const adv2 = evaluateCompactionCliffGuard(state, txPath, cfg);
        if (!adv2 || state.compactWarnStage !== 'warn') {
            failures.push(
                `step2 (input_tokens=2500 + cache_read_tokens=142000 = 144.5K >= 140K) failed to trigger warn ` +
                    `(readLatestContextMetricsFast.inputTokens=${m2?.inputTokens}, stage=${state.compactWarnStage})`
            );
        }

        // Step 3: 2.0K uncached + 150K cache_read = 152K -> MUST NOT duplicate warn
        writePlannerStep(3, 2_000, 150_000);
        const adv3 = evaluateCompactionCliffGuard(state, txPath, cfg);
        if (adv3 !== null) failures.push(`step3 (152K) duplicated warn advisory: ${adv3}`);

        // Step 4: 3.0K uncached + 181K cache_read = 184K total -> MUST trigger urgent (>= 180K)!
        writePlannerStep(4, 3_000, 181_000);
        const m4 = readLatestContextMetricsFast(txPath);
        const adv4 = evaluateCompactionCliffGuard(state, txPath, cfg);
        if (!adv4 || state.compactWarnStage !== 'urgent') {
            failures.push(
                `step4 (input_tokens=3000 + cache_read_tokens=181000 = 184K >= 180K) failed to trigger urgent ` +
                    `(readLatestContextMetricsFast.inputTokens=${m4?.inputTokens}, stage=${state.compactWarnStage})`
            );
        }

        // Step 5: 2.0K uncached + 190K cache_read = 192K -> MUST NOT duplicate urgent
        writePlannerStep(5, 2_000, 190_000);
        const adv5 = evaluateCompactionCliffGuard(state, txPath, cfg);
        if (adv5 !== null) failures.push(`step5 (192K) duplicated urgent advisory: ${adv5}`);

        return {
            passed: failures.length === 0,
            observedStep2Tokens: m2?.inputTokens ?? null,
            observedStep4Tokens: m4?.inputTokens ?? null,
            finalStage: state.compactWarnStage || null,
            failures,
        };
    } finally {
        rmSync(tmpDir, { recursive: true, force: true });
    }
}

export async function runMiddlewareEval({ gate = false } = {}) {
    const execCompression = evalExecCompression();
    const autoWrapClassifier = evalAutoCompressClassifier();
    const multiTurnHooks = await evalMultiTurnHooks();
    const syntaxGuard = await evalSyntaxGuard();
    const compactionCliff = evalCompactionCliffGuard();

    const gateFailures = [];
    if (!execCompression.passed) {
        gateFailures.push(
            `execCompression: invariants=${execCompression.invariantCasesPassed}/${execCompression.totalCases} ` +
                `noisyTestSaved=${execCompression.noisyTestSavedPct}% (need >=${execCompression.noisyTestTargetPct}%) ` +
                `inflated=${execCompression.inflatedCount}`
        );
    }
    if (!autoWrapClassifier.passed) {
        gateFailures.push(
            `autoWrapClassifier: FP=${autoWrapClassifier.falsePositives.length} FN=${autoWrapClassifier.falseNegatives.length}`
        );
    }
    if (!multiTurnHooks.passed) {
        gateFailures.push(
            `multiTurnHooks: protojson=${multiTurnHooks.protojsonValid}/${multiTurnHooks.protojsonChecks} ` +
                `fpBlocks=${multiTurnHooks.falsePositiveBlocks}`
        );
    }
    if (!syntaxGuard.passed) {
        gateFailures.push(
            `syntaxGuard: caught=${syntaxGuard.errorsCaught}/${syntaxGuard.injectedTotal} ` +
                `validFP=${syntaxGuard.validFalsePositives}`
        );
    }
    if (!compactionCliff.passed) {
        gateFailures.push(`compactionCliff: ${compactionCliff.failures.join(' | ')}`);
    }

    return {
        execCompression,
        autoWrapClassifier,
        multiTurnHooks,
        syntaxGuard,
        compactionCliff,
        gate: {
            enforced: gate,
            passed: gateFailures.length === 0,
            failures: gateFailures,
        },
    };
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
    const gate = process.argv.includes('--gate');
    const json = process.argv.includes('--json');
    const verbose = process.argv.includes('--verbose');
    const res = await runMiddlewareEval({ gate });

    if (json) {
        console.log(JSON.stringify(res, null, 2));
    } else {
        const mark = (ok) => (ok ? 'PASS' : 'FAIL');
        const ec = res.execCompression;
        const aw = res.autoWrapClassifier;
        const mh = res.multiTurnHooks;
        const sg = res.syntaxGuard;
        const cc = res.compactionCliff;

        console.log('=== Plexer $0 Deterministic Middleware & Exec-Compression Eval ===');
        console.log('Suite                     | Status | Key Metrics');
        console.log('--------------------------|--------|------------------------------------------------------------------');
        console.log(
            `1. Exec Compression       | ${mark(ec.passed).padEnd(6)} | ${ec.invariantCasesPassed}/${ec.totalCases} invariants (${ec.invariantPassPct}%), ` +
                `noisyTestSaved=${ec.noisyTestSavedPct}% (overall=${ec.overallSavedPct}%), inflated=${ec.inflatedCount}`
        );
        console.log(
            `2. Auto-Wrap Classifier   | ${mark(aw.passed).padEnd(6)} | FP=${aw.falsePositives.length}/${aw.negativeCases}, FN=${aw.falseNegatives.length}/${aw.positiveCases}`
        );
        console.log(
            `3. Multi-Turn Hook Replay | ${mark(mh.passed).padEnd(6)} | AGY protojson=${mh.protojsonValid}/${mh.protojsonChecks} (${mh.protojsonValidPct}%), fpBlocks=${mh.falsePositiveBlocks}`
        );
        console.log(
            `4. AST Syntax Delta Guard | ${mark(sg.passed).padEnd(6)} | caught=${sg.errorsCaught}/${sg.injectedTotal}, validFP=${sg.validFalsePositives}/${sg.validTotal}`
        );
        console.log(
            `5. AGY Cliff Guard        | ${mark(cc.passed).padEnd(6)} | stage=${cc.finalStage || 'none'}, step2Tok=${cc.observedStep2Tokens}, step4Tok=${cc.observedStep4Tokens}`
        );
        console.log(`OVERALL GATE: ${mark(res.gate.passed)}`);

        if (verbose || !res.gate.passed) {
            if (ec.failures.length > 0) {
                console.log('\n[execCompression failures]');
                for (const f of ec.failures.slice(0, 12)) {
                    console.log(`  - ${f.id} (${f.family}, filter=${f.filterKind}): missing=${JSON.stringify(f.missing || f.detail)}`);
                }
            }
            if (aw.falsePositives.length > 0) {
                console.log('\n[autoWrapClassifier false positives]');
                for (const fp of aw.falsePositives) console.log(`  - "${fp.cmd}" (${fp.reason})`);
            }
            if (aw.falseNegatives.length > 0) {
                console.log('\n[autoWrapClassifier false negatives]');
                for (const fn of aw.falseNegatives) console.log(`  - "${fn}"`);
            }
            if (mh.schemaErrors.length > 0 || mh.blockDetails.length > 0) {
                console.log('\n[multiTurnHooks failures]');
                for (const e of [...mh.schemaErrors, ...mh.blockDetails]) console.log(`  - ${e}`);
            }
            if (sg.missedErrors.length > 0 || sg.fpDetails.length > 0) {
                console.log('\n[syntaxGuard failures]');
                for (const e of [...sg.missedErrors, ...sg.fpDetails]) console.log(`  - ${JSON.stringify(e)}`);
            }
            if (cc.failures.length > 0) {
                console.log('\n[compactionCliff failures]');
                for (const e of cc.failures) console.log(`  - ${e}`);
            }
        }
    }

    if (gate && !res.gate.passed) process.exit(1);
}
