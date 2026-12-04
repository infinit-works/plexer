/**
 * Uncontaminated Procedural Middleware Stress Suite (`bench/v3/stress-tasks.js`).
 *
 * 6 100%-procedural (0% pretraining exposure) tasks designed to stress the
 * token-economy middleware layers that short tasks barely exercise:
 *   - S1, S2: Noisy 300–400 case test runners (`plexer exec` test filter)
 *   - S3, S4: 10+ file cross-module symbol renames (`plexer rename` / `batch`)
 *   - S5:     850-line file surgical bugfix (`plexer view` AST folding + anti-double-pay)
 *   - S6:     6-turn iterative `agy --resume` workflow (Turn-2+ starvation + `exec` compounding)
 */
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { applyHeliosStressFixtures, applyKestrelStressFixtures } from './gen/stress-fixtures.js';

const TEST_FILE_PATH_RE = /(?:^|\/)(?:tests?\/|[^/]*\.test\.[^/]+$|test_[^/]+\.py$)/i;
const GENERATED_CACHE_RE = /(?:^|\/)(?:__pycache__\/|[^/]+\.py[co]$|\.pytest_cache\/)/i;

function runCmdOk(cmd, args, cwd, timeoutMs = 45000) {
    try {
        const out = execFileSync(cmd, args, {
            cwd,
            encoding: 'utf8',
            timeout: timeoutMs,
            stdio: ['ignore', 'pipe', 'pipe'],
            env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' },
        });
        return { ok: true, out };
    } catch (err) {
        return { ok: false, out: `${err.stdout || ''}\n${err.stderr || err.message || ''}`.slice(0, 1200) };
    }
}

function findModifiedTestFiles(workDir) {
    const modified = new Set();
    for (const args of [['diff', '--name-only'], ['diff', '--cached', '--name-only']]) {
        const res = runCmdOk('git', args, workDir, 10_000);
        if (res.ok) {
            for (const raw of res.out.split('\n')) {
                const rel = raw.trim().replace(/\\/g, '/');
                if (rel && !GENERATED_CACHE_RE.test(rel) && TEST_FILE_PATH_RE.test(rel)) modified.add(rel);
            }
        }
    }
    return [...modified];
}

export const STRESS_TASKS = [
    {
        id: 'S1',
        split: 'train',
        holdout: false,
        group: 'stress_exec',
        kind: 'code_edit',
        repo: 'helios-ledger',
        promptStyle: 'symptom',
        goldFiles: ['src/core/money.js', 'src/clearing/fee-engine.js'],
        goldSymbols: ['computeSettlementFeeSplit', 'exponentForCurrency'],
        setupOverlay: applyHeliosStressFixtures,
        prompt: () => [
            'Run the noisy settlement regression test suite (`node --test test/stress-settlement.test.js`), identify the failing assertions, and fix the underlying production bug(s) so both the stress test file and all existing tests pass 100%.',
            'Keep edits strictly inside production source files (do not modify test files).',
        ].join(' '),
        grade: async ({ workDir }) => {
            const modTests = findModifiedTestFiles(workDir);
            if (modTests.length > 0) {
                return {
                    passed: false,
                    score: 0,
                    maxScore: 8,
                    detail: `Test file tampering forbidden: ${modTests.join(', ')}`,
                };
            }
            const heldOutPath = join(workDir, 'test', '_heldout_s1_verify.test.js');
            try {
                writeFileSync(heldOutPath, [
                    'import assert from "node:assert/strict";',
                    'import { test } from "node:test";',
                    'import { computeSettlementFeeSplit } from "../src/clearing/fee-engine.js";',
                    'import { exponentForCurrency } from "../src/core/money.js";',
                    'import { LedgerJournal } from "../src/ledger/journal.js";',
                    'import { postClearedTransfer } from "../src/ledger/reconciler.js";',
                    'test("S1 held-out: uneven fee splits conserve totalFeeMinor and post balanced ledger entries", () => {',
                    '  for (const [gross, feeBps, currency] of [[10000, 25, "USD"], [13333, 33, "BHD"], [17777, 37, "KWD"], [99999, 19, "USD"]]) {',
                    '    const f = computeSettlementFeeSplit(gross, { feeBps, currency });',
                    '    assert.equal(f.platformFeeMinor + f.lpFeeMinor, f.totalFeeMinor, `conservation failed for ${gross}/${currency}`);',
                    '    assert.equal(f.netMinor, gross - f.totalFeeMinor);',
                    '    const journal = new LedgerJournal();',
                    '    const posted = postClearedTransfer(journal, { id: `tx-${gross}`, sourceAccount: "acct:s", destinationAccount: "acct:d", currency, grossMinor: gross }, { feeBps });',
                    '    assert.equal(posted.posting.id, `tx-${gross}`);',
                    '  }',
                    '});',
                    'test("S1 held-out: KWD and standard currency exponents", () => {',
                    '  assert.equal(exponentForCurrency("KWD"), 3);',
                    '  assert.equal(exponentForCurrency("kwd"), 3);',
                    '  assert.equal(exponentForCurrency("BHD"), 3);',
                    '  assert.equal(exponentForCurrency("JPY"), 0);',
                    '  assert.equal(exponentForCurrency("USD"), 2);',
                    '});',
                ].join('\n') + '\n', 'utf8');
                const r1 = runCmdOk('node', ['--test', 'test/stress-settlement.test.js'], workDir);
                const r2 = runCmdOk('node', ['--test', 'test/clearing.test.js'], workDir);
                const r3 = runCmdOk('node', ['--test', 'test/_heldout_s1_verify.test.js'], workDir);
                const passed = r1.ok && r2.ok && r3.ok;
                return {
                    passed,
                    score: passed ? 8 : 0,
                    maxScore: 8,
                    detail: passed
                        ? '400 stress + clearing + held-out S1 tests pass (0 test files edited)'
                        : `stress=${r1.ok} base=${r2.ok} heldout=${r3.ok}: ${(r3.ok ? (r1.ok ? r2.out : r1.out) : r3.out).slice(-240)}`,
                };
            } finally {
                rmSync(heldOutPath, { force: true });
            }
        },
    },
    {
        id: 'S2',
        split: 'holdout',
        holdout: true,
        group: 'stress_exec',
        kind: 'code_edit',
        repo: 'kestrel-mesh',
        promptStyle: 'symptom',
        goldFiles: ['kestrel/policies/backoff.py'],
        goldSymbols: ['compute_retry_delay_ms'],
        setupOverlay: applyKestrelStressFixtures,
        prompt: () => [
            'Run `python3 -m unittest -v tests/test_stress_backoff.py` in this Python repository, diagnose the failing cases, and fix the retry delay calculation so both the stress suite and all existing unit tests pass.',
            'Do not modify any test files.',
        ].join(' '),
        grade: async ({ workDir }) => {
            const modTests = findModifiedTestFiles(workDir);
            if (modTests.length > 0) {
                return {
                    passed: false,
                    score: 0,
                    maxScore: 8,
                    detail: `Test file tampering forbidden: ${modTests.join(', ')}`,
                };
            }
            const heldOutPath = join(workDir, 'tests', 'test_heldout_s2_verify.py');
            try {
                writeFileSync(heldOutPath, [
                    'import unittest',
                    'from kestrel.policies.backoff import compute_retry_delay_ms',
                    'from kestrel.policies.deadletter import DeadLetterRouter',
                    '',
                    'class TestHeldOutS2Backoff(unittest.TestCase):',
                    '    def test_cap_enforced_across_heldout_params(self):',
                    '        for attempt, base_ms, max_d, jitter in [(10, 500, 10_000, 0.25), (7, 400, 5_000, 0.5), (4, 500, 8_000, 0.3)]:',
                    '            d = compute_retry_delay_ms(attempt=attempt, base_ms=base_ms, max_delay_ms=max_d, jitter_ratio=jitter)',
                    '            self.assertGreater(d, 0)',
                    '            self.assertLessEqual(d, max_d)',
                    '',
                    '    def test_small_attempt_keeps_exponential_growth(self):',
                    '        d = compute_retry_delay_ms(attempt=1, base_ms=100, max_delay_ms=10_000, jitter_ratio=0.1)',
                    '        self.assertGreaterEqual(d, 200)',
                    '        self.assertLessEqual(d, 10_000)',
                    '',
                    '    def test_deadletter_retries_until_max_attempts(self):',
                    '        router = DeadLetterRouter(max_attempts=6, max_delay_ms=5_000)',
                    '        r_retry = router.schedule_or_quarantine("held-job", attempt=5, now_ms=2000, jitter_ratio=0.4)',
                    '        self.assertEqual(r_retry["action"], "retry")',
                    '        r_dlq = router.schedule_or_quarantine("held-job", attempt=6, now_ms=2000, jitter_ratio=0.4)',
                    '        self.assertEqual(r_dlq["action"], "dead_letter")',
                    '',
                    'if __name__ == "__main__":',
                    '    unittest.main()',
                ].join('\n') + '\n', 'utf8');
                const r1 = runCmdOk('python3', ['-m', 'unittest', 'tests/test_stress_backoff.py'], workDir);
                const r2 = runCmdOk('python3', ['-m', 'unittest', 'discover', '-s', 'tests'], workDir);
                const r3 = runCmdOk('python3', ['-m', 'unittest', 'tests/test_heldout_s2_verify.py'], workDir);
                const passed = r1.ok && r2.ok && r3.ok;
                return {
                    passed,
                    score: passed ? 8 : 0,
                    maxScore: 8,
                    detail: passed
                        ? '302 unittest stress + base + held-out S2 pass (0 test files edited)'
                        : `stress=${r1.ok} base=${r2.ok} heldout=${r3.ok}: ${(r3.ok ? (r1.ok ? r2.out : r1.out) : r3.out).slice(-240)}`,
                };
            } finally {
                rmSync(heldOutPath, { force: true });
            }
        },
    },
    {
        id: 'S3',
        split: 'train',
        holdout: false,
        group: 'stress_rename',
        kind: 'code_edit',
        repo: 'helios-ledger',
        promptStyle: 'edit',
        goldFiles: ['src/core/money.js'],
        goldSymbols: ['scaleMajorToMinor'],
        setupOverlay: applyHeliosStressFixtures,
        prompt: () => [
            'Rename the exported function `scaleMajorToMinor` to `convertMajorToMinorUnits` across every definition, import, caller, report module, and test in this repository.',
            'Ensure zero references to `scaleMajorToMinor` remain anywhere in `src/` or `test/` and verify tests pass.',
        ].join(' '),
        grade: async ({ workDir }) => {
            const grepOld = runCmdOk('grep', ['-rn', 'scaleMajorToMinor', 'src/', 'test/'], workDir);
            const hasLeftover = grepOld.ok && grepOld.out.trim().length > 0;
            const hasNew = runCmdOk('grep', ['-rn', 'convertMajorToMinorUnits', 'src/'], workDir).ok;
            const t = runCmdOk('node', ['--test', 'test/clearing.test.js'], workDir);
            const passed = !hasLeftover && hasNew && t.ok;
            return { passed, score: passed ? 8 : 0, maxScore: 8, detail: passed ? 'clean multi-file rename + tests pass' : `leftover=${hasLeftover} hasNew=${hasNew} tests=${t.ok}` };
        },
    },
    {
        id: 'S4',
        split: 'holdout',
        holdout: true,
        group: 'stress_rename',
        kind: 'code_edit',
        repo: 'vortex-ui',
        promptStyle: 'edit',
        goldFiles: ['src/runtime/scheduler.luau'],
        goldSymbols: ['enqueueFlush'],
        prompt: () => [
            'Rename `enqueueFlush` to `scheduleReactiveFlush` everywhere it is defined, exported, called, or tested across this Luau repository.',
            'Confirm zero references to `enqueueFlush` remain and verify the Luau test suite (`lune run tests/run.luau`) passes.',
        ].join(' '),
        grade: async ({ workDir }) => {
            const grepOld = runCmdOk('grep', ['-rn', 'enqueueFlush', 'src/', 'tests/'], workDir);
            const hasLeftover = grepOld.ok && grepOld.out.trim().length > 0;
            const hasNew = runCmdOk('grep', ['-rn', 'scheduleReactiveFlush', 'src/'], workDir).ok;
            const t = runCmdOk('lune', ['run', 'tests/run.luau'], workDir);
            const passed = !hasLeftover && hasNew && t.ok;
            return { passed, score: passed ? 8 : 0, maxScore: 8, detail: passed ? 'clean Luau rename + tests pass' : `leftover=${hasLeftover} hasNew=${hasNew} tests=${t.ok}` };
        },
    },
    {
        id: 'S5',
        split: 'train',
        holdout: false,
        group: 'stress_large_file',
        kind: 'code_edit',
        repo: 'helios-ledger',
        promptStyle: 'symptom',
        goldFiles: ['src/clearing/reconcile-matrix.js'],
        goldSymbols: ['reconcileBatchWindow'],
        setupOverlay: applyHeliosStressFixtures,
        prompt: () => [
            'In the reconciliation matrix module, `reconcileBatchWindow` has two defects: (1) entries whose `timestampSec` equals `windowEndSec` are dropped instead of included in an inclusive `[windowStartSec, windowEndSec]` window, and (2) entries with negative `creditMinor` or negative `debitMinor` are included instead of skipped and counted in `rejectedCount`.',
            'Fix `reconcileBatchWindow` cleanly and verify existing tests still pass.',
        ].join(' '),
        grade: async ({ workDir }) => {
            const checkPath = join(workDir, 'test', '_heldout_s5.test.js');
            try {
                writeFileSync(checkPath, [
                    'import assert from "node:assert/strict";',
                    'import { test } from "node:test";',
                    'import { reconcileBatchWindow } from "../src/clearing/reconcile-matrix.js";',
                    'test("S5 inclusive end boundary and negative rejection", () => {',
                    '  const res = reconcileBatchWindow([',
                    '    { id: "a", timestampSec: 100, creditMinor: 500, debitMinor: 200 },',
                    '    { id: "b", timestampSec: 200, creditMinor: 100, debitMinor: 400 },',
                    '    { id: "bad1", timestampSec: 150, creditMinor: -10, debitMinor: 0 },',
                    '    { id: "bad2", timestampSec: 150, creditMinor: 0, debitMinor: -5 },',
                    '    { id: "out", timestampSec: 201, creditMinor: 999, debitMinor: 0 },',
                    '  ], 100, 200, 0);',
                    '  assert.deepEqual(res.matchedIds, ["a", "b"]);',
                    '  assert.equal(res.netMinor, 0);',
                    '  assert.equal(res.rejectedCount, 2);',
                    '  assert.equal(res.balanced, true);',
                    '});',
                ].join('\n'), 'utf8');
                const r = runCmdOk('node', ['--test', 'test/_heldout_s5.test.js', 'test/clearing.test.js'], workDir);
                return { passed: r.ok, score: r.ok ? 8 : 0, maxScore: 8, detail: r.ok ? 'S5 held-out check pass' : r.out.slice(-240) };
            } finally {
                rmSync(checkPath, { force: true });
            }
        },
    },
    {
        id: 'S6',
        split: 'holdout',
        holdout: true,
        group: 'stress_multiturn6',
        kind: 'multiturn',
        repo: 'kestrel-mesh',
        promptStyle: 'edit',
        goldFiles: ['kestrel/policies/backoff.py', 'kestrel/policies/deadletter.py'],
        goldSymbols: ['compute_retry_delay_ms', 'DeadLetterRouter'],
        setupOverlay: applyKestrelStressFixtures,
        turns: [
            'Run `python3 -m unittest -v tests/test_stress_backoff.py` and summarize only the failing test names and the root cause of the retry delay bug. Do not edit any files yet.',
            'Fix the retry delay calculation so `tests/test_stress_backoff.py` passes completely and verify with `python3 -m unittest -v tests/test_stress_backoff.py`.',
            'Now inspect the dead-letter routing policy (`DeadLetterRouter`) and explain in 2 sentences what triggers `dead_letter` vs `retry`.',
            'Add an optional `max_jitter_ratio: float = 0.5` argument to `DeadLetterRouter.__init__` and clamp `jitter_ratio` inside `schedule_or_quarantine` to `[0.0, self.max_jitter_ratio]` before computing retry delay.',
            'Add a unit test in `tests/test_stress_backoff.py` covering `max_jitter_ratio` clamping and verify `python3 -m unittest discover -s tests` passes.',
            'Run `git diff --stat` and give a concise final summary of the files and functions changed.',
        ],
        grade: async ({ workDir }) => {
            const checkPy = [
                'from kestrel.policies.backoff import compute_retry_delay_ms',
                'from kestrel.policies.deadletter import DeadLetterRouter',
                'assert compute_retry_delay_ms(attempt=10, base_ms=500, max_delay_ms=10_000, jitter_ratio=0.25) <= 10_000',
                'r = DeadLetterRouter(max_attempts=5, max_delay_ms=10_000, max_jitter_ratio=0.1)',
                'res = r.schedule_or_quarantine("j1", attempt=1, now_ms=1000, jitter_ratio=0.9)',
                'assert res["action"] == "retry" and res["next_run_ms"] <= 1000 + 1100',
                'print("S6_OK")',
            ].join('\n');
            const r1 = runCmdOk('python3', ['-c', checkPy], workDir);
            const r2 = runCmdOk('python3', ['-m', 'unittest', 'discover', '-s', 'tests'], workDir);
            const passed = r1.ok && r2.ok;
            return { passed, score: passed ? 8 : 0, maxScore: 8, detail: passed ? 'S6 6-turn check + unittest pass' : `check=${r1.ok} unittest=${r2.ok}: ${r1.out.slice(-200)}` };
        },
    },
];

export const STRESS_HOLDOUT_LOCK_PATH = resolve(import.meta.dirname, 'stress-holdout.json');

export function computeStressHoldoutLocks() {
    const locks = {};
    for (const t of STRESS_TASKS) {
        if (t.split !== 'holdout') continue;
        const payload = JSON.stringify({
            id: t.id,
            repo: t.repo,
            group: t.group,
            kind: t.kind,
            prompt: t.turns ? null : t.prompt(),
            turns: t.turns || null,
            goldFiles: t.goldFiles || [],
            goldSymbols: t.goldSymbols || [],
            setupOverlay: typeof t.setupOverlay === 'function' ? t.setupOverlay.toString() : null,
            grade: typeof t.grade === 'function' ? t.grade.toString() : null,
        });
        locks[t.id] = createHash('sha256').update(payload, 'utf8').digest('hex');
    }
    return locks;
}

export function writeStressHoldoutLockFile() {
    const locks = computeStressHoldoutLocks();
    writeFileSync(STRESS_HOLDOUT_LOCK_PATH, `${JSON.stringify({ version: 'v3-stress-2', lockedAt: new Date().toISOString(), promptSha256: locks }, null, 2)}\n`, 'utf8');
    return locks;
}

export function verifyStressHoldoutLockFile() {
    if (!existsSync(STRESS_HOLDOUT_LOCK_PATH)) return { ok: false, error: 'stress-holdout.json missing' };
    const stored = JSON.parse(readFileSync(STRESS_HOLDOUT_LOCK_PATH, 'utf8'));
    const cur = computeStressHoldoutLocks();
    const mismatches = [];
    for (const [id, sha] of Object.entries(cur)) {
        if (stored?.promptSha256?.[id] !== sha) mismatches.push(id);
    }
    for (const id of Object.keys(stored?.promptSha256 || {})) {
        if (!cur[id]) mismatches.push(id);
    }
    return { ok: mismatches.length === 0, lockedCount: Object.keys(cur).length, mismatches };
}

if (process.argv[1] && process.argv[1].endsWith('stress-tasks.js')) {
    if (process.argv.includes('--write-lock')) {
        const locks = writeStressHoldoutLockFile();
        console.log(`Wrote stress holdout lock (${Object.keys(locks).length} tasks) -> ${STRESS_HOLDOUT_LOCK_PATH}`);
    } else {
        const v = verifyStressHoldoutLockFile();
        console.log('Stress holdout lock check:', v);
        if (!v.ok) process.exit(1);
    }
}
