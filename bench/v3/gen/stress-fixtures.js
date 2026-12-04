/**
 * Deterministic procedural stress fixtures overlaid onto v3 procedural repos
 * (`bench/v3/gen/stress-fixtures.js`) to exercise noisy test runners, multi-file
 * symbol renames, 850L+ large-file edits, and 6-turn iterative workflows.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Overlay S1 (noisy 400-case test suite), S3 (10+ file callers of scaleMajorToMinor),
 * and S5 (850-line reconcile-matrix.js) onto a helios-ledger worktree.
 */
export function applyHeliosStressFixtures(repoDir) {
    const testDir = join(repoDir, 'test');
    mkdirSync(testDir, { recursive: true });
    const cases = [
        'import assert from "node:assert/strict";',
        'import { describe, it } from "node:test";',
        'import { computeSettlementFeeSplit } from "../src/clearing/fee-engine.js";',
        'import { exponentForCurrency } from "../src/core/money.js";',
        'describe("helios noisy settlement regression matrix (400 cases)", () => {',
    ];
    for (let i = 1; i <= 397; i++) {
        // Multiples of 4000 guarantee feeBps=25 -> totalFeeMinor divisible by 10 -> 0 residual
        const amt = 4000 * i;
        cases.push(`  it("case_${String(i).padStart(3, '0')}_usd_standard_settlement_${amt}", () => {`);
        cases.push(`    const f = computeSettlementFeeSplit(${amt}, { feeBps: 25, currency: "USD" });`);
        cases.push(`    assert.equal(f.platformFeeMinor + f.lpFeeMinor, f.totalFeeMinor);`);
        cases.push(`    assert.equal(f.netMinor, ${amt} - f.totalFeeMinor);`);
        cases.push('  });');
    }
    cases.push('  it("case_398_uneven_fee_split_conserves_exact_total_fee", () => {');
    cases.push('    const f = computeSettlementFeeSplit(10000, { feeBps: 25, currency: "USD" });');
    cases.push('    assert.equal(f.platformFeeMinor + f.lpFeeMinor, f.totalFeeMinor);');
    cases.push('  });');
    cases.push('  it("case_399_uneven_fee_split_bhd_conserves_total_fee", () => {');
    cases.push('    const f = computeSettlementFeeSplit(13333, { feeBps: 33, currency: "BHD" });');
    cases.push('    assert.equal(f.platformFeeMinor + f.lpFeeMinor, f.totalFeeMinor);');
    cases.push('  });');
    cases.push('  it("case_400_kwd_three_decimal_exponent", () => {');
    cases.push('    assert.equal(exponentForCurrency("KWD"), 3);');
    cases.push('  });');
    cases.push('});');
    writeFileSync(join(testDir, 'stress-settlement.test.js'), `${cases.join('\n')}\n`, 'utf8');

    // S5: 850-line module with 21 realistic helpers and 1 subtle boundary bug in `reconcileBatchWindow`
    const bigLines = [
        'import { scaleMajorToMinor } from "../core/money.js";',
        '',
        'export const DEFAULT_DRIFT_TOLERANCE = 0;',
        'export const MAX_WINDOW_ITEMS = 5000;',
        '',
    ];
    for (let i = 1; i <= 21; i++) {
        bigLines.push(`export function computeAuditMetric_${String(i).padStart(2, '0')}(entries, weight = ${i}) {`);
        bigLines.push('  let total = 0;');
        bigLines.push('  let flagged = 0;');
        for (let k = 1; k <= 30; k++) {
            bigLines.push(`  const step_${k} = ((weight + ${k}) % 7) + 1;`);
        }
        bigLines.push('  for (const row of entries || []) {');
        bigLines.push('    const amt = scaleMajorToMinor(Number(row?.amountMajor || 0), "USD");');
        bigLines.push('    total += amt * step_1;');
        bigLines.push('    if (amt < 0) flagged += 1;');
        bigLines.push('  }');
        bigLines.push(`  return { metricId: ${i}, total, flagged };`);
        bigLines.push('}');
        bigLines.push('');
    }
    bigLines.push('export function reconcileBatchWindow(entries, windowStartSec, windowEndSec, maxDriftMinor = DEFAULT_DRIFT_TOLERANCE) {');
    bigLines.push('  const matched = [];');
    bigLines.push('  let netMinor = 0;');
    bigLines.push('  let rejectedCount = 0;');
    bigLines.push('  for (const e of entries || []) {');
    bigLines.push('    const ts = Number(e?.timestampSec ?? -1);');
    bigLines.push('    if (ts < windowStartSec || ts >= windowEndSec) continue;');
    bigLines.push('    const credit = Number(e?.creditMinor ?? 0);');
    bigLines.push('    const debit = Number(e?.debitMinor ?? 0);');
    bigLines.push('    matched.push(e.id);');
    bigLines.push('    netMinor += credit - debit;');
    bigLines.push('  }');
    bigLines.push('  const balanced = Math.abs(netMinor) <= maxDriftMinor;');
    bigLines.push('  return { matchedIds: matched, netMinor, rejectedCount, balanced };');
    bigLines.push('}');
    writeFileSync(join(repoDir, 'src', 'clearing', 'reconcile-matrix.js'), `${bigLines.join('\n')}\n`, 'utf8');

    // S3: ensure `scaleMajorToMinor` is imported across 10+ files for cross-file rename stress
    const extraDir = join(repoDir, 'src', 'reports');
    mkdirSync(extraDir, { recursive: true });
    for (let i = 1; i <= 9; i++) {
        writeFileSync(
            join(extraDir, `ledger-report-${String(i).padStart(2, '0')}.js`),
            `import { scaleMajorToMinor } from "../core/money.js";\n\nexport function renderLedgerReport${i}(major, currency = "USD") {\n  return "R${i}:" + scaleMajorToMinor(major, currency);\n}\n`,
            'utf8',
        );
    }
}

/**
 * Overlay S2 / S6 (noisy 300-case pytest suite) onto a kestrel-mesh worktree.
 */
export function applyKestrelStressFixtures(repoDir) {
    const testDir = join(repoDir, 'tests');
    mkdirSync(testDir, { recursive: true });
    const lines = [
        'import unittest',
        'from kestrel.policies.backoff import compute_retry_delay_ms',
        'from kestrel.policies.deadletter import DeadLetterRouter',
        '',
        'class TestStressBackoff(unittest.TestCase):',
    ];
    for (let i = 1; i <= 300; i++) {
        lines.push(`    def test_case_${String(i).padStart(3, '0')}_small_attempt(self):`);
        lines.push(`        delay = compute_retry_delay_ms(attempt=1, base_ms=${50 + (i % 25)}, max_delay_ms=10_000, jitter_ratio=0.1)`);
        lines.push('        self.assertTrue(100 <= delay <= 10_000)');
    }
    lines.push('    def test_case_301_backoff_respects_max_delay_cap_with_jitter(self):');
    lines.push('        delay = compute_retry_delay_ms(attempt=10, base_ms=500, max_delay_ms=10_000, jitter_ratio=0.25)');
    lines.push('        self.assertLessEqual(delay, 10_000)');
    lines.push('    def test_case_302_deadletter_does_not_quarantine_before_max_attempts(self):');
    lines.push('        router = DeadLetterRouter(max_attempts=5, max_delay_ms=10_000)');
    lines.push('        res = router.schedule_or_quarantine("job-1", attempt=4, now_ms=1000, jitter_ratio=0.25)');
    lines.push('        self.assertEqual(res["action"], "retry")');
    lines.push('');
    lines.push('if __name__ == "__main__":');
    lines.push('    unittest.main()');
    writeFileSync(join(testDir, 'test_stress_backoff.py'), `${lines.join('\n')}\n`, 'utf8');
}
