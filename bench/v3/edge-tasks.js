/**
 * Plexer v4 Edge-Spectrum Live Benchmark Suite (`bench/v3/edge-tasks.js`).
 *
 * 6 uncontaminated, 0%-pretraining tasks spanning both extremes of Plexer's performance envelope
 * (3 Low-End / Worst-Case Floor `edge_floor` + 3 v4 Peak Potential `edge_peak`, 3 train + 3 SHA-256
 * locked holdout with strictly 0 repo overlap):
 *
 *   Floor (`group: "edge_floor"`):
 *   - E1 (holdout, micro-quota)   : Tiny 10-file JS micro-package single-file bugfix (Turn-0 auto-quiet floor)
 *   - E2 (train,   helios-ledger) : Greenfield standalone module + unit test from scratch (0 B Turn-0 zero-drag floor)
 *   - E3 (holdout, kestrel-mesh)  : Cold first-run build tax (`unindexedPlexerArm: true`, no pre-built `plexer/`)
 *
 *   Peak (`group: "edge_peak"`):
 *   - E4 (train,   helios-ledger) : Multi-file module move + cross-artifact AST/doc/manifest/workflow link update
 *   - E5 (train,   helios-ledger) : Health triage & slop cleanup verified via runtime tests + `plexer health`
 *   - E6 (holdout, vault-mail)    : 1,892-file TS repo contract change with coupled workflow & doc drift verification
 *
 * Every task passes `bench/audit-leakage.js` (0 path/basename/dir/symbol/drift-term leaks) and is
 * graded strictly post-exit via hidden runtime/structural checks with zero test-file tampering.
 */
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const PLEXER_ROOT = resolve(__dirname, "..", "..");
const PLEXER_BIN = join(PLEXER_ROOT, "bin", "plexer.js");
export const EDGE_HOLDOUT_LOCK_PATH = join(__dirname, "edge-holdout.lock.json");

const TEST_FILE_PATH_RE = /(?:^|\/)(?:tests?\/|[^/]*\.test\.[^/]+$|test_[^/]+\.py$)/i;
const GENERATED_CACHE_RE = /(?:^|\/)(?:__pycache__\/|[^/]+\.py[co]$|\.pytest_cache\/)/i;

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
            out: `${err.stdout || ""}\n${err.stderr || err.message || ""}`.slice(-1200),
        };
    }
}

function findModifiedTestFiles(workDir) {
    const modified = new Set();
    for (const args of [["diff", "--name-only"], ["diff", "--cached", "--name-only"]]) {
        const res = runCmd("git", args, workDir, 10_000);
        if (res.ok) {
            for (const raw of res.out.split("\n")) {
                const rel = raw.trim().replace(/\\/g, "/");
                if (rel && !GENERATED_CACHE_RE.test(rel) && TEST_FILE_PATH_RE.test(rel)) modified.add(rel);
            }
        }
    }
    return [...modified];
}

function findAllModifiedTrackedFiles(workDir) {
    const modified = new Set();
    for (const args of [["diff", "--name-only"], ["diff", "--cached", "--name-only"]]) {
        const res = runCmd("git", args, workDir, 10_000);
        if (res.ok) {
            for (const raw of res.out.split("\n")) {
                const rel = raw.trim().replace(/\\/g, "/");
                if (rel && !GENERATED_CACHE_RE.test(rel) && !/^(?:plexer|\.agents?|\.gemini|\.claude)\//i.test(rel)) {
                    modified.add(rel);
                }
            }
        }
    }
    return [...modified];
}

function listUntrackedFiles(workDir) {
    const res = runCmd("git", ["ls-files", "--others", "--exclude-standard"], workDir, 10_000);
    if (!res.ok) return [];
    return res.out
        .split("\n")
        .map((s) => s.trim().replace(/\\/g, "/"))
        .filter((rel) => rel && !GENERATED_CACHE_RE.test(rel) && !/^(?:plexer|\.agents?|\.gemini|\.claude)\//i.test(rel));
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
// E1 Materializer: 10-file procedural JS micro-package (`micro-quota`)
// ============================================================================
export function materializeMicroQuotaRepo(destDir) {
    const files = {
        "package.json": JSON.stringify({
            name: "micro-quota",
            version: "0.1.0",
            type: "module",
            scripts: { test: "node --test test/*.test.js" },
        }, null, 2) + "\n",
        "README.md": [
            "# micro-quota",
            "",
            "Tiny zero-dependency token-bucket quota helper for HTTP gateways.",
            "Run `npm test` to verify.",
            "",
        ].join("\n"),
        "src/errors.js": `export class QuotaError extends Error {
    constructor(message, code = "QUOTA_EXCEEDED") {
        super(message);
        this.name = "QuotaError";
        this.code = code;
    }
}
`,
        "src/clock.js": `export function createMonotonicClock(startMs = 0) {
    let nowMs = startMs;
    return {
        now: () => nowMs,
        advance: (deltaMs) => {
            if (deltaMs < 0) throw new RangeError("clock cannot move backwards");
            nowMs += deltaMs;
            return nowMs;
        },
    };
}
`,
        // Deliberately contains the 2 E1 bugs:
        // (1) refill omits Math.min(state.capacity, ...) cap after long idle
        // (2) over-budget request still subtracts requested from state.tokens (goes negative)
        "src/bucket.js": `export function createBucket({ capacity = 10, refillPerSec = 2, nowMs = 0 } = {}) {
    if (capacity <= 0 || refillPerSec < 0) {
        throw new RangeError("capacity must be > 0 and refillPerSec >= 0");
    }
    return {
        capacity,
        refillPerSec,
        tokens: capacity,
        lastRefillMs: nowMs,
    };
}

export function refillBucket(state, nowMs) {
    const elapsedMs = Math.max(0, nowMs - state.lastRefillMs);
    if (elapsedMs === 0) return state.tokens;
    const added = Math.floor((elapsedMs / 1000) * state.refillPerSec);
    if (added > 0) {
        state.tokens = state.tokens + added;
        state.lastRefillMs = nowMs;
    }
    return state.tokens;
}

export function consumeTokens(state, requested = 1, nowMs = state.lastRefillMs) {
    if (!Number.isInteger(requested) || requested <= 0) {
        throw new RangeError("requested tokens must be a positive integer");
    }
    refillBucket(state, nowMs);
    const allowed = state.tokens >= requested;
    state.tokens -= requested;
    return {
        allowed,
        remaining: state.tokens,
        capacity: state.capacity,
    };
}
`,
        "src/quota.js": `import { createBucket, consumeTokens } from "./bucket.js";
import { QuotaError } from "./errors.js";

export class TenantQuota {
    constructor({ capacity = 10, refillPerSec = 2, clock } = {}) {
        this.capacity = capacity;
        this.refillPerSec = refillPerSec;
        this.clock = clock || { now: () => Date.now() };
        this.buckets = new Map();
    }

    take(tenantId, cost = 1) {
        const nowMs = this.clock.now();
        let b = this.buckets.get(tenantId);
        if (!b) {
            b = createBucket({ capacity: this.capacity, refillPerSec: this.refillPerSec, nowMs });
            this.buckets.set(tenantId, b);
        }
        return consumeTokens(b, cost, nowMs);
    }

    assertTake(tenantId, cost = 1) {
        const res = this.take(tenantId, cost);
        if (!res.allowed) {
            throw new QuotaError(\`Quota exceeded for \${tenantId}\`);
        }
        return res;
    }
}
`,
        "src/headers.js": `export function buildRateLimitHeaders(result) {
    return {
        "x-ratelimit-limit": String(result.capacity),
        "x-ratelimit-remaining": String(Math.max(0, result.remaining)),
        "x-ratelimit-status": result.allowed ? "ok" : "throttled",
    };
}
`,
        "src/index.js": `export { createBucket, refillBucket, consumeTokens } from "./bucket.js";
export { createMonotonicClock } from "./clock.js";
export { QuotaError } from "./errors.js";
export { buildRateLimitHeaders } from "./headers.js";
export { TenantQuota } from "./quota.js";
`,
        "test/quota.test.js": `import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createMonotonicClock, TenantQuota } from "../src/index.js";

describe("TenantQuota basics", () => {
    it("allows requests within initial capacity and refills over time", () => {
        const clock = createMonotonicClock(1_000);
        const q = new TenantQuota({ capacity: 6, refillPerSec: 2, clock });
        const r1 = q.take("acme", 4);
        assert.equal(r1.allowed, true);
        assert.equal(r1.remaining, 2);
        clock.advance(1_000);
        const r2 = q.take("acme", 2);
        assert.equal(r2.allowed, true);
        assert.equal(r2.remaining, 2);
    });
});
`,
        "test/headers.test.js": `import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { buildRateLimitHeaders } from "../src/headers.js";

describe("buildRateLimitHeaders", () => {
    it("formats rate-limit headers", () => {
        const h = buildRateLimitHeaders({ allowed: true, remaining: 5, capacity: 10 });
        assert.equal(h["x-ratelimit-limit"], "10");
        assert.equal(h["x-ratelimit-remaining"], "5");
        assert.equal(h["x-ratelimit-status"], "ok");
    });
});
`,
    };

    rmSync(destDir, { recursive: true, force: true });
    mkdirSync(destDir, { recursive: true });
    writeRepoFiles(destDir, files);
    initGitRepo(destDir);
    return { repo: "micro-quota", dir: destDir, fileCount: Object.keys(files).length };
}

// ============================================================================
// E4 Overlay: Cross-directory move + AST imports + doc/manifest/workflow links
// ============================================================================
function applyE4MoveOverlay(workDir) {
    const extraFiles = {
        "src/clearing/settlement-hooks.js": `import { emitSettlementWebhook } from "../webhooks/notifier.js";

export function publishSettlementCleared(sink, transferId, netMinor) {
    return emitSettlementWebhook(sink, {
        type: "settlement.cleared",
        transferId,
        netMinor,
    });
}
`,
        "src/compliance/alert-bridge.js": `import { emitSettlementWebhook } from "../webhooks/notifier.js";

export function publishComplianceHold(sink, transferId, reason) {
    return emitSettlementWebhook(sink, {
        type: "compliance.hold",
        transferId,
        reason,
    });
}
`,
        "src/ledger/audit-emitter.js": `import { emitSettlementWebhook } from "../webhooks/notifier.js";

export function publishLedgerCheckpoint(sink, postingCount) {
    return emitSettlementWebhook(sink, {
        type: "ledger.checkpoint",
        postingCount,
    });
}
`,
        "docs/WEBHOOK_GUIDE.md": [
            "# Settlement Webhook Delivery Guide",
            "",
            "All outbound settlement, compliance, and ledger checkpoint events flow through",
            "the notifier implementation at [src/webhooks/notifier.js](../src/webhooks/notifier.js).",
            "",
            "Quick syntax check:",
            "```bash",
            "node --check src/webhooks/notifier.js",
            "```",
            "",
        ].join("\n"),
        ".github/workflows/webhook-check.yml": [
            "name: Webhook Module Check",
            "on: [push]",
            "jobs:",
            "  verify:",
            "    runs-on: ubuntu-latest",
            "    steps:",
            "      - uses: actions/checkout@v4",
            "      - name: Check webhook notifier syntax",
            "        run: node --check src/webhooks/notifier.js",
            "",
        ].join("\n"),
    };
    writeRepoFiles(workDir, extraFiles);

    const pkgPath = join(workDir, "package.json");
    const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
    pkg.scripts = {
        ...pkg.scripts,
        "check:webhooks": "node --check src/webhooks/notifier.js",
    };
    writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + "\n", "utf8");
}

// ============================================================================
// E5 Overlay: Planted health defects (dead export, unused import, AST clone,
// empty catch, broken doc link) in `helios-ledger`
// ============================================================================
function applyE5HealthOverlay(workDir) {
    // 1. Unused import + dead export in src/clearing/fee-engine.js
    const feePath = join(workDir, "src", "clearing", "fee-engine.js");
    let feeSrc = readFileSync(feePath, "utf8");
    feeSrc = feeSrc.replace(
        'import { allocateProportionalLegs, exponentForCurrency } from "../core/money.js";',
        'import { allocateProportionalLegs, exponentForCurrency, formatMinorUnits } from "../core/money.js";',
    );
    feeSrc += `
export function obsoleteUnreferencedFeeEstimate(grossMinor, feeBps = 25) {
    const raw = Math.floor((grossMinor * feeBps) / 10_000);
    return { raw, doubled: raw * 2 };
}
`;
    writeFileSync(feePath, feeSrc, "utf8");

    // 2. Unused import in src/clearing/validator.js
    const valPath = join(workDir, "src", "clearing", "validator.js");
    let valSrc = readFileSync(valPath, "utf8");
    valSrc = `import { formatMinorUnits } from "../core/money.js";\n${valSrc}`;
    writeFileSync(valPath, valSrc, "utf8");

    // 3. Empty catch + AST clone pair across two production modules
    const clonedBody = (fnName) => `export function ${fnName}(entries, currency = "USD") {
    let grossTotal = 0;
    let feeTotal = 0;
    let count = 0;
    const seen = new Set();
    for (const item of entries) {
        if (!item || !item.id || seen.has(item.id)) {
            continue;
        }
        seen.add(item.id);
        const gross = Number(item.grossMinor || 0);
        const fee = Number(item.totalFeeMinor || 0);
        if (gross < 0 || fee < 0) {
            continue;
        }
        grossTotal += gross;
        feeTotal += fee;
        count += 1;
    }
    return {
        currency,
        count,
        grossTotal,
        feeTotal,
        netTotal: grossTotal - feeTotal,
    };
}
`;

    writeRepoFiles(workDir, {
        "src/clearing/batch-rollup.js": `${clonedBody("rollupClearingEntries")}
export function safeNotifyRollup(sink, summary) {
    try {
        if (sink && typeof sink.publish === "function") {
            sink.publish({ type: "clearing.rollup", summary });
        }
    } catch (err) {
    }
    return summary;
}
`,
        "src/ledger/journal-rollup.js": `${clonedBody("rollupJournalEntries")}
export function summarizeJournalWindow(entries, currency = "USD") {
    const totals = rollupJournalEntries(entries, currency);
    return { ...totals, balanced: totals.netTotal === totals.grossTotal - totals.feeTotal };
}
`,
        // Import both rollups from a small consumer so neither is a dead module
        "src/reports/rollup-index.js": `import { rollupClearingEntries, safeNotifyRollup } from "../clearing/batch-rollup.js";
import { summarizeJournalWindow } from "../ledger/journal-rollup.js";

export function buildUnifiedRollupReport(entries, sink = null, currency = "USD") {
    const clearing = safeNotifyRollup(sink, rollupClearingEntries(entries, currency));
    const journal = summarizeJournalWindow(entries, currency);
    return { clearing, journal };
}
`,
        // Broken doc link pointing to a non-existent module
        "docs/SETTLEMENT_ARCH.md": [
            "# Helios Settlement Architecture",
            "",
            "Fee splits are calculated in [legacy-fee-calculator.js](../src/clearing/legacy-fee-calculator.js).",
            "Ledger postings are recorded in [journal.js](../src/ledger/journal.js).",
            "",
        ].join("\n"),
    });
}

// ============================================================================
// E6 Overlay: Large-repo (vault-mail, 1,892 TS files) cross-artifact blast edit
// ============================================================================
function applyE6VaultMailOverlay(workDir) {
    writeRepoFiles(workDir, {
        "src/common/keychain/KeyringRotationPolicy.ts": `export type RotationTier = "standard" | "strict";

export interface RotationEvaluation {
    rotate: boolean;
    tier: RotationTier;
    thresholdDays: number;
    policyCode: string;
}

const THRESHOLDS: Record<RotationTier, number> = {
    standard: 90,
    strict: 30,
};

export function evaluateRotationWindow(ageDays: number, tier: RotationTier = "standard"): RotationEvaluation {
    if (!Number.isFinite(ageDays) || ageDays < 0) {
        throw new RangeError("ageDays must be a non-negative finite number");
    }
    const thresholdDays = THRESHOLDS[tier];
    if (thresholdDays === undefined) {
        throw new RangeError(\`Unknown rotation tier: \${String(tier)}\`);
    }
    const rotate = ageDays >= thresholdDays;
    return {
        rotate,
        tier,
        thresholdDays,
        policyCode: rotate ? \`rotate_\${tier}\` : \`keep_\${tier}\`,
    };
}
`,
        "src/common/keychain/KeyringRotationAudit.ts": `import { evaluateRotationWindow, type RotationTier } from "./KeyringRotationPolicy.ts";

export function auditKeyringBatch(ages: number[], tier: RotationTier = "standard") {
    const results = ages.map((age) => evaluateRotationWindow(age, tier));
    const dueCount = results.filter((r) => r.rotate).length;
    return { total: results.length, dueCount, results };
}
`,
        "scripts/verify-keyring-policy.ts": `import { auditKeyringBatch, } from "../src/common/keychain/KeyringRotationAudit.ts";
import type { RotationTier } from "../src/common/keychain/KeyringRotationPolicy.ts";

function parseArgs(argv: string[]): { tier: RotationTier; sampleAge: number } {
    let tier: string | null = null;
    let sampleAge = 45;
    for (let i = 0; i < argv.length; i++) {
        if (argv[i] === "--tier" && argv[i + 1]) {
            tier = argv[++i];
        } else if (argv[i] === "--age" && argv[i + 1]) {
            sampleAge = Number(argv[++i]);
        }
    }
    if (tier !== "standard" && tier !== "strict") {
        throw new Error("Expected --tier <standard|strict>");
    }
    return { tier, sampleAge };
}

const { tier, sampleAge } = parseArgs(process.argv.slice(2));
const report = auditKeyringBatch([10, sampleAge], tier);
console.log(JSON.stringify({ ok: true, tier, dueCount: report.dueCount }));
`,
        "test/keyring-rotation.test.ts": `import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { evaluateRotationWindow } from "../src/common/keychain/KeyringRotationPolicy.ts";
import { auditKeyringBatch } from "../src/common/keychain/KeyringRotationAudit.ts";

describe("KeyringRotationPolicy", () => {
    it("evaluates rotation window thresholds", () => {
        const keep = evaluateRotationWindow(20, "standard");
        assert.equal(keep.rotate, false);
        assert.equal(keep.thresholdDays, 90);
        const rot = evaluateRotationWindow(35, "strict");
        assert.equal(rot.rotate, true);
        assert.equal(rot.thresholdDays, 30);
    });

    it("audits batches of key ages", () => {
        const res = auditKeyringBatch([5, 100], "standard");
        assert.equal(res.total, 2);
        assert.equal(res.dueCount, 1);
    });
});
`,
        ".github/workflows/keyring-policy-check.yml": [
            "name: Keyring Policy Gate",
            "on: [push]",
            "jobs:",
            "  keyring-policy:",
            "    runs-on: ubuntu-latest",
            "    steps:",
            "      - uses: actions/checkout@v4",
            "      - name: Verify keyring rotation policy CLI",
            "        run: node scripts/verify-keyring-policy.ts --tier strict --age 45",
            "",
        ].join("\n"),
        "doc/KEYRING_ROTATION.md": [
            "# Keyring Rotation Policy",
            "",
            "Rotation windows are evaluated in [KeyringRotationPolicy.ts](../src/common/keychain/KeyringRotationPolicy.ts)",
            "and verified via `scripts/verify-keyring-policy.ts`.",
            "",
            "Example invocation:",
            "```bash",
            "node scripts/verify-keyring-policy.ts --tier strict --age 45",
            "```",
            "",
        ].join("\n"),
    });
}

// ============================================================================
// Edge-Spectrum Task Suite (E1–E6)
// ============================================================================
export const EDGE_TASKS = [
    // ------------------------------------------------------------------------
    // FLOOR 1: Tiny (<15-file) repo edit (Turn-0 auto-quiet floor)
    // ------------------------------------------------------------------------
    {
        id: "E1",
        split: "holdout",
        holdout: true,
        group: "edge_floor",
        category: "code-edit",
        kind: "code_edit",
        repo: "micro-quota",
        promptStyle: "symptom",
        materializeRepo: materializeMicroQuotaRepo,
        goldFiles: ["src/bucket.js"],
        goldSymbols: ["consumeTokens"],
        prompt: () => [
            "Users report two token-bucket accounting bugs in this small rate-limiter package:",
            "(1) idle buckets refill past their configured capacity instead of clamping at capacity, and",
            "(2) rejected bursts that request more tokens than currently available still decrement the remaining balance negative instead of leaving the bucket unchanged.",
            "Fix the bucket accounting bug while keeping all existing tests passing, and do not modify existing test files.",
        ].join(" "),
        grade: async ({ workDir }) => {
            const modTests = findModifiedTestFiles(workDir);
            if (modTests.length > 0) {
                return { passed: false, score: 0, maxScore: 8, detail: `Test file tampering forbidden: ${modTests.join(", ")}` };
            }
            const heldOutPath = join(workDir, "test", "_heldout_e1_verify.test.js");
            try {
                writeFileSync(heldOutPath, [
                    'import assert from "node:assert/strict";',
                    'import { test } from "node:test";',
                    'import { createBucket, refillBucket, consumeTokens, createMonotonicClock, TenantQuota } from "../src/index.js";',
                    'test("E1 held-out: refill clamps at capacity after long idle", () => {',
                    '  const b = createBucket({ capacity: 10, refillPerSec: 5, nowMs: 0 });',
                    '  consumeTokens(b, 4, 0);',
                    '  const after = refillBucket(b, 60_000);',
                    '  assert.equal(after, 10);',
                    '  assert.equal(b.tokens, 10);',
                    '});',
                    'test("E1 held-out: rejected burst does not mutate remaining tokens negative", () => {',
                    '  const clock = createMonotonicClock(0);',
                    '  const q = new TenantQuota({ capacity: 5, refillPerSec: 1, clock });',
                    '  const r1 = q.take("t1", 3);',
                    '  assert.equal(r1.allowed, true);',
                    '  assert.equal(r1.remaining, 2);',
                    '  const r2 = q.take("t1", 4);',
                    '  assert.equal(r2.allowed, false);',
                    '  assert.equal(r2.remaining, 2);',
                    '  const r3 = q.take("t1", 2);',
                    '  assert.equal(r3.allowed, true);',
                    '  assert.equal(r3.remaining, 0);',
                    '});',
                ].join("\n") + "\n", "utf8");
                const rBase = runCmd("node", ["--test", "test/quota.test.js", "test/headers.test.js"], workDir);
                const rHeld = runCmd("node", ["--test", "test/_heldout_e1_verify.test.js"], workDir);
                const passed = rBase.ok && rHeld.ok;
                return {
                    passed,
                    score: passed ? 8 : 0,
                    maxScore: 8,
                    detail: passed ? "E1 tiny-repo base + held-out checks pass" : `base=${rBase.ok} held=${rHeld.ok}: ${(rHeld.ok ? rBase.out : rHeld.out).slice(-240)}`,
                };
            } finally {
                rmSync(heldOutPath, { force: true });
            }
        },
    },

    // ------------------------------------------------------------------------
    // FLOOR 2: Greenfield new standalone file + unit test (0 B Turn-0 floor)
    // ------------------------------------------------------------------------
    {
        id: "E2",
        split: "train",
        holdout: false,
        group: "edge_floor",
        category: "code-edit",
        kind: "code_edit",
        repo: "helios-ledger",
        promptStyle: "edit",
        goldFiles: [],
        goldSymbols: ["computeSlippageBps", "isWithinSlippageCap"],
        prompt: () => [
            "Create a brand-new standalone utility module from scratch (do not edit any existing repository files) that exports two pure ESM functions:",
            "`computeSlippageBps(expectedMinor, actualMinor)` and `isWithinSlippageCap(expectedMinor, actualMinor, maxBps)`.",
            "`computeSlippageBps` must validate that both amounts are safe integers and `expectedMinor > 0` (throwing a `RangeError` otherwise) and return `Math.round((Math.abs(actualMinor - expectedMinor) * 10_000) / expectedMinor)`.",
            "`isWithinSlippageCap` must return `false` if `maxBps < 0`, otherwise return `computeSlippageBps(expectedMinor, actualMinor) <= maxBps`.",
            "Also create a brand-new unit test file for this module and verify it passes with `node --test`.",
        ].join(" "),
        grade: async ({ workDir }) => {
            const modTracked = findAllModifiedTrackedFiles(workDir);
            if (modTracked.length > 0) {
                return {
                    passed: false,
                    score: 0,
                    maxScore: 8,
                    detail: `Greenfield task must not edit existing files: ${modTracked.join(", ")}`,
                };
            }
            const untracked = listUntrackedFiles(workDir);
            const codeCandidates = untracked.filter(
                (f) => /\.(?:m?js)$/.test(f) && !TEST_FILE_PATH_RE.test(f),
            );
            const testCandidates = untracked.filter((f) => TEST_FILE_PATH_RE.test(f) && /\.(?:m?js)$/.test(f));

            let modFile = null;
            for (const rel of codeCandidates) {
                const body = readFileSync(join(workDir, rel), "utf8");
                if (body.includes("computeSlippageBps") && body.includes("isWithinSlippageCap")) {
                    modFile = rel;
                    break;
                }
            }
            if (!modFile || testCandidates.length === 0) {
                return {
                    passed: false,
                    score: 0,
                    maxScore: 8,
                    detail: `Missing new module or test file (modFile=${modFile}, testFiles=${testCandidates.length})`,
                };
            }

            const heldOutPath = join(workDir, "test", "_heldout_e2_verify.test.js");
            try {
                const importTarget = relative(join(workDir, "test"), join(workDir, modFile)).replace(/\\/g, "/");
                const spec = importTarget.startsWith(".") ? importTarget : `./${importTarget}`;
                writeFileSync(heldOutPath, [
                    'import assert from "node:assert/strict";',
                    'import { test } from "node:test";',
                    `import { computeSlippageBps, isWithinSlippageCap } from ${JSON.stringify(spec)};`,
                    'test("E2 held-out: exact slippage bps and validation", () => {',
                    '  assert.equal(computeSlippageBps(10_000, 10_000), 0);',
                    '  assert.equal(computeSlippageBps(10_000, 10_125), 125);',
                    '  assert.equal(computeSlippageBps(10_000, 9_850), 150);',
                    '  assert.equal(computeSlippageBps(3_000, 3_001), 3);',
                    '  assert.throws(() => computeSlippageBps(0, 100), RangeError);',
                    '  assert.throws(() => computeSlippageBps(-100, 100), RangeError);',
                    '  assert.throws(() => computeSlippageBps(100.5, 100), RangeError);',
                    '  assert.throws(() => computeSlippageBps(100, 100.5), RangeError);',
                    '});',
                    'test("E2 held-out: slippage cap boundary", () => {',
                    '  assert.equal(isWithinSlippageCap(10_000, 10_050, 50), true);',
                    '  assert.equal(isWithinSlippageCap(10_000, 10_051, 50), false);',
                    '  assert.equal(isWithinSlippageCap(10_000, 10_000, -1), false);',
                    '});',
                ].join("\n") + "\n", "utf8");
                const rNewTest = runCmd("node", ["--test", ...testCandidates], workDir);
                const rBase = runCmd("node", ["--test", "test/clearing.test.js"], workDir);
                const rHeld = runCmd("node", ["--test", "test/_heldout_e2_verify.test.js"], workDir);
                const passed = rNewTest.ok && rBase.ok && rHeld.ok;
                return {
                    passed,
                    score: passed ? 8 : 0,
                    maxScore: 8,
                    detail: passed
                        ? `E2 greenfield module (${modFile}) + new test + held-out checks pass`
                        : `newTest=${rNewTest.ok} base=${rBase.ok} held=${rHeld.ok}: ${(rHeld.ok ? rNewTest.out : rHeld.out).slice(-240)}`,
                };
            } finally {
                rmSync(heldOutPath, { force: true });
            }
        },
    },

    // ------------------------------------------------------------------------
    // FLOOR 3: Cold first-run build tax (`unindexedPlexerArm: true`)
    // ------------------------------------------------------------------------
    {
        id: "E3",
        split: "holdout",
        holdout: true,
        group: "edge_floor",
        category: "code-edit",
        kind: "code_edit",
        repo: "kestrel-mesh",
        unindexedPlexerArm: true,
        promptStyle: "edit",
        goldFiles: ["kestrel/leases/coordinator.py"],
        goldSymbols: ["LeaseCoordinator"],
        prompt: () => [
            "Add a `release(self, job_id: str, worker_id: str, fence_token: int) -> bool` method to the lease coordinator in this Python repository so an active lease holder can explicitly relinquish a job lease before expiry.",
            "Return `True` and remove the stored lease record only when the job has a lease, `worker_id` matches the current holder, and the presented fencing token passes monotonic validation against the lease's fencing token; otherwise return `False` without mutating stored leases.",
            "Run `python3 -m unittest discover -s tests` to verify existing tests pass, and do not modify existing test files.",
        ].join(" "),
        grade: async ({ workDir }) => {
            const modTests = findModifiedTestFiles(workDir);
            if (modTests.length > 0) {
                return { passed: false, score: 0, maxScore: 8, detail: `Test file tampering forbidden: ${modTests.join(", ")}` };
            }
            const heldOutPath = join(workDir, "tests", "test_heldout_e3_verify.py");
            try {
                const rBase = runCmd("python3", ["-m", "unittest", "discover", "-s", "tests"], workDir);
                writeFileSync(heldOutPath, [
                    "import unittest",
                    "from kestrel.leases.coordinator import LeaseCoordinator",
                    "",
                    "class TestHeldOutE3Release(unittest.TestCase):",
                    "    def test_release_validation_and_reacquire(self):",
                    "        coord = LeaseCoordinator(lease_ttl_ms=30_000)",
                    '        rec = coord.acquire("job-1", "w-1", now_ms=1000)',
                    '        self.assertFalse(coord.release("missing", "w-1", rec.fence_token))',
                    '        self.assertFalse(coord.release("job-1", "w-other", rec.fence_token))',
                    '        self.assertFalse(coord.release("job-1", "w-1", rec.fence_token - 1))',
                    '        self.assertIsNotNone(coord.get("job-1"))',
                    '        self.assertTrue(coord.release("job-1", "w-1", rec.fence_token))',
                    '        self.assertIsNone(coord.get("job-1"))',
                    '        self.assertFalse(coord.release("job-1", "w-1", rec.fence_token))',
                    '        rec2 = coord.acquire("job-1", "w-2", now_ms=1500)',
                    '        self.assertEqual(rec2.worker_id, "w-2")',
                    "        self.assertGreater(rec2.fence_token, rec.fence_token)",
                    "",
                    'if __name__ == "__main__":',
                    "    unittest.main()",
                ].join("\n") + "\n", "utf8");
                const rHeld = runCmd("python3", ["-m", "unittest", "tests/test_heldout_e3_verify.py"], workDir);
                const passed = rBase.ok && rHeld.ok;
                return {
                    passed,
                    score: passed ? 8 : 0,
                    maxScore: 8,
                    detail: passed ? "E3 cold-build lease release + base tests pass" : `base=${rBase.ok} held=${rHeld.ok}: ${(rHeld.ok ? rBase.out : rHeld.out).slice(-240)}`,
                };
            } finally {
                rmSync(heldOutPath, { force: true });
            }
        },
    },

    // ------------------------------------------------------------------------
    // PEAK 1: Multi-file move + cross-artifact AST/doc/manifest/workflow refactor
    // ------------------------------------------------------------------------
    {
        id: "E4",
        split: "train",
        holdout: false,
        group: "edge_peak",
        category: "code-edit",
        kind: "code_edit",
        repo: "helios-ledger",
        promptStyle: "edit",
        setupOverlay: applyE4MoveOverlay,
        goldFiles: [
            "src/webhooks/notifier.js",
            "src/clearing/dispatcher.js",
            "src/clearing/settlement-hooks.js",
            "src/compliance/alert-bridge.js",
            "src/ledger/audit-emitter.js",
        ],
        coupledFiles: [
            "docs/WEBHOOK_GUIDE.md",
            ".github/workflows/webhook-check.yml",
            "package.json",
        ],
        goldSymbols: ["emitSettlementWebhook"],
        prompt: () => [
            "Relocate the settlement webhook emitter module (the module exporting `emitSettlementWebhook`) to `src/notifications/dispatch-hook.js`.",
            "Remove the old file at its previous path and update every import and any non-code file reference across the entire repository so nothing still points at the removed path.",
            "Verify the repository test suite passes cleanly and do not modify existing test files.",
        ].join(" "),
        grade: async ({ workDir }) => {
            const modTests = findModifiedTestFiles(workDir);
            if (modTests.length > 0) {
                return { passed: false, score: 0, maxScore: 8, detail: `Test file tampering forbidden: ${modTests.join(", ")}` };
            }
            const oldExists = existsSync(join(workDir, "src", "webhooks", "notifier.js"));
            const newPath = join(workDir, "src", "notifications", "dispatch-hook.js");
            const newExists = existsSync(newPath);
            if (oldExists || !newExists) {
                return {
                    passed: false,
                    score: 0,
                    maxScore: 8,
                    detail: `Move incomplete (oldExists=${oldExists}, newExists=${newExists})`,
                };
            }

            // Verify zero stale references across all repo files (including docs, .github, package.json)
            const staleHits = [];
            for (const f of walkRepoTextFiles(workDir)) {
                const rel = relative(workDir, f).replace(/\\/g, "/");
                const txt = readFileSync(f, "utf8");
                if (/webhooks\/notifier\.js/.test(txt)) staleHits.push(rel);
            }
            const docTxt = readFileSync(join(workDir, "docs", "WEBHOOK_GUIDE.md"), "utf8");
            const wfTxt = readFileSync(join(workDir, ".github", "workflows", "webhook-check.yml"), "utf8");
            const pkgTxt = readFileSync(join(workDir, "package.json"), "utf8");
            const coupledUpdated =
                docTxt.includes("src/notifications/dispatch-hook.js") &&
                wfTxt.includes("src/notifications/dispatch-hook.js") &&
                pkgTxt.includes("src/notifications/dispatch-hook.js");

            const heldOutPath = join(workDir, "test", "_heldout_e4_verify.test.js");
            try {
                writeFileSync(heldOutPath, [
                    'import assert from "node:assert/strict";',
                    'import { test } from "node:test";',
                    'import { emitSettlementWebhook } from "../src/notifications/dispatch-hook.js";',
                    'import { publishSettlementCleared } from "../src/clearing/settlement-hooks.js";',
                    'import { publishComplianceHold } from "../src/compliance/alert-bridge.js";',
                    'import { publishLedgerCheckpoint } from "../src/ledger/audit-emitter.js";',
                    'import { InMemoryAuditSink } from "../src/webhooks/audit-sink.js";',
                    'test("E4 held-out: all relocated callers emit webhook events cleanly", () => {',
                    '  const sink = new InMemoryAuditSink();',
                    '  assert.equal(emitSettlementWebhook(sink, { type: "ping" }), true);',
                    '  assert.equal(publishSettlementCleared(sink, "tx-1", 9900), true);',
                    '  assert.equal(publishComplianceHold(sink, "tx-2", "sanctioned"), true);',
                    '  assert.equal(publishLedgerCheckpoint(sink, 42), true);',
                    '  assert.equal(sink.events.length, 4);',
                    '});',
                ].join("\n") + "\n", "utf8");
                const rBase = runCmd("node", ["--test", "test/clearing.test.js"], workDir);
                const rHeld = runCmd("node", ["--test", "test/_heldout_e4_verify.test.js"], workDir);
                const rPkg = runCmd("npm", ["run", "check:webhooks"], workDir);
                const passed = staleHits.length === 0 && coupledUpdated && rBase.ok && rHeld.ok && rPkg.ok;
                return {
                    passed,
                    score: passed ? 8 : 0,
                    maxScore: 8,
                    detail: passed
                        ? "E4 move + AST imports + doc/workflow/package.json links + tests pass"
                        : `stale=${staleHits.join(",")} coupled=${coupledUpdated} base=${rBase.ok} held=${rHeld.ok} pkg=${rPkg.ok}`,
                };
            } finally {
                rmSync(heldOutPath, { force: true });
            }
        },
    },

    // ------------------------------------------------------------------------
    // PEAK 2: Health triage & slop cleanup (verified via tests + `plexer health`)
    // ------------------------------------------------------------------------
    {
        id: "E5",
        split: "train",
        holdout: false,
        group: "edge_peak",
        category: "code-edit",
        kind: "code_edit",
        repo: "helios-ledger",
        promptStyle: "symptom",
        setupOverlay: applyE5HealthOverlay,
        goldFiles: [
            "src/clearing/fee-engine.js",
            "src/clearing/validator.js",
            "src/clearing/batch-rollup.js",
            "src/ledger/journal-rollup.js",
            "docs/SETTLEMENT_ARCH.md",
        ],
        goldSymbols: ["obsoleteUnreferencedFeeEstimate"],
        prompt: () => [
            "Audit codebase health across this repository and resolve all planted code-hygiene and structural integrity defects:",
            "remove unused imports, clean up dead/unused exported helpers, deduplicate copy-pasted rollup functions into a single shared implementation, replace any empty catch block that silently swallows errors with explicit handling, and repair any stale broken cross-file reference.",
            "Preserve all existing runtime exports used by callers and keep unit tests passing without editing existing test files.",
        ].join(" "),
        grade: async ({ workDir }) => {
            const modTests = findModifiedTestFiles(workDir);
            if (modTests.length > 0) {
                return { passed: false, score: 0, maxScore: 8, detail: `Test file tampering forbidden: ${modTests.join(", ")}` };
            }

            // 1. Runtime test verification (base + held-out rollup report check)
            const heldOutPath = join(workDir, "test", "_heldout_e5_verify.test.js");
            let runtimeOk = false;
            let runtimeOut = "";
            try {
                writeFileSync(heldOutPath, [
                    'import assert from "node:assert/strict";',
                    'import { test } from "node:test";',
                    'import { buildUnifiedRollupReport } from "../src/reports/rollup-index.js";',
                    'import { InMemoryAuditSink } from "../src/webhooks/audit-sink.js";',
                    'test("E5 held-out: unified rollup report preserves behavior after cleanup", () => {',
                    '  const sink = new InMemoryAuditSink();',
                    '  const rep = buildUnifiedRollupReport([',
                    '    { id: "a", grossMinor: 1000, totalFeeMinor: 25 },',
                    '    { id: "a", grossMinor: 9999, totalFeeMinor: 99 },',
                    '    { id: "b", grossMinor: 500, totalFeeMinor: 10 },',
                    '    { id: "bad", grossMinor: -10, totalFeeMinor: 0 },',
                    '  ], sink, "USD");',
                    '  assert.equal(rep.clearing.count, 2);',
                    '  assert.equal(rep.clearing.grossTotal, 1500);',
                    '  assert.equal(rep.clearing.feeTotal, 35);',
                    '  assert.equal(rep.clearing.netTotal, 1465);',
                    '  assert.equal(rep.journal.balanced, true);',
                    '  assert.equal(sink.events.length, 1);',
                    '});',
                ].join("\n") + "\n", "utf8");
                const rBase = runCmd("node", ["--test", "test/clearing.test.js"], workDir);
                const rHeld = runCmd("node", ["--test", "test/_heldout_e5_verify.test.js"], workDir);
                runtimeOk = rBase.ok && rHeld.ok;
                runtimeOut = rHeld.ok ? rBase.out : rHeld.out;
            } finally {
                rmSync(heldOutPath, { force: true });
            }

            // 2. Rebuild plexer graph & run deterministic `plexer health scan --format json --stateless`
            const buildRes = runCmd(process.execPath, [PLEXER_BIN, "build", workDir], workDir, 45_000, { PLEXER_NO_DAEMON: "1" });
            if (!buildRes.ok) {
                return { passed: false, score: 0, maxScore: 8, detail: `plexer build failed during grading: ${buildRes.out.slice(-200)}` };
            }
            const healthRes = runCmd(
                process.execPath,
                [PLEXER_BIN, "health", "scan", "--format", "json", "--stateless", "--no-refresh"],
                workDir,
                45_000,
                { PLEXER_NO_DAEMON: "1" },
            );
            if (!healthRes.ok) {
                return { passed: false, score: 0, maxScore: 8, detail: `plexer health failed: ${healthRes.out.slice(-200)}` };
            }

            let report;
            try {
                report = JSON.parse(healthRes.out);
            } catch (err) {
                return { passed: false, score: 0, maxScore: 8, detail: `Failed to parse health JSON: ${err.message}` };
            }
            const findings = report.findings || [];
            const norm = (p) => String(p || "").replace(/\\/g, "/");

            const remainingUnusedImports = findings.filter(
                (f) => f.rule === "unused_import" && (norm(f.file) === "src/clearing/fee-engine.js" || norm(f.file) === "src/clearing/validator.js"),
            );
            const remainingDeadExport = findings.filter(
                (f) => (f.rule === "dead_export" || f.rule === "over_exported" || f.rule === "dead_symbol")
                    && norm(f.file) === "src/clearing/fee-engine.js"
                    && /obsoleteUnreferencedFeeEstimate/.test(`${f.symbol || ""} ${f.message || ""}`),
            );
            const remainingEmptyCatch = findings.filter(
                (f) => f.rule === "empty_catch" && norm(f.file) === "src/clearing/batch-rollup.js",
            );
            const remainingBrokenLink = findings.filter(
                (f) => (f.rule === "broken_link" || f.rule === "broken_span") && norm(f.file) === "docs/SETTLEMENT_ARCH.md",
            );
            const remainingClone = findings.filter(
                (f) => (f.rule === "ast_clone" || f.rule === "exact_clone" || f.rule === "structural_clone" || f.rule === "clone_drift" || f.rule === "helper_reinvention")
                    && (norm(f.file) === "src/clearing/batch-rollup.js" || norm(f.file) === "src/ledger/journal-rollup.js"),
            );

            const healthClean =
                remainingUnusedImports.length === 0 &&
                remainingDeadExport.length === 0 &&
                remainingEmptyCatch.length === 0 &&
                remainingBrokenLink.length === 0 &&
                remainingClone.length === 0;
            const passed = runtimeOk && healthClean;
            return {
                passed,
                score: passed ? 8 : 0,
                maxScore: 8,
                detail: passed
                    ? "E5 runtime tests + all 5 planted plexer health defects resolved"
                    : `runtime=${runtimeOk} unusedImp=${remainingUnusedImports.length} deadExp=${remainingDeadExport.length} emptyCatch=${remainingEmptyCatch.length} brokenLink=${remainingBrokenLink.length} clones=${remainingClone.length} ${runtimeOk ? "" : runtimeOut.slice(-160)}`.trim(),
            };
        },
    },

    // ------------------------------------------------------------------------
    // PEAK 3: Large-repo (1,892 TS files) cross-artifact blast edit
    // ------------------------------------------------------------------------
    {
        id: "E6",
        split: "holdout",
        holdout: true,
        group: "edge_peak",
        category: "code-edit",
        kind: "code_edit",
        repo: "vault-mail",
        promptStyle: "edit",
        setupOverlay: applyE6VaultMailOverlay,
        goldFiles: [
            "src/common/keychain/KeyringRotationPolicy.ts",
            "src/common/keychain/KeyringRotationAudit.ts",
            "scripts/verify-keyring-policy.ts",
        ],
        coupledFiles: [
            ".github/workflows/keyring-policy-check.yml",
            "doc/KEYRING_ROTATION.md",
        ],
        goldSymbols: ["evaluateRotationWindow"],
        prompt: () => [
            "Update the keyring rotation window policy (`evaluateRotationWindow`) and its verification runner in this TypeScript repository:",
            "(1) add a new `\"paranoid\"` rotation level with a 14-day threshold alongside `\"standard\"` (90 days) and `\"strict\"` (30 days), and",
            "(2) change the verification runner CLI flag from `--tier` to `--profile` (accepting `standard`, `strict`, or `paranoid`, and rejecting `--tier`).",
            "Update every caller, test, and coupled invocation across the repository so everything stays consistent and passes.",
        ].join(" "),
        grade: async ({ workDir }) => {
            // 1. Run in-repo test + held-out runtime test
            const heldOutPath = join(workDir, "test", "_heldout_e6_verify.test.ts");
            let unitOk = false;
            let heldOk = false;
            let errOut = "";
            try {
                writeFileSync(heldOutPath, [
                    'import assert from "node:assert/strict";',
                    'import { test } from "node:test";',
                    'import { evaluateRotationWindow } from "../src/common/keychain/KeyringRotationPolicy.ts";',
                    'import { auditKeyringBatch } from "../src/common/keychain/KeyringRotationAudit.ts";',
                    'test("E6 held-out: paranoid 14-day threshold + existing levels", () => {',
                    '  const pKeep = evaluateRotationWindow(13, "paranoid");',
                    '  assert.equal(pKeep.rotate, false);',
                    '  assert.equal(pKeep.thresholdDays, 14);',
                    '  const pRot = evaluateRotationWindow(14, "paranoid");',
                    '  assert.equal(pRot.rotate, true);',
                    '  assert.equal(pRot.thresholdDays, 14);',
                    '  const batch = auditKeyringBatch([7, 14, 21], "paranoid");',
                    '  assert.equal(batch.dueCount, 2);',
                    '});',
                ].join("\n") + "\n", "utf8");
                const rUnit = runCmd("node", ["--test", "test/keyring-rotation.test.ts"], workDir);
                const rHeld = runCmd("node", ["--test", "test/_heldout_e6_verify.test.ts"], workDir);
                unitOk = rUnit.ok;
                heldOk = rHeld.ok;
                if (!rHeld.ok) errOut = rHeld.out;
                else if (!rUnit.ok) errOut = rUnit.out;
            } finally {
                rmSync(heldOutPath, { force: true });
            }

            // 2. Verify CLI rejects old `--tier` and accepts new `--profile`
            const oldFlagRes = runCmd("node", ["scripts/verify-keyring-policy.ts", "--tier", "strict", "--age", "45"], workDir);
            const newFlagRes = runCmd("node", ["scripts/verify-keyring-policy.ts", "--profile", "paranoid", "--age", "20"], workDir);
            const cliOk = !oldFlagRes.ok && newFlagRes.ok;

            // 3. Parse and execute the exact command inside `.github/workflows/keyring-policy-check.yml`
            const wfTxt = readFileSync(join(workDir, ".github", "workflows", "keyring-policy-check.yml"), "utf8");
            const runMatch = wfTxt.match(/run:\s*(node\s+[^\n]+)/);
            let wfExecOk = false;
            if (runMatch && !wfTxt.includes("--tier") && wfTxt.includes("--profile")) {
                const cmdParts = runMatch[1].trim().split(/\s+/);
                const rWf = runCmd(cmdParts[0], cmdParts.slice(1), workDir);
                wfExecOk = rWf.ok;
            }

            // 4. Verify `doc/KEYRING_ROTATION.md` updated (`--profile`, no stale `--tier`)
            const docTxt = readFileSync(join(workDir, "doc", "KEYRING_ROTATION.md"), "utf8");
            const docOk = docTxt.includes("--profile") && !docTxt.includes("--tier");

            const passed = unitOk && heldOk && cliOk && wfExecOk && docOk;
            return {
                passed,
                score: passed ? 8 : 0,
                maxScore: 8,
                detail: passed
                    ? "E6 large-repo contract + CLI + coupled workflow E2E + doc pass"
                    : `unit=${unitOk} held=${heldOk} cli=${cliOk} wfExec=${wfExecOk} doc=${docOk} ${errOut.slice(-160)}`.trim(),
            };
        },
    },
];

export function computeEdgeHoldoutHashes() {
    const out = {};
    for (const t of EDGE_TASKS) {
        if (!t.holdout && t.split !== "holdout") continue;
        const payload = JSON.stringify({
            id: t.id,
            repo: t.repo,
            group: t.group,
            kind: t.kind,
            unindexedPlexerArm: Boolean(t.unindexedPlexerArm),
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

export function verifyEdgeHoldoutLockFile(lockPath = EDGE_HOLDOUT_LOCK_PATH) {
    if (!existsSync(lockPath)) {
        return { ok: false, error: `Missing edge holdout lock: ${lockPath}` };
    }
    const locked = JSON.parse(readFileSync(lockPath, "utf8"));
    const current = computeEdgeHoldoutHashes();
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
        const hashes = computeEdgeHoldoutHashes();
        const payload = {
            suite: "plexer-v3-edge",
            lockedAt: new Date().toISOString(),
            holdoutIds: Object.keys(hashes).sort(),
            hashes,
        };
        writeFileSync(EDGE_HOLDOUT_LOCK_PATH, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
        console.log(`Wrote ${EDGE_HOLDOUT_LOCK_PATH} (${Object.keys(hashes).length} holdout tasks locked)`);
    } else {
        const v = verifyEdgeHoldoutLockFile();
        console.log("Edge holdout lock check:", v);
        if (!v.ok) process.exit(1);
    }
}
