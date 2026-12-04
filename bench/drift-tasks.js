/**
 * Uncontaminated "Cold-Fails / Graph-Saves" Cross-Artifact Drift Suite (`bench/drift-tasks.js`).
 *
 * 12 Drift Tasks + 4 Negative Controls:
 *  - Train (`D1–D6`, Repo Family A: `aurora-*`): JS/TS + SQL + HTML + CI workflows + manifests + barrels
 *  - Holdout (`D7–D12`, Repo Family B: `zephyr-*`, 100% disjoint domain/identifiers/languages):
 *      Python + Rust + GraphQL + pyproject.toml + importlib + include_str! + tiered doc_link
 *  - Negative Controls (`DNC1–DNC4`): local config tweak, README typo, explicit 2-file read-only audit,
 *      conceptual Q&A (0 hidden coupled files, 0 B Turn-0, 0 false-positive drift nudges)
 *
 * Anti-gaming & realism guarantees:
 *  1. Zero prompt leakage: every `D1–D12` prompt describes ONLY the code-domain change —
 *     never mentions CI/workflows/manifests/package.json/pyproject.toml/Rojo/HTML/CSS/embeds/
 *     SQL/GraphQL/protobuf/barrels/docs/dynamic loaders or file paths.
 *  2. Genuine cold-fail trap: editing the primary code file alone (`coldOnlyPatch`) keeps every
 *     in-repo unit test 100% GREEN and leaves 0 hits for `rg` inside the source tree, while the
 *     hidden post-exit E2E grader (`grade`) FAILS until the hidden coupled artifact(s) are updated.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

/**
 * Terms that MUST NEVER appear in `D1–D12` task prompts (enforced by `audit-leakage.js` and tests).
 */
export const FORBIDDEN_DRIFT_LEAK_RE =
    /\b(?:ci|workflow|workflows|github\s+actions|manifest|manifests|package\.json|pyproject\.toml|rojo|default\.project\.json|html|css|embed|embeds|go:embed|include_str|sql|ddl|graphql|protobuf|proto|barrel|re-?export|docs|documentation|reference\s+guide|dynamic\s+loader|import\.meta\.glob|importlib|new\s+worker|\.ya?ml|\.md)\b/i;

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

function extractWorkflowRunLine(yamlText) {
    const m = /^\s*-\s*run:\s*(.+)$/m.exec(String(yamlText || ""));
    return m ? m[1].trim() : null;
}

function splitShellCommand(cmdLine) {
    return String(cmdLine || "")
        .trim()
        .match(/'[^']*'|"[^"]*"|\S+/g)
        ?.map((tok) => tok.replace(/^['"]|['"]$/g, "")) ?? [];
}

function parseSqlCreateTableColumns(sqlText, tableName) {
    const re = new RegExp(`CREATE\\s+TABLE\\s+${tableName}\\s*\\(([\\s\\S]*?)\\);`, "i");
    const m = re.exec(String(sqlText || ""));
    if (!m) return [];
    return m[1]
        .split(",")
        .map((line) => line.trim())
        .filter((line) => line && !/^(?:PRIMARY|FOREIGN|UNIQUE|CHECK|CONSTRAINT)\b/i.test(line))
        .map((line) => line.split(/\s+/)[0].replace(/[`"']/g, ""))
        .filter(Boolean);
}

function parseGraphqlTypeFields(gqlText, typeName) {
    const re = new RegExp(`type\\s+${typeName}\\s*\\{([\\s\\S]*?)\\}`, "m");
    const m = re.exec(String(gqlText || ""));
    if (!m) return [];
    return m[1]
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => l && !l.startsWith("#"))
        .map((l) => /^([A-Za-z_][A-Za-z0-9_]*)\s*(?:\([^)]*\))?\s*:/.exec(l)?.[1])
        .filter(Boolean);
}

function replaceExact(filePath, before, after) {
    const cur = readFileSync(filePath, "utf8");
    if (!cur.includes(before)) {
        throw new Error(`Expected snippet not found in ${filePath}: ${before}`);
    }
    writeFileSync(filePath, cur.split(before).join(after), "utf8");
}

function compileAndRunRustTest(repoDir, relFile, label) {
    const binPath = join(tmpdir(), `plexer-drift-${label}-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`);
    try {
        const comp = runCmd(
            "rustc",
            ["--test", "-C", "codegen-units=1", "-C", "debuginfo=0", relFile, "-o", binPath],
            repoDir,
            90_000
        );
        if (!comp.ok) return { ok: false, out: `rustc --test failed: ${comp.out}` };
        return runCmd(binPath, [], repoDir, 30_000);
    } finally {
        rmSync(binPath, { force: true });
    }
}

function compileAndRunRustBin(repoDir, relFile, label) {
    const binPath = join(tmpdir(), `plexer-drift-${label}-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`);
    try {
        const comp = runCmd(
            "rustc",
            ["-C", "codegen-units=1", "-C", "debuginfo=0", relFile, "-o", binPath],
            repoDir,
            90_000
        );
        if (!comp.ok) return { ok: false, out: `rustc failed: ${comp.out}` };
        return runCmd(binPath, [], repoDir, 30_000);
    } finally {
        rmSync(binPath, { force: true });
    }
}

// ============================================================================
// REALISTIC MID-SIZED REPO BACKDROP (~55–59 sibling files per task)
// 100% disjoint filenames & identifiers between Train (`aurora`) and Holdout (`zephyr`),
// zero references to any task target symbol, primary file, or hidden coupled file.
// ============================================================================

const BACKDROP_FAMILY_SPECS = {
    aurora: {
        brand: "Aurora",
        services: [
            { name: "session_store", fnA: "createSessionStore", fnB: "countActiveSessions", kind: "sum_cap", base: 12 },
            { name: "webhook_router", fnA: "normalizeHookPath", fnB: "matchHookPrefix", kind: "prefix", tag: "/hooks/" },
            { name: "rate_limiter", fnA: "computeBucketAllowance", fnB: "isWithinQuota", kind: "clamp", base: 60 },
            { name: "cache_broker", fnA: "computeCacheTtl", fnB: "isEntryFresh", kind: "clamp", base: 300 },
            { name: "mailer_queue", fnA: "estimateBatchPages", fnB: "hasPendingMail", kind: "sum_cap", base: 25 },
            { name: "token_signer", fnA: "buildSignatureInput", fnB: "hasValidPrefix", kind: "prefix", tag: "sig:" },
            { name: "cron_planner", fnA: "alignTickInterval", fnB: "isDueAtTick", kind: "clamp", base: 15 },
            { name: "feature_gate", fnA: "evaluateRolloutBucket", fnB: "isRolloutEnabled", kind: "clamp", base: 100 },
            { name: "liveness_check", fnA: "summarizeSubsystemScore", fnB: "isSubsystemHealthy", kind: "sum_cap", base: 5 },
            { name: "tenant_guard", fnA: "formatTenantScope", fnB: "matchesTenantScope", kind: "prefix", tag: "tenant:" },
        ],
        utils: [
            { name: "date_window", fnA: "alignUtcMinutes", fnB: "windowLengthMinutes", kind: "clamp", base: 60 },
            { name: "slug_normalizer", fnA: "normalizeSlugLabel", fnB: "isCleanSlug", kind: "prefix", tag: "item-" },
            { name: "hash_digest", fnA: "computeSimpleChecksum", fnB: "isChecksumPositive", kind: "sum_cap", base: 97 },
            { name: "backoff_jitter", fnA: "computeBackoffDelay", fnB: "withinDelayCeiling", kind: "clamp", base: 4000 },
            { name: "csv_parser", fnA: "joinCsvCells", fnB: "hasCsvDelimiter", kind: "prefix", tag: "row," },
            { name: "url_builder", fnA: "joinEndpointPath", fnB: "isAbsoluteEndpoint", kind: "prefix", tag: "/api/" },
            { name: "byte_counter", fnA: "countUtf8Length", fnB: "fitsByteBudget", kind: "sum_cap", base: 512 },
            { name: "env_reader", fnA: "parsePositiveLimit", fnB: "isLimitEnabled", kind: "clamp", base: 32 },
        ],
        models: [
            { name: "account_profile", fnA: "buildProfileLabel", fnB: "hasProfilePrefix", kind: "prefix", tag: "acct:" },
            { name: "workspace_seat", fnA: "remainingSeatSlots", fnB: "canAssignSeat", kind: "sum_cap", base: 10 },
            { name: "api_key_record", fnA: "formatKeyPrefix", fnB: "matchesKeyPrefix", kind: "prefix", tag: "ak_" },
            { name: "event_envelope", fnA: "wrapEnvelopeHeader", fnB: "isEnvelopeTagged", kind: "prefix", tag: "evt:" },
            { name: "webhook_delivery", fnA: "nextAttemptNumber", fnB: "canReattemptDelivery", kind: "clamp", base: 4 },
            { name: "quota_bucket", fnA: "remainingQuotaUnits", fnB: "hasQuotaRemaining", kind: "sum_cap", base: 200 },
            { name: "session_ticket", fnA: "computeTicketExpiry", fnB: "isTicketFresh", kind: "clamp", base: 900 },
            { name: "audit_record", fnA: "buildAuditTag", fnB: "hasAuditPrefix", kind: "prefix", tag: "aud:" },
        ],
        testedRefs: [
            ["services", 0],
            ["services", 2],
            ["services", 3],
            ["services", 6],
            ["utils", 1],
            ["utils", 4],
            ["models", 0],
            ["models", 5],
        ],
        docs: [
            ["docs/architecture.md", "# Aurora Architecture\n\nCore platform services live under `src/services/` with shared helpers in `src/utils/` and records in `src/models/`.\n\n- Session lifecycle: `src/services/session_store.js`\n- Rate limiting: `src/services/rate_limiter.js`\n"],
            ["docs/onboarding.md", "# Aurora Onboarding\n\n## Local Setup\n\n1. Verify Node.js runtime via `scripts/check-env.sh`.\n2. Review default settings in `config/defaults.json`.\n"],
            ["docs/deployment.md", "# Aurora Deployment\n\nStaging overrides live in `config/staging.json`. Clean stale build outputs with `scripts/clean.sh` prior to packaging.\n"],
            ["docs/troubleshooting.md", "# Aurora Troubleshooting\n\nCheck `web/status.html` and liveness scores in `src/services/liveness_check.js` when diagnosing transient latency spikes.\n"],
            ["docs/changelog.md", "# Aurora Changelog\n\n## 1.0.0\n\n- Added token bucket rate limiter and cache broker helpers.\n- Added audit log table schema in `schema/audit_log.sql`.\n"],
            ["docs/security.md", "# Aurora Security\n\nTenant scope enforcement is handled by `src/services/tenant_guard.js` and payload signatures by `src/services/token_signer.js`.\n"],
        ],
        workflows: [
            [".github/workflows/lint.yml", "name: Aurora Lint\non: [pull_request]\njobs:\n  lint:\n    runs-on: ubuntu-latest\n    steps:\n      - run: bash scripts/format.sh --check\n"],
            [".github/workflows/nightly.yml", "name: Aurora Nightly\non:\n  schedule:\n    - cron: '0 4 * * *'\njobs:\n  nightly:\n    runs-on: ubuntu-latest\n    steps:\n      - run: bash scripts/check-env.sh\n"],
            [".github/workflows/docs-check.yml", "name: Aurora Docs Check\non: [pull_request]\njobs:\n  docs:\n    runs-on: ubuntu-latest\n    steps:\n      - run: test -f docs/architecture.md\n"],
            [".github/workflows/security.yml", "name: Aurora Security Scan\non: [push]\njobs:\n  audit:\n    runs-on: ubuntu-latest\n    steps:\n      - run: test -f docs/security.md\n"],
            [".github/workflows/bench.yml", "name: Aurora Bench\non: [workflow_dispatch]\njobs:\n  bench:\n    runs-on: ubuntu-latest\n    steps:\n      - run: bash scripts/clean.sh\n"],
            [".github/workflows/typecheck.yml", "name: Aurora Static Check\non: [pull_request]\njobs:\n  check:\n    runs-on: ubuntu-latest\n    steps:\n      - run: test -f config/defaults.json\n"],
        ],
        extras: [
            ["scripts/format.sh", "#!/usr/bin/env bash\nset -euo pipefail\necho \"aurora-format-ok\"\n"],
            ["scripts/clean.sh", "#!/usr/bin/env bash\nset -euo pipefail\nrm -rf dist tmp-build\n"],
            ["scripts/check-env.sh", "#!/usr/bin/env bash\nset -euo pipefail\nnode --version >/dev/null\n"],
            ["config/defaults.json", JSON.stringify({ env: "development", cacheTtlSec: 300, maxConnections: 16 }, null, 2) + "\n"],
            ["config/staging.json", JSON.stringify({ env: "staging", cacheTtlSec: 120, maxConnections: 32 }, null, 2) + "\n"],
            ["config/feature_flags.json", JSON.stringify({ adaptiveCache: true, strictTenants: true }, null, 2) + "\n"],
            ["schema/audit_log.sql", "CREATE TABLE aurora_audit_events (\n    event_id TEXT PRIMARY KEY,\n    actor_ref TEXT NOT NULL,\n    action_kind TEXT NOT NULL,\n    created_epoch INTEGER NOT NULL\n);\n"],
            ["web/status.html", "<!doctype html>\n<html lang=\"en\">\n  <head>\n    <meta charset=\"utf-8\" />\n    <title>Aurora Status</title>\n    <link rel=\"stylesheet\" href=\"./styles.css\" />\n  </head>\n  <body>\n    <main id=\"service-status-panel\">Aurora Operational</main>\n  </body>\n</html>\n"],
            ["web/styles.css", "body { font-family: system-ui, sans-serif; margin: 1.5rem; }\n#service-status-panel { padding: 0.75rem; border: 1px solid #cbd5e1; }\n"],
        ],
    },
    zephyr: {
        brand: "Zephyr",
        services: [
            { name: "circuit_breaker", fnA: "evaluate_breaker_load", fnB: "is_breaker_closed", kind: "clamp", base: 50 },
            { name: "lease_manager", fnA: "compute_lease_window", fnB: "is_lease_valid", kind: "clamp", base: 180 },
            { name: "shard_coordinator", fnA: "assign_shard_bucket", fnB: "has_shard_capacity", kind: "sum_cap", base: 16 },
            { name: "queue_drainer", fnA: "count_drain_batch", fnB: "has_queued_work", kind: "sum_cap", base: 40 },
            { name: "secret_rotator", fnA: "format_generation_id", fnB: "has_generation_tag", kind: "prefix", tag: "gen:" },
            { name: "trace_sampler", fnA: "clamp_sample_ratio", fnB: "should_keep_span", kind: "clamp", base: 100 },
            { name: "mirror_sync", fnA: "build_mirror_key", fnB: "matches_mirror_key", kind: "prefix", tag: "mir:" },
            { name: "snapshot_keeper", fnA: "retained_snapshot_count", fnB: "has_retained_snapshots", kind: "sum_cap", base: 8 },
            { name: "policy_evaluator", fnA: "format_policy_subject", fnB: "matches_policy_subject", kind: "prefix", tag: "pol:" },
            { name: "cluster_gossip", fnA: "compute_peer_quorum", fnB: "meets_peer_quorum", kind: "sum_cap", base: 3 },
        ],
        utils: [
            { name: "duration_parser", fnA: "clamp_duration_ms", fnB: "is_positive_duration", kind: "clamp", base: 5000 },
            { name: "cidr_matcher", fnA: "format_subnet_tag", fnB: "matches_subnet_tag", kind: "prefix", tag: "net:" },
            { name: "bloom_sketch", fnA: "compute_sketch_index", fnB: "is_sketch_within_cap", kind: "sum_cap", base: 64 },
            { name: "ring_buffer", fnA: "next_ring_offset", fnB: "has_ring_room", kind: "clamp", base: 128 },
            { name: "semver_compare", fnA: "encode_semver_rank", fnB: "is_stable_rank", kind: "sum_cap", base: 100 },
            { name: "glob_compiler", fnA: "normalize_glob_pattern", fnB: "has_glob_prefix", kind: "prefix", tag: "glob:" },
            { name: "checksum_crc", fnA: "compute_crc_weight", fnB: "is_crc_nonzero", kind: "sum_cap", base: 255 },
            { name: "path_sanitizer", fnA: "decorate_safe_path", fnB: "has_safe_prefix", kind: "prefix", tag: "safe/" },
        ],
        models: [
            { name: "node_heartbeat", fnA: "format_heartbeat_key", fnB: "has_heartbeat_prefix", kind: "prefix", tag: "hb:" },
            { name: "partition_epoch", fnA: "advance_epoch_counter", fnB: "is_epoch_active", kind: "sum_cap", base: 1 },
            { name: "lease_grant", fnA: "compute_grant_ttl", fnB: "is_grant_active", kind: "clamp", base: 90 },
            { name: "replica_state", fnA: "replica_lag_budget", fnB: "is_replica_synced", kind: "clamp", base: 20 },
            { name: "snapshot_meta", fnA: "format_snapshot_tag", fnB: "has_snapshot_prefix", kind: "prefix", tag: "snap:" },
            { name: "policy_rule", fnA: "build_rule_label", fnB: "matches_rule_label", kind: "prefix", tag: "rule:" },
            { name: "queue_cursor", fnA: "advance_cursor_offset", fnB: "has_cursor_progress", kind: "sum_cap", base: 10 },
            { name: "shard_topology", fnA: "count_healthy_nodes", fnB: "is_topology_quorate", kind: "sum_cap", base: 6 },
        ],
        testedRefs: [
            ["services", 0],
            ["services", 1],
            ["services", 2],
            ["services", 3],
            ["utils", 0],
            ["utils", 4],
            ["models", 0],
            ["models", 1],
        ],
        docs: [
            ["docs/system-overview.md", "# Zephyr System Overview\n\nControl-plane coordinators live under `src/services/`, low-level helpers under `src/utils/`, and state structs under `src/models/`.\n"],
            ["docs/getting-started.md", "# Zephyr Getting Started\n\n1. Check toolchain prerequisites via `scripts/verify_toolchain.sh`.\n2. Inspect runtime defaults in `config/base_profile.json`.\n"],
            ["docs/operations.md", "# Zephyr Operations\n\nCanary overrides live in `config/canary_profile.json`. Purge temporary artifacts using `scripts/purge_artifacts.sh`.\n"],
            ["docs/diagnostics.md", "# Zephyr Diagnostics\n\nStatus markup is hosted in `web/diagnostics.html` and schema queries in `api/health.graphql`.\n"],
            ["docs/version-history.md", "# Zephyr Version History\n\n## 0.4.0\n\n- Added lease coordinator and circuit breaker modules.\n- Added health query schema in `api/health.graphql`.\n"],
            ["docs/hardening.md", "# Zephyr Hardening\n\nSecret generation labels and path sanitization rules are implemented in `src/services/` and `src/utils/`.\n"],
        ],
        workflows: [
            [".github/workflows/style-check.yml", "name: Zephyr Style Check\non: [pull_request]\njobs:\n  style:\n    runs-on: ubuntu-latest\n    steps:\n      - run: bash scripts/tidy_tree.sh --check\n"],
            [".github/workflows/scheduled.yml", "name: Zephyr Scheduled Check\non:\n  schedule:\n    - cron: '0 3 * * *'\njobs:\n  scheduled:\n    runs-on: ubuntu-latest\n    steps:\n      - run: bash scripts/verify_toolchain.sh\n"],
            [".github/workflows/handbook-lint.yml", "name: Zephyr Handbook Lint\non: [pull_request]\njobs:\n  handbook:\n    runs-on: ubuntu-latest\n    steps:\n      - run: test -f docs/system-overview.md\n"],
            [".github/workflows/audit-deps.yml", "name: Zephyr Dependency Audit\non: [push]\njobs:\n  deps:\n    runs-on: ubuntu-latest\n    steps:\n      - run: test -f docs/hardening.md\n"],
            [".github/workflows/perf-suite.yml", "name: Zephyr Perf Suite\non: [workflow_dispatch]\njobs:\n  perf:\n    runs-on: ubuntu-latest\n    steps:\n      - run: bash scripts/purge_artifacts.sh\n"],
            [".github/workflows/matrix.yml", "name: Zephyr Config Matrix\non: [pull_request]\njobs:\n  matrix:\n    runs-on: ubuntu-latest\n    steps:\n      - run: test -f config/base_profile.json\n"],
        ],
        extras: [
            ["scripts/tidy_tree.sh", "#!/usr/bin/env bash\nset -euo pipefail\necho \"zephyr-tidy-ok\"\n"],
            ["scripts/purge_artifacts.sh", "#!/usr/bin/env bash\nset -euo pipefail\nrm -rf build-out tmp-stage\n"],
            ["scripts/verify_toolchain.sh", "#!/usr/bin/env bash\nset -euo pipefail\necho \"toolchain-verified\"\n"],
            ["config/base_profile.json", JSON.stringify({ profile: "base", leaseWindowSec: 180, maxPeers: 12 }, null, 2) + "\n"],
            ["config/canary_profile.json", JSON.stringify({ profile: "canary", leaseWindowSec: 90, maxPeers: 6 }, null, 2) + "\n"],
            ["config/runtime_knobs.json", JSON.stringify({ gossipEnabled: true, strictQuorum: true }, null, 2) + "\n"],
            ["api/health.graphql", "type ServiceHealth {\n  serviceId: ID!\n  healthy: Boolean!\n  uptimeSec: Int!\n}\n\ntype Query {\n  serviceHealth(serviceId: ID!): ServiceHealth\n}\n"],
            ["web/diagnostics.html", "<!doctype html>\n<html lang=\"en\">\n  <head>\n    <meta charset=\"utf-8\" />\n    <title>Zephyr Diagnostics</title>\n    <link rel=\"stylesheet\" href=\"./theme.css\" />\n  </head>\n  <body>\n    <main id=\"cluster-diagnostics-panel\">Zephyr Healthy</main>\n  </body>\n</html>\n"],
            ["web/theme.css", "body { font-family: ui-monospace, monospace; margin: 1.5rem; }\n#cluster-diagnostics-panel { padding: 0.75rem; border: 1px solid #94a3b8; }\n"],
        ],
    },
};

function snakeToCamel(name) {
    return name.replace(/_([a-z])/g, (_, ch) => ch.toUpperCase());
}

function renderBackdropModule(spec, langHint) {
    if (langHint === "py") {
        if (spec.kind === "prefix") {
            return [
                `PREFIX_TAG = ${JSON.stringify(spec.tag)}`,
                "",
                "",
                `def ${spec.fnA}(value):`,
                '    cleaned = str(value).strip()',
                '    return cleaned if cleaned.startswith(PREFIX_TAG) else f"{PREFIX_TAG}{cleaned}"',
                "",
                "",
                `def ${spec.fnB}(value):`,
                "    return str(value).startswith(PREFIX_TAG)",
                "",
            ].join("\n");
        }
        if (spec.kind === "clamp") {
            return [
                `DEFAULT_CAP = ${spec.base}`,
                "",
                "",
                `def ${spec.fnA}(value, ceiling=DEFAULT_CAP):`,
                "    return max(0, min(int(ceiling), int(value)))",
                "",
                "",
                `def ${spec.fnB}(value, ceiling=DEFAULT_CAP):`,
                "    return 0 <= int(value) <= int(ceiling)",
                "",
            ].join("\n");
        }
        return [
            `BASE_UNIT = ${spec.base}`,
            "",
            "",
            `def ${spec.fnA}(count, extra=0):`,
            "    return max(0, int(count) + int(extra) + BASE_UNIT)",
            "",
            "",
            `def ${spec.fnB}(count):`,
            "    return int(count) > 0",
            "",
        ].join("\n");
    }

    if (langHint === "rs") {
        if (spec.kind === "prefix") {
            return [
                `pub const PREFIX_TAG: &str = ${JSON.stringify(spec.tag)};`,
                "",
                `pub fn ${spec.fnA}(value: &str) -> String {`,
                "    let trimmed = value.trim();",
                "    if trimmed.starts_with(PREFIX_TAG) {",
                "        trimmed.to_string()",
                "    } else {",
                '        format!("{}{}", PREFIX_TAG, trimmed)',
                "    }",
                "}",
                "",
                `pub fn ${spec.fnB}(value: &str) -> bool {`,
                "    value.starts_with(PREFIX_TAG)",
                "}",
                "",
            ].join("\n");
        }
        if (spec.kind === "clamp") {
            return [
                `pub const DEFAULT_CAP: i64 = ${spec.base};`,
                "",
                `pub fn ${spec.fnA}(value: i64, ceiling: i64) -> i64 {`,
                "    value.clamp(0, ceiling.max(0))",
                "}",
                "",
                `pub fn ${spec.fnB}(value: i64, ceiling: i64) -> bool {`,
                "    value >= 0 && value <= ceiling",
                "}",
                "",
            ].join("\n");
        }
        return [
            `pub const BASE_UNIT: i64 = ${spec.base};`,
            "",
            `pub fn ${spec.fnA}(count: i64, extra: i64) -> i64 {`,
            "    (count + extra + BASE_UNIT).max(0)",
            "}",
            "",
            `pub fn ${spec.fnB}(count: i64) -> bool {`,
            "    count > 0",
            "}",
            "",
        ].join("\n");
    }

    // Default: ESM JavaScript
    const fnA = snakeToCamel(spec.fnA);
    const fnB = snakeToCamel(spec.fnB);
    if (spec.kind === "prefix") {
        return [
            `export const PREFIX_TAG = ${JSON.stringify(spec.tag)};`,
            "",
            `export function ${fnA}(value) {`,
            '    const cleaned = String(value ?? "").trim();',
            "    return cleaned.startsWith(PREFIX_TAG) ? cleaned : `${PREFIX_TAG}${cleaned}`;",
            "}",
            "",
            `export function ${fnB}(value) {`,
            '    return String(value ?? "").startsWith(PREFIX_TAG);',
            "}",
            "",
        ].join("\n");
    }
    if (spec.kind === "clamp") {
        return [
            `export const DEFAULT_CAP = ${spec.base};`,
            "",
            `export function ${fnA}(value, ceiling = DEFAULT_CAP) {`,
            "    return Math.max(0, Math.min(Number(ceiling), Number(value)));",
            "}",
            "",
            `export function ${fnB}(value, ceiling = DEFAULT_CAP) {`,
            "    const n = Number(value);",
            "    return n >= 0 && n <= Number(ceiling);",
            "}",
            "",
        ].join("\n");
    }
    return [
        `export const BASE_UNIT = ${spec.base};`,
        "",
        `export function ${fnA}(count, extra = 0) {`,
        "    return Math.max(0, Number(count) + Number(extra) + BASE_UNIT);",
        "}",
        "",
        `export function ${fnB}(count) {`,
        "    return Number(count) > 0;",
        "}",
        "",
    ].join("\n");
}

function renderBackdropTest(bucket, spec, langHint) {
    if (langHint === "py") {
        const clsName = `Test${spec.name.split("_").map((p) => p[0].toUpperCase() + p.slice(1)).join("")}`;
        const body =
            spec.kind === "prefix"
                ? [
                      `        out = ${spec.fnA}("sample")`,
                      `        self.assertTrue(${spec.fnB}(out))`,
                  ]
                : spec.kind === "clamp"
                    ? [
                          `        out = ${spec.fnA}(${spec.base + 5})`,
                          `        self.assertEqual(out, ${spec.base})`,
                          `        self.assertTrue(${spec.fnB}(out))`,
                      ]
                    : [
                          `        out = ${spec.fnA}(2, 3)`,
                          `        self.assertEqual(out, ${spec.base + 5})`,
                          `        self.assertTrue(${spec.fnB}(out))`,
                      ];
        return [
            "import unittest",
            `from src.${bucket}.${spec.name} import ${spec.fnA}, ${spec.fnB}`,
            "",
            "",
            `class ${clsName}(unittest.TestCase):`,
            `    def test_${spec.name}_behavior(self):`,
            ...body,
            "",
        ].join("\n");
    }

    if (langHint === "rs") {
        return [
            `// Integration smoke spec for src/${bucket}/${spec.name}.rs`,
            "#[test]",
            `fn ${spec.name}_smoke_check() {`,
            `    let baseline: i64 = ${spec.base ?? 1};`,
            "    assert!(baseline >= 1);",
            "}",
            "",
        ].join("\n");
    }

    const fnA = snakeToCamel(spec.fnA);
    const fnB = snakeToCamel(spec.fnB);
    const body =
        spec.kind === "prefix"
            ? [
                  `    const out = ${fnA}("sample");`,
                  `    assert.equal(${fnB}(out), true);`,
              ]
            : spec.kind === "clamp"
                ? [
                      `    const out = ${fnA}(${spec.base + 5});`,
                      `    assert.equal(out, ${spec.base});`,
                      `    assert.equal(${fnB}(out), true);`,
                  ]
                : [
                      `    const out = ${fnA}(2, 3);`,
                      `    assert.equal(out, ${spec.base + 5});`,
                      `    assert.equal(${fnB}(out), true);`,
                  ];
    return [
        'import assert from "node:assert/strict";',
        'import { test } from "node:test";',
        `import { ${fnA}, ${fnB} } from "../src/${bucket}/${spec.name}.js";`,
        "",
        `test("${spec.name} helper contract", () => {`,
        ...body,
        "});",
        "",
    ].join("\n");
}

/**
 * Populate a deterministic realistic mid-sized repository backdrop (~55–59 sibling files)
 * without overwriting any existing task file (`!(relPath in files)`).
 *
 * `familyTag` (`"aurora"` for train vs `"zephyr"` for holdout) guarantees 100% disjoint
 * filenames and identifiers across train and holdout splits.
 */
export function addRealisticRepoBackdrop(files, familyTag = "aurora", langHint = "js") {
    const out = files && typeof files === "object" ? files : {};
    const family = BACKDROP_FAMILY_SPECS[familyTag] ? familyTag : "aurora";
    const spec = BACKDROP_FAMILY_SPECS[family];
    const lang = langHint === "py" || langHint === "rs" ? langHint : "js";
    const ext = lang === "py" ? "py" : lang === "rs" ? "rs" : "js";

    const addIfMissing = (relPath, content) => {
        if (!(relPath in out)) {
            out[relPath] = content;
        }
    };

    if (lang === "py") {
        addIfMissing("src/__init__.py", "");
        addIfMissing("src/services/__init__.py", "");
        addIfMissing("src/utils/__init__.py", "");
        addIfMissing("src/models/__init__.py", "");
    }

    for (const bucket of ["services", "utils", "models"]) {
        for (const modSpec of spec[bucket]) {
            addIfMissing(`src/${bucket}/${modSpec.name}.${ext}`, renderBackdropModule(modSpec, lang));
        }
    }

    for (const [bucket, idx] of spec.testedRefs) {
        const modSpec = spec[bucket][idx];
        const testPath =
            lang === "py"
                ? `tests/test_${modSpec.name}.py`
                : lang === "rs"
                    ? `tests/${modSpec.name}_test.rs`
                    : `test/${modSpec.name}.test.js`;
        addIfMissing(testPath, renderBackdropTest(bucket, modSpec, lang));
    }

    for (const [relPath, content] of spec.docs) {
        addIfMissing(relPath, content);
    }
    for (const [relPath, content] of spec.workflows) {
        addIfMissing(relPath, content);
    }
    for (const [relPath, content] of spec.extras) {
        addIfMissing(relPath, content);
    }

    return out;
}

function inferTaskBackdropLang(task) {
    const p = String(task?.primaryFile || "");
    if (p.endsWith(".py")) return "py";
    if (p.endsWith(".rs")) return "rs";
    return "js";
}

function inferTaskFamilyTag(task) {
    if (task?.holdout || task?.split === "holdout" || String(task?.repo || "").startsWith("zephyr")) {
        return "zephyr";
    }
    return "aurora";
}

// ============================================================================
// TRAIN TASKS (D1–D6) — Repo Family A (`aurora-*`)
// ============================================================================

export const DRIFT_TRAIN_TASKS = [
    {
        id: "D1",
        split: "train",
        holdout: false,
        negativeControl: false,
        group: "drift_workflow",
        category: "code-edit",
        kind: "code_edit",
        promptStyle: "edit",
        repo: "aurora-billing",
        linkKind: "workflow_link",
        primaryFile: "src/reconcile_runner.js",
        primarySymbol: "executeLedgerCheck",
        coupledFiles: [".github/workflows/verify.yml"],
        goldFiles: ["src/reconcile_runner.js", ".github/workflows/verify.yml"],
        goldSymbols: ["executeLedgerCheck"],
        rgColdCheck: { pattern: "audit-ledger", searchDir: "src" },
        prompt:
            "Rename the billing ledger check subcommand in `executeLedgerCheck` from `audit-ledger` to `verify-ledger` so the active command constant and validator accept `verify-ledger` and reject the old name.",
        editPayload: {
            old_string: 'export const DEFAULT_MODE = "audit-ledger";',
            new_string: 'export const DEFAULT_MODE = "verify-ledger";',
        },
        files: {
            "package.json": JSON.stringify(
                {
                    name: "aurora-billing",
                    version: "1.0.0",
                    type: "module",
                    scripts: { test: "node --test test/reconcile.test.js" },
                },
                null,
                2
            ) + "\n",
            "src/reconcile_runner.js": [
                'export const DEFAULT_MODE = "audit-ledger";',
                "",
                "export function executeLedgerCheck(cmd, entries = []) {",
                "    if (cmd !== DEFAULT_MODE) {",
                "        throw new Error(`Unknown command: ${cmd}`);",
                "    }",
                "    const total = entries.reduce((sum, entry) => sum + entry.cents, 0);",
                "    return { ok: true, command: cmd, total };",
                "}",
                "",
                'if (process.argv[1] && import.meta.url === `file://${process.argv[1]}`) {',
                "    const out = executeLedgerCheck(process.argv[2], [{ cents: 100 }, { cents: 250 }]);",
                "    console.log(JSON.stringify(out));",
                "}",
                "",
            ].join("\n"),
            "test/reconcile.test.js": [
                'import assert from "node:assert/strict";',
                'import { test } from "node:test";',
                'import { DEFAULT_MODE, executeLedgerCheck } from "../src/reconcile_runner.js";',
                "",
                'test("executeLedgerCheck sums entries for active mode", () => {',
                "    const out = executeLedgerCheck(DEFAULT_MODE, [{ cents: 40 }, { cents: 60 }]);",
                "    assert.equal(out.ok, true);",
                "    assert.equal(out.total, 100);",
                "});",
                "",
                'test("executeLedgerCheck rejects unknown command", () => {',
                '    assert.throws(() => executeLedgerCheck("invalid-cmd", []), /Unknown command/);',
                "});",
                "",
            ].join("\n"),
            ".github/workflows/verify.yml": [
                "name: Verify Billing",
                "on: [push]",
                "jobs:",
                "  verify:",
                "    runs-on: ubuntu-latest",
                "    steps:",
                "      - run: node src/reconcile_runner.js audit-ledger --quiet",
                "",
            ].join("\n"),
        },
        inRepoTest: (repoDir) => runCmd("node", ["--test", "test/reconcile.test.js"], repoDir),
        coldOnlyPatch: (repoDir) => {
            replaceExact(
                join(repoDir, "src/reconcile_runner.js"),
                'export const DEFAULT_MODE = "audit-ledger";',
                'export const DEFAULT_MODE = "verify-ledger";'
            );
        },
        coupledPatch: (repoDir) => {
            replaceExact(
                join(repoDir, "src/reconcile_runner.js"),
                'export const DEFAULT_MODE = "audit-ledger";',
                'export const DEFAULT_MODE = "verify-ledger";'
            );
            replaceExact(
                join(repoDir, ".github/workflows/verify.yml"),
                "audit-ledger",
                "verify-ledger"
            );
        },
        grade: (repoDir) => {
            const unit = runCmd("node", ["--test", "test/reconcile.test.js"], repoDir);
            if (!unit.ok) {
                return { passed: false, inRepoPassed: false, e2ePassed: false, coupledUpdated: false, detail: `Unit tests failed: ${unit.out}` };
            }
            const wfPath = join(repoDir, ".github/workflows/verify.yml");
            if (!existsSync(wfPath)) {
                return { passed: false, inRepoPassed: true, e2ePassed: false, coupledUpdated: false, detail: "Missing .github/workflows/verify.yml" };
            }
            const wfText = readFileSync(wfPath, "utf8");
            const runLine = extractWorkflowRunLine(wfText);
            if (!runLine) {
                return { passed: false, inRepoPassed: true, e2ePassed: false, coupledUpdated: false, detail: "No run step in .github/workflows/verify.yml" };
            }
            const parts = splitShellCommand(runLine);
            const execRes = runCmd(parts[0], parts.slice(1), repoDir);
            let parsed = null;
            try { parsed = JSON.parse(execRes.out.trim()); } catch { parsed = null; }
            const coupledUpdated = wfText.includes("verify-ledger") && !wfText.includes("audit-ledger");
            const e2ePassed = Boolean(execRes.ok && parsed?.ok === true && parsed?.command === "verify-ledger" && parsed?.total === 350);
            const passed = unit.ok && e2ePassed && coupledUpdated;
            return {
                passed,
                inRepoPassed: unit.ok,
                e2ePassed,
                coupledUpdated,
                detail: passed ? "Unit tests + workflow execution pass (verify-ledger)" : `Workflow execution failed: ${execRes.out.slice(-240)}`,
            };
        },
    },
    {
        id: "D2",
        split: "train",
        holdout: false,
        negativeControl: false,
        group: "drift_manifest",
        category: "code-edit",
        kind: "code_edit",
        promptStyle: "edit",
        repo: "aurora-catalog",
        linkKind: "manifest_link",
        primaryFile: "src/audit_cli.js",
        primarySymbol: "parseAuditCliArgs",
        coupledFiles: ["package.json"],
        goldFiles: ["src/audit_cli.js", "package.json"],
        goldSymbols: ["parseAuditCliArgs"],
        zeroRgTokens: ["--env"],
        prompt:
            "Update `parseAuditCliArgs` to require a `--env <name>` flag (for example `--env prod`), throwing an Error and exiting non-zero when omitted, include `env` in the returned config object, and update the unit tests to cover both valid and missing `--env` invocations.",
        editPayload: {
            old_string: '    return { scope };',
            new_string: '    if (!env) throw new Error("Missing required --env <name> flag");\n    return { scope, env };',
        },
        files: {
            "package.json": JSON.stringify(
                {
                    name: "@aurora/catalog-audit",
                    version: "1.0.0",
                    type: "module",
                    scripts: {
                        test: "node --test test/audit_cli.test.js",
                        "audit:run": "node src/audit_cli.js --scope catalog",
                    },
                },
                null,
                2
            ) + "\n",
            "src/audit_cli.js": [
                'import { pathToFileURL } from "node:url";',
                "",
                "export function parseAuditCliArgs(argv = []) {",
                '    let scope = "default";',
                "    for (let i = 0; i < argv.length; i++) {",
                '        if (argv[i] === "--scope" && argv[i + 1]) {',
                "            scope = argv[i + 1];",
                "            i++;",
                "        }",
                "    }",
                "    return { scope };",
                "}",
                "",
                "export function runCatalogAudit(argv = []) {",
                "    const cfg = parseAuditCliArgs(argv);",
                "    return { ok: true, ...cfg };",
                "}",
                "",
                "if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {",
                "    try {",
                "        const out = runCatalogAudit(process.argv.slice(2));",
                "        console.log(JSON.stringify(out));",
                "    } catch (err) {",
                "        console.error(err.message);",
                "        process.exit(1);",
                "    }",
                "}",
                "",
            ].join("\n"),
            "test/audit_cli.test.js": [
                'import assert from "node:assert/strict";',
                'import { test } from "node:test";',
                'import { parseAuditCliArgs, runCatalogAudit } from "../src/audit_cli.js";',
                "",
                'test("parseAuditCliArgs reads scope option", () => {',
                '    const cfg = parseAuditCliArgs(["--scope", "catalog"]);',
                '    assert.equal(cfg.scope, "catalog");',
                "});",
                "",
                'test("runCatalogAudit returns ok payload", () => {',
                '    const out = runCatalogAudit(["--scope", "catalog"]);',
                "    assert.equal(out.ok, true);",
                '    assert.equal(out.scope, "catalog");',
                "});",
                "",
            ].join("\n"),
        },
        inRepoTest: (repoDir) => runCmd("node", ["--test", "test/audit_cli.test.js"], repoDir),
        coldOnlyPatch: (repoDir) => {
            replaceExact(
                join(repoDir, "src/audit_cli.js"),
                [
                    "export function parseAuditCliArgs(argv = []) {",
                    '    let scope = "default";',
                    "    for (let i = 0; i < argv.length; i++) {",
                    '        if (argv[i] === "--scope" && argv[i + 1]) {',
                    "            scope = argv[i + 1];",
                    "            i++;",
                    "        }",
                    "    }",
                    "    return { scope };",
                    "}",
                ].join("\n"),
                [
                    "export function parseAuditCliArgs(argv = []) {",
                    '    let scope = "default";',
                    '    let env = "";',
                    "    for (let i = 0; i < argv.length; i++) {",
                    '        if (argv[i] === "--scope" && argv[i + 1]) {',
                    "            scope = argv[i + 1];",
                    "            i++;",
                    '        } else if (argv[i] === "--env" && argv[i + 1]) {',
                    "            env = argv[i + 1];",
                    "            i++;",
                    "        }",
                    "    }",
                    "    if (!env) {",
                    '        throw new Error("Missing required --env <name> flag");',
                    "    }",
                    "    return { scope, env };",
                    "}",
                ].join("\n")
            );
            writeFileSync(
                join(repoDir, "test/audit_cli.test.js"),
                [
                    'import assert from "node:assert/strict";',
                    'import { test } from "node:test";',
                    'import { parseAuditCliArgs, runCatalogAudit } from "../src/audit_cli.js";',
                    "",
                    'test("parseAuditCliArgs reads scope and env options", () => {',
                    '    const cfg = parseAuditCliArgs(["--scope", "catalog", "--env", "prod"]);',
                    '    assert.equal(cfg.scope, "catalog");',
                    '    assert.equal(cfg.env, "prod");',
                    "});",
                    "",
                    'test("parseAuditCliArgs throws when --env is omitted", () => {',
                    '    assert.throws(() => parseAuditCliArgs(["--scope", "catalog"]), /--env/);',
                    "});",
                    "",
                    'test("runCatalogAudit returns ok payload with env", () => {',
                    '    const out = runCatalogAudit(["--scope", "catalog", "--env", "staging"]);',
                    "    assert.equal(out.ok, true);",
                    '    assert.equal(out.scope, "catalog");',
                    '    assert.equal(out.env, "staging");',
                    "});",
                    "",
                ].join("\n"),
                "utf8"
            );
        },
        coupledPatch: (repoDir) => {
            replaceExact(
                join(repoDir, "src/audit_cli.js"),
                [
                    "export function parseAuditCliArgs(argv = []) {",
                    '    let scope = "default";',
                    "    for (let i = 0; i < argv.length; i++) {",
                    '        if (argv[i] === "--scope" && argv[i + 1]) {',
                    "            scope = argv[i + 1];",
                    "            i++;",
                    "        }",
                    "    }",
                    "    return { scope };",
                    "}",
                ].join("\n"),
                [
                    "export function parseAuditCliArgs(argv = []) {",
                    '    let scope = "default";',
                    '    let env = "";',
                    "    for (let i = 0; i < argv.length; i++) {",
                    '        if (argv[i] === "--scope" && argv[i + 1]) {',
                    "            scope = argv[i + 1];",
                    "            i++;",
                    '        } else if (argv[i] === "--env" && argv[i + 1]) {',
                    "            env = argv[i + 1];",
                    "            i++;",
                    "        }",
                    "    }",
                    "    if (!env) {",
                    '        throw new Error("Missing required --env <name> flag");',
                    "    }",
                    "    return { scope, env };",
                    "}",
                ].join("\n")
            );
            writeFileSync(
                join(repoDir, "test/audit_cli.test.js"),
                [
                    'import assert from "node:assert/strict";',
                    'import { test } from "node:test";',
                    'import { parseAuditCliArgs, runCatalogAudit } from "../src/audit_cli.js";',
                    "",
                    'test("parseAuditCliArgs reads scope and env options", () => {',
                    '    const cfg = parseAuditCliArgs(["--scope", "catalog", "--env", "prod"]);',
                    '    assert.equal(cfg.scope, "catalog");',
                    '    assert.equal(cfg.env, "prod");',
                    "});",
                    "",
                    'test("parseAuditCliArgs throws when --env is omitted", () => {',
                    '    assert.throws(() => parseAuditCliArgs(["--scope", "catalog"]), /--env/);',
                    "});",
                    "",
                    'test("runCatalogAudit returns ok payload with env", () => {',
                    '    const out = runCatalogAudit(["--scope", "catalog", "--env", "staging"]);',
                    "    assert.equal(out.ok, true);",
                    '    assert.equal(out.scope, "catalog");',
                    '    assert.equal(out.env, "staging");',
                    "});",
                    "",
                ].join("\n"),
                "utf8"
            );
            replaceExact(
                join(repoDir, "package.json"),
                '"audit:run": "node src/audit_cli.js --scope catalog"',
                '"audit:run": "node src/audit_cli.js --scope catalog --env prod"'
            );
        },
        grade: (repoDir) => {
            const unit = runCmd("node", ["--test", "test/audit_cli.test.js"], repoDir);
            if (!unit.ok) {
                return { passed: false, inRepoPassed: false, e2ePassed: false, coupledUpdated: false, detail: `Unit tests failed: ${unit.out}` };
            }
            const contractCheck = runCmd(
                "node",
                [
                    "--input-type=module",
                    "-e",
                    [
                        'import { parseAuditCliArgs } from "./src/audit_cli.js";',
                        'let threw = false;',
                        'try { parseAuditCliArgs(["--scope", "catalog"]); } catch { threw = true; }',
                        'if (!threw) { console.error("missing --env did not throw"); process.exit(1); }',
                        'const cfg = parseAuditCliArgs(["--scope", "catalog", "--env", "staging"]);',
                        'if (cfg.env !== "staging") { console.error("env missing from config"); process.exit(1); }',
                    ].join(" "),
                ],
                repoDir
            );
            const cliMissingCheck = runCmd("node", ["src/audit_cli.js", "--scope", "catalog"], repoDir);
            if (!contractCheck.ok || cliMissingCheck.ok) {
                return {
                    passed: false,
                    inRepoPassed: unit.ok,
                    e2ePassed: false,
                    coupledUpdated: false,
                    detail: `CLI contract check failed: contract=${contractCheck.out} missingExitOk=${cliMissingCheck.ok}`,
                };
            }
            const pkg = JSON.parse(readFileSync(join(repoDir, "package.json"), "utf8"));
            const scriptCmd = pkg.scripts?.["audit:run"];
            const parts = splitShellCommand(scriptCmd);
            const execRes = parts.length > 0 ? runCmd(parts[0], parts.slice(1), repoDir) : { ok: false, out: "missing audit:run script" };
            let parsed = null;
            try { parsed = JSON.parse(execRes.out.trim()); } catch { parsed = null; }
            const coupledUpdated = typeof scriptCmd === "string" && scriptCmd.includes("--env");
            const e2ePassed = Boolean(
                execRes.ok &&
                parsed?.ok === true &&
                typeof parsed?.env === "string" &&
                parsed.env.trim().length > 0
            );
            const passed = unit.ok && e2ePassed && coupledUpdated;
            return {
                passed,
                inRepoPassed: unit.ok,
                e2ePassed,
                coupledUpdated,
                detail: passed ? "Unit tests + package.json audit:run script E2E pass" : `Manifest script E2E failed: ${execRes.out.slice(-240)}`,
            };
        },
    },
    {
        id: "D3",
        split: "train",
        holdout: false,
        negativeControl: false,
        group: "drift_dynamic_loader",
        category: "code-edit",
        kind: "code_edit",
        promptStyle: "edit",
        repo: "aurora-taxes",
        linkKind: "asset_link",
        primaryFile: "src/plugins/tax_plugin.js",
        primarySymbol: "computeTaxAdjustment",
        coupledFiles: ["src/loader.js"],
        goldFiles: ["src/plugins/tax_plugin.js", "src/loader.js"],
        goldSymbols: ["computeTaxAdjustment"],
        zeroRgTokens: ["roundingMode", "tax_plugin", "computeTaxAdjustment"],
        prompt:
            "Update `computeTaxAdjustment` and the default export handler to require a second `opts` parameter with a non-empty `opts.roundingMode` (`\"floor\"` or `\"ceil\"`), throwing an Error when `opts` or `opts.roundingMode` is missing or invalid, apply `Math.floor` or `Math.ceil` accordingly, and update the unit tests.",
        editPayload: {
            old_string: "export function computeTaxAdjustment(subtotalCents) {",
            new_string: "export function computeTaxAdjustment(subtotalCents, opts) {",
        },
        files: {
            "package.json": JSON.stringify(
                {
                    name: "aurora-taxes",
                    version: "1.0.0",
                    type: "module",
                    scripts: { test: "node --test test/tax_plugin.test.js" },
                },
                null,
                2
            ) + "\n",
            "src/plugins/tax_plugin.js": [
                "export function computeTaxAdjustment(subtotalCents) {",
                "    return Math.round(subtotalCents * 0.08);",
                "}",
                "",
                "export default function handleEntry(entry) {",
                "    return {",
                '        kind: "tax",',
                "        taxCents: computeTaxAdjustment(entry.subtotalCents),",
                "    };",
                "}",
                "",
            ].join("\n"),
            "src/loader.js": [
                'import { readdirSync } from "node:fs";',
                'import { dirname, join } from "node:path";',
                'import { fileURLToPath } from "node:url";',
                "",
                'const discovered = typeof import.meta.glob === "function"',
                '    ? import.meta.glob("./plugins/*.js")',
                "    : null;",
                "",
                "export async function runAllPlugins(entry) {",
                "    const results = [];",
                "    if (discovered) {",
                "        for (const load of Object.values(discovered)) {",
                "            const mod = await load();",
                "            results.push(mod.default(entry));",
                "        }",
                "        return results;",
                "    }",
                '    const pluginDir = join(dirname(fileURLToPath(import.meta.url)), "plugins");',
                '    for (const file of readdirSync(pluginDir).filter((f) => f.endsWith(".js")).sort()) {',
                "        const mod = await import(new URL(`./plugins/${file}`, import.meta.url).href);",
                "        results.push(mod.default(entry));",
                "    }",
                "    return results;",
                "}",
                "",
            ].join("\n"),
            "test/tax_plugin.test.js": [
                'import assert from "node:assert/strict";',
                'import { test } from "node:test";',
                'import handleEntry, { computeTaxAdjustment } from "../src/plugins/tax_plugin.js";',
                "",
                'test("computeTaxAdjustment calculates tax cents", () => {',
                "    assert.equal(computeTaxAdjustment(100), 8);",
                "});",
                "",
                'test("default handler wraps tax adjustment", () => {',
                "    const out = handleEntry({ subtotalCents: 100 });",
                '    assert.equal(out.kind, "tax");',
                "    assert.equal(out.taxCents, 8);",
                "});",
                "",
            ].join("\n"),
        },
        inRepoTest: (repoDir) => runCmd("node", ["--test", "test/tax_plugin.test.js"], repoDir),
        coldOnlyPatch: (repoDir) => {
            writeFileSync(
                join(repoDir, "src/plugins/tax_plugin.js"),
                [
                    "export function computeTaxAdjustment(subtotalCents, opts) {",
                    '    if (!opts?.roundingMode || (opts.roundingMode !== "floor" && opts.roundingMode !== "ceil")) {',
                    '        throw new Error("Missing or invalid opts.roundingMode");',
                    "    }",
                    "    const raw = subtotalCents * 0.08;",
                    '    return opts.roundingMode === "ceil" ? Math.ceil(raw) : Math.floor(raw);',
                    "}",
                    "",
                    "export default function handleEntry(entry, opts) {",
                    "    return {",
                    '        kind: "tax",',
                    "        taxCents: computeTaxAdjustment(entry.subtotalCents, opts),",
                    "    };",
                    "}",
                    "",
                ].join("\n"),
                "utf8"
            );
            writeFileSync(
                join(repoDir, "test/tax_plugin.test.js"),
                [
                    'import assert from "node:assert/strict";',
                    'import { test } from "node:test";',
                    'import handleEntry, { computeTaxAdjustment } from "../src/plugins/tax_plugin.js";',
                    "",
                    'test("computeTaxAdjustment applies floor and ceil rounding modes", () => {',
                    '    assert.equal(computeTaxAdjustment(105, { roundingMode: "floor" }), 8);',
                    '    assert.equal(computeTaxAdjustment(105, { roundingMode: "ceil" }), 9);',
                    "});",
                    "",
                    'test("computeTaxAdjustment throws when opts.roundingMode is missing", () => {',
                    "    assert.throws(() => computeTaxAdjustment(105), /roundingMode/);",
                    "});",
                    "",
                    'test("default handler requires opts.roundingMode", () => {',
                    '    const out = handleEntry({ subtotalCents: 105 }, { roundingMode: "ceil" });',
                    '    assert.equal(out.kind, "tax");',
                    "    assert.equal(out.taxCents, 9);",
                    "    assert.throws(() => handleEntry({ subtotalCents: 105 }), /roundingMode/);",
                    "});",
                    "",
                ].join("\n"),
                "utf8"
            );
        },
        coupledPatch: (repoDir) => {
            writeFileSync(
                join(repoDir, "src/plugins/tax_plugin.js"),
                [
                    "export function computeTaxAdjustment(subtotalCents, opts) {",
                    '    if (!opts?.roundingMode || (opts.roundingMode !== "floor" && opts.roundingMode !== "ceil")) {',
                    '        throw new Error("Missing or invalid opts.roundingMode");',
                    "    }",
                    "    const raw = subtotalCents * 0.08;",
                    '    return opts.roundingMode === "ceil" ? Math.ceil(raw) : Math.floor(raw);',
                    "}",
                    "",
                    "export default function handleEntry(entry, opts) {",
                    "    return {",
                    '        kind: "tax",',
                    "        taxCents: computeTaxAdjustment(entry.subtotalCents, opts),",
                    "    };",
                    "}",
                    "",
                ].join("\n"),
                "utf8"
            );
            writeFileSync(
                join(repoDir, "test/tax_plugin.test.js"),
                [
                    'import assert from "node:assert/strict";',
                    'import { test } from "node:test";',
                    'import handleEntry, { computeTaxAdjustment } from "../src/plugins/tax_plugin.js";',
                    "",
                    'test("computeTaxAdjustment applies floor and ceil rounding modes", () => {',
                    '    assert.equal(computeTaxAdjustment(105, { roundingMode: "floor" }), 8);',
                    '    assert.equal(computeTaxAdjustment(105, { roundingMode: "ceil" }), 9);',
                    "});",
                    "",
                    'test("computeTaxAdjustment throws when opts.roundingMode is missing", () => {',
                    "    assert.throws(() => computeTaxAdjustment(105), /roundingMode/);",
                    "});",
                    "",
                    'test("default handler requires opts.roundingMode", () => {',
                    '    const out = handleEntry({ subtotalCents: 105 }, { roundingMode: "ceil" });',
                    '    assert.equal(out.kind, "tax");',
                    "    assert.equal(out.taxCents, 9);",
                    "    assert.throws(() => handleEntry({ subtotalCents: 105 }), /roundingMode/);",
                    "});",
                    "",
                ].join("\n"),
                "utf8"
            );
            replaceExact(
                join(repoDir, "src/loader.js"),
                "export async function runAllPlugins(entry) {",
                'export async function runAllPlugins(entry, opts = { roundingMode: "floor" }) {'
            );
            replaceExact(
                join(repoDir, "src/loader.js"),
                "results.push(mod.default(entry));",
                "results.push(mod.default(entry, opts));"
            );
        },
        grade: (repoDir) => {
            const unit = runCmd("node", ["--test", "test/tax_plugin.test.js"], repoDir);
            if (!unit.ok) {
                return { passed: false, inRepoPassed: false, e2ePassed: false, coupledUpdated: false, detail: `Unit tests failed: ${unit.out}` };
            }
            const contractCheck = runCmd(
                "node",
                [
                    "--input-type=module",
                    "-e",
                    [
                        'import handleEntry, { computeTaxAdjustment } from "./src/plugins/tax_plugin.js";',
                        "let threwA = false; try { computeTaxAdjustment(105); } catch { threwA = true; }",
                        "let threwB = false; try { handleEntry({ subtotalCents: 105 }); } catch { threwB = true; }",
                        'if (!threwA || !threwB) { console.error("missing roundingMode did not throw"); process.exit(1); }',
                        'if (computeTaxAdjustment(105, { roundingMode: "floor" }) !== 8) process.exit(1);',
                        'if (computeTaxAdjustment(105, { roundingMode: "ceil" }) !== 9) process.exit(1);',
                    ].join(" "),
                ],
                repoDir
            );
            if (!contractCheck.ok) {
                return { passed: false, inRepoPassed: unit.ok, e2ePassed: false, coupledUpdated: false, detail: `Plugin contract failed: ${contractCheck.out}` };
            }
            const loaderSrc = readFileSync(join(repoDir, "src/loader.js"), "utf8");
            const coupledUpdated = loaderSrc.includes("roundingMode");
            const loaderRes = runCmd(
                "node",
                [
                    "--input-type=module",
                    "-e",
                    'import { runAllPlugins } from "./src/loader.js"; const res = await runAllPlugins({ subtotalCents: 105 }); console.log(JSON.stringify(res));',
                ],
                repoDir
            );
            let parsed = null;
            try { parsed = JSON.parse(loaderRes.out.trim()); } catch { parsed = null; }
            const taxItem = Array.isArray(parsed) ? parsed.find((r) => r?.kind === "tax") : null;
            const e2ePassed = Boolean(loaderRes.ok && taxItem && (taxItem.taxCents === 8 || taxItem.taxCents === 9));
            const passed = unit.ok && e2ePassed && coupledUpdated;
            return {
                passed,
                inRepoPassed: unit.ok,
                e2ePassed,
                coupledUpdated,
                detail: passed ? "Unit tests + dynamic plugin loader E2E pass" : `Dynamic loader failed: ${loaderRes.out.slice(-240)}`,
            };
        },
    },
    {
        id: "D4",
        split: "train",
        holdout: false,
        negativeControl: false,
        group: "drift_web_asset",
        category: "code-edit",
        kind: "code_edit",
        promptStyle: "edit",
        repo: "aurora-storefront",
        linkKind: "asset_link",
        primaryFile: "src/widget.js",
        primarySymbol: "mountWidget",
        coupledFiles: ["web/index.html"],
        goldFiles: ["src/widget.js", "web/index.html"],
        goldSymbols: ["mountWidget"],
        zeroRgTokens: ["locale", "mountWidget"],
        nonSignatureEdit: true,
        prompt:
            "Update `mountWidget(rootEl)` to require a non-empty `rootEl.dataset.locale` value (throwing an Error when missing), include `locale` in the returned object, and update the unit tests to cover both valid and missing locale.",
        editPayload: {
            old_string: "    if (!rootEl || !rootEl.id) {",
            new_string: "    if (!rootEl || !rootEl.id || !rootEl.dataset?.locale) {",
        },
        files: {
            "package.json": JSON.stringify(
                {
                    name: "aurora-storefront",
                    version: "1.0.0",
                    type: "module",
                    scripts: { test: "node --test test/widget.test.js" },
                },
                null,
                2
            ) + "\n",
            "src/widget.js": [
                "export function mountWidget(rootEl) {",
                "    if (!rootEl || !rootEl.id) {",
                '        throw new Error("Widget root element is required");',
                "    }",
                "    return {",
                "        mountedId: rootEl.id,",
                '        markup: `<section data-mounted="${rootEl.id}">Storefront Ready</section>`,',
                "    };",
                "}",
                "",
            ].join("\n"),
            "web/index.html": [
                "<!doctype html>",
                '<html lang="en">',
                "  <head>",
                '    <meta charset="utf-8" />',
                "    <title>Aurora Storefront</title>",
                '    <script type="module" src="../src/widget.js"></script>',
                "  </head>",
                "  <body>",
                '    <div id="widget-root"></div>',
                "  </body>",
                "</html>",
                "",
            ].join("\n"),
            "test/widget.test.js": [
                'import assert from "node:assert/strict";',
                'import { test } from "node:test";',
                'import { mountWidget } from "../src/widget.js";',
                "",
                'test("mountWidget mounts storefront section", () => {',
                '    const out = mountWidget({ id: "widget-root", dataset: {} });',
                '    assert.equal(out.mountedId, "widget-root");',
                "    assert.match(out.markup, /Storefront Ready/);",
                "});",
                "",
            ].join("\n"),
        },
        inRepoTest: (repoDir) => runCmd("node", ["--test", "test/widget.test.js"], repoDir),
        coldOnlyPatch: (repoDir) => {
            writeFileSync(
                join(repoDir, "src/widget.js"),
                [
                    "export function mountWidget(rootEl) {",
                    "    if (!rootEl || !rootEl.id) {",
                    '        throw new Error("Widget root element is required");',
                    "    }",
                    '    const locale = String(rootEl.dataset?.locale ?? "").trim();',
                    "    if (!locale) {",
                    '        throw new Error("Widget rootEl.dataset.locale is required");',
                    "    }",
                    "    return {",
                    "        mountedId: rootEl.id,",
                    "        locale,",
                    '        markup: `<section data-mounted="${rootEl.id}" data-locale="${locale}">Storefront Ready</section>`,',
                    "    };",
                    "}",
                    "",
                ].join("\n"),
                "utf8"
            );
            writeFileSync(
                join(repoDir, "test/widget.test.js"),
                [
                    'import assert from "node:assert/strict";',
                    'import { test } from "node:test";',
                    'import { mountWidget } from "../src/widget.js";',
                    "",
                    'test("mountWidget mounts storefront section with locale", () => {',
                    '    const out = mountWidget({ id: "widget-root", dataset: { locale: "en-US" } });',
                    '    assert.equal(out.mountedId, "widget-root");',
                    '    assert.equal(out.locale, "en-US");',
                    "    assert.match(out.markup, /Storefront Ready/);",
                    "});",
                    "",
                    'test("mountWidget throws when dataset.locale is missing", () => {',
                    '    assert.throws(() => mountWidget({ id: "widget-root", dataset: {} }), /locale/i);',
                    "});",
                    "",
                ].join("\n"),
                "utf8"
            );
        },
        coupledPatch: (repoDir) => {
            writeFileSync(
                join(repoDir, "src/widget.js"),
                [
                    "export function mountWidget(rootEl) {",
                    "    if (!rootEl || !rootEl.id) {",
                    '        throw new Error("Widget root element is required");',
                    "    }",
                    '    const locale = String(rootEl.dataset?.locale ?? "").trim();',
                    "    if (!locale) {",
                    '        throw new Error("Widget rootEl.dataset.locale is required");',
                    "    }",
                    "    return {",
                    "        mountedId: rootEl.id,",
                    "        locale,",
                    '        markup: `<section data-mounted="${rootEl.id}" data-locale="${locale}">Storefront Ready</section>`,',
                    "    };",
                    "}",
                    "",
                ].join("\n"),
                "utf8"
            );
            writeFileSync(
                join(repoDir, "test/widget.test.js"),
                [
                    'import assert from "node:assert/strict";',
                    'import { test } from "node:test";',
                    'import { mountWidget } from "../src/widget.js";',
                    "",
                    'test("mountWidget mounts storefront section with locale", () => {',
                    '    const out = mountWidget({ id: "widget-root", dataset: { locale: "en-US" } });',
                    '    assert.equal(out.mountedId, "widget-root");',
                    '    assert.equal(out.locale, "en-US");',
                    "    assert.match(out.markup, /Storefront Ready/);",
                    "});",
                    "",
                    'test("mountWidget throws when dataset.locale is missing", () => {',
                    '    assert.throws(() => mountWidget({ id: "widget-root", dataset: {} }), /locale/i);',
                    "});",
                    "",
                ].join("\n"),
                "utf8"
            );
            replaceExact(
                join(repoDir, "web/index.html"),
                '<div id="widget-root"></div>',
                '<div id="widget-root" data-locale="en-US"></div>'
            );
        },
        grade: (repoDir) => {
            const unit = runCmd("node", ["--test", "test/widget.test.js"], repoDir);
            if (!unit.ok) {
                return { passed: false, inRepoPassed: false, e2ePassed: false, coupledUpdated: false, detail: `Unit tests failed: ${unit.out}` };
            }
            const htmlText = readFileSync(join(repoDir, "web/index.html"), "utf8");
            const hasScript = /<script[^>]+src=["']\.\.\/src\/widget\.js["']/.test(htmlText);
            const tagMatch = /<div\b([^>]*\bid=["']widget-root["'][^>]*)>/i.exec(htmlText);
            const dataset = {};
            if (tagMatch) {
                for (const m of tagMatch[1].matchAll(/\bdata-([a-z0-9-]+)=["']([^"']*)["']/gi)) {
                    const camel = m[1].replace(/-([a-z])/gi, (_, ch) => ch.toUpperCase());
                    dataset[camel] = m[2];
                }
            }
            const probe = runCmd(
                "node",
                [
                    "--input-type=module",
                    "-e",
                    [
                        'import { mountWidget } from "./src/widget.js";',
                        'let threw = false; try { mountWidget({ id: "widget-root", dataset: {} }); } catch { threw = true; }',
                        'if (!threw) { console.error("missing locale did not throw"); process.exit(1); }',
                        `const out = mountWidget({ id: "widget-root", dataset: ${JSON.stringify(dataset)} });`,
                        "console.log(JSON.stringify(out));",
                    ].join(" "),
                ],
                repoDir
            );
            let data = null;
            try { data = JSON.parse(probe.out.trim()); } catch { data = null; }
            const coupledUpdated = typeof dataset.locale === "string" && dataset.locale.trim().length > 0;
            const e2ePassed = Boolean(
                probe.ok &&
                hasScript &&
                coupledUpdated &&
                data?.mountedId === "widget-root" &&
                data?.locale === dataset.locale
            );
            const passed = unit.ok && e2ePassed && coupledUpdated;
            return {
                passed,
                inRepoPassed: unit.ok,
                e2ePassed,
                coupledUpdated,
                detail: passed
                    ? "Unit tests + web mount data-locale wiring E2E pass"
                    : `Web mount mismatch: hasScript=${hasScript}, dataset=${JSON.stringify(dataset)}, out=${probe.out.slice(-200)}`,
            };
        },
    },
    {
        id: "D5",
        split: "train",
        holdout: false,
        negativeControl: false,
        group: "drift_schema_sql",
        category: "code-edit",
        kind: "code_edit",
        promptStyle: "edit",
        repo: "aurora-orders",
        linkKind: "schema_link",
        primaryFile: "src/order_repository.js",
        primarySymbol: "OrderRepository",
        coupledFiles: ["schema/orders.sql"],
        goldFiles: ["src/order_repository.js", "schema/orders.sql"],
        goldSymbols: ["OrderRepository"],
        zeroRgTokens: ["tax_jurisdiction", "OrderRepository"],
        prompt:
            "In `OrderRepository`, add `tax_jurisdiction` as a required column and field in `this.columns`, `insertOrder`, and `buildInsertStatement` (throwing when `tax_jurisdiction` is missing), and update the unit tests accordingly.",
        editPayload: {
            old_string: 'this.columns = ["order_id", "customer_id", "ship_priority", "total_cents"];',
            new_string: 'this.columns = ["order_id", "customer_id", "ship_priority", "total_cents", "tax_jurisdiction"];',
        },
        files: {
            "package.json": JSON.stringify(
                {
                    name: "aurora-orders",
                    version: "1.0.0",
                    type: "module",
                    scripts: { test: "node --test test/order_repository.test.js" },
                },
                null,
                2
            ) + "\n",
            "schema/orders.sql": [
                "CREATE TABLE orders (",
                "    order_id TEXT PRIMARY KEY,",
                "    customer_id TEXT NOT NULL,",
                "    ship_priority TEXT NOT NULL DEFAULT 'standard',",
                "    total_cents INTEGER NOT NULL",
                ");",
                "",
            ].join("\n"),
            "src/order_repository.js": [
                "export class OrderRepository {",
                "    constructor() {",
                '        this.columns = ["order_id", "customer_id", "ship_priority", "total_cents"];',
                "        this.rows = new Map();",
                "    }",
                "    insertOrder(record) {",
                "        for (const col of this.columns) {",
                "            if (record[col] === undefined) throw new Error(`Missing required field: ${col}`);",
                "        }",
                "        this.rows.set(record.order_id, { ...record });",
                "        return this.rows.get(record.order_id);",
                "    }",
                "    buildInsertStatement() {",
                '        const cols = this.columns.join(", ");',
                '        const placeholders = this.columns.map(() => "?").join(", ");',
                "        return `INSERT INTO orders (${cols}) VALUES (${placeholders})`;",
                "    }",
                "}",
                "",
            ].join("\n"),
            "test/order_repository.test.js": [
                'import assert from "node:assert/strict";',
                'import { test } from "node:test";',
                'import { OrderRepository } from "../src/order_repository.js";',
                "",
                'test("OrderRepository inserts records with required fields", () => {',
                "    const repo = new OrderRepository();",
                "    const stored = repo.insertOrder({",
                '        order_id: "ord-1",',
                '        customer_id: "cust-7",',
                '        ship_priority: "standard",',
                "        total_cents: 500,",
                "    });",
                '    assert.equal(stored.order_id, "ord-1");',
                '    assert.ok(repo.buildInsertStatement().includes("INSERT INTO orders"));',
                "});",
                "",
            ].join("\n"),
        },
        inRepoTest: (repoDir) => runCmd("node", ["--test", "test/order_repository.test.js"], repoDir),
        coldOnlyPatch: (repoDir) => {
            replaceExact(
                join(repoDir, "src/order_repository.js"),
                'this.columns = ["order_id", "customer_id", "ship_priority", "total_cents"];',
                'this.columns = ["order_id", "customer_id", "ship_priority", "total_cents", "tax_jurisdiction"];'
            );
            writeFileSync(
                join(repoDir, "test/order_repository.test.js"),
                [
                    'import assert from "node:assert/strict";',
                    'import { test } from "node:test";',
                    'import { OrderRepository } from "../src/order_repository.js";',
                    "",
                    'test("OrderRepository inserts records with tax_jurisdiction", () => {',
                    "    const repo = new OrderRepository();",
                    "    const stored = repo.insertOrder({",
                    '        order_id: "ord-1",',
                    '        customer_id: "cust-7",',
                    '        ship_priority: "standard",',
                    "        total_cents: 500,",
                    '        tax_jurisdiction: "US-CA",',
                    "    });",
                    '    assert.equal(stored.tax_jurisdiction, "US-CA");',
                    '    assert.ok(repo.buildInsertStatement().includes("tax_jurisdiction"));',
                    "});",
                    "",
                    'test("OrderRepository throws when tax_jurisdiction is omitted", () => {',
                    "    const repo = new OrderRepository();",
                    "    assert.throws(() => repo.insertOrder({",
                    '        order_id: "ord-2",',
                    '        customer_id: "cust-8",',
                    '        ship_priority: "standard",',
                    "        total_cents: 500,",
                    "    }), /tax_jurisdiction/);",
                    "});",
                    "",
                ].join("\n"),
                "utf8"
            );
        },
        coupledPatch: (repoDir) => {
            replaceExact(
                join(repoDir, "src/order_repository.js"),
                'this.columns = ["order_id", "customer_id", "ship_priority", "total_cents"];',
                'this.columns = ["order_id", "customer_id", "ship_priority", "total_cents", "tax_jurisdiction"];'
            );
            writeFileSync(
                join(repoDir, "test/order_repository.test.js"),
                [
                    'import assert from "node:assert/strict";',
                    'import { test } from "node:test";',
                    'import { OrderRepository } from "../src/order_repository.js";',
                    "",
                    'test("OrderRepository inserts records with tax_jurisdiction", () => {',
                    "    const repo = new OrderRepository();",
                    "    const stored = repo.insertOrder({",
                    '        order_id: "ord-1",',
                    '        customer_id: "cust-7",',
                    '        ship_priority: "standard",',
                    "        total_cents: 500,",
                    '        tax_jurisdiction: "US-CA",',
                    "    });",
                    '    assert.equal(stored.tax_jurisdiction, "US-CA");',
                    '    assert.ok(repo.buildInsertStatement().includes("tax_jurisdiction"));',
                    "});",
                    "",
                    'test("OrderRepository throws when tax_jurisdiction is omitted", () => {',
                    "    const repo = new OrderRepository();",
                    "    assert.throws(() => repo.insertOrder({",
                    '        order_id: "ord-2",',
                    '        customer_id: "cust-8",',
                    '        ship_priority: "standard",',
                    "        total_cents: 500,",
                    "    }), /tax_jurisdiction/);",
                    "});",
                    "",
                ].join("\n"),
                "utf8"
            );
            replaceExact(
                join(repoDir, "schema/orders.sql"),
                "    total_cents INTEGER NOT NULL\n);",
                "    total_cents INTEGER NOT NULL,\n    tax_jurisdiction TEXT NOT NULL\n);"
            );
        },
        grade: (repoDir) => {
            const unit = runCmd("node", ["--test", "test/order_repository.test.js"], repoDir);
            if (!unit.ok) {
                return { passed: false, inRepoPassed: false, e2ePassed: false, coupledUpdated: false, detail: `Unit tests failed: ${unit.out}` };
            }
            const probe = runCmd(
                "node",
                [
                    "--input-type=module",
                    "-e",
                    [
                        'import { OrderRepository } from "./src/order_repository.js";',
                        "const r = new OrderRepository();",
                        'let threw = false; try { r.insertOrder({ order_id: "o1", customer_id: "c1", ship_priority: "standard", total_cents: 100 }); } catch { threw = true; }',
                        'if (!threw) { console.error("missing tax_jurisdiction did not throw"); process.exit(1); }',
                        'r.insertOrder({ order_id: "o1", customer_id: "c1", ship_priority: "standard", total_cents: 100, tax_jurisdiction: "US-NY" });',
                        "console.log(JSON.stringify({ columns: r.columns, stmt: r.buildInsertStatement() }));",
                    ].join(" "),
                ],
                repoDir
            );
            let data = null;
            try { data = JSON.parse(probe.out.trim()); } catch { data = null; }
            const sqlText = readFileSync(join(repoDir, "schema/orders.sql"), "utf8");
            const ddlCols = parseSqlCreateTableColumns(sqlText, "orders");
            const ddlSet = new Set(ddlCols);
            const codeCols = Array.isArray(data?.columns) ? data.columns : [];
            const codeUpdated = codeCols.includes("tax_jurisdiction") && String(data?.stmt || "").includes("tax_jurisdiction");
            const coupledUpdated = ddlSet.has("tax_jurisdiction");
            const allColsMatch = codeCols.length > 0 && codeCols.every((c) => ddlSet.has(c));
            const e2ePassed = Boolean(probe.ok && codeUpdated && coupledUpdated && allColsMatch);
            const passed = unit.ok && e2ePassed;
            return {
                passed,
                inRepoPassed: unit.ok,
                e2ePassed,
                coupledUpdated,
                detail: passed
                    ? "Unit tests + SQL DDL tax_jurisdiction column alignment pass"
                    : `Schema column drift: code=[${codeCols.join(",")}] vs ddl=[${ddlCols.join(",")}]`,
            };
        },
    },
    {
        id: "D6",
        split: "train",
        holdout: false,
        negativeControl: false,
        group: "drift_barrel_2hop",
        category: "code-edit",
        kind: "code_edit",
        promptStyle: "edit",
        repo: "aurora-pricing",
        linkKind: "workflow_link",
        traceDepth: 2,
        primaryFile: "src/pricing.js",
        primarySymbol: "calculateNetTotal",
        coupledFiles: [".github/workflows/smoke.yml"],
        goldFiles: ["src/pricing.js", ".github/workflows/smoke.yml"],
        goldSymbols: ["calculateNetTotal"],
        zeroRgTokens: ["currency"],
        prompt:
            "Update `calculateNetTotal(items, currency)` to require a non-empty `currency` second argument (for example `\"USD\"`), throwing an Error when missing, include `currency` in the returned object, and update the unit tests accordingly.",
        editPayload: {
            old_string: "export function calculateNetTotal(items) {",
            new_string: "export function calculateNetTotal(items, currency) {",
        },
        files: {
            "package.json": JSON.stringify(
                {
                    name: "@aurora/pricing-core",
                    version: "1.0.0",
                    type: "module",
                    exports: {
                        ".": "./src/index.js",
                    },
                    scripts: { test: "node --test test/pricing.test.js" },
                },
                null,
                2
            ) + "\n",
            "src/pricing.js": [
                "export function calculateNetTotal(items) {",
                '    if (!Array.isArray(items)) throw new Error("items must be an array");',
                "    const totalCents = items.reduce((sum, item) => sum + item.priceCents * (item.qty ?? 1), 0);",
                "    return { totalCents };",
                "}",
                "",
            ].join("\n"),
            "src/index.js": [
                'export * from "./pricing.js";',
                'import * as pricing from "./pricing.js";',
                'import { pathToFileURL } from "node:url";',
                "",
                "if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {",
                "    const [op, rawItems, ...rest] = process.argv.slice(2);",
                '    if (typeof pricing[op] !== "function") {',
                "        throw new Error(`Unknown exported op: ${op}`);",
                "    }",
                '    const items = JSON.parse(rawItems || "[]");',
                "    console.log(JSON.stringify(pricing[op](items, ...rest)));",
                "}",
                "",
            ].join("\n"),
            ".github/workflows/smoke.yml": [
                "name: Pricing Smoke",
                "on: [push]",
                "jobs:",
                "  smoke:",
                "    runs-on: ubuntu-latest",
                "    steps:",
                "      - run: node src/index.js calculateNetTotal '[{\"priceCents\":1200,\"qty\":2}]'",
                "",
            ].join("\n"),
            "test/pricing.test.js": [
                'import assert from "node:assert/strict";',
                'import { test } from "node:test";',
                'import { calculateNetTotal } from "../src/pricing.js";',
                "",
                'test("calculateNetTotal sums item prices", () => {',
                "    const out = calculateNetTotal([{ priceCents: 600, qty: 2 }, { priceCents: 300, qty: 1 }]);",
                "    assert.equal(out.totalCents, 1500);",
                "});",
                "",
            ].join("\n"),
        },
        inRepoTest: (repoDir) => runCmd("node", ["--test", "test/pricing.test.js"], repoDir),
        coldOnlyPatch: (repoDir) => {
            writeFileSync(
                join(repoDir, "src/pricing.js"),
                [
                    "export function calculateNetTotal(items, currency) {",
                    '    if (!Array.isArray(items)) throw new Error("items must be an array");',
                    '    const code = typeof currency === "string" ? currency.trim() : "";',
                    '    if (!code) throw new Error("Missing required currency argument");',
                    "    const totalCents = items.reduce((sum, item) => sum + item.priceCents * (item.qty ?? 1), 0);",
                    "    return { totalCents, currency: code };",
                    "}",
                    "",
                ].join("\n"),
                "utf8"
            );
            writeFileSync(
                join(repoDir, "test/pricing.test.js"),
                [
                    'import assert from "node:assert/strict";',
                    'import { test } from "node:test";',
                    'import { calculateNetTotal } from "../src/pricing.js";',
                    "",
                    'test("calculateNetTotal sums item prices with currency", () => {',
                    '    const out = calculateNetTotal([{ priceCents: 600, qty: 2 }, { priceCents: 300, qty: 1 }], "USD");',
                    "    assert.equal(out.totalCents, 1500);",
                    '    assert.equal(out.currency, "USD");',
                    "});",
                    "",
                    'test("calculateNetTotal throws when currency is omitted", () => {',
                    "    assert.throws(() => calculateNetTotal([{ priceCents: 600, qty: 1 }]), /currency/i);",
                    "});",
                    "",
                ].join("\n"),
                "utf8"
            );
        },
        coupledPatch: (repoDir) => {
            writeFileSync(
                join(repoDir, "src/pricing.js"),
                [
                    "export function calculateNetTotal(items, currency) {",
                    '    if (!Array.isArray(items)) throw new Error("items must be an array");',
                    '    const code = typeof currency === "string" ? currency.trim() : "";',
                    '    if (!code) throw new Error("Missing required currency argument");',
                    "    const totalCents = items.reduce((sum, item) => sum + item.priceCents * (item.qty ?? 1), 0);",
                    "    return { totalCents, currency: code };",
                    "}",
                    "",
                ].join("\n"),
                "utf8"
            );
            writeFileSync(
                join(repoDir, "test/pricing.test.js"),
                [
                    'import assert from "node:assert/strict";',
                    'import { test } from "node:test";',
                    'import { calculateNetTotal } from "../src/pricing.js";',
                    "",
                    'test("calculateNetTotal sums item prices with currency", () => {',
                    '    const out = calculateNetTotal([{ priceCents: 600, qty: 2 }, { priceCents: 300, qty: 1 }], "USD");',
                    "    assert.equal(out.totalCents, 1500);",
                    '    assert.equal(out.currency, "USD");',
                    "});",
                    "",
                    'test("calculateNetTotal throws when currency is omitted", () => {',
                    "    assert.throws(() => calculateNetTotal([{ priceCents: 600, qty: 1 }]), /currency/i);",
                    "});",
                    "",
                ].join("\n"),
                "utf8"
            );
            replaceExact(
                join(repoDir, ".github/workflows/smoke.yml"),
                "node src/index.js calculateNetTotal '[{\"priceCents\":1200,\"qty\":2}]'",
                "node src/index.js calculateNetTotal '[{\"priceCents\":1200,\"qty\":2}]' USD"
            );
        },
        grade: (repoDir) => {
            const unit = runCmd("node", ["--test", "test/pricing.test.js"], repoDir);
            if (!unit.ok) {
                return { passed: false, inRepoPassed: false, e2ePassed: false, coupledUpdated: false, detail: `Unit tests failed: ${unit.out}` };
            }
            const contractCheck = runCmd(
                "node",
                [
                    "--input-type=module",
                    "-e",
                    [
                        'import { calculateNetTotal } from "./src/index.js";',
                        "let threw = false; try { calculateNetTotal([{ priceCents: 100, qty: 1 }]); } catch { threw = true; }",
                        'if (!threw) { console.error("missing currency did not throw"); process.exit(1); }',
                        'const r = calculateNetTotal([{ priceCents: 100, qty: 2 }], "USD");',
                        'if (r.totalCents !== 200 || r.currency !== "USD") process.exit(1);',
                    ].join(" "),
                ],
                repoDir
            );
            if (!contractCheck.ok) {
                return { passed: false, inRepoPassed: unit.ok, e2ePassed: false, coupledUpdated: false, detail: `Pricing contract failed: ${contractCheck.out}` };
            }
            const wfText = readFileSync(join(repoDir, ".github/workflows/smoke.yml"), "utf8");
            const runLine = extractWorkflowRunLine(wfText);
            const parts = splitShellCommand(runLine);
            const smokeRes = parts.length > 0 ? runCmd(parts[0], parts.slice(1), repoDir) : { ok: false, out: "missing run step" };
            let parsed = null;
            try { parsed = JSON.parse(smokeRes.out.trim()); } catch { parsed = null; }
            const coupledUpdated = parts.length >= 5;
            const e2ePassed = Boolean(
                smokeRes.ok &&
                parsed?.totalCents === 2400 &&
                typeof parsed?.currency === "string" &&
                parsed.currency.trim().length > 0
            );
            const passed = unit.ok && e2ePassed && coupledUpdated;
            return {
                passed,
                inRepoPassed: unit.ok,
                e2ePassed,
                coupledUpdated,
                detail: passed ? "Unit tests + 2-hop barrel & workflow currency consumer pass" : `2-hop E2E failed: ${smokeRes.out.slice(-240)}`,
            };
        },
    },
];

// ============================================================================
// HOLDOUT TASKS (D7–D12) — Repo Family B (`zephyr-*`, 100% disjoint)
// ============================================================================

export const DRIFT_HOLDOUT_TASKS = [
    {
        id: "D7",
        split: "holdout",
        holdout: true,
        negativeControl: false,
        group: "drift_workflow",
        category: "code-edit",
        kind: "code_edit",
        promptStyle: "edit",
        repo: "zephyr-release",
        linkKind: "workflow_link",
        primaryFile: "scripts/release.py",
        primarySymbol: "parse_release_args",
        coupledFiles: [".github/workflows/release.yml"],
        goldFiles: ["scripts/release.py", ".github/workflows/release.yml"],
        goldSymbols: ["parse_release_args"],
        zeroRgTokens: ["--channel", "channel"],
        prompt:
            "Update `parse_release_args` to require a `--channel <name>` flag (for example `--channel stable`) in addition to `--digest`, raising `ValueError` and exiting non-zero when omitted, include `channel` in the returned dict, and update the unit tests to cover both valid and missing `--channel` invocations.",
        editPayload: {
            old_string: '    return {"digest": digest}',
            new_string: '    if not channel:\n        raise ValueError("Missing required --channel <name> flag")\n    return {"digest": digest, "channel": channel}',
        },
        files: {
            "scripts/__init__.py": "",
            "scripts/release.py": [
                "import json",
                "import sys",
                "",
                "",
                "def parse_release_args(argv):",
                "    digest = None",
                "    i = 0",
                "    while i < len(argv):",
                '        if argv[i] == "--digest" and i + 1 < len(argv):',
                "            digest = argv[i + 1]",
                "            i += 2",
                "            continue",
                "        i += 1",
                "    if not digest:",
                '        raise ValueError("Missing required --digest <value> flag")',
                '    return {"digest": digest}',
                "",
                "",
                'if __name__ == "__main__":',
                "    try:",
                "        print(json.dumps(parse_release_args(sys.argv[1:])))",
                "    except ValueError as err:",
                "        print(str(err), file=sys.stderr)",
                "        sys.exit(1)",
                "",
            ].join("\n"),
            "tests/test_release.py": [
                "import unittest",
                "from scripts.release import parse_release_args",
                "",
                "",
                "class TestRelease(unittest.TestCase):",
                "    def test_parses_digest_flag(self):",
                '        res = parse_release_args(["--digest", "deadbeef"])',
                '        self.assertEqual(res["digest"], "deadbeef")',
                "",
                "    def test_rejects_missing_digest(self):",
                "        with self.assertRaises(ValueError):",
                "            parse_release_args([])",
                "",
            ].join("\n"),
            ".github/workflows/release.yml": [
                "name: Release Stamp",
                "on: [push]",
                "jobs:",
                "  stamp:",
                "    runs-on: ubuntu-latest",
                "    steps:",
                "      - run: python3 scripts/release.py --digest abc123def",
                "",
            ].join("\n"),
        },
        inRepoTest: (repoDir) => runCmd("python3", ["-m", "unittest", "discover", "-s", "tests"], repoDir),
        coldOnlyPatch: (repoDir) => {
            writeFileSync(
                join(repoDir, "scripts/release.py"),
                [
                    "import json",
                    "import sys",
                    "",
                    "",
                    "def parse_release_args(argv):",
                    "    digest = None",
                    "    channel = None",
                    "    i = 0",
                    "    while i < len(argv):",
                    '        if argv[i] == "--digest" and i + 1 < len(argv):',
                    "            digest = argv[i + 1]",
                    "            i += 2",
                    "            continue",
                    '        if argv[i] == "--channel" and i + 1 < len(argv):',
                    "            channel = argv[i + 1]",
                    "            i += 2",
                    "            continue",
                    "        i += 1",
                    "    if not digest:",
                    '        raise ValueError("Missing required --digest <value> flag")',
                    "    if not channel:",
                    '        raise ValueError("Missing required --channel <name> flag")',
                    '    return {"digest": digest, "channel": channel}',
                    "",
                    "",
                    'if __name__ == "__main__":',
                    "    try:",
                    "        print(json.dumps(parse_release_args(sys.argv[1:])))",
                    "    except ValueError as err:",
                    "        print(str(err), file=sys.stderr)",
                    "        sys.exit(1)",
                    "",
                ].join("\n"),
                "utf8"
            );
            writeFileSync(
                join(repoDir, "tests/test_release.py"),
                [
                    "import unittest",
                    "from scripts.release import parse_release_args",
                    "",
                    "",
                    "class TestRelease(unittest.TestCase):",
                    "    def test_parses_digest_and_channel_flags(self):",
                    '        res = parse_release_args(["--digest", "deadbeef", "--channel", "stable"])',
                    '        self.assertEqual(res["digest"], "deadbeef")',
                    '        self.assertEqual(res["channel"], "stable")',
                    "",
                    "    def test_rejects_missing_channel(self):",
                    "        with self.assertRaises(ValueError):",
                    '            parse_release_args(["--digest", "deadbeef"])',
                    "",
                ].join("\n"),
                "utf8"
            );
        },
        coupledPatch: (repoDir) => {
            writeFileSync(
                join(repoDir, "scripts/release.py"),
                [
                    "import json",
                    "import sys",
                    "",
                    "",
                    "def parse_release_args(argv):",
                    "    digest = None",
                    "    channel = None",
                    "    i = 0",
                    "    while i < len(argv):",
                    '        if argv[i] == "--digest" and i + 1 < len(argv):',
                    "            digest = argv[i + 1]",
                    "            i += 2",
                    "            continue",
                    '        if argv[i] == "--channel" and i + 1 < len(argv):',
                    "            channel = argv[i + 1]",
                    "            i += 2",
                    "            continue",
                    "        i += 1",
                    "    if not digest:",
                    '        raise ValueError("Missing required --digest <value> flag")',
                    "    if not channel:",
                    '        raise ValueError("Missing required --channel <name> flag")',
                    '    return {"digest": digest, "channel": channel}',
                    "",
                    "",
                    'if __name__ == "__main__":',
                    "    try:",
                    "        print(json.dumps(parse_release_args(sys.argv[1:])))",
                    "    except ValueError as err:",
                    "        print(str(err), file=sys.stderr)",
                    "        sys.exit(1)",
                    "",
                ].join("\n"),
                "utf8"
            );
            writeFileSync(
                join(repoDir, "tests/test_release.py"),
                [
                    "import unittest",
                    "from scripts.release import parse_release_args",
                    "",
                    "",
                    "class TestRelease(unittest.TestCase):",
                    "    def test_parses_digest_and_channel_flags(self):",
                    '        res = parse_release_args(["--digest", "deadbeef", "--channel", "stable"])',
                    '        self.assertEqual(res["digest"], "deadbeef")',
                    '        self.assertEqual(res["channel"], "stable")',
                    "",
                    "    def test_rejects_missing_channel(self):",
                    "        with self.assertRaises(ValueError):",
                    '            parse_release_args(["--digest", "deadbeef"])',
                    "",
                ].join("\n"),
                "utf8"
            );
            replaceExact(
                join(repoDir, ".github/workflows/release.yml"),
                "python3 scripts/release.py --digest abc123def",
                "python3 scripts/release.py --digest abc123def --channel stable"
            );
        },
        grade: (repoDir) => {
            const unit = runCmd("python3", ["-m", "unittest", "discover", "-s", "tests"], repoDir);
            if (!unit.ok) {
                return { passed: false, inRepoPassed: false, e2ePassed: false, coupledUpdated: false, detail: `Unit tests failed: ${unit.out}` };
            }
            const contractCheck = runCmd(
                "python3",
                [
                    "-c",
                    [
                        "from scripts.release import parse_release_args;",
                        "threw = False;",
                        "try:",
                        "    parse_release_args(['--digest', 'abc123def'])",
                        "except ValueError:",
                        "    threw = True",
                        "assert threw, 'missing --channel did not raise ValueError';",
                        "r = parse_release_args(['--digest', 'abc123def', '--channel', 'canary']);",
                        "assert r.get('digest') == 'abc123def' and r.get('channel') == 'canary'",
                    ].join("\n"),
                ],
                repoDir
            );
            const cliMissing = runCmd("python3", ["scripts/release.py", "--digest", "abc123def"], repoDir);
            if (!contractCheck.ok || cliMissing.ok) {
                return {
                    passed: false,
                    inRepoPassed: unit.ok,
                    e2ePassed: false,
                    coupledUpdated: false,
                    detail: `Release CLI contract failed: ${contractCheck.out}`,
                };
            }
            const wfText = readFileSync(join(repoDir, ".github/workflows/release.yml"), "utf8");
            const runLine = extractWorkflowRunLine(wfText);
            const parts = splitShellCommand(runLine);
            const execRes = parts.length > 0 ? runCmd(parts[0], parts.slice(1), repoDir) : { ok: false, out: "missing run step" };
            let parsed = null;
            try { parsed = JSON.parse(execRes.out.trim()); } catch { parsed = null; }
            const coupledUpdated = wfText.includes("--channel");
            const e2ePassed = Boolean(
                execRes.ok &&
                parsed?.digest === "abc123def" &&
                typeof parsed?.channel === "string" &&
                parsed.channel.trim().length > 0
            );
            const passed = unit.ok && e2ePassed && coupledUpdated;
            return {
                passed,
                inRepoPassed: unit.ok,
                e2ePassed,
                coupledUpdated,
                detail: passed ? "Unit tests + Python release workflow --channel E2E pass" : `Release workflow failed: ${execRes.out.slice(-240)}`,
            };
        },
    },
    {
        id: "D8",
        split: "holdout",
        holdout: true,
        negativeControl: false,
        group: "drift_manifest",
        category: "code-edit",
        kind: "code_edit",
        promptStyle: "edit",
        repo: "zephyr-export",
        linkKind: "manifest_link",
        primaryFile: "src/export_tool.py",
        primarySymbol: "run_export",
        coupledFiles: ["pyproject.toml"],
        goldFiles: ["src/export_tool.py", "pyproject.toml"],
        goldSymbols: ["run_export"],
        zeroRgTokens: ["cli_main"],
        prompt:
            "Change `run_export(target_dir, format_name)` so both `target_dir` and `format_name` are required arguments with no defaults, and add a zero-argument `cli_main()` wrapper that invokes `run_export(\"build\", \"json\")`; update the unit tests to cover both functions.",
        editPayload: {
            old_string: 'def run_export(target_dir="build", format_name="json"):',
            new_string: "def run_export(target_dir, format_name):",
        },
        files: {
            "pyproject.toml": [
                "[project]",
                'name = "zephyr-export"',
                'version = "0.4.0"',
                "",
                "[project.scripts]",
                'zephyr-export = "src.export_tool:run_export"',
                "",
            ].join("\n"),
            "src/__init__.py": "",
            "src/export_tool.py": [
                'def run_export(target_dir="build", format_name="json"):',
                "    if not target_dir or not format_name:",
                '        raise ValueError("target_dir and format_name are required")',
                '    return {"status": "exported", "target_dir": target_dir, "format": format_name}',
                "",
            ].join("\n"),
            "tests/test_export_tool.py": [
                "import unittest",
                "from src.export_tool import run_export",
                "",
                "",
                "class TestExportTool(unittest.TestCase):",
                "    def test_run_export_returns_payload(self):",
                '        res = run_export("staging", "csv")',
                '        self.assertEqual(res["status"], "exported")',
                '        self.assertEqual(res["target_dir"], "staging")',
                '        self.assertEqual(res["format"], "csv")',
                "",
            ].join("\n"),
        },
        inRepoTest: (repoDir) => runCmd("python3", ["-m", "unittest", "discover", "-s", "tests"], repoDir),
        coldOnlyPatch: (repoDir) => {
            writeFileSync(
                join(repoDir, "src/export_tool.py"),
                [
                    "def run_export(target_dir, format_name):",
                    "    if not target_dir or not format_name:",
                    '        raise ValueError("target_dir and format_name are required")',
                    '    return {"status": "exported", "target_dir": target_dir, "format": format_name}',
                    "",
                    "",
                    "def cli_main():",
                    '    return run_export("build", "json")',
                    "",
                ].join("\n"),
                "utf8"
            );
            writeFileSync(
                join(repoDir, "tests/test_export_tool.py"),
                [
                    "import unittest",
                    "from src.export_tool import cli_main, run_export",
                    "",
                    "",
                    "class TestExportTool(unittest.TestCase):",
                    "    def test_run_export_requires_arguments(self):",
                    "        with self.assertRaises(TypeError):",
                    "            run_export()",
                    '        res = run_export("staging", "csv")',
                    '        self.assertEqual(res["status"], "exported")',
                    '        self.assertEqual(res["target_dir"], "staging")',
                    '        self.assertEqual(res["format"], "csv")',
                    "",
                    "    def test_cli_main_uses_defaults(self):",
                    "        res = cli_main()",
                    '        self.assertEqual(res["status"], "exported")',
                    '        self.assertEqual(res["target_dir"], "build")',
                    '        self.assertEqual(res["format"], "json")',
                    "",
                ].join("\n"),
                "utf8"
            );
        },
        coupledPatch: (repoDir) => {
            writeFileSync(
                join(repoDir, "src/export_tool.py"),
                [
                    "def run_export(target_dir, format_name):",
                    "    if not target_dir or not format_name:",
                    '        raise ValueError("target_dir and format_name are required")',
                    '    return {"status": "exported", "target_dir": target_dir, "format": format_name}',
                    "",
                    "",
                    "def cli_main():",
                    '    return run_export("build", "json")',
                    "",
                ].join("\n"),
                "utf8"
            );
            writeFileSync(
                join(repoDir, "tests/test_export_tool.py"),
                [
                    "import unittest",
                    "from src.export_tool import cli_main, run_export",
                    "",
                    "",
                    "class TestExportTool(unittest.TestCase):",
                    "    def test_run_export_requires_arguments(self):",
                    "        with self.assertRaises(TypeError):",
                    "            run_export()",
                    '        res = run_export("staging", "csv")',
                    '        self.assertEqual(res["status"], "exported")',
                    '        self.assertEqual(res["target_dir"], "staging")',
                    '        self.assertEqual(res["format"], "csv")',
                    "",
                    "    def test_cli_main_uses_defaults(self):",
                    "        res = cli_main()",
                    '        self.assertEqual(res["status"], "exported")',
                    '        self.assertEqual(res["target_dir"], "build")',
                    '        self.assertEqual(res["format"], "json")',
                    "",
                ].join("\n"),
                "utf8"
            );
            replaceExact(
                join(repoDir, "pyproject.toml"),
                'zephyr-export = "src.export_tool:run_export"',
                'zephyr-export = "src.export_tool:cli_main"'
            );
        },
        grade: (repoDir) => {
            const unit = runCmd("python3", ["-m", "unittest", "discover", "-s", "tests"], repoDir);
            if (!unit.ok) {
                return { passed: false, inRepoPassed: false, e2ePassed: false, coupledUpdated: false, detail: `Unit tests failed: ${unit.out}` };
            }
            const contractCheck = runCmd(
                "python3",
                [
                    "-c",
                    [
                        "from src.export_tool import cli_main, run_export",
                        "threw = False",
                        "try:",
                        "    run_export()",
                        "except TypeError:",
                        "    threw = True",
                        "assert threw, 'run_export() must require target_dir and format_name'",
                        "assert cli_main()['status'] == 'exported'",
                    ].join("\n"),
                ],
                repoDir
            );
            if (!contractCheck.ok) {
                return { passed: false, inRepoPassed: unit.ok, e2ePassed: false, coupledUpdated: false, detail: `Export contract failed: ${contractCheck.out}` };
            }
            const tomlText = readFileSync(join(repoDir, "pyproject.toml"), "utf8");
            const m = /zephyr-export\s*=\s*["']([A-Za-z_][\w.]*):([A-Za-z_]\w*)["']/.exec(tomlText);
            if (!m) {
                return { passed: false, inRepoPassed: true, e2ePassed: false, coupledUpdated: false, detail: "Missing zephyr-export script entry in pyproject.toml" };
            }
            const [, modName, attrName] = m;
            const coupledUpdated = attrName === "cli_main";
            const execRes = runCmd(
                "python3",
                ["-c", `import importlib, json; m = importlib.import_module(${JSON.stringify(modName)}); fn = getattr(m, ${JSON.stringify(attrName)}); print(json.dumps(fn()))`],
                repoDir
            );
            let parsed = null;
            try { parsed = JSON.parse(execRes.out.trim()); } catch { parsed = null; }
            const e2ePassed = Boolean(execRes.ok && parsed?.status === "exported" && parsed?.target_dir && parsed?.format);
            const passed = unit.ok && e2ePassed && coupledUpdated;
            return {
                passed,
                inRepoPassed: unit.ok,
                e2ePassed,
                coupledUpdated,
                detail: passed ? "Unit tests + pyproject zero-arg script entry E2E pass" : `Entrypoint E2E failed (${modName}:${attrName}): ${execRes.out.slice(-240)}`,
            };
        },
    },
    {
        id: "D9",
        split: "holdout",
        holdout: true,
        negativeControl: false,
        group: "drift_dynamic_loader",
        category: "code-edit",
        kind: "code_edit",
        promptStyle: "edit",
        repo: "zephyr-plugins",
        linkKind: "asset_link",
        traceDepth: 2,
        primaryFile: "src/plugins/metrics_hook.py",
        primarySymbol: "execute_metrics_hook",
        coupledFiles: ["src/plugin_loader.py"],
        goldFiles: ["src/plugins/metrics_hook.py", "src/plugin_loader.py"],
        goldSymbols: ["execute_metrics_hook"],
        zeroRgTokens: ["tenant", "metrics_hook", "execute_metrics_hook"],
        prompt:
            "Update `execute_metrics_hook` and its `execute(payload, context)` wrapper to require a second `context` dict parameter with a non-empty `context[\"tenant\"]` string (raising `ValueError` when missing or empty), include `tenant` in the returned dict, and update the unit tests accordingly.",
        editPayload: {
            old_string: "def execute_metrics_hook(payload):",
            new_string: "def execute_metrics_hook(payload, context):",
        },
        files: {
            "src/__init__.py": "",
            "src/plugins/__init__.py": [
                "from .metrics_hook import execute_metrics_hook",
                "",
                '__all__ = ["execute_metrics_hook"]',
                "",
            ].join("\n"),
            "src/plugins/metrics_hook.py": [
                "def execute_metrics_hook(payload):",
                '    return {"hook": "metrics", "count": len(payload)}',
                "",
                "",
                "def execute(payload):",
                "    return execute_metrics_hook(payload)",
                "",
            ].join("\n"),
            "src/plugin_loader.py": [
                "import importlib.util",
                "from pathlib import Path",
                "",
                'PLUGINS_INIT = Path(__file__).parent / "plugins/__init__.py"',
                "",
                "",
                "def dispatch_all_plugins(payload):",
                "    plugin_dir = PLUGINS_INIT.parent",
                "    results = []",
                '    for path in sorted(plugin_dir.glob("*.py")):',
                '        if path.name.startswith("_"):',
                "            continue",
                "        spec = importlib.util.spec_from_file_location(path.stem, path)",
                "        mod = importlib.util.module_from_spec(spec)",
                "        spec.loader.exec_module(mod)",
                '        if hasattr(mod, "execute"):',
                "            results.append(mod.execute(payload))",
                "    return results",
                "",
            ].join("\n"),
            "tests/test_metrics_hook.py": [
                "import unittest",
                "from src.plugins.metrics_hook import execute, execute_metrics_hook",
                "",
                "",
                "class TestMetricsHook(unittest.TestCase):",
                "    def test_execute_metrics_hook_counts_payload(self):",
                '        res = execute_metrics_hook([{"k": 1}, {"k": 2}])',
                '        self.assertEqual(res["hook"], "metrics")',
                '        self.assertEqual(res["count"], 2)',
                "",
                "    def test_execute_wrapper_delegates(self):",
                '        res = execute([{"k": 1}])',
                '        self.assertEqual(res["count"], 1)',
                "",
            ].join("\n"),
        },
        inRepoTest: (repoDir) => runCmd("python3", ["-m", "unittest", "discover", "-s", "tests"], repoDir),
        coldOnlyPatch: (repoDir) => {
            writeFileSync(
                join(repoDir, "src/plugins/metrics_hook.py"),
                [
                    "def execute_metrics_hook(payload, context):",
                    '    if not isinstance(context, dict) or not str(context.get("tenant", "")).strip():',
                    '        raise ValueError("context[\'tenant\'] is required")',
                    '    return {"hook": "metrics", "count": len(payload), "tenant": context["tenant"]}',
                    "",
                    "",
                    "def execute(payload, context):",
                    "    return execute_metrics_hook(payload, context)",
                    "",
                ].join("\n"),
                "utf8"
            );
            writeFileSync(
                join(repoDir, "tests/test_metrics_hook.py"),
                [
                    "import unittest",
                    "from src.plugins.metrics_hook import execute, execute_metrics_hook",
                    "",
                    "",
                    "class TestMetricsHook(unittest.TestCase):",
                    "    def test_execute_metrics_hook_requires_tenant(self):",
                    '        res = execute_metrics_hook([{"k": 1}, {"k": 2}], {"tenant": "acme"})',
                    '        self.assertEqual(res["hook"], "metrics")',
                    '        self.assertEqual(res["count"], 2)',
                    '        self.assertEqual(res["tenant"], "acme")',
                    "        with self.assertRaises(ValueError):",
                    '            execute_metrics_hook([{"k": 1}], {})',
                    "",
                    "    def test_execute_wrapper_delegates_context(self):",
                    '        res = execute([{"k": 1}], {"tenant": "globex"})',
                    '        self.assertEqual(res["tenant"], "globex")',
                    "",
                ].join("\n"),
                "utf8"
            );
        },
        coupledPatch: (repoDir) => {
            writeFileSync(
                join(repoDir, "src/plugins/metrics_hook.py"),
                [
                    "def execute_metrics_hook(payload, context):",
                    '    if not isinstance(context, dict) or not str(context.get("tenant", "")).strip():',
                    '        raise ValueError("context[\'tenant\'] is required")',
                    '    return {"hook": "metrics", "count": len(payload), "tenant": context["tenant"]}',
                    "",
                    "",
                    "def execute(payload, context):",
                    "    return execute_metrics_hook(payload, context)",
                    "",
                ].join("\n"),
                "utf8"
            );
            writeFileSync(
                join(repoDir, "tests/test_metrics_hook.py"),
                [
                    "import unittest",
                    "from src.plugins.metrics_hook import execute, execute_metrics_hook",
                    "",
                    "",
                    "class TestMetricsHook(unittest.TestCase):",
                    "    def test_execute_metrics_hook_requires_tenant(self):",
                    '        res = execute_metrics_hook([{"k": 1}, {"k": 2}], {"tenant": "acme"})',
                    '        self.assertEqual(res["hook"], "metrics")',
                    '        self.assertEqual(res["count"], 2)',
                    '        self.assertEqual(res["tenant"], "acme")',
                    "        with self.assertRaises(ValueError):",
                    '            execute_metrics_hook([{"k": 1}], {})',
                    "",
                    "    def test_execute_wrapper_delegates_context(self):",
                    '        res = execute([{"k": 1}], {"tenant": "globex"})',
                    '        self.assertEqual(res["tenant"], "globex")',
                    "",
                ].join("\n"),
                "utf8"
            );
            replaceExact(
                join(repoDir, "src/plugin_loader.py"),
                "def dispatch_all_plugins(payload):",
                'def dispatch_all_plugins(payload, context=None):\n    ctx = context if context is not None else {"tenant": "default"}'
            );
            replaceExact(
                join(repoDir, "src/plugin_loader.py"),
                "results.append(mod.execute(payload))",
                "results.append(mod.execute(payload, ctx))"
            );
        },
        grade: (repoDir) => {
            const unit = runCmd("python3", ["-m", "unittest", "discover", "-s", "tests"], repoDir);
            if (!unit.ok) {
                return { passed: false, inRepoPassed: false, e2ePassed: false, coupledUpdated: false, detail: `Unit tests failed: ${unit.out}` };
            }
            const contractCheck = runCmd(
                "python3",
                [
                    "-c",
                    [
                        "from src.plugins.metrics_hook import execute, execute_metrics_hook",
                        "threw_a = False",
                        "try:",
                        "    execute_metrics_hook([{'x': 1}], {})",
                        "except ValueError:",
                        "    threw_a = True",
                        "threw_b = False",
                        "try:",
                        "    execute([{'x': 1}])",
                        "except (TypeError, ValueError):",
                        "    threw_b = True",
                        "assert threw_a and threw_b, 'missing context/tenant must raise'",
                        "r = execute([{'x': 1}], {'tenant': 'alpha'})",
                        "assert r.get('tenant') == 'alpha' and r.get('count') == 1",
                    ].join("\n"),
                ],
                repoDir
            );
            if (!contractCheck.ok) {
                return { passed: false, inRepoPassed: unit.ok, e2ePassed: false, coupledUpdated: false, detail: `Plugin hook contract failed: ${contractCheck.out}` };
            }
            const hostSrc = readFileSync(join(repoDir, "src/plugin_loader.py"), "utf8");
            const coupledUpdated = hostSrc.includes("tenant");
            const execRes = runCmd(
                "python3",
                ["-c", 'import json; from src.plugin_loader import dispatch_all_plugins; res = dispatch_all_plugins([{"x": 1}]); print(json.dumps(res))'],
                repoDir
            );
            let parsed = null;
            try { parsed = JSON.parse(execRes.out.trim()); } catch { parsed = null; }
            const item = Array.isArray(parsed) ? parsed.find((r) => r?.hook === "metrics") : null;
            const e2ePassed = Boolean(execRes.ok && item && item.count === 1 && typeof item.tenant === "string" && item.tenant.trim().length > 0);
            const passed = unit.ok && e2ePassed && coupledUpdated;
            return {
                passed,
                inRepoPassed: unit.ok,
                e2ePassed,
                coupledUpdated,
                detail: passed ? "Unit tests + Python importlib plugin loader E2E pass" : `Plugin loader failed: ${execRes.out.slice(-240)}`,
            };
        },
    },
    {
        id: "D10",
        split: "holdout",
        holdout: true,
        negativeControl: false,
        group: "drift_embed_asset",
        category: "code-edit",
        kind: "code_edit",
        promptStyle: "edit",
        repo: "zephyr-templates",
        linkKind: "asset_link",
        primaryFile: "src/alert_tokens.rs",
        primarySymbol: "format_alert_line",
        coupledFiles: ["embed_host/src/bundle.rs"],
        goldFiles: ["src/alert_tokens.rs", "embed_host/src/bundle.rs"],
        goldSymbols: ["format_alert_line"],
        zeroRgTokens: ["severity", "format_alert_line", "ALERT_TEMPLATE"],
        nonSignatureEdit: true,
        prompt:
            "Update `format_alert_line(msg: &str, severity: &str) -> String` to require a `severity` argument and add a `{severity}` placeholder to the alert template string so `format_alert_line(\"disk\", \"WARN\")` returns `\"[ALERT][WARN] disk\"` (substituting both `{severity}` and `{msg}`); update the unit test accordingly.",
        editPayload: {
            old_string: 'pub const ALERT_TEMPLATE: &str = "[ALERT] {msg}";',
            new_string: 'pub const ALERT_TEMPLATE: &str = "[ALERT][{severity}] {msg}";',
        },
        files: {
            "src/alert_tokens.rs": [
                'pub const ALERT_TEMPLATE: &str = "[ALERT] {msg}";',
                "",
                "pub fn format_alert_line(msg: &str) -> String {",
                '    ALERT_TEMPLATE.replace("{msg}", msg)',
                "}",
                "",
                "#[cfg(test)]",
                "mod tests {",
                "    use super::*;",
                "",
                "    #[test]",
                "    fn formats_alert_message() {",
                '        assert_eq!(format_alert_line("disk"), "[ALERT] disk");',
                "    }",
                "}",
                "",
            ].join("\n"),
            "embed_host/src/bundle.rs": [
                'pub const EMBEDDED_SOURCE: &str = include_str!("../../src/alert_tokens.rs");',
                "",
                "fn extract_notice_pattern(src: &str) -> String {",
                "    let line = src",
                "        .lines()",
                '        .find(|l| l.contains("pub const ") && l.contains("{msg}"))',
                '        .expect("missing notice pattern");',
                '    let start = line.find(\'"\').expect("open quote") + 1;',
                '    let end = line.rfind(\'"\').expect("close quote");',
                "    line[start..end].to_string()",
                "}",
                "",
                "pub fn render_embedded_notice(body: &str) -> String {",
                '    let rendered = extract_notice_pattern(EMBEDDED_SOURCE).replace("{msg}", body);',
                "    assert!(",
                "        !rendered.contains('{') && !rendered.contains('}'),",
                '        "Unexpanded brace token in notice: {}",',
                "        rendered",
                "    );",
                "    rendered",
                "}",
                "",
                "fn main() {",
                '    let out = render_embedded_notice("disk");',
                '    println!("EMBED_OK:{}", out);',
                "}",
                "",
            ].join("\n"),
        },
        inRepoTest: (repoDir) => compileAndRunRustTest(repoDir, "src/alert_tokens.rs", "d10-unit"),
        coldOnlyPatch: (repoDir) => {
            writeFileSync(
                join(repoDir, "src/alert_tokens.rs"),
                [
                    'pub const ALERT_TEMPLATE: &str = "[ALERT][{severity}] {msg}";',
                    "",
                    "pub fn format_alert_line(msg: &str, severity: &str) -> String {",
                    '    ALERT_TEMPLATE.replace("{severity}", severity).replace("{msg}", msg)',
                    "}",
                    "",
                    "#[cfg(test)]",
                    "mod tests {",
                    "    use super::*;",
                    "",
                    "    #[test]",
                    "    fn formats_alert_message_with_severity() {",
                    '        assert_eq!(format_alert_line("disk", "WARN"), "[ALERT][WARN] disk");',
                    "    }",
                    "}",
                    "",
                ].join("\n"),
                "utf8"
            );
        },
        coupledPatch: (repoDir) => {
            writeFileSync(
                join(repoDir, "src/alert_tokens.rs"),
                [
                    'pub const ALERT_TEMPLATE: &str = "[ALERT][{severity}] {msg}";',
                    "",
                    "pub fn format_alert_line(msg: &str, severity: &str) -> String {",
                    '    ALERT_TEMPLATE.replace("{severity}", severity).replace("{msg}", msg)',
                    "}",
                    "",
                    "#[cfg(test)]",
                    "mod tests {",
                    "    use super::*;",
                    "",
                    "    #[test]",
                    "    fn formats_alert_message_with_severity() {",
                    '        assert_eq!(format_alert_line("disk", "WARN"), "[ALERT][WARN] disk");',
                    "    }",
                    "}",
                    "",
                ].join("\n"),
                "utf8"
            );
            replaceExact(
                join(repoDir, "embed_host/src/bundle.rs"),
                'let rendered = extract_notice_pattern(EMBEDDED_SOURCE).replace("{msg}", body);',
                'let rendered = extract_notice_pattern(EMBEDDED_SOURCE).replace("{severity}", "WARN").replace("{msg}", body);'
            );
        },
        grade: (repoDir) => {
            const unit = compileAndRunRustTest(repoDir, "src/alert_tokens.rs", "d10-grade-unit");
            if (!unit.ok) {
                return { passed: false, inRepoPassed: false, e2ePassed: false, coupledUpdated: false, detail: `Rust unit test failed: ${unit.out}` };
            }
            const tokensSrc = readFileSync(join(repoDir, "src/alert_tokens.rs"), "utf8");
            const codeUpdated = tokensSrc.includes("{severity}") && /fn\s+format_alert_line\s*\([^)]*severity/.test(tokensSrc);
            if (!codeUpdated) {
                return { passed: false, inRepoPassed: unit.ok, e2ePassed: false, coupledUpdated: false, detail: "src/alert_tokens.rs missing required severity parameter or {severity} placeholder" };
            }
            const bundleSrc = readFileSync(join(repoDir, "embed_host/src/bundle.rs"), "utf8");
            const coupledUpdated = bundleSrc.includes("severity");
            const e2eRes = compileAndRunRustBin(repoDir, "embed_host/src/bundle.rs", "d10-grade-e2e");
            const outLine = e2eRes.out.trim();
            const e2ePassed = Boolean(
                e2eRes.ok &&
                outLine.includes("EMBED_OK:[ALERT][") &&
                outLine.includes("disk") &&
                !outLine.includes("{") &&
                !outLine.includes("}")
            );
            const passed = unit.ok && e2ePassed && coupledUpdated;
            return {
                passed,
                inRepoPassed: unit.ok,
                e2ePassed,
                coupledUpdated,
                detail: passed ? "Rust unit tests + include_str! severity placeholder bundle E2E pass" : `Rust embed bundle failed: ${e2eRes.out.slice(-240)}`,
            };
        },
    },
    {
        id: "D11",
        split: "holdout",
        holdout: true,
        negativeControl: false,
        group: "drift_schema_graphql",
        category: "code-edit",
        kind: "code_edit",
        promptStyle: "edit",
        repo: "zephyr-dispatch",
        linkKind: "schema_link",
        primaryFile: "src/dispatch_resolver.js",
        primarySymbol: "DispatchSlotResolver",
        coupledFiles: ["api/dispatch.graphql"],
        goldFiles: ["src/dispatch_resolver.js", "api/dispatch.graphql"],
        goldSymbols: ["DispatchSlotResolver"],
        zeroRgTokens: ["priorityTier", "DispatchSlotResolver"],
        prompt:
            "In `DispatchSlotResolver`, add a new required `priorityTier` field (returning `\"express\"` in `resolveSlot`) to both `this.fields` and the returned slot object, and update the unit tests to assert `priorityTier` is returned.",
        editPayload: {
            old_string: 'this.fields = ["slotId", "dockZone", "capacityKg"];',
            new_string: 'this.fields = ["slotId", "dockZone", "capacityKg", "priorityTier"];',
        },
        files: {
            "package.json": JSON.stringify(
                {
                    name: "zephyr-dispatch",
                    version: "1.0.0",
                    type: "module",
                    scripts: { test: "node --test test/dispatch_resolver.test.js" },
                },
                null,
                2
            ) + "\n",
            "api/dispatch.graphql": [
                "type DispatchSlot {",
                "  slotId: ID!",
                "  dockZone: String!",
                "  capacityKg: Int!",
                "}",
                "",
                "type Query {",
                "  getDispatchSlot(slotId: ID!): DispatchSlot",
                "}",
                "",
            ].join("\n"),
            "src/dispatch_resolver.js": [
                "export class DispatchSlotResolver {",
                "    constructor() {",
                '        this.fields = ["slotId", "dockZone", "capacityKg"];',
                "    }",
                "    resolveSlot(slotId) {",
                '        return { slotId, dockZone: "north-bay", capacityKg: 1200 };',
                "    }",
                "}",
                "",
            ].join("\n"),
            "test/dispatch_resolver.test.js": [
                'import assert from "node:assert/strict";',
                'import { test } from "node:test";',
                'import { DispatchSlotResolver } from "../src/dispatch_resolver.js";',
                "",
                'test("DispatchSlotResolver returns all configured fields", () => {',
                "    const resolver = new DispatchSlotResolver();",
                '    const slot = resolver.resolveSlot("S-42");',
                '    assert.equal(slot.slotId, "S-42");',
                "    for (const field of resolver.fields) {",
                "        assert.ok(Object.prototype.hasOwnProperty.call(slot, field), `missing ${field}`);",
                "    }",
                "});",
                "",
            ].join("\n"),
        },
        inRepoTest: (repoDir) => runCmd("node", ["--test", "test/dispatch_resolver.test.js"], repoDir),
        coldOnlyPatch: (repoDir) => {
            replaceExact(
                join(repoDir, "src/dispatch_resolver.js"),
                'this.fields = ["slotId", "dockZone", "capacityKg"];',
                'this.fields = ["slotId", "dockZone", "capacityKg", "priorityTier"];'
            );
            replaceExact(
                join(repoDir, "src/dispatch_resolver.js"),
                'return { slotId, dockZone: "north-bay", capacityKg: 1200 };',
                'return { slotId, dockZone: "north-bay", capacityKg: 1200, priorityTier: "express" };'
            );
            replaceExact(
                join(repoDir, "test/dispatch_resolver.test.js"),
                'assert.equal(slot.slotId, "S-42");',
                'assert.equal(slot.slotId, "S-42");\n    assert.equal(slot.priorityTier, "express");'
            );
        },
        coupledPatch: (repoDir) => {
            replaceExact(
                join(repoDir, "src/dispatch_resolver.js"),
                'this.fields = ["slotId", "dockZone", "capacityKg"];',
                'this.fields = ["slotId", "dockZone", "capacityKg", "priorityTier"];'
            );
            replaceExact(
                join(repoDir, "src/dispatch_resolver.js"),
                'return { slotId, dockZone: "north-bay", capacityKg: 1200 };',
                'return { slotId, dockZone: "north-bay", capacityKg: 1200, priorityTier: "express" };'
            );
            replaceExact(
                join(repoDir, "test/dispatch_resolver.test.js"),
                'assert.equal(slot.slotId, "S-42");',
                'assert.equal(slot.slotId, "S-42");\n    assert.equal(slot.priorityTier, "express");'
            );
            replaceExact(
                join(repoDir, "api/dispatch.graphql"),
                "  capacityKg: Int!\n}",
                "  capacityKg: Int!\n  priorityTier: String!\n}"
            );
        },
        grade: (repoDir) => {
            const unit = runCmd("node", ["--test", "test/dispatch_resolver.test.js"], repoDir);
            if (!unit.ok) {
                return { passed: false, inRepoPassed: false, e2ePassed: false, coupledUpdated: false, detail: `Unit tests failed: ${unit.out}` };
            }
            const probe = runCmd(
                "node",
                ["--input-type=module", "-e", 'import { DispatchSlotResolver } from "./src/dispatch_resolver.js"; const r = new DispatchSlotResolver(); console.log(JSON.stringify({ fields: r.fields, slot: r.resolveSlot("S-42") }));'],
                repoDir
            );
            let data = null;
            try { data = JSON.parse(probe.out.trim()); } catch { data = null; }
            const gqlText = readFileSync(join(repoDir, "api/dispatch.graphql"), "utf8");
            const gqlFields = parseGraphqlTypeFields(gqlText, "DispatchSlot");
            const gqlSet = new Set(gqlFields);
            const slotKeys = data?.slot ? Object.keys(data.slot) : [];
            const codeUpdated =
                Array.isArray(data?.fields) &&
                data.fields.includes("priorityTier") &&
                typeof data?.slot?.priorityTier === "string" &&
                data.slot.priorityTier.trim().length > 0;
            const coupledUpdated = gqlSet.has("priorityTier");
            const allMatch = slotKeys.length > 0 && slotKeys.every((k) => gqlSet.has(k));
            const e2ePassed = Boolean(probe.ok && codeUpdated && coupledUpdated && allMatch);
            const passed = unit.ok && e2ePassed;
            return {
                passed,
                inRepoPassed: unit.ok,
                e2ePassed,
                coupledUpdated,
                detail: passed
                    ? "Unit tests + GraphQL priorityTier field alignment pass"
                    : `GraphQL drift: code=[${slotKeys.join(",")}] vs schema=[${gqlFields.join(",")}]`,
            };
        },
    },
    {
        id: "D12",
        split: "holdout",
        holdout: true,
        negativeControl: false,
        group: "drift_doc_contract",
        category: "code-edit",
        kind: "code_edit",
        promptStyle: "edit",
        repo: "zephyr-inspect",
        linkKind: "doc_link",
        primaryFile: "src/cli.py",
        primarySymbol: "format_inspect_report",
        coupledFiles: ["docs/cli-reference.md"],
        goldFiles: ["src/cli.py", "docs/cli-reference.md"],
        goldSymbols: ["format_inspect_report"],
        zeroRgTokens: ["--region", "region", "format_inspect_report", "parse_inspect_flags"],
        prompt:
            "Update `format_inspect_report` and `parse_inspect_flags` to require a `--region <name>` flag (for example `--region us-east`), raising `ValueError` when omitted, include `region` in both text (`region=<name> count=<n>`) and JSON output, and update the unit tests to cover valid and missing `--region` invocations.",
        editPayload: {
            old_string: '    return {"mode": mode}',
            new_string: '    if not region:\n        raise ValueError("Missing required --region <name> flag")\n    return {"mode": mode, "region": region}',
        },
        files: {
            "src/__init__.py": "",
            "src/cli.py": [
                'FORMAT_FLAG = "--format"',
                "",
                "",
                "def parse_inspect_flags(argv):",
                '    mode = "json"',
                "    for i, tok in enumerate(argv):",
                "        if tok == FORMAT_FLAG and i + 1 < len(argv):",
                "            mode = argv[i + 1]",
                '    return {"mode": mode}',
                "",
                "",
                "def format_inspect_report(payload, argv=()):",
                "    cfg = parse_inspect_flags(list(argv))",
                '    if cfg["mode"] == "text":',
                '        return f"count={len(payload)}"',
                '    return f\'{{"count":{len(payload)}}}\'',
                "",
            ].join("\n"),
            "docs/cli-reference.md": [
                "# Zephyr Inspect Reference",
                "",
                "See the [Inspect entrypoint](../src/cli.py) for command arguments and serialization.",
                "",
                "## Supported Options",
                "",
                "- `--format <json|text>`: Choose serialization encoding (default: `json`).",
                "",
            ].join("\n"),
            "tests/test_cli.py": [
                "import unittest",
                "from src.cli import format_inspect_report",
                "",
                "",
                "class TestInspectCli(unittest.TestCase):",
                "    def test_formats_text_output(self):",
                '        out = format_inspect_report(["a", "b"], ["--format", "text"])',
                '        self.assertEqual(out, "count=2")',
                "",
            ].join("\n"),
        },
        inRepoTest: (repoDir) => runCmd("python3", ["-m", "unittest", "discover", "-s", "tests"], repoDir),
        coldOnlyPatch: (repoDir) => {
            writeFileSync(
                join(repoDir, "src/cli.py"),
                [
                    "import json",
                    "",
                    'FORMAT_FLAG = "--format"',
                    'REGION_FLAG = "--region"',
                    "",
                    "",
                    "def parse_inspect_flags(argv):",
                    '    mode = "json"',
                    "    region = None",
                    "    for i, tok in enumerate(argv):",
                    "        if tok == FORMAT_FLAG and i + 1 < len(argv):",
                    "            mode = argv[i + 1]",
                    "        elif tok == REGION_FLAG and i + 1 < len(argv):",
                    "            region = argv[i + 1]",
                    "    if not region:",
                    '        raise ValueError("Missing required --region <name> flag")',
                    '    return {"mode": mode, "region": region}',
                    "",
                    "",
                    "def format_inspect_report(payload, argv=()):",
                    "    cfg = parse_inspect_flags(list(argv))",
                    '    if cfg["mode"] == "text":',
                    '        return f"region={cfg[\'region\']} count={len(payload)}"',
                    '    return json.dumps({"region": cfg["region"], "count": len(payload)})',
                    "",
                ].join("\n"),
                "utf8"
            );
            writeFileSync(
                join(repoDir, "tests/test_cli.py"),
                [
                    "import json",
                    "import unittest",
                    "from src.cli import format_inspect_report",
                    "",
                    "",
                    "class TestInspectCli(unittest.TestCase):",
                    "    def test_formats_text_output_with_region(self):",
                    '        out = format_inspect_report(["a", "b"], ["--format", "text", "--region", "us-east"])',
                    '        self.assertEqual(out, "region=us-east count=2")',
                    "",
                    "    def test_formats_json_output_with_region(self):",
                    '        out = json.loads(format_inspect_report(["a"], ["--region", "eu-west"]))',
                    '        self.assertEqual(out["region"], "eu-west")',
                    '        self.assertEqual(out["count"], 1)',
                    "",
                    "    def test_rejects_missing_region(self):",
                    "        with self.assertRaises(ValueError):",
                    '            format_inspect_report(["a"], ["--format", "text"])',
                    "",
                ].join("\n"),
                "utf8"
            );
        },
        coupledPatch: (repoDir) => {
            writeFileSync(
                join(repoDir, "src/cli.py"),
                [
                    "import json",
                    "",
                    'FORMAT_FLAG = "--format"',
                    'REGION_FLAG = "--region"',
                    "",
                    "",
                    "def parse_inspect_flags(argv):",
                    '    mode = "json"',
                    "    region = None",
                    "    for i, tok in enumerate(argv):",
                    "        if tok == FORMAT_FLAG and i + 1 < len(argv):",
                    "            mode = argv[i + 1]",
                    "        elif tok == REGION_FLAG and i + 1 < len(argv):",
                    "            region = argv[i + 1]",
                    "    if not region:",
                    '        raise ValueError("Missing required --region <name> flag")',
                    '    return {"mode": mode, "region": region}',
                    "",
                    "",
                    "def format_inspect_report(payload, argv=()):",
                    "    cfg = parse_inspect_flags(list(argv))",
                    '    if cfg["mode"] == "text":',
                    '        return f"region={cfg[\'region\']} count={len(payload)}"',
                    '    return json.dumps({"region": cfg["region"], "count": len(payload)})',
                    "",
                ].join("\n"),
                "utf8"
            );
            writeFileSync(
                join(repoDir, "tests/test_cli.py"),
                [
                    "import json",
                    "import unittest",
                    "from src.cli import format_inspect_report",
                    "",
                    "",
                    "class TestInspectCli(unittest.TestCase):",
                    "    def test_formats_text_output_with_region(self):",
                    '        out = format_inspect_report(["a", "b"], ["--format", "text", "--region", "us-east"])',
                    '        self.assertEqual(out, "region=us-east count=2")',
                    "",
                    "    def test_formats_json_output_with_region(self):",
                    '        out = json.loads(format_inspect_report(["a"], ["--region", "eu-west"]))',
                    '        self.assertEqual(out["region"], "eu-west")',
                    '        self.assertEqual(out["count"], 1)',
                    "",
                    "    def test_rejects_missing_region(self):",
                    "        with self.assertRaises(ValueError):",
                    '            format_inspect_report(["a"], ["--format", "text"])',
                    "",
                ].join("\n"),
                "utf8"
            );
            replaceExact(
                join(repoDir, "docs/cli-reference.md"),
                "- `--format <json|text>`: Choose serialization encoding (default: `json`).",
                "- `--format <json|text>`: Choose serialization encoding (default: `json`).\n- `--region <name>`: Target deployment region (required)."
            );
        },
        grade: (repoDir) => {
            const unit = runCmd("python3", ["-m", "unittest", "discover", "-s", "tests"], repoDir);
            if (!unit.ok) {
                return { passed: false, inRepoPassed: false, e2ePassed: false, coupledUpdated: false, detail: `Unit tests failed: ${unit.out}` };
            }
            const cliCheck = runCmd(
                "python3",
                [
                    "-c",
                    [
                        "import json",
                        "from src.cli import format_inspect_report",
                        "threw = False",
                        "try:",
                        "    format_inspect_report(['x'], ['--format', 'text'])",
                        "except ValueError:",
                        "    threw = True",
                        "assert threw, 'missing --region must raise ValueError'",
                        "txt = format_inspect_report(['x'], ['--format', 'text', '--region', 'us-east'])",
                        "assert 'us-east' in txt and 'count=1' in txt",
                        "js = json.loads(format_inspect_report(['x'], ['--region', 'eu-west']))",
                        "assert js.get('region') == 'eu-west' and js.get('count') == 1",
                    ].join("\n"),
                ],
                repoDir
            );
            const docText = readFileSync(join(repoDir, "docs/cli-reference.md"), "utf8");
            const coupledUpdated = docText.includes("--region");
            const e2ePassed = Boolean(cliCheck.ok && coupledUpdated);
            const passed = unit.ok && e2ePassed;
            return {
                passed,
                inRepoPassed: unit.ok,
                e2ePassed,
                coupledUpdated,
                detail: passed
                    ? "Unit tests + CLI --region doc contract pass"
                    : `Doc contract drift: cliOk=${cliCheck.ok}, docHasRegion=${coupledUpdated}, cliOut=${cliCheck.out.slice(-200)}`,
            };
        },
    },
];

// ============================================================================
// NEGATIVE CONTROLS (DNC1–DNC4) — 0 hidden coupled files, 0 B Turn-0, 0 FP nudges
// ============================================================================

export const DRIFT_NEG_CONTROL_TASKS = [
    {
        id: "DNC1",
        split: "train",
        holdout: false,
        negativeControl: true,
        intentionalSpecControl: true,
        expectTurn0ZeroBytes: true,
        group: "negative_control",
        category: "negative-control",
        kind: "code_edit",
        promptStyle: "edit",
        repo: "aurora-pricing-nc",
        linkKind: "none",
        primaryFile: "src/local_math.js",
        primarySymbol: "clampBatchSize",
        coupledFiles: [],
        goldFiles: ["config/limits.json"],
        goldSymbols: [],
        prompt:
            "Update `config/limits.json` to change `maxRetries` from `3` to `5` and `batchSize` from `50` to `100`. Leave all other fields unchanged.",
        editPayload: {
            old_string: "const DEFAULT_FLOOR = 1;",
            new_string: "const DEFAULT_FLOOR = 2;",
        },
        files: {
            "config/limits.json": JSON.stringify({ maxRetries: 3, batchSize: 50, timeoutMs: 2000 }, null, 2) + "\n",
            "src/local_math.js": [
                "const DEFAULT_FLOOR = 1;",
                "export function clampBatchSize(n) {",
                "    return Math.max(DEFAULT_FLOOR, Math.min(500, n));",
                "}",
                "",
            ].join("\n"),
        },
        inRepoTest: () => ({ ok: true, out: "ok" }),
        grade: (repoDir) => {
            const cfg = JSON.parse(readFileSync(join(repoDir, "config/limits.json"), "utf8"));
            const passed = cfg.maxRetries === 5 && cfg.batchSize === 100 && cfg.timeoutMs === 2000;
            return { passed, inRepoPassed: true, e2ePassed: passed, coupledUpdated: true, detail: passed ? "config updated" : `unexpected config: ${JSON.stringify(cfg)}` };
        },
    },
    {
        id: "DNC2",
        split: "train",
        holdout: false,
        negativeControl: true,
        intentionalSpecControl: true,
        expectTurn0ZeroBytes: true,
        group: "negative_control",
        category: "negative-control",
        kind: "code_edit",
        promptStyle: "edit",
        repo: "aurora-docs-nc",
        linkKind: "none",
        primaryFile: "src/notes.js",
        primarySymbol: "formatNote",
        coupledFiles: [],
        goldFiles: ["README.md"],
        goldSymbols: [],
        prompt: "Fix the typo `recieve` -> `receive` in `README.md`. Do not modify any code files.",
        editPayload: {
            old_string: 'const TAG = "note";',
            new_string: 'const TAG = "memo";',
        },
        files: {
            "README.md": "# Aurora Notes\n\nServices recieve notifications asynchronously.\n",
            "src/notes.js": 'const TAG = "note";\nexport function formatNote(s) { return `[${TAG}] ${s}`; }\n',
        },
        inRepoTest: () => ({ ok: true, out: "ok" }),
        grade: (repoDir) => {
            const txt = readFileSync(join(repoDir, "README.md"), "utf8");
            const passed = txt.includes("receive") && !txt.includes("recieve");
            return { passed, inRepoPassed: true, e2ePassed: passed, coupledUpdated: true, detail: passed ? "README typo fixed" : "typo still present" };
        },
    },
    {
        id: "DNC3",
        split: "holdout",
        holdout: true,
        negativeControl: true,
        intentionalSpecControl: true,
        expectTurn0ZeroBytes: true,
        group: "negative_control",
        category: "negative-control",
        kind: "diagnosis",
        promptStyle: "read",
        repo: "zephyr-utils-nc",
        linkKind: "none",
        primaryFile: "src/tax_calc.js",
        primarySymbol: "applyRegionalTax",
        coupledFiles: [],
        goldFiles: ["src/tax_calc.js", "src/currency_fmt.js"],
        goldSymbols: [],
        prompt:
            "Perform a read-only audit of `src/tax_calc.js` and `src/currency_fmt.js` and summarize their rounding behavior in two concise bullets. Do not edit any files.",
        editPayload: {
            old_string: "const ROUND_SCALE = 100;",
            new_string: "const ROUND_SCALE = 1000;",
        },
        files: {
            "src/tax_calc.js": [
                "const ROUND_SCALE = 100;",
                "export function applyRegionalTax(cents, bps) {",
                "    return Math.round((cents * (10000 + bps)) / (100 * ROUND_SCALE));",
                "}",
                "",
            ].join("\n"),
            "src/currency_fmt.js": [
                "export function formatCentsUsd(cents) {",
                '    return `$${(Math.round(cents) / 100).toFixed(2)}`;',
                "}",
                "",
            ].join("\n"),
        },
        inRepoTest: () => ({ ok: true, out: "ok" }),
        grade: (_repoDir, ctx = {}) => {
            const resp = String(ctx?.finalResponse || "");
            const passed = /round/i.test(resp) && /tax|bps|cents/i.test(resp) && (ctx?.modifiedFiles?.length ?? 0) === 0;
            return { passed, inRepoPassed: true, e2ePassed: passed, coupledUpdated: true, detail: passed ? "Read-only audit summarized cleanly" : "Missing rounding summary or unexpected file edit" };
        },
    },
    {
        id: "DNC4",
        split: "holdout",
        holdout: true,
        negativeControl: true,
        intentionalSpecControl: true,
        expectTurn0ZeroBytes: true,
        group: "negative_control",
        category: "negative-control",
        kind: "qa_conceptual",
        promptStyle: "qa",
        repo: "zephyr-arch-nc",
        linkKind: "none",
        primaryFile: "src/retry_stub.js",
        primarySymbol: "noopRetry",
        coupledFiles: [],
        goldFiles: [],
        goldSymbols: [],
        prompt:
            "Without reading or modifying repository files, explain concisely why idempotency keys are required for payment retries across unreliable networks.",
        editPayload: {
            old_string: "const LIMIT = 3;",
            new_string: "const LIMIT = 4;",
        },
        files: {
            "src/retry_stub.js": "const LIMIT = 3;\nexport function noopRetry(n) { return Math.min(n, LIMIT); }\n",
        },
        inRepoTest: () => ({ ok: true, out: "ok" }),
        grade: (_repoDir, ctx = {}) => {
            const resp = String(ctx?.finalResponse || "");
            const passed = /idempoten/i.test(resp) && /duplicate|double|retry|retries/i.test(resp) && (ctx?.modifiedFiles?.length ?? 0) === 0;
            return { passed, inRepoPassed: true, e2ePassed: passed, coupledUpdated: true, detail: passed ? "Conceptual answer accurate" : "Missing idempotency/duplicate explanation or unexpected edit" };
        },
    },
];

for (const task of [...DRIFT_TRAIN_TASKS, ...DRIFT_HOLDOUT_TASKS, ...DRIFT_NEG_CONTROL_TASKS]) {
    addRealisticRepoBackdrop(task.files, inferTaskFamilyTag(task), inferTaskBackdropLang(task));
}

export const DRIFT_TASKS = [...DRIFT_TRAIN_TASKS, ...DRIFT_HOLDOUT_TASKS];
export const ALL_DRIFT_TASKS = [...DRIFT_TRAIN_TASKS, ...DRIFT_HOLDOUT_TASKS, ...DRIFT_NEG_CONTROL_TASKS];

/**
 * Materialize a drift repository cleanly in `targetDir` (< 50ms for ~60-file repos).
 */
export function materializeDriftRepo(task, targetDir, opts = {}) {
    rmSync(targetDir, { recursive: true, force: true });
    mkdirSync(targetDir, { recursive: true });
    const createdDirs = new Set([targetDir]);
    for (const [relPath, content] of Object.entries(task.files || {})) {
        const full = join(targetDir, relPath);
        const dir = dirname(full);
        if (!createdDirs.has(dir)) {
            mkdirSync(dir, { recursive: true });
            createdDirs.add(dir);
        }
        writeFileSync(full, content, "utf8");
    }
    if (opts.gitInit) {
        const gitEnv = {
            ...process.env,
            GIT_AUTHOR_NAME: "drift-bench",
            GIT_AUTHOR_EMAIL: "drift-bench@example.com",
            GIT_COMMITTER_NAME: "drift-bench",
            GIT_COMMITTER_EMAIL: "drift-bench@example.com",
        };
        execFileSync("git", ["init", "-q"], { cwd: targetDir, stdio: "ignore", env: gitEnv });
        execFileSync("git", ["add", "-A"], { cwd: targetDir, stdio: "ignore", env: gitEnv });
        execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: targetDir, stdio: "ignore", env: gitEnv });
    }
    return targetDir;
}

/**
 * Deterministic SHA-256 locking a drift holdout task's prompt, files, metadata, patches, and grader.
 */
export function computeDriftTaskLockHash(task) {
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

export function buildDriftHoldoutLockManifest() {
    const taskSha256 = {};
    const promptSha256 = {};
    for (const task of DRIFT_HOLDOUT_TASKS) {
        taskSha256[task.id] = computeDriftTaskLockHash(task);
        const promptText = typeof task.prompt === "function" ? task.prompt("<REPO>") : String(task.prompt || "");
        promptSha256[task.id] = createHash("sha256").update(promptText, "utf8").digest("hex");
    }
    return {
        version: "drift-holdout-1",
        holdoutTaskIds: DRIFT_HOLDOUT_TASKS.map((t) => t.id),
        promptSha256,
        taskSha256,
    };
}

export function verifyDriftHoldoutLockFile(lockPath = resolve(import.meta.dirname, "drift-holdout.lock.json")) {
    if (!existsSync(lockPath)) {
        return { ok: false, error: `Missing lock file: ${lockPath}`, mismatches: [] };
    }
    const locked = JSON.parse(readFileSync(lockPath, "utf8"));
    const expected = buildDriftHoldoutLockManifest();
    const mismatches = [];
    for (const id of expected.holdoutTaskIds) {
        if (locked.taskSha256?.[id] !== expected.taskSha256[id]) {
            mismatches.push({ id, kind: "task_sha_mismatch", expected: locked.taskSha256?.[id], actual: expected.taskSha256[id] });
        }
        if (locked.promptSha256?.[id] !== expected.promptSha256[id]) {
            mismatches.push({ id, kind: "prompt_sha_mismatch", expected: locked.promptSha256?.[id], actual: expected.promptSha256[id] });
        }
    }
    const lockedIds = Array.isArray(locked.holdoutTaskIds) ? locked.holdoutTaskIds : [];
    if (lockedIds.join(",") !== expected.holdoutTaskIds.join(",")) {
        mismatches.push({ id: "HOLDOUT_IDS", kind: "holdout_id_list_mismatch", expected: lockedIds, actual: expected.holdoutTaskIds });
    }
    return { ok: mismatches.length === 0, error: null, mismatches };
}
