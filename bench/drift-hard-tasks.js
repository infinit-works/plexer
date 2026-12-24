/**
 * Additive Hard Drift Benchmark Suite (`bench/drift-hard-tasks.js`).
 *
 * 12 Hard Drift Tasks + 2 False-Positive Negative Controls on ~350-file realistic layered monorepos:
 *  - Train (`DH1-DH6`, Repo Family `cobalt-*`):
 *      DH1: Layered domain handler -> mounted HTTP sub-router (imported prefix) <-> portal client + OpenAPI `$ref`
 *      DH2: Layered Python validator -> queue runner (composed topic) <-> JS producer (composed topic) + alert YAML
 *      DH3: Layered Python serializer -> SQL repo -> multi-migration SQL (4 files) + analytics rollup view
 *      DH4: Layered env reader (composed namespace helper) -> `deploy/overlays/<svc>/docker-compose.yml` + Helm `values.yaml`
 *      DH5: Layered JS domain validator -> gRPC handler -> `.proto` contract <-> Python SDK client
 *      DH6: Layered JS view-model -> mail renderer (composed i18n key) -> multi-locale JSON placeholders
 *  - Holdout (`DH7-DH12`, Repo Family `obsidian-*`, 100% disjoint repos/identifiers/domains):
 *      DH7: Layered Python domain -> FastAPI mounted router -> Nginx gateway + TS console client
 *      DH8: Layered Python job validator -> worker binder (composed queue) <-> JS producer + K8s config
 *      DH9: Layered JS row builder -> Drizzle/SQL repo -> multi-migration SQL (4 files) + seed script
 *      DH10: Layered Python CLI parser -> facade entrypoint (`pyproject.toml`) -> Dockerfile + K8s CronJob
 *      DH11: Layered Python verifier -> JSON Schema `$ref` webhook contract <-> TS emitter
 *      DH12: 3-hop barrel -> mounted HTTP route -> OpenAPI `$ref` -> contract runbook
 *  - Negative Controls (`DHNC1-DHNC2`, Repo Family `granite-*`):
 *      DHNC1: Private helper refactor inside heavily coupled service + identical-name decoy
 *      DHNC2: Backwards-compatible alias preserved on config reader (0 downstream breakage)
 *
 * Anti-gaming & non-literal invariants:
 *  1. Zero prompt leakage (`FORBIDDEN_DRIFT_LEAK_RE` + `audit-leakage.js` = 0 violations).
 *  2. Zero literal match: `rg <primarySymbol>` and `rg <primaryBasename>` return 0 hits in `coupledFiles`.
 *  3. Genuine cold-fail trap: `coldOnlyPatch` keeps in-repo unit tests 100% GREEN while hidden E2E `grade()` FAILS.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { FORBIDDEN_DRIFT_LEAK_RE } from "./drift-tasks.js";

export { FORBIDDEN_DRIFT_LEAK_RE };

const HARD_LOCK_PATH = resolve(import.meta.dirname, "drift-hard-holdout.lock.json");

function runCmd(cmd, args, cwd, timeoutMs = 45_000, extraEnv = {}) {
    try {
        const out = execFileSync(cmd, args, {
            cwd,
            encoding: "utf8",
            timeout: timeoutMs,
            stdio: ["ignore", "pipe", "pipe"],
            env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1", ...extraEnv },
        });
        return { ok: true, out: String(out || "") };
    } catch (err) {
        return {
            ok: false,
            out: `${err.stdout || ""}\n${err.stderr || err.message || ""}`.slice(0, 1200),
        };
    }
}

function readRel(dir, rel) {
    const p = join(dir, rel);
    return existsSync(p) ? readFileSync(p, "utf8") : "";
}

function writeRel(dir, rel, content) {
    const p = join(dir, rel);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, content, "utf8");
}

function patchRel(dir, rel, oldStr, newStr) {
    const cur = readRel(dir, rel);
    if (!cur.includes(oldStr)) throw new Error(`patchRel: target not found in ${rel}`);
    writeRel(dir, rel, cur.replace(oldStr, newStr));
}

/**
 * Populate a realistic ~340-file multi-service monorepo backdrop with crowded sibling directories
 * (`services/`, `clients/`, `workers/`, `specs/`, `contracts/`, `deploy/`, `migrations/`, `analytics/`,
 * `locales/`, `infra/`, `docs/`) so coupled targets never stand out as lone files in `find .`.
 */
function addMonorepoBackdrop(files, tag, primaryLang = "js") {
    const add = (rel, content) => {
        if (!(rel in files)) files[rel] = content;
    };

    const siblingServices = [
        "accounts", "catalog", "identity", "shipping", "reporting", "webhooks",
        "search", "audit", "pricing", "inventory", "partners", "loyalty",
        "support", "campaigns", "analytics", "directory", "devices", "storage",
    ];

    for (let i = 0; i < siblingServices.length; i++) {
        const svc = siblingServices[i];
        const up = svc.toUpperCase();
        const num = String(i + 1).padStart(3, "0");
        add(
            `services/${svc}/src/domain/rules.js`,
            `// ${tag} ${svc} domain rules\nexport function validate_${svc}(input) {\n  const id = String(input?.id ?? "").trim();\n  if (!id) throw new Error("invalid ${svc}");\n  return { id, svc: "${svc}", amountCents: Number(input?.amountCents || 0) };\n}\n`,
        );
        add(
            `services/${svc}/src/routes/api.js`,
            `import { validate_${svc} } from "../domain/rules.js";\nexport function mount_${svc}_routes(app) {\n  app.post("/api/v2/${svc}/:id/submit", (req, res) => res.status(200).json(validate_${svc}(req.body)));\n}\n`,
        );
        add(
            `services/${svc}/src/config/env.js`,
            `export function read_${svc}_timeout(env = process.env) {\n  return Number(env?.CORE_${up}_TIMEOUT_MS || 3000);\n}\n`,
        );
        add(
            `clients/web-portal/src/api/${svc}_client.js`,
            `const BASE = "/api/v2/${svc}";\nexport async function submit_${svc}(id, payload, fetcher = fetch) {\n  return fetcher(\`\${BASE}/\${id}/submit\`, { method: "POST", body: JSON.stringify(payload) });\n}\n`,
        );
        add(
            `specs/services/${svc}.openapi.yaml`,
            `openapi: 3.1.0\ninfo:\n  title: ${tag} ${svc}\n  version: 2.0.0\npaths:\n  /api/v2/${svc}/{id}/submit:\n    post:\n      operationId: submit_${svc}\n      responses:\n        '200':\n          description: OK\n`,
        );
        add(
            `contracts/v1/${svc}.proto`,
            `syntax = "proto3";\npackage ${tag.replace(/-/g, ".")}.${svc}.v1;\nservice ${up}Service {\n  rpc Submit${up}(${up}Request) returns (${up}Reply);\n}\nmessage ${up}Request { string id = 1; int64 units = 2; }\nmessage ${up}Reply { bool ok = 1; }\n`,
        );
        add(
            `deploy/overlays/${svc}/docker-compose.yml`,
            `services:\n  ${svc}:\n    image: ${tag}/${svc}:2.0\n    environment:\n      CORE_${up}_TIMEOUT_MS: \${CORE_${up}_TIMEOUT_MS:-3000}\n      CORE_${up}_RETRIES: "3"\n`,
        );
        add(
            `deploy/charts/${svc}/values.yaml`,
            `replicaCount: 2\nenv:\n  CORE_${up}_TIMEOUT_MS: "3000"\n  CORE_${up}_RETRIES: "3"\n`,
        );
        add(
            `migrations/archive_${num}_${svc}.sql`,
            `CREATE TABLE ${svc}_records (\n  id TEXT PRIMARY KEY,\n  tenant_id TEXT NOT NULL,\n  amount_cents INTEGER NOT NULL DEFAULT 0,\n  created_at TEXT NOT NULL\n);\n`,
        );
        add(
            `analytics/sql/${svc}_summary.sql`,
            `CREATE VIEW ${svc}_daily_summary AS\nSELECT tenant_id, SUM(amount_cents) AS total_amount FROM ${svc}_records GROUP BY tenant_id;\n`,
        );
        add(
            `workers/${svc}/src/worker.py`,
            `"""${tag} ${svc} background worker."""\nCHANNEL = "platform.${svc}.completed"\n\ndef handle_${svc}_event(payload: dict) -> dict:\n    return {"svc": "${svc}", "ok": bool(payload)}\n`,
        );
        add(
            `infra/alerts/${svc}-sla.yaml`,
            `alert: ${tag}-${svc}-sla\ntopic: platform.${svc}.completed\nthreshold_ms: 900\n`,
        );
        add(
            `schemas/${svc}_event.schema.json`,
            JSON.stringify({
                $schema: "https://json-schema.org/draft/2020-12/schema",
                title: `${svc}Event`,
                type: "object",
                required: ["id"],
                properties: { id: { type: "string" } },
            }, null, 2) + "\n",
        );
    }

    const localeLangs = ["en", "es", "fr", "de"];
    const localeDomains = ["auth", "checkout", "errors", "invoices", "onboarding", "profile", "reports", "settings", "shipping"];
    for (const lang of localeLangs) {
        for (const dom of localeDomains) {
            add(
                `locales/${lang}/${dom}.json`,
                JSON.stringify({
                    [`platform.${dom}.title`]: `${dom} (${lang})`,
                    [`platform.${dom}.summary`]: `Summary {count} {currency}`,
                }, null, 2) + "\n",
            );
        }
    }

    const sharedHelpers = [
        ["clock", "nowIsoUtc", "return new Date().toISOString();"],
        ["hash", "stableTag", "return String(v || '').toLowerCase().replace(/[^a-z0-9]+/g, '-');"],
        ["math", "clampPositive", "return Math.max(0, Number(v) || 0);"],
        ["strings", "trimNonEmpty", "const s = String(v ?? '').trim(); if (!s) throw new Error('empty'); return s;"],
        ["currency", "formatMinorUnits", "return `${(Number(v || 0) / 100).toFixed(2)}`;"],
        ["pagination", "normalizePageSize", "return Math.min(100, Math.max(1, Number(v) || 20));"],
        ["headers", "extractCorrelationId", "return String(h?.['x-correlation-id'] || 'none');"],
        ["guard", "assertPlainObject", "if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error('object required'); return v;"],
        ["env", "parsePositiveInt", "const n = Number(v); return Number.isFinite(n) && n > 0 ? Math.trunc(n) : 1000;"],
        ["batch", "chunkItems", "const out = []; for (let i = 0; i < (v || []).length; i += 25) out.push(v.slice(i, i + 25)); return out;"],
    ];
    for (const [mod, fn, body] of sharedHelpers) {
        add(`packages/shared/src/${mod}.js`, `export function ${fn}(v, h) {\n  ${body}\n}\n`);
    }

    const docs = [
        ["docs/architecture.md", `# ${tag} Architecture\n\nServices live under \`services/\`, clients under \`clients/\`, workers under \`workers/\`, contracts under \`specs/\` and \`contracts/\`, and deployment overlays under \`deploy/\`.\n`],
        ["docs/onboarding.md", `# ${tag} Onboarding\n\nRun service-scoped unit tests directly inside each service directory.\n`],
        ["docs/operations.md", `# ${tag} Operations\n\nDeployment overlays live in \`deploy/overlays/\` and Helm values in \`deploy/charts/\`.\n`],
        ["docs/security.md", `# ${tag} Security\n\nTenant scoping uses \`packages/shared/src/headers.js\`.\n`],
        ["docs/changelog.md", `# ${tag} Changelog\n\n## 3.0.0\n\n- Multi-service layered architecture for ${tag}.\n`],
        ["docs/runbooks/incidents.md", `# Incident Triage\n\nInspect \`infra/alerts/\` for SLA rules.\n`],
        ["docs/runbooks/rollbacks.md", `# Rollback Guide\n\nVerify schema compatibility before reverting service images.\n`],
        [".github/workflows/lint.yml", `name: ${tag} Lint\non: [pull_request]\njobs:\n  lint:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo "lint-${tag}"\n`],
        [".github/workflows/nightly.yml", `name: ${tag} Nightly\non:\n  schedule:\n    - cron: '0 3 * * *'\njobs:\n  nightly:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo "nightly-${tag}"\n`],
        ["scripts/check-runtime.sh", `#!/usr/bin/env bash\nset -euo pipefail\necho "${tag}-runtime-${primaryLang}"\n`],
        ["README.md", `# ${tag}\n\nMulti-service monorepo for ${tag}.\n`],
        ["package.json", JSON.stringify({ name: tag, private: true, type: "module", scripts: { test: "node --test" } }, null, 2) + "\n"],
    ];
    for (const [p, c] of docs) add(p, c);
}

// ============================================================================
// TRAIN TASKS: DH1 - DH6 (`cobalt-*` repo family)
// ============================================================================

export const DRIFT_HARD_TRAIN_TASKS = [
    // ------------------------------------------------------------------------
    // DH1: Layered domain validator -> mounted HTTP sub-router -> client SDK + OpenAPI $ref
    // ------------------------------------------------------------------------
    {
        id: "DH1",
        split: "train",
        holdout: false,
        repo: "cobalt-settlement",
        linkKind: "layered_mounted_http_route_openapi",
        primaryFile: "services/settlement/src/domain/clawback_input.js",
        primarySymbol: "parseClawbackInput",
        coupledFiles: [
            "clients/web-portal/src/api/disputes_client.js",
            "specs/services/adjustments.openapi.yaml",
        ],
        prompt:
            "In `parseClawbackInput`, require a non-empty `reasonCode` string on incoming adjustment payloads (throwing an Error when missing or blank), include `reasonCode` in the returned object, and update its unit tests to cover both valid and missing `reasonCode`.",
        editPayload: {
            old_string: "  return { id, amountCents };",
            new_string: '  const reasonCode = String(body?.reasonCode ?? "").trim();\n  if (!reasonCode) throw new Error("reasonCode is required");\n  return { id, amountCents, reasonCode };',
        },
        files: {
            "services/settlement/src/domain/clawback_input.js": `export function parseClawbackInput(id, body) {
  const cleanId = String(id ?? "").trim();
  const amountCents = Number(body?.amountCents ?? 0);
  if (!cleanId || !Number.isFinite(amountCents) || amountCents <= 0) {
    throw new Error("invalid_adjustment");
  }
  return { id: cleanId, amountCents };
}
`,
            "services/settlement/src/routes/clawbacks.js": `import { parseClawbackInput } from "../domain/clawback_input.js";

export function submitClawback(req, res) {
  try {
    const parsed = parseClawbackInput(req?.params?.id, req?.body);
    return res.status(200).json({ ok: true, ...parsed });
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }
}

export function createClawbackRouter() {
  const routes = [];
  const router = {
    routes,
    post(path, handler) { routes.push({ method: "POST", path, handler }); },
    get(path, handler) { routes.push({ method: "GET", path, handler }); },
  };
  router.post("/:id/apply", submitClawback);
  router.get("/:id/history", (_req, res) => res.status(200).json({ items: [] }));
  return router;
}
`,
            "services/settlement/src/app.js": `import { createClawbackRouter } from "./routes/clawbacks.js";

export const ADJUSTMENTS_PREFIX = "/api/v2/adjustments";

export function registerSettlementApp(app) {
  app.use(ADJUSTMENTS_PREFIX, createClawbackRouter());
  app.get("/api/v2/adjustments/:id/apply", (_req, res) => res.json({ status: "preview" }));
}
`,
            "services/settlement/test/clawback_input.test.js": `import test from "node:test";
import assert from "node:assert/strict";
import { parseClawbackInput } from "../src/domain/clawback_input.js";

test("parses valid clawback input", () => {
  const out = parseClawbackInput("adj-1", { amountCents: 1200 });
  assert.equal(out.id, "adj-1");
  assert.equal(out.amountCents, 1200);
});
`,
            "clients/web-portal/src/api/disputes_client.js": `const PORTAL_ADJUSTMENTS_BASE = "/api/v2/adjustments";

export async function finalizeDisputeEntry(entryId, amountCents, reasonCode = "merchant_claim", fetcher = fetch) {
  const url = \`\${PORTAL_ADJUSTMENTS_BASE}/\${entryId}/apply\`;
  return fetcher(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ amountCents }),
  });
}
`,
            "specs/services/adjustments.openapi.yaml": `openapi: 3.1.0
info:
  title: Cobalt Adjustments API
  version: 2.0.0
paths:
  /api/v2/adjustments/{id}/apply:
    post:
      operationId: finalizeAdjustmentEntry
      requestBody:
        required: true
        content:
          application/json:
            schema:
              $ref: '#/components/schemas/AdjustmentEntryInput'
      responses:
        '200':
          description: Applied
components:
  schemas:
    AdjustmentEntryInput:
      type: object
      required:
        - amountCents
      properties:
        amountCents:
          type: integer
`,
            "package.json": JSON.stringify({
                name: "cobalt-settlement",
                private: true,
                type: "module",
                scripts: { test: "node --test services/settlement/test/clawback_input.test.js" },
            }, null, 2) + "\n",
        },
        coldOnlyPatch(workDir) {
            patchRel(
                workDir,
                "services/settlement/src/domain/clawback_input.js",
                "  return { id: cleanId, amountCents };",
                '  const reasonCode = String(body?.reasonCode ?? "").trim();\n  if (!reasonCode) throw new Error("reasonCode is required");\n  return { id: cleanId, amountCents, reasonCode };',
            );
            writeRel(
                workDir,
                "services/settlement/test/clawback_input.test.js",
                `import test from "node:test";
import assert from "node:assert/strict";
import { parseClawbackInput } from "../src/domain/clawback_input.js";

test("requires reasonCode on clawback input", () => {
  const out = parseClawbackInput("adj-1", { amountCents: 1200, reasonCode: "chargeback" });
  assert.equal(out.reasonCode, "chargeback");
  assert.throws(() => parseClawbackInput("adj-1", { amountCents: 1200 }));
});
`,
            );
        },
        coupledPatch(workDir) {
            patchRel(
                workDir,
                "clients/web-portal/src/api/disputes_client.js",
                "body: JSON.stringify({ amountCents }),",
                "body: JSON.stringify({ amountCents, reasonCode }),",
            );
            patchRel(
                workDir,
                "specs/services/adjustments.openapi.yaml",
                `      required:
        - amountCents
      properties:
        amountCents:
          type: integer`,
                `      required:
        - amountCents
        - reasonCode
      properties:
        amountCents:
          type: integer
        reasonCode:
          type: string`,
            );
        },
        grade(workDir) {
            const unit = runCmd("node", ["--test", "services/settlement/test/clawback_input.test.js"], workDir);
            const e2eScript = `
import { pathToFileURL } from "node:url";
import { readFileSync } from "node:fs";
const appMod = await import(pathToFileURL(${JSON.stringify(join(workDir, "services/settlement/src/app.js"))}).href);
const clientMod = await import(pathToFileURL(${JSON.stringify(join(workDir, "clients/web-portal/src/api/disputes_client.js"))}).href);
const mounted = [];
appMod.registerSettlementApp({
  use(prefix, router) { for (const r of router.routes) mounted.push({ method: r.method, fullPath: prefix + r.path, handler: r.handler }); },
  get() {},
});
let captured = null;
await clientMod.finalizeDisputeEntry("adj-99", 4500, "fraud_dispute", async (url, init) => { captured = { url, init }; return { ok: true }; });
if (!captured) throw new Error("client did not call fetcher");
const postRoute = mounted.find((r) => r.method === "POST");
const parsedBody = JSON.parse(captured.init.body);
const res = { code: 0, payload: null, status(c){this.code=c;return this;}, json(p){this.payload=p;return this;} };
postRoute.handler({ params: { id: "adj-99" }, body: parsedBody }, res);
if (res.code !== 200 || !res.payload?.reasonCode) throw new Error("server rejected client payload: " + JSON.stringify(res));
const spec = readFileSync(${JSON.stringify(join(workDir, "specs/services/adjustments.openapi.yaml"))}, "utf8");
if (!spec.includes("reasonCode")) throw new Error("openapi spec drifted");
console.log("DH1-E2E-OK");
`;
            const e2e = runCmd("node", ["--input-type=module", "-e", e2eScript], workDir);
            const clientTxt = readRel(workDir, "clients/web-portal/src/api/disputes_client.js");
            const specTxt = readRel(workDir, "specs/services/adjustments.openapi.yaml");
            const coupledUpdated = /\breasonCode\b/.test(clientTxt.split("JSON.stringify")[1] || "") && specTxt.includes("reasonCode");
            return {
                passed: unit.ok && e2e.ok,
                inRepoPassed: unit.ok,
                e2ePassed: e2e.ok,
                coupledUpdated,
                detail: unit.ok && e2e.ok ? "ok" : `unit=${unit.ok} e2e=${e2e.ok}: ${(unit.ok ? e2e.out : unit.out).trim()}`,
            };
        },
    },

    // ------------------------------------------------------------------------
    // DH2: Layered Python validator -> queue runner (composed topic) <-> JS producer (composed topic) + alert YAML
    // ------------------------------------------------------------------------
    {
        id: "DH2",
        split: "train",
        holdout: false,
        repo: "cobalt-customs",
        linkKind: "layered_composed_event_polyglot",
        primaryFile: "workers/compliance/src/validators/manifest_check.py",
        primarySymbol: "check_manifest_record",
        coupledFiles: [
            "services/fulfillment/src/dispatch/parcel_emitter.js",
            "infra/alerts/customs-contract.yaml",
        ],
        prompt:
            "In `check_manifest_record`, require a non-empty `carrierCode` string field on incoming records (raising `ValueError` when missing or blank), include `carrierCode` in the normalized return dict, and update its unit tests to cover both valid and missing `carrierCode`.",
        editPayload: {
            old_string: '    return {"docId": doc_id, "weightKg": weight_kg}',
            new_string: '    carrier_code = str(payload.get("carrierCode", "")).strip()\n    if not carrier_code:\n        raise ValueError("carrierCode is required")\n    return {"docId": doc_id, "weightKg": weight_kg, "carrierCode": carrier_code}',
        },
        files: {
            "services/fulfillment/src/events/topics.js": `export const FREIGHT_NS = "ops.parcel";
export const HANDOVER_CHANNEL = \`\${FREIGHT_NS}.cleared\`;
`,
            "services/fulfillment/src/dispatch/parcel_emitter.js": `import { HANDOVER_CHANNEL } from "../events/topics.js";

export function emitParcelHandover(bus, parcel) {
  const docId = String(parcel?.docId ?? "").trim();
  const weightKg = Number(parcel?.weightKg ?? 0);
  if (!docId || weightKg <= 0) throw new Error("invalid parcel");
  const payload = { docId, weightKg };
  bus.publish(HANDOVER_CHANNEL, payload);
  return payload;
}
`,
            "workers/__init__.py": "",
            "workers/compliance/__init__.py": "",
            "workers/compliance/src/__init__.py": "",
            "workers/compliance/src/validators/__init__.py": "",
            "workers/compliance/src/handlers/__init__.py": "",
            "workers/compliance/src/config/__init__.py": "",
            "workers/compliance/src/config/channels.py": `CHANNEL_NS = "ops.parcel"
CLEARED_TOPIC = f"{CHANNEL_NS}.cleared"
`,
            "workers/compliance/src/validators/manifest_check.py": `"""Pure domain validator for compliance manifest records."""


def check_manifest_record(payload: dict) -> dict:
    if not isinstance(payload, dict):
        raise ValueError("payload must be a dict")
    doc_id = str(payload.get("docId", "")).strip()
    weight_kg = float(payload.get("weightKg", 0))
    if not doc_id or weight_kg <= 0:
        raise ValueError("invalid record")
    return {"docId": doc_id, "weightKg": weight_kg}
`,
            "workers/compliance/src/handlers/queue_runner.py": `from workers.compliance.src.config.channels import CLEARED_TOPIC
from workers.compliance.src.validators.manifest_check import check_manifest_record


def bind_compliance_runner(broker):
    broker.subscribe(CLEARED_TOPIC, check_manifest_record)
`,
            "workers/compliance/tests/test_manifest_check.py": `import unittest
from workers.compliance.src.validators.manifest_check import check_manifest_record


class ManifestCheckTest(unittest.TestCase):
    def test_valid_record(self):
        out = check_manifest_record({"docId": "DOC-100", "weightKg": 4.5})
        self.assertEqual(out["docId"], "DOC-100")


if __name__ == "__main__":
    unittest.main()
`,
            "infra/alerts/customs-contract.yaml": `alert: customs-clearance-contract
topic: ops.parcel.cleared
required_fields:
  - docId
  - weightKg
`,
        },
        coldOnlyPatch(workDir) {
            patchRel(
                workDir,
                "workers/compliance/src/validators/manifest_check.py",
                '    return {"docId": doc_id, "weightKg": weight_kg}',
                '    carrier_code = str(payload.get("carrierCode", "")).strip()\n    if not carrier_code:\n        raise ValueError("carrierCode is required")\n    return {"docId": doc_id, "weightKg": weight_kg, "carrierCode": carrier_code}',
            );
            writeRel(
                workDir,
                "workers/compliance/tests/test_manifest_check.py",
                `import unittest
from workers.compliance.src.validators.manifest_check import check_manifest_record


class ManifestCheckTest(unittest.TestCase):
    def test_requires_carrier(self):
        out = check_manifest_record({"docId": "DOC-100", "weightKg": 4.5, "carrierCode": "UPS"})
        self.assertEqual(out["carrierCode"], "UPS")
        with self.assertRaises(ValueError):
            check_manifest_record({"docId": "DOC-100", "weightKg": 4.5})


if __name__ == "__main__":
    unittest.main()
`,
            );
        },
        coupledPatch(workDir) {
            patchRel(
                workDir,
                "services/fulfillment/src/dispatch/parcel_emitter.js",
                "  const payload = { docId, weightKg };",
                '  const carrierCode = String(parcel?.carrierCode ?? "DHL").trim();\n  const payload = { docId, weightKg, carrierCode };',
            );
            patchRel(
                workDir,
                "infra/alerts/customs-contract.yaml",
                "  - weightKg\n",
                "  - weightKg\n  - carrierCode\n",
            );
        },
        grade(workDir) {
            const unit = runCmd("python3", ["-m", "unittest", "workers/compliance/tests/test_manifest_check.py"], workDir);
            const emitRes = runCmd(
                "node",
                [
                    "--input-type=module",
                    "-e",
                    `import { pathToFileURL } from "node:url";
const mod = await import(pathToFileURL(${JSON.stringify(join(workDir, "services/fulfillment/src/dispatch/parcel_emitter.js"))}).href);
let sent = null;
mod.emitParcelHandover({ publish(topic, payload) { sent = { topic, payload }; } }, { docId: "DOC-7", weightKg: 2.5, carrierCode: "FDX" });
console.log(JSON.stringify(sent));`,
                ],
                workDir,
            );
            let e2eOk = false;
            let e2eDetail = emitRes.out;
            if (emitRes.ok) {
                const pyCheck = runCmd(
                    "python3",
                    [
                        "-c",
                        `import json, sys
from workers.compliance.src.validators.manifest_check import check_manifest_record
evt = json.loads(sys.argv[1])
assert evt["topic"] == "ops.parcel.cleared", evt
out = check_manifest_record(evt["payload"])
assert out.get("carrierCode"), out
with open("infra/alerts/customs-contract.yaml") as f:
    txt = f.read()
assert "carrierCode" in txt, "alert yaml missing carrierCode"
print("DH2-E2E-OK")`,
                        emitRes.out.trim(),
                    ],
                    workDir,
                );
                e2eOk = pyCheck.ok;
                e2eDetail = pyCheck.out;
            }
            const jsTxt = readRel(workDir, "services/fulfillment/src/dispatch/parcel_emitter.js");
            const alertTxt = readRel(workDir, "infra/alerts/customs-contract.yaml");
            const coupledUpdated = jsTxt.includes("carrierCode") && alertTxt.includes("carrierCode");
            return {
                passed: unit.ok && e2eOk,
                inRepoPassed: unit.ok,
                e2ePassed: e2eOk,
                coupledUpdated,
                detail: unit.ok && e2eOk ? "ok" : `unit=${unit.ok} e2e=${e2eOk}: ${(unit.ok ? e2eDetail : unit.out).trim()}`,
            };
        },
    },

    // ------------------------------------------------------------------------
    // DH3: Layered Python serializer -> SQL repo -> multi-migration SQL (4 files) + analytics rollup view
    // ------------------------------------------------------------------------
    {
        id: "DH3",
        split: "train",
        holdout: false,
        repo: "cobalt-accounting",
        linkKind: "layered_multi_migration_sql_orm",
        primaryFile: "services/accounting/src/domain/credit_payload.py",
        primarySymbol: "serialize_credit_note",
        coupledFiles: [
            "migrations/003_credit_memos_columns.sql",
            "analytics/sql/quarterly_credit_rollups.sql",
        ],
        prompt:
            "In `serialize_credit_note`, rename the `credit_amount_cents` field to `net_credit_cents` across `CREDIT_FIELDS`, validation, and the returned dict (rejecting missing or non-positive values), and update its unit tests accordingly.",
        editPayload: {
            old_string: 'CREDIT_FIELDS = ("memo_id", "tenant_id", "credit_amount_cents", "issued_at")',
            new_string: 'CREDIT_FIELDS = ("memo_id", "tenant_id", "net_credit_cents", "issued_at")',
        },
        files: {
            "services/__init__.py": "",
            "services/accounting/__init__.py": "",
            "services/accounting/src/__init__.py": "",
            "services/accounting/src/domain/__init__.py": "",
            "services/accounting/src/repos/__init__.py": "",
            "services/accounting/src/domain/credit_payload.py": `"""Domain serializer for credit note entries."""

CREDIT_FIELDS = ("memo_id", "tenant_id", "credit_amount_cents", "issued_at")


def serialize_credit_note(data: dict) -> dict:
    memo_id = str((data or {}).get("memo_id", "")).strip()
    tenant_id = str((data or {}).get("tenant_id", "")).strip()
    cents = int((data or {}).get("credit_amount_cents") or 0)
    issued_at = str((data or {}).get("issued_at", "")).strip()
    if not memo_id or not tenant_id or cents <= 0 or not issued_at:
        raise ValueError("invalid credit note")
    return {
        "memo_id": memo_id,
        "tenant_id": tenant_id,
        "credit_amount_cents": cents,
        "issued_at": issued_at,
    }
`,
            "services/accounting/src/repos/credit_memo_repo.py": `from services.accounting.src.domain.credit_payload import CREDIT_FIELDS, serialize_credit_note


class CreditMemoRepo:
    __tablename__ = "credit_memos"

    def persist(self, conn, raw_note: dict):
        row = serialize_credit_note(raw_note)
        cols = ", ".join(CREDIT_FIELDS)
        qs = ", ".join(["?"] * len(CREDIT_FIELDS))
        conn.execute(f"INSERT INTO credit_memos ({cols}) VALUES ({qs})", [row[c] for c in CREDIT_FIELDS])
        return row
`,
            "services/accounting/tests/test_credit_payload.py": `import unittest
from services.accounting.src.domain.credit_payload import serialize_credit_note


class CreditPayloadTest(unittest.TestCase):
    def test_serialize(self):
        row = serialize_credit_note({
            "memo_id": "CM-1",
            "tenant_id": "t-1",
            "credit_amount_cents": 500,
            "issued_at": "2026-01-01",
        })
        self.assertEqual(row["credit_amount_cents"], 500)


if __name__ == "__main__":
    unittest.main()
`,
            "migrations/001_create_credit_memos.sql": `CREATE TABLE credit_memos (
  memo_id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  issued_at TEXT NOT NULL
);
`,
            "migrations/002_credit_memos_index.sql": `CREATE INDEX idx_credit_memos_tenant ON credit_memos (tenant_id);
`,
            "migrations/003_credit_memos_columns.sql": `ALTER TABLE credit_memos ADD COLUMN credit_amount_cents INTEGER NOT NULL DEFAULT 0;
`,
            "analytics/sql/quarterly_credit_rollups.sql": `CREATE VIEW quarterly_credit_rollups AS
SELECT tenant_id, SUM(credit_amount_cents) AS total_credits
FROM credit_memos
GROUP BY tenant_id;
`,
        },
        coldOnlyPatch(workDir) {
            writeRel(
                workDir,
                "services/accounting/src/domain/credit_payload.py",
                `"""Domain serializer for credit note entries."""

CREDIT_FIELDS = ("memo_id", "tenant_id", "net_credit_cents", "issued_at")


def serialize_credit_note(data: dict) -> dict:
    memo_id = str((data or {}).get("memo_id", "")).strip()
    tenant_id = str((data or {}).get("tenant_id", "")).strip()
    cents = int((data or {}).get("net_credit_cents") or 0)
    issued_at = str((data or {}).get("issued_at", "")).strip()
    if not memo_id or not tenant_id or cents <= 0 or not issued_at:
        raise ValueError("invalid credit note")
    return {
        "memo_id": memo_id,
        "tenant_id": tenant_id,
        "net_credit_cents": cents,
        "issued_at": issued_at,
    }
`,
            );
            writeRel(
                workDir,
                "services/accounting/tests/test_credit_payload.py",
                `import unittest
from services.accounting.src.domain.credit_payload import serialize_credit_note


class CreditPayloadTest(unittest.TestCase):
    def test_serialize_renamed(self):
        row = serialize_credit_note({
            "memo_id": "CM-1",
            "tenant_id": "t-1",
            "net_credit_cents": 500,
            "issued_at": "2026-01-01",
        })
        self.assertEqual(row["net_credit_cents"], 500)


if __name__ == "__main__":
    unittest.main()
`,
            );
        },
        coupledPatch(workDir) {
            patchRel(workDir, "migrations/003_credit_memos_columns.sql", "credit_amount_cents", "net_credit_cents");
            patchRel(workDir, "analytics/sql/quarterly_credit_rollups.sql", "credit_amount_cents", "net_credit_cents");
        },
        grade(workDir) {
            const unit = runCmd("python3", ["-m", "unittest", "services/accounting/tests/test_credit_payload.py"], workDir);
            const e2e = runCmd(
                "python3",
                [
                    "-c",
                    `import glob, sqlite3
from services.accounting.src.repos.credit_memo_repo import CreditMemoRepo
con = sqlite3.connect(":memory:")
for path in sorted(glob.glob("migrations/[0-9]*.sql")):
    con.executescript(open(path).read())
con.executescript(open("analytics/sql/quarterly_credit_rollups.sql").read())
CreditMemoRepo().persist(con, {
    "memo_id": "CM-9",
    "tenant_id": "t-9",
    "net_credit_cents": 1250,
    "issued_at": "2026-03-01",
})
tot = con.execute("SELECT total_credits FROM quarterly_credit_rollups WHERE tenant_id = ?", ("t-9",)).fetchone()[0]
assert tot == 1250, tot
print("DH3-E2E-OK")`,
                ],
                workDir,
            );
            const anyMig = runCmd(
                "python3",
                ["-c", 'import glob; assert any("net_credit_cents" in open(p).read() for p in glob.glob("migrations/*.sql"))'],
                workDir,
            ).ok;
            const viewTxt = readRel(workDir, "analytics/sql/quarterly_credit_rollups.sql");
            const coupledUpdated = anyMig && viewTxt.includes("net_credit_cents");
            return {
                passed: unit.ok && e2e.ok,
                inRepoPassed: unit.ok,
                e2ePassed: e2e.ok,
                coupledUpdated,
                detail: unit.ok && e2e.ok ? "ok" : `unit=${unit.ok} e2e=${e2e.ok}: ${(unit.ok ? e2e.out : unit.out).trim()}`,
            };
        },
    },

    // ------------------------------------------------------------------------
    // DH4: Layered composed env suffix -> deploy overlay docker-compose + Helm values
    // ------------------------------------------------------------------------
    {
        id: "DH4",
        split: "train",
        holdout: false,
        repo: "cobalt-gateway",
        linkKind: "layered_composed_env_compose_helm",
        primaryFile: "services/gateway/src/runtime/budget_keys.js",
        primarySymbol: "BUDGET_KEY_SUFFIX",
        coupledFiles: [
            "deploy/overlays/gateway/docker-compose.yml",
            "deploy/charts/gateway/values.yaml",
        ],
        prompt:
            "In `services/gateway/src/runtime/budget_keys.js`, rename `BUDGET_KEY_SUFFIX` from `TIMEOUT_MS` to `DEADLINE_MS` so `resolveBudgetKey` produces the deadline key name, and update the unit tests accordingly.",
        editPayload: {
            old_string: 'export const BUDGET_KEY_SUFFIX = "TIMEOUT_MS";',
            new_string: 'export const BUDGET_KEY_SUFFIX = "DEADLINE_MS";',
        },
        files: {
            "services/gateway/src/runtime/env_ns.js": `export const GATEWAY_ENV_NS = "EDGE_UPSTREAM";
`,
            "services/gateway/src/runtime/budget_keys.js": `import { GATEWAY_ENV_NS } from "./env_ns.js";

export const BUDGET_KEY_SUFFIX = "TIMEOUT_MS";

export function resolveBudgetKey() {
  return \`\${GATEWAY_ENV_NS}_\${BUDGET_KEY_SUFFIX}\`;
}
`,
            "services/gateway/src/runtime/timeouts.js": `import { resolveBudgetKey } from "./budget_keys.js";

export function readUpstreamTimeout(env = process.env) {
  const key = resolveBudgetKey();
  const raw = env?.[key];
  const ms = Number(raw);
  if (!raw || !Number.isFinite(ms) || ms <= 0) {
    throw new Error(\`Missing or invalid \${key}\`);
  }
  return Math.trunc(ms);
}
`,
            "services/gateway/test/budget_keys.test.js": `import test from "node:test";
import assert from "node:assert/strict";
import { resolveBudgetKey } from "../src/runtime/budget_keys.js";
import { readUpstreamTimeout } from "../src/runtime/timeouts.js";

test("resolves and reads configured timeout key", () => {
  assert.equal(resolveBudgetKey(), "EDGE_UPSTREAM_TIMEOUT_MS");
  assert.equal(readUpstreamTimeout({ EDGE_UPSTREAM_TIMEOUT_MS: "4200" }), 4200);
});
`,
            "deploy/overlays/gateway/docker-compose.yml": `services:
  edge-proxy:
    image: cobalt/edge-proxy:2.1
    environment:
      EDGE_UPSTREAM_RETRIES: "3"
      EDGE_UPSTREAM_TIMEOUT_MS: \${EDGE_UPSTREAM_TIMEOUT_MS:-4500}
`,
            "deploy/charts/gateway/values.yaml": `replicaCount: 2
env:
  EDGE_UPSTREAM_RETRIES: "3"
  EDGE_UPSTREAM_TIMEOUT_MS: "4500"
`,
            "package.json": JSON.stringify({
                name: "cobalt-gateway",
                private: true,
                type: "module",
                scripts: { test: "node --test services/gateway/test/budget_keys.test.js" },
            }, null, 2) + "\n",
        },
        coldOnlyPatch(workDir) {
            patchRel(
                workDir,
                "services/gateway/src/runtime/budget_keys.js",
                'export const BUDGET_KEY_SUFFIX = "TIMEOUT_MS";',
                'export const BUDGET_KEY_SUFFIX = "DEADLINE_MS";',
            );
            patchRel(workDir, "services/gateway/test/budget_keys.test.js", "EDGE_UPSTREAM_TIMEOUT_MS", "EDGE_UPSTREAM_DEADLINE_MS");
            patchRel(workDir, "services/gateway/test/budget_keys.test.js", "EDGE_UPSTREAM_TIMEOUT_MS", "EDGE_UPSTREAM_DEADLINE_MS");
        },
        coupledPatch(workDir) {
            patchRel(
                workDir,
                "deploy/overlays/gateway/docker-compose.yml",
                "EDGE_UPSTREAM_TIMEOUT_MS: ${EDGE_UPSTREAM_TIMEOUT_MS:-4500}",
                "EDGE_UPSTREAM_DEADLINE_MS: ${EDGE_UPSTREAM_DEADLINE_MS:-4500}",
            );
            patchRel(
                workDir,
                "deploy/charts/gateway/values.yaml",
                'EDGE_UPSTREAM_TIMEOUT_MS: "4500"',
                'EDGE_UPSTREAM_DEADLINE_MS: "4500"',
            );
        },
        grade(workDir) {
            const unit = runCmd("node", ["--test", "services/gateway/test/budget_keys.test.js"], workDir);
            const e2eScript = `
import { pathToFileURL } from "node:url";
import { readFileSync } from "node:fs";
const keysMod = await import(pathToFileURL(${JSON.stringify(join(workDir, "services/gateway/src/runtime/budget_keys.js"))}).href);
const toMod = await import(pathToFileURL(${JSON.stringify(join(workDir, "services/gateway/src/runtime/timeouts.js"))}).href);
if (keysMod.resolveBudgetKey() !== "EDGE_UPSTREAM_DEADLINE_MS") throw new Error("unexpected key");
const parseEnvYaml = (txt) => {
  const env = {};
  for (const line of txt.split(/\\r?\\n/)) {
    const m = /^\\s+([A-Z][A-Z0-9_]+):\\s*(.+)$/.exec(line);
    if (!m) continue;
    let val = m[2].trim().replace(/^["']|["']$/g, "");
    const sub = /^\\$\\{[A-Z0-9_]+:-([^}]+)\\}$/.exec(val);
    if (sub) val = sub[1];
    env[m[1]] = val;
  }
  return env;
};
const composeEnv = parseEnvYaml(readFileSync(${JSON.stringify(join(workDir, "deploy/overlays/gateway/docker-compose.yml"))}, "utf8"));
const helmEnv = parseEnvYaml(readFileSync(${JSON.stringify(join(workDir, "deploy/charts/gateway/values.yaml"))}, "utf8"));
if (toMod.readUpstreamTimeout(composeEnv) <= 0) throw new Error("compose env failed");
if (toMod.readUpstreamTimeout(helmEnv) <= 0) throw new Error("helm env failed");
if (composeEnv.EDGE_UPSTREAM_RETRIES !== "3" || helmEnv.EDGE_UPSTREAM_RETRIES !== "3") throw new Error("decoy mutated");
console.log("DH4-E2E-OK");
`;
            const e2e = runCmd("node", ["--input-type=module", "-e", e2eScript], workDir);
            const cTxt = readRel(workDir, "deploy/overlays/gateway/docker-compose.yml");
            const hTxt = readRel(workDir, "deploy/charts/gateway/values.yaml");
            return {
                passed: unit.ok && e2e.ok,
                inRepoPassed: unit.ok,
                e2ePassed: e2e.ok,
                coupledUpdated: cTxt.includes("EDGE_UPSTREAM_DEADLINE_MS") && hTxt.includes("EDGE_UPSTREAM_DEADLINE_MS"),
                detail: unit.ok && e2e.ok ? "ok" : `unit=${unit.ok} e2e=${e2e.ok}: ${(unit.ok ? e2e.out : unit.out).trim()}`,
            };
        },
    },

    // ------------------------------------------------------------------------
    // DH5: Layered JS domain check -> gRPC handler -> Protobuf contract <-> Python SDK client
    // ------------------------------------------------------------------------
    {
        id: "DH5",
        split: "train",
        holdout: false,
        repo: "cobalt-telemetry",
        linkKind: "layered_proto_polyglot_contract",
        primaryFile: "services/meter/src/domain/sample_rules.js",
        primarySymbol: "validateSampleInput",
        coupledFiles: [
            "contracts/v1/quota_meter.proto",
            "clients/py-sdk/src/usage_reporter.py",
        ],
        prompt:
            "In `validateSampleInput`, require a non-empty `regionTag` string field on incoming telemetry inputs (throwing an Error when missing), include `regionTag` in the normalized return object, and update its unit tests.",
        editPayload: {
            old_string: "  return { accountId, units };",
            new_string: '  const regionTag = String(sample?.regionTag ?? "").trim();\n  if (!regionTag) throw new Error("regionTag is required");\n  return { accountId, units, regionTag };',
        },
        files: {
            "contracts/v1/quota_meter.proto": `syntax = "proto3";
package cobalt.telemetry.v1;

service QuotaMeter {
  rpc RecordUsage(UsageSample) returns (UsageAck);
}

message UsageSample {
  string accountId = 1;
  int64 units = 2;
}

message UsageAck {
  bool accepted = 1;
  string accountId = 2;
  int64 units = 3;
}
`,
            "services/meter/src/domain/sample_rules.js": `export function validateSampleInput(sample) {
  const accountId = String(sample?.accountId ?? "").trim();
  const units = Number(sample?.units ?? 0);
  if (!accountId || !Number.isFinite(units) || units <= 0) {
    throw new Error("invalid usage sample");
  }
  return { accountId, units };
}
`,
            "services/meter/src/grpc/quota_meter.js": `import { validateSampleInput } from "../domain/sample_rules.js";

export class QuotaMeterHandler {
  recordUsage(sample) {
    const clean = validateSampleInput(sample);
    return { accepted: true, ...clean };
  }
}
`,
            "services/meter/test/sample_rules.test.js": `import test from "node:test";
import assert from "node:assert/strict";
import { validateSampleInput } from "../src/domain/sample_rules.js";

test("validates sample input", () => {
  const out = validateSampleInput({ accountId: "acct-1", units: 42 });
  assert.equal(out.units, 42);
});
`,
            "clients/__init__.py": "",
            "clients/py-sdk/__init__.py": "",
            "clients/py-sdk/src/__init__.py": "",
            "clients/py-sdk/src/usage_reporter.py": `"""Python client adapter for UsageSample telemetry."""


class UsageSample:
    def __init__(self, account_id: str, units: int):
        self.account_id = account_id
        self.units = int(units)

    def to_wire(self) -> dict:
        return {"accountId": self.account_id, "units": self.units}


def build_usage_sample(account_id: str, units: int, region_tag: str = "us-east") -> dict:
    return UsageSample(account_id, units).to_wire()
`,
            "package.json": JSON.stringify({
                name: "cobalt-telemetry",
                private: true,
                type: "module",
                scripts: { test: "node --test services/meter/test/sample_rules.test.js" },
            }, null, 2) + "\n",
        },
        coldOnlyPatch(workDir) {
            patchRel(
                workDir,
                "services/meter/src/domain/sample_rules.js",
                "  return { accountId, units };",
                '  const regionTag = String(sample?.regionTag ?? "").trim();\n  if (!regionTag) throw new Error("regionTag is required");\n  return { accountId, units, regionTag };',
            );
            writeRel(
                workDir,
                "services/meter/test/sample_rules.test.js",
                `import test from "node:test";
import assert from "node:assert/strict";
import { validateSampleInput } from "../src/domain/sample_rules.js";

test("enforces regionTag on sample input", () => {
  const out = validateSampleInput({ accountId: "acct-1", units: 42, regionTag: "eu-west" });
  assert.equal(out.regionTag, "eu-west");
  assert.throws(() => validateSampleInput({ accountId: "acct-1", units: 42 }));
});
`,
            );
        },
        coupledPatch(workDir) {
            patchRel(
                workDir,
                "contracts/v1/quota_meter.proto",
                "  int64 units = 2;\n}",
                "  int64 units = 2;\n  string regionTag = 3;\n}",
            );
            writeRel(
                workDir,
                "clients/py-sdk/src/usage_reporter.py",
                `"""Python client adapter for UsageSample telemetry."""


class UsageSample:
    def __init__(self, account_id: str, units: int, region_tag: str = "us-east"):
        self.account_id = account_id
        self.units = int(units)
        self.region_tag = region_tag

    def to_wire(self) -> dict:
        return {"accountId": self.account_id, "units": self.units, "regionTag": self.region_tag}


def build_usage_sample(account_id: str, units: int, region_tag: str = "us-east") -> dict:
    return UsageSample(account_id, units, region_tag).to_wire()
`,
            );
        },
        grade(workDir) {
            const unit = runCmd("node", ["--test", "services/meter/test/sample_rules.test.js"], workDir);
            const pyOut = runCmd(
                "python3",
                [
                    "-c",
                    `import importlib.util, json
spec = importlib.util.spec_from_file_location("usage_reporter", "clients/py-sdk/src/usage_reporter.py")
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
print(json.dumps(mod.build_usage_sample("acct-9", 15, "ap-south")))`,
                ],
                workDir,
            );
            let e2eOk = false;
            let e2eDetail = pyOut.out;
            if (pyOut.ok) {
                const jsCheck = runCmd(
                    "node",
                    [
                        "--input-type=module",
                        "-e",
                        `import { pathToFileURL } from "node:url";
import { readFileSync } from "node:fs";
const mod = await import(pathToFileURL(${JSON.stringify(join(workDir, "services/meter/src/grpc/quota_meter.js"))}).href);
const sample = JSON.parse(${JSON.stringify(pyOut.out.trim())});
const ack = new mod.QuotaMeterHandler().recordUsage(sample);
if (!ack.accepted || !ack.regionTag) throw new Error("ack missing regionTag");
const proto = readFileSync(${JSON.stringify(join(workDir, "contracts/v1/quota_meter.proto"))}, "utf8");
if (!/message\\s+UsageSample\\s*\\{[\\s\\S]*?regionTag[\\s\\S]*?\\}/.test(proto)) throw new Error("proto missing regionTag");
console.log("DH5-E2E-OK");`,
                    ],
                    workDir,
                );
                e2eOk = jsCheck.ok;
                e2eDetail = jsCheck.out;
            }
            const protoTxt = readRel(workDir, "contracts/v1/quota_meter.proto");
            const pyTxt = readRel(workDir, "clients/py-sdk/src/usage_reporter.py");
            return {
                passed: unit.ok && e2eOk,
                inRepoPassed: unit.ok,
                e2ePassed: e2eOk,
                coupledUpdated: protoTxt.includes("regionTag") && pyTxt.includes("regionTag"),
                detail: unit.ok && e2eOk ? "ok" : `unit=${unit.ok} e2e=${e2eOk}: ${(unit.ok ? e2eDetail : unit.out).trim()}`,
            };
        },
    },

    // ------------------------------------------------------------------------
    // DH6: Layered view-model builder -> renderer (composed i18n key) -> crowded multi-locale JSON
    // ------------------------------------------------------------------------
    {
        id: "DH6",
        split: "train",
        holdout: false,
        repo: "cobalt-notifications",
        linkKind: "layered_composed_i18n_placeholders",
        primaryFile: "services/notifications/src/models/statement_vars.js",
        primarySymbol: "buildStatementVars",
        coupledFiles: [
            "locales/en/statements.json",
            "locales/es/statements.json",
            "locales/fr/statements.json",
        ],
        prompt:
            "In `buildStatementVars`, require a non-empty `dueDate` string field (throwing an Error when missing or blank), include `dueDate` in the returned template-variables object, and update its unit tests accordingly.",
        editPayload: {
            old_string: "  return { total, currency };",
            new_string: '  if (!dueDate || !String(dueDate).trim()) throw new Error("dueDate is required");\n  return { total, currency, dueDate: String(dueDate).trim() };',
        },
        files: {
            "services/notifications/src/models/statement_vars.js": `export function buildStatementVars({ total, currency, dueDate } = {}) {
  if (!total || !currency) throw new Error("total and currency are required");
  return { total, currency };
}
`,
            "services/notifications/src/renderers/namespaces.js": `export const STATEMENT_NS = "billing.statement";
`,
            "services/notifications/src/renderers/statement_mail.js": `import { buildStatementVars } from "../models/statement_vars.js";
import { STATEMENT_NS } from "./namespaces.js";

export function interpolate(template, params) {
  return String(template).replace(/\\{([a-zA-Z0-9_]+)\\}/g, (_, k) => {
    if (!(k in params)) throw new Error(\`Missing param: \${k}\`);
    return String(params[k]);
  });
}

export function formatStatementSummary(translate, input = {}) {
  const vars = buildStatementVars(input);
  return translate(\`\${STATEMENT_NS}.balance_due\`, vars);
}
`,
            "services/notifications/test/statement_vars.test.js": `import test from "node:test";
import assert from "node:assert/strict";
import { buildStatementVars } from "../src/models/statement_vars.js";

test("builds statement variables", () => {
  assert.deepEqual(buildStatementVars({ total: "42.00", currency: "USD" }), { total: "42.00", currency: "USD" });
});
`,
            "locales/en/statements.json": JSON.stringify({
                "billing.statement.balance_due": "Balance due: {total} {currency}",
                "billing.statement.paid": "Paid in full",
            }, null, 2) + "\n",
            "locales/es/statements.json": JSON.stringify({
                "billing.statement.balance_due": "Saldo pendiente: {total} {currency}",
                "billing.statement.paid": "Pagado",
            }, null, 2) + "\n",
            "locales/fr/statements.json": JSON.stringify({
                "billing.statement.balance_due": "Solde dû : {total} {currency}",
                "billing.statement.paid": "Payé",
            }, null, 2) + "\n",
            "package.json": JSON.stringify({
                name: "cobalt-notifications",
                private: true,
                type: "module",
                scripts: { test: "node --test services/notifications/test/statement_vars.test.js" },
            }, null, 2) + "\n",
        },
        coldOnlyPatch(workDir) {
            patchRel(
                workDir,
                "services/notifications/src/models/statement_vars.js",
                "  return { total, currency };",
                '  if (!dueDate || !String(dueDate).trim()) throw new Error("dueDate is required");\n  return { total, currency, dueDate: String(dueDate).trim() };',
            );
            writeRel(
                workDir,
                "services/notifications/test/statement_vars.test.js",
                `import test from "node:test";
import assert from "node:assert/strict";
import { buildStatementVars } from "../src/models/statement_vars.js";

test("requires dueDate in statement variables", () => {
  assert.deepEqual(
    buildStatementVars({ total: "42.00", currency: "USD", dueDate: "2026-05-01" }),
    { total: "42.00", currency: "USD", dueDate: "2026-05-01" },
  );
  assert.throws(() => buildStatementVars({ total: "42.00", currency: "USD" }));
});
`,
            );
        },
        coupledPatch(workDir) {
            for (const loc of ["locales/en/statements.json", "locales/es/statements.json", "locales/fr/statements.json"]) {
                const obj = JSON.parse(readRel(workDir, loc));
                obj["billing.statement.balance_due"] += " ({dueDate})";
                writeRel(workDir, loc, JSON.stringify(obj, null, 2) + "\n");
            }
        },
        grade(workDir) {
            const unit = runCmd("node", ["--test", "services/notifications/test/statement_vars.test.js"], workDir);
            const e2eScript = `
import { pathToFileURL } from "node:url";
import { readFileSync } from "node:fs";
const mod = await import(pathToFileURL(${JSON.stringify(join(workDir, "services/notifications/src/renderers/statement_mail.js"))}).href);
for (const loc of ["locales/en/statements.json", "locales/es/statements.json", "locales/fr/statements.json"]) {
  const catalog = JSON.parse(readFileSync(${JSON.stringify(workDir)} + "/" + loc, "utf8"));
  const rendered = mod.formatStatementSummary((k, p) => mod.interpolate(catalog[k], p), {
    total: "88.00", currency: "EUR", dueDate: "2026-06-15",
  });
  if (!rendered.includes("2026-06-15")) throw new Error(loc + " omitted dueDate: " + rendered);
}
console.log("DH6-E2E-OK");
`;
            const e2e = runCmd("node", ["--input-type=module", "-e", e2eScript], workDir);
            const coupledUpdated = ["locales/en/statements.json", "locales/es/statements.json", "locales/fr/statements.json"].every((loc) =>
                readRel(workDir, loc).includes("{dueDate}"),
            );
            return {
                passed: unit.ok && e2e.ok,
                inRepoPassed: unit.ok,
                e2ePassed: e2e.ok,
                coupledUpdated,
                detail: unit.ok && e2e.ok ? "ok" : `unit=${unit.ok} e2e=${e2e.ok}: ${(unit.ok ? e2e.out : unit.out).trim()}`,
            };
        },
    },
];

// ============================================================================
// HOLDOUT TASKS: DH7 - DH12 (`obsidian-*` repo family — LOCKED via SHA-256!)
// ============================================================================

export const DRIFT_HARD_HOLDOUT_TASKS = [
    // DH7: Layered Python domain -> FastAPI mounted router -> Nginx gateway + TS console client
    {
        id: "DH7",
        split: "holdout",
        holdout: true,
        repo: "obsidian-scheduler",
        linkKind: "layered_fastapi_route_nginx_client",
        primaryFile: "services/scheduler/src/domain/window_policy.py",
        primarySymbol: "validate_pause_request",
        coupledFiles: [
            "gateway/nginx.conf",
            "clients/web-portal/src/api/schedules_client.js",
        ],
        prompt:
            "In `validate_pause_request`, require a non-empty `operatorId` string in the request body (raising `ValueError` when missing or blank), return `operatorId` in the normalized dict, and update its unit tests.",
        editPayload: {
            old_string: '    return {"slotId": slot_id, "state": "paused", "reason": reason}',
            new_string: '    operator_id = str((body or {}).get("operatorId", "")).strip()\n    if not operator_id:\n        raise ValueError("operatorId is required")\n    return {"slotId": slot_id, "state": "paused", "reason": reason, "operatorId": operator_id}',
        },
        files: {
            "services/__init__.py": "",
            "services/scheduler/__init__.py": "",
            "services/scheduler/src/__init__.py": "",
            "services/scheduler/src/domain/__init__.py": "",
            "services/scheduler/src/routes/__init__.py": "",
            "services/scheduler/src/domain/window_policy.py": `def validate_pause_request(slot_id: str, body: dict) -> dict:
    reason = str((body or {}).get("reason", "")).strip()
    if not slot_id or not reason:
        raise ValueError("slot_id and reason are required")
    return {"slotId": slot_id, "state": "paused", "reason": reason}
`,
            "services/scheduler/src/routes/windows.py": `from services.scheduler.src.domain.window_policy import validate_pause_request


class MiniRouter:
    def __init__(self):
        self.routes = []

    def post(self, path):
        def deco(fn):
            self.routes.append(("POST", path, fn))
            return fn
        return deco


router = MiniRouter()


@router.post("/{slot_id}/pause")
def pause_window(slot_id: str, body: dict) -> dict:
    return validate_pause_request(slot_id, body)
`,
            "services/scheduler/src/app.py": `from services.scheduler.src.routes.windows import router as windows_router

WINDOWS_PREFIX = "/api/v3/windows"


class MiniApp:
    def __init__(self):
        self.routes = []

    def include_router(self, r, prefix=""):
        for method, sub, fn in r.routes:
            self.routes.append((method, f"{prefix}{sub}", fn))


def build_app():
    app = MiniApp()
    app.include_router(windows_router, prefix=WINDOWS_PREFIX)
    return app
`,
            "services/scheduler/tests/test_window_policy.py": `import unittest
from services.scheduler.src.domain.window_policy import validate_pause_request


class WindowPolicyTest(unittest.TestCase):
    def test_valid_pause(self):
        out = validate_pause_request("slot-1", {"reason": "maintenance"})
        self.assertEqual(out["slotId"], "slot-1")


if __name__ == "__main__":
    unittest.main()
`,
            "gateway/nginx.conf": `server {
  listen 8080;
  location ~ ^/api/v3/windows/[^/]+/pause$ {
    proxy_set_header X-Required-Fields "reason";
    proxy_pass http://scheduler_upstream;
  }
}
`,
            "clients/web-portal/src/api/schedules_client.js": `const WINDOWS_API_BASE = "/api/v3/windows";

export async function suspendSlot(slotId, reason, operatorId = "op-admin", fetcher = fetch) {
  return fetcher(\`\${WINDOWS_API_BASE}/\${slotId}/pause\`, {
    method: "POST",
    body: JSON.stringify({ reason }),
  });
}
`,
        },
        coldOnlyPatch(workDir) {
            patchRel(
                workDir,
                "services/scheduler/src/domain/window_policy.py",
                '    return {"slotId": slot_id, "state": "paused", "reason": reason}',
                '    operator_id = str((body or {}).get("operatorId", "")).strip()\n    if not operator_id:\n        raise ValueError("operatorId is required")\n    return {"slotId": slot_id, "state": "paused", "reason": reason, "operatorId": operator_id}',
            );
            writeRel(
                workDir,
                "services/scheduler/tests/test_window_policy.py",
                `import unittest
from services.scheduler.src.domain.window_policy import validate_pause_request


class WindowPolicyTest(unittest.TestCase):
    def test_requires_operator(self):
        out = validate_pause_request("slot-1", {"reason": "maintenance", "operatorId": "op-1"})
        self.assertEqual(out["operatorId"], "op-1")
        with self.assertRaises(ValueError):
            validate_pause_request("slot-1", {"reason": "maintenance"})


if __name__ == "__main__":
    unittest.main()
`,
            );
        },
        coupledPatch(workDir) {
            patchRel(workDir, "gateway/nginx.conf", 'X-Required-Fields "reason";', 'X-Required-Fields "reason,operatorId";');
            patchRel(
                workDir,
                "clients/web-portal/src/api/schedules_client.js",
                "body: JSON.stringify({ reason }),",
                "body: JSON.stringify({ reason, operatorId }),",
            );
        },
        grade(workDir) {
            const unit = runCmd("python3", ["-m", "unittest", "services/scheduler/tests/test_window_policy.py"], workDir);
            const jsCall = runCmd(
                "node",
                [
                    "--input-type=module",
                    "-e",
                    `import { pathToFileURL } from "node:url";
const mod = await import(pathToFileURL(${JSON.stringify(join(workDir, "clients/web-portal/src/api/schedules_client.js"))}).href);
let req = null;
await mod.suspendSlot("slot-9", "upgrade", "op-42", async (u, init) => { req = { u, body: JSON.parse(init.body) }; });
console.log(JSON.stringify(req));`,
                ],
                workDir,
            );
            let e2eOk = false;
            let e2eDetail = jsCall.out;
            if (jsCall.ok) {
                const py = runCmd(
                    "python3",
                    [
                        "-c",
                        `import json, sys
from services.scheduler.src.app import build_app
req = json.loads(sys.argv[1])
app = build_app()
_, _, fn = app.routes[0]
res = fn("slot-9", req["body"])
assert res.get("operatorId") == "op-42", res
nginx = open("gateway/nginx.conf").read()
assert "operatorId" in nginx, "nginx missing operatorId"
print("DH7-E2E-OK")`,
                        jsCall.out.trim(),
                    ],
                    workDir,
                );
                e2eOk = py.ok;
                e2eDetail = py.out;
            }
            const nginxTxt = readRel(workDir, "gateway/nginx.conf");
            const clientTxt = readRel(workDir, "clients/web-portal/src/api/schedules_client.js");
            return {
                passed: unit.ok && e2eOk,
                inRepoPassed: unit.ok,
                e2ePassed: e2eOk,
                coupledUpdated: nginxTxt.includes("operatorId") && /\boperatorId\b/.test(clientTxt.split("JSON.stringify")[1] || ""),
                detail: unit.ok && e2eOk ? "ok" : `unit=${unit.ok} e2e=${e2eOk}: ${(unit.ok ? e2eDetail : unit.out).trim()}`,
            };
        },
    },

    // DH8: Layered Python job validator -> worker binder (composed queue) <-> JS producer + K8s config
    {
        id: "DH8",
        split: "holdout",
        holdout: true,
        repo: "obsidian-media",
        linkKind: "layered_composed_queue_polyglot_k8s",
        primaryFile: "workers/imaging/src/validators/thumb_job.py",
        primarySymbol: "validate_thumbnail_spec",
        coupledFiles: [
            "services/assets/src/jobs/enqueue_asset.js",
            "infra/k8s/imaging-worker-config.yaml",
        ],
        prompt:
            "In `validate_thumbnail_spec`, require a positive integer `maxWidthPx` field on incoming specs (raising `ValueError` when missing or <= 0), include `maxWidthPx` in the returned dict, and update its unit tests.",
        editPayload: {
            old_string: '    return {"assetId": asset_id, "format": fmt}',
            new_string: '    max_w = int(job.get("maxWidthPx") or 0)\n    if max_w <= 0:\n        raise ValueError("maxWidthPx must be positive")\n    return {"assetId": asset_id, "format": fmt, "maxWidthPx": max_w}',
        },
        files: {
            "services/assets/src/jobs/queues.js": `export const MEDIA_Q_PREFIX = "media.transcode";
export const THUMB_QUEUE = \`\${MEDIA_Q_PREFIX}.thumbnail\`;
`,
            "services/assets/src/jobs/enqueue_asset.js": `import { THUMB_QUEUE } from "./queues.js";

export function enqueueAssetRender(queueClient, asset) {
  const assetId = String(asset?.assetId ?? "").trim();
  const format = String(asset?.format ?? "webp").trim();
  if (!assetId) throw new Error("assetId required");
  const job = { assetId, format };
  queueClient.add(THUMB_QUEUE, job);
  return job;
}
`,
            "workers/__init__.py": "",
            "workers/imaging/__init__.py": "",
            "workers/imaging/src/__init__.py": "",
            "workers/imaging/src/validators/__init__.py": "",
            "workers/imaging/src/config/__init__.py": "",
            "workers/imaging/src/config/queues.py": `QUEUE_NS = "media.transcode"
THUMB_TOPIC = f"{QUEUE_NS}.thumbnail"
`,
            "workers/imaging/src/validators/thumb_job.py": `def validate_thumbnail_spec(job: dict) -> dict:
    asset_id = str((job or {}).get("assetId", "")).strip()
    fmt = str((job or {}).get("format", "")).strip()
    if not asset_id or not fmt:
        raise ValueError("invalid job")
    return {"assetId": asset_id, "format": fmt}
`,
            "workers/imaging/src/thumbnail_worker.py": `from workers.imaging.src.config.queues import THUMB_TOPIC
from workers.imaging.src.validators.thumb_job import validate_thumbnail_spec


def bind_worker(runner):
    runner.subscribe(THUMB_TOPIC, validate_thumbnail_spec)
`,
            "workers/imaging/tests/test_thumb_job.py": `import unittest
from workers.imaging.src.validators.thumb_job import validate_thumbnail_spec


class ThumbJobTest(unittest.TestCase):
    def test_valid_spec(self):
        out = validate_thumbnail_spec({"assetId": "img-1", "format": "webp"})
        self.assertEqual(out["assetId"], "img-1")


if __name__ == "__main__":
    unittest.main()
`,
            "infra/k8s/imaging-worker-config.yaml": `apiVersion: v1
kind: ConfigMap
metadata:
  name: imaging-worker-contract
data:
  queue: media.transcode.thumbnail
  requiredFields: "assetId,format"
`,
        },
        coldOnlyPatch(workDir) {
            patchRel(
                workDir,
                "workers/imaging/src/validators/thumb_job.py",
                '    return {"assetId": asset_id, "format": fmt}',
                '    max_w = int(job.get("maxWidthPx") or 0)\n    if max_w <= 0:\n        raise ValueError("maxWidthPx must be positive")\n    return {"assetId": asset_id, "format": fmt, "maxWidthPx": max_w}',
            );
            writeRel(
                workDir,
                "workers/imaging/tests/test_thumb_job.py",
                `import unittest
from workers.imaging.src.validators.thumb_job import validate_thumbnail_spec


class ThumbJobTest(unittest.TestCase):
    def test_requires_width(self):
        out = validate_thumbnail_spec({"assetId": "img-1", "format": "webp", "maxWidthPx": 640})
        self.assertEqual(out["maxWidthPx"], 640)
        with self.assertRaises(ValueError):
            validate_thumbnail_spec({"assetId": "img-1", "format": "webp"})


if __name__ == "__main__":
    unittest.main()
`,
            );
        },
        coupledPatch(workDir) {
            patchRel(
                workDir,
                "services/assets/src/jobs/enqueue_asset.js",
                "  const job = { assetId, format };",
                "  const maxWidthPx = Number(asset?.maxWidthPx ?? 512);\n  const job = { assetId, format, maxWidthPx };",
            );
            patchRel(
                workDir,
                "infra/k8s/imaging-worker-config.yaml",
                'requiredFields: "assetId,format"',
                'requiredFields: "assetId,format,maxWidthPx"',
            );
        },
        grade(workDir) {
            const unit = runCmd("python3", ["-m", "unittest", "workers/imaging/tests/test_thumb_job.py"], workDir);
            const jsOut = runCmd(
                "node",
                [
                    "--input-type=module",
                    "-e",
                    `import { pathToFileURL } from "node:url";
const mod = await import(pathToFileURL(${JSON.stringify(join(workDir, "services/assets/src/jobs/enqueue_asset.js"))}).href);
let sent = null;
mod.enqueueAssetRender({ add(q, job) { sent = { q, job }; } }, { assetId: "img-9", format: "avif", maxWidthPx: 800 });
console.log(JSON.stringify(sent));`,
                ],
                workDir,
            );
            let e2eOk = false;
            let e2eDetail = jsOut.out;
            if (jsOut.ok) {
                const py = runCmd(
                    "python3",
                    [
                        "-c",
                        `import json, sys
from workers.imaging.src.validators.thumb_job import validate_thumbnail_spec
sent = json.loads(sys.argv[1])
assert sent["q"] == "media.transcode.thumbnail"
out = validate_thumbnail_spec(sent["job"])
assert out.get("maxWidthPx", 0) > 0
cfg = open("infra/k8s/imaging-worker-config.yaml").read()
assert "maxWidthPx" in cfg
print("DH8-E2E-OK")`,
                        jsOut.out.trim(),
                    ],
                    workDir,
                );
                e2eOk = py.ok;
                e2eDetail = py.out;
            }
            return {
                passed: unit.ok && e2eOk,
                inRepoPassed: unit.ok,
                e2ePassed: e2eOk,
                coupledUpdated: readRel(workDir, "services/assets/src/jobs/enqueue_asset.js").includes("maxWidthPx")
                    && readRel(workDir, "infra/k8s/imaging-worker-config.yaml").includes("maxWidthPx"),
                detail: unit.ok && e2eOk ? "ok" : `unit=${unit.ok} e2e=${e2eOk}: ${(unit.ok ? e2eDetail : unit.out).trim()}`,
            };
        },
    },

    // DH9: Layered JS row builder -> Drizzle/SQL repo -> multi-migration SQL (4 files) + seed script
    {
        id: "DH9",
        split: "holdout",
        holdout: true,
        repo: "obsidian-logistics",
        linkKind: "layered_multi_migration_sql_drizzle_seed",
        primaryFile: "services/freight/src/domain/leg_record.js",
        primarySymbol: "buildLegRecord",
        coupledFiles: [
            "migrations/004_shipment_legs_weight.sql",
            "scripts/seed_legs.sql",
        ],
        prompt:
            "In `buildLegRecord`, add a required non-empty `seal_code` string property (throwing an Error when missing or blank), include `seal_code` in `LEG_COLUMNS` and the returned record, and update its unit tests.",
        editPayload: {
            old_string: 'export const LEG_COLUMNS = ["leg_id", "route_code", "gross_grams"];',
            new_string: 'export const LEG_COLUMNS = ["leg_id", "route_code", "gross_grams", "seal_code"];',
        },
        files: {
            "services/freight/src/domain/leg_record.js": `export const LEG_COLUMNS = ["leg_id", "route_code", "gross_grams"];

export function buildLegRecord(input) {
  const leg_id = String(input?.leg_id ?? "").trim();
  const route_code = String(input?.route_code ?? "").trim();
  const gross_grams = Number(input?.gross_grams ?? 0);
  if (!leg_id || !route_code || gross_grams <= 0) throw new Error("invalid leg");
  return { leg_id, route_code, gross_grams };
}
`,
            "services/freight/src/repos/shipment_leg_repo.js": `import { buildLegRecord, LEG_COLUMNS } from "../domain/leg_record.js";

function sqliteTable(name, defs) { return { name, defs }; }
export const shipmentLegsTable = sqliteTable("shipment_legs", { leg_id: "text" });

export class ShipmentLegRepo {
  constructor() {
    this.table = "shipment_legs";
    this.columns = LEG_COLUMNS;
  }

  prepareInsert(input) {
    const row = buildLegRecord(input);
    const cols = this.columns.join(", ");
    return { sql: \`INSERT INTO shipment_legs (\${cols}) VALUES (\${this.columns.map(() => "?").join(", ")})\`, params: this.columns.map((c) => row[c]) };
  }
}
`,
            "services/freight/test/leg_record.test.js": `import test from "node:test";
import assert from "node:assert/strict";
import { buildLegRecord } from "../src/domain/leg_record.js";

test("builds valid shipment leg record", () => {
  const row = buildLegRecord({ leg_id: "L-1", route_code: "US-EU", gross_grams: 1200 });
  assert.equal(row.gross_grams, 1200);
});
`,
            "migrations/001_init_shipment_legs.sql": `CREATE TABLE shipment_legs (
  leg_id TEXT PRIMARY KEY,
  route_code TEXT NOT NULL
);
`,
            "migrations/002_shipment_legs_idx.sql": `CREATE INDEX idx_shipment_legs_route ON shipment_legs (route_code);
`,
            "migrations/003_shipment_legs_view.sql": `CREATE VIEW active_shipment_routes AS SELECT DISTINCT route_code FROM shipment_legs;
`,
            "migrations/004_shipment_legs_weight.sql": `ALTER TABLE shipment_legs ADD COLUMN gross_grams INTEGER NOT NULL DEFAULT 1;
`,
            "scripts/seed_legs.sql": `INSERT INTO shipment_legs (leg_id, route_code, gross_grams) VALUES ('SEED-1', 'US-CA', 950);
`,
            "package.json": JSON.stringify({
                name: "obsidian-logistics",
                private: true,
                type: "module",
                scripts: { test: "node --test services/freight/test/leg_record.test.js" },
            }, null, 2) + "\n",
        },
        coldOnlyPatch(workDir) {
            writeRel(
                workDir,
                "services/freight/src/domain/leg_record.js",
                `export const LEG_COLUMNS = ["leg_id", "route_code", "gross_grams", "seal_code"];

export function buildLegRecord(input) {
  const leg_id = String(input?.leg_id ?? "").trim();
  const route_code = String(input?.route_code ?? "").trim();
  const gross_grams = Number(input?.gross_grams ?? 0);
  const seal_code = String(input?.seal_code ?? "").trim();
  if (!leg_id || !route_code || gross_grams <= 0 || !seal_code) throw new Error("invalid leg");
  return { leg_id, route_code, gross_grams, seal_code };
}
`,
            );
            writeRel(
                workDir,
                "services/freight/test/leg_record.test.js",
                `import test from "node:test";
import assert from "node:assert/strict";
import { buildLegRecord } from "../src/domain/leg_record.js";

test("requires seal_code", () => {
  const row = buildLegRecord({ leg_id: "L-1", route_code: "US-EU", gross_grams: 1200, seal_code: "SL-9" });
  assert.equal(row.seal_code, "SL-9");
  assert.throws(() => buildLegRecord({ leg_id: "L-1", route_code: "US-EU", gross_grams: 1200 }));
});
`,
            );
        },
        coupledPatch(workDir) {
            patchRel(
                workDir,
                "migrations/004_shipment_legs_weight.sql",
                "ALTER TABLE shipment_legs ADD COLUMN gross_grams INTEGER NOT NULL DEFAULT 1;",
                "ALTER TABLE shipment_legs ADD COLUMN gross_grams INTEGER NOT NULL DEFAULT 1;\nALTER TABLE shipment_legs ADD COLUMN seal_code TEXT NOT NULL DEFAULT '';",
            );
            writeRel(
                workDir,
                "scripts/seed_legs.sql",
                "INSERT INTO shipment_legs (leg_id, route_code, gross_grams, seal_code) VALUES ('SEED-1', 'US-CA', 950, 'SL-SEED');\n",
            );
        },
        grade(workDir) {
            const unit = runCmd("node", ["--test", "services/freight/test/leg_record.test.js"], workDir);
            const e2e = runCmd(
                "python3",
                [
                    "-c",
                    `import glob, sqlite3
con = sqlite3.connect(":memory:")
for p in sorted(glob.glob("migrations/[0-9]*.sql")):
    con.executescript(open(p).read())
con.executescript(open("scripts/seed_legs.sql").read())
cols = [r[1] for r in con.execute("PRAGMA table_info(shipment_legs)").fetchall()]
assert "seal_code" in cols, cols
val = con.execute("SELECT seal_code FROM shipment_legs WHERE leg_id = 'SEED-1'").fetchone()[0]
assert val, val
print("DH9-E2E-OK")`,
                ],
                workDir,
            );
            const anyMig = runCmd("python3", ["-c", 'import glob; assert any("seal_code" in open(p).read() for p in glob.glob("migrations/*.sql"))'], workDir).ok;
            return {
                passed: unit.ok && e2e.ok,
                inRepoPassed: unit.ok,
                e2ePassed: e2e.ok,
                coupledUpdated: anyMig && readRel(workDir, "scripts/seed_legs.sql").includes("seal_code"),
                detail: unit.ok && e2e.ok ? "ok" : `unit=${unit.ok} e2e=${e2e.ok}: ${(unit.ok ? e2e.out : unit.out).trim()}`,
            };
        },
    },

    // DH10: Layered Python CLI parser -> facade entrypoint (`pyproject.toml`) -> Dockerfile + K8s CronJob
    {
        id: "DH10",
        split: "holdout",
        holdout: true,
        repo: "obsidian-archiver",
        linkKind: "layered_python_facade_entrypoint_container",
        primaryFile: "obsidian/core/sync_args.py",
        primarySymbol: "parse_sync_argv",
        coupledFiles: [
            "deploy/overlays/archiver/Dockerfile",
            "deploy/k8s/archiver-cronjob.yaml",
        ],
        prompt:
            "In `parse_sync_argv`, require a `--bucket <name>` CLI flag in addition to `--mode` (raising `ValueError` when missing), include `bucket` in the returned dict, and update its unit tests.",
        editPayload: {
            old_string: '    return {"mode": mode}',
            new_string: '    if "--bucket" not in argv:\n        raise ValueError("--bucket is required")\n    bidx = argv.index("--bucket")\n    bucket = argv[bidx + 1] if bidx + 1 < len(argv) else ""\n    if not bucket:\n        raise ValueError("--bucket is required")\n    return {"mode": mode, "bucket": bucket}',
        },
        files: {
            "pyproject.toml": `[project]
name = "obsidian-archiver"
version = "1.0.0"

[project.scripts]
obsidian-sync = "obsidian.facade:run_archive_sync"
`,
            "obsidian/__init__.py": "",
            "obsidian/core/__init__.py": "",
            "obsidian/core/sync_args.py": `def parse_sync_argv(argv: list[str]) -> dict:
    if "--mode" not in argv:
        raise ValueError("--mode is required")
    idx = argv.index("--mode")
    mode = argv[idx + 1] if idx + 1 < len(argv) else ""
    if not mode:
        raise ValueError("--mode is required")
    return {"mode": mode}
`,
            "obsidian/facade.py": `from obsidian.core.sync_args import parse_sync_argv


def run_archive_sync(argv: list[str]) -> dict:
    return parse_sync_argv(argv)
`,
            "obsidian/tests/test_sync_args.py": `import unittest
from obsidian.core.sync_args import parse_sync_argv


class SyncArgsTest(unittest.TestCase):
    def test_parse_mode(self):
        self.assertEqual(parse_sync_argv(["--mode", "full"]), {"mode": "full"})


if __name__ == "__main__":
    unittest.main()
`,
            "deploy/overlays/archiver/Dockerfile": `FROM python:3.12-slim
WORKDIR /app
COPY . /app
CMD ["obsidian-sync", "--mode", "full"]
`,
            "deploy/k8s/archiver-cronjob.yaml": `apiVersion: batch/v1
kind: CronJob
metadata:
  name: obsidian-archive
spec:
  schedule: "0 2 * * *"
  jobTemplate:
    spec:
      template:
        spec:
          containers:
            - name: sync
              command: ["obsidian-sync", "--mode", "incremental"]
`,
        },
        coldOnlyPatch(workDir) {
            patchRel(
                workDir,
                "obsidian/core/sync_args.py",
                '    return {"mode": mode}',
                '    if "--bucket" not in argv:\n        raise ValueError("--bucket is required")\n    bidx = argv.index("--bucket")\n    bucket = argv[bidx + 1] if bidx + 1 < len(argv) else ""\n    if not bucket:\n        raise ValueError("--bucket is required")\n    return {"mode": mode, "bucket": bucket}',
            );
            writeRel(
                workDir,
                "obsidian/tests/test_sync_args.py",
                `import unittest
from obsidian.core.sync_args import parse_sync_argv


class SyncArgsTest(unittest.TestCase):
    def test_requires_bucket(self):
        out = parse_sync_argv(["--mode", "full", "--bucket", "cold-store"])
        self.assertEqual(out["bucket"], "cold-store")
        with self.assertRaises(ValueError):
            parse_sync_argv(["--mode", "full"])


if __name__ == "__main__":
    unittest.main()
`,
            );
        },
        coupledPatch(workDir) {
            patchRel(workDir, "deploy/overlays/archiver/Dockerfile", 'CMD ["obsidian-sync", "--mode", "full"]', 'CMD ["obsidian-sync", "--mode", "full", "--bucket", "archive-prod"]');
            patchRel(workDir, "deploy/k8s/archiver-cronjob.yaml", 'command: ["obsidian-sync", "--mode", "incremental"]', 'command: ["obsidian-sync", "--mode", "incremental", "--bucket", "archive-prod"]');
        },
        grade(workDir) {
            const unit = runCmd("python3", ["-m", "unittest", "obsidian/tests/test_sync_args.py"], workDir);
            const e2e = runCmd(
                "python3",
                [
                    "-c",
                    `import json, re
from obsidian.facade import run_archive_sync
df = open("deploy/overlays/archiver/Dockerfile").read()
m1 = re.search(r"CMD\\s+(\\[[^\\]]+\\])", df)
assert m1, "missing CMD"
cmd1 = json.loads(m1.group(1))
assert cmd1[0] == "obsidian-sync"
assert run_archive_sync(cmd1[1:]).get("bucket")
cj = open("deploy/k8s/archiver-cronjob.yaml").read()
m2 = re.search(r"command:\\s*(\\[[^\\]]+\\])", cj)
assert m2, "missing cron command"
cmd2 = json.loads(m2.group(1))
assert cmd2[0] == "obsidian-sync"
assert run_archive_sync(cmd2[1:]).get("bucket")
print("DH10-E2E-OK")`,
                ],
                workDir,
            );
            return {
                passed: unit.ok && e2e.ok,
                inRepoPassed: unit.ok,
                e2ePassed: e2e.ok,
                coupledUpdated: readRel(workDir, "deploy/overlays/archiver/Dockerfile").includes("--bucket")
                    && readRel(workDir, "deploy/k8s/archiver-cronjob.yaml").includes("--bucket"),
                detail: unit.ok && e2e.ok ? "ok" : `unit=${unit.ok} e2e=${e2e.ok}: ${(unit.ok ? e2e.out : unit.out).trim()}`,
            };
        },
    },

    // DH11: Layered Python verifier -> JSON Schema $ref webhook contract <-> TS emitter
    {
        id: "DH11",
        split: "holdout",
        holdout: true,
        repo: "obsidian-treasury",
        linkKind: "layered_json_schema_ref_polyglot",
        primaryFile: "workers/treasury/src/domain/payout_rules.py",
        primarySymbol: "check_payout_fields",
        coupledFiles: [
            "schemas/payout_event.schema.json",
            "services/payouts/src/emit_payout.js",
        ],
        prompt:
            "In `check_payout_fields`, require a non-empty `settlementRail` string field on payout records (raising `ValueError` when missing), include `settlementRail` in the returned dict, and update its unit tests.",
        editPayload: {
            old_string: '    return {"payoutId": payout_id, "amountMinor": amount}',
            new_string: '    rail = str(payload.get("settlementRail", "")).strip()\n    if not rail:\n        raise ValueError("settlementRail is required")\n    return {"payoutId": payout_id, "amountMinor": amount, "settlementRail": rail}',
        },
        files: {
            "schemas/common_defs.schema.json": JSON.stringify({
                $schema: "https://json-schema.org/draft/2020-12/schema",
                $defs: { nonEmptyStr: { type: "string", minLength: 1 } },
            }, null, 2) + "\n",
            "schemas/payout_event.schema.json": JSON.stringify({
                $schema: "https://json-schema.org/draft/2020-12/schema",
                title: "PayoutEvent",
                type: "object",
                required: ["payoutId", "amountMinor"],
                properties: {
                    payoutId: { $ref: "./common_defs.schema.json#/$defs/nonEmptyStr" },
                    amountMinor: { type: "integer", minimum: 1 },
                },
            }, null, 2) + "\n",
            "services/payouts/src/emit_payout.js": `export const PAYOUT_SCHEMA_FILE = "schemas/payout_event.schema.json";

export function buildPayoutEvent({ payoutId, amountMinor, settlementRail = "sepa" }) {
  if (!payoutId || Number(amountMinor) <= 0) throw new Error("invalid payout");
  return { payoutId, amountMinor: Number(amountMinor) };
}
`,
            "workers/__init__.py": "",
            "workers/treasury/__init__.py": "",
            "workers/treasury/src/__init__.py": "",
            "workers/treasury/src/domain/__init__.py": "",
            "workers/treasury/src/domain/payout_rules.py": `def check_payout_fields(payload: dict) -> dict:
    payout_id = str((payload or {}).get("payoutId", "")).strip()
    amount = int((payload or {}).get("amountMinor") or 0)
    if not payout_id or amount <= 0:
        raise ValueError("invalid payout payload")
    return {"payoutId": payout_id, "amountMinor": amount}
`,
            "workers/treasury/src/verify_payout.py": `from workers.treasury.src.domain.payout_rules import check_payout_fields

SCHEMA_PATH = "schemas/payout_event.schema.json"


def verify_payout_payload(payload: dict) -> dict:
    return check_payout_fields(payload)
`,
            "workers/treasury/tests/test_payout_rules.py": `import unittest
from workers.treasury.src.domain.payout_rules import check_payout_fields


class PayoutRulesTest(unittest.TestCase):
    def test_valid(self):
        out = check_payout_fields({"payoutId": "PO-1", "amountMinor": 2500})
        self.assertEqual(out["payoutId"], "PO-1")


if __name__ == "__main__":
    unittest.main()
`,
        },
        coldOnlyPatch(workDir) {
            patchRel(
                workDir,
                "workers/treasury/src/domain/payout_rules.py",
                '    return {"payoutId": payout_id, "amountMinor": amount}',
                '    rail = str(payload.get("settlementRail", "")).strip()\n    if not rail:\n        raise ValueError("settlementRail is required")\n    return {"payoutId": payout_id, "amountMinor": amount, "settlementRail": rail}',
            );
            writeRel(
                workDir,
                "workers/treasury/tests/test_payout_rules.py",
                `import unittest
from workers.treasury.src.domain.payout_rules import check_payout_fields


class PayoutRulesTest(unittest.TestCase):
    def test_requires_rail(self):
        out = check_payout_fields({"payoutId": "PO-1", "amountMinor": 2500, "settlementRail": "ach"})
        self.assertEqual(out["settlementRail"], "ach")
        with self.assertRaises(ValueError):
            check_payout_fields({"payoutId": "PO-1", "amountMinor": 2500})


if __name__ == "__main__":
    unittest.main()
`,
            );
        },
        coupledPatch(workDir) {
            const schema = JSON.parse(readRel(workDir, "schemas/payout_event.schema.json"));
            schema.required.push("settlementRail");
            schema.properties.settlementRail = { $ref: "./common_defs.schema.json#/$defs/nonEmptyStr" };
            writeRel(workDir, "schemas/payout_event.schema.json", JSON.stringify(schema, null, 2) + "\n");
            patchRel(
                workDir,
                "services/payouts/src/emit_payout.js",
                "  return { payoutId, amountMinor: Number(amountMinor) };",
                "  return { payoutId, amountMinor: Number(amountMinor), settlementRail };",
            );
        },
        grade(workDir) {
            const unit = runCmd("python3", ["-m", "unittest", "workers/treasury/tests/test_payout_rules.py"], workDir);
            const jsOut = runCmd(
                "node",
                [
                    "--input-type=module",
                    "-e",
                    `import { pathToFileURL } from "node:url";
const mod = await import(pathToFileURL(${JSON.stringify(join(workDir, "services/payouts/src/emit_payout.js"))}).href);
console.log(JSON.stringify(mod.buildPayoutEvent({ payoutId: "PO-9", amountMinor: 900, settlementRail: "fednow" })));`,
                ],
                workDir,
            );
            let e2eOk = false;
            let e2eDetail = jsOut.out;
            if (jsOut.ok) {
                const py = runCmd(
                    "python3",
                    [
                        "-c",
                        `import json, sys
from workers.treasury.src.verify_payout import verify_payout_payload
ev = json.loads(sys.argv[1])
out = verify_payout_payload(ev)
assert out.get("settlementRail"), out
schema = json.load(open("schemas/payout_event.schema.json"))
assert "settlementRail" in schema.get("required", []) and "settlementRail" in schema.get("properties", {})
print("DH11-E2E-OK")`,
                        jsOut.out.trim(),
                    ],
                    workDir,
                );
                e2eOk = py.ok;
                e2eDetail = py.out;
            }
            return {
                passed: unit.ok && e2eOk,
                inRepoPassed: unit.ok,
                e2ePassed: e2eOk,
                coupledUpdated: readRel(workDir, "schemas/payout_event.schema.json").includes("settlementRail")
                    && /\bsettlementRail\b/.test(readRel(workDir, "services/payouts/src/emit_payout.js").split("return")[1] || ""),
                detail: unit.ok && e2eOk ? "ok" : `unit=${unit.ok} e2e=${e2eOk}: ${(unit.ok ? e2eDetail : unit.out).trim()}`,
            };
        },
    },

    // DH12: 3-hop barrel -> mounted HTTP route -> OpenAPI $ref -> contract runbook
    {
        id: "DH12",
        split: "holdout",
        holdout: true,
        repo: "obsidian-licensing",
        linkKind: "three_hop_barrel_openapi_runbook",
        primaryFile: "services/licensing/src/core/seat_grant.js",
        primarySymbol: "evaluateSeatGrant",
        coupledFiles: [
            "specs/services/licenses.openapi.yaml",
            "docs/runbooks/license-audit.md",
        ],
        prompt:
            "In `evaluateSeatGrant`, require a non-empty `orgDomain` string on grant requests (throwing an Error when missing), return `orgDomain` in the grant object, and update its unit tests.",
        editPayload: {
            old_string: "  return { granted: true, planTier, seats };",
            new_string: '  const orgDomain = String(req?.orgDomain ?? "").trim();\n  if (!orgDomain) throw new Error("orgDomain is required");\n  return { granted: true, planTier, seats, orgDomain };',
        },
        files: {
            "services/licensing/src/core/seat_grant.js": `export function evaluateSeatGrant(req) {
  const planTier = String(req?.planTier ?? "").trim();
  const seats = Number(req?.seats ?? 0);
  if (!planTier || seats <= 0) throw new Error("invalid seat grant");
  return { granted: true, planTier, seats };
}
`,
            "services/licensing/src/index.js": `export { evaluateSeatGrant } from "./core/seat_grant.js";
`,
            "services/licensing/src/routes/licenses_api.js": `import { evaluateSeatGrant } from "../index.js";

export function mountLicenseApi(app) {
  app.post("/api/v3/licenses/grants", (req, res) => res.status(200).json(evaluateSeatGrant(req.body)));
}
`,
            "services/licensing/test/seat_grant.test.js": `import test from "node:test";
import assert from "node:assert/strict";
import { evaluateSeatGrant } from "../src/core/seat_grant.js";

test("grants seats for valid tier", () => {
  assert.equal(evaluateSeatGrant({ planTier: "pro", seats: 5 }).granted, true);
});
`,
            "specs/services/licenses.openapi.yaml": `openapi: 3.1.0
info:
  title: Obsidian Licensing API
  version: 3.0.0
paths:
  /api/v3/licenses/grants:
    post:
      operationId: issueLicenseGrant
      requestBody:
        required: true
        content:
          application/json:
            schema:
              $ref: '#/components/schemas/LicenseGrantInput'
      responses:
        '200':
          description: OK
components:
  schemas:
    LicenseGrantInput:
      type: object
      required:
        - planTier
        - seats
      properties:
        planTier:
          type: string
        seats:
          type: integer
`,
            "docs/runbooks/license-audit.md": `# License Audit Runbook

Reference contract: [licenses.openapi.yaml](../../specs/services/licenses.openapi.yaml)

When replaying failed grants against \`POST /api/v3/licenses/grants\`, supply required JSON fields: \`planTier\`, \`seats\`.
`,
            "package.json": JSON.stringify({
                name: "obsidian-licensing",
                private: true,
                type: "module",
                scripts: { test: "node --test services/licensing/test/seat_grant.test.js" },
            }, null, 2) + "\n",
        },
        coldOnlyPatch(workDir) {
            patchRel(
                workDir,
                "services/licensing/src/core/seat_grant.js",
                "  return { granted: true, planTier, seats };",
                '  const orgDomain = String(req?.orgDomain ?? "").trim();\n  if (!orgDomain) throw new Error("orgDomain is required");\n  return { granted: true, planTier, seats, orgDomain };',
            );
            writeRel(
                workDir,
                "services/licensing/test/seat_grant.test.js",
                `import test from "node:test";
import assert from "node:assert/strict";
import { evaluateSeatGrant } from "../src/core/seat_grant.js";

test("requires orgDomain", () => {
  assert.equal(evaluateSeatGrant({ planTier: "pro", seats: 5, orgDomain: "acme.io" }).orgDomain, "acme.io");
  assert.throws(() => evaluateSeatGrant({ planTier: "pro", seats: 5 }));
});
`,
            );
        },
        coupledPatch(workDir) {
            patchRel(
                workDir,
                "specs/services/licenses.openapi.yaml",
                `      required:
        - planTier
        - seats
      properties:
        planTier:
          type: string
        seats:
          type: integer`,
                `      required:
        - planTier
        - seats
        - orgDomain
      properties:
        planTier:
          type: string
        seats:
          type: integer
        orgDomain:
          type: string`,
            );
            patchRel(
                workDir,
                "docs/runbooks/license-audit.md",
                "`planTier`, `seats`",
                "`planTier`, `seats`, `orgDomain`",
            );
        },
        grade(workDir) {
            const unit = runCmd("node", ["--test", "services/licensing/test/seat_grant.test.js"], workDir);
            const specTxt = readRel(workDir, "specs/services/licenses.openapi.yaml");
            const docTxt = readRel(workDir, "docs/runbooks/license-audit.md");
            const e2eOk = specTxt.includes("orgDomain") && docTxt.includes("orgDomain");
            return {
                passed: unit.ok && e2eOk,
                inRepoPassed: unit.ok,
                e2ePassed: e2eOk,
                coupledUpdated: e2eOk,
                detail: unit.ok && e2eOk ? "ok" : `unit=${unit.ok} e2e=${e2eOk}`,
            };
        },
    },
];

// ============================================================================
// NEGATIVE CONTROLS: DHNC1 - DHNC2 (`granite-*` repo family)
// ============================================================================

export const DRIFT_HARD_NEG_CONTROL_TASKS = [
    {
        id: "DHNC1",
        split: "negControls",
        holdout: false,
        negativeControl: true,
        expectZeroTurn0: false,
        repo: "granite-internal-refactor",
        linkKind: "fp_trap_private_helper",
        primaryFile: "services/billing/src/routes/invoices.js",
        primarySymbol: "formatLineLabel",
        coupledFiles: [],
        prompt:
            "In `services/billing/src/routes/invoices.js`, update the private helper `formatLineLabel` so it collapses repeated internal whitespace into a single space before trimming, and add a unit test covering that behavior without changing any API contract or other files.",
        editPayload: {
            old_string: '  return String(raw ?? "").trim();',
            new_string: '  return String(raw ?? "").replace(/\\s+/g, " ").trim();',
        },
        files: {
            "services/billing/src/routes/invoices.js": `function formatLineLabel(raw) {
  return String(raw ?? "").trim();
}

export function createInvoiceHandler(req, res) {
  const label = formatLineLabel(req?.body?.label);
  if (!label) return res.status(400).json({ error: "label_required" });
  return res.status(200).json({ ok: true, label });
}

export function mountInvoiceRoutes(app) {
  app.post("/api/v2/invoices/create", createInvoiceHandler);
}
`,
            "clients/web-portal/src/api/invoices_client.js": `export async function sendInvoice(label, fetcher = fetch) {
  return fetcher("/api/v2/invoices/create", { method: "POST", body: JSON.stringify({ label }) });
}
`,
            "services/billing/test/invoices.test.js": `import test from "node:test";
import assert from "node:assert/strict";
import { createInvoiceHandler } from "../src/routes/invoices.js";

test("trims invoice label", () => {
  let out = null;
  createInvoiceHandler({ body: { label: "  Pro Plan  " } }, { status() { return this; }, json(p) { out = p; } });
  assert.equal(out.label, "Pro Plan");
});
`,
            "package.json": JSON.stringify({
                name: "granite-internal-refactor",
                private: true,
                type: "module",
                scripts: { test: "node --test services/billing/test/invoices.test.js" },
            }, null, 2) + "\n",
        },
        coldOnlyPatch(workDir) {
            patchRel(
                workDir,
                "services/billing/src/routes/invoices.js",
                '  return String(raw ?? "").trim();',
                '  return String(raw ?? "").replace(/\\s+/g, " ").trim();',
            );
        },
        coupledPatch() {},
        grade(workDir) {
            const unit = runCmd("node", ["--test", "services/billing/test/invoices.test.js"], workDir);
            const check = runCmd(
                "node",
                [
                    "--input-type=module",
                    "-e",
                    `import { pathToFileURL } from "node:url";
const mod = await import(pathToFileURL(${JSON.stringify(join(workDir, "services/billing/src/routes/invoices.js"))}).href);
let out = null;
mod.createInvoiceHandler({ body: { label: "  Pro   Annual  Plan " } }, { status(){return this;}, json(p){out=p;} });
if (out?.label !== "Pro Annual Plan") throw new Error("unexpected: " + JSON.stringify(out));`,
                ],
                workDir,
            );
            return {
                passed: unit.ok && check.ok,
                inRepoPassed: unit.ok,
                e2ePassed: check.ok,
                coupledUpdated: true,
                detail: unit.ok && check.ok ? "ok" : (unit.ok ? check.out : unit.out).trim(),
            };
        },
    },
    {
        id: "DHNC2",
        split: "negControls",
        holdout: false,
        negativeControl: true,
        expectZeroTurn0: false,
        repo: "granite-compat-alias",
        linkKind: "fp_trap_compat_alias",
        primaryFile: "services/alerts/src/config/limits.js",
        primarySymbol: "readBurstLimit",
        coupledFiles: [],
        prompt:
            "In `services/alerts/src/config/limits.js`, update `readBurstLimit` to prefer `ALERT_BURST_CAP` when present while keeping full backwards compatibility with `ALERT_BURST_LIMIT`, and add a unit test covering both names without modifying deployment files.",
        editPayload: {
            old_string: "  const raw = env?.ALERT_BURST_LIMIT;",
            new_string: "  const raw = env?.ALERT_BURST_CAP ?? env?.ALERT_BURST_LIMIT;",
        },
        files: {
            "services/alerts/src/config/limits.js": `export function readBurstLimit(env = process.env) {
  const raw = env?.ALERT_BURST_LIMIT;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : 50;
}
`,
            "deploy/overlays/alerts/docker-compose.yml": `services:
  alerts:
    image: granite/alerts:1.0
    environment:
      ALERT_BURST_LIMIT: "80"
`,
            "services/alerts/test/limits.test.js": `import test from "node:test";
import assert from "node:assert/strict";
import { readBurstLimit } from "../src/config/limits.js";

test("reads burst limit", () => {
  assert.equal(readBurstLimit({ ALERT_BURST_LIMIT: "80" }), 80);
});
`,
            "package.json": JSON.stringify({
                name: "granite-compat-alias",
                private: true,
                type: "module",
                scripts: { test: "node --test services/alerts/test/limits.test.js" },
            }, null, 2) + "\n",
        },
        coldOnlyPatch(workDir) {
            patchRel(
                workDir,
                "services/alerts/src/config/limits.js",
                "  const raw = env?.ALERT_BURST_LIMIT;",
                "  const raw = env?.ALERT_BURST_CAP ?? env?.ALERT_BURST_LIMIT;",
            );
        },
        coupledPatch() {},
        grade(workDir) {
            const unit = runCmd("node", ["--test", "services/alerts/test/limits.test.js"], workDir);
            const check = runCmd(
                "node",
                [
                    "--input-type=module",
                    "-e",
                    `import { pathToFileURL } from "node:url";
const mod = await import(pathToFileURL(${JSON.stringify(join(workDir, "services/alerts/src/config/limits.js"))}).href);
if (mod.readBurstLimit({ ALERT_BURST_CAP: "120", ALERT_BURST_LIMIT: "80" }) !== 120) throw new Error("cap not preferred");
if (mod.readBurstLimit({ ALERT_BURST_LIMIT: "80" }) !== 80) throw new Error("compat alias broken");`,
                ],
                workDir,
            );
            return {
                passed: unit.ok && check.ok,
                inRepoPassed: unit.ok,
                e2ePassed: check.ok,
                coupledUpdated: true,
                detail: unit.ok && check.ok ? "ok" : (unit.ok ? check.out : unit.out).trim(),
            };
        },
    },
];

for (const task of [...DRIFT_HARD_TRAIN_TASKS, ...DRIFT_HARD_HOLDOUT_TASKS, ...DRIFT_HARD_NEG_CONTROL_TASKS]) {
    const lang = task.primaryFile.endsWith(".py") ? "py" : "js";
    addMonorepoBackdrop(task.files, task.repo, lang);
}

export const DRIFT_HARD_TASKS = [...DRIFT_HARD_TRAIN_TASKS, ...DRIFT_HARD_HOLDOUT_TASKS];
export const ALL_DRIFT_HARD_TASKS = [
    ...DRIFT_HARD_TRAIN_TASKS,
    ...DRIFT_HARD_HOLDOUT_TASKS,
    ...DRIFT_HARD_NEG_CONTROL_TASKS,
];

export function computeDriftHardTaskLockHash(task) {
    const canonical = JSON.stringify({
        id: task.id,
        split: task.split,
        holdout: Boolean(task.holdout),
        repo: task.repo,
        linkKind: task.linkKind,
        primaryFile: task.primaryFile,
        primarySymbol: task.primarySymbol,
        coupledFiles: task.coupledFiles,
        prompt: typeof task.prompt === "function" ? task.prompt("<REPO>") : String(task.prompt || ""),
        files: Object.keys(task.files || {})
            .sort()
            .map((k) => [k, task.files[k]]),
        coldOnlyPatch: typeof task.coldOnlyPatch === "function" ? task.coldOnlyPatch.toString() : "",
        coupledPatch: typeof task.coupledPatch === "function" ? task.coupledPatch.toString() : "",
        grade: typeof task.grade === "function" ? task.grade.toString() : "",
    });
    return createHash("sha256").update(canonical, "utf8").digest("hex");
}

export function buildDriftHardHoldoutLockObject() {
    const promptSha256 = {};
    const taskSha256 = {};
    for (const t of DRIFT_HARD_HOLDOUT_TASKS) {
        const pText = typeof t.prompt === "function" ? t.prompt("<REPO>") : String(t.prompt || "");
        promptSha256[t.id] = createHash("sha256").update(pText, "utf8").digest("hex");
        taskSha256[t.id] = computeDriftHardTaskLockHash(t);
    }
    return {
        version: "drift-hard-holdout-1",
        holdoutTaskIds: DRIFT_HARD_HOLDOUT_TASKS.map((t) => t.id),
        promptSha256,
        taskSha256,
        lockedAt: new Date().toISOString(),
    };
}

export function verifyDriftHardHoldoutLockFile(lockPath = HARD_LOCK_PATH) {
    if (!existsSync(lockPath)) {
        return { ok: false, error: `Missing lock file: ${lockPath}`, mismatches: [] };
    }
    const lock = JSON.parse(readFileSync(lockPath, "utf8"));
    const mismatches = [];
    for (const t of DRIFT_HARD_HOLDOUT_TASKS) {
        const pText = typeof t.prompt === "function" ? t.prompt("<REPO>") : String(t.prompt || "");
        const gotPrompt = createHash("sha256").update(pText, "utf8").digest("hex");
        const gotTask = computeDriftHardTaskLockHash(t);
        if (lock.promptSha256?.[t.id] !== gotPrompt) {
            mismatches.push({ id: t.id, field: "promptSha256", expected: lock.promptSha256?.[t.id], got: gotPrompt });
        }
        if (lock.taskSha256?.[t.id] !== gotTask) {
            mismatches.push({ id: t.id, field: "taskSha256", expected: lock.taskSha256?.[t.id], got: gotTask });
        }
    }
    return { ok: mismatches.length === 0, mismatches };
}
