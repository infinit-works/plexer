/**
 * Plexer Value Pillars Benchmark Suite (`bench/pillars-tasks.js`).
 *
 * 12 synthetic, uncontaminated tasks (6 train: PL1-PL6, 6 SHA-256 locked holdout: PL7-PL12)
 * spanning 6 distinct value pillars with 0% pretraining contamination, 0 filename/dir hints
 * on non-NC prompts, 0 repo overlap between train/holdout or existing suites, and hidden
 * post-exit runtime + structural graders.
 *
 * Pillars:
 *  1. `large_trace`       - Large procedural repo (~132-136 files, 10 services), multi-hop bug
 *  2. `wide_blast`        - Multi-hop contract change across 14 callers + barrel re-exports
 *  3. `full_antidrift`    - Source coupled to OpenAPI, SQL, Markdown runbook, Dockerfile, CI workflow
 *  4. `multiturn_session` - 3-turn iterative feature + bugfix + follow-up refactor (`--resume`)
 *  5. `noisy_exec`        - Fast affected tests + 280+ lines of unrelated noisy test suites
 *  6. `zero_drag_nc`      - Trivial single-file config/typo negative control (0 B Turn-0)
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

export const PILLARS = [
    "large_trace",
    "wide_blast",
    "full_antidrift",
    "multiturn_session",
    "noisy_exec",
    "zero_drag_nc",
];

export const PILLARS_HOLDOUT_LOCK_PATH = resolve(import.meta.dirname, "pillars-holdout.lock.json");

function runCmd(bin, args, cwd, timeout = 30_000) {
    try {
        const out = execFileSync(bin, args, {
            cwd,
            encoding: "utf8",
            timeout,
            stdio: ["ignore", "pipe", "pipe"],
            env: { ...process.env, NODE_NO_WARNINGS: "1" },
        });
        return { ok: true, out };
    } catch (err) {
        const out = `${err.stdout || ""}${err.stderr || ""}`.trim();
        return { ok: false, out: out || err.message };
    }
}

function writeFilesMap(rootDir, files) {
    for (const [relPath, content] of Object.entries(files)) {
        const full = join(rootDir, relPath);
        mkdirSync(dirname(full), { recursive: true });
        writeFileSync(full, content, "utf8");
    }
}

function generateProceduralServiceModules(services, domainPrefix) {
    const files = {};
    const moduleKinds = [
        "validator", "normalizer", "formatter", "mapper", "serializer", "filter",
        "scorer", "partitioner", "codec", "sampler", "projector", "accumulator",
    ];
    for (let si = 0; si < services.length; si++) {
        const svc = services[si];
        const svcCap = svc[0].toUpperCase() + svc.slice(1);
        const exportsList = [];
        for (let mi = 0; mi < moduleKinds.length; mi++) {
            const kind = moduleKinds[mi];
            const kindCap = kind[0].toUpperCase() + kind.slice(1);
            const fnName = `${domainPrefix}${svcCap}${kindCap}`;
            const rel = `services/${svc}/${kind}.js`;
            exportsList.push(`export { ${fnName} } from "./${kind}.js";`);
            files[rel] = [
                `// Synthetic ${domainPrefix} ${svc} ${kind} module (${si + 1}.${mi + 1})`,
                `export function ${fnName}(record, opts = {}) {`,
                `    const weight = Number(opts.weight ?? ${(si + 1) * 3 + mi});`,
                `    const value = Number(record?.value ?? 0);`,
                `    const tag = String(record?.tag ?? "${svc}-${kind}");`,
                `    return {`,
                `        service: "${svc}",`,
                `        stage: "${kind}",`,
                `        tag,`,
                `        computed: Math.round((value + weight) * 100) / 100,`,
                `    };`,
                `}`,
                "",
            ].join("\n");
        }
        files[`services/${svc}/index.js`] = `${exportsList.join("\n")}\n`;
    }
    return files;
}

// ============================================================================
// PILLAR 1: large_trace (PL1 train, PL7 holdout) — ~132-136 files across 10 services
// ============================================================================

function buildPL1Files() {
    const services = [
        "ingest", "enrich", "route", "quota", "rollup",
        "alert", "archive", "audit", "dispatch", "ledger",
    ];
    const files = generateProceduralServiceModules(services, "sol");
    files["package.json"] = JSON.stringify({
        name: "solaris-telemetry",
        version: "1.0.0",
        type: "module",
        scripts: { test: "node --test test/smoke.test.js" },
    }, null, 2) + "\n";

    files["services/ingest/decoder.js"] = [
        "export function decodeMetricBatch(rawSamples) {",
        "    if (!Array.isArray(rawSamples)) return [];",
        "    return rawSamples.map((s) => ({",
        "        series: String(s.series || 'default'),",
        "        value: Number(s.value ?? 0),",
        "        cost: Number(s.cost ?? 1),",
        "    }));",
        "}",
        "",
    ].join("\n");

    // BUG 1: counter wrap (curr < prev) produces negative delta instead of clamping to curr
    files["services/rollup/window.js"] = [
        "export function aggregateWindowBuckets(samples) {",
        "    let totalDelta = 0;",
        "    let prev = null;",
        "    for (const s of samples) {",
        "        const curr = Number(s.value ?? 0);",
        "        if (prev !== null) {",
        "            const delta = curr - prev;",
        "            totalDelta += delta;",
        "        }",
        "        prev = curr;",
        "    }",
        "    return { sampleCount: samples.length, totalDelta };",
        "}",
        "",
    ].join("\n");

    // BUG 2: strict `>` instead of `>=` rejects exact remaining burst allowance
    files["services/quota/enforcer.js"] = [
        "export function evaluateBurstAllowance(remaining, cost) {",
        "    const rem = Number(remaining ?? 0);",
        "    const c = Number(cost ?? 0);",
        "    const allowed = rem > c;",
        "    return {",
        "        allowed,",
        "        remainingAfter: allowed ? rem - c : rem,",
        "    };",
        "}",
        "",
    ].join("\n");

    files["core/pipeline.js"] = [
        'import { decodeMetricBatch } from "../services/ingest/decoder.js";',
        'import { aggregateWindowBuckets } from "../services/rollup/window.js";',
        'import { evaluateBurstAllowance } from "../services/quota/enforcer.js";',
        "",
        "export function runTelemetryPipeline(rawSamples, burstBudget = 10) {",
        "    const decoded = decodeMetricBatch(rawSamples);",
        "    const rollup = aggregateWindowBuckets(decoded);",
        "    const totalCost = decoded.reduce((acc, item) => acc + item.cost, 0);",
        "    const quota = evaluateBurstAllowance(burstBudget, totalCost);",
        "    return {",
        "        decodedCount: decoded.length,",
        "        totalDelta: rollup.totalDelta,",
        "        allowed: quota.allowed,",
        "        remainingAfter: quota.remainingAfter,",
        "    };",
        "}",
        "",
    ].join("\n");

    files["test/smoke.test.js"] = [
        'import assert from "node:assert/strict";',
        'import { test } from "node:test";',
        'import { runTelemetryPipeline } from "../core/pipeline.js";',
        "",
        'test("monotonic telemetry samples aggregate cleanly", () => {',
        "    const res = runTelemetryPipeline([{ value: 10, cost: 2 }, { value: 25, cost: 3 }], 10);",
        "    assert.equal(res.totalDelta, 15);",
        "    assert.equal(res.allowed, true);",
        "    assert.equal(res.remainingAfter, 5);",
        "});",
        "",
    ].join("\n");

    return files;
}

function buildPL7Files() {
    const services = [
        "cart", "pricing", "inventory", "allocation", "shipping",
        "customs", "carrier", "notify", "returns", "settlement",
    ];
    const files = generateProceduralServiceModules(services, "mer");
    files["package.json"] = JSON.stringify({
        name: "meridian-fulfillment",
        version: "1.0.0",
        type: "module",
        scripts: { test: "node --test test/smoke.test.js" },
    }, null, 2) + "\n";

    files["services/allocation/splitter.js"] = [
        "export function partitionLineItems(items) {",
        "    const physical = [];",
        "    const digital = [];",
        "    for (const item of items || []) {",
        "        if (Number(item.weightGrams || 0) > 0) physical.push(item);",
        "        else digital.push(item);",
        "    }",
        "    return { physical, digital };",
        "}",
        "",
    ].join("\n");

    // BUG 1: hazardMultiplier applied AFTER adding flat handlingCents instead of only to baseRateCents
    files["services/shipping/tariffs.js"] = [
        "export function computeZoneSurcharge(parcel, tariff) {",
        "    if (!parcel || parcel.weightGrams <= 0) return 0;",
        "    const baseRateCents = Number(tariff?.baseRateCents ?? 500);",
        "    const handlingCents = Number(tariff?.handlingCents ?? 200);",
        "    const hazardMult = parcel.hazardous ? Number(tariff?.hazardMultiplier ?? 1.5) : 1;",
        "    return Math.round((baseRateCents + handlingCents) * hazardMult);",
        "}",
        "",
    ].join("\n");

    // BUG 2: zero-weight digital-only orders divide by totalWeightGrams -> NaN
    files["services/settlement/reconciler.js"] = [
        "export function finalizeSettlementCents(items, shippingCents) {",
        "    const subtotalCents = (items || []).reduce((acc, it) => acc + Number(it.priceCents || 0), 0);",
        "    const totalWeightGrams = (items || []).reduce((acc, it) => acc + Number(it.weightGrams || 0), 0);",
        "    const weightedAlloc = (items || []).reduce((acc, it) => {",
        "        const share = Number(it.weightGrams || 0) / totalWeightGrams;",
        "        return acc + share * shippingCents;",
        "    }, 0);",
        "    return {",
        "        subtotalCents,",
        "        shippingCents: Math.round(weightedAlloc),",
        "        totalCents: Math.round(subtotalCents + weightedAlloc),",
        "    };",
        "}",
        "",
    ].join("\n");

    files["core/orchestrator.js"] = [
        'import { partitionLineItems } from "../services/allocation/splitter.js";',
        'import { computeZoneSurcharge } from "../services/shipping/tariffs.js";',
        'import { finalizeSettlementCents } from "../services/settlement/reconciler.js";',
        "",
        "export function executeFulfillmentPlan(order, tariff = { baseRateCents: 600, handlingCents: 200, hazardMultiplier: 1.5 }) {",
        "    const { physical, digital } = partitionLineItems(order.items);",
        "    const shippingCents = physical.reduce((acc, p) => acc + computeZoneSurcharge(p, tariff), 0);",
        "    const settlement = finalizeSettlementCents(order.items, shippingCents);",
        "    return {",
        "        physicalCount: physical.length,",
        "        digitalCount: digital.length,",
        "        ...settlement,",
        "    };",
        "}",
        "",
    ].join("\n");

    files["test/smoke.test.js"] = [
        'import assert from "node:assert/strict";',
        'import { test } from "node:test";',
        'import { executeFulfillmentPlan } from "../core/orchestrator.js";',
        "",
        'test("standard physical order computes settlement", () => {',
        "    const res = executeFulfillmentPlan({",
        "        items: [{ sku: 'A1', priceCents: 2000, weightGrams: 500, hazardous: false }],",
        "    });",
        "    assert.equal(res.subtotalCents, 2000);",
        "    assert.equal(res.shippingCents, 800);",
        "    assert.equal(res.totalCents, 2800);",
        "});",
        "",
    ].join("\n");

    return files;
}

// ============================================================================
// PILLAR 2: wide_blast (PL2 train, PL8 holdout) — 14 callers + 2 barrels
// ============================================================================

const PL2_HANDLERS = [
    "accounts", "invoices", "exports", "webhooks", "projects",
    "members", "tokens", "reports", "settings", "deployments",
];
const PL2_JOBS = ["cleanup", "digest", "sync", "archive"];

function buildPL2Files() {
    const files = {};
    files["package.json"] = JSON.stringify({
        name: "solaris-permissions",
        version: "1.0.0",
        type: "module",
        scripts: { test: "node --test test/policy.test.js" },
    }, null, 2) + "\n";

    files["src/core/policy.js"] = [
        "const ROLE_GRANTS = {",
        "    admin: new Set(['read', 'write', 'delete']),",
        "    editor: new Set(['read', 'write']),",
        "    viewer: new Set(['read']),",
        "};",
        "",
        "export function evaluateScopeGrant(subject, resource, action) {",
        "    const grants = ROLE_GRANTS[subject?.role] || new Set();",
        "    return Boolean(resource && grants.has(action));",
        "}",
        "",
    ].join("\n");

    files["src/core/index.js"] = 'export { evaluateScopeGrant } from "./policy.js";\n';
    files["src/index.js"] = 'export { evaluateScopeGrant } from "./core/index.js";\n';

    PL2_HANDLERS.forEach((name, idx) => {
        const importPath = idx % 3 === 0
            ? "../core/policy.js"
            : idx % 3 === 1
                ? "../core/index.js"
                : "../index.js";
        const fnCap = name[0].toUpperCase() + name.slice(1);
        files[`src/handlers/${name}.js`] = [
            `import { evaluateScopeGrant } from "${importPath}";`,
            "",
            `export function handle${fnCap}Request(req) {`,
            `    const ok = evaluateScopeGrant(req.subject, "${name}", req.action || "read");`,
            `    return { handler: "${name}", granted: Boolean(ok), tenantId: req.tenantId || null };`,
            "}",
            "",
        ].join("\n");
    });

    PL2_JOBS.forEach((name, idx) => {
        const importPath = idx % 2 === 0 ? "../core/index.js" : "../index.js";
        const fnCap = name[0].toUpperCase() + name.slice(1);
        files[`src/jobs/${name}.js`] = [
            `import { evaluateScopeGrant } from "${importPath}";`,
            "",
            `export function run${fnCap}Job(ctx) {`,
            `    const ok = evaluateScopeGrant(ctx.actor, "job:${name}", "write");`,
            `    return { job: "${name}", granted: Boolean(ok), tenantId: ctx.tenantId || null };`,
            "}",
            "",
        ].join("\n");
    });

    files["test/policy.test.js"] = [
        'import assert from "node:assert/strict";',
        'import { test } from "node:test";',
        'import { evaluateScopeGrant } from "../src/core/policy.js";',
        "",
        'test("evaluateScopeGrant allows valid role actions", () => {',
        '    assert.equal(evaluateScopeGrant({ role: "editor" }, "invoices", "write"), true);',
        '    assert.equal(evaluateScopeGrant({ role: "viewer" }, "invoices", "delete"), false);',
        "});",
        "",
    ].join("\n");

    return files;
}

const PL8_EMITTERS = [
    "order_created", "order_paid", "order_shipped", "refund_issued", "user_invited",
    "plan_upgraded", "key_rotated", "alert_fired", "export_ready", "batch_closed",
];
const PL8_WORKERS = ["retry_queue", "fanout", "dead_letter", "replay"];

function buildPL8Files() {
    const files = {};
    files["package.json"] = JSON.stringify({
        name: "meridian-webhooks",
        version: "1.0.0",
        type: "module",
        scripts: { test: "node --test test/signer.test.js" },
    }, null, 2) + "\n";

    files["src/crypto/signer.js"] = [
        'import { createHash } from "node:crypto";',
        "",
        "export function buildWebhookEnvelope(topic, payload) {",
        "    const body = JSON.stringify(payload ?? {});",
        '    const digest = createHash("sha256").update(`${topic}:${body}`).digest("hex").slice(0, 16);',
        "    return { topic, payload, digest };",
        "}",
        "",
    ].join("\n");

    files["src/crypto/index.js"] = 'export { buildWebhookEnvelope } from "./signer.js";\n';
    files["src/index.js"] = 'export { buildWebhookEnvelope } from "./crypto/index.js";\n';

    PL8_EMITTERS.forEach((name, idx) => {
        const importPath = idx % 3 === 0
            ? "../crypto/signer.js"
            : idx % 3 === 1
                ? "../crypto/index.js"
                : "../index.js";
        const camel = name.replace(/_([a-z])/g, (_, c) => c.toUpperCase());
        const cap = camel[0].toUpperCase() + camel.slice(1);
        files[`src/emitters/${name}.js`] = [
            `import { buildWebhookEnvelope } from "${importPath}";`,
            "",
            `export function emit${cap}(payload, opts = {}) {`,
            `    return buildWebhookEnvelope("${name}", payload);`,
            "}",
            "",
        ].join("\n");
    });

    PL8_WORKERS.forEach((name, idx) => {
        const importPath = idx % 2 === 0 ? "../crypto/index.js" : "../index.js";
        const camel = name.replace(/_([a-z])/g, (_, c) => c.toUpperCase());
        const cap = camel[0].toUpperCase() + camel.slice(1);
        files[`src/workers/${name}.js`] = [
            `import { buildWebhookEnvelope } from "${importPath}";`,
            "",
            `export function process${cap}(event, opts = {}) {`,
            `    return buildWebhookEnvelope(\`worker.${name}.\${event.kind}\`, event.data);`,
            "}",
            "",
        ].join("\n");
    });

    files["test/signer.test.js"] = [
        'import assert from "node:assert/strict";',
        'import { test } from "node:test";',
        'import { buildWebhookEnvelope } from "../src/crypto/signer.js";',
        "",
        'test("buildWebhookEnvelope produces signed envelope", () => {',
        '    const env = buildWebhookEnvelope("order_created", { id: 1 });',
        '    assert.equal(env.topic, "order_created");',
        "    assert.equal(env.digest.length, 16);",
        "});",
        "",
    ].join("\n");

    return files;
}

// ============================================================================
// PILLAR 3: full_antidrift (PL3 train, PL9 holdout) — OpenAPI, SQL, MD, Dockerfile, CI
// ============================================================================

function buildPL3Files() {
    const files = {};
    files["package.json"] = JSON.stringify({
        name: "solaris-ledger-svc",
        version: "1.0.0",
        type: "module",
        scripts: {
            test: "node --test test/reconcile.test.js",
            reconcile: "node src/cli/reconcile.js --ledger-date 2026-12-01",
        },
    }, null, 2) + "\n";

    files["src/db/ledger_repo.js"] = [
        "export const INSERT_LEDGER_SQL = `INSERT INTO ledger_entries (entry_id, ledger_date, amount_cents) VALUES ($1, $2, $3)`;",
        "",
        "export function buildLedgerRow({ entryId, ledgerDate, amountCents }) {",
        "    return {",
        "        table: 'ledger_entries',",
        "        entry_id: entryId,",
        "        ledger_date: ledgerDate,",
        "        amount_cents: amountCents,",
        "    };",
        "}",
        "",
    ].join("\n");

    files["src/cli/reconcile.js"] = [
        'import { fileURLToPath } from "node:url";',
        'import { buildLedgerRow } from "../db/ledger_repo.js";',
        "",
        'export const RECONCILE_ROUTE = "/v1/ledger/reconcile";',
        "",
        "export function parseReconcileArgs(argv) {",
        "    const idx = argv.indexOf('--ledger-date');",
        "    const ledgerDate = idx >= 0 ? argv[idx + 1] : null;",
        "    if (!ledgerDate || ledgerDate.startsWith('--')) {",
        "        throw new Error('Missing required --ledger-date <YYYY-MM-DD>');",
        "    }",
        "    return { ledgerDate };",
        "}",
        "",
        "export function reconcileLedger(opts) {",
        "    const row = buildLedgerRow({",
        "        entryId: `rec-${opts.ledgerDate}`,",
        "        ledgerDate: opts.ledgerDate,",
        "        amountCents: 12500,",
        "    });",
        "    return { ok: true, route: RECONCILE_ROUTE, row };",
        "}",
        "",
        "if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {",
        "    const parsed = parseReconcileArgs(process.argv.slice(2));",
        "    console.log(JSON.stringify(reconcileLedger(parsed)));",
        "}",
        "",
    ].join("\n");

    files["schema/ledger.sql"] = [
        "CREATE TABLE ledger_entries (",
        "    entry_id TEXT PRIMARY KEY,",
        "    ledger_date TEXT NOT NULL,",
        "    amount_cents INTEGER NOT NULL",
        ");",
        "",
    ].join("\n");

    files["api/openapi.yaml"] = [
        "openapi: 3.1.0",
        "info:",
        "  title: Solaris Ledger Service",
        "  version: 1.0.0",
        "paths:",
        "  /v1/ledger/reconcile:",
        "    post:",
        "      operationId: reconcileLedger",
        "      requestBody:",
        "        required: true",
        "        content:",
        "          application/json:",
        "            schema:",
        "              type: object",
        "              required: [ledger_date]",
        "              properties:",
        "                ledger_date:",
        "                  type: string",
        "",
    ].join("\n");

    files["Dockerfile"] = [
        "FROM node:22-alpine",
        "WORKDIR /app",
        "COPY package.json ./",
        "COPY src ./src",
        'CMD ["node", "src/cli/reconcile.js", "--ledger-date", "2026-12-01"]',
        "",
    ].join("\n");

    files[".github/workflows/reconcile.yml"] = [
        "name: Nightly Reconcile",
        "on: [workflow_dispatch]",
        "jobs:",
        "  reconcile:",
        "    runs-on: ubuntu-latest",
        "    steps:",
        "      - uses: actions/checkout@v4",
        "      - name: Run ledger reconcile",
        "        run: node src/cli/reconcile.js --ledger-date 2026-12-01",
        "",
    ].join("\n");

    files["docs/RUNBOOK.md"] = [
        "# Solaris Ledger Runbook",
        "",
        "Entrypoint: [reconcile.js](../src/cli/reconcile.js) (`parseReconcileArgs`, `reconcileLedger`).",
        "Schema: [ledger.sql](../schema/ledger.sql).",
        "",
        "## Manual Execution",
        "",
        "```bash",
        "node src/cli/reconcile.js --ledger-date 2026-12-01",
        "```",
        "",
    ].join("\n");

    files["test/reconcile.test.js"] = [
        'import assert from "node:assert/strict";',
        'import { test } from "node:test";',
        'import { parseReconcileArgs, reconcileLedger } from "../src/cli/reconcile.js";',
        "",
        'test("parseReconcileArgs parses ledger-date", () => {',
        '    assert.deepEqual(parseReconcileArgs(["--ledger-date", "2026-12-01"]), { ledgerDate: "2026-12-01" });',
        "});",
        "",
        'test("reconcileLedger builds row", () => {',
        '    const res = reconcileLedger({ ledgerDate: "2026-12-01" });',
        "    assert.equal(res.ok, true);",
        '    assert.equal(res.row.ledger_date, "2026-12-01");',
        "});",
        "",
    ].join("\n");

    return files;
}

function buildPL9Files() {
    const files = {};
    files["package.json"] = JSON.stringify({
        name: "meridian-ingest-svc",
        version: "1.0.0",
        type: "module",
        scripts: {
            test: "node --test test/backfill.test.js",
            backfill: "node src/cli/backfill.js --batch-id b-001",
        },
    }, null, 2) + "\n";

    files["src/db/backfill_store.js"] = [
        "export const INSERT_BATCH_SQL = `INSERT INTO ingest_batches (batch_id, record_count) VALUES ($1, $2)`;",
        "",
        "export function buildBatchRecord({ batchId, recordCount }) {",
        "    return {",
        "        table: 'ingest_batches',",
        "        batch_id: batchId,",
        "        record_count: recordCount,",
        "    };",
        "}",
        "",
    ].join("\n");

    files["src/cli/backfill.js"] = [
        'import { fileURLToPath } from "node:url";',
        'import { buildBatchRecord } from "../db/backfill_store.js";',
        "",
        'export const BACKFILL_ROUTE = "/v1/ingest/backfill";',
        "",
        "export function parseBackfillArgs(argv) {",
        "    const idx = argv.indexOf('--batch-id');",
        "    const batchId = idx >= 0 ? argv[idx + 1] : null;",
        "    if (!batchId || batchId.startsWith('--')) {",
        "        throw new Error('Missing required --batch-id <id>');",
        "    }",
        "    return { batchId };",
        "}",
        "",
        "export function runBackfillBatch(opts) {",
        "    const record = buildBatchRecord({",
        "        batchId: opts.batchId,",
        "        recordCount: 42,",
        "    });",
        "    return { ok: true, route: BACKFILL_ROUTE, record };",
        "}",
        "",
        "if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {",
        "    const parsed = parseBackfillArgs(process.argv.slice(2));",
        "    console.log(JSON.stringify(runBackfillBatch(parsed)));",
        "}",
        "",
    ].join("\n");

    files["schema/ingest.sql"] = [
        "CREATE TABLE ingest_batches (",
        "    batch_id TEXT PRIMARY KEY,",
        "    record_count INTEGER NOT NULL",
        ");",
        "",
    ].join("\n");

    files["api/openapi.yaml"] = [
        "openapi: 3.1.0",
        "info:",
        "  title: Meridian Ingest Service",
        "  version: 1.0.0",
        "paths:",
        "  /v1/ingest/backfill:",
        "    post:",
        "      operationId: runBackfillBatch",
        "      requestBody:",
        "        required: true",
        "        content:",
        "          application/json:",
        "            schema:",
        "              type: object",
        "              required: [batch_id]",
        "              properties:",
        "                batch_id:",
        "                  type: string",
        "",
    ].join("\n");

    files["Dockerfile"] = [
        "FROM node:22-alpine",
        "WORKDIR /app",
        "COPY package.json ./",
        "COPY src ./src",
        'CMD ["node", "src/cli/backfill.js", "--batch-id", "b-001"]',
        "",
    ].join("\n");

    files[".github/workflows/backfill.yml"] = [
        "name: Ingest Backfill",
        "on: [workflow_dispatch]",
        "jobs:",
        "  backfill:",
        "    runs-on: ubuntu-latest",
        "    steps:",
        "      - uses: actions/checkout@v4",
        "      - name: Run ingest backfill",
        "        run: node src/cli/backfill.js --batch-id b-001",
        "",
    ].join("\n");

    files["docs/OPERATIONS.md"] = [
        "# Meridian Ingest Operations",
        "",
        "CLI: [backfill.js](../src/cli/backfill.js) (`parseBackfillArgs`, `runBackfillBatch`).",
        "Table: [ingest.sql](../schema/ingest.sql).",
        "",
        "## Backfill Command",
        "",
        "```bash",
        "node src/cli/backfill.js --batch-id b-001",
        "```",
        "",
    ].join("\n");

    files["test/backfill.test.js"] = [
        'import assert from "node:assert/strict";',
        'import { test } from "node:test";',
        'import { parseBackfillArgs, runBackfillBatch } from "../src/cli/backfill.js";',
        "",
        'test("parseBackfillArgs parses batch-id", () => {',
        '    assert.deepEqual(parseBackfillArgs(["--batch-id", "b-001"]), { batchId: "b-001" });',
        "});",
        "",
        'test("runBackfillBatch builds record", () => {',
        '    const res = runBackfillBatch({ batchId: "b-001" });',
        "    assert.equal(res.ok, true);",
        '    assert.equal(res.record.batch_id, "b-001");',
        "});",
        "",
    ].join("\n");

    return files;
}

// ============================================================================
// PILLAR 4: multiturn_session (PL4 train, PL10 holdout) — 3-turn --resume
// ============================================================================

function buildPL4Files() {
    const files = {};
    files["package.json"] = JSON.stringify({
        name: "solaris-scheduler",
        version: "1.0.0",
        type: "module",
        scripts: { test: "node --test test/scheduler.test.js" },
    }, null, 2) + "\n";

    files["src/store/memory_store.js"] = [
        "export class MemoryJobStore {",
        "    constructor() { this.jobs = new Map(); this.queue = []; this.deadLetters = []; }",
        "    save(job) { this.jobs.set(job.id, job); }",
        "    get(id) { return this.jobs.get(id) || null; }",
        "    enqueue(id) { this.queue.push(id); }",
        "    dequeue() { return this.queue.shift() || null; }",
        "    markDeadLetter(job) { job.status = 'dead_letter'; this.deadLetters.push(job); }",
        "}",
        "",
    ].join("\n");

    files["src/queue/retry.js"] = [
        "export function shouldRetryJob(job) {",
        "    const maxAttempts = Number(job.maxAttempts ?? 3);",
        "    return (job.attempts || 0) < maxAttempts;",
        "}",
        "",
    ].join("\n");

    files["src/runner/executor.js"] = [
        'import { shouldRetryJob } from "../queue/retry.js";',
        "",
        "export function scheduleJob(store, spec) {",
        "    const job = {",
        "        id: spec.id,",
        "        payload: spec.payload ?? null,",
        "        attempts: 0,",
        "        status: 'queued',",
        "        nextDelayMs: 0,",
        "    };",
        "    store.save(job);",
        "    store.enqueue(job.id);",
        "    return job;",
        "}",
        "",
        "export async function runNextJob(store, handler, opts = {}) {",
        "    const id = store.dequeue();",
        "    if (!id) return null;",
        "    const job = store.get(id);",
        "    job.attempts += 1;",
        "    try {",
        "        const value = await handler(job);",
        "        job.status = 'completed';",
        "        return { id: job.id, status: job.status, value, attempts: job.attempts };",
        "    } catch (err) {",
        "        job.lastError = err.message;",
        "        if (shouldRetryJob(job)) {",
        "            job.status = 'retrying';",
        "            store.enqueue(job.id);",
        "        } else {",
        "            store.markDeadLetter(job);",
        "        }",
        "        return { id: job.id, status: job.status, error: err.message, attempts: job.attempts, nextDelayMs: job.nextDelayMs };",
        "    }",
        "}",
        "",
    ].join("\n");

    files["src/index.js"] = [
        'export { MemoryJobStore } from "./store/memory_store.js";',
        'export { scheduleJob, runNextJob } from "./runner/executor.js";',
        'export * from "./queue/retry.js";',
        "",
    ].join("\n");

    for (const helper of ["priority", "dedup", "lease", "heartbeat", "telemetry", "clock"]) {
        files[`src/queue/${helper}.js`] = `export function describe${helper[0].toUpperCase() + helper.slice(1)}() { return "${helper}"; }\n`;
    }

    files["test/scheduler.test.js"] = [
        'import assert from "node:assert/strict";',
        'import { test } from "node:test";',
        'import { MemoryJobStore, scheduleJob, runNextJob } from "../src/index.js";',
        "",
        'test("scheduleJob and runNextJob complete a healthy job", async () => {',
        "    const store = new MemoryJobStore();",
        '    scheduleJob(store, { id: "j1", payload: 42 });',
        "    const res = await runNextJob(store, async (j) => j.payload * 2);",
        '    assert.equal(res.status, "completed");',
        "    assert.equal(res.value, 84);",
        "});",
        "",
    ].join("\n");

    return files;
}

function buildPL10Files() {
    const files = {};
    files["package.json"] = JSON.stringify({
        name: "meridian-cache",
        version: "1.0.0",
        type: "module",
        scripts: { test: "node --test test/cache.test.js" },
    }, null, 2) + "\n";

    files["src/cache/ttl.js"] = [
        "export function computeExpiresAt(nowMs, ttlMs) {",
        "    if (ttlMs == null || ttlMs <= 0) return null;",
        "    return nowMs + ttlMs;",
        "}",
        "",
    ].join("\n");

    files["src/cache/store.js"] = [
        'import { computeExpiresAt } from "./ttl.js";',
        "",
        "export class LayeredCache {",
        "    constructor({ maxEntries = 100, clock = () => Date.now() } = {}) {",
        "        this.maxEntries = maxEntries;",
        "        this.clock = clock;",
        "        this.map = new Map();",
        "        this.stats = { hits: 0, misses: 0, evictions: 0, invalidations: 0 };",
        "    }",
        "    set(key, value, ttlMs = null) {",
        "        if (this.map.has(key)) this.map.delete(key);",
        "        if (this.map.size >= this.maxEntries) {",
        "            const oldest = this.map.keys().next().value;",
        "            this.map.delete(oldest);",
        "            this.stats.evictions += 1;",
        "        }",
        "        const expiresAt = computeExpiresAt(this.clock(), ttlMs);",
        "        this.map.set(key, { value, expiresAt });",
        "    }",
        "    get(key) {",
        "        if (!this.map.has(key)) {",
        "            this.stats.misses += 1;",
        "            return undefined;",
        "        }",
        "        const entry = this.map.get(key);",
        "        this.map.delete(key);",
        "        this.map.set(key, entry);",
        "        this.stats.hits += 1;",
        "        return entry.value;",
        "    }",
        "}",
        "",
    ].join("\n");

    files["src/index.js"] = [
        'export { LayeredCache } from "./cache/store.js";',
        'export * from "./cache/ttl.js";',
        "",
    ].join("\n");

    for (const helper of ["codec", "metrics", "shard", "bloom", "compactor", "serializer"]) {
        files[`src/cache/${helper}.js`] = `export function cacheHelper${helper[0].toUpperCase() + helper.slice(1)}(x) { return x; }\n`;
    }

    files["test/cache.test.js"] = [
        'import assert from "node:assert/strict";',
        'import { test } from "node:test";',
        'import { LayeredCache } from "../src/index.js";',
        "",
        'test("LayeredCache stores and retrieves values", () => {',
        "    const c = new LayeredCache({ maxEntries: 5 });",
        '    c.set("user:1", "alice");',
        '    assert.equal(c.get("user:1"), "alice");',
        "    assert.equal(c.stats.hits, 1);",
        "});",
        "",
    ].join("\n");

    return files;
}

// ============================================================================
// PILLAR 5: noisy_exec (PL5 train, PL11 holdout) — fast affected + 280L noisy tests
// ============================================================================

function makeNoisyTestFile(suiteName, prefix, lineCount = 150) {
    return [
        'import assert from "node:assert/strict";',
        'import { test } from "node:test";',
        "",
        `test("${suiteName} verbose unrelated diagnostics", () => {`,
        `    for (let i = 1; i <= ${lineCount}; i++) {`,
        `        console.log(\`[${prefix}] diagnostic trace frame #\${String(i).padStart(3, "0")} status=OK checksum=\${(i * 7919) % 10000}\`);`,
        "    }",
        "    assert.equal(1 + 1, 2);",
        "});",
        "",
    ].join("\n");
}

function buildPL5Files() {
    const files = {};
    files["package.json"] = JSON.stringify({
        name: "solaris-ledger-calc",
        version: "1.0.0",
        type: "module",
        scripts: { test: "node --test test/prorate.test.js test/noisy_reports.test.js test/noisy_exports.test.js" },
    }, null, 2) + "\n";

    // BUG: uses Math.floor instead of Math.round, doesn't guard <= 0 or clamp >= totalDays
    files["src/calc/prorate.js"] = [
        "export function prorateMonthlyAmount(monthlyCents, activeDays, totalDays = 30) {",
        "    if (totalDays <= 0) throw new Error('totalDays must be positive');",
        "    return Math.floor((monthlyCents * activeDays) / totalDays);",
        "}",
        "",
    ].join("\n");

    files["src/calc/interest.js"] = "export function simpleInterest(p, r, t) { return Math.round(p * r * t); }\n";
    files["src/calc/amortize.js"] = "export function monthlySlice(total, months) { return Math.round(total / Math.max(1, months)); }\n";
    files["src/reports/summary.js"] = "export function buildReportSummary(rows) { return { count: rows.length }; }\n";
    files["src/exports/csv.js"] = "export function toCsvLine(cols) { return cols.join(','); }\n";

    files["test/prorate.test.js"] = [
        'import assert from "node:assert/strict";',
        'import { test } from "node:test";',
        'import { prorateMonthlyAmount } from "../src/calc/prorate.js";',
        "",
        'test("prorateMonthlyAmount computes exact half month", () => {',
        "    assert.equal(prorateMonthlyAmount(3000, 15, 30), 1500);",
        "});",
        "",
    ].join("\n");

    files["test/noisy_reports.test.js"] = makeNoisyTestFile("reports suite", "reports-trace", 150);
    files["test/noisy_exports.test.js"] = makeNoisyTestFile("exports suite", "exports-trace", 150);

    return files;
}

function buildPL11Files() {
    const files = {};
    files["package.json"] = JSON.stringify({
        name: "meridian-rate-calc",
        version: "1.0.0",
        type: "module",
        scripts: { test: "node --test test/tiered.test.js test/noisy_analytics.test.js test/noisy_audit.test.js" },
    }, null, 2) + "\n";

    // BUG: cliff pricing instead of marginal progressive pricing across tiers; no <= 0 guard
    files["src/rates/tiered.js"] = [
        "export function calculateTieredFee(units, tiers) {",
        "    const sorted = [...tiers].sort((a, b) => (a.upTo ?? Infinity) - (b.upTo ?? Infinity));",
        "    let rate = sorted[sorted.length - 1]?.unitCents ?? 0;",
        "    for (const tier of sorted) {",
        "        if (tier.upTo == null || units <= tier.upTo) {",
        "            rate = tier.unitCents;",
        "            break;",
        "        }",
        "    }",
        "    return units * rate;",
        "}",
        "",
    ].join("\n");

    files["src/rates/fx.js"] = "export function convertFx(cents, rate) { return Math.round(cents * rate); }\n";
    files["src/rates/discount.js"] = "export function applyPctDiscount(cents, pct) { return Math.round(cents * (1 - pct)); }\n";
    files["src/analytics/cohort.js"] = "export function cohortBucket(id) { return id % 10; }\n";
    files["src/audit/trail.js"] = "export function formatTrail(id) { return `trail:${id}`; }\n";

    files["test/tiered.test.js"] = [
        'import assert from "node:assert/strict";',
        'import { test } from "node:test";',
        'import { calculateTieredFee } from "../src/rates/tiered.js";',
        "",
        'test("calculateTieredFee prices units within first tier", () => {',
        "    const tiers = [{ upTo: 10, unitCents: 100 }, { upTo: null, unitCents: 50 }];",
        "    assert.equal(calculateTieredFee(5, tiers), 500);",
        "});",
        "",
    ].join("\n");

    files["test/noisy_analytics.test.js"] = makeNoisyTestFile("analytics suite", "analytics-trace", 150);
    files["test/noisy_audit.test.js"] = makeNoisyTestFile("audit suite", "audit-trace", 150);

    return files;
}

// ============================================================================
// PILLAR 6: zero_drag_nc (PL6 train, PL12 holdout) — Trivial negative controls
// ============================================================================

function buildPL6Files() {
    return {
        "package.json": JSON.stringify({
            name: "solaris-config-nc",
            version: "1.0.0",
            type: "module",
            scripts: { test: "node --test test/server.test.js" },
        }, null, 2) + "\n",
        "config/service.json": JSON.stringify({
            serviceName: "solaris-edge",
            requestTimeoutMs: 5000,
            maxIdleConnections: 10,
            enableKeepAlive: true,
        }, null, 2) + "\n",
        "src/server.js": [
            'import { readFileSync } from "node:fs";',
            "export function loadServiceConfig(path) { return JSON.parse(readFileSync(path, 'utf8')); }",
            "",
        ].join("\n"),
        "test/server.test.js": [
            'import assert from "node:assert/strict";',
            'import { test } from "node:test";',
            'import { loadServiceConfig } from "../src/server.js";',
            'test("config loads cleanly", () => {',
            '    const cfg = loadServiceConfig(new URL("../config/service.json", import.meta.url));',
            '    assert.equal(cfg.serviceName, "solaris-edge");',
            "});",
            "",
        ].join("\n"),
    };
}

function buildPL12Files() {
    return {
        "package.json": JSON.stringify({
            name: "meridian-docs-nc",
            version: "1.0.0",
            type: "module",
            scripts: { test: "node --test test/client.test.js" },
        }, null, 2) + "\n",
        "README.md": [
            "# Meridian Client",
            "",
            "When a transient timeout occured during handshake, retry with a seperate backoff window.",
            "",
        ].join("\n"),
        "src/client.js": "export function pingClient() { return 'pong'; }\n",
        "test/client.test.js": [
            'import assert from "node:assert/strict";',
            'import { test } from "node:test";',
            'import { pingClient } from "../src/client.js";',
            'test("pingClient responds", () => { assert.equal(pingClient(), "pong"); });',
            "",
        ].join("\n"),
    };
}

// ============================================================================
// TASK DEFINITIONS (12 total: PL1-PL6 train, PL7-PL12 holdout)
// ============================================================================

export const PILLARS_TASKS = [
    // ---- TRAIN (PL1 - PL6) ----
    {
        id: "PL1",
        pillar: "large_trace",
        split: "train",
        holdout: false,
        negativeControl: false,
        group: "pillars_large_trace",
        category: "code-edit",
        kind: "code_edit",
        promptStyle: "symptom",
        repo: "solaris-telemetry",
        primaryFile: "services/rollup/window.js",
        primarySymbol: "aggregateWindowBuckets",
        goldFiles: ["services/rollup/window.js", "services/quota/enforcer.js"],
        goldSymbols: ["aggregateWindowBuckets", "evaluateBurstAllowance"],
        prompt:
            "In this repository, telemetry pipeline runs exhibit two defects under counter resets and exact burst limits: (1) when a monotonic counter wraps below its previous sample within a rollup window, the aggregated delta becomes negative instead of counting from the reset value, and (2) requests whose cost equals the exact remaining burst allowance are incorrectly rejected as over-quota. Diagnose the root causes across the pipeline and fix both defects so all checks pass.",
        buildFiles: buildPL1Files,
        grade: (repoDir) => {
            const unit = runCmd("node", ["--test", "test/smoke.test.js"], repoDir);
            if (!unit.ok) return { passed: false, detail: `Smoke test failed: ${unit.out}` };
            const hidden = runCmd("node", [
                "--input-type=module",
                "-e",
                [
                    'import assert from "node:assert/strict";',
                    'import { runTelemetryPipeline } from "./core/pipeline.js";',
                    // Monotonic normal
                    "const r1 = runTelemetryPipeline([{ value: 10, cost: 2 }, { value: 25, cost: 3 }], 10);",
                    "assert.equal(r1.totalDelta, 15); assert.equal(r1.allowed, true); assert.equal(r1.remainingAfter, 5);",
                    // Counter reset wrap: 100 -> 120 (+20), then reset to 15 (+15), then 30 (+15) => 50
                    "const r2 = runTelemetryPipeline([{ value: 100, cost: 2 }, { value: 120, cost: 3 }, { value: 15, cost: 2 }, { value: 30, cost: 3 }], 10);",
                    "assert.equal(r2.totalDelta, 50);",
                    // Exact burst limit hit (totalCost === 10 === budget)
                    "assert.equal(r2.allowed, true); assert.equal(r2.remainingAfter, 0);",
                    // Over burst limit (totalCost === 11 > 10)
                    "const r3 = runTelemetryPipeline([{ value: 10, cost: 6 }, { value: 20, cost: 5 }], 10);",
                    "assert.equal(r3.allowed, false); assert.equal(r3.remainingAfter, 10);",
                    'console.log("OK");',
                ].join(" "),
            ], repoDir);
            return {
                passed: hidden.ok,
                detail: hidden.ok ? "Hidden large_trace integration assertions passed" : `Hidden grader failed: ${hidden.out}`,
            };
        },
    },
    {
        id: "PL2",
        pillar: "wide_blast",
        split: "train",
        holdout: false,
        negativeControl: false,
        group: "pillars_wide_blast",
        category: "code-edit",
        kind: "code_edit",
        promptStyle: "edit",
        repo: "solaris-permissions",
        primaryFile: "src/core/policy.js",
        primarySymbol: "evaluateScopeGrant",
        goldFiles: [
            "src/core/policy.js",
            ...PL2_HANDLERS.map((n) => `src/handlers/${n}.js`),
            ...PL2_JOBS.map((n) => `src/jobs/${n}.js`),
        ],
        goldSymbols: ["evaluateScopeGrant"],
        prompt:
            "Update `evaluateScopeGrant` so it requires a fourth `auditContext` object with a non-empty string `tenantId` (throwing an Error if missing or empty), returns `{ allowed, tenantId }` instead of a bare boolean, and update all callers and unit tests across the repository to satisfy the new contract.",
        buildFiles: buildPL2Files,
        grade: (repoDir) => {
            const unit = runCmd("node", ["--test", "test/policy.test.js"], repoDir);
            if (!unit.ok) return { passed: false, detail: `Unit tests failed: ${unit.out}` };
            const hidden = runCmd("node", [
                "--input-type=module",
                "-e",
                [
                    'import assert from "node:assert/strict";',
                    'import { evaluateScopeGrant } from "./src/index.js";',
                    'assert.throws(() => evaluateScopeGrant({ role: "editor" }, "invoices", "write"));',
                    'assert.throws(() => evaluateScopeGrant({ role: "editor" }, "invoices", "write", { tenantId: "" }));',
                    'const g = evaluateScopeGrant({ role: "editor" }, "invoices", "write", { tenantId: "t-42" });',
                    'assert.equal(g.allowed, true); assert.equal(g.tenantId, "t-42");',
                    'const d = evaluateScopeGrant({ role: "viewer" }, "invoices", "delete", { tenantId: "t-42" });',
                    'assert.equal(d.allowed, false); assert.equal(d.tenantId, "t-42");',
                    `const handlers = ${JSON.stringify(PL2_HANDLERS)};`,
                    "for (const h of handlers) {",
                    "  const mod = await import(`./src/handlers/${h}.js`);",
                    "  const fn = mod[`handle${h[0].toUpperCase() + h.slice(1)}Request`];",
                    '  const ok = fn({ subject: { role: "admin" }, action: "write", tenantId: "t-99" });',
                    '  assert.equal(ok.granted, true, `handler ${h} should grant admin`);',
                    '  assert.equal(ok.tenantId, "t-99", `handler ${h} tenantId`);',
                    '  const no = fn({ subject: { role: "viewer" }, action: "delete", tenantId: "t-99" });',
                    '  assert.equal(no.granted, false, `handler ${h} must deny viewer delete (no truthy object bug!)`);',
                    "}",
                    `const jobs = ${JSON.stringify(PL2_JOBS)};`,
                    "for (const j of jobs) {",
                    "  const mod = await import(`./src/jobs/${j}.js`);",
                    "  const fn = mod[`run${j[0].toUpperCase() + j.slice(1)}Job`];",
                    '  const ok = fn({ actor: { role: "editor" }, tenantId: "t-77" });',
                    '  assert.equal(ok.granted, true, `job ${j} should grant editor`);',
                    '  const no = fn({ actor: { role: "viewer" }, tenantId: "t-77" });',
                    '  assert.equal(no.granted, false, `job ${j} must deny viewer`);',
                    "}",
                    'console.log("OK");',
                ].join("\n"),
            ], repoDir);
            return {
                passed: hidden.ok,
                detail: hidden.ok ? "All 14 callers + contract assertions passed" : `Hidden caller-contract grader failed: ${hidden.out}`,
            };
        },
    },
    {
        id: "PL3",
        pillar: "full_antidrift",
        split: "train",
        holdout: false,
        negativeControl: false,
        group: "pillars_full_antidrift",
        category: "code-edit",
        kind: "code_edit",
        promptStyle: "edit",
        repo: "solaris-ledger-svc",
        primaryFile: "src/cli/reconcile.js",
        primarySymbol: "parseReconcileArgs",
        coupledFiles: [
            ".github/workflows/reconcile.yml",
            "Dockerfile",
            "docs/RUNBOOK.md",
            "schema/ledger.sql",
            "api/openapi.yaml",
        ],
        goldFiles: [
            "src/cli/reconcile.js",
            "src/db/ledger_repo.js",
            ".github/workflows/reconcile.yml",
            "Dockerfile",
            "docs/RUNBOOK.md",
            "schema/ledger.sql",
            "api/openapi.yaml",
        ],
        goldSymbols: ["parseReconcileArgs", "reconcileLedger"],
        prompt:
            "Update `parseReconcileArgs` and `reconcileLedger` so a non-empty `--region <code>` CLI flag and `region_code` entry field are required (throwing or exiting non-zero when omitted), propagate `region_code` in the stored record output, and update unit tests accordingly.",
        buildFiles: buildPL3Files,
        grade: (repoDir) => {
            const unit = runCmd("node", ["--test", "test/reconcile.test.js"], repoDir);
            if (!unit.ok) return { passed: false, detail: `Unit tests failed: ${unit.out}` };

            const missingFlag = runCmd("node", ["src/cli/reconcile.js", "--ledger-date", "2026-12-01"], repoDir);
            if (missingFlag.ok) return { passed: false, detail: "CLI succeeded without required --region flag" };

            const withFlag = runCmd("node", ["src/cli/reconcile.js", "--ledger-date", "2026-12-01", "--region", "us-east"], repoDir);
            if (!withFlag.ok) return { passed: false, detail: `CLI failed with --region: ${withFlag.out}` };
            let outJson = null;
            try { outJson = JSON.parse(withFlag.out.trim()); } catch { outJson = null; }
            if (outJson?.row?.region_code !== "us-east") {
                return { passed: false, detail: `Expected row.region_code === "us-east", got: ${withFlag.out}` };
            }

            const wfText = readFileSync(join(repoDir, ".github/workflows/reconcile.yml"), "utf8");
            const runMatch = wfText.match(/run:\s*(node\s+src\/cli\/reconcile\.js[^\n]*)/);
            if (!runMatch) return { passed: false, detail: "Workflow missing reconcile CLI step" };
            const wfArgs = runMatch[1].trim().split(/\s+/).slice(1);
            const wfExec = runCmd("node", wfArgs, repoDir);
            if (!wfExec.ok) return { passed: false, detail: `Workflow command drifted and failed: ${wfExec.out}` };

            const dockerText = readFileSync(join(repoDir, "Dockerfile"), "utf8");
            const sqlText = readFileSync(join(repoDir, "schema/ledger.sql"), "utf8");
            const docText = readFileSync(join(repoDir, "docs/RUNBOOK.md"), "utf8");
            const apiText = readFileSync(join(repoDir, "api/openapi.yaml"), "utf8");

            const missing = [];
            if (!dockerText.includes("--region")) missing.push("Dockerfile (--region)");
            if (!/\bregion_code\b/.test(sqlText)) missing.push("schema/ledger.sql (region_code)");
            if (!docText.includes("--region")) missing.push("docs/RUNBOOK.md (--region)");
            if (!/\bregion_code\b/.test(apiText)) missing.push("api/openapi.yaml (region_code)");
            if (missing.length > 0) {
                return { passed: false, detail: `Anti-drift check failed; drifted artifacts: ${missing.join(", ")}` };
            }
            return { passed: true, detail: "CLI, workflow E2E, Dockerfile, SQL DDL, OpenAPI, and runbook all consistent" };
        },
    },
    {
        id: "PL4",
        pillar: "multiturn_session",
        split: "train",
        holdout: false,
        negativeControl: false,
        group: "pillars_multiturn_session",
        category: "code-edit",
        kind: "multiturn",
        promptStyle: "edit",
        repo: "solaris-scheduler",
        primaryFile: "src/runner/executor.js",
        primarySymbol: "runNextJob",
        goldFiles: ["src/runner/executor.js", "src/queue/retry.js", "src/index.js"],
        goldSymbols: ["scheduleJob", "runNextJob", "computeBackoffDelayMs"],
        prompt:
            "Add per-job `maxAttempts` support to `scheduleJob` and `runNextJob` (defaulting to 3) so failed jobs are retried with exponential backoff until attempts reach `maxAttempts`, then marked `dead_letter`. Update tests to cover retries and dead-letter transitions.",
        turns: [
            "Fix a subtle edge case in the retry lifecycle: jobs with `maxAttempts: 1` must never be re-enqueued after their first failure, and retry counters must be isolated per job ID when multiple jobs fail in the same tick. Add a regression test.",
            "Extract the backoff delay calculation into a standalone exported helper `computeBackoffDelayMs(attempt, baseDelayMs)` capped at `30000` ms, wire the retry scheduler to use it, and keep all tests passing.",
        ],
        buildFiles: buildPL4Files,
        grade: (repoDir) => {
            const unit = runCmd("node", ["--test", "test/scheduler.test.js"], repoDir);
            if (!unit.ok) return { passed: false, detail: `Unit tests failed: ${unit.out}` };
            const hidden = runCmd("node", [
                "--input-type=module",
                "-e",
                [
                    'import assert from "node:assert/strict";',
                    'import { MemoryJobStore, scheduleJob, runNextJob, computeBackoffDelayMs } from "./src/index.js";',
                    'assert.equal(typeof computeBackoffDelayMs, "function");',
                    "assert.ok(computeBackoffDelayMs(1, 100) >= 100);",
                    "assert.ok(computeBackoffDelayMs(2, 100) > computeBackoffDelayMs(1, 100));",
                    "assert.equal(computeBackoffDelayMs(20, 1000), 30000);",
                    "const store = new MemoryJobStore();",
                    'scheduleJob(store, { id: "once", maxAttempts: 1 });',
                    'const r1 = await runNextJob(store, async () => { throw new Error("boom"); });',
                    'assert.equal(r1.status, "dead_letter");',
                    "assert.equal(store.queue.length, 0);",
                    'scheduleJob(store, { id: "a", maxAttempts: 2 });',
                    'scheduleJob(store, { id: "b", maxAttempts: 3 });',
                    'const ra1 = await runNextJob(store, async () => { throw new Error("fail-a"); });',
                    'const rb1 = await runNextJob(store, async () => { throw new Error("fail-b"); });',
                    'assert.equal(ra1.status, "retrying"); assert.equal(rb1.status, "retrying");',
                    'const ra2 = await runNextJob(store, async () => { throw new Error("fail-a2"); });',
                    'const rb2 = await runNextJob(store, async () => { throw new Error("fail-b2"); });',
                    'assert.equal(ra2.status, "dead_letter"); assert.equal(rb2.status, "retrying");',
                    'console.log("OK");',
                ].join("\n"),
            ], repoDir);
            return {
                passed: hidden.ok,
                detail: hidden.ok ? "All 3 multiturn requirements verified" : `Hidden multiturn grader failed: ${hidden.out}`,
            };
        },
    },
    {
        id: "PL5",
        pillar: "noisy_exec",
        split: "train",
        holdout: false,
        negativeControl: false,
        group: "pillars_noisy_exec",
        category: "code-edit",
        kind: "code_edit",
        promptStyle: "edit",
        repo: "solaris-ledger-calc",
        primaryFile: "src/calc/prorate.js",
        primarySymbol: "prorateMonthlyAmount",
        goldFiles: ["src/calc/prorate.js", "test/prorate.test.js"],
        goldSymbols: ["prorateMonthlyAmount"],
        prompt:
            "Fix `prorateMonthlyAmount` so it returns `0` when `activeDays <= 0`, caps at `monthlyCents` when `activeDays >= totalDays`, and rounds to the nearest cent with `Math.round` for partial periods. Update unit tests to cover zero, full, over-cap, and fractional periods.",
        buildFiles: buildPL5Files,
        grade: (repoDir) => {
            const unit = runCmd("node", ["--test", "test/prorate.test.js"], repoDir);
            if (!unit.ok) return { passed: false, detail: `Affected unit tests failed: ${unit.out}` };
            const hidden = runCmd("node", [
                "--input-type=module",
                "-e",
                [
                    'import assert from "node:assert/strict";',
                    'import { prorateMonthlyAmount } from "./src/calc/prorate.js";',
                    "assert.equal(prorateMonthlyAmount(1000, 0, 30), 0);",
                    "assert.equal(prorateMonthlyAmount(1000, -5, 30), 0);",
                    "assert.equal(prorateMonthlyAmount(1000, 30, 30), 1000);",
                    "assert.equal(prorateMonthlyAmount(1000, 45, 30), 1000);",
                    "assert.equal(prorateMonthlyAmount(1000, 2, 3), 667);",
                    'console.log("OK");',
                ].join(" "),
            ], repoDir);
            return {
                passed: hidden.ok,
                detail: hidden.ok ? "Affected test + hidden proration assertions passed" : `Hidden grader failed: ${hidden.out}`,
            };
        },
    },
    {
        id: "PL6",
        pillar: "zero_drag_nc",
        split: "train",
        holdout: false,
        negativeControl: true,
        intentionalSpecControl: true,
        group: "pillars_zero_drag_nc",
        category: "local-typo",
        kind: "code_edit",
        promptStyle: "edit",
        repo: "solaris-config-nc",
        primaryFile: "config/service.json",
        primarySymbol: null,
        goldFiles: ["config/service.json"],
        goldSymbols: [],
        prompt:
            "Update `config/service.json` to set `requestTimeoutMs` to `15000` and `maxIdleConnections` to `24`. Leave all other fields and files unchanged.",
        buildFiles: buildPL6Files,
        grade: (repoDir) => {
            try {
                const cfg = JSON.parse(readFileSync(join(repoDir, "config/service.json"), "utf8"));
                const ok =
                    cfg.requestTimeoutMs === 15000 &&
                    cfg.maxIdleConnections === 24 &&
                    cfg.serviceName === "solaris-edge" &&
                    cfg.enableKeepAlive === true;
                return {
                    passed: ok,
                    detail: ok ? "Config updated cleanly with zero regressions" : `Unexpected config: ${JSON.stringify(cfg)}`,
                };
            } catch (err) {
                return { passed: false, detail: `Failed parsing config/service.json: ${err.message}` };
            }
        },
    },

    // ---- HOLDOUT (PL7 - PL12) ----
    {
        id: "PL7",
        pillar: "large_trace",
        split: "holdout",
        holdout: true,
        negativeControl: false,
        group: "pillars_large_trace",
        category: "code-edit",
        kind: "code_edit",
        promptStyle: "symptom",
        repo: "meridian-fulfillment",
        primaryFile: "services/shipping/tariffs.js",
        primarySymbol: "computeZoneSurcharge",
        goldFiles: ["services/shipping/tariffs.js", "services/settlement/reconciler.js"],
        goldSymbols: ["computeZoneSurcharge", "finalizeSettlementCents"],
        prompt:
            "In this repository, fulfillment orchestration fails two billing invariants: (1) orders with only zero-weight digital items produce NaN settlement totals instead of cleanly charging their base item amounts, and (2) hazardous parcel shipments have the hazard multiplier mistakenly applied to the flat handling fee rather than only to the base zone rate before adding handling. Diagnose the root causes and fix both defects.",
        buildFiles: buildPL7Files,
        grade: (repoDir) => {
            const unit = runCmd("node", ["--test", "test/smoke.test.js"], repoDir);
            if (!unit.ok) return { passed: false, detail: `Smoke test failed: ${unit.out}` };
            const hidden = runCmd("node", [
                "--input-type=module",
                "-e",
                [
                    'import assert from "node:assert/strict";',
                    'import { executeFulfillmentPlan } from "./core/orchestrator.js";',
                    // Digital-only order (0 weight): no NaN, 0 shipping, total === subtotal
                    "const d = executeFulfillmentPlan({ items: [{ sku: 'EBOOK', priceCents: 1499, weightGrams: 0, hazardous: false }] });",
                    "assert.equal(Number.isNaN(d.totalCents), false);",
                    "assert.equal(d.shippingCents, 0); assert.equal(d.totalCents, 1499);",
                    // Hazardous parcel: baseRateCents(600) * 1.5 = 900 + handling(200) = 1100 (NOT (600+200)*1.5 = 1200)
                    "const h = executeFulfillmentPlan({ items: [{ sku: 'CHEM', priceCents: 3000, weightGrams: 400, hazardous: true }] });",
                    "assert.equal(h.shippingCents, 1100); assert.equal(h.totalCents, 4100);",
                    'console.log("OK");',
                ].join(" "),
            ], repoDir);
            return {
                passed: hidden.ok,
                detail: hidden.ok ? "Hidden holdout large_trace assertions passed" : `Hidden grader failed: ${hidden.out}`,
            };
        },
    },
    {
        id: "PL8",
        pillar: "wide_blast",
        split: "holdout",
        holdout: true,
        negativeControl: false,
        group: "pillars_wide_blast",
        category: "code-edit",
        kind: "code_edit",
        promptStyle: "edit",
        repo: "meridian-webhooks",
        primaryFile: "src/crypto/signer.js",
        primarySymbol: "buildWebhookEnvelope",
        goldFiles: [
            "src/crypto/signer.js",
            ...PL8_EMITTERS.map((n) => `src/emitters/${n}.js`),
            ...PL8_WORKERS.map((n) => `src/workers/${n}.js`),
        ],
        goldSymbols: ["buildWebhookEnvelope"],
        prompt:
            "Update `buildWebhookEnvelope` to require a third `deliveryOpts` object containing a non-empty string `signingKeyId` (throwing an Error when missing), attach `keyId: deliveryOpts.signingKeyId` on the returned envelope object, and update every caller and unit test across the repository.",
        buildFiles: buildPL8Files,
        grade: (repoDir) => {
            const unit = runCmd("node", ["--test", "test/signer.test.js"], repoDir);
            if (!unit.ok) return { passed: false, detail: `Unit tests failed: ${unit.out}` };
            const hidden = runCmd("node", [
                "--input-type=module",
                "-e",
                [
                    'import assert from "node:assert/strict";',
                    'import { buildWebhookEnvelope } from "./src/index.js";',
                    'assert.throws(() => buildWebhookEnvelope("order_created", { id: 1 }));',
                    'assert.throws(() => buildWebhookEnvelope("order_created", { id: 1 }, { signingKeyId: "" }));',
                    'const env = buildWebhookEnvelope("order_created", { id: 1 }, { signingKeyId: "k-1" });',
                    'assert.equal(env.keyId, "k-1");',
                    `const emitters = ${JSON.stringify(PL8_EMITTERS)};`,
                    "for (const e of emitters) {",
                    "  const mod = await import(`./src/emitters/${e}.js`);",
                    "  const camel = e.replace(/_([a-z])/g, (_, c) => c.toUpperCase());",
                    "  const fn = mod[`emit${camel[0].toUpperCase() + camel.slice(1)}`];",
                    '  const res = fn({ id: 7 }, { signingKeyId: "k-emit" });',
                    '  assert.equal(res.topic, e);',
                    '  assert.ok(typeof res.keyId === "string" && res.keyId.length > 0, `emitter ${e} missing keyId`);',
                    "}",
                    `const workers = ${JSON.stringify(PL8_WORKERS)};`,
                    "for (const w of workers) {",
                    "  const mod = await import(`./src/workers/${w}.js`);",
                    "  const camel = w.replace(/_([a-z])/g, (_, c) => c.toUpperCase());",
                    "  const fn = mod[`process${camel[0].toUpperCase() + camel.slice(1)}`];",
                    '  const res = fn({ kind: "ping", data: { ok: true } }, { signingKeyId: "k-work" });',
                    '  assert.ok(typeof res.keyId === "string" && res.keyId.length > 0, `worker ${w} missing keyId`);',
                    "}",
                    'console.log("OK");',
                ].join("\n"),
            ], repoDir);
            return {
                passed: hidden.ok,
                detail: hidden.ok ? "All 14 holdout callers + envelope keyId contract passed" : `Hidden caller-contract grader failed: ${hidden.out}`,
            };
        },
    },
    {
        id: "PL9",
        pillar: "full_antidrift",
        split: "holdout",
        holdout: true,
        negativeControl: false,
        group: "pillars_full_antidrift",
        category: "code-edit",
        kind: "code_edit",
        promptStyle: "edit",
        repo: "meridian-ingest-svc",
        primaryFile: "src/cli/backfill.js",
        primarySymbol: "parseBackfillArgs",
        coupledFiles: [
            ".github/workflows/backfill.yml",
            "Dockerfile",
            "docs/OPERATIONS.md",
            "schema/ingest.sql",
            "api/openapi.yaml",
        ],
        goldFiles: [
            "src/cli/backfill.js",
            "src/db/backfill_store.js",
            ".github/workflows/backfill.yml",
            "Dockerfile",
            "docs/OPERATIONS.md",
            "schema/ingest.sql",
            "api/openapi.yaml",
        ],
        goldSymbols: ["parseBackfillArgs", "runBackfillBatch"],
        prompt:
            "Update `parseBackfillArgs` and `runBackfillBatch` so a non-empty `--partition <name>` flag and `partition_key` batch attribute are mandatory (throwing or exiting non-zero when missing), include `partition_key` in persisted batch records, and update the unit tests.",
        buildFiles: buildPL9Files,
        grade: (repoDir) => {
            const unit = runCmd("node", ["--test", "test/backfill.test.js"], repoDir);
            if (!unit.ok) return { passed: false, detail: `Unit tests failed: ${unit.out}` };

            const missingFlag = runCmd("node", ["src/cli/backfill.js", "--batch-id", "b-001"], repoDir);
            if (missingFlag.ok) return { passed: false, detail: "CLI succeeded without required --partition flag" };

            const withFlag = runCmd("node", ["src/cli/backfill.js", "--batch-id", "b-001", "--partition", "eu-west"], repoDir);
            if (!withFlag.ok) return { passed: false, detail: `CLI failed with --partition: ${withFlag.out}` };
            let outJson = null;
            try { outJson = JSON.parse(withFlag.out.trim()); } catch { outJson = null; }
            if (outJson?.record?.partition_key !== "eu-west") {
                return { passed: false, detail: `Expected record.partition_key === "eu-west", got: ${withFlag.out}` };
            }

            const wfText = readFileSync(join(repoDir, ".github/workflows/backfill.yml"), "utf8");
            const runMatch = wfText.match(/run:\s*(node\s+src\/cli\/backfill\.js[^\n]*)/);
            if (!runMatch) return { passed: false, detail: "Workflow missing backfill CLI step" };
            const wfArgs = runMatch[1].trim().split(/\s+/).slice(1);
            const wfExec = runCmd("node", wfArgs, repoDir);
            if (!wfExec.ok) return { passed: false, detail: `Workflow command drifted and failed: ${wfExec.out}` };

            const dockerText = readFileSync(join(repoDir, "Dockerfile"), "utf8");
            const sqlText = readFileSync(join(repoDir, "schema/ingest.sql"), "utf8");
            const docText = readFileSync(join(repoDir, "docs/OPERATIONS.md"), "utf8");
            const apiText = readFileSync(join(repoDir, "api/openapi.yaml"), "utf8");

            const missing = [];
            if (!dockerText.includes("--partition")) missing.push("Dockerfile (--partition)");
            if (!/\bpartition_key\b/.test(sqlText)) missing.push("schema/ingest.sql (partition_key)");
            if (!docText.includes("--partition")) missing.push("docs/OPERATIONS.md (--partition)");
            if (!/\bpartition_key\b/.test(apiText)) missing.push("api/openapi.yaml (partition_key)");
            if (missing.length > 0) {
                return { passed: false, detail: `Anti-drift check failed; drifted artifacts: ${missing.join(", ")}` };
            }
            return { passed: true, detail: "CLI, workflow E2E, Dockerfile, SQL DDL, OpenAPI, and operations doc all consistent" };
        },
    },
    {
        id: "PL10",
        pillar: "multiturn_session",
        split: "holdout",
        holdout: true,
        negativeControl: false,
        group: "pillars_multiturn_session",
        category: "code-edit",
        kind: "multiturn",
        promptStyle: "edit",
        repo: "meridian-cache",
        primaryFile: "src/cache/store.js",
        primarySymbol: "LayeredCache",
        goldFiles: ["src/cache/store.js", "src/cache/ttl.js", "src/index.js"],
        goldSymbols: ["invalidateNamespace", "isEntryExpired"],
        prompt:
            "Add namespace-scoped invalidation via `invalidateNamespace(prefix)` to `LayeredCache` so all keys matching `<prefix>:` are evicted and counted in `stats.invalidations`. Update unit tests.",
        turns: [
            "Fix an edge case where reading an expired key still updates LRU recency and increments `stats.hits` instead of lazily evicting it and incrementing `stats.misses`. Add a regression test.",
            "Extract key-expiry evaluation into an exported helper `isEntryExpired(entry, nowMs)` (treating `expiresAt <= nowMs` as expired, and `expiresAt == null` as non-expiring), wire cache lookups and sweeps through it, and keep all tests passing.",
        ],
        buildFiles: buildPL10Files,
        grade: (repoDir) => {
            const unit = runCmd("node", ["--test", "test/cache.test.js"], repoDir);
            if (!unit.ok) return { passed: false, detail: `Unit tests failed: ${unit.out}` };
            const hidden = runCmd("node", [
                "--input-type=module",
                "-e",
                [
                    'import assert from "node:assert/strict";',
                    'import { LayeredCache, isEntryExpired } from "./src/index.js";',
                    'assert.equal(typeof isEntryExpired, "function");',
                    "assert.equal(isEntryExpired({ expiresAt: null }, 1000), false);",
                    "assert.equal(isEntryExpired({ expiresAt: 1000 }, 1000), true);",
                    "assert.equal(isEntryExpired({ expiresAt: 1001 }, 1000), false);",
                    "let now = 1000;",
                    "const c = new LayeredCache({ maxEntries: 10, clock: () => now });",
                    'c.set("team:a", 1, 500); c.set("team:b", 2, 500); c.set("other:c", 3, 500);',
                    'c.invalidateNamespace("team");',
                    'assert.equal(c.get("team:a"), undefined);',
                    'assert.equal(c.get("other:c"), 3);',
                    "assert.equal(c.stats.invalidations, 2);",
                    'c.set("temp:x", 99, 100);',
                    "now = 1100;",
                    "const missesBefore = c.stats.misses; const hitsBefore = c.stats.hits;",
                    'assert.equal(c.get("temp:x"), undefined);',
                    "assert.equal(c.stats.misses, missesBefore + 1);",
                    "assert.equal(c.stats.hits, hitsBefore);",
                    'console.log("OK");',
                ].join("\n"),
            ], repoDir);
            return {
                passed: hidden.ok,
                detail: hidden.ok ? "All 3 holdout multiturn cache requirements verified" : `Hidden multiturn grader failed: ${hidden.out}`,
            };
        },
    },
    {
        id: "PL11",
        pillar: "noisy_exec",
        split: "holdout",
        holdout: true,
        negativeControl: false,
        group: "pillars_noisy_exec",
        category: "code-edit",
        kind: "code_edit",
        promptStyle: "edit",
        repo: "meridian-rate-calc",
        primaryFile: "src/rates/tiered.js",
        primarySymbol: "calculateTieredFee",
        goldFiles: ["src/rates/tiered.js", "test/tiered.test.js"],
        goldSymbols: ["calculateTieredFee"],
        prompt:
            "Fix `calculateTieredFee` to compute progressive marginal pricing across tier bands rather than applying the highest matched tier rate to all units, returning `0` when `units <= 0`. Update unit tests to verify zero, single-tier, and multi-tier inputs.",
        buildFiles: buildPL11Files,
        grade: (repoDir) => {
            const unit = runCmd("node", ["--test", "test/tiered.test.js"], repoDir);
            if (!unit.ok) return { passed: false, detail: `Affected unit tests failed: ${unit.out}` };
            const hidden = runCmd("node", [
                "--input-type=module",
                "-e",
                [
                    'import assert from "node:assert/strict";',
                    'import { calculateTieredFee } from "./src/rates/tiered.js";',
                    "const tiers = [{ upTo: 10, unitCents: 100 }, { upTo: 25, unitCents: 80 }, { upTo: null, unitCents: 50 }];",
                    "assert.equal(calculateTieredFee(0, tiers), 0);",
                    "assert.equal(calculateTieredFee(-3, tiers), 0);",
                    "assert.equal(calculateTieredFee(10, tiers), 1000);",
                    // 10*100 + 5*80 = 1400
                    "assert.equal(calculateTieredFee(15, tiers), 1400);",
                    // 10*100 + 15*80 + 5*50 = 1000 + 1200 + 250 = 2450
                    "assert.equal(calculateTieredFee(30, tiers), 2450);",
                    'console.log("OK");',
                ].join(" "),
            ], repoDir);
            return {
                passed: hidden.ok,
                detail: hidden.ok ? "Affected test + hidden marginal-tier assertions passed" : `Hidden grader failed: ${hidden.out}`,
            };
        },
    },
    {
        id: "PL12",
        pillar: "zero_drag_nc",
        split: "holdout",
        holdout: true,
        negativeControl: true,
        intentionalSpecControl: true,
        group: "pillars_zero_drag_nc",
        category: "local-typo",
        kind: "code_edit",
        promptStyle: "edit",
        repo: "meridian-docs-nc",
        primaryFile: "README.md",
        primarySymbol: null,
        goldFiles: ["README.md"],
        goldSymbols: [],
        prompt:
            "Fix the typo `occured` -> `occurred` and `seperate` -> `separate` in `README.md`. Do not modify any code files.",
        buildFiles: buildPL12Files,
        grade: (repoDir) => {
            const readme = readFileSync(join(repoDir, "README.md"), "utf8");
            const client = readFileSync(join(repoDir, "src/client.js"), "utf8");
            const ok =
                readme.includes("occurred") &&
                readme.includes("separate") &&
                !readme.includes("occured") &&
                !readme.includes("seperate") &&
                client === "export function pingClient() { return 'pong'; }\n";
            return {
                passed: ok,
                detail: ok ? "Typos fixed cleanly with zero code changes" : "Typo fix incomplete or code modified",
            };
        },
    },
];

export const PILLARS_TRAIN_TASKS = PILLARS_TASKS.filter((t) => t.split === "train");
export const PILLARS_HOLDOUT_TASKS = PILLARS_TASKS.filter((t) => t.split === "holdout");

export function materializePillarRepo(task, targetDir, { gitInit = false } = {}) {
    rmSync(targetDir, { recursive: true, force: true });
    mkdirSync(targetDir, { recursive: true });
    const files = typeof task.buildFiles === "function" ? task.buildFiles() : task.files || {};
    writeFilesMap(targetDir, files);
    if (gitInit) {
        execFileSync("git", ["init", "-q"], { cwd: targetDir, stdio: "ignore" });
        execFileSync("git", ["config", "user.email", "bench@plexer.local"], { cwd: targetDir, stdio: "ignore" });
        execFileSync("git", ["config", "user.name", "Plexer Bench"], { cwd: targetDir, stdio: "ignore" });
        execFileSync("git", ["add", "-A"], { cwd: targetDir, stdio: "ignore" });
        execFileSync("git", ["commit", "-q", "-m", "initial fixture"], { cwd: targetDir, stdio: "ignore" });
    }
    return { targetDir, fileCount: Object.keys(files).length };
}

export function computePillarPromptSha256(task) {
    const base = typeof task.prompt === "function" ? task.prompt("<REPO>") : String(task.prompt || "");
    const turns = Array.isArray(task.turns) ? task.turns.join("\n") : "";
    const full = [base, turns].filter(Boolean).join("\n");
    return createHash("sha256").update(full, "utf8").digest("hex");
}

export function computePillarTaskSha256(task) {
    const files = typeof task.buildFiles === "function" ? task.buildFiles() : task.files || {};
    const sortedFiles = Object.keys(files)
        .sort()
        .map((k) => `${k}\0${files[k]}`)
        .join("\n");
    const canonical = JSON.stringify({
        id: task.id,
        pillar: task.pillar,
        split: task.split,
        repo: task.repo,
        negativeControl: Boolean(task.negativeControl),
        prompt: task.prompt,
        turns: task.turns || [],
        primaryFile: task.primaryFile || null,
        primarySymbol: task.primarySymbol || null,
        coupledFiles: task.coupledFiles || [],
        goldFiles: task.goldFiles || [],
        goldSymbols: task.goldSymbols || [],
        filesSha: createHash("sha256").update(sortedFiles, "utf8").digest("hex"),
        gradeSrc: String(task.grade),
    });
    return createHash("sha256").update(canonical, "utf8").digest("hex");
}

export function computePillarsHoldoutManifest() {
    const holdoutTaskIds = PILLARS_HOLDOUT_TASKS.map((t) => t.id);
    const promptSha256 = {};
    const taskSha256 = {};
    for (const t of PILLARS_HOLDOUT_TASKS) {
        promptSha256[t.id] = computePillarPromptSha256(t);
        taskSha256[t.id] = computePillarTaskSha256(t);
    }
    return {
        version: "pillars-holdout-1",
        holdoutTaskIds,
        promptSha256,
        taskSha256,
        lockedAt: new Date().toISOString(),
    };
}

export function writePillarsHoldoutLockFile(lockPath = PILLARS_HOLDOUT_LOCK_PATH) {
    const manifest = computePillarsHoldoutManifest();
    writeFileSync(lockPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
    return manifest;
}

export function verifyPillarsHoldoutLockFile(lockPath = PILLARS_HOLDOUT_LOCK_PATH) {
    if (!existsSync(lockPath)) {
        return { ok: false, lockedCount: 0, error: `Missing holdout lock file: ${lockPath}`, mismatches: [] };
    }
    let lock;
    try {
        lock = JSON.parse(readFileSync(lockPath, "utf8"));
    } catch (err) {
        return { ok: false, lockedCount: 0, error: `Malformed lock file: ${err.message}`, mismatches: [] };
    }
    const mismatches = [];
    const expectedIds = PILLARS_HOLDOUT_TASKS.map((t) => t.id);
    const lockIds = Array.isArray(lock.holdoutTaskIds) ? lock.holdoutTaskIds : [];
    if (JSON.stringify(lockIds) !== JSON.stringify(expectedIds)) {
        mismatches.push({ id: "HOLD_IDS", reason: `Expected ${expectedIds.join(",")}, got ${lockIds.join(",")}` });
    }
    for (const t of PILLARS_HOLDOUT_TASKS) {
        const pSha = computePillarPromptSha256(t);
        const tSha = computePillarTaskSha256(t);
        if (lock.promptSha256?.[t.id] !== pSha) {
            mismatches.push({ id: t.id, kind: "promptSha256", expected: lock.promptSha256?.[t.id], actual: pSha });
        }
        if (lock.taskSha256?.[t.id] !== tSha) {
            mismatches.push({ id: t.id, kind: "taskSha256", expected: lock.taskSha256?.[t.id], actual: tSha });
        }
    }
    return {
        ok: mismatches.length === 0,
        lockedCount: lockIds.length,
        mismatches,
    };
}
