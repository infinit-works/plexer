import "../helpers/surface-helpers.js";
import assert from "node:assert/strict";
import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { inspectSyntaxErrorsSync } from "../../src/graph/ast-guard.js";
import { buildGraph } from "../../src/graph/build.js";
import { warmGrammars } from "../../src/graph/grammars.js";
import { runHealthCheck, runHealthFix, runHealthScan } from "../../src/health/index.js";
import { checkoutFixture, readFixture, writeFiles } from "../helpers/fixture.js";
import { initGitCommit, makeTrackedTempDir } from "../helpers/git-fixture.js";

const DEFECTIVE = "planted-defects/defective";

/** Every defect in the fixture: `{ file: [rule or [rule, symbol]] }`. */
const PLANTED = {
    "README.md": [
        ["broken_link", "src/missing/architecture-guide.js"],
        ["broken_link", "docs/nonexistent-pipeline.md"],
        ["broken_link", "docs/missing-runbook.md"],
    ],
    "src/legacy/orphanModule.js": ["dead_module"],
    "src/legacy/staleQueue.js": ["dead_module"],
    "src/billing/invoice.js": ["dep_cycle", "empty_catch", "unreachable_code"],
    "src/transforms/normalizeAlpha.js": [
        ["ast_clone", "normalizeCustomerRecord"],
        ["ast_clone", "scoreCustomerRisk"],
    ],
    "src/analytics/metrics.ts": [
        ["unused_import", "settleBalance"],
        ["dead_export", "deadLegacyMetric"],
        ["phantom_dep", "phantom-telemetry-pkg"],
        "empty_catch",
        "identical_branches",
        "debug_log",
    ],
    "src/service/processor.js": [
        ["unused_import", "applyBillingDiscount"],
        ["over_exported", "formatInternalTag"],
        ["dead_export", "unusedExportedFormatter"],
        ["unused_local", "processOrder.neverUsedLocal"],
        ["phantom_dep", "unlisted-phantom-sdk"],
        "empty_catch",
        "identical_branches",
        "unreachable_code",
        "log_and_swallow",
        "fallback_masking",
        "tautological_guard",
        "debug_log",
        "commented_code",
        "placeholder_stub",
    ],
};
const planted = Object.entries(PLANTED).flatMap(([file, rules]) =>
    rules.map((entry) => {
        const [rule, symbol] = [entry].flat();
        return { file, rule, symbol };
    }),
);
const matches = (finding, { file, rule, symbol }) =>
    finding.file === file && finding.rule === rule && (!symbol || finding.symbol === symbol);

async function scan(root, options) {
    await buildGraph(root, { graphOnly: true });
    return runHealthScan(root, { save: false, noGit: true, ...options });
}

async function checkout(t, name) {
    const root = checkoutFixture(t, name);
    initGitCommit(root);
    await warmGrammars(["a.js", "a.ts", "a.py", "a.luau"]);
    return root;
}

test("a full scan of a project with known defects", async (t) => {
    const { findings } = await scan(await checkout(t, DEFECTIVE));
    for (const defect of planted) {
        await t.test(`reports ${defect.rule} in ${defect.file}${defect.symbol ? ` for ${defect.symbol}` : ""}`, () => {
            assert.ok(findings.some((finding) => matches(finding, defect)));
        });
    }
    await t.test("reports nothing else", () => {
        const extra = findings.filter((finding) => !planted.some((defect) => matches(finding, defect)));
        assert.deepEqual(
            extra.map(({ rule, file, symbol }) => ({ rule, file, symbol })),
            [],
        );
    });
});

test("a clean project has no findings and the top score", async (t) => {
    const { findings, score } = await scan(await checkout(t, "planted-defects/clean"));
    assert.deepEqual(findings, []);
    assert.equal(score.objective, 100);
});

test("checking a changed file reports the defects just added to it", async (t) => {
    const root = await checkout(t, DEFECTIVE);
    await buildGraph(root, { graphOnly: true });
    const path = "src/billing/invoice.js";
    const firstNewLine = readFixture(DEFECTIVE)[path].split("\n").length;
    appendFileSync(
        join(root, path),
        'export function probe(x) {\n    console.log("probe", x);\n    try { return x + 1; } catch (e) {}\n}\n',
    );
    const { findings } = await runHealthCheck(root, { save: false });
    const added = findings.filter((f) => f.file === path && f.line >= firstNewLine).map((f) => f.rule);
    for (const rule of ["debug_log", "empty_catch"]) assert.ok(added.includes(rule), `${rule} in ${added}`);
});

test("automatic fixes improve the score and leave every file parsable", async (t) => {
    const root = await checkout(t, DEFECTIVE);
    const before = await scan(root);
    const { totalEdits } = await runHealthFix(root, { apply: true });
    assert.ok(totalEdits > 0);
    const sources = Object.keys(readFixture(DEFECTIVE)).filter((path) => /\.(js|ts|py|luau)$/.test(path));
    await warmGrammars(sources);
    for (const path of sources) {
        assert.equal(inspectSyntaxErrorsSync(path, readFileSync(join(root, path), "utf8")).errorCount, 0, path);
    }
    const after = await scan(root, { noCache: true });
    assert.ok(
        after.score.objective > before.score.objective,
        `${before.score.objective} then ${after.score.objective}`,
    );
});

test("a scan finds risky calls, secrets and focused tests, and a cached scan agrees", async (t) => {
    const root = makeTrackedTempDir(t);
    // Joined here so that secret scanners do not flag this file.
    const token = ["ghp", "1234567890abcdefghijklmnopqrstuvwxyz"].join("_");
    writeFiles(root, {
        "src/risk.js": `async function saveRemote() { return 1; }
export function runRisk(userCode) {
    saveRemote();
    return eval(userCode);
}
export const API_TOKEN = "${token}";
`,
        "test/only.test.js": 'import { it } from "node:test";\nit.only("focused", () => {});\n',
    });
    const { findings } = await scan(root);
    const found = findings.map((f) => `${f.rule} ${f.file}:${f.line}`);
    for (const expected of [
        "floating_promise src/risk.js:3",
        "unsafe_sink src/risk.js:4",
        "hardcoded_secret src/risk.js:6",
        "test_only test/only.test.js:2",
    ])
        assert.ok(found.includes(expected), `${expected} in ${found}`);
    const again = await runHealthScan(root, { save: false, noGit: true });
    assert.deepEqual(
        again.findings.map((f) => `${f.rule} ${f.file}:${f.line}`),
        found,
    );
});
