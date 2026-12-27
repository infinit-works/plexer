import "../helpers/surface-helpers.js";
import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { makeTempDir } from "../helpers/surface-helpers.js";
import { writeFiles } from "../helpers/fixture.js";
import { blastRadius } from "../../src/blast/blast.js";
import { textReport } from "../../src/blast/render.js";
import { buildGraph } from "../../src/graph/build.js";
import { loadGraphCached } from "../../src/context/graph-store.js";

async function reportFor(t, files, changed, depth = 2) {
    const root = makeTempDir(t, "plexer-reach-");
    writeFiles(root, files);
    await buildGraph(root);
    const edits = changed.map((path) => ({ path, status: "M", ranges: [{ start: 1, end: 30 }] }));
    return textReport(blastRadius(loadGraphCached(join(root, "plexer")), edits, "working tree", { depth }));
}

test("the report names every caller, including those behind one or two re-exports", async (t) => {
    const entries = ["../core/policy.js", "../core/index.js", "../index.js"];
    const callers = Object.fromEntries(
        Array.from({ length: 14 }, (_, i) => [
            `src/handlers/handler${i}.js`,
            `import { isAllowed } from "${entries[i % 3]}";\nexport function handle${i}(req) {\n    return isAllowed(req.role, "read");\n}\n`,
        ]),
    );
    const report = await reportFor(
        t,
        {
            "src/core/policy.js":
                'export function isAllowed(role, action) {\n    return role === "admin" || action === "read";\n}\n',
            "src/core/index.js": 'export { isAllowed } from "./policy.js";\n',
            "src/index.js": 'export { isAllowed } from "./core/index.js";\n',
            ...callers,
        },
        ["src/core/policy.js"],
        3,
    );
    assert.deepEqual(
        Object.keys(callers).filter((path) => !report.includes(path)),
        [],
    );
});

test("the report names the test of the changed function and no other test", async (t) => {
    const testOf = (name, path) =>
        `import { test } from "node:test";\nimport { ${name} } from "../${path}";\ntest("${name}", () => { ${name}(1, 2); });\n`;
    const report = await reportFor(
        t,
        {
            "src/prorate.js": "export function prorate(cents, days) {\n    return cents * days / 30;\n}\n",
            "src/csv.js": 'export function toCsvLine(...cols) {\n    return cols.join(",");\n}\n',
            "test/prorate.test.js": testOf("prorate", "src/prorate.js"),
            "test/csv.test.js": testOf("toCsvLine", "src/csv.js"),
        },
        ["src/prorate.js"],
    );
    assert.match(report, /test\/prorate\.test\.js/);
    assert.doesNotMatch(report, /test\/csv\.test\.js/);
});

test("the report names every non-code file tied to a changed command", async (t) => {
    const run = "node src/cli/reconcile.js --ledger-date 2026-12-01";
    const coupled = {
        ".github/workflows/reconcile.yml": `on: [workflow_dispatch]\njobs:\n  reconcile:\n    runs-on: ubuntu-latest\n    steps:\n      - run: ${run}\n`,
        Dockerfile: `FROM node:22-alpine\nCOPY src ./src\nCMD ${JSON.stringify(run.split(" "))}\n`,
        "docs/RUNBOOK.md": `# Runbook\n\nEntrypoint: [reconcile.js](../src/cli/reconcile.js) (\`reconcileLedger\`).\n\n\`\`\`bash\n${run}\n\`\`\`\n`,
        "schema/ledger.sql":
            "CREATE TABLE ledger_entries (\n    entry_id TEXT PRIMARY KEY,\n    ledger_date TEXT NOT NULL\n);\n",
        "api/openapi.yaml":
            "openapi: 3.1.0\npaths:\n  /v1/ledger/reconcile:\n    post:\n      operationId: reconcileLedger\n",
    };
    const report = await reportFor(
        t,
        {
            "src/db/ledger_repo.js":
                "export const INSERT_LEDGER_SQL = `INSERT INTO ledger_entries (entry_id, ledger_date) VALUES ($1, $2)`;\nexport function buildLedgerRow(entryId, ledgerDate) {\n    return { entry_id: entryId, ledger_date: ledgerDate };\n}\n",
            "src/cli/reconcile.js":
                'import { buildLedgerRow } from "../db/ledger_repo.js";\nexport const RECONCILE_ROUTE = "/v1/ledger/reconcile";\nexport function reconcileLedger(ledgerDate) {\n    return { route: RECONCILE_ROUTE, row: buildLedgerRow("r1", ledgerDate) };\n}\n',
            ...coupled,
        },
        ["src/cli/reconcile.js", "src/db/ledger_repo.js"],
    );
    assert.deepEqual(
        Object.keys(coupled).filter((path) => !report.includes(path)),
        [],
    );
});
