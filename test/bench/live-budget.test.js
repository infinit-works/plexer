import '../helpers/surface-helpers.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { liveBudget, measuredCost } from '../../bench/live-budget.js';

test('live runs need explicit consent and one finite, positive spend limit', () => {
    for (const args of [[], ['--live'], ['--max-usd', '5'], ['--live', '--max-usd', '2', '--max-usd', '3']]) {
        assert.throws(() => liveBudget(args), /--live/);
    }
    for (const value of ['0', '-1', 'NaN', 'Infinity', '0x4', '1usd', '']) {
        assert.throws(() => liveBudget(['--live', '--max-usd', value]), /--max-usd/);
    }
    assert.equal(liveBudget(['--live', '--max-usd', '0.25']), 0.25);
    for (const flag of ['--dry-run', '--help', '-h']) assert.equal(liveBudget([flag]), 0);
    for (const value of [undefined, null, Infinity, NaN, 0, -0.1]) assert.throws(() => measuredCost(value));
    assert.equal(measuredCost(0.15), 0.15);
});
