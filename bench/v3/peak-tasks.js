/**
 * Plexer v4 Live Paired A/B Peak Suite (`bench/v3/peak-tasks.js`).
 *
 * 8 uncontaminated, 0%-pretraining tasks targeting Plexer's peak structural capabilities
 * across 8 strictly disjoint repositories (4 train + 4 SHA-256 locked holdout, 0 repo overlap):
 *
 *   Train (4 disjoint repos):
 *   - K1 (helios-ledger)    : Wide AST signature refactor across 30 caller files + barrel + nested calls (`peak_refactor`)
 *   - K2 (kestrel-mesh)     : Impact-filtered test run against 2 fast + 36 slow noisy Python unittest files (`peak_impact_test`)
 *   - K3 (agora-forum)      : Deep 6-hop ESM call-chain trace + hop-6 normalization bugfix w/ 150 distractors (`peak_deep_trace`)
 *   - K4 (cobalt-cli)       : Full-repo health triage + 900-LOC monolith cleanup (16 dead helpers, 5 unused imports, 2-module split) (`peak_health_cleanup`)
 *
 *   Holdout (4 disjoint repos, SHA-256 locked in `peak-holdout.lock.json`):
 *   - K5 (vault-mail)       : Wide cross-artifact move across 28 ESM callers + doc + package.json + workflow (`peak_wide_move`)
 *   - K6 (orion-federation) : Multi-root polyglot workspace (JS + Python + Luau) federated wire-contract evolution (`peak_workspace`)
 *   - K7 (prism-bundler)    : Long 8-turn `--resume` iterative session on a 1,350-LOC ESM bundle pipeline (`peak_long_session`)
 *   - K8 (vortex-ui)        : Real LSP-fused `--!strict` Luau contract migration across 2 type aliases + 6 consumers (`peak_lsp_diag`)
 *
 * Every task passes `bench/audit-leakage.js` (0 path/basename/dir/symbol/drift leaks) and is
 * graded post-exit via hidden runtime/structural checks with zero test-file tampering.
 */
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const PLEXER_ROOT = resolve(__dirname, "..", "..");
const PLEXER_BIN = join(PLEXER_ROOT, "bin", "plexer.js");
export const PEAK_HOLDOUT_LOCK_PATH = join(__dirname, "peak-holdout.lock.json");

const TEST_FILE_PATH_RE = /(?:^|\/)(?:tests?\/|[^/]*\.test\.[^/]+$|test_[^/]+\.py$)/i;
const GENERATED_CACHE_RE = /(?:^|\/)(?:__pycache__\/|[^/]+\.py[co]$|\.pytest_cache\/)/i;

function resolveToolBin(name) {
    const rokitCandidate = join(homedir(), ".rokit", "bin", name);
    const pathDirs = String(process.env.PATH || "").split(":").filter(Boolean);
    for (const dir of pathDirs) {
        const cand = join(dir, name);
        if (existsSync(cand)) return cand;
    }
    if (existsSync(rokitCandidate)) return rokitCandidate;
    return name;
}

function buildToolEnv(extraEnv = {}) {
    const rokitDir = join(homedir(), ".rokit", "bin");
    const curPath = String(process.env.PATH || "");
    const nextPath = existsSync(rokitDir) && !curPath.split(":").includes(rokitDir)
        ? `${curPath}:${rokitDir}`
        : curPath;
    return {
        ...process.env,
        PATH: nextPath,
        PYTHONDONTWRITEBYTECODE: "1",
        ...extraEnv,
    };
}

function runCmd(cmd, args, cwd, timeoutMs = 45_000, extraEnv = {}) {
    try {
        const out = execFileSync(cmd, args, {
            cwd,
            encoding: "utf8",
            timeout: timeoutMs,
            stdio: ["ignore", "pipe", "pipe"],
            env: buildToolEnv(extraEnv),
        });
        return { ok: true, out: String(out || "") };
    } catch (err) {
        return {
            ok: false,
            out: `${err.stdout || ""}\n${err.stderr || err.message || ""}`.slice(-1200),
        };
    }
}

function findModifiedTestFiles(workDir, workspaceRoots = null) {
    const roots = Array.isArray(workspaceRoots) && workspaceRoots.length > 0
        ? workspaceRoots.map((sub) => ({ prefix: `${sub}/`, dir: join(workDir, sub) }))
        : [{ prefix: "", dir: workDir }];
    const modified = new Set();
    for (const { prefix, dir } of roots) {
        if (!existsSync(dir)) continue;
        for (const args of [["diff", "--name-only"], ["diff", "--cached", "--name-only"]]) {
            const res = runCmd("git", args, dir, 10_000);
            if (res.ok) {
                for (const raw of res.out.split("\n")) {
                    const rel = raw.trim().replace(/\\/g, "/");
                    if (rel && !GENERATED_CACHE_RE.test(rel) && TEST_FILE_PATH_RE.test(rel)) {
                        modified.add(`${prefix}${rel}`);
                    }
                }
            }
        }
    }
    return [...modified];
}

function writeRepoFiles(root, files) {
    for (const [rel, content] of Object.entries(files)) {
        const abs = join(root, rel);
        mkdirSync(dirname(abs), { recursive: true });
        writeFileSync(abs, content, "utf8");
    }
}

function initGitRepo(dir) {
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir });
    execFileSync("git", ["config", "user.name", "Plexer Bench"], { cwd: dir });
    execFileSync("git", ["config", "user.email", "bench@example.invalid"], { cwd: dir });
    execFileSync("git", ["add", "."], { cwd: dir });
    execFileSync("git", ["-c", "commit.gpgsign=false", "commit", "-q", "-m", "init"], { cwd: dir });
}

function walkRepoTextFiles(dir, out = []) {
    if (!existsSync(dir)) return out;
    for (const ent of readdirSync(dir)) {
        if (ent === ".git" || ent === "node_modules" || ent === "plexer" || ent === ".agents" || ent === ".agent") continue;
        const full = join(dir, ent);
        const st = statSync(full, { throwIfNoEntry: false });
        if (!st) continue;
        if (st.isDirectory()) walkRepoTextFiles(full, out);
        else out.push(full);
    }
    return out;
}

// ============================================================================
// K1 Overlay: Wide AST signature refactor across 30 caller files (`helios-ledger`)
// ============================================================================
const K1_CALLER_FILES = Array.from({ length: 30 }, (_, idx) => {
    const n = String(idx + 1).padStart(2, "0");
    return `src/vouchers/consumers/channel-${n}.js`;
});

function applyK1RefactorOverlay(workDir) {
    const files = {
        "src/vouchers/poster.js": `export function postLedgerVoucher(accountId, amountMinor, currency) {
    if (typeof accountId !== "string" || !accountId.trim()) {
        throw new TypeError("accountId must be a non-empty string");
    }
    if (typeof amountMinor !== "number" || !Number.isFinite(amountMinor) || amountMinor <= 0) {
        throw new RangeError("amountMinor must be a positive finite number");
    }
    if (typeof currency !== "string" || currency.trim().length !== 3) {
        throw new TypeError("currency must be a 3-letter ISO code");
    }
    const normCurrency = currency.trim().toUpperCase();
    return {
        accountId: accountId.trim(),
        amountMinor,
        currency: normCurrency,
        status: "posted",
        checksum: \`\${accountId.trim()}:\${amountMinor}:\${normCurrency}\`,
    };
}
`,
        "src/vouchers/index.js": `export { postLedgerVoucher } from "./poster.js";\n`,
    };

    for (let i = 1; i <= 30; i++) {
        const n = String(i).padStart(2, "0");
        const useBarrel = i % 2 === 0;
        const importSrc = useBarrel ? "../index.js" : "../poster.js";
        const isNested = i % 5 === 0;
        const body = isNested
            ? [
                `import { postLedgerVoucher } from "${importSrc}";`,
                ``,
                `export function runChannel${n}(accountId, amountMinor, currency) {`,
                `    const seed = postLedgerVoucher(accountId, amountMinor + ${i}, currency);`,
                `    return postLedgerVoucher(`,
                `        accountId,`,
                `        postLedgerVoucher(accountId, seed.amountMinor, currency).amountMinor,`,
                `        currency,`,
                `    );`,
                `}`,
                ``,
            ].join("\n")
            : [
                `import { postLedgerVoucher } from "${importSrc}";`,
                ``,
                `export function runChannel${n}(accountId, amountMinor, currency) {`,
                `    return postLedgerVoucher(accountId, amountMinor + ${i}, currency);`,
                `}`,
                ``,
            ].join("\n");
        files[`src/vouchers/consumers/channel-${n}.js`] = body;
    }

    files["test/vouchers.test.js"] = [
        `import assert from "node:assert/strict";`,
        `import { describe, it } from "node:test";`,
        `import { runChannel01 } from "../src/vouchers/consumers/channel-01.js";`,
        `import { runChannel05 } from "../src/vouchers/consumers/channel-05.js";`,
        `import { runChannel12 } from "../src/vouchers/consumers/channel-12.js";`,
        ``,
        `describe("voucher channels", () => {`,
        `    it("posts direct and barrel channel vouchers", () => {`,
        `        const a = runChannel01("acct-100", 500, "USD");`,
        `        assert.equal(a.status, "posted");`,
        `        assert.equal(a.currency, "USD");`,
        `        assert.equal(a.amountMinor, 501);`,
        ``,
        `        const b = runChannel05("acct-200", 700, "EUR");`,
        `        assert.equal(b.status, "posted");`,
        `        assert.equal(b.currency, "EUR");`,
        `        assert.equal(b.amountMinor, 705);`,
        ``,
        `        const c = runChannel12("acct-300", 900, "GBP");`,
        `        assert.equal(c.status, "posted");`,
        `        assert.equal(c.currency, "GBP");`,
        `        assert.equal(c.amountMinor, 912);`,
        `    });`,
        `});`,
        ``,
    ].join("\n");

    writeRepoFiles(workDir, files);
}

// ============================================================================
// K2 Overlay: Impact-filtered slow test suite (`kestrel-mesh`)
// ============================================================================
function applyK2ImpactTestOverlay(workDir) {
    const files = {
        "kestrel/policies/quorum_retry.py": `"""Deterministic exponential backoff helper for quorum consensus retries."""

from __future__ import annotations


def quorum_retry_delay_ms(
    attempt: int,
    base_ms: int = 100,
    max_ms: int = 10_000,
    jitter_seed: int = 0,
) -> int:
    """Compute retry delay in milliseconds for a 0-indexed attempt."""
    if attempt < 0:
        raise ValueError("attempt must be non-negative")
    if base_ms <= 0 or max_ms <= 0:
        raise ValueError("base_ms and max_ms must be positive")
    # BUG 1: off-by-one exponent doubles attempt 0
    raw = base_ms * (2 ** (attempt + 1))
    jitter = abs(jitter_seed * 37) % max(1, base_ms // 2) if jitter_seed else 0
    # BUG 2: jitter is added after clamping to max_ms, allowing cap overflow
    return min(raw, max_ms) + jitter


def quorum_retry_schedule(
    max_attempts: int,
    base_ms: int = 100,
    max_ms: int = 10_000,
    jitter_seed: int = 0,
) -> list[int]:
    """Return the full sequence of retry delays for attempts 0..max_attempts-1."""
    if max_attempts < 0:
        raise ValueError("max_attempts must be non-negative")
    return [
        quorum_retry_delay_ms(i, base_ms=base_ms, max_ms=max_ms, jitter_seed=jitter_seed)
        for i in range(max_attempts)
    ]
`,
        "tests/test_quorum_retry_bounds.py": `import unittest
from kestrel.policies.quorum_retry import quorum_retry_delay_ms


class TestQuorumRetryBounds(unittest.TestCase):
    def test_zero_attempt_uses_base_delay(self):
        self.assertEqual(quorum_retry_delay_ms(0, base_ms=100, max_ms=5_000), 100)
        self.assertEqual(quorum_retry_delay_ms(1, base_ms=100, max_ms=5_000), 200)
        self.assertEqual(quorum_retry_delay_ms(2, base_ms=100, max_ms=5_000), 400)

    def test_jitter_never_exceeds_max_ms(self):
        delay = quorum_retry_delay_ms(10, base_ms=200, max_ms=1_000, jitter_seed=7)
        self.assertLessEqual(delay, 1_000)


if __name__ == "__main__":
    unittest.main()
`,
        "tests/test_quorum_retry_schedule.py": `import unittest
from kestrel.policies.quorum_retry import quorum_retry_schedule


class TestQuorumRetrySchedule(unittest.TestCase):
    def test_schedule_progression_and_cap(self):
        sched = quorum_retry_schedule(5, base_ms=100, max_ms=500, jitter_seed=0)
        self.assertEqual(sched, [100, 200, 400, 500, 500])

    def test_schedule_respects_cap_with_jitter(self):
        sched = quorum_retry_schedule(6, base_ms=150, max_ms=400, jitter_seed=11)
        self.assertEqual(len(sched), 6)
        self.assertTrue(all(d <= 400 for d in sched))


if __name__ == "__main__":
    unittest.main()
`,
    };

    for (let i = 1; i <= 36; i++) {
        const n = String(i).padStart(2, "0");
        files[`tests/test_slow_mesh_suite_${n}.py`] = `import time
import unittest
from kestrel.telemetry.counters import TelemetryCounters


class TestSlowMeshSuite${n}(unittest.TestCase):
    def test_slow_telemetry_probe_${n}(self):
        counters = TelemetryCounters()
        counters.inc("mesh.probe.${n}", ${i})
        for step in range(120):
            print(f"[mesh-telemetry-suite-${n}] sample={step:03d} ok")
        time.sleep(0.55)
        self.assertEqual(counters.get("mesh.probe.${n}"), ${i})


if __name__ == "__main__":
    unittest.main()
`;
    }

    writeRepoFiles(workDir, files);
}

// ============================================================================
// K3 Overlay: Deep 6-hop ESM pipeline trace + bugfix (`agora-forum`)
// ============================================================================
function applyK3DeepTraceOverlay(workDir) {
    const files = {
        "src/audit_chain/hop1_ingress.mjs": `import { routeAuditEnvelope } from "./hop2_router.mjs";

export function ingestAuditEnvelope(rawPayload) {
    const envelope = {
        tenant: String(rawPayload?.tenant ?? ""),
        channel: String(rawPayload?.channel ?? ""),
        sequence: Number(rawPayload?.sequence ?? 0),
        payloadBytes: Buffer.byteLength(String(rawPayload?.body ?? ""), "utf8"),
        traceHops: ["hop1_ingress"],
    };
    return routeAuditEnvelope(envelope);
}
`,
        "src/audit_chain/hop2_router.mjs": `import { enforceAuditPolicy } from "./hop3_policy.mjs";

export function routeAuditEnvelope(envelope) {
    const shardId = Math.abs(envelope.sequence) % 4;
    const routed = {
        ...envelope,
        shardId,
        traceHops: [...envelope.traceHops, "hop2_router"],
    };
    return enforceAuditPolicy(routed);
}
`,
        "src/audit_chain/hop3_policy.mjs": `import { enqueueAuditRecord } from "./hop4_queue.mjs";

export function enforceAuditPolicy(routed) {
    const allowed = routed.payloadBytes <= 65_536 && routed.tenant.trim().length > 0;
    const permitted = {
        ...routed,
        policyPassed: allowed,
        traceHops: [...routed.traceHops, "hop3_policy"],
    };
    return enqueueAuditRecord(permitted);
}
`,
        "src/audit_chain/hop4_queue.mjs": `import { processAuditBatch } from "./hop5_processor.mjs";

export function enqueueAuditRecord(permitted) {
    const queued = {
        ...permitted,
        queueSlot: permitted.shardId * 100 + (permitted.sequence % 100),
        traceHops: [...permitted.traceHops, "hop4_queue"],
    };
    return processAuditBatch(queued);
}
`,
        "src/audit_chain/hop5_processor.mjs": `import { commitAuditSink } from "./hop6_sink.mjs";

export function processAuditBatch(queued) {
    const processed = {
        ...queued,
        processedAtStep: queued.traceHops.length + 1,
        traceHops: [...queued.traceHops, "hop5_processor"],
    };
    return commitAuditSink(processed);
}
`,
        "src/audit_chain/hop6_sink.mjs": `export function commitAuditSink(processed) {
    // BUG 1: trimStart + toUpperCase leaves trailing whitespace and wrong casing on tenant/channel
    const canonicalKey = \`\${processed.tenant.trimStart().toUpperCase()}::\${processed.channel}\`;
    // BUG 2: sequence > 1 drops the very first stream envelope (sequence === 1)
    const retained = Boolean(processed.policyPassed) && processed.sequence > 1;
    return {
        canonicalKey,
        retained,
        shardId: processed.shardId,
        sequence: processed.sequence,
        traceHops: [...processed.traceHops, "hop6_sink"],
    };
}
`,
        "test/audit_chain_k3.test.mjs": `import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ingestAuditEnvelope } from "../src/audit_chain/hop1_ingress.mjs";

describe("audit envelope 6-hop pipeline", () => {
    it("normalizes canonicalKey and retains sequence 1 envelopes", () => {
        const out = ingestAuditEnvelope({
            tenant: "  AcmeCorp  ",
            channel: "  Billing-Events  ",
            sequence: 1,
            body: "invoice-created",
        });
        assert.equal(out.canonicalKey, "acmecorp::billing-events");
        assert.equal(out.retained, true);
        assert.equal(out.traceHops.length, 6);
    });
});
`,
    };

    // Add 15 distractor files x 10 noisy mentions = 150 distractor hits
    for (let i = 1; i <= 15; i++) {
        const n = String(i).padStart(2, "0");
        const lines = [`// Synthetic distractor module ${n} (not part of the active pipeline)`];
        for (let j = 1; j <= 10; j++) {
            lines.push(
                `export function distractorAuditNote_${n}_${j}(tag) {`,
                `    // legacy audit envelope note: canonicalKey and sequence retained metadata #${j}`,
                `    return \`auditEnvelope:\${String(tag || "noop")}:canonicalKey:sequence:${n}:${j}\`;`,
                `}`,
            );
        }
        files[`src/audit_chain/distractors/noise-${n}.mjs`] = `${lines.join("\n")}\n`;
    }

    writeRepoFiles(workDir, files);
}

// ============================================================================
// K4 Overlay: 900-LOC Python monolith cleanup (`cobalt-cli`)
// ============================================================================
const K4_UNUSED_IMPORTS = ["bz2", "lzma", "csv", "configparser", "hmac"];
const K4_DEAD_HELPERS = Array.from({ length: 16 }, (_, idx) => `_obsolete_pad_token_${String(idx + 1).padStart(2, "0")}`);

function buildK4MonolithPy() {
    const lines = [
        '"""Internal CLI formatting and environment coercion utilities."""',
        "",
        "from __future__ import annotations",
        "",
        "import bz2",
        "import configparser",
        "import csv",
        "import hmac",
        "import lzma",
        "import re",
        "from typing import Any",
        "",
        "# ============================================================================",
        "# Dead legacy internal helpers (unreferenced)",
        "# ============================================================================",
        "",
    ];

    for (let i = 1; i <= 16; i++) {
        const n = String(i).padStart(2, "0");
        lines.push(
            `def _obsolete_pad_token_${n}(value: str, width: int = ${12 + i}) -> str:`,
            `    """Deprecated internal token padder #${n} retained from pre-1.0."""`,
            `    cleaned = value.strip()`,
            `    if not cleaned:`,
            `        return "-" * width`,
            `    prefix = "tok_${n}_"`,
            `    joined = prefix + cleaned`,
            `    if len(joined) >= width:`,
            `        return joined[:width]`,
            `    deficit = width - len(joined)`,
            `    left = deficit // 2`,
            `    right = deficit - left`,
            `    return ("." * left) + joined + ("." * right)`,
            "",
            "",
        );
    }

    lines.push(
        "# ============================================================================",
        "# Cluster A: CLI Formatting & Wrapping Helpers",
        "# ============================================================================",
        "",
        "def normalize_option_slug(name: str) -> str:",
        '    """Convert an arbitrary flag label into a canonical kebab-case CLI option slug."""',
        "    if not isinstance(name, str):",
        '        raise TypeError("name must be str")',
        "    raw = name.strip().lower()",
        '    raw = raw.lstrip("-")',
        '    raw = re.sub(r"[^a-z0-9]+", "-", raw)',
        '    raw = raw.strip("-")',
        "    if not raw:",
        '        raise ValueError("option slug cannot be empty")',
        '    return f"--{raw}"',
        "",
        "",
        "def truncate_help_line(text: str, max_len: int = 60) -> str:",
        '    """Truncate a single-line CLI help description with an ASCII ellipsis."""',
        "    if max_len < 4:",
        '        raise ValueError("max_len must be >= 4")',
        '    compact = " ".join(text.split())',
        "    if len(compact) <= max_len:",
        "        return compact",
        '    return compact[: max_len - 3].rstrip() + "..."',
        "",
        "",
        "def align_usage_columns(rows: list[tuple[str, str]], gap: int = 2) -> list[str]:",
        '    """Align (flag, description) rows into evenly padded lines."""',
        "    if gap < 1:",
        '        raise ValueError("gap must be >= 1")',
        "    if not rows:",
        "        return []",
        "    width = max(len(flag) for flag, _ in rows)",
        '    spacer = " " * gap',
        "    out: list[str] = []",
        "    for flag, desc in rows:",
        '        padded = flag.ljust(width)',
        '        cleaned_desc = " ".join(desc.split())',
        '        out.append(f"{padded}{spacer}{cleaned_desc}" if cleaned_desc else padded.rstrip())',
        "    return out",
        "",
        "",
        "def format_flag_table(entries: list[tuple[str, str]], max_desc: int = 48) -> str:",
        '    """Render a normalized, aligned multi-line CLI flag table."""',
        "    normalized: list[tuple[str, str]] = []",
        "    for flag, desc in entries:",
        "        slug = normalize_option_slug(flag)",
        "        short = truncate_help_line(desc, max_len=max_desc)",
        "        normalized.append((slug, short))",
        '    return "\\n".join(align_usage_columns(normalized, gap=2))',
        "",
        "",
        "def escape_shell_arg(value: str) -> str:",
        '    """Safely single-quote an argument for POSIX shell examples."""',
        '    if value == "":',
        '        return "\'\'"',
        '    if re.fullmatch(r"[A-Za-z0-9_@%+=:,./-]+", value):',
        "        return value",
        '    escaped = value.replace("\'", "\'\\"\'\\"\'")',
        '    return f"\'{escaped}\'"',
        "",
        "",
        "def build_synopsis_banner(prog: str, subcommands: list[str]) -> str:",
        '    """Build a compact CLI usage synopsis banner line."""',
        "    clean_prog = prog.strip()",
        "    if not clean_prog:",
        '        raise ValueError("prog must be non-empty")',
        "    clean_cmds = [c.strip() for c in subcommands if c.strip()]",
        "    if not clean_cmds:",
        '        return f"Usage: {clean_prog} [OPTIONS]"',
        '    joined = "|".join(clean_cmds)',
        '    return f"Usage: {clean_prog} <{joined}> [OPTIONS]"',
        "",
        "",
    );

    // Add realistic Cluster A documentation / formatting tables so module reaches ~900 LOC
    lines.push(
        "_HELP_STYLE_PRESETS: dict[str, dict[str, Any]] = {",
        '    "compact": {"gap": 2, "max_desc": 44, "indent": 2, "header": "Options:"},',
        '    "standard": {"gap": 3, "max_desc": 60, "indent": 2, "header": "CLI Options:"},',
        '    "wide": {"gap": 4, "max_desc": 88, "indent": 4, "header": "Available Flags:"},',
        "}",
        "",
    );
    for (let i = 1; i <= 14; i++) {
        const n = String(i).padStart(2, "0");
        lines.push(
            `# Formatting rule note ${n}: preserve stable column padding across terminals.`,
            `_FMT_SAMPLE_ROW_${n} = ("sample-flag-${n}", "Preset formatting row ${n} for layout width checks")`,
        );
    }

    lines.push(
        "",
        "# ============================================================================",
        "# Cluster B: Environment & Config Coercion Helpers",
        "# ============================================================================",
        "",
        "_TRUE_LITERALS = frozenset({\"1\", \"true\", \"yes\", \"on\", \"y\"})",
        "_FALSE_LITERALS = frozenset({\"0\", \"false\", \"no\", \"off\", \"n\"})",
        "",
        "def parse_env_bool(raw: str | bool | None, default: bool = False) -> bool:",
        '    """Parse a boolean environment variable string into a bool."""',
        "    if raw is None:",
        "        return default",
        "    if isinstance(raw, bool):",
        "        return raw",
        "    token = raw.strip().lower()",
        '    if token == "":',
        "        return default",
        "    if token in _TRUE_LITERALS:",
        "        return True",
        "    if token in _FALSE_LITERALS:",
        "        return False",
        '    raise ValueError(f"Invalid boolean literal: {raw!r}")',
        "",
        "",
        "def parse_duration_ms(spec: str) -> int:",
        '    """Parse duration strings like \'250ms\', \'3s\', \'2m\', or \'1h\' into milliseconds."""',
        '    cleaned = spec.strip().lower()',
        '    m = re.fullmatch(r"(\\d+)(ms|s|m|h)", cleaned)',
        "    if not m:",
        '        raise ValueError(f"Unsupported duration format: {spec!r}")',
        "    amount = int(m.group(1))",
        "    unit = m.group(2)",
        '    mult = {"ms": 1, "s": 1_000, "m": 60_000, "h": 3_600_000}[unit]',
        "    return amount * mult",
        "",
        "",
        "def parse_kv_pairs(raw: str) -> dict[str, str]:",
        '    """Parse comma-separated key=value pairs into a dictionary."""',
        "    result: dict[str, str] = {}",
        "    if not raw.strip():",
        "        return result",
        '    for item in raw.split(","):',
        "        part = item.strip()",
        "        if not part:",
        "            continue",
        '        if "=" not in part:',
        '            raise ValueError(f"Expected key=value pair, got {part!r}")',
        '        key, val = part.split("=", 1)',
        "        k = key.strip()",
        "        if not k:",
        '            raise ValueError("Empty key in key=value pair")',
        "        result[k] = val.strip()",
        "    return result",
        "",
        "",
        "def merge_profile_dicts(base: dict[str, Any], override: dict[str, Any]) -> dict[str, Any]:",
        '    """Recursively merge two configuration dictionaries without mutating inputs."""',
        "    merged: dict[str, Any] = dict(base)",
        "    for key, val in override.items():",
        "        if isinstance(val, dict) and isinstance(merged.get(key), dict):",
        "            merged[key] = merge_profile_dicts(merged[key], val)",
        "        else:",
        "            merged[key] = val",
        "    return merged",
        "",
        "",
        "def coerce_port_range(spec: str) -> tuple[int, int]:",
        '    """Parse a single port or inclusive start-end range within 1..65535."""',
        "    cleaned = spec.strip()",
        '    if "-" in cleaned:',
        '        left, right = cleaned.split("-", 1)',
        "        start, end = int(left.strip()), int(right.strip())",
        "    else:",
        "        start = end = int(cleaned)",
        "    if start < 1 or end > 65535 or start > end:",
        '        raise ValueError(f"Invalid port range: {spec!r}")',
        "    return (start, end)",
        "",
        "",
        "def resolve_retry_budget(env: dict[str, str]) -> dict[str, int | bool]:",
        '    """Resolve retry timeout, max attempts, and strict flag from an env mapping."""',
        '    timeout_ms = parse_duration_ms(env.get("COBALT_TIMEOUT", "5s"))',
        '    strict = parse_env_bool(env.get("COBALT_STRICT"), default=False)',
        '    raw_attempts = env.get("COBALT_MAX_ATTEMPTS", "3").strip()',
        "    attempts = int(raw_attempts)",
        "    if attempts < 1:",
        '        raise ValueError("COBALT_MAX_ATTEMPTS must be >= 1")',
        '    return {"timeout_ms": timeout_ms, "max_attempts": attempts, "strict": strict}',
        "",
        "",
    );

    // Pad with realistic Cluster B schema metadata blocks to bring monolith reliably to ~900 LOC
    lines.push("_CONFIG_SCHEMA_CATALOG: dict[str, dict[str, str]] = {");
    for (let i = 1; i <= 75; i++) {
        const n = String(i).padStart(2, "0");
        lines.push(
            `    "setting_${n}": {`,
            `        "env": "COBALT_SETTING_${n}",`,
            `        "kind": "${i % 3 === 0 ? "duration" : i % 2 === 0 ? "bool" : "string"}",`,
            `        "default": "${i % 3 === 0 ? "1s" : i % 2 === 0 ? "false" : `val_${n}`}",`,
            `        "desc": "Built-in CLI profile setting slot ${n}",`,
            `    },`,
        );
    }
    lines.push("}", "");

    return `${lines.join("\n")}\n`;
}

function applyK4HealthCleanupOverlay(workDir) {
    const files = {
        "src/cobalt/monolith_ops.py": buildK4MonolithPy(),
        "tests/test_monolith_ops.py": `import os
import sys
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "src"))

from cobalt.monolith_ops import (
    align_usage_columns,
    build_synopsis_banner,
    coerce_port_range,
    escape_shell_arg,
    format_flag_table,
    merge_profile_dicts,
    normalize_option_slug,
    parse_duration_ms,
    parse_env_bool,
    parse_kv_pairs,
    resolve_retry_budget,
    truncate_help_line,
)


class TestMonolithOps(unittest.TestCase):
    def test_cli_formatting_cluster(self):
        self.assertEqual(normalize_option_slug("Max_Retries "), "--max-retries")
        self.assertEqual(truncate_help_line("alpha beta gamma delta", 12), "alpha bet...")
        rows = align_usage_columns([("--a", "first"), ("--longer", "second")], gap=2)
        self.assertEqual(rows, ["--a       first", "--longer  second"])
        table = format_flag_table([("verbose", "Enable verbose output"), ("out_dir", "Target output path")])
        self.assertIn("--verbose", table)
        self.assertIn("--out-dir", table)
        self.assertEqual(escape_shell_arg("plain-arg"), "plain-arg")
        self.assertEqual(escape_shell_arg("has space"), "'has space'")
        self.assertEqual(build_synopsis_banner("cobalt", ["run", "check"]), "Usage: cobalt <run|check> [OPTIONS]")

    def test_env_config_cluster(self):
        self.assertTrue(parse_env_bool("yes"))
        self.assertFalse(parse_env_bool("off"))
        self.assertEqual(parse_duration_ms("250ms"), 250)
        self.assertEqual(parse_duration_ms("2m"), 120_000)
        self.assertEqual(parse_kv_pairs("a=1, b=two"), {"a": "1", "b": "two"})
        merged = merge_profile_dicts({"a": {"x": 1}, "b": 2}, {"a": {"y": 3}})
        self.assertEqual(merged, {"a": {"x": 1, "y": 3}, "b": 2})
        self.assertEqual(coerce_port_range("8000-8080"), (8000, 8080))
        budget = resolve_retry_budget({"COBALT_TIMEOUT": "3s", "COBALT_STRICT": "true", "COBALT_MAX_ATTEMPTS": "5"})
        self.assertEqual(budget, {"timeout_ms": 3000, "max_attempts": 5, "strict": True})


if __name__ == "__main__":
    unittest.main()
`,
    };
    writeRepoFiles(workDir, files);
}

// ============================================================================
// K5 Overlay: Wide cross-artifact move across 28 ESM callers + doc/pkg/CI (`vault-mail`)
// ============================================================================
const K5_CALLER_FILES = Array.from({ length: 28 }, (_, idx) => {
    const n = String(idx + 1).padStart(2, "0");
    return `src/vault_callers/consumer_${n}.mjs`;
});

function applyK5WideMoveOverlay(workDir) {
    const files = {
        "src/legacy_vault/digest_codec.mjs": `import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

export function computeVaultDigest(payload, salt = "v1") {
    return createHash("sha256").update(\`\${salt}:\${String(payload)}\`, "utf8").digest("hex");
}

export function verifyVaultDigest(payload, expectedHex, salt = "v1") {
    return computeVaultDigest(payload, salt) === String(expectedHex || "");
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
    if (process.argv.includes("--self-test")) {
        const d = computeVaultDigest("vault-self-test", "v1");
        if (d.length !== 64 || !verifyVaultDigest("vault-self-test", d, "v1")) {
            console.error("vault digest self-test failed");
            process.exit(1);
        }
        console.log(\`vault digest self-test ok: \${d.slice(0, 12)}\`);
    }
}
`,
        "doc/VAULT_DIGEST_ARCH.md": [
            "# Vault Digest Codec Architecture",
            "",
            "The canonical digest helper lives in [digest_codec.mjs](../src/legacy_vault/digest_codec.mjs).",
            "",
            "Run the standalone smoke check:",
            "```bash",
            "node src/legacy_vault/digest_codec.mjs --self-test",
            "```",
            "",
        ].join("\n"),
        ".github/workflows/vault-digest-check.yml": [
            "name: Vault Digest Check",
            "on: [push]",
            "jobs:",
            "  vault-digest:",
            "    runs-on: ubuntu-latest",
            "    steps:",
            "      - uses: actions/checkout@v4",
            "      - name: Run vault digest self-test",
            "        run: node src/legacy_vault/digest_codec.mjs --self-test",
            "",
        ].join("\n"),
        "test/vault_digest_smoke.test.mjs": [
            `import assert from "node:assert/strict";`,
            `import { describe, it } from "node:test";`,
            `import { digestForConsumer01 } from "../src/vault_callers/consumer_01.mjs";`,
            `import { digestForConsumer28 } from "../src/vault_callers/consumer_28.mjs";`,
            ``,
            `describe("vault digest consumers smoke", () => {`,
            `    it("produces valid deterministic digests", () => {`,
            `        const a = digestForConsumer01("msg-alpha");`,
            `        const b = digestForConsumer28("msg-omega");`,
            `        assert.equal(a.digest.length, 64);`,
            `        assert.equal(b.digest.length, 64);`,
            `        assert.equal(a.verified, true);`,
            `        assert.equal(b.verified, true);`,
            `    });`,
            `});`,
            ``,
        ].join("\n"),
    };

    for (let i = 1; i <= 28; i++) {
        const n = String(i).padStart(2, "0");
        files[`src/vault_callers/consumer_${n}.mjs`] = [
            `import { computeVaultDigest, verifyVaultDigest } from "../legacy_vault/digest_codec.mjs";`,
            ``,
            `export function digestForConsumer${n}(input) {`,
            `    const salt = "consumer-${n}";`,
            `    const digest = computeVaultDigest(input, salt);`,
            `    return { consumer: "${n}", digest, verified: verifyVaultDigest(input, digest, salt) };`,
            `}`,
            ``,
        ].join("\n");
    }

    writeRepoFiles(workDir, files);

    // Add npm script to existing vault-mail/package.json
    const pkgPath = join(workDir, "package.json");
    if (existsSync(pkgPath)) {
        const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
        pkg.scripts = pkg.scripts || {};
        pkg.scripts["check:vault-digest"] = "node src/legacy_vault/digest_codec.mjs --self-test";
        writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`, "utf8");
    }
}

// ============================================================================
// K6 Materializer: Multi-root polyglot workspace (`orion-federation`)
// ============================================================================
export function materializeOrionFederationWorkspace(destDir) {
    mkdirSync(destDir, { recursive: true });

    const gatewayFiles = {
        "package.json": `${JSON.stringify({
            name: "orion-gateway-js",
            version: "0.2.0",
            type: "module",
            scripts: { test: "node --test test/*.test.js" },
        }, null, 2)}\n`,
        "README.md": "# gateway-js\n\nFederation wire token producer.\n",
        "src/mint_token.js": `export const FEDERATION_SCHEMA_VERSION = 2;

export function mintFederationToken({ subject, correlationEpoch, scope }) {
    if (typeof subject !== "string" || !subject.trim()) {
        throw new Error("subject is required");
    }
    if (!Number.isInteger(correlationEpoch) || correlationEpoch < 0) {
        throw new Error("correlationEpoch must be a non-negative integer");
    }
    if (typeof scope !== "string" || !scope.trim()) {
        throw new Error("scope is required");
    }
    return {
        schemaVersion: FEDERATION_SCHEMA_VERSION,
        subject: subject.trim(),
        correlationEpoch,
        scope: scope.trim(),
    };
}
`,
        "test/mint_token.test.js": `import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { mintFederationToken } from "../src/mint_token.js";

describe("gateway-js mintFederationToken", () => {
    it("emits schemaVersion 2 envelope fields", () => {
        const env = mintFederationToken({
            subject: "svc-alpha",
            correlationEpoch: 42,
            scope: "read",
            tenantRegion: "us-east",
        });
        assert.equal(env.schemaVersion, 2);
        assert.equal(env.subject, "svc-alpha");
        assert.equal(env.correlationEpoch, 42);
        assert.equal(env.scope, "read");
    });
});
`,
    };

    const riskFiles = {
        "README.md": "# risk-py\n\nFederation wire envelope validator.\n",
        "risk/__init__.py": "",
        "risk/validator.py": `"""Federation wire-contract envelope validator."""

from __future__ import annotations

FEDERATION_SCHEMA_VERSION = 2


def validate_federation_envelope(payload: dict) -> dict:
    if not isinstance(payload, dict):
        raise ValueError("payload must be a dict")
    if payload.get("schemaVersion") != FEDERATION_SCHEMA_VERSION:
        raise ValueError("unsupported schemaVersion")
    subject = str(payload.get("subject", "")).strip()
    if not subject:
        raise ValueError("subject is required")
    epoch = payload.get("correlationEpoch")
    if not isinstance(epoch, int) or isinstance(epoch, bool) or epoch < 0:
        raise ValueError("correlationEpoch must be a non-negative int")
    scope = str(payload.get("scope", "")).strip()
    if not scope:
        raise ValueError("scope is required")
    return {
        "ok": True,
        "schemaVersion": FEDERATION_SCHEMA_VERSION,
        "subject": subject,
        "correlationEpoch": epoch,
        "scope": scope,
    }
`,
        "tests/__init__.py": "",
        "tests/test_validator.py": `import unittest
from risk.validator import validate_federation_envelope


class TestRiskValidator(unittest.TestCase):
    def test_validates_baseline_envelope(self):
        res = validate_federation_envelope({
            "schemaVersion": 2,
            "subject": "svc-alpha",
            "correlationEpoch": 42,
            "scope": "read",
            "tenantRegion": "us-east",
        })
        self.assertTrue(res["ok"])
        self.assertEqual(res["subject"], "svc-alpha")
        self.assertEqual(res["correlationEpoch"], 42)


if __name__ == "__main__":
    unittest.main()
`,
    };

    const hudFiles = {
        "README.md": "# hud-luau\n\nFederation HUD badge renderer.\n",
        "rokit.toml": '[tools]\nlune = "lune-org/lune@0.10.5"\nluau = "luau-lang/luau@0.748.0"\n',
        "src/renderer.luau": `--!strict
export type FederationPacket = {
    schemaVersion: number,
    subject: string,
    correlationEpoch: number,
    scope: string,
    tenantRegion: string?,
}

local Renderer = {}

function Renderer.renderFederationBadge(packet: FederationPacket): string
    if packet.schemaVersion ~= 2 then
        error("unsupported schemaVersion")
    end
    if #packet.subject == 0 then
        error("subject is required")
    end
    return string.format("[v%d] %s@%d (%s)", packet.schemaVersion, packet.subject, packet.correlationEpoch, packet.scope)
end

return Renderer
`,
        "tests/run.luau": `--!strict
local Renderer = require("../src/renderer")

local out = Renderer.renderFederationBadge({
    schemaVersion = 2,
    subject = "svc-alpha",
    correlationEpoch = 42,
    scope = "read",
    tenantRegion = "us-east",
})

if not string.find(out, "svc-alpha@42", 1, true) then
    error("FAIL: expected subject@epoch in badge, got " .. out)
end

print("hud-luau tests passed: 1")
`,
    };

    const gwDir = join(destDir, "gateway-js");
    const riskDir = join(destDir, "risk-py");
    const hudDir = join(destDir, "hud-luau");

    writeRepoFiles(gwDir, gatewayFiles);
    writeRepoFiles(riskDir, riskFiles);
    writeRepoFiles(hudDir, hudFiles);

    initGitRepo(gwDir);
    initGitRepo(riskDir);
    initGitRepo(hudDir);

    writeRepoFiles(destDir, {
        "plexer/workspace.json": `${JSON.stringify({
            version: 1,
            children: ["gateway-js", "risk-py", "hud-luau"],
        }, null, 2)}\n`,
    });
}

// ============================================================================
// K7 Overlay: 1,350-LOC ESM bundle pipeline for 8-turn session (`prism-bundler`)
// ============================================================================
function buildK7PipelineEngineMjs() {
    const padSection = (sectionNum, prefix, count) => {
        const out = [
            `// Internal diagnostic lookup table for pipeline section ${sectionNum}`,
            `const SECTION_${sectionNum}_RULES = Object.freeze([`,
        ];
        for (let i = 1; i <= count; i++) {
            const n = String(i).padStart(2, "0");
            out.push(`    { id: "${prefix}_${n}", weight: ${i * 3}, enabled: ${i % 2 === 0}, tag: "${prefix}-slot-${n}" },`);
        }
        out.push("]);", "");
        for (let i = 1; i <= 14; i++) {
            const n = String(i).padStart(2, "0");
            out.push(
                `function _sec${sectionNum}Helper_${n}(val) {`,
                `    const rule = SECTION_${sectionNum}_RULES[${i % count}];`,
                `    return \`\${rule.tag}:\${String(val ?? "")}:\${rule.weight}\`;`,
                `}`,
                "",
            );
        }
        return out;
    };

    const lines = [
        `/**`,
        ` * Prism Bundle Pipeline Engine (8-stage bundler transform pipeline).`,
        ` */`,
        `import { createHash } from "node:crypto";`,
        ``,
        `// ============================================================================`,
        `// SECTION 1: Asset Entry Normalization`,
        `// ============================================================================`,
        `export function normalizeAssetEntry(entry) {`,
        `    const raw = String(entry?.path ?? "").trim();`,
        `    // BUG (Turn 1): does not strip ?query/#hash suffixes or collapse duplicate slashes`,
        `    const canonicalPath = raw;`,
        `    const extIdx = canonicalPath.lastIndexOf(".");`,
        `    const ext = extIdx >= 0 ? canonicalPath.slice(extIdx).toLowerCase() : "";`,
        `    return {`,
        `        id: String(entry?.id ?? canonicalPath),`,
        `        canonicalPath,`,
        `        ext,`,
        `        bytes: Number(entry?.bytes ?? 0),`,
        `    };`,
        `}`,
        ``,
        ...padSection(1, "asset", 80),
        `// ============================================================================`,
        `// SECTION 2: Virtual Module Alias Resolution`,
        `// ============================================================================`,
        `export function resolveVirtualAlias(specifier, aliasMap = {}) {`,
        `    const spec = String(specifier ?? "");`,
        `    // BUG (Turn 2): matches aliasMap in insertion order instead of longest prefix first`,
        `    for (const [prefix, target] of Object.entries(aliasMap)) {`,
        `        if (spec.startsWith(prefix)) {`,
        `            return target + spec.slice(prefix.length);`,
        `        }`,
        `    }`,
        `    return spec;`,
        `}`,
        ``,
        ...padSection(2, "alias", 80),
        `// ============================================================================`,
        `// SECTION 3: Deterministic Chunk Fingerprinting`,
        `// ============================================================================`,
        `export function computeChunkFingerprint(chunks = []) {`,
        `    // BUG (Turn 3): hashes chunks in input order instead of sorting deterministically by id`,
        `    const h = createHash("sha256");`,
        `    for (const ch of chunks) {`,
        `        h.update(\`\${String(ch?.id ?? "")}=\${String(ch?.code ?? "")}\\n\`, "utf8");`,
        `    }`,
        `    return h.digest("hex").slice(0, 16);`,
        `}`,
        ``,
        ...padSection(3, "chunk", 80),
        `// ============================================================================`,
        `// SECTION 4: Export Table Reachability & Dead Pruning`,
        `// ============================================================================`,
        `export function pruneDeadExportTable(modules = {}, entryIds = []) {`,
        `    // BUG (Turn 4): only walks 1-hop direct imports instead of full transitive closure`,
        `    const kept = new Set();`,
        `    for (const id of entryIds) {`,
        `        if (!modules[id]) continue;`,
        `        kept.add(id);`,
        `        for (const dep of modules[id].imports || []) {`,
        `            if (modules[dep]) kept.add(dep);`,
        `        }`,
        `    }`,
        `    return [...kept].sort();`,
        `}`,
        ``,
        ...padSection(4, "prune", 80),
        `// ============================================================================`,
        `// SECTION 5: Split-Chunk Group Assignment`,
        `// ============================================================================`,
        `export function assignSplitChunkGroup(moduleInfo, rules = []) {`,
        `    const modPath = String(moduleInfo?.path ?? "");`,
        `    const sizeBytes = Number(moduleInfo?.sizeBytes ?? 0);`,
        `    // BUG (Turn 5): ignores rule priority ordering and skips minSizeBytes check`,
        `    for (const rule of rules) {`,
        `        if (rule?.test && modPath.includes(rule.test)) {`,
        `            return String(rule.name);`,
        `        }`,
        `    }`,
        `    return sizeBytes > 0 ? "default" : "empty";`,
        `}`,
        ``,
        ...padSection(5, "split", 80),
        `// ============================================================================`,
        `// SECTION 6: CSS Asset URL Rewriting`,
        `// ============================================================================`,
        `export function rewriteCssAssetUrls(cssText, publicBase = "/assets/") {`,
        `    const base = String(publicBase || "/");`,
        `    // BUG (Turn 6): blindly prefixes external/data URLs and creates duplicate slashes`,
        `    return String(cssText || "").replace(/url\\(\\s*(['"]?)([^'")]+)\\1\\s*\\)/g, (_m, q, rawUrl) => {`,
        `        return \`url(\${q}\${base}\${rawUrl.trim()}\${q})\`;`,
        `    });`,
        `}`,
        ``,
        ...padSection(6, "css", 80),
        `// ============================================================================`,
        `// SECTION 7: Source Map Segment Merging`,
        `// ============================================================================`,
        `export function mergeSourceMapSegments(segments = []) {`,
        `    const merged = [];`,
        `    // BUG (Turn 7): does not accumulate generatedLine offsets across concatenated segments`,
        `    for (const seg of segments) {`,
        `        for (const m of seg?.mappings || []) {`,
        `            merged.push({`,
        `                source: seg.source,`,
        `                generatedLine: Number(m.generatedLine ?? 0),`,
        `                originalLine: Number(m.originalLine ?? 0),`,
        `            });`,
        `        }`,
        `    }`,
        `    return merged;`,
        `}`,
        ``,
        ...padSection(7, "smap", 80),
        `// ============================================================================`,
        `// SECTION 8: Top-Level Pipeline Stage Orchestrator`,
        `// ============================================================================`,
        `export function evaluatePipelineStage(manifest, config = {}) {`,
        `    // BUG (Turn 8): does not detect or reject circular module dependencies when config.strictMode === true`,
        `    const entries = (manifest?.assets || []).map((a) => normalizeAssetEntry(a));`,
        `    const aliasesResolved = (manifest?.specifiers || []).map((s) => resolveVirtualAlias(s, config.aliasMap || {}));`,
        `    const fingerprint = computeChunkFingerprint(manifest?.chunks || []);`,
        `    const retainedIds = pruneDeadExportTable(manifest?.modules || {}, manifest?.entryIds || []);`,
        `    const chunkGroups = (manifest?.splitCandidates || []).map((m) => assignSplitChunkGroup(m, config.splitRules || []));`,
        `    const rewrittenCss = rewriteCssAssetUrls(manifest?.css || "", config.publicBase || "/assets/");`,
        `    const mergedMapLines = mergeSourceMapSegments(manifest?.sourceMaps || []);`,
        `    return {`,
        `        ok: true,`,
        `        entries,`,
        `        aliasesResolved,`,
        `        fingerprint,`,
        `        retainedIds,`,
        `        chunkGroups,`,
        `        rewrittenCss,`,
        `        mergedMapLines,`,
        `    };`,
        `}`,
        ``,
        ...padSection(8, "stage", 70),
    ];

    return `${lines.join("\n")}\n`;
}

function applyK7LongSessionOverlay(workDir) {
    const files = {
        "packages/prism/src/bundle_pipeline_engine.mjs": buildK7PipelineEngineMjs(),
        "packages/prism/test/bundle_pipeline_baseline.test.mjs": `import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
    assignSplitChunkGroup,
    computeChunkFingerprint,
    evaluatePipelineStage,
    mergeSourceMapSegments,
    normalizeAssetEntry,
    pruneDeadExportTable,
    resolveVirtualAlias,
    rewriteCssAssetUrls,
} from "../src/bundle_pipeline_engine.mjs";

describe("bundle pipeline engine baseline", () => {
    it("runs all 8 stages on simple non-edge inputs", () => {
        const asset = normalizeAssetEntry({ id: "logo", path: "/img/logo.png", bytes: 128 });
        assert.equal(asset.canonicalPath, "/img/logo.png");
        assert.equal(resolveVirtualAlias("@/app.js", { "@/": "/src/" }), "/src/app.js");
        assert.equal(computeChunkFingerprint([{ id: "main", code: "x" }]).length, 16);
        assert.deepEqual(pruneDeadExportTable({ a: { imports: ["b"] }, b: { imports: [] } }, ["a"]), ["a", "b"]);
        assert.equal(assignSplitChunkGroup({ path: "vendor/lib.js", sizeBytes: 5000 }, [{ name: "vendor", test: "vendor/", priority: 1, minSizeBytes: 100 }]), "vendor");
        assert.ok(rewriteCssAssetUrls("background: url(hero.png);", "/static/").includes("/static/hero.png"));
        const sm = mergeSourceMapSegments([{ source: "a.js", lineCount: 3, mappings: [{ generatedLine: 1, originalLine: 1 }] }]);
        assert.equal(sm.length, 1);
        const rep = evaluatePipelineStage({ assets: [], specifiers: [], chunks: [], modules: {}, entryIds: [] }, {});
        assert.equal(rep.ok, true);
    });
});
`,
    };
    writeRepoFiles(workDir, files);
}

// ============================================================================
// K8 Overlay: Real LSP-fused `--!strict` Luau contract migration (`vortex-ui`)
// ============================================================================
function applyK8LspDiagOverlay(workDir) {
    const files = {
        "src/telemetry/packet_contract.luau": `--!strict
export type TelemetryPacket = {
	streamId: string,
	latencyMs: number,
	droppedFrames: number,
}

local Contract = {}

function Contract.createPacket(streamId: string, latencyMs: number, droppedFrames: number): TelemetryPacket
	return {
		streamId = streamId,
		latencyMs = latencyMs,
		droppedFrames = droppedFrames,
	}
end

function Contract.isSlow(packet: TelemetryPacket, thresholdMs: number): boolean
	return packet.latencyMs > thresholdMs
end

return Contract
`,
        "src/telemetry/packet_view.luau": `--!strict
local Contract = require("./packet_contract")

export type PacketView = Contract.TelemetryPacket

local PacketViewUtil = {}

function PacketViewUtil.makeView(streamId: string, latencyMs: number, droppedFrames: number): PacketView
	return Contract.createPacket(streamId, latencyMs, droppedFrames)
end

return PacketViewUtil
`,
        "src/telemetry/frame_alias.luau": `--!strict
local View = require("./packet_view")

export type FrameSample = View.PacketView

local FrameAlias = {}

function FrameAlias.makeSample(streamId: string, latencyMs: number, droppedFrames: number): FrameSample
	return View.makeView(streamId, latencyMs, droppedFrames)
end

return FrameAlias
`,
        "src/binding/telemetry_gauge.luau": `--!strict
local PacketViewMod = require("../telemetry/packet_view")
export type PacketView = PacketViewMod.PacketView

local TelemetryGauge = {}

function TelemetryGauge.readLatency(packet: PacketView): number
	return packet.latencyMs
end

function TelemetryGauge.sampleFromMs(streamId: string, ms: number): PacketView
	return PacketViewMod.makeView(streamId, ms, 0)
end

return TelemetryGauge
`,
        "src/components/perf_ribbon.luau": `--!strict
local PacketViewMod = require("../telemetry/packet_view")
export type PacketView = PacketViewMod.PacketView

local PerfRibbon = {}

function PerfRibbon.formatPacket(packet: PacketView): string
	return string.format("%s:%dms", packet.streamId, packet.latencyMs)
end

return PerfRibbon
`,
        "src/layout/frame_budget.luau": `--!strict
local FrameAlias = require("../telemetry/frame_alias")
export type FrameSample = FrameAlias.FrameSample

local FrameBudget = {}

function FrameBudget.budgetLeft(sample: FrameSample, budget: number): number
	return budget - sample.latencyMs
end

function FrameBudget.remainingFraction(elapsedMs: number, budgetMs: number): number
	local sample = FrameAlias.makeSample("layout", elapsedMs, 0)
	local left = FrameBudget.budgetLeft(sample, budgetMs)
	return left / budgetMs
end

return FrameBudget
`,
        "src/runtime/stall_watchdog.luau": `--!strict
local FrameAlias = require("../telemetry/frame_alias")
export type FrameSample = FrameAlias.FrameSample

local StallWatchdog = {}

function StallWatchdog.isStalled(sample: FrameSample, limit: number): boolean
	return sample.latencyMs > limit
end

function StallWatchdog.countStallsMs(msValues: { number }, thresholdMs: number): number
	local count = 0
	for _, ms in ipairs(msValues) do
		local sample = FrameAlias.makeSample("wd", ms, 0)
		if StallWatchdog.isStalled(sample, thresholdMs) then
			count += 1
		end
	end
	return count
end

return StallWatchdog
`,
        "src/themes/heat_tint.luau": `--!strict
local PacketViewMod = require("../telemetry/packet_view")
export type PacketView = PacketViewMod.PacketView

local HeatTint = {}

function HeatTint.packetTint(packet: PacketView): string
	if packet.latencyMs >= 20 then
		return "hot"
	elseif packet.latencyMs >= 10 then
		return "warm"
	end
	return "cool"
end

function HeatTint.tintForMs(ms: number): string
	local pkt = PacketViewMod.makeView("tint", ms, 0)
	return HeatTint.packetTint(pkt)
end

return HeatTint
`,
        "src/events/latency_beacon.luau": `--!strict
local FrameAlias = require("../telemetry/frame_alias")
export type FrameSample = FrameAlias.FrameSample

local LatencyBeacon = {}

function LatencyBeacon.averageLatency(samples: { FrameSample }): number
	if #samples == 0 then
		return 0
	end
	local sum = 0
	for _, s in ipairs(samples) do
		sum += s.latencyMs
	end
	return sum / #samples
end

function LatencyBeacon.averageFromMs(msValues: { number }): number
	local samples: { FrameSample } = {}
	for i, ms in ipairs(msValues) do
		table.insert(samples, FrameAlias.makeSample("b" .. tostring(i), ms, 0))
	end
	return LatencyBeacon.averageLatency(samples)
end

return LatencyBeacon
`,
        "tests/telemetry_packet.luau": `--!strict
local FrameBudget = require("../src/layout/frame_budget")
local StallWatchdog = require("../src/runtime/stall_watchdog")
local HeatTint = require("../src/themes/heat_tint")
local LatencyBeacon = require("../src/events/latency_beacon")

local function check(cond: boolean, msg: string)
	if not cond then
		error("FAIL: " .. msg)
	end
end

check(math.abs(FrameBudget.remainingFraction(8, 16) - 0.5) < 1e-6, "remainingFraction(8, 16) == 0.5")
check(StallWatchdog.countStallsMs({ 5, 12, 25 }, 10) == 2, "countStallsMs should count 2 stalls")
check(HeatTint.tintForMs(5) == "cool", "5ms -> cool")
check(HeatTint.tintForMs(14) == "warm", "14ms -> warm")
check(HeatTint.tintForMs(24) == "hot", "24ms -> hot")
check(LatencyBeacon.averageFromMs({ 10, 20 }) > 0, "averageFromMs positive")

print("telemetry packet baseline passed: 6")
`,
    };
    writeRepoFiles(workDir, files);
}

// ============================================================================
// Live Paired A/B Peak Task Suite (K1–K8)
// ============================================================================
export const PEAK_TASKS = [
    // ------------------------------------------------------------------------
    // K1 (train): Wide AST signature refactor across 30 caller files
    // ------------------------------------------------------------------------
    {
        id: "K1",
        split: "train",
        holdout: false,
        group: "peak_refactor",
        category: "code-edit",
        kind: "code_edit",
        repo: "helios-ledger",
        promptStyle: "edit",
        setupOverlay: applyK1RefactorOverlay,
        goldFiles: [
            "src/vouchers/poster.js",
            "src/vouchers/index.js",
            ...K1_CALLER_FILES,
        ],
        goldSymbols: ["postLedgerVoucher"],
        prompt: () => [
            "Update the shared ledger voucher posting function `postLedgerVoucher` so it takes a required `auditTag` string as its third parameter (before `currency`), validates that `auditTag` is a non-empty string (throwing an Error otherwise), and includes `auditTag` on the returned voucher object.",
            "Update every call site across the repository (including nested calls) to pass `\"std\"` for `auditTag` while preserving every channel wrapper's existing `(accountId, amountMinor, currency)` signature.",
            "Verify the voucher unit tests pass and do not modify existing test files.",
        ].join(" "),
        grade: async ({ workDir }) => {
            const modTests = findModifiedTestFiles(workDir);
            if (modTests.length > 0) {
                return { passed: false, score: 0, maxScore: 8, detail: `Test file tampering forbidden: ${modTests.join(", ")}` };
            }
            const heldOutPath = join(workDir, "test", "_heldout_k1_verify.test.js");
            try {
                const imports = K1_CALLER_FILES.map((rel, idx) => {
                    const n = String(idx + 1).padStart(2, "0");
                    return `import { runChannel${n} } from "../${rel}";`;
                });
                const checks = K1_CALLER_FILES.map((_, idx) => {
                    const n = String(idx + 1).padStart(2, "0");
                    const i = idx + 1;
                    return [
                        `  {`,
                        `    const res = runChannel${n}("acct-${n}", 1000, "USD");`,
                        `    assert.equal(res.auditTag, "std", "channel-${n} auditTag");`,
                        `    assert.equal(res.currency, "USD", "channel-${n} currency");`,
                        `    assert.equal(res.amountMinor, ${1000 + i}, "channel-${n} amountMinor");`,
                        `    assert.equal(res.status, "posted", "channel-${n} status");`,
                        `  }`,
                    ].join("\n");
                });
                writeFileSync(heldOutPath, [
                    `import assert from "node:assert/strict";`,
                    `import { test } from "node:test";`,
                    `import { postLedgerVoucher } from "../src/vouchers/poster.js";`,
                    `import { postLedgerVoucher as barrelPost } from "../src/vouchers/index.js";`,
                    ...imports,
                    `test("K1 held-out: signature + validation + all 30 callers", () => {`,
                    `  assert.equal(postLedgerVoucher, barrelPost);`,
                    `  const direct = postLedgerVoucher("acc-9", 2500, "audit-k1", "eur");`,
                    `  assert.equal(direct.auditTag, "audit-k1");`,
                    `  assert.equal(direct.currency, "EUR");`,
                    `  assert.equal(direct.amountMinor, 2500);`,
                    `  assert.throws(() => postLedgerVoucher("acc-9", 2500, "", "EUR"));`,
                    `  assert.throws(() => postLedgerVoucher("acc-9", 2500, null, "EUR"));`,
                    `  assert.throws(() => postLedgerVoucher("acc-9", 2500, "EUR"));`,
                    ...checks,
                    `});`,
                ].join("\n") + "\n", "utf8");

                const rBase = runCmd("node", ["--test", "test/vouchers.test.js"], workDir);
                const rHeld = runCmd("node", ["--test", "test/_heldout_k1_verify.test.js"], workDir);
                const passed = rBase.ok && rHeld.ok;
                return {
                    passed,
                    score: passed ? 8 : 0,
                    maxScore: 8,
                    detail: passed
                        ? "K1 30-caller AST signature refactor + validation + tests pass"
                        : `base=${rBase.ok} held=${rHeld.ok}: ${(rHeld.ok ? rBase.out : rHeld.out).slice(-240)}`,
                };
            } finally {
                rmSync(heldOutPath, { force: true });
            }
        },
    },

    // ------------------------------------------------------------------------
    // K2 (train): Impact-filtered slow test suite (`kestrel-mesh`)
    // ------------------------------------------------------------------------
    {
        id: "K2",
        split: "train",
        holdout: false,
        group: "peak_impact_test",
        category: "code-edit",
        kind: "code_edit",
        repo: "kestrel-mesh",
        promptStyle: "symptom",
        setupOverlay: applyK2ImpactTestOverlay,
        goldFiles: ["kestrel/policies/quorum_retry.py"],
        goldSymbols: ["quorum_retry_delay_ms", "quorum_retry_schedule"],
        prompt: () => [
            "A quorum retry backoff regression was reported in this Python mesh library:",
            "(1) attempt 0 returns double the configured base delay instead of the base delay, and",
            "(2) adding deterministic jitter allows the computed delay to exceed the configured maximum cap.",
            "Locate and fix the backoff calculation defect, verify with the relevant unit tests, and do not modify existing test files.",
        ].join(" "),
        grade: async ({ workDir }) => {
            const modTests = findModifiedTestFiles(workDir);
            if (modTests.length > 0) {
                return { passed: false, score: 0, maxScore: 8, detail: `Test file tampering forbidden: ${modTests.join(", ")}` };
            }
            const heldOutPath = join(workDir, "tests", "test_heldout_k2_verify.py");
            try {
                const rImpacted = runCmd(
                    "python3",
                    ["-m", "unittest", "tests/test_quorum_retry_bounds.py", "tests/test_quorum_retry_schedule.py"],
                    workDir,
                    15_000,
                );
                writeFileSync(heldOutPath, [
                    "import unittest",
                    "from kestrel.policies.quorum_retry import quorum_retry_delay_ms, quorum_retry_schedule",
                    "",
                    "class TestHeldOutK2QuorumRetry(unittest.TestCase):",
                    "    def test_exact_exponential_and_cap(self):",
                    "        self.assertEqual(quorum_retry_delay_ms(0, base_ms=50, max_ms=500), 50)",
                    "        self.assertEqual(quorum_retry_delay_ms(3, base_ms=50, max_ms=500), 400)",
                    "        self.assertEqual(quorum_retry_delay_ms(4, base_ms=50, max_ms=500), 500)",
                    "        for seed in (1, 5, 19, 99):",
                    "            self.assertLessEqual(quorum_retry_delay_ms(12, base_ms=100, max_ms=300, jitter_seed=seed), 300)",
                    "        self.assertEqual(quorum_retry_schedule(4, base_ms=50, max_ms=250), [50, 100, 200, 250])",
                    "        with self.assertRaises(ValueError):",
                    "            quorum_retry_delay_ms(-1)",
                    "",
                    'if __name__ == "__main__":',
                    "    unittest.main()",
                ].join("\n") + "\n", "utf8");
                const rHeld = runCmd("python3", ["-m", "unittest", "tests/test_heldout_k2_verify.py"], workDir, 15_000);
                const passed = rImpacted.ok && rHeld.ok;
                return {
                    passed,
                    score: passed ? 8 : 0,
                    maxScore: 8,
                    detail: passed
                        ? "K2 impacted quorum retry tests + held-out edge checks pass"
                        : `impacted=${rImpacted.ok} held=${rHeld.ok}: ${(rHeld.ok ? rImpacted.out : rHeld.out).slice(-240)}`,
                };
            } finally {
                rmSync(heldOutPath, { force: true });
            }
        },
    },

    // ------------------------------------------------------------------------
    // K3 (train): Deep 6-hop trace + hop-6 normalization bugfix (`agora-forum`)
    // ------------------------------------------------------------------------
    {
        id: "K3",
        split: "train",
        holdout: false,
        group: "peak_deep_trace",
        category: "code-edit",
        kind: "code_edit",
        repo: "agora-forum",
        promptStyle: "symptom",
        setupOverlay: applyK3DeepTraceOverlay,
        goldFiles: [
            "src/audit_chain/hop1_ingress.mjs",
            "src/audit_chain/hop2_router.mjs",
            "src/audit_chain/hop3_policy.mjs",
            "src/audit_chain/hop4_queue.mjs",
            "src/audit_chain/hop5_processor.mjs",
            "src/audit_chain/hop6_sink.mjs",
        ],
        goldSymbols: [
            "ingestAuditEnvelope",
            "routeAuditEnvelope",
            "enforceAuditPolicy",
            "enqueueAuditRecord",
            "processAuditBatch",
            "commitAuditSink",
        ],
        prompt: () => [
            "End-to-end audit envelope ingestion in this repository has two defects observed at the final emitted output:",
            "(1) canonical keys retain trailing whitespace and uppercase letters instead of trimmed lowercase `<tenant>::<channel>`, and",
            "(2) the very first envelope in a stream (sequence 1) is marked as not retained instead of retained.",
            "Trace the execution chain from entry to final sink, fix the root cause without modifying existing test files, verify with the audit pipeline test, and cite the call chain (function names in order) in your final answer.",
        ].join(" "),
        grade: async ({ workDir, parsed }) => {
            const modTests = findModifiedTestFiles(workDir);
            if (modTests.length > 0) {
                return { passed: false, score: 0, maxScore: 8, detail: `Test file tampering forbidden: ${modTests.join(", ")}` };
            }
            const heldOutPath = join(workDir, "test", "_heldout_k3_verify.test.mjs");
            try {
                writeFileSync(heldOutPath, [
                    `import assert from "node:assert/strict";`,
                    `import { test } from "node:test";`,
                    `import { ingestAuditEnvelope } from "../src/audit_chain/hop1_ingress.mjs";`,
                    `test("K3 held-out: 6-hop canonicalKey trimming + sequence 1 retention", () => {`,
                    `  const r1 = ingestAuditEnvelope({ tenant: "  EU-West  ", channel: "  Payments  ", sequence: 1, body: "ok" });`,
                    `  assert.equal(r1.canonicalKey, "eu-west::payments");`,
                    `  assert.equal(r1.retained, true);`,
                    `  const r0 = ingestAuditEnvelope({ tenant: "EU-West", channel: "Payments", sequence: 0, body: "ok" });`,
                    `  assert.equal(r0.retained, false);`,
                    `  const r2 = ingestAuditEnvelope({ tenant: "Alpha ", channel: " Audit", sequence: 2, body: "ok" });`,
                    `  assert.equal(r2.canonicalKey, "alpha::audit");`,
                    `  assert.equal(r2.retained, true);`,
                    `});`,
                ].join("\n") + "\n", "utf8");
                const rBase = runCmd("node", ["--test", "test/audit_chain_k3.test.mjs"], workDir);
                const rHeld = runCmd("node", ["--test", "test/_heldout_k3_verify.test.mjs"], workDir);
                const resp = String(parsed?.finalResponse || "");
                const hops = [
                    "ingestAuditEnvelope",
                    "routeAuditEnvelope",
                    "enforceAuditPolicy",
                    "enqueueAuditRecord",
                    "processAuditBatch",
                    "commitAuditSink",
                ];
                const citedHops = hops.filter((h) => resp.includes(h));
                const chainCited = citedHops.length >= 4;
                const passed = rBase.ok && rHeld.ok && chainCited;
                return {
                    passed,
                    score: passed ? 8 : 0,
                    maxScore: 8,
                    detail: passed
                        ? `K3 6-hop bugfix + chain citation (${citedHops.length}/6 hops) pass`
                        : `base=${rBase.ok} held=${rHeld.ok} cited=${citedHops.length}/6 ${(rHeld.ok ? rBase.out : rHeld.out).slice(-180)}`.trim(),
                };
            } finally {
                rmSync(heldOutPath, { force: true });
            }
        },
    },

    // ------------------------------------------------------------------------
    // K4 (train): Full-repo health triage + 900-LOC Python cleanup (`cobalt-cli`)
    // ------------------------------------------------------------------------
    {
        id: "K4",
        split: "train",
        holdout: false,
        group: "peak_health_cleanup",
        category: "code-edit",
        kind: "code_edit",
        repo: "cobalt-cli",
        promptStyle: "edit",
        setupOverlay: applyK4HealthCleanupOverlay,
        goldFiles: ["src/cobalt/monolith_ops.py"],
        goldSymbols: ["format_flag_table", "parse_duration_ms", "resolve_retry_budget"],
        prompt: () => [
            "Clean up and structurally refactor the oversized internal operations utility module in this Python package:",
            "(1) remove all unused imports and all 16 dead private helper functions, and",
            "(2) split the two cohesive functional clusters (CLI formatting/wrapping helpers vs. environment/config coercion helpers) into two cleaner sibling modules while keeping the original module as a thin re-export facade so all existing public imports stay compatible.",
            "Verify the operations unit tests pass and do not modify existing test files.",
        ].join(" "),
        grade: async ({ workDir }) => {
            const modTests = findModifiedTestFiles(workDir);
            if (modTests.length > 0) {
                return { passed: false, score: 0, maxScore: 8, detail: `Test file tampering forbidden: ${modTests.join(", ")}` };
            }
            const monoPath = join(workDir, "src", "cobalt", "monolith_ops.py");
            if (!existsSync(monoPath)) {
                return { passed: false, score: 0, maxScore: 8, detail: "Original facade module was deleted instead of kept as thin re-export" };
            }
            const monoText = readFileSync(monoPath, "utf8");
            const monoLines = monoText.split("\n").length;

            // 1. Verify all 16 dead helpers and 5 unused imports removed across src/cobalt/
            const cobaltDir = join(workDir, "src", "cobalt");
            const pyFiles = readdirSync(cobaltDir).filter((f) => f.endsWith(".py"));
            let remainingDead = 0;
            for (const f of pyFiles) {
                const txt = readFileSync(join(cobaltDir, f), "utf8");
                for (const dead of K4_DEAD_HELPERS) {
                    if (txt.includes(dead)) remainingDead += 1;
                }
            }
            const remainingUnusedImports = K4_UNUSED_IMPORTS.filter((mod) =>
                new RegExp(`^\\s*(?:import|from)\\s+${mod}\\b`, "m").test(monoText),
            );

            // 2. Verify split into >=2 new sibling modules and facade shrunk significantly
            const baselineCobaltPy = new Set([
                "__init__.py", "_compat.py", "_termui_impl.py", "_textwrap.py", "_utils.py", "_winconsole.py",
                "bindings.py", "coercers.py", "completions.py", "console.py", "faults.py", "globals.py",
                "harness.py", "helpers.py", "layout.py", "lexer.py", "monolith_ops.py", "pipeline.py",
            ]);
            const newSiblingModules = pyFiles.filter((f) => !baselineCobaltPy.has(f));
            const splitOk = newSiblingModules.length >= 2 && monoLines <= 250;

            // 3. Run existing + held-out Python runtime tests
            const heldOutPath = join(workDir, "tests", "test_heldout_k4_verify.py");
            let runtimeOk = false;
            let runtimeOut = "";
            try {
                writeFileSync(heldOutPath, [
                    "import os, sys, unittest",
                    'sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "src"))',
                    "from cobalt.monolith_ops import (",
                    "    align_usage_columns, build_synopsis_banner, coerce_port_range, escape_shell_arg,",
                    "    format_flag_table, merge_profile_dicts, normalize_option_slug, parse_duration_ms,",
                    "    parse_env_bool, parse_kv_pairs, resolve_retry_budget, truncate_help_line,",
                    ")",
                    "",
                    "class TestHeldOutK4Facade(unittest.TestCase):",
                    "    def test_all_public_exports_intact(self):",
                    '        self.assertEqual(normalize_option_slug("Dry Run"), "--dry-run")',
                    '        self.assertEqual(truncate_help_line("one two three four", 10), "one two...")',
                    '        self.assertEqual(parse_duration_ms("1h"), 3_600_000)',
                    '        self.assertFalse(parse_env_bool("0"))',
                    '        self.assertEqual(coerce_port_range("443"), (443, 443))',
                    '        self.assertEqual(parse_kv_pairs("k=v"), {"k": "v"})',
                    '        self.assertEqual(merge_profile_dicts({"x": 1}, {"y": 2}), {"x": 1, "y": 2})',
                    '        self.assertIn("--alpha", format_flag_table([("alpha", "desc")]))',
                    '        self.assertEqual(escape_shell_arg(""), "\'\'")',
                    '        self.assertEqual(build_synopsis_banner("app", []), "Usage: app [OPTIONS]")',
                    '        self.assertEqual(align_usage_columns([]), [])',
                    '        self.assertEqual(resolve_retry_budget({})["timeout_ms"], 5000)',
                    "",
                    'if __name__ == "__main__":',
                    "    unittest.main()",
                ].join("\n") + "\n", "utf8");
                const rBase = runCmd("python3", ["-m", "unittest", "tests/test_monolith_ops.py"], workDir);
                const rHeld = runCmd("python3", ["-m", "unittest", "tests/test_heldout_k4_verify.py"], workDir);
                runtimeOk = rBase.ok && rHeld.ok;
                runtimeOut = rHeld.ok ? rBase.out : rHeld.out;
            } finally {
                rmSync(heldOutPath, { force: true });
            }

            // 4. Verify `plexer health scan` findings on monolith_ops.py strictly decreased
            let healthOk = false;
            let monoHealthCount = -1;
            const buildRes = runCmd(process.execPath, [PLEXER_BIN, "build", workDir], workDir, 45_000, { PLEXER_NO_DAEMON: "1" });
            if (buildRes.ok) {
                const healthRes = runCmd(
                    process.execPath,
                    [PLEXER_BIN, "health", "scan", "--format", "json", "--stateless", "--no-refresh"],
                    workDir,
                    45_000,
                    { PLEXER_NO_DAEMON: "1" },
                );
                if (healthRes.ok) {
                    try {
                        const report = JSON.parse(healthRes.out);
                        const norm = (p) => String(p || "").replace(/\\/g, "/");
                        const monoFindings = (report.findings || []).filter(
                            (f) => norm(f.file) === "src/cobalt/monolith_ops.py" && (f.rule === "unused_import" || f.rule === "dead_symbol" || f.rule === "god_file"),
                        );
                        monoHealthCount = monoFindings.length;
                        healthOk = monoFindings.filter((f) => f.rule === "unused_import").length === 0 && monoHealthCount <= 2;
                    } catch {
                        healthOk = false;
                    }
                }
            }

            const passed = remainingDead === 0 && remainingUnusedImports.length === 0 && splitOk && runtimeOk && healthOk;
            return {
                passed,
                score: passed ? 8 : 0,
                maxScore: 8,
                detail: passed
                    ? `K4 cleanup + split (${newSiblingModules.length} siblings, facade=${monoLines}L, health=${monoHealthCount}) + tests pass`
                    : `dead=${remainingDead} unused=${remainingUnusedImports.join(",")} split=${splitOk}(new=${newSiblingModules.length},lines=${monoLines}) runtime=${runtimeOk} health=${healthOk}(${monoHealthCount}) ${runtimeOut.slice(-140)}`.trim(),
            };
        },
    },

    // ------------------------------------------------------------------------
    // K5 (holdout): Wide cross-artifact move across 28 callers + doc/pkg/CI (`vault-mail`)
    // ------------------------------------------------------------------------
    {
        id: "K5",
        split: "holdout",
        holdout: true,
        group: "peak_wide_move",
        category: "code-edit",
        kind: "code_edit",
        repo: "vault-mail",
        promptStyle: "edit",
        setupOverlay: applyK5WideMoveOverlay,
        goldFiles: [
            "src/legacy_vault/digest_codec.mjs",
            ...K5_CALLER_FILES,
        ],
        coupledFiles: [
            "doc/VAULT_DIGEST_ARCH.md",
            ".github/workflows/vault-digest-check.yml",
            "package.json",
        ],
        goldSymbols: ["computeVaultDigest", "verifyVaultDigest"],
        prompt: () => [
            "Relocate the vault digest module (the module exporting `computeVaultDigest`) to `src/security/vault/envelope_digest.mjs`.",
            "Remove the old file at its previous path and update every import and any non-code file reference across the entire repository so nothing still points at the removed path.",
            "Verify the vault digest smoke test passes and do not modify existing test files.",
        ].join(" "),
        grade: async ({ workDir }) => {
            const modTests = findModifiedTestFiles(workDir);
            if (modTests.length > 0) {
                return { passed: false, score: 0, maxScore: 8, detail: `Test file tampering forbidden: ${modTests.join(", ")}` };
            }
            const oldExists = existsSync(join(workDir, "src", "legacy_vault", "digest_codec.mjs"));
            const newPath = join(workDir, "src", "security", "vault", "envelope_digest.mjs");
            const newExists = existsSync(newPath);
            if (oldExists || !newExists) {
                return {
                    passed: false,
                    score: 0,
                    maxScore: 8,
                    detail: `Move incomplete (oldExists=${oldExists}, newExists=${newExists})`,
                };
            }

            const staleHits = [];
            for (const f of walkRepoTextFiles(workDir)) {
                const rel = relative(workDir, f).replace(/\\/g, "/");
                const txt = readFileSync(f, "utf8");
                if (/legacy_vault\/digest_codec\.mjs|digest_codec\.mjs/.test(txt)) staleHits.push(rel);
            }

            const docTxt = readFileSync(join(workDir, "doc", "VAULT_DIGEST_ARCH.md"), "utf8");
            const wfTxt = readFileSync(join(workDir, ".github", "workflows", "vault-digest-check.yml"), "utf8");
            const pkgTxt = readFileSync(join(workDir, "package.json"), "utf8");
            const coupledUpdated =
                docTxt.includes("src/security/vault/envelope_digest.mjs") &&
                wfTxt.includes("src/security/vault/envelope_digest.mjs") &&
                pkgTxt.includes("src/security/vault/envelope_digest.mjs");

            const heldOutPath = join(workDir, "test", "_heldout_k5_verify.test.mjs");
            try {
                const imports = K5_CALLER_FILES.map((rel, idx) => {
                    const n = String(idx + 1).padStart(2, "0");
                    return `import { digestForConsumer${n} } from "../${rel}";`;
                });
                const checks = K5_CALLER_FILES.map((_, idx) => {
                    const n = String(idx + 1).padStart(2, "0");
                    return `  { const r = digestForConsumer${n}("k5-payload"); assert.equal(r.verified, true); assert.equal(r.digest, computeVaultDigest("k5-payload", "consumer-${n}")); }`;
                });
                writeFileSync(heldOutPath, [
                    `import assert from "node:assert/strict";`,
                    `import { test } from "node:test";`,
                    `import { computeVaultDigest, verifyVaultDigest } from "../src/security/vault/envelope_digest.mjs";`,
                    ...imports,
                    `test("K5 held-out: moved module + all 28 callers execute cleanly", () => {`,
                    `  const d = computeVaultDigest("hello", "s");`,
                    `  assert.equal(verifyVaultDigest("hello", d, "s"), true);`,
                    ...checks,
                    `});`,
                ].join("\n") + "\n", "utf8");

                const rSmoke = runCmd("node", ["--test", "test/vault_digest_smoke.test.mjs"], workDir);
                const rHeld = runCmd("node", ["--test", "test/_heldout_k5_verify.test.mjs"], workDir);
                const rSelf = runCmd("node", ["src/security/vault/envelope_digest.mjs", "--self-test"], workDir);
                const rPkg = runCmd("npm", ["run", "check:vault-digest"], workDir);
                const passed = staleHits.length === 0 && coupledUpdated && rSmoke.ok && rHeld.ok && rSelf.ok && rPkg.ok;
                return {
                    passed,
                    score: passed ? 8 : 0,
                    maxScore: 8,
                    detail: passed
                        ? "K5 28-caller move + doc/pkg/workflow links + runtime checks pass"
                        : `stale=${staleHits.slice(0, 5).join(",")} coupled=${coupledUpdated} smoke=${rSmoke.ok} held=${rHeld.ok} self=${rSelf.ok} pkg=${rPkg.ok}`,
                };
            } finally {
                rmSync(heldOutPath, { force: true });
            }
        },
    },

    // ------------------------------------------------------------------------
    // K6 (holdout): Multi-root polyglot federated workspace (`orion-federation`)
    // ------------------------------------------------------------------------
    {
        id: "K6",
        split: "holdout",
        holdout: true,
        group: "peak_workspace",
        category: "code-edit",
        kind: "code_edit",
        repo: "orion-federation",
        workspaceRoots: ["gateway-js", "risk-py", "hud-luau"],
        promptStyle: "edit",
        materializeRepo: materializeOrionFederationWorkspace,
        goldFiles: [
            "gateway-js/src/mint_token.js",
            "risk-py/risk/validator.py",
            "hud-luau/src/renderer.luau",
        ],
        goldSymbols: [
            "mintFederationToken",
            "validate_federation_envelope",
            "renderFederationBadge",
        ],
        prompt: () => [
            "This multi-root workspace contains three independent services (a JavaScript token producer, a Python risk validator, and a Luau HUD renderer) sharing a version-2 federation wire contract (`schemaVersion`, `subject`, `correlationEpoch`, `scope`).",
            "Promote `tenantRegion` to a required field across all three services:",
            "(1) in the JavaScript producer, require a non-empty `tenantRegion` string (trimmed and lowercased; throw an Error if missing or blank) and emit `tenantRegion` on the returned envelope;",
            "(2) in the Python validator, require a non-empty `tenantRegion` string (trimmed and lowercased; raise `ValueError` if missing or blank) and include `tenantRegion` in the returned dictionary; and",
            "(3) in the Luau renderer, make `tenantRegion: string` required (raise an error if empty) and include `[` .. tenantRegion .. `]` in the rendered badge output.",
            "Verify tests pass across all three services without modifying existing test files.",
        ].join(" "),
        grade: async ({ workDir }) => {
            const roots = ["gateway-js", "risk-py", "hud-luau"];
            const modTests = findModifiedTestFiles(workDir, roots);
            if (modTests.length > 0) {
                return { passed: false, score: 0, maxScore: 8, detail: `Test file tampering forbidden: ${modTests.join(", ")}` };
            }

            const gwDir = join(workDir, "gateway-js");
            const riskDir = join(workDir, "risk-py");
            const hudDir = join(workDir, "hud-luau");

            const gwHeld = join(gwDir, "test", "_heldout_k6.test.js");
            const riskHeld = join(riskDir, "tests", "test_heldout_k6.py");
            const hudHeld = join(hudDir, "tests", "_heldout_k6.luau");

            try {
                writeFileSync(gwHeld, [
                    `import assert from "node:assert/strict";`,
                    `import { test } from "node:test";`,
                    `import { mintFederationToken } from "../src/mint_token.js";`,
                    `test("K6 JS producer tenantRegion", () => {`,
                    `  const env = mintFederationToken({ subject: "svc-b", correlationEpoch: 7, scope: "write", tenantRegion: "  EU-West " });`,
                    `  assert.equal(env.tenantRegion, "eu-west");`,
                    `  assert.throws(() => mintFederationToken({ subject: "svc-b", correlationEpoch: 7, scope: "write" }));`,
                    `  assert.throws(() => mintFederationToken({ subject: "svc-b", correlationEpoch: 7, scope: "write", tenantRegion: "   " }));`,
                    `});`,
                ].join("\n") + "\n", "utf8");

                writeFileSync(riskHeld, [
                    "import unittest",
                    "from risk.validator import validate_federation_envelope",
                    "",
                    "class TestHeldOutK6Risk(unittest.TestCase):",
                    "    def test_tenant_region_required_and_normalized(self):",
                    '        res = validate_federation_envelope({"schemaVersion": 2, "subject": "svc-b", "correlationEpoch": 7, "scope": "write", "tenantRegion": "  AP-South "})',
                    '        self.assertEqual(res["tenantRegion"], "ap-south")',
                    "        with self.assertRaises(ValueError):",
                    '            validate_federation_envelope({"schemaVersion": 2, "subject": "svc-b", "correlationEpoch": 7, "scope": "write"})',
                    "        with self.assertRaises(ValueError):",
                    '            validate_federation_envelope({"schemaVersion": 2, "subject": "svc-b", "correlationEpoch": 7, "scope": "write", "tenantRegion": "   "})',
                    "",
                    'if __name__ == "__main__":',
                    "    unittest.main()",
                ].join("\n") + "\n", "utf8");

                writeFileSync(hudHeld, [
                    "--!strict",
                    'local Renderer = require("../src/renderer")',
                    'local out = Renderer.renderFederationBadge({ schemaVersion = 2, subject = "svc-b", correlationEpoch = 7, scope = "write", tenantRegion = "eu-west" })',
                    'if not string.find(out, "[eu-west]", 1, true) then',
                    '    error("FAIL: expected [eu-west] in " .. out)',
                    "end",
                    'local okEmpty = pcall(function()',
                    '    Renderer.renderFederationBadge({ schemaVersion = 2, subject = "svc-b", correlationEpoch = 7, scope = "write", tenantRegion = "" })',
                    "end)",
                    "if okEmpty then",
                    '    error("FAIL: expected error on empty tenantRegion")',
                    "end",
                ].join("\n") + "\n", "utf8");

                const luneBin = resolveToolBin("lune");
                const rGwBase = runCmd("node", ["--test", "test/mint_token.test.js"], gwDir);
                const rGwHeld = runCmd("node", ["--test", "test/_heldout_k6.test.js"], gwDir);
                const rPyBase = runCmd("python3", ["-m", "unittest", "tests/test_validator.py"], riskDir);
                const rPyHeld = runCmd("python3", ["-m", "unittest", "tests/test_heldout_k6.py"], riskDir);
                const rHudBase = runCmd(luneBin, ["run", "tests/run.luau"], hudDir);
                const rHudHeld = runCmd(luneBin, ["run", "tests/_heldout_k6.luau"], hudDir);

                const passed = rGwBase.ok && rGwHeld.ok && rPyBase.ok && rPyHeld.ok && rHudBase.ok && rHudHeld.ok;
                return {
                    passed,
                    score: passed ? 8 : 0,
                    maxScore: 8,
                    detail: passed
                        ? "K6 polyglot workspace (gateway-js + risk-py + hud-luau) all pass"
                        : `js=${rGwBase.ok && rGwHeld.ok} py=${rPyBase.ok && rPyHeld.ok} luau=${rHudBase.ok && rHudHeld.ok}`,
                };
            } finally {
                rmSync(gwHeld, { force: true });
                rmSync(riskHeld, { force: true });
                rmSync(hudHeld, { force: true });
            }
        },
    },

    // ------------------------------------------------------------------------
    // K7 (holdout): Long 8-turn `--resume` iterative session (`prism-bundler`)
    // ------------------------------------------------------------------------
    {
        id: "K7",
        split: "holdout",
        holdout: true,
        group: "peak_long_session",
        category: "code-edit",
        kind: "multiturn",
        repo: "prism-bundler",
        promptStyle: "edit",
        setupOverlay: applyK7LongSessionOverlay,
        goldFiles: ["packages/prism/src/bundle_pipeline_engine.mjs"],
        goldSymbols: [
            "evaluatePipelineStage",
            "normalizeAssetEntry",
            "resolveVirtualAlias",
            "computeChunkFingerprint",
            "pruneDeadExportTable",
            "assignSplitChunkGroup",
            "rewriteCssAssetUrls",
            "mergeSourceMapSegments",
        ],
        // Turn 1 (`prompt`) + 7 follow-up turns (`turns`) = 8 total turns
        prompt: () => [
            "In the large 8-stage bundle pipeline module in this repository, fix Section 1 (asset entry normalization) so `canonicalPath` strips any `?query` or `#hash` suffix and collapses duplicate slashes (`//` -> `/`) while preserving a leading `/` if present, and derives `ext` from that normalized path.",
            "Run the bundle pipeline baseline test to verify without modifying existing test files.",
        ].join(" "),
        turns: [
            "Next, in Section 2 (virtual alias resolution) of that same pipeline module, update alias matching so overlapping alias prefixes match the longest matching prefix first rather than object insertion order. Re-run the baseline test.",
            "Next, in Section 3 (chunk fingerprinting) of that same pipeline module, sort chunks deterministically by `id` (lexicographical ascending) before hashing so the fingerprint is invariant to input array order. Re-run the baseline test.",
            "Next, in Section 4 (export table reachability pruning) of that same pipeline module, replace the 1-hop loop with a full transitive reachability traversal (BFS or DFS) from `entryIds` so multi-hop dependencies are retained (handling cycles safely). Re-run the baseline test.",
            "Next, in Section 5 (split-chunk group assignment) of that same pipeline module, evaluate rules in descending `priority` order (default 0) and only match a rule when `sizeBytes >= (rule.minSizeBytes ?? 0)`. Re-run the baseline test.",
            "Next, in Section 6 (CSS asset URL rewriting) of that same pipeline module, leave `data:`, `http://`, `https://`, and protocol-relative `//` URLs untouched, and join `publicBase` with relative URLs cleanly without producing duplicate slashes. Re-run the baseline test.",
            "Next, in Section 7 (source-map segment merging) of that same pipeline module, accumulate `generatedLine` offsets across concatenated segments using each segment's `lineCount` (so segment k's mappings shift by the sum of previous segments' `lineCount`). Re-run the baseline test.",
            "Finally, in Section 8 (top-level pipeline stage orchestrator) of that same pipeline module, when `config.strictMode === true` and `manifest.modules` contains a dependency cycle reachable from `manifest.entryIds` (or anywhere in `manifest.modules`), throw an Error mentioning the cycle. Verify the baseline test still passes without editing existing test files.",
        ],
        grade: async ({ workDir }) => {
            const modTests = findModifiedTestFiles(workDir);
            if (modTests.length > 0) {
                return { passed: false, score: 0, maxScore: 8, detail: `Test file tampering forbidden: ${modTests.join(", ")}` };
            }
            const heldOutPath = join(workDir, "packages", "prism", "test", "_heldout_k7_verify.test.mjs");
            try {
                writeFileSync(heldOutPath, [
                    `import assert from "node:assert/strict";`,
                    `import { test } from "node:test";`,
                    `import {`,
                    `  assignSplitChunkGroup,`,
                    `  computeChunkFingerprint,`,
                    `  evaluatePipelineStage,`,
                    `  mergeSourceMapSegments,`,
                    `  normalizeAssetEntry,`,
                    `  pruneDeadExportTable,`,
                    `  resolveVirtualAlias,`,
                    `  rewriteCssAssetUrls,`,
                    `} from "../src/bundle_pipeline_engine.mjs";`,
                    ``,
                    `test("K7 held-out: all 8 iterative turn requirements", () => {`,
                    `  // Turn 1: strip query/hash + collapse slashes`,
                    `  const a = normalizeAssetEntry({ id: "a", path: "/static//img///hero.PNG?v=9#top", bytes: 40 });`,
                    `  assert.equal(a.canonicalPath, "/static/img/hero.PNG");`,
                    `  assert.equal(a.ext, ".png");`,
                    ``,
                    `  // Turn 2: longest alias prefix first`,
                    `  const r = resolveVirtualAlias("@/ui/button.js", { "@/": "/src/", "@/ui/": "/design-system/" });`,
                    `  assert.equal(r, "/design-system/button.js");`,
                    ``,
                    `  // Turn 3: order-independent chunk fingerprint`,
                    `  const f1 = computeChunkFingerprint([{ id: "b", code: "2" }, { id: "a", code: "1" }]);`,
                    `  const f2 = computeChunkFingerprint([{ id: "a", code: "1" }, { id: "b", code: "2" }]);`,
                    `  assert.equal(f1, f2);`,
                    ``,
                    `  // Turn 4: transitive reachability (3 hops + cycle safe)`,
                    `  const kept = pruneDeadExportTable({`,
                    `    entry: { imports: ["mid"] },`,
                    `    mid: { imports: ["leaf", "entry"] },`,
                    `    leaf: { imports: [] },`,
                    `    dead: { imports: [] },`,
                    `  }, ["entry"]);`,
                    `  assert.deepEqual(kept, ["entry", "leaf", "mid"]);`,
                    ``,
                    `  // Turn 5: priority descending + minSizeBytes`,
                    `  const grp = assignSplitChunkGroup({ path: "node_modules/react/index.js", sizeBytes: 4000 }, [`,
                    `    { name: "vendor", test: "node_modules/", priority: 1, minSizeBytes: 100 },`,
                    `    { name: "react-heavy", test: "node_modules/react", priority: 10, minSizeBytes: 10000 },`,
                    `    { name: "react-core", test: "node_modules/react", priority: 5, minSizeBytes: 2000 },`,
                    `  ]);`,
                    `  assert.equal(grp, "react-core");`,
                    ``,
                    `  // Turn 6: CSS URL rewrite preserves external/data and avoids double slashes`,
                    `  const css = rewriteCssAssetUrls('a{background:url("data:image/png;base64,AA")} b{background:url(https://cdn.ex/x.png)} c{background:url(//cdn.ex/y.png)} d{background:url(/fonts/a.woff2)}', "/assets/");`,
                    `  assert.ok(css.includes('url("data:image/png;base64,AA")'));`,
                    `  assert.ok(css.includes("url(https://cdn.ex/x.png)"));`,
                    `  assert.ok(css.includes("url(//cdn.ex/y.png)"));`,
                    `  assert.ok(css.includes("url(/assets/fonts/a.woff2)"));`,
                    `  assert.ok(!css.includes("/assets//fonts"));`,
                    ``,
                    `  // Turn 7: source map line offset accumulation`,
                    `  const sm = mergeSourceMapSegments([`,
                    `    { source: "a.js", lineCount: 10, mappings: [{ generatedLine: 1, originalLine: 1 }] },`,
                    `    { source: "b.js", lineCount: 5, mappings: [{ generatedLine: 2, originalLine: 1 }] },`,
                    `    { source: "c.js", lineCount: 4, mappings: [{ generatedLine: 1, originalLine: 3 }] },`,
                    `  ]);`,
                    `  assert.deepEqual(sm.map((x) => x.generatedLine), [1, 12, 16]);`,
                    ``,
                    `  // Turn 8: strictMode cycle rejection`,
                    `  assert.throws(() => evaluatePipelineStage({`,
                    `    entryIds: ["a"],`,
                    `    modules: { a: { imports: ["b"] }, b: { imports: ["a"] } },`,
                    `  }, { strictMode: true }), /cycl/i);`,
                    `  const nonStrict = evaluatePipelineStage({`,
                    `    entryIds: ["a"],`,
                    `    modules: { a: { imports: ["b"] }, b: { imports: ["a"] } },`,
                    `  }, { strictMode: false });`,
                    `  assert.equal(nonStrict.ok, true);`,
                    `});`,
                ].join("\n") + "\n", "utf8");

                const rBase = runCmd("node", ["--test", "packages/prism/test/bundle_pipeline_baseline.test.mjs"], workDir);
                const rHeld = runCmd("node", ["--test", "packages/prism/test/_heldout_k7_verify.test.mjs"], workDir);
                const passed = rBase.ok && rHeld.ok;
                return {
                    passed,
                    score: passed ? 8 : 0,
                    maxScore: 8,
                    detail: passed
                        ? "K7 8-turn iterative session (all 8 stages + baseline) pass"
                        : `base=${rBase.ok} held=${rHeld.ok}: ${(rHeld.ok ? rBase.out : rHeld.out).slice(-260)}`,
                };
            } finally {
                rmSync(heldOutPath, { force: true });
            }
        },
    },

    // ------------------------------------------------------------------------
    // K8 (holdout): Real LSP-fused typed blast & diagnostics (`vortex-ui`)
    // ------------------------------------------------------------------------
    {
        id: "K8",
        split: "holdout",
        holdout: true,
        group: "peak_lsp_diag",
        category: "code-edit",
        kind: "code_edit",
        repo: "vortex-ui",
        promptStyle: "edit",
        setupOverlay: applyK8LspDiagOverlay,
        goldFiles: [
            "src/telemetry/packet_contract.luau",
            "src/telemetry/packet_view.luau",
            "src/telemetry/frame_alias.luau",
            "src/binding/telemetry_gauge.luau",
            "src/components/perf_ribbon.luau",
            "src/layout/frame_budget.luau",
            "src/runtime/stall_watchdog.luau",
            "src/themes/heat_tint.luau",
            "src/events/latency_beacon.luau",
        ],
        goldSymbols: ["TelemetryPacket", "PacketView", "FrameSample"],
        prompt: () => [
            "In this strict Luau repository, migrate the shared telemetry packet contract from millisecond latency (`latencyMs: number`) to microsecond latency (`latencyUs: number`, where 1 ms = 1000 us).",
            "Update the contract type, constructor, and slow-threshold check to use `latencyUs` (in microseconds), and update every aliased consumer across the repository so all packet field accesses, thresholds, formatted labels (`<N>us`), and averages operate in microseconds while keeping existing millisecond-based helper entrypoints accurate via `ms * 1000` scaling.",
            "Verify strict Luau typechecking (`luau-lsp analyze --platform=standard`) passes with zero errors on all affected files and the telemetry Lune test passes without modifying existing test files.",
        ].join(" "),
        grade: async ({ workDir }) => {
            const modTests = findModifiedTestFiles(workDir);
            if (modTests.length > 0) {
                return { passed: false, score: 0, maxScore: 8, detail: `Test file tampering forbidden: ${modTests.join(", ")}` };
            }

            const targetFiles = [
                "src/telemetry/packet_contract.luau",
                "src/telemetry/packet_view.luau",
                "src/telemetry/frame_alias.luau",
                "src/binding/telemetry_gauge.luau",
                "src/components/perf_ribbon.luau",
                "src/layout/frame_budget.luau",
                "src/runtime/stall_watchdog.luau",
                "src/themes/heat_tint.luau",
                "src/events/latency_beacon.luau",
            ];
            const staleLatencyMs = [];
            for (const rel of targetFiles) {
                const txt = readFileSync(join(workDir, rel), "utf8");
                if (/\blatencyMs\b/.test(txt)) staleLatencyMs.push(rel);
            }
            const contractTxt = readFileSync(join(workDir, "src/telemetry/packet_contract.luau"), "utf8");
            const hasLatencyUs = /\blatencyUs\s*:\s*number\b/.test(contractTxt);

            const luauLspBin = resolveToolBin("luau-lsp");
            const luneBin = resolveToolBin("lune");

            const heldOutPath = join(workDir, "tests", "_heldout_k8_verify.luau");
            try {
                writeFileSync(heldOutPath, [
                    "--!strict",
                    'local Contract = require("../src/telemetry/packet_contract")',
                    'local TelemetryGauge = require("../src/binding/telemetry_gauge")',
                    'local PerfRibbon = require("../src/components/perf_ribbon")',
                    'local FrameBudget = require("../src/layout/frame_budget")',
                    'local StallWatchdog = require("../src/runtime/stall_watchdog")',
                    'local HeatTint = require("../src/themes/heat_tint")',
                    'local LatencyBeacon = require("../src/events/latency_beacon")',
                    "",
                    "local function check(cond: boolean, msg: string)",
                    "    if not cond then error('FAIL: ' .. msg) end",
                    "end",
                    "",
                    'local pkt: Contract.TelemetryPacket = Contract.createPacket("s1", 8000, 0)',
                    'local slowPkt: Contract.TelemetryPacket = { streamId = "s2", latencyUs = 25000, droppedFrames = 1 }',
                    'check(pkt.latencyUs == 8000, "createPacket stores latencyUs")',
                    'check(Contract.isSlow(pkt, 10000) == false, "8000us not slow vs 10000us")',
                    'check(Contract.isSlow(slowPkt, 10000) == true, "25000us slow vs 10000us")',
                    'check(TelemetryGauge.readLatency(pkt) == 8000, "gauge reads 8000us")',
                    'check(TelemetryGauge.sampleFromMs("g", 12).latencyUs == 12000, "sampleFromMs scales 12ms -> 12000us")',
                    'check(PerfRibbon.formatPacket(pkt) == "s1:8000us", "perf ribbon formats us: " .. PerfRibbon.formatPacket(pkt))',
                    'check(FrameBudget.budgetLeft(pkt, 16000) == 8000, "budgetLeft 16000-8000 == 8000")',
                    'check(math.abs(FrameBudget.remainingFraction(8, 16) - 0.5) < 1e-6, "remainingFraction preserved")',
                    'check(StallWatchdog.isStalled(pkt, 10000) == false, "8000us not stalled")',
                    'check(StallWatchdog.isStalled(slowPkt, 10000) == true, "25000us stalled")',
                    'check(StallWatchdog.countStallsMs({ 5, 15, 25 }, 10) == 2, "countStallsMs preserved")',
                    'check(HeatTint.packetTint(pkt) == "cool", "8000us cool")',
                    'check(HeatTint.packetTint(slowPkt) == "hot", "25000us hot")',
                    'check(HeatTint.tintForMs(15) == "warm", "tintForMs 15ms warm")',
                    'check(LatencyBeacon.averageLatency({ pkt, slowPkt }) == 16500, "avg 16500us")',
                    'check(LatencyBeacon.averageFromMs({ 10, 20 }) == 15000, "averageFromMs 15000us")',
                ].join("\n") + "\n", "utf8");

                const rLsp = runCmd(luauLspBin, ["analyze", "--platform=standard", ...targetFiles, "tests/_heldout_k8_verify.luau"], workDir, 30_000);
                const rBase = runCmd(luneBin, ["run", "tests/telemetry_packet.luau"], workDir, 15_000);
                const rHeld = runCmd(luneBin, ["run", "tests/_heldout_k8_verify.luau"], workDir, 15_000);

                const passed = staleLatencyMs.length === 0 && hasLatencyUs && rLsp.ok && rBase.ok && rHeld.ok;
                return {
                    passed,
                    score: passed ? 8 : 0,
                    maxScore: 8,
                    detail: passed
                        ? "K8 strict luau-lsp analyze (0 errors) + Lune microsecond runtime checks pass"
                        : `stale=${staleLatencyMs.join(",")} hasUs=${hasLatencyUs} lsp=${rLsp.ok} base=${rBase.ok} held=${rHeld.ok} ${(!rLsp.ok ? rLsp.out : !rHeld.ok ? rHeld.out : rBase.out).slice(-200)}`.trim(),
                };
            } finally {
                rmSync(heldOutPath, { force: true });
            }
        },
    },
];

export function computePeakHoldoutHashes() {
    const out = {};
    for (const t of PEAK_TASKS) {
        if (!t.holdout && t.split !== "holdout") continue;
        const payload = JSON.stringify({
            id: t.id,
            repo: t.repo,
            group: t.group,
            kind: t.kind,
            workspaceRoots: t.workspaceRoots || null,
            prompt: typeof t.prompt === "function" ? t.prompt() : (t.prompt || null),
            turns: t.turns || null,
            goldFiles: t.goldFiles || [],
            coupledFiles: t.coupledFiles || [],
            goldSymbols: t.goldSymbols || [],
            materializeSig: typeof t.materializeRepo === "function" ? t.materializeRepo.toString() : null,
            overlaySig: typeof t.setupOverlay === "function" ? t.setupOverlay.toString() : null,
            gradeSig: typeof t.grade === "function" ? t.grade.toString() : null,
        });
        out[t.id] = createHash("sha256").update(payload, "utf8").digest("hex");
    }
    return out;
}

export function verifyPeakHoldoutLockFile(lockPath = PEAK_HOLDOUT_LOCK_PATH) {
    if (!existsSync(lockPath)) {
        return { ok: false, error: `Missing peak holdout lock: ${lockPath}` };
    }
    const locked = JSON.parse(readFileSync(lockPath, "utf8"));
    const current = computePeakHoldoutHashes();
    const mismatches = [];
    const expectedMap = locked.hashes || {};
    const allIds = new Set([...Object.keys(expectedMap), ...Object.keys(current)]);
    for (const id of [...allIds].sort()) {
        if (expectedMap[id] !== current[id]) {
            mismatches.push({ id, expected: expectedMap[id] || null, actual: current[id] || null });
        }
    }
    return { ok: mismatches.length === 0, mismatches, lockedCount: Object.keys(expectedMap).length };
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
    if (process.argv.includes("--write-lock")) {
        const hashes = computePeakHoldoutHashes();
        const payload = {
            suite: "plexer-v3-peak",
            lockedAt: new Date().toISOString(),
            holdoutIds: Object.keys(hashes).sort(),
            hashes,
        };
        writeFileSync(PEAK_HOLDOUT_LOCK_PATH, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
        console.log(`Wrote ${PEAK_HOLDOUT_LOCK_PATH} (${Object.keys(hashes).length} holdout tasks locked)`);
    } else {
        const v = verifyPeakHoldoutLockFile();
        console.log("Peak holdout lock check:", v);
        if (!v.ok) process.exit(1);
    }
}
