import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { markdownReport, textReport } from "../../src/blast/render.js";

function sampleBlastWithOwners(lastMs = Date.UTC(2026, 5, 15, 12, 0, 0)) {
    return {
        basis: "working tree",
        depth: 2,
        changed: [{ path: "src/billing.js", status: "modified" }],
        seeds: [{ id: "src/billing.js#computeTotal", name: "computeTotal", path: "src/billing.js", span: "L1-L5" }],
        areas: [
            {
                label: "src",
                files: ["src/billing.js"],
                tests: "changed",
                behavioural: 1,
                reached: 1,
                testFiles: ["test/billing.test.js"],
                changedTestFiles: ["test/billing.test.js"],
                unreached: [],
                owners: [{ name: "Alice", handle: "alice", commits: 4, score: 3.2, last: lastMs }],
            },
        ],
        modules: [
            {
                label: "checkout",
                files: ["src/checkout.js"],
                from: ["src/billing.js"],
                symbols: [
                    {
                        id: "src/checkout.js#runCheckout",
                        name: "runCheckout",
                        path: "src/checkout.js",
                        span: "L1-L10",
                        relation: "calls",
                        depth: 1,
                    },
                ],
                owners: [{ name: "Bob", commits: 2, score: 1.5, last: lastMs }],
            },
        ],
        testModules: [],
        reviewers: [
            { name: "Alice", handle: "alice", commits: 4, score: 3.2, last: lastMs, areas: ["src"] },
            { name: "Bob", commits: 2, score: 1.5, last: lastMs, areas: ["checkout"] },
        ],
    };
}

describe("blast/render prompt-cache determinism", () => {
    it("renders stable ISO dates by default without depending on Date.now()", () => {
        const realNow = Date.now;
        try {
            const report = sampleBlastWithOwners(Date.UTC(2026, 5, 15, 12, 0, 0));
            Date.now = () => Date.UTC(2026, 5, 16, 0, 0, 0);
            const txtDay1 = textReport(report);
            const mdDay1 = markdownReport(report);

            Date.now = () => Date.UTC(2027, 1, 1, 0, 0, 0);
            const txtLater = textReport(report);
            const mdLater = markdownReport(report);

            assert.equal(txtDay1, txtLater, "textReport must stay byte-identical across wall-clock dates");
            assert.equal(mdDay1, mdLater, "markdownReport must stay byte-identical across wall-clock dates");
            assert.match(txtDay1, /@alice — src · 4 commits, last 2026-06-15/);
            assert.match(mdDay1, /@alice — 4 commits, last 2026-06-15/);
            assert.doesNotMatch(txtDay1, /\b(?:today|yesterday|\d+d ago|\d+mo ago|\d+y ago)\b/);
            assert.doesNotMatch(mdDay1, /\b(?:today|yesterday|\d+d ago|\d+mo ago|\d+y ago)\b/);
        } finally {
            Date.now = realNow;
        }
    });

    it("supports explicit deterministic opts.now for relative labels and omits last when timestamp is missing", () => {
        const lastMs = Date.UTC(2026, 5, 15, 12, 0, 0);
        const fiveDaysLater = lastMs + 5 * 24 * 60 * 60 * 1000;
        const report = sampleBlastWithOwners(lastMs);
        assert.match(textReport(report, { now: fiveDaysLater }), /last 5d ago/);
        assert.match(markdownReport(report, { now: fiveDaysLater }), /last 5d ago/);

        const noLast = sampleBlastWithOwners(null);
        const txtNoLast = textReport(noLast);
        const mdNoLast = markdownReport(noLast);
        assert.doesNotMatch(txtNoLast, /NaN|, last /);
        assert.doesNotMatch(mdNoLast, /NaN|, last /);
    });
});
