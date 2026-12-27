import test from "node:test";
import assert from "node:assert/strict";
import { bootstrapRange, mean, quantile, seededRng } from "../../bench/stats.js";

test("quantiles interpolate, and 'never' does not leak into the typical value", () => {
    assert.equal(quantile([10, 2, 6], 0.5), 6);
    assert.equal(quantile([10, 2, 6, 4], 0.5), 5);
    assert.equal(quantile([1, 2, Infinity], 0.5), 2);
    assert.equal(quantile([1, Infinity, Infinity], 0.95), Infinity);
});

test("ranges repeat exactly, contain the estimate, and vanish without variation", () => {
    const items = [10, 12, 14, 16, 18],
        range = bootstrapRange(items, mean);
    assert.deepEqual(bootstrapRange(items, mean), range);
    assert.ok(range[0] < 14 && 14 < range[1]);
    assert.deepEqual(bootstrapRange([5, 5, 5], mean), [5, 5]);
    assert.notEqual(seededRng(1)(), seededRng(2)());
});
