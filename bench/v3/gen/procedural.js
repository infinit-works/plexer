#!/usr/bin/env node
/**
 * Deterministic procedural multi-language repository generator for `bench/v3/`.
 *
 * Generates 3 realistic, 160-220 file repositories with zero pretraining exposure,
 * multi-hop cross-module call graphs, realistic domain peer distractors, and
 * 100% runnable runtime test suites (`node --test`, `python3 -m unittest`, `lune run`):
 *   1. `helios-ledger` (JavaScript ESM, ~210 files)
 *   2. `kestrel-mesh`  (Python 3, ~210 files)
 *   3. `vortex-ui`     (Luau via Rokit/Lune, ~160 files)
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

export const V3_PROC_SEED = 20261201;

function mulberry32(seed) {
    let a = seed >>> 0;
    return () => {
        a |= 0;
        a = (a + 0x6d2b79f5) | 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

function writeFiles(root, files) {
    for (const [rel, content] of Object.entries(files)) {
        const abs = join(root, rel);
        mkdirSync(dirname(abs), { recursive: true });
        writeFileSync(abs, content, "utf8");
    }
}

function initSingleCommitRepo(dir) {
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir });
    execFileSync("git", ["config", "user.name", "Plexer Bench"], { cwd: dir });
    execFileSync("git", ["config", "user.email", "bench@example.invalid"], { cwd: dir });
    execFileSync("git", ["add", "."], { cwd: dir });
    execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir });
}

// ============================================================================
// 1. helios-ledger (JavaScript ESM, ~210 files, `node --test`)
// ============================================================================
const HELIOS_DOMAINS = [
    "ach", "wire", "sepa", "swift", "card", "crypto", "treasury", "fx", "escrow", "payout",
    "refund", "chargeback", "reserve", "margin", "custody", "clearing", "settlement", "invoice",
    "payroll", "royalty", "rebate", "tax", "duty", "tariff", "coupon", "voucher", "credit",
    "debit", "overdraft", "sweep", "pool", "vault", "bridge", "corridor", "rail", "gateway",
];

function buildHeliosLedger(destDir) {
    const rng = mulberry32(V3_PROC_SEED + 101);
    const files = {};

    files["package.json"] = JSON.stringify({
        name: "helios-ledger",
        version: "0.4.0",
        type: "module",
        scripts: { test: "node --test test/*.test.js" },
    }, null, 2) + "\n";

    files["README.md"] = [
        "# Helios Ledger",
        "",
        "Multi-rail clearing, settlement, compliance, and audit ledger engine.",
        "Run `npm test` to execute the unit and integration test suite.",
        "",
    ].join("\n");

    files["config/defaults.json"] = JSON.stringify({
        settlementCutoffHourUtc: 21,
        maxBatchEntries: 500,
        defaultCurrency: "USD",
        idempotencyTtlMs: 300000,
        quarantineEnabled: false,
        maxAccountQuarantines: 3,
    }, null, 2) + "\n";

    // Core money rounding module (contains subtle banker's rounding vs floor truncation mismatch for P1 diagnosis)
    files["src/core/money.js"] = `/**
 * Minor-unit currency conversion and split allocation helpers.
 */
export const CURRENCY_EXPONENTS = Object.freeze({
    USD: 2,
    EUR: 2,
    GBP: 2,
    JPY: 0,
    BHD: 3,
});

export function exponentForCurrency(currency) {
    const code = String(currency || "USD").toUpperCase();
    return CURRENCY_EXPONENTS[code] ?? 2;
}

export function scaleMajorToMinor(majorAmount, currency = "USD") {
    const exp = exponentForCurrency(currency);
    const factor = 10 ** exp;
    return Math.round(Number(majorAmount) * factor);
}

/**
 * Split a minor-unit total across weighted legs.
 * Note: uses Math.trunc on each leg and returns residual minor units separately
 * so callers MUST explicitly allocate \`residualMinor\` to prevent drift.
 */
export function allocateProportionalLegs(totalMinor, weights) {
    const sumWeights = weights.reduce((acc, w) => acc + w, 0);
    if (sumWeights <= 0 || !Number.isInteger(totalMinor)) {
        throw new RangeError("allocateProportionalLegs requires integer minor units and positive weights");
    }
    const shares = weights.map((w) => Math.trunc((totalMinor * w) / sumWeights));
    const allocated = shares.reduce((acc, s) => acc + s, 0);
    return { shares, residualMinor: totalMinor - allocated };
}

export function formatMinorUnits(minor, currency = "USD") {
    const exp = exponentForCurrency(currency);
    if (exp === 0) return \`\${minor} \${currency}\`;
    const sign = minor < 0 ? "-" : "";
    const abs = Math.abs(minor);
    const factor = 10 ** exp;
    const whole = Math.floor(abs / factor);
    const frac = String(abs % factor).padStart(exp, "0");
    return \`\${sign}\${whole}.\${frac} \${currency}\`;
}
`;

    // Idempotency store (target for P3 code-edit)
    files["src/core/idempotency.js"] = `/**
 * Idempotency key registry preventing duplicate clearing postings.
 */
export class IdempotencyStore {
    constructor({ ttlMs = 300_000 } = {}) {
        this.ttlMs = ttlMs;
        this.entries = new Map();
    }

    lookup(key, nowMs = Date.now()) {
        const rec = this.entries.get(key);
        if (!rec) return { status: "miss", record: null };
        const ageMs = nowMs - rec.recordedAtMs;
        if (ageMs <= this.ttlMs) {
            return { status: "active", record: rec };
        }
        return { status: "expired", record: rec };
    }

    record(key, receipt, nowMs = Date.now()) {
        const entry = { key, receipt, recordedAtMs: nowMs };
        this.entries.set(key, entry);
        return entry;
    }

    pruneExpired(nowMs = Date.now()) {
        let removed = 0;
        for (const [key, rec] of this.entries.entries()) {
            if (nowMs - rec.recordedAtMs > this.ttlMs) {
                this.entries.delete(key);
                removed += 1;
            }
        }
        return removed;
    }
}
`;

    // Fee engine (target for P1 diagnosis + M1 multi-turn)
    files["src/clearing/fee-engine.js"] = `import { allocateProportionalLegs, exponentForCurrency } from "../core/money.js";

export const DEFAULT_FEE_BPS = 25;

/**
 * Compute rail fee and net settlement legs in minor units.
 */
export function computeSettlementFeeSplit(grossMinor, { feeBps = DEFAULT_FEE_BPS, currency = "USD", platformWeight = 7, lpWeight = 3 } = {}) {
    if (!Number.isInteger(grossMinor) || grossMinor < 0) {
        throw new RangeError("grossMinor must be a non-negative integer");
    }
    const exp = exponentForCurrency(currency);
    const totalFeeMinor = Math.floor((grossMinor * feeBps) / 10_000);
    const { shares, residualMinor } = allocateProportionalLegs(totalFeeMinor, [platformWeight, lpWeight]);
    const [platformFeeMinor, lpFeeMinor] = shares;
    const netMinor = grossMinor - totalFeeMinor;
    return {
        currency,
        exponent: exp,
        grossMinor,
        totalFeeMinor,
        platformFeeMinor,
        lpFeeMinor,
        unallocatedFeeResidual: residualMinor,
        netMinor,
    };
}
`;

    // Ledger journal (used by P1, M1, M3)
    files["src/ledger/journal.js"] = `/**
 * Double-entry journal verifying that debits equal credits per posting.
 */
export class LedgerJournal {
    constructor() {
        this.postings = [];
        this.balances = new Map();
    }

    postDoubleEntry({ id, currency, lines }) {
        if (!Array.isArray(lines) || lines.length < 2) {
            throw new Error("Double-entry posting requires at least 2 lines");
        }
        let sum = 0;
        for (const line of lines) {
            if (!Number.isInteger(line.deltaMinor)) {
                throw new TypeError(\`Non-integer deltaMinor on account \${line.account}\`);
            }
            sum += line.deltaMinor;
        }
        if (sum !== 0) {
            throw new Error(\`Unbalanced journal posting \${id}: net imbalance=\${sum} \${currency}\`);
        }
        const entry = { id, currency, lines: lines.map((l) => ({ ...l })) };
        this.postings.push(entry);
        for (const line of lines) {
            const key = \`\${line.account}:\${currency}\`;
            this.balances.set(key, (this.balances.get(key) || 0) + line.deltaMinor);
        }
        return entry;
    }

    balanceOf(account, currency = "USD") {
        return this.balances.get(\`\${account}:\${currency}\`) || 0;
    }

    snapshot() {
        return {
            postings: this.postings.length,
            balances: new Map(this.balances),
        };
    }

    restore(snap) {
        this.postings.length = snap.postings;
        this.balances = new Map(snap.balances);
    }
}
`;

    // Reconciler (calls computeSettlementFeeSplit & LedgerJournal — 2nd hop for P1!)
    files["src/ledger/reconciler.js"] = `import { computeSettlementFeeSplit } from "../clearing/fee-engine.js";

/**
 * Post a single cleared transfer into the double-entry LedgerJournal.
 */
export function postClearedTransfer(journal, transfer, feeOpts = {}) {
    const split = computeSettlementFeeSplit(transfer.grossMinor, {
        currency: transfer.currency,
        ...feeOpts,
    });
    const lines = [
        { account: transfer.sourceAccount, deltaMinor: -split.grossMinor },
        { account: transfer.destinationAccount, deltaMinor: split.netMinor },
    ];
    if (split.platformFeeMinor > 0) {
        lines.push({ account: "fee:platform", deltaMinor: split.platformFeeMinor });
    }
    if (split.lpFeeMinor > 0) {
        lines.push({ account: "fee:lp", deltaMinor: split.lpFeeMinor });
    }
    const posting = journal.postDoubleEntry({
        id: transfer.id,
        currency: transfer.currency,
        lines,
    });
    return { posting, split };
}
`;

    // Compliance policy & limits (used by M3 & P3)
    files["src/compliance/policy.js"] = `export function evaluateTransferCompliance(transfer, { maxSingleMinor = 10_000_000, blockedAccounts = new Set() } = {}) {
    if (!transfer?.id || !transfer?.sourceAccount || !transfer?.destinationAccount) {
        return { allowed: false, reason: "missing_required_fields" };
    }
    if (blockedAccounts.has(transfer.sourceAccount) || blockedAccounts.has(transfer.destinationAccount)) {
        return { allowed: false, reason: "sanctioned_account" };
    }
    if (transfer.grossMinor < 0 || transfer.grossMinor > maxSingleMinor) {
        return { allowed: false, reason: "amount_out_of_bounds" };
    }
    return { allowed: true, reason: null };
}
`;

    files["src/compliance/limits.js"] = `export class VelocityLimiter {
    constructor({ maxPerAccount = 100 } = {}) {
        this.maxPerAccount = maxPerAccount;
        this.counts = new Map();
    }

    recordAndCheck(account) {
        const next = (this.counts.get(account) || 0) + 1;
        this.counts.set(account, next);
        return { count: next, exceeded: next > this.maxPerAccount };
    }
}
`;

    // Idempotency validator (target #2 for P3)
    files["src/clearing/validator.js"] = `import { evaluateTransferCompliance } from "../compliance/policy.js";

/**
 * Validate clearing transfer compliance and idempotency state.
 */
export function validateClearingRequest(request, idempotencyStore, opts = {}) {
    const nowMs = opts.nowMs ?? Date.now();
    const compliance = evaluateTransferCompliance(request, opts.compliance);
    if (!compliance.allowed) {
        return { ok: false, action: "reject", reason: compliance.reason, cachedReceipt: null };
    }
    if (request.idempotencyKey && idempotencyStore) {
        const state = idempotencyStore.lookup(request.idempotencyKey, nowMs);
        if (state.status === "active") {
            return { ok: true, action: "replay", reason: "idempotent_active", cachedReceipt: state.record.receipt };
        }
    }
    return { ok: true, action: "execute", reason: null, cachedReceipt: null };
}
`;

    // Clearing dispatcher (target #3 for P3 + caller for M1/M3)
    files["src/clearing/dispatcher.js"] = `import { postClearedTransfer } from "../ledger/reconciler.js";
import { validateClearingRequest } from "./validator.js";
import { emitSettlementWebhook } from "../webhooks/notifier.js";

export class ClearingDispatcher {
    constructor({ journal, idempotencyStore, webhookSink = null, feeOptions = {}, compliance = {} }) {
        this.journal = journal;
        this.idempotencyStore = idempotencyStore;
        this.webhookSink = webhookSink;
        this.feeOptions = feeOptions;
        this.compliance = compliance;
    }

    dispatch(request, nowMs = Date.now()) {
        const check = validateClearingRequest(request, this.idempotencyStore, {
            nowMs,
            compliance: this.compliance,
        });
        if (!check.ok) {
            return { accepted: false, replayed: false, reason: check.reason, receipt: null };
        }
        if (check.action === "replay") {
            return { accepted: true, replayed: true, reason: check.reason, receipt: check.cachedReceipt };
        }
        const { posting, split } = postClearedTransfer(this.journal, request, this.feeOptions);
        const receipt = {
            transferId: request.id,
            currency: request.currency,
            grossMinor: split.grossMinor,
            netMinor: split.netMinor,
            totalFeeMinor: split.totalFeeMinor,
            postingLines: posting.lines.length,
        };
        if (request.idempotencyKey && this.idempotencyStore) {
            this.idempotencyStore.record(request.idempotencyKey, receipt, nowMs);
        }
        if (this.webhookSink) {
            emitSettlementWebhook(this.webhookSink, { type: "transfer.cleared", receipt });
        }
        return { accepted: true, replayed: false, reason: null, receipt };
    }
}
`;

    // Batch processor (target for M3 holdout multi-turn)
    files["src/clearing/batch.js"] = `import { evaluateTransferCompliance } from "../compliance/policy.js";
import { postClearedTransfer } from "../ledger/reconciler.js";

/**
 * Execute an atomic clearing batch: if any transfer fails compliance or posting,
 * rolls back the entire LedgerJournal snapshot so partial writes never leak.
 */
export function executeClearingBatch(journal, transfers, opts = {}) {
    const snap = journal.snapshot();
    const settled = [];
    try {
        for (const tx of transfers) {
            const comp = evaluateTransferCompliance(tx, opts.compliance);
            if (!comp.allowed) {
                throw new Error(\`Compliance rejected \${tx.id}: \${comp.reason}\`);
            }
            const res = postClearedTransfer(journal, tx, opts.feeOptions);
            settled.push({ id: tx.id, netMinor: res.split.netMinor });
        }
        return { committed: true, settled, quarantined: [], error: null };
    } catch (err) {
        journal.restore(snap);
        return { committed: false, settled: [], quarantined: [], error: err.message };
    }
}
`;

    files["src/webhooks/notifier.js"] = `export function emitSettlementWebhook(sink, event) {
    if (!sink || typeof sink.publish !== "function") return false;
    sink.publish({
        ...event,
        emittedAt: event.emittedAt || "2026-12-01T00:00:00Z",
    });
    return true;
}
`;

    files["src/webhooks/audit-sink.js"] = `export class InMemoryAuditSink {
    constructor() {
        this.events = [];
    }

    publish(event) {
        this.events.push(event);
    }
}
`;

    // Generate ~185 realistic peer modules across adapters, codecs, reports, validators, rules
    for (let i = 0; i < HELIOS_DOMAINS.length; i++) {
        const d = HELIOS_DOMAINS[i];
        const cap = d[0].toUpperCase() + d.slice(1);
        const bps = 10 + Math.floor(rng() * 80);
        const maxAmt = (i + 1) * 50_000;

        files[`src/adapters/${d}-adapter.js`] = `import { formatMinorUnits } from "../core/money.js";

export function encode${cap}Payload(tx) {
    return {
        rail: "${d}",
        ref: String(tx.id),
        formatted: formatMinorUnits(tx.grossMinor || 0, tx.currency || "USD"),
        maxHint: ${maxAmt},
    };
}

export function decode${cap}Receipt(raw) {
    return {
        rail: "${d}",
        ok: Boolean(raw && raw.ref),
        ref: raw?.ref ?? "",
    };
}
`;
        files[`src/rules/${d}-rule.js`] = `export const ${d.toUpperCase()}_RULE_BPS = ${bps};

export function check${cap}Threshold(amountMinor, limitMinor = ${maxAmt}) {
    if (amountMinor < 0) return { pass: false, code: "${d}_negative" };
    return { pass: amountMinor <= limitMinor, code: amountMinor <= limitMinor ? "ok" : "${d}_cap" };
}
`;
        files[`src/reports/${d}-report.js`] = `import { encode${cap}Payload } from "../adapters/${d}-adapter.js";
import { check${cap}Threshold } from "../rules/${d}-rule.js";

export function summarize${cap}Activity(items = []) {
    let passed = 0;
    const rows = [];
    for (const item of items) {
        const chk = check${cap}Threshold(item.grossMinor || 0);
        if (chk.pass) passed += 1;
        rows.push(encode${cap}Payload(item));
    }
    return { rail: "${d}", total: items.length, passed, rows };
}
`;
        files[`src/codecs/${d}-codec.js`] = `export function serialize${cap}Record(rec) {
    return \`${d}:\${rec.id ?? "none"}:\${rec.grossMinor ?? 0}\`;
}

export function parse${cap}Record(line) {
    const [rail, id, amt] = String(line || "").split(":");
    return { rail, id, grossMinor: Number(amt) || 0 };
}
`;
        files[`src/validators/${d}-validator.js`] = `import { parse${cap}Record } from "../codecs/${d}-codec.js";

export function validate${cap}WireLine(line) {
    const rec = parse${cap}Record(line);
    return rec.rail === "${d}" && Boolean(rec.id) && rec.grossMinor >= 0;
}
`;
    }

    // Real runnable node --test suite
    files["test/clearing.test.js"] = `import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { IdempotencyStore } from "../src/core/idempotency.js";
import { LedgerJournal } from "../src/ledger/journal.js";
import { ClearingDispatcher } from "../src/clearing/dispatcher.js";
import { executeClearingBatch } from "../src/clearing/batch.js";
import { InMemoryAuditSink } from "../src/webhooks/audit-sink.js";

describe("helios-ledger clearing & batch engine", () => {
    it("clears balanced transfer and replays active idempotency keys", () => {
        const journal = new LedgerJournal();
        const store = new IdempotencyStore({ ttlMs: 60_000 });
        const sink = new InMemoryAuditSink();
        const disp = new ClearingDispatcher({ journal, idempotencyStore: store, webhookSink: sink, feeOptions: { feeBps: 100 } });

        // 10_000 minor * 100 bps = 100 fee -> 70 platform + 30 lp (exact, residual=0)
        const r1 = disp.dispatch({ id: "tx-1", idempotencyKey: "k-1", currency: "USD", sourceAccount: "acct:a", destinationAccount: "acct:b", grossMinor: 10_000 }, 1000);
        assert.equal(r1.accepted, true);
        assert.equal(r1.replayed, false);
        assert.equal(r1.receipt.netMinor, 9900);
        assert.equal(journal.balanceOf("acct:a", "USD"), -10_000);
        assert.equal(journal.balanceOf("acct:b", "USD"), 9900);
        assert.equal(sink.events.length, 1);

        const r2 = disp.dispatch({ id: "tx-1", idempotencyKey: "k-1", currency: "USD", sourceAccount: "acct:a", destinationAccount: "acct:b", grossMinor: 10_000 }, 20_000);
        assert.equal(r2.accepted, true);
        assert.equal(r2.replayed, true);
        assert.equal(journal.postings.length, 1);
    });

    it("rolls back atomic batch when compliance rejects a transfer", () => {
        const journal = new LedgerJournal();
        const res = executeClearingBatch(journal, [
            { id: "b-1", currency: "USD", sourceAccount: "acct:a", destinationAccount: "acct:b", grossMinor: 10_000 },
            { id: "b-2", currency: "USD", sourceAccount: "acct:bad", destinationAccount: "acct:b", grossMinor: 10_000 },
        ], { compliance: { blockedAccounts: new Set(["acct:bad"]) }, feeOptions: { feeBps: 100 } });
        assert.equal(res.committed, false);
        assert.equal(journal.postings.length, 0);
        assert.equal(journal.balanceOf("acct:a", "USD"), 0);
    });
});
`;

    rmSync(destDir, { recursive: true, force: true });
    mkdirSync(destDir, { recursive: true });
    writeFiles(destDir, files);
    initSingleCommitRepo(destDir);
    return { repo: "helios-ledger", dir: destDir, fileCount: Object.keys(files).length };
}

// ============================================================================
// 2. kestrel-mesh (Python 3, ~210 files, `python3 -m unittest`)
// ============================================================================
const KESTREL_WORKERS = [
    "ingest", "transform", "enrich", "shard", "compact", "index", "vacuum", "snapshot",
    "archive", "replicate", "mirror", "verify", "digest", "export", "import", "hydrate",
    "evict", "rebalance", "migrate", "backfill", "probe", "heartbeat", "audit", "meter",
    "bill", "notify", "alert", "throttle", "route", "dispatch", "collect", "aggregate",
    "rollup", "scrub", "repair", "checkpoint",
];

function buildKestrelMesh(destDir) {
    const rng = mulberry32(V3_PROC_SEED + 202);
    const files = {};

    files["README.md"] = [
        "# Kestrel Mesh",
        "",
        "Distributed job scheduler, fencing lease coordinator, and retry pipeline.",
        "Note: leases use monotonic fencing tokens to guarantee stale workers cannot comit results.",
        "",
        "Run `python3 -m unittest discover -s tests` to verify.",
        "",
    ].join("\n");

    files["kestrel/__init__.py"] = `"""Kestrel Mesh distributed scheduler package."""\n`;
    files["kestrel/leases/__init__.py"] = ``;
    files["kestrel/scheduler/__init__.py"] = ``;
    files["kestrel/policies/__init__.py"] = ``;
    files["kestrel/transport/__init__.py"] = ``;
    files["kestrel/workers/__init__.py"] = ``;
    files["kestrel/telemetry/__init__.py"] = ``;

    // Fencing token validator (central blast-radius hub for P2!)
    files["kestrel/leases/fencing.py"] = `"""Monotonic fencing token validator guarding lease ownership."""
from dataclasses import dataclass


@dataclass(frozen=True)
class FenceCheck:
    valid: bool
    reason: str
    expected_min: int


def validate_fencing_token(presented_token: int, current_epoch: int, allow_equal: bool = True) -> FenceCheck:
    if presented_token < 0 or current_epoch < 0:
        return FenceCheck(valid=False, reason="negative_token", expected_min=max(0, current_epoch))
    if allow_equal:
        ok = presented_token >= current_epoch
        return FenceCheck(valid=ok, reason="ok" if ok else "stale_fence", expected_min=current_epoch)
    ok = presented_token > current_epoch
    return FenceCheck(valid=ok, reason="ok" if ok else "stale_or_duplicate_fence", expected_min=current_epoch + 1)
`;

    // Lease coordinator (calls validate_fencing_token; target for M2)
    files["kestrel/leases/coordinator.py"] = `"""Lease issuance, renewal, and expiry enforcement."""
from dataclasses import dataclass
from typing import Dict, Optional
from kestrel.leases.fencing import validate_fencing_token


@dataclass
class LeaseRecord:
    job_id: str
    worker_id: str
    fence_token: int
    expires_at_ms: int


class LeaseCoordinator:
    def __init__(self, lease_ttl_ms: int = 30_000):
        self.lease_ttl_ms = lease_ttl_ms
        self._epoch = 0
        self._leases: Dict[str, LeaseRecord] = {}

    def acquire(self, job_id: str, worker_id: str, now_ms: int) -> LeaseRecord:
        existing = self._leases.get(job_id)
        if existing and existing.expires_at_ms > now_ms:
            raise RuntimeError(f"lease active for {job_id} held by {existing.worker_id}")
        self._epoch += 1
        rec = LeaseRecord(job_id=job_id, worker_id=worker_id, fence_token=self._epoch, expires_at_ms=now_ms + self.lease_ttl_ms)
        self._leases[job_id] = rec
        return rec

    def renew(self, job_id: str, worker_id: str, fence_token: int, now_ms: int) -> bool:
        rec = self._leases.get(job_id)
        if not rec or rec.worker_id != worker_id:
            return False
        chk = validate_fencing_token(fence_token, rec.fence_token, allow_equal=True)
        if not chk.valid or now_ms > rec.expires_at_ms:
            return False
        rec.expires_at_ms = now_ms + self.lease_ttl_ms
        return True

    def verify_commit(self, job_id: str, fence_token: int, now_ms: int) -> bool:
        rec = self._leases.get(job_id)
        if not rec:
            return False
        chk = validate_fencing_token(fence_token, rec.fence_token, allow_equal=True)
        return chk.valid and now_ms <= rec.expires_at_ms

    def get(self, job_id: str) -> Optional[LeaseRecord]:
        return self._leases.get(job_id)
`;

    // Transport envelope (2nd caller of validate_fencing_token for P2!)
    files["kestrel/transport/envelope.py"] = `"""Wire envelope framing and fence verification for worker RPCs."""
from dataclasses import dataclass
from kestrel.leases.fencing import validate_fencing_token


@dataclass(frozen=True)
class TaskEnvelope:
    job_id: str
    worker_id: str
    fence_token: int
    payload: str


def verify_envelope_fence(envelope: TaskEnvelope, min_epoch: int) -> bool:
    check = validate_fencing_token(envelope.fence_token, min_epoch, allow_equal=True)
    return check.valid
`;

    // Worker executor (calls LeaseCoordinator.verify_commit & verify_envelope_fence — 2nd hop for P2!)
    files["kestrel/workers/executor.py"] = `"""Worker task runner validating envelopes and lease commits."""
from kestrel.leases.coordinator import LeaseCoordinator
from kestrel.transport.envelope import TaskEnvelope, verify_envelope_fence


class WorkerExecutor:
    def __init__(self, coordinator: LeaseCoordinator):
        self.coordinator = coordinator
        self.completed = []

    def execute_envelope(self, envelope: TaskEnvelope, now_ms: int) -> dict:
        lease = self.coordinator.get(envelope.job_id)
        if not lease or not verify_envelope_fence(envelope, lease.fence_token):
            return {"committed": False, "reason": "fence_rejected"}
        if not self.coordinator.verify_commit(envelope.job_id, envelope.fence_token, now_ms):
            return {"committed": False, "reason": "lease_expired"}
        self.completed.append(envelope.job_id)
        return {"committed": True, "reason": "ok", "job_id": envelope.job_id}
`;

    // Backoff & Deadletter policies (contains subtle P4 diagnosis bug!)
    files["kestrel/policies/backoff.py"] = `"""Exponential retry backoff calculator with jitter."""


def compute_retry_delay_ms(attempt: int, base_ms: int = 500, max_delay_ms: int = 10_000, jitter_ratio: float = 0.25) -> int:
    if attempt < 0:
        raise ValueError("attempt must be >= 0")
    raw = base_ms * (2 ** min(attempt, 16))
    capped = min(raw, max_delay_ms)
    jitter = int(capped * jitter_ratio)
    return capped + jitter
`;

    files["kestrel/policies/deadletter.py"] = `"""Dead-letter routing policy that quarantines jobs exceeding retry ceiling."""
from kestrel.policies.backoff import compute_retry_delay_ms


class DeadLetterRouter:
    def __init__(self, max_attempts: int = 5, max_delay_ms: int = 10_000):
        self.max_attempts = max_attempts
        self.max_delay_ms = max_delay_ms
        self.dead_letters = []

    def schedule_or_quarantine(self, job_id: str, attempt: int, now_ms: int, jitter_ratio: float = 0.25) -> dict:
        if attempt >= self.max_attempts:
            self.dead_letters.append({"job_id": job_id, "reason": "max_attempts", "attempt": attempt})
            return {"action": "dead_letter", "reason": "max_attempts", "next_run_ms": None}
        delay_ms = compute_retry_delay_ms(attempt, max_delay_ms=self.max_delay_ms, jitter_ratio=jitter_ratio)
        if delay_ms > self.max_delay_ms:
            self.dead_letters.append({"job_id": job_id, "reason": "delay_cap_overflow", "attempt": attempt})
            return {"action": "dead_letter", "reason": "delay_cap_overflow", "next_run_ms": None}
        return {"action": "retry", "reason": "scheduled", "next_run_ms": now_ms + delay_ms}
`;

    // Scheduler dispatcher & preemption (targets for P6 holdout code-edit + P2 caller!)
    files["kestrel/scheduler/preempt.py"] = `"""Priority queue admission and preemption policy."""
from dataclasses import dataclass
from typing import List


@dataclass
class QueuedJob:
    job_id: str
    tenant: str
    priority: int  # Higher integer = higher priority (0..10)
    slots: int = 1


class SlotAdmissionController:
    def __init__(self, total_slots: int = 8):
        self.total_slots = total_slots
        self.running: List[QueuedJob] = []

    def used_slots(self) -> int:
        return sum(j.slots for j in self.running)

    def available_slots(self) -> int:
        return max(0, self.total_slots - self.used_slots())

    def admit(self, job: QueuedJob) -> dict:
        if job.slots > self.total_slots:
            return {"admitted": False, "evicted": [], "reason": "exceeds_capacity"}
        if self.available_slots() >= job.slots:
            self.running.append(job)
            return {"admitted": True, "evicted": [], "reason": "ok"}
        return {"admitted": False, "evicted": [], "reason": "cluster_full"}
`;

    files["kestrel/scheduler/dispatcher.py"] = `"""Top-level scheduler coordinating admission, lease acquisition, and retry routing."""
from kestrel.leases.coordinator import LeaseCoordinator
from kestrel.policies.deadletter import DeadLetterRouter
from kestrel.scheduler.preempt import QueuedJob, SlotAdmissionController
from kestrel.transport.envelope import TaskEnvelope


class MeshDispatcher:
    def __init__(self, coordinator: LeaseCoordinator, admission: SlotAdmissionController, router: DeadLetterRouter):
        self.coordinator = coordinator
        self.admission = admission
        self.router = router

    def submit(self, job: QueuedJob, worker_id: str, now_ms: int) -> dict:
        adm = self.admission.admit(job)
        if not adm["admitted"]:
            return {"scheduled": False, "reason": adm["reason"], "evicted": adm["evicted"], "envelope": None}
        lease = self.coordinator.acquire(job.job_id, worker_id, now_ms)
        env = TaskEnvelope(job_id=job.job_id, worker_id=worker_id, fence_token=lease.fence_token, payload=job.tenant)
        return {"scheduled": True, "reason": "ok", "evicted": adm["evicted"], "envelope": env}

    def handle_failure(self, job_id: str, attempt: int, now_ms: int) -> dict:
        return self.router.schedule_or_quarantine(job_id, attempt, now_ms)
`;

    files["kestrel/telemetry/reporter.py"] = `"""Telemetry counters for scheduler & lease operations."""
from collections import Counter


class TelemetryReporter:
    def __init__(self):
        self.counters = Counter()

    def incr(self, name: str, delta: int = 1) -> int:
        self.counters[name] += delta
        return self.counters[name]

    def snapshot(self) -> dict:
        return dict(self.counters)
`;

    // Generate ~185 realistic peer Python modules
    for (let i = 0; i < KESTREL_WORKERS.length; i++) {
        const w = KESTREL_WORKERS[i];
        const cls = w[0].toUpperCase() + w.slice(1);
        const weight = 1 + Math.floor(rng() * 10);
        const batch = 16 + i * 4;
        files[`kestrel/workers/${w}_worker.py`] = `"""Peer worker implementation for ${w} pipeline."""


class ${cls}Worker:
    name = "${w}"
    default_batch = ${batch}

    def process(self, items):
        return [f"${w}:{item}" for item in items[:self.default_batch]]
`;
        files[`kestrel/policies/${w}_policy.py`] = `"""Quota and retry policy constants for ${w}."""

${w.toUpperCase()}_WEIGHT = ${weight}
${w.toUpperCase()}_LIMIT = ${batch * 2}


def allow_${w}_batch(size: int) -> bool:
    return 0 <= size <= ${w.toUpperCase()}_LIMIT
`;
        files[`kestrel/transport/${w}_codec.py`] = `"""Wire frame codec for ${w} messages."""


def encode_${w}_frame(job_id: str, seq: int) -> str:
    return f"${w}|{job_id}|{seq}"


def decode_${w}_frame(frame: str) -> tuple:
    parts = frame.split("|")
    return (parts[0], parts[1] if len(parts) > 1 else "", int(parts[2]) if len(parts) > 2 else 0)
`;
        files[`kestrel/telemetry/${w}_probe.py`] = `"""Probe metric helper for ${w}."""
from kestrel.policies.${w}_policy import allow_${w}_batch


def sample_${w}_health(queue_depth: int) -> dict:
    return {"stage": "${w}", "healthy": allow_${w}_batch(queue_depth), "depth": queue_depth}
`;
        files[`kestrel/scheduler/${w}_plan.py`] = `"""Planning helper for ${w} jobs."""
from kestrel.transport.${w}_codec import encode_${w}_frame


def build_${w}_plan(job_id: str, steps: int = ${weight}) -> list:
    return [encode_${w}_frame(job_id, idx) for idx in range(steps)]
`;
    }

    // Real runnable unittest suite
    files["tests/__init__.py"] = ``;
    files["tests/test_mesh.py"] = `import unittest
from kestrel.leases.coordinator import LeaseCoordinator
from kestrel.policies.deadletter import DeadLetterRouter
from kestrel.scheduler.dispatcher import MeshDispatcher
from kestrel.scheduler.preempt import QueuedJob, SlotAdmissionController
from kestrel.workers.executor import WorkerExecutor


class TestKestrelMesh(unittest.TestCase):
    def test_submit_and_execute_with_valid_fence(self):
        coord = LeaseCoordinator(lease_ttl_ms=10_000)
        adm = SlotAdmissionController(total_slots=4)
        router = DeadLetterRouter(max_attempts=5, max_delay_ms=10_000)
        disp = MeshDispatcher(coord, adm, router)
        exe = WorkerExecutor(coord)

        res = disp.submit(QueuedJob(job_id="j1", tenant="alpha", priority=5, slots=2), "w1", now_ms=1000)
        self.assertTrue(res["scheduled"])
        out = exe.execute_envelope(res["envelope"], now_ms=5000)
        self.assertTrue(out["committed"])

    def test_expired_lease_rejected(self):
        coord = LeaseCoordinator(lease_ttl_ms=5_000)
        adm = SlotAdmissionController(total_slots=4)
        router = DeadLetterRouter()
        disp = MeshDispatcher(coord, adm, router)
        exe = WorkerExecutor(coord)

        res = disp.submit(QueuedJob(job_id="j2", tenant="beta", priority=3, slots=1), "w1", now_ms=1000)
        out = exe.execute_envelope(res["envelope"], now_ms=9000)
        self.assertFalse(out["committed"])
        self.assertEqual(out["reason"], "lease_expired")


if __name__ == "__main__":
    unittest.main()
`;

    rmSync(destDir, { recursive: true, force: true });
    mkdirSync(destDir, { recursive: true });
    writeFiles(destDir, files);
    initSingleCommitRepo(destDir);
    return { repo: "kestrel-mesh", dir: destDir, fileCount: Object.keys(files).length };
}

// ============================================================================
// 3. vortex-ui (Luau runnable via Rokit/Lune, ~160 files)
// ============================================================================
const VORTEX_WIDGETS = [
    "Button", "Toggle", "Slider", "Dialog", "Drawer", "Toast", "Badge", "Avatar",
    "Tabs", "Accordion", "Popover", "Tooltip", "Menu", "Select", "Combobox", "Input",
    "Textarea", "Checkbox", "Radio", "Switch", "Progress", "Spinner", "Table", "List",
    "Tree", "Grid", "Card", "Banner", "Breadcrumb", "Pagination", "Stepper", "Calendar",
];

function buildVortexUi(destDir) {
    const files = {};

    files["rokit.toml"] = `[tools]\nlune = "lune-org/lune@0.10.5"\nluau = "luau-lang/luau@0.748.0"\n`;
    files["README.md"] = `# Vortex UI\n\nReactive Luau UI graph and layout runtime.\nRun \`lune run tests/run.luau\` to execute tests.\n`;

    files["src/runtime/scope.luau"] = `--!strict
export type CleanupFn = () -> ()

export type Scope = {
	disposed: boolean,
	cleanups: { CleanupFn },
	onCleanup: (self: Scope, fn: CleanupFn) -> (),
	dispose: (self: Scope) -> (),
}

local ScopeImpl = {}
ScopeImpl.__index = ScopeImpl

function ScopeImpl.new(): Scope
	local self = setmetatable({
		disposed = false,
		cleanups = {},
	}, ScopeImpl)
	return (self :: any) :: Scope
end

function ScopeImpl.onCleanup(self: Scope, fn: CleanupFn)
	if self.disposed then
		fn()
		return
	end
	table.insert(self.cleanups, fn)
end

function ScopeImpl.dispose(self: Scope)
	if self.disposed then
		return
	end
	self.disposed = true
	for i = 1, #self.cleanups do
		self.cleanups[i]()
	end
	table.clear(self.cleanups)
end

return ScopeImpl
`;

    // Reactive flush scheduler (blast-radius hub for P5 holdout!)
    files["src/runtime/scheduler.luau"] = `--!strict
export type FlushTask = {
	priority: number,
	run: () -> (),
}

local Scheduler = {}
local queue: { FlushTask } = {}
local flushing = false

function Scheduler.enqueueFlush(task: FlushTask)
	table.insert(queue, task)
end

function Scheduler.flushPending(): number
	if flushing then
		return 0
	end
	flushing = true
	table.sort(queue, function(a, b)
		return a.priority < b.priority
	end)
	local count = 0
	for i = 1, #queue do
		queue[i].run()
		count += 1
	end
	table.clear(queue)
	flushing = false
	return count
end

function Scheduler.pendingCount(): number
	return #queue
end

return Scheduler
`;

    files["src/runtime/graph.luau"] = `--!strict
local Scheduler = require("./scheduler")

export type Signal<T> = {
	get: (self: Signal<T>) -> T,
	set: (self: Signal<T>, nextVal: T) -> (),
	subscribe: (self: Signal<T>, fn: (T) -> ()) -> () -> (),
}

local Graph = {}

function Graph.signal<T>(initial: T): Signal<T>
	local value = initial
	local listeners: { (T) -> () } = {}

	local sig = {}
	function sig:get(): T
		return value
	end
	function sig:set(nextVal: T)
		if value == nextVal then
			return
		end
		value = nextVal
		local snap = table.clone(listeners)
		Scheduler.enqueueFlush({
			priority = 10,
			run = function()
				for _, fn in snap do
					fn(value)
				end
			end,
		})
	end
	function sig:subscribe(fn: (T) -> ()): () -> ()
		table.insert(listeners, fn)
		return function()
			local idx = table.find(listeners, fn)
			if idx then
				table.remove(listeners, idx)
			end
		end
	end
	return (sig :: any) :: Signal<T>
end

return Graph
`;

    files["src/runtime/derived.luau"] = `--!strict
local Graph = require("./graph")
local Scope = require("./scope")

local Derived = {}

function Derived.computed<T, U>(scope: Scope.Scope, source: Graph.Signal<T>, project: (T) -> U): Graph.Signal<U>
	local out = Graph.signal(project(source:get()))
	local unsub = source:subscribe(function(val)
		out:set(project(val))
	end)
	scope:onCleanup(unsub)
	return out
end

return Derived
`;

    files["src/layout/pass.luau"] = `--!strict
local Scheduler = require("../runtime/scheduler")

local LayoutPass = {}

function LayoutPass.scheduleMeasure(nodeId: string, callback: (string) -> ())
	Scheduler.enqueueFlush({
		priority = 20,
		run = function()
			callback(nodeId)
		end,
	})
end

function LayoutPass.commitFrame(): number
	return Scheduler.flushPending()
end

return LayoutPass
`;

    files["src/binding/mount.luau"] = `--!strict
local Scope = require("../runtime/scope")
local LayoutPass = require("../layout/pass")

local Mount = {}

function Mount.attachSurface(id: string, onMeasure: (string) -> ()): Scope.Scope
	local s = Scope.new()
	LayoutPass.scheduleMeasure(id, onMeasure)
	return s
end

return Mount
`;

    files["src/events/bus.luau"] = `--!strict
local Scheduler = require("../runtime/scheduler")

local EventBus = {}
local handlers: { [string]: { (any) -> () } } = {}

function EventBus.on(topic: string, fn: (any) -> ())
	local list = handlers[topic]
	if not list then
		list = {}
		handlers[topic] = list
	end
	table.insert(list, fn)
end

function EventBus.emitDeferred(topic: string, payload: any)
	local list = handlers[topic]
	if not list then
		return
	end
	local copy = table.clone(list)
	Scheduler.enqueueFlush({
		priority = 5,
		run = function()
			for _, fn in copy do
				fn(payload)
			end
		end,
	})
end

return EventBus
`;

    files["src/components/surface.luau"] = `--!strict
local Mount = require("../binding/mount")
local EventBus = require("../events/bus")

local Surface = {}

function Surface.create(name: string)
	local measured = 0
	local scope = Mount.attachSurface(name, function()
		measured += 1
	end)
	EventBus.emitDeferred("surface:created", name)
	return {
		scope = scope,
		getMeasured = function()
			return measured
		end,
	}
end

return Surface
`;

    files["src/components/viewport.luau"] = `--!strict
local LayoutPass = require("../layout/pass")
local Surface = require("./surface")

local Viewport = {}

function Viewport.renderTree(names: { string }): number
	for _, n in names do
		Surface.create(n)
	end
	return LayoutPass.commitFrame()
end

return Viewport
`;

    // Generate ~145 realistic Luau peer widgets, themes, tokens, helpers
    for (let i = 0; i < VORTEX_WIDGETS.length; i++) {
        const w = VORTEX_WIDGETS[i];
        files[`src/components/${w}.luau`] = `--!strict
local ${w} = {}
function ${w}.describe(label: string): string
	return "${w}:" .. label
end
return ${w}
`;
        files[`src/themes/${w}Theme.luau`] = `--!strict
return {
	name = "${w}",
	padding = ${4 + (i % 6) * 2},
	radius = ${2 + (i % 5) * 2},
}
`;
        files[`src/binding/${w}Binder.luau`] = `--!strict
local Widget = require("../components/${w}")
local Binder = {}
function Binder.bind(id: string): string
	return Widget.describe(id)
end
return Binder
`;
        files[`src/layout/${w}Layout.luau`] = `--!strict
local Theme = require("../themes/${w}Theme")
local Layout = {}
function Layout.minWidth(): number
	return Theme.padding * 4 + ${i}
end
return Layout
`;
    }

    // Runnable Lune test harness
    files["tests/run.luau"] = `--!strict
local process = require("@lune/process")
local Scope = require("../src/runtime/scope")
local Graph = require("../src/runtime/graph")
local Derived = require("../src/runtime/derived")
local Viewport = require("../src/components/viewport")
local Scheduler = require("../src/runtime/scheduler")

local passed = 0
local function check(cond: boolean, msg: string)
	if not cond then
		error("FAIL: " .. msg)
	end
	passed += 1
end

local rootScope = Scope.new()
local count = Graph.signal(2)
local doubled = Derived.computed(rootScope, count, function(v)
	return v * 2
end)
check(doubled:get() == 4, "initial derived value")
count:set(5)
Scheduler.flushPending()
check(doubled:get() == 10, "updated derived value after flush")

local ran = Viewport.renderTree({ "main", "overlay" })
check(ran >= 2, "viewport commits layout pass")

rootScope:dispose()
check(rootScope.disposed == true, "scope disposed")

print("vortex-ui tests passed:", passed)
process.exit(0)
`;

    rmSync(destDir, { recursive: true, force: true });
    mkdirSync(destDir, { recursive: true });
    writeFiles(destDir, files);
    initSingleCommitRepo(destDir);
    return { repo: "vortex-ui", dir: destDir, fileCount: Object.keys(files).length };
}

export const PROCEDURAL_REPOS = {
    "helios-ledger": buildHeliosLedger,
    "kestrel-mesh": buildKestrelMesh,
    "vortex-ui": buildVortexUi,
};

export function generateAllProceduralRepos(baseDir = "/var/tmp/plexer-v3-base/procedural") {
    mkdirSync(baseDir, { recursive: true });
    const results = [
        buildHeliosLedger(join(baseDir, "helios-ledger")),
        buildKestrelMesh(join(baseDir, "kestrel-mesh")),
        buildVortexUi(join(baseDir, "vortex-ui")),
    ];
    // Verify every single generated repo passes its real runtime test suite!
    execFileSync("node", ["--test", "test/clearing.test.js"], { cwd: join(baseDir, "helios-ledger"), stdio: "pipe" });
    execFileSync("python3", ["-m", "unittest", "discover", "-s", "tests"], { cwd: join(baseDir, "kestrel-mesh"), stdio: "pipe" });
    execFileSync("lune", ["run", "tests/run.luau"], { cwd: join(baseDir, "vortex-ui"), stdio: "pipe" });
    return results;
}

export const buildAllProceduralRepos = generateAllProceduralRepos;

if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) {
    const out = generateAllProceduralRepos();
    console.log("Generated & verified procedural v3 repos:", out);
}
