import "../helpers/surface-helpers.js";
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { blastRadius } from "../../src/blast/blast.js";
import { textReport } from "../../src/blast/render.js";
import { contextDirFor } from "../../src/context/node-file.js";
import { loadGraphCached } from "../../src/context/graph-store.js";
import { handleAgyPreInvocation } from "../../src/hooks/engine/agy-prompt.js";
import { callTool } from "../../src/mcp/tools.js";
import { readFixture } from "../helpers/fixture.js";
import { makeRepo } from "../helpers/hook-repo.js";

const firstPrompt = (root, prompt) =>
    handleAgyPreInvocation(
        { conversationId: "linked-files", workspacePaths: [root], prompt },
        { captureStdout: true, sessionStore: new Map() },
    );

/** Each case edits `file`; the `linked` files depend on it without calling `symbol` by name. */
const cases = [
    {
        name: "a workflow that runs a subcommand",
        fixture: "workflow-subcommand",
        file: "src/reconcile_runner.js",
        symbol: "executeLedgerCheck",
        linked: [".github/workflows/verify.yml"],
        prompt: "Rename the ledger check subcommand in `executeLedgerCheck` from `audit-ledger` to `verify-ledger`.",
        edit: ['"audit-ledger"', '"verify-ledger"'],
    },
    {
        name: "a workflow that passes flags to a Python script",
        fixture: "workflow-flag",
        file: "scripts/release.py",
        symbol: "parse_release_args",
        linked: [".github/workflows/release.yml"],
        prompt: "Update `parse_release_args` to require a `--channel <name>` flag in addition to `--digest`.",
        edit: [
            '    return {"digest": digest}',
            '    if not channel:\n        raise ValueError("Missing required --channel <name> flag")\n    return {"digest": digest, "channel": channel}',
        ],
    },
    {
        name: "a workflow that reaches the function through a re-export",
        fixture: "workflow-re-export",
        file: "src/pricing.js",
        symbol: "calculateNetTotal",
        linked: [".github/workflows/smoke.yml"],
        prompt: "Update `calculateNetTotal(items, currency)` to require a non-empty `currency` second argument.",
        edit: ["calculateNetTotal(items)", "calculateNetTotal(items, currency)"],
    },
    {
        name: "a package.json script",
        fixture: "package-script",
        file: "src/audit_cli.js",
        symbol: "parseAuditCliArgs",
        linked: ["package.json"],
        prompt: "Update `parseAuditCliArgs` to require a `--env <name>` flag, throwing an Error when omitted.",
        edit: [
            "    return { scope };",
            '    if (!env) throw new Error("Missing required --env <name> flag");\n    return { scope, env };',
        ],
    },
    {
        name: "a pyproject.toml entry point",
        fixture: "python-entry-point",
        file: "src/export_tool.py",
        symbol: "run_export",
        linked: ["pyproject.toml"],
        prompt: "Change `run_export(target_dir, format_name)` so both arguments are required, with no defaults.",
        edit: ['def run_export(target_dir="build", format_name="json"):', "def run_export(target_dir, format_name):"],
    },
    {
        name: "a loader that globs a plugin folder",
        fixture: "plugin-glob",
        file: "src/plugins/tax_plugin.js",
        symbol: "computeTaxAdjustment",
        linked: ["src/loader.js"],
        prompt: "Update `computeTaxAdjustment` and the default export to require a second `opts` parameter with `opts.roundingMode`.",
        edit: ["computeTaxAdjustment(subtotalCents) {", "computeTaxAdjustment(subtotalCents, opts) {"],
    },
    {
        name: "a Python loader that globs a plugin folder",
        fixture: "python-plugins",
        file: "src/plugins/metrics_hook.py",
        symbol: "execute_metrics_hook",
        depth: 2,
        linked: ["src/plugin_loader.py"],
        prompt: "Update `execute_metrics_hook` to require a second `context` argument.",
        edit: ["def execute_metrics_hook(payload):", "def execute_metrics_hook(payload, context):"],
    },
    {
        name: "a page that loads the script",
        fixture: "html-script",
        file: "src/widget.js",
        symbol: "mountWidget",
        linked: ["web/index.html"],
        prompt: "Update `mountWidget(rootEl)` to require a non-empty `rootEl.dataset.locale` value.",
        edit: ["!rootEl.id)", "!rootEl.id || !rootEl.dataset?.locale)"],
    },
    {
        name: "a crate that embeds the source",
        fixture: "rust-include",
        file: "src/alert_tokens.rs",
        symbol: "format_alert_line",
        linked: ["embed_host/src/bundle.rs"],
        prompt: "Update `format_alert_line` and `ALERT_TEMPLATE` to include a `{severity}` placeholder.",
        edit: ['"[ALERT] {msg}"', '"[ALERT:{severity}] {msg}"'],
    },
    {
        name: "the table a repository writes to",
        fixture: "sql-insert",
        file: "src/order_repository.js",
        symbol: "OrderRepository",
        linked: ["schema/orders.sql"],
        prompt: "In `OrderRepository`, add `tax_jurisdiction` as a required column.",
        edit: ['"total_cents"]', '"total_cents", "tax_jurisdiction"]'],
    },
    {
        name: "the GraphQL type a resolver returns",
        fixture: "graphql-type",
        file: "src/dispatch_resolver.js",
        symbol: "DispatchSlotResolver",
        linked: ["api/dispatch.graphql"],
        prompt: "Add a `priorityTier` field to `DispatchSlotResolver`.",
        edit: ['"capacityKg"]', '"capacityKg", "priorityTier"]'],
    },
    {
        name: "a reference page for a command",
        fixture: "docs-reference",
        file: "src/cli.py",
        symbol: "parse_inspect_flags",
        linked: ["docs/cli-reference.md"],
        prompt: "In `parse_inspect_flags`, rename the `--format` flag to `--output`.",
        edit: ['"--format"', '"--output"'],
    },
    {
        name: "the client and spec of a mounted route",
        fixture: "mounted-route",
        file: "services/settlement/src/domain/clawback_input.js",
        symbol: "parseClawbackInput",
        linked: ["clients/web-portal/src/api/disputes_client.js", "specs/services/adjustments.openapi.yaml"],
        prompt: "Update `parseClawbackInput` to require a non-empty `reasonCode` string and return it.",
        edit: [
            "  return { id: cleanId, amountCents };",
            '  const reasonCode = String(body?.reasonCode ?? "").trim();\n  if (!reasonCode) throw new Error("reasonCode is required");\n  return { id: cleanId, amountCents, reasonCode };',
        ],
    },
    {
        name: "the client and proxy of a Python route",
        fixture: "proxied-route",
        file: "services/scheduler/src/domain/window_policy.py",
        symbol: "validate_pause_request",
        linked: ["gateway/nginx.conf", "clients/web-portal/src/api/schedules_client.js"],
        prompt: "Update `validate_pause_request` to require a non-empty `operatorId` string in the request body.",
        edit: ['"reason": reason}', '"reason": reason, "operatorId": body["operatorId"]}'],
    },
    {
        name: "the producer and contract of an event",
        fixture: "event-topic",
        file: "workers/compliance/src/validators/manifest_check.py",
        symbol: "check_manifest_record",
        linked: ["services/fulfillment/src/dispatch/parcel_emitter.js", "infra/alerts/customs-contract.yaml"],
        prompt: "Update `check_manifest_record` to require a non-empty `carrierCode` string field.",
        edit: ['"weightKg": weight_kg}', '"weightKg": weight_kg, "carrierCode": payload["carrierCode"]}'],
    },
    {
        name: "the producer and config of a job queue",
        fixture: "job-queue",
        file: "workers/imaging/src/validators/thumb_job.py",
        symbol: "validate_thumbnail_spec",
        linked: ["services/assets/src/jobs/enqueue_asset.js", "infra/k8s/imaging-worker-config.yaml"],
        prompt: "Update `validate_thumbnail_spec` to require a positive integer `maxWidthPx` field.",
        edit: ['"format": fmt}', '"format": fmt, "maxWidthPx": int(job["maxWidthPx"])}'],
    },
    {
        name: "the migration and view of a column",
        fixture: "sql-migrations",
        file: "services/accounting/src/domain/credit_payload.py",
        symbol: "serialize_credit_note",
        linked: ["migrations/003_credit_memos_columns.sql", "analytics/sql/quarterly_credit_rollups.sql"],
        prompt: "In `serialize_credit_note`, rename the `credit_amount_cents` field to `net_credit_cents`.",
        edit: ['"credit_amount_cents", "issued_at")', '"net_credit_cents", "issued_at")'],
    },
    {
        name: "the migration and seed data of a table",
        fixture: "sql-seed",
        file: "services/freight/src/domain/leg_record.js",
        symbol: "buildLegRecord",
        linked: ["migrations/004_shipment_legs_weight.sql", "scripts/seed_legs.sql"],
        prompt: "In `buildLegRecord`, add a required non-empty `seal_code` string property.",
        edit: ['"gross_grams"]', '"gross_grams", "seal_code"]'],
    },
    {
        name: "the proto message and Python client",
        fixture: "proto-message",
        file: "services/meter/src/domain/sample_rules.js",
        symbol: "validateSampleInput",
        linked: ["contracts/v1/quota_meter.proto", "clients/py-sdk/src/usage_reporter.py"],
        prompt: "Update `validateSampleInput` to require a non-empty `regionTag` string field.",
        edit: [
            "  return { accountId, units };",
            '  if (!sample.regionTag) throw new Error("regionTag is required");\n  return { accountId, units, regionTag: sample.regionTag };',
        ],
    },
    {
        name: "the JSON schema and producer of a payload",
        fixture: "json-schema",
        file: "workers/treasury/src/domain/payout_rules.py",
        symbol: "check_payout_fields",
        linked: ["schemas/payout_event.schema.json", "services/payouts/src/emit_payout.js"],
        prompt: "Update `check_payout_fields` to require a non-empty `settlementRail` string field.",
        edit: ['"amountMinor": amount}', '"amountMinor": amount, "settlementRail": payload["settlementRail"]}'],
    },
    {
        name: "the translations of a message",
        fixture: "translations",
        file: "services/notifications/src/models/statement_vars.js",
        symbol: "buildStatementVars",
        linked: ["en", "es", "fr"].map((locale) => `locales/${locale}/statements.json`),
        prompt: "Update `buildStatementVars` to require a non-empty `dueDate` string field.",
        edit: [
            "  return { total, currency };",
            '  if (!dueDate) throw new Error("dueDate is required");\n  return { total, currency, dueDate };',
        ],
    },
    {
        name: "the image and cron job of a console script",
        fixture: "container-command",
        file: "obsidian/core/sync_args.py",
        symbol: "parse_sync_argv",
        linked: ["deploy/overlays/archiver/Dockerfile", "deploy/k8s/archiver-cronjob.yaml"],
        prompt: "Update `parse_sync_argv` to require a `--bucket <name>` flag in addition to `--mode`.",
        edit: [
            '    return {"mode": mode}',
            '    if "--bucket" not in argv:\n        raise ValueError("--bucket is required")\n    return {"mode": mode, "bucket": argv[argv.index("--bucket") + 1]}',
        ],
    },
    {
        name: "the spec and runbook of a route behind a re-export",
        fixture: "openapi-through-barrel",
        file: "services/licensing/src/core/seat_grant.js",
        symbol: "evaluateSeatGrant",
        linked: ["specs/services/licenses.openapi.yaml", "docs/runbooks/license-audit.md"],
        prompt: "Update `evaluateSeatGrant` to require a non-empty `orgDomain` string on grant requests.",
        edit: [
            "  return { granted: true, planTier, seats };",
            '  if (!req.orgDomain) throw new Error("orgDomain is required");\n  return { granted: true, planTier, seats, orgDomain: req.orgDomain };',
        ],
        todo: { edit: "the runbook is left out once the spec is reported as stale" },
    },
    {
        name: "the deployment files that set a composed variable",
        fixture: "composed-env-name",
        file: "services/gateway/src/runtime/budget_keys.js",
        symbol: "BUDGET_KEY_SUFFIX",
        linked: ["deploy/overlays/gateway/docker-compose.yml", "deploy/charts/gateway/values.yaml"],
        prompt: "Rename `BUDGET_KEY_SUFFIX` from `TIMEOUT_MS` to `DEADLINE_MS`.",
        edit: ['"TIMEOUT_MS"', '"DEADLINE_MS"'],
        todo: Object.fromEntries(
            ["prompt", "edit", "report", "trace"].map((from) => [
                from,
                "names joined from constants in two files are not linked",
            ]),
        ),
    },
];

for (const { name, fixture, file, symbol, linked, prompt, edit, depth = 2, todo = {} } of cases) {
    describe(name, () => {
        const named = (from, title, output) =>
            test(title, { todo: todo[from] }, async (t) => {
                const repo = await makeRepo(t, readFixture(`linked-repos/${fixture}`));
                const text = await output(repo);
                assert.deepEqual(
                    linked.filter((path) => !text.includes(path)),
                    [],
                    text,
                );
            });
        named("prompt", "is in the context of the first prompt", ({ root }) => firstPrompt(root, prompt));
        named("edit", "is in the note after the edit", (repo) => repo.edit(file, ...edit));
        named("report", "is in the blast report", ({ root }) =>
            textReport(
                blastRadius(
                    loadGraphCached(contextDirFor(root)),
                    [{ path: file, status: "M", ranges: [{ start: 1, end: 30 }] }],
                    "working tree",
                    { depth },
                ),
            ),
        );
        named("trace", "is in the callers tool", async ({ root }) => {
            const result = await callTool(root, "plexer_trace_calls", { symbol, direction: "in", depth });
            assert.ok(!result.isError, result.text);
            return result.text;
        });
    });
}

describe("an edit that replaces part of a line is traced to its function", () => {
    const todo = "the edited line is only found when the replaced text is whole lines";
    test("the entry point of a changed Python signature is named", { todo }, async (t) => {
        const repo = await makeRepo(t, readFixture("linked-repos/python-entry-point"));
        assert.match(
            repo.edit("src/export_tool.py", 'target_dir="build", format_name="json"', "target_dir, format_name"),
            /pyproject\.toml/,
        );
    });
    test("a private helper is not taken for the route next to it", { todo }, async (t) => {
        const repo = await makeRepo(t, readFixture("linked-repos/private-helper"));
        assert.equal(
            repo.edit("services/billing/src/routes/invoices.js", ".trim()", '.replace(/\\s+/g, " ").trim()'),
            "",
        );
    });
});

describe("an edit that no other file depends on gets no note", () => {
    const constant = (name, value) => `const ${name} = ${value};\nexport function apply(n) { return n * ${name}; }\n`;
    const price = {
        "src/price.js":
            "export function cost(base) {\n    return base * 2;\n}\nexport function tax(base) {\n    return base;\n}\n",
    };
    const users = Object.fromEntries(
        ["cart", "order", "invoice", "refund"].map((name) => [
            `src/${name}.js`,
            `import { cost } from './price.js';\nexport const ${name} = (sum) => cost(sum);\n`,
        ]),
    );
    for (const [name, files, file, before, after] of [
        ["a private number", { "src/scale.js": constant("SCALE", 100) }, "src/scale.js", "100", "1000"],
        [
            "a private string",
            { "src/notes.js": 'const TAG = "note";\nexport function formatNote(s) { return `[${TAG}] ${s}`; }\n' },
            "src/notes.js",
            '"note"',
            '"memo"',
        ],
        [
            "a private helper beside a route with a client",
            readFixture("linked-repos/private-helper"),
            "services/billing/src/routes/invoices.js",
            '  return String(raw ?? "").trim();',
            '  return String(raw ?? "").replace(/\\s+/g, " ").trim();',
        ],
        [
            "only the code of a function that many files call",
            { ...price, ...users },
            "src/price.js",
            "base * 2",
            "base * 3",
        ],
        [
            "a parameter of a function that no other file calls",
            { ...price, ...users },
            "src/price.js",
            "tax(base)",
            "tax(base, rate = 1)",
        ],
        [
            "a parameter of a function that only a test calls",
            { ...price, "test/price.test.js": "import { tax } from '../src/price.js';\ntax(1);\n" },
            "src/price.js",
            "tax(base)",
            "tax(base, rate = 1)",
        ],
        [
            "a new name for a variable whose old name still works",
            readFixture("linked-repos/env-alias"),
            "services/alerts/src/config/limits.js",
            "env?.ALERT_BURST_LIMIT",
            "env?.ALERT_BURST_CAP ?? env?.ALERT_BURST_LIMIT",
        ],
    ]) {
        test(name, async (t) => assert.equal((await makeRepo(t, files)).edit(file, before, after), ""));
    }

    test("until it changes something that others see", async (t) => {
        const repo = await makeRepo(t, { ...price, ...users });
        assert.match(
            repo.edit("src/price.js", "cost(base)", "cost(base, rate = 1)"),
            /src\/price\.js:cost[\s\S]*src\/cart\.js:L2/,
        );
        assert.equal(repo.edit("src/price.js", "rate = 1", "rate = 2"), "");
    });
});

describe("a prompt that needs no code gets no context", () => {
    const files = {
        "src/tax_calc.js":
            "const ROUND_SCALE = 100;\nexport function applyRegionalTax(cents, bps) {\n    return Math.round((cents * (10000 + bps)) / (100 * ROUND_SCALE));\n}\n",
        "src/currency_fmt.js":
            "export function formatCentsUsd(cents) {\n    return `$${(Math.round(cents) / 100).toFixed(2)}`;\n}\n",
        "src/retry_stub.js": "const LIMIT = 3;\nexport function noopRetry(n) { return Math.min(n, LIMIT); }\n",
    };
    for (const [name, prompt] of [
        [
            "a question about a concept",
            "Without reading or modifying repository files, explain concisely why idempotency keys are required for payment retries across unreliable networks.",
        ],
    ]) {
        test(name, async (t) =>
            assert.equal((await firstPrompt((await makeRepo(t, files)).root, prompt)).trim(), "{}"),
        );
    }
});
