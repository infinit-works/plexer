import "../helpers/surface-helpers.js";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import { runCli } from "../../src/cli/cli-main.js";
import { loadGraphCached } from "../../src/context/graph-store.js";
import { contextDirFor } from "../../src/context/node-file.js";
import { runStructuralRefactor } from "../../src/edit/refactor.js";
import { applyPlexerRename } from "../../src/edit/rename.js";
import { inspectArtifactLinks } from "../../src/graph/artifact-links.js";
import { buildGraph } from "../../src/graph/build.js";
import { runHealthScan } from "../../src/health/index.js";
import { runImpactTests } from "../../src/test-runner/impact-test.js";
import { checkoutFixture, readFixture, writeFiles } from "../helpers/fixture.js";
import { CLI_PATH, initGitCommit, makeTrackedTempDir } from "../helpers/git-fixture.js";

const RATES = readFixture("refactor-scenarios/rates");
const reader = (repo) => (path) => readFileSync(join(repo, path), "utf8");

async function checkout(t, name) {
    const repo = checkoutFixture(t, `refactor-scenarios/${name}`);
    await buildGraph(repo);
    return repo;
}

/** Paths whose content differs from the rates fixture. */
const changedFiles = (repo) =>
    Object.keys(RATES)
        .filter((path) => reader(repo)(path) !== RATES[path])
        .sort();

async function plexer(cwd, args, stdinText = null) {
    let stdout = "";
    await runCli(["node", "plexer", ...args], {
        isCaptured: true,
        inDaemon: true,
        cwd,
        stdinText,
        writeOut: (s) => {
            stdout += s;
        },
        writeErr: () => {},
        exit: (code) => {
            if (code) throw new Error(`plexer ${args[0]} exited with ${code}: ${stdout}`);
        },
    });
    return stdout;
}

function assertOwnTestsPass(repo) {
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("NODE_TEST")));
    const { status, stdout } = spawnSync(process.execPath, ["--test"], { cwd: repo, env, encoding: "utf8" });
    assert.equal(status, 0, stdout);
}

describe("rename changes the definition and its callers only", () => {
    const cases = [
        {
            target: "src/billing/rate.js:computeRate",
            to: "priceRate",
            files: {
                "src/billing/rate.js": [
                    "export function priceRate(",
                    "// computeRate prices",
                    'RATE_LABEL = "computeRate"',
                ],
                "src/index.js": ["export { priceRate }"],
                "src/api/checkout.ts": ["import { priceRate }", "return priceRate(order.subtotal"],
                "src/reports/summary.js": ["import { clampCurrency, priceRate }", "total += priceRate(item.subtotal"],
                "src/reports/discount.js": ["import { priceRate }", "return priceRate(priceRate(subtotal"],
                "test/rate.test.js": ["import { priceRate }", "assert.equal(priceRate(100"],
            },
        },
        {
            target: "scores/calc.py:score_order",
            to: "grade_order",
            files: {
                "scores/calc.py": ["def grade_order("],
                "scores/runner.py": ["from .calc import grade_order, banner", "sum(grade_order(a, 1)"],
            },
        },
        {
            target: "game/math.luau:applyBoost",
            to: "applyBonus",
            files: { "game/math.luau": ["local function applyBonus(", "return applyBonus(math.max(0, points), 2)"] },
        },
    ];
    for (const { target, to, files } of cases) {
        test(target, async (t) => {
            const repo = await checkout(t, "rates");
            const result = await applyPlexerRename(repo, target, to);
            assert.equal(result.ok, true, result.error);
            assert.deepEqual(changedFiles(repo), Object.keys(files).sort());
            for (const [path, snippets] of Object.entries(files)) {
                for (const snippet of snippets)
                    assert.ok(reader(repo)(path).includes(snippet), `${path} has ${snippet}`);
            }
            if (target.endsWith("computeRate")) assertOwnTestsPass(repo);
        });
    }
});

test("moving a file", async (t) => {
    const from = "src/billing/rate.js";
    const to = "src/core/pricing/rate.js";
    const repo = await checkout(t, "rates");
    const read = reader(repo);
    await plexer(repo, ["move", from, to]);

    await t.test("relocates it", () => {
        assert.equal(existsSync(join(repo, from)), false);
        assert.equal(read(to), RATES[from]);
    });
    for (const [path, specifier] of Object.entries({
        "src/index.js": "./core/pricing/rate.js",
        "src/api/checkout.ts": "../core/pricing/rate.js",
        "src/reports/summary.js": "../core/pricing/rate.js",
        "src/billing/shadow.js": "../core/pricing/rate.js",
        "test/rate.test.js": "../src/core/pricing/rate.js",
    })) {
        await t.test(`rewrites the import in ${path}`, () =>
            assert.ok(read(path).includes(`from "${specifier}"`), read(path)),
        );
    }
    for (const path of ["README.md", "docs/guide.md", "package.json", ".github/workflows/ci.yml"]) {
        await t.test(`rewrites every mention in ${path}`, () =>
            assert.equal(read(path), RATES[path].replaceAll(from, to)),
        );
    }
    await t.test("leaves no broken link", async () => {
        await buildGraph(repo, { force: true });
        assert.deepEqual(inspectArtifactLinks(repo, loadGraphCached(contextDirFor(repo))).broken, []);
    });
    await t.test("keeps the repository's own tests passing", () => assertOwnTestsPass(repo));
});

test("change-signature rewrites direct, re-exported and nested calls", async (t) => {
    const repo = await checkout(t, "rates");
    const result = await runStructuralRefactor(repo, "change-signature", ["src/billing/rate.js:computeRate"], {
        reorder: "tier,subtotal",
        addParam: "taxRate = 0",
        passArg: "0",
        apply: true,
        test: true,
    });
    assert.equal(result.ok, true, result.error);
    assert.equal(result.testResult.ok, true);
    const read = reader(repo);
    for (const [path, snippet] of Object.entries({
        "src/billing/rate.js": "computeRate(tier, subtotal, taxRate = 0)",
        "src/api/checkout.ts": "computeRate(order.tier, order.subtotal, 0)",
        "src/reports/summary.js": "computeRate(tier, item.subtotal, 0)",
        "src/reports/discount.js": 'computeRate("growth", computeRate("growth", subtotal, 0), 0)',
        "test/rate.test.js": 'computeRate("growth", 100, 0)',
    }))
        assert.ok(read(path).includes(snippet), read(path));
    assert.equal(read("src/shipping/rate.js"), RATES["src/shipping/rate.js"]);
    assertOwnTestsPass(repo);
});

describe("one batch call", () => {
    test("returns every operation in its output", async (t) => {
        const repo = await checkout(t, "rates");
        const out = await plexer(repo, [
            "batch",
            JSON.stringify([
                { op: "read", target: "src/api/checkout.ts:buildCheckoutTotal" },
                { op: "grep", args: ["RATE_LABEL", "--in", "src"] },
                { op: "callers", args: ["clampCurrency"] },
            ]),
        ]);
        for (const part of [
            "computeRate(order.subtotal, order.tier) + 5",
            'RATE_LABEL = "computeRate"',
            "src/billing/shadow.js",
        ]) {
            assert.ok(out.includes(part), `${part} in ${out}`);
        }
    });
    test("passes the top search hit to a later read", async (t) => {
        const repo = await checkout(t, "rates");
        const out = await plexer(
            repo,
            ["batch"],
            JSON.stringify([
                { id: "find", cmd: ["grep", "sumRates"] },
                { id: "source", cmd: ["read", "$find.top"], after: ["find"] },
                { id: "users", cmd: ["callers", "sumRates"], after: ["find"] },
            ]),
        );
        const [, source, users] = out.split(/^\[(?:find|source|users)\] .*$/m).slice(1);
        assert.match(source, /total \+= computeRate\(item\.subtotal, tier\)/, out);
        assert.match(users, /← .*test\/rate\.test\.js.*calls[\s\S]*sumRates\(/, out);
    });
});

test("impact tests include a test that reaches the change through another module and skip the rest", async (t) => {
    const repo = makeTrackedTempDir(t);
    const testFile = (name, path, call) =>
        `import test from "node:test";\nimport { ${name} } from "${path}";\ntest("${name}", () => { ${call}; });\n`;
    writeFiles(repo, {
        "package.json": '{ "type": "module", "scripts": { "test": "node --test" } }\n',
        "src/ledger.js": "export function balance(entries) {\n    return entries.length;\n}\n",
        "src/format.js":
            'import { balance } from "./ledger.js";\nexport function summary(entries) {\n    return `Balance: ${balance(entries)}`;\n}\n',
        "src/other.js": "export function other() {\n    return 1;\n}\n",
        "test/ledger.test.js": testFile("balance", "../src/ledger.js", "balance([])"),
        "test/format.test.js": testFile("summary", "../src/format.js", "summary([])"),
        "test/other.test.js": testFile("other", "../src/other.js", "other()"),
    });
    initGitCommit(repo);
    await buildGraph(repo);
    writeFiles(repo, { "src/ledger.js": "export function balance(entries) {\n    return entries.length + 0;\n}\n" });
    const result = await runImpactTests(repo);
    assert.equal(result.ok, true);
    assert.deepEqual([...result.coupledTests].sort(), ["test/format.test.js", "test/ledger.test.js"]);
});

test("cleaning up a repository", async (t) => {
    const repo = await checkout(t, "cleanup");
    const read = reader(repo);
    const scan = () => runHealthScan(repo, { noCache: true, stateless: true, noGit: true });
    const rebuild = () => buildGraph(repo, { force: true });

    const first = await scan();
    const pruned = await runStructuralRefactor(repo, "prune-dead", [], { apply: true, test: true });
    await rebuild();
    const split = await runStructuralRefactor(repo, "split-file", ["src/steps.js"], {
        byCluster: true,
        to: "src/split.js",
        apply: true,
        test: true,
    });
    await rebuild();
    const last = await scan();

    await t.test("prune-dead removes exactly the unused private functions", () => {
        assert.equal(pruned.ok, true, pruned.error);
        const names = pruned.prunedSymbols.map((s) => s.symbol ?? s.name ?? s).sort();
        assert.deepEqual(names, ["deadAlphaCaller", "deadAlphaHelper", "deadBetaCaller", "deadBetaHelper"]);
        assert.equal(read("src/shared.js"), readFixture("refactor-scenarios/cleanup")["src/shared.js"]);
    });
    await t.test("prune-dead removes unused names from an import", () => {
        for (const path of ["src/alpha.js", "src/beta.js"])
            assert.match(read(path), /^import \{ live \} from "\.\/shared\.js";/);
    });
    await t.test("split-file moves one whole group of functions", () => {
        assert.equal(split.ok, true, split.error);
        const groups = ["src/steps.js", "src/split.js"].map((path) =>
            read(path).match(/(?<=^export function )[a-z]+(?=Step)/gm),
        );
        assert.deepEqual(
            groups.map((names) => [names.length, new Set(names).size]),
            [
                [10, 1],
                [10, 1],
            ],
        );
        assert.notEqual(groups[0][0], groups[1][0]);
    });
    await t.test("health reports fewer findings and a better score afterwards", () => {
        assert.ok(
            last.findings.length < first.findings.length,
            `${first.findings.length} then ${last.findings.length}`,
        );
        assert.ok(
            last.score.objective > first.score.objective,
            `${first.score.objective} then ${last.score.objective}`,
        );
    });
    await t.test("keeps the repository's own tests passing", () => assertOwnTestsPass(repo));
});

test("the command line reads, edits and renames in a folder with a space in its name", async (t) => {
    const repo = join(makeTrackedTempDir(t), "my repo");
    mkdirSync(repo);
    const run = (...args) =>
        execFileSync(process.execPath, [CLI_PATH, ...args], { cwd: repo, encoding: "utf8", stdio: "pipe" });
    const caller = "import { price } from './price.js';\nexport function total() { return price(3); }\n";
    writeFiles(repo, {
        "price.js": "export function price(count) { return count * 2; }\n",
        "cart.js": caller,
        "invoice.js": caller,
    });
    initGitCommit(repo);
    run("build");
    assert.match(run("read", "price.js:price"), /count \* 2/);
    run("edit", "price.js:price", "--body", "export function price(count) { return count * 5; }");
    assert.equal(reader(repo)("price.js").trim(), "export function price(count) { return count * 5; }");
    run("rename", "price.js:price", "unitPrice", "--no-lsp");
    assert.equal(reader(repo)("price.js").trim(), "export function unitPrice(count) { return count * 5; }");
    const renamed = caller.replace("{ price }", "{ unitPrice }").replace("price(3)", "unitPrice(3)");
    for (const path of ["cart.js", "invoice.js"]) assert.equal(reader(repo)(path), renamed);
});
