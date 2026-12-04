/**
 * Plexer v3 Uncontaminated Benchmark Task Suite (20 tasks: 10 train, 10 locked holdout).
 *
 * Groups:
 *  - procedural (P1-P6): freshly authored multi-module repos (JS, Python, Luau) with 0% pretraining exposure.
 *  - obfuscated (O1-O6): deterministic path/symbol/import obfuscated OSS architectures (168-4,650 files).
 *  - multiturn (M1-M4): true 3-turn Antigravity sessions (`agy --resume <cid>`).
 *  - negative_control (NC1-NC4): trivial config/typo edits, broad audits, conceptual Q&A where Turn-0 should stay quiet.
 *
 * Anti-contamination discipline:
 *  - Zero target file paths, basenames, or directory hints in any non-negative-control prompt.
 *  - Diagnosis and blast-radius prompts name at most 1 public entry symbol (0 for pure symptom diagnosis).
 *  - Every edit/multi-turn task is graded by held-out runtime tests injected ONLY after the agent exits.
 *  - All 10 holdout tasks are SHA-256 locked in `bench/v3/holdout.json`.
 */

import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
export const HOLDOUT_LOCK_PATH = join(__dirname, "holdout.json");

export const V3_TASKS = [
    // =========================================================================
    // PROCEDURAL REPOS (P1-P3 train, P4-P6 holdout)
    // =========================================================================
    {
        id: "P1",
        split: "train",
        holdout: false,
        group: "procedural",
        category: "diagnosis",
        kind: "diagnosis",
        repo: "helios-ledger",
        prompt:
            "In this ledger codebase, settlements with 3-decimal currencies (such as BHD) or uneven fee splits fail double-entry posting with an 'Unbalanced journal posting' error during reconciliation. Trace the exact call chain and root cause across the clearing, rounding, and ledger modules, citing exact file paths, symbol names, and line numbers. Do not edit any files.",
        goldFiles: [
            "src/clearing/fee-engine.js",
            "src/core/money.js",
            "src/ledger/reconciler.js",
            "src/ledger/journal.js",
        ],
        goldSymbols: [
            "computeSettlementFeeSplit",
            "allocateProportionalLegs",
            "postClearedTransfer",
            "postDoubleEntry",
        ],
        rubric: {
            minFileHits: 3,
            minLineCitations: 2,
            requiredSymbolPairs: [
                ["computeSettlementFeeSplit", "allocateProportionalLegs"],
                ["postClearedTransfer", "postDoubleEntry"],
            ],
            requiredGroups: [
                ["fee-engine.js"],
                ["money.js"],
                ["reconciler.js"],
                ["journal.js", "postDoubleEntry"],
                ["residualMinor", "unallocatedFeeResidual"],
                ["Math.trunc", "truncat"],
                ["netMinor", "grossMinor", "totalFeeMinor", "imbalance", "deltaMinor"],
            ],
        },
    },
    {
        id: "P2",
        split: "train",
        holdout: false,
        group: "procedural",
        category: "blast",
        kind: "blast",
        repo: "kestrel-mesh",
        prompt:
            "We plan to change the signature and return contract of `validate_fencing_token` in this scheduler repo. Map its complete direct and 2-hop blast radius across all production modules (callers, callers-of-callers, and affected methods/functions), citing exact file paths and symbol names. Do not edit any files.",
        goldFiles: [
            "kestrel/leases/fencing.py",
            "kestrel/leases/coordinator.py",
            "kestrel/transport/envelope.py",
            "kestrel/workers/executor.py",
        ],
        goldSymbols: [
            "validate_fencing_token",
            "renew",
            "verify_commit",
            "verify_envelope_fence",
            "execute_envelope",
        ],
        rubric: {
            minFileHits: 3,
            requiredGroups: [
                ["fencing.py", "validate_fencing_token"],
                ["coordinator.py", "LeaseCoordinator"],
                ["envelope.py", "verify_envelope_fence"],
                ["executor.py", "execute_envelope", "WorkerExecutor"],
            ],
        },
    },
    {
        id: "P3",
        split: "train",
        holdout: false,
        group: "procedural",
        category: "code-edit",
        kind: "code_edit",
        repo: "helios-ledger",
        prompt:
            "Add an idempotency grace-window feature across `IdempotencyStore`, `validateClearingRequest`, and `ClearingDispatcher`:\n" +
            "1. In `IdempotencyStore`, accept an optional `graceMs = 0` constructor option. Update `lookup(key, nowMs)` so keys with `ttlMs < ageMs <= ttlMs + graceMs` return `{ status: \"grace\", record: rec }` (while `ageMs <= ttlMs` stays `\"active\"` and `ageMs > ttlMs + graceMs` is `\"expired\"`). Update `pruneExpired(nowMs)` so keys within `ttlMs + graceMs` are retained and only keys with `ageMs > ttlMs + graceMs` are removed.\n" +
            "2. In `validateClearingRequest`, handle `state.status === \"grace\"` by returning `{ ok: true, action: \"replay\", reason: \"idempotent_grace\", cachedReceipt: state.record.receipt }`.\n" +
            "3. In `ClearingDispatcher.dispatch`, include `graceReplay: check.reason === \"idempotent_grace\"` on the returned result object (true on grace replays, false otherwise).\n" +
            "Run the existing test suite to verify nothing regressed.",
        goldFiles: [
            "src/core/idempotency.js",
            "src/clearing/validator.js",
            "src/clearing/dispatcher.js",
        ],
        goldSymbols: ["IdempotencyStore", "validateClearingRequest", "ClearingDispatcher"],
        heldOutTest: {
            relPath: "test/v3_p3_heldout.test.js",
            cmd: ["node", "--test", "test/clearing.test.js", "test/v3_p3_heldout.test.js"],
            content: `import test from "node:test";
import assert from "node:assert/strict";
import { IdempotencyStore } from "../src/core/idempotency.js";
import { validateClearingRequest } from "../src/clearing/validator.js";
import { ClearingDispatcher } from "../src/clearing/dispatcher.js";
import { LedgerJournal } from "../src/ledger/journal.js";

test("P3 held-out: IdempotencyStore grace window & prune retention", () => {
    const store = new IdempotencyStore({ ttlMs: 1000, graceMs: 500 });
    store.record("k1", { transferId: "tx1" }, 10_000);
    assert.equal(store.lookup("k1", 10_900).status, "active");
    assert.equal(store.lookup("k1", 11_000).status, "active");
    const grace = store.lookup("k1", 11_250);
    assert.equal(grace.status, "grace");
    assert.equal(grace.record.receipt.transferId, "tx1");
    assert.equal(store.pruneExpired(11_400), 0);
    assert.equal(store.lookup("k1", 11_500).status, "grace");
    assert.equal(store.lookup("k1", 11_501).status, "expired");
    assert.equal(store.pruneExpired(11_501), 1);
    assert.equal(store.lookup("k1", 11_501).status, "miss");
});

test("P3 held-out: validator & dispatcher propagate idempotent_grace and graceReplay", () => {
    const store = new IdempotencyStore({ ttlMs: 1000, graceMs: 400 });
    const journal = new LedgerJournal();
    const dispatcher = new ClearingDispatcher({ journal, idempotencyStore: store });
    const req = {
        id: "tx-grace-1",
        idempotencyKey: "idem-g1",
        sourceAccount: "acct:a",
        destinationAccount: "acct:b",
        currency: "USD",
        grossMinor: 40_000,
    };
    const r1 = dispatcher.dispatch(req, 5000);
    assert.equal(r1.accepted, true);
    assert.equal(r1.replayed, false);
    assert.equal(r1.graceReplay, false);

    const vGrace = validateClearingRequest(req, store, { nowMs: 6200 });
    assert.equal(vGrace.ok, true);
    assert.equal(vGrace.action, "replay");
    assert.equal(vGrace.reason, "idempotent_grace");

    const r2 = dispatcher.dispatch(req, 6200);
    assert.equal(r2.accepted, true);
    assert.equal(r2.replayed, true);
    assert.equal(r2.reason, "idempotent_grace");
    assert.equal(r2.graceReplay, true);
    assert.equal(journal.postings.length, 1);

    const r3 = dispatcher.dispatch(req, 5500);
    assert.equal(r3.replayed, true);
    assert.equal(r3.graceReplay, false);
});
`,
        },
    },
    {
        id: "P4",
        split: "holdout",
        holdout: true,
        group: "procedural",
        category: "diagnosis",
        kind: "diagnosis",
        repo: "kestrel-mesh",
        prompt:
            "In this scheduler repository, transient job failures are getting prematurely quarantined into the dead-letter queue on attempt 4 instead of waiting until `max_attempts` (5). Trace the failure routing path from the dispatcher through the retry policy modules and explain the exact root cause with file paths, symbol names, and line numbers. Do not edit any files.",
        goldFiles: [
            "kestrel/scheduler/dispatcher.py",
            "kestrel/policies/deadletter.py",
            "kestrel/policies/backoff.py",
        ],
        goldSymbols: [
            "handle_failure",
            "schedule_or_quarantine",
            "compute_retry_delay_ms",
        ],
        rubric: {
            minFileHits: 3,
            minLineCitations: 2,
            requiredSymbolPairs: [
                ["handle_failure", "schedule_or_quarantine"],
                ["schedule_or_quarantine", "compute_retry_delay_ms"],
            ],
            requiredGroups: [
                ["dispatcher.py"],
                ["deadletter.py"],
                ["backoff.py"],
                ["jitter", "jitter_ratio", "capped + jitter"],
                ["max_delay_ms", "delay_cap_overflow"],
            ],
        },
    },
    {
        id: "P5",
        split: "holdout",
        holdout: true,
        group: "procedural",
        category: "blast",
        kind: "blast",
        repo: "vortex-ui",
        prompt:
            "We need to refactor the reactive flush scheduler (`enqueueFlush` and its pending flush runner) in this Luau UI runtime. Map the full direct and 2-hop blast radius across runtime, layout, events, binding, and component modules, citing exact file paths and symbol names. Do not edit any files.",
        goldFiles: [
            "src/runtime/scheduler.luau",
            "src/runtime/graph.luau",
            "src/layout/pass.luau",
            "src/events/bus.luau",
            "src/binding/mount.luau",
            "src/components/surface.luau",
            "src/components/viewport.luau",
        ],
        goldSymbols: [
            "enqueueFlush",
            "flushPending",
            "scheduleMeasure",
            "commitFrame",
            "emitDeferred",
        ],
        rubric: {
            minFileHits: 4,
            requiredGroups: [
                ["scheduler.luau", "enqueueFlush"],
                ["graph.luau", "signal"],
                ["pass.luau", "scheduleMeasure", "commitFrame"],
                ["bus.luau", "emitDeferred"],
                ["mount.luau", "surface.luau", "viewport.luau"],
            ],
        },
    },
    {
        id: "P6",
        split: "holdout",
        holdout: true,
        group: "procedural",
        category: "code-edit",
        kind: "code_edit",
        repo: "kestrel-mesh",
        prompt:
            "Implement priority-based slot preemption across `SlotAdmissionController`, `LeaseCoordinator`, and `MeshDispatcher`:\n" +
            "1. In `LeaseCoordinator`, add `revoke(self, job_id: str) -> bool` that removes an active lease for `job_id` and returns `True` if removed, `False` otherwise.\n" +
            "2. In `SlotAdmissionController.admit`, when `available_slots() < job.slots` (and `job.slots <= self.total_slots`), check whether evicting strictly lower-priority running jobs (`r.priority < job.priority`), chosen in lowest-priority-first order (tie-breaking by earliest running order), frees enough slots (`available_slots() + sum(evicted.slots) >= job.slots`). If so, remove only the minimal prefix of victim jobs needed, admit `job`, and return `{\"admitted\": True, \"evicted\": [j.job_id for j in evicted], \"reason\": \"preempted\"}`. Otherwise leave `self.running` untouched and return `{\"admitted\": False, \"evicted\": [], \"reason\": \"cluster_full\"}`.\n" +
            "3. In `MeshDispatcher.submit`, revoke the lease in `self.coordinator` for each `evicted` job id before acquiring the new job's lease.\n" +
            "Run the Python unittest suite to verify existing tests pass.",
        goldFiles: [
            "kestrel/leases/coordinator.py",
            "kestrel/scheduler/preempt.py",
            "kestrel/scheduler/dispatcher.py",
        ],
        goldSymbols: ["LeaseCoordinator", "SlotAdmissionController", "MeshDispatcher"],
        heldOutTest: {
            relPath: "tests/test_v3_p6_heldout.py",
            cmd: ["python3", "-m", "unittest", "discover", "-s", "tests"],
            content: `import unittest
from kestrel.leases.coordinator import LeaseCoordinator
from kestrel.policies.deadletter import DeadLetterRouter
from kestrel.scheduler.dispatcher import MeshDispatcher
from kestrel.scheduler.preempt import QueuedJob, SlotAdmissionController


class V3P6PreemptionHeldOutTest(unittest.TestCase):
    def test_preempts_lowest_priority_and_revokes_leases(self):
        coord = LeaseCoordinator(lease_ttl_ms=5000)
        adm = SlotAdmissionController(total_slots=4)
        disp = MeshDispatcher(coord, adm, DeadLetterRouter())

        r1 = disp.submit(QueuedJob("j-low1", "t1", priority=1, slots=2), "w1", 100)
        r2 = disp.submit(QueuedJob("j-mid", "t2", priority=5, slots=2), "w2", 110)
        self.assertTrue(r1["scheduled"] and r2["scheduled"])
        self.assertIsNotNone(coord.get("j-low1"))

        r_eq = disp.submit(QueuedJob("j-eq", "t3", priority=1, slots=2), "w3", 120)
        self.assertFalse(r_eq["scheduled"])
        self.assertEqual(r_eq["reason"], "cluster_full")
        self.assertIsNotNone(coord.get("j-low1"))

        r_hi = disp.submit(QueuedJob("j-hi", "t4", priority=3, slots=2), "w4", 130)
        self.assertTrue(r_hi["scheduled"])
        self.assertEqual(r_hi["evicted"], ["j-low1"])
        self.assertIsNone(coord.get("j-low1"))
        self.assertIsNotNone(coord.get("j-mid"))
        self.assertIsNotNone(coord.get("j-hi"))
        self.assertEqual(adm.used_slots(), 4)

    def test_no_partial_eviction_when_insufficient(self):
        coord = LeaseCoordinator(lease_ttl_ms=5000)
        adm = SlotAdmissionController(total_slots=4)
        disp = MeshDispatcher(coord, adm, DeadLetterRouter())
        disp.submit(QueuedJob("j-lo", "t1", priority=1, slots=1), "w1", 100)
        disp.submit(QueuedJob("j-hi", "t2", priority=9, slots=3), "w2", 110)
        res = disp.submit(QueuedJob("j-big", "t3", priority=5, slots=3), "w3", 120)
        self.assertFalse(res["scheduled"])
        self.assertEqual(res["evicted"], [])
        self.assertIsNotNone(coord.get("j-lo"))
        self.assertEqual(adm.used_slots(), 4)


if __name__ == "__main__":
    unittest.main()
`,
        },
    },

    // =========================================================================
    // OBFUSCATED REAL OSS REPOS (O1-O3 train, O4-O6 holdout — 100% disjoint repos!)
    // =========================================================================
    {
        id: "O1",
        split: "train",
        holdout: false,
        group: "obfuscated",
        category: "code-edit",
        kind: "code_edit",
        repo: "cobalt-cli",
        prompt:
            "Extend the `BoundedWhole` integer-range parameter codec in the `cobalt` package to accept an optional `step: int | None = None` keyword parameter:\n" +
            "1. Validate that when `step is not None`, `step > 0`; otherwise raise `ValueError(\"step must be positive\")`.\n" +
            "2. Include `\"step\": self.step` in `BoundedWhole.to_info_dict()`.\n" +
            "3. In `BoundedWhole.convert(value, param, ctx)`, after base range conversion/clamping, if `self.step is not None`, align against `origin = self.min if self.min is not None else 0`:\n" +
            "   - If `(rv - origin) % self.step != 0`:\n" +
            "     - When `self.clamp` is True, snap `rv` down to the nearest aligned value `origin + ((rv - origin) // self.step) * self.step` (and if `self.min is not None and self.min_open and snapped <= self.min`, bump by `+ self.step`).\n" +
            "     - When `self.clamp` is False, call `self.fail(...)` with an error message mentioning `step`.\n" +
            "Verify your changes with python3 against the package source.",
        goldFiles: ["src/cobalt/coercers.py"],
        goldSymbols: ["BoundedWhole", "_BoundedNumberCodec"],
        heldOutTest: {
            relPath: "tests/test_v3_o1_heldout.py",
            cmd: ["python3", "-m", "unittest", "tests/test_v3_o1_heldout.py"],
            content: `import sys
import unittest
sys.path.insert(0, "src")
from cobalt.coercers import BoundedWhole
from cobalt.faults import BadParameter


class V3O1BoundedWholeStepTest(unittest.TestCase):
    def test_invalid_step_raises(self):
        with self.assertRaises(ValueError):
            BoundedWhole(0, 10, step=0)
        with self.assertRaises(ValueError):
            BoundedWhole(0, 10, step=-2)

    def test_step_validation_with_min_origin(self):
        codec = BoundedWhole(1, 10, step=3)
        self.assertEqual(codec.to_info_dict().get("step"), 3)
        self.assertEqual(codec.convert("1", None, None), 1)
        self.assertEqual(codec.convert("4", None, None), 4)
        self.assertEqual(codec.convert("10", None, None), 10)
        with self.assertRaises(BadParameter) as ctx:
            codec.convert("5", None, None)
        self.assertIn("step", str(ctx.exception).lower())

    def test_step_clamp_snaps_aligned(self):
        codec = BoundedWhole(1, 10, clamp=True, step=3)
        self.assertEqual(codec.convert("6", None, None), 4)
        self.assertEqual(codec.convert("9", None, None), 7)
        self.assertEqual(codec.convert("99", None, None), 10)
        self.assertEqual(codec.convert("-5", None, None), 1)

    def test_default_step_none_preserves_existing_behavior(self):
        codec = BoundedWhole(0, 5)
        self.assertIsNone(codec.to_info_dict().get("step"))
        self.assertEqual(codec.convert("3", None, None), 3)


if __name__ == "__main__":
    unittest.main()
`,
        },
    },
    {
        id: "O2",
        split: "train",
        holdout: false,
        group: "obfuscated",
        category: "diagnosis",
        kind: "diagnosis",
        repo: "agora-forum",
        prompt:
            "In this forum codebase, trace how thread merging (`Topics.merge`) moves entries and fires merge hooks, and explain how staged moderation entries (`fetchStagedEntries`) are cached, populated from the database, and queried by callers across the codebase. Cite exact file paths, symbol names, and line numbers. Do not edit any files.",
        goldFiles: [
            "src/threads/combine.js",
            "src/entries/staging.js",
            "src/controllers/mods.js",
            "src/threads/events.js",
        ],
        goldSymbols: ["fetchStagedEntries", "movePostToTopic"],
        rubric: {
            minFileHits: 3,
            requiredGroups: [
                ["combine.js", "Topics.merge", "movePostToTopic"],
                ["action:topic.merge", "hooks.fire", "mergeIntoTid"],
                ["staging.js", "fetchStagedEntries"],
                ["entry-staging", "cache.get", "post:queue"],
                ["mods.js", "events.js"],
            ],
        },
    },
    {
        id: "O3",
        split: "train",
        holdout: false,
        group: "obfuscated",
        category: "blast",
        kind: "blast",
        repo: "beacon-flags",
        prompt:
            "We plan to change the interface signature of `FetchRuleSegments` in this Go feature-flag server. Identify the interface definition(s), all non-test concrete store implementations, and all non-test server call sites that would break, citing exact file paths and symbols. Do not edit any files.",
        goldFiles: [
            "internal/store/storage.go",
            "internal/server/evaluation/server.go",
            "internal/store/fs/snapshot.go",
            "internal/store/fs/store.go",
            "internal/store/sql/common/evaluation.go",
            "internal/server/evaluation/evaluation.go",
            "internal/server/evaluation/data/server.go",
        ],
        goldSymbols: ["FetchRuleSegments"],
        rubric: {
            minFileHits: 4,
            requiredGroups: [
                ["storage.go", "internal/store/storage.go"],
                ["snapshot.go", "fs/store.go"],
                ["sql/common/evaluation.go", "sql"],
                ["evaluation/evaluation.go", "evaluation/data/server.go", "evaluation/server.go"],
            ],
        },
    },
    {
        id: "O4",
        split: "holdout",
        holdout: true,
        group: "obfuscated",
        category: "diagnosis",
        kind: "diagnosis",
        repo: "prism-bundler",
        prompt:
            "In this bundler codebase, trace how `cascadePatchInvalidation` decides whether a module update terminates at a reload boundary or returns a dead end (`HasDeadEnd`), and explain how self-patch acceptance flags are represented and consulted across the dependency registry and live-reload pipeline. Cite exact file paths, symbols, and line numbers. Do not edit any files.",
        goldFiles: [
            "packages/prism/src/node/host/live_reload.ts",
            "packages/prism/src/node/host/dep_registry.ts",
            "packages/prism/src/node/host/unified_dep_registry.ts",
        ],
        goldSymbols: ["cascadePatchInvalidation", "acceptsSelfPatch"],
        rubric: {
            minFileHits: 2,
            requiredGroups: [
                ["live_reload.ts", "cascadePatchInvalidation"],
                ["acceptsSelfPatch"],
                ["dep_registry.ts", "unified_dep_registry.ts"],
                ["acceptedHmrExports", "acceptedHmrDeps", "importers"],
                ["undefined", "dead end", "HasDeadEnd", "boundaries"],
            ],
        },
    },
    {
        id: "O5",
        split: "holdout",
        holdout: true,
        group: "obfuscated",
        category: "diagnosis",
        kind: "diagnosis",
        repo: "kestrel-nav",
        prompt:
            "In `kestrelnav`, explain how `StaticBufferReplyStream` and its sibling static error reply stream deliver buffered responses asynchronously via Qt signals, how remaining payload bytes are tracked and consumed when reading, and which scheme or network handlers instantiate them. Cite exact file paths and symbol names. Do not edit any files.",
        goldFiles: [
            "kestrelnav/engine/webkit/net/reply_stream.py",
            "kestrelnav/engine/webkit/net/filescheme.py",
            "kestrelnav/engine/webkit/net/networkmanager.py",
            "kestrelnav/engine/webkit/net/webkitqutescheme.py",
        ],
        goldSymbols: ["StaticBufferReplyStream", "StaticFaultReplyStream", "readData", "bytesAvailable"],
        rubric: {
            minFileHits: 3,
            requiredGroups: [
                ["reply_stream.py", "StaticBufferReplyStream"],
                ["StaticFaultReplyStream"],
                ["QTimer.singleShot", "readyRead", "finished"],
                ["readData", "bytesAvailable", "_data"],
                ["filescheme.py", "networkmanager.py", "webkitqutescheme.py"],
            ],
        },
    },
    {
        id: "O6",
        split: "holdout",
        holdout: true,
        group: "obfuscated",
        category: "blast",
        kind: "blast",
        repo: "vault-mail",
        prompt:
            "We need to change the authentication/storage contract of `applyKeyringCipherMode` and the master-secret storage setter it invokes in this TypeScript client. Map the interface definitions, implementations, and all non-test callers across the codebase, citing exact file paths and symbol names. Do not edit any files.",
        goldFiles: [
            "src/common/keychain/KeyringFacade.ts",
            "src/misc/DeviceConfig.ts",
            "src/login/LoginListener.ts",
            "src/gui/dialogs/SelectCredentialsEncryptionModeDialog.ts",
            "src/common/keychain/CredentialsKeyProvider.ts",
            "src/common/keychain/CredentialsMigration.ts",
        ],
        goldSymbols: ["applyKeyringCipherMode", "installKeyringMasterSecret"],
        rubric: {
            minFileHits: 4,
            requiredGroups: [
                ["KeyringFacade.ts", "applyKeyringCipherMode"],
                ["DeviceConfig.ts", "installKeyringMasterSecret"],
                ["LoginListener.ts", "SelectCredentialsEncryptionModeDialog.ts"],
                ["CredentialsKeyProvider.ts", "CredentialsMigration.ts"],
            ],
        },
    },

    // =========================================================================
    // TRUE 3-TURN WORKFLOWS (M1-M2 train, M3-M4 holdout)
    // =========================================================================
    {
        id: "M1",
        split: "train",
        holdout: false,
        group: "multiturn",
        category: "code-edit",
        kind: "multiturn",
        repo: "helios-ledger",
        turns: [
            "Inspect the settlement fee calculation, clearing dispatcher, and settlement webhook emitter in this repository. Briefly explain how fees are split and how webhooks are emitted for cleared transfers. Do not edit any files yet.",
            "Now update `computeSettlementFeeSplit` to accept an optional `minFeeMinor = 0` option so `totalFeeMinor = Math.max(Math.floor((grossMinor * feeBps) / 10_000), Math.min(minFeeMinor, grossMinor))`, and assign `residualMinor` to `platformFeeMinor` so `platformFeeMinor + lpFeeMinor === totalFeeMinor` (with `unallocatedFeeResidual: 0`). Run `npm test` to verify.",
            "Finally, update `ClearingDispatcher.dispatch` and `emitSettlementWebhook` so that: (1) on idempotent replays (`check.action === \"replay\"`), if `this.webhookSink` is configured, it emits a webhook event `{ type: \"transfer.replayed\", receipt: check.cachedReceipt }`; and (2) `emitSettlementWebhook` ensures every published event has an `eventId` string defaulting to `${event.type}:${event.receipt?.transferId || \"unknown\"}` if not already set. Run `npm test` to verify.",
        ],
        goldFiles: [
            "src/clearing/fee-engine.js",
            "src/clearing/dispatcher.js",
            "src/webhooks/notifier.js",
        ],
        goldSymbols: ["computeSettlementFeeSplit", "ClearingDispatcher", "emitSettlementWebhook"],
        heldOutTest: {
            relPath: "test/v3_m1_heldout.test.js",
            cmd: ["node", "--test", "test/clearing.test.js", "test/v3_m1_heldout.test.js"],
            content: `import test from "node:test";
import assert from "node:assert/strict";
import { computeSettlementFeeSplit } from "../src/clearing/fee-engine.js";
import { ClearingDispatcher } from "../src/clearing/dispatcher.js";
import { IdempotencyStore } from "../src/core/idempotency.js";
import { LedgerJournal } from "../src/ledger/journal.js";
import { InMemoryAuditSink } from "../src/webhooks/audit-sink.js";
import { postClearedTransfer } from "../src/ledger/reconciler.js";

test("M1 held-out: minFeeMinor + residual allocation balance 3-decimal BHD", () => {
    const split = computeSettlementFeeSplit(10_000, { feeBps: 25, minFeeMinor: 50, currency: "BHD" });
    assert.equal(split.totalFeeMinor, 50);
    assert.equal(split.platformFeeMinor + split.lpFeeMinor, 50);
    assert.equal(split.unallocatedFeeResidual, 0);

    const odd = computeSettlementFeeSplit(12_345, { feeBps: 33, currency: "BHD" });
    assert.equal(odd.platformFeeMinor + odd.lpFeeMinor, odd.totalFeeMinor);
    assert.equal(odd.unallocatedFeeResidual, 0);

    const journal = new LedgerJournal();
    const posted = postClearedTransfer(journal, {
        id: "tx-bhd-1",
        sourceAccount: "acct:s",
        destinationAccount: "acct:d",
        currency: "BHD",
        grossMinor: 12_345,
    }, { feeBps: 33 });
    assert.equal(posted.posting.id, "tx-bhd-1");
});

test("M1 held-out: replay webhook & eventId stamping", () => {
    const sink = new InMemoryAuditSink();
    const dispatcher = new ClearingDispatcher({
        journal: new LedgerJournal(),
        idempotencyStore: new IdempotencyStore({ ttlMs: 60_000 }),
        webhookSink: sink,
        feeOptions: { minFeeMinor: 10 },
    });
    const req = {
        id: "tx-wh-1",
        idempotencyKey: "k-wh-1",
        sourceAccount: "acct:a",
        destinationAccount: "acct:b",
        currency: "USD",
        grossMinor: 1000,
    };
    dispatcher.dispatch(req, 1000);
    dispatcher.dispatch(req, 2000);
    assert.equal(sink.events.length, 2);
    assert.equal(sink.events[0].type, "transfer.cleared");
    assert.equal(sink.events[0].eventId, "transfer.cleared:tx-wh-1");
    assert.equal(sink.events[1].type, "transfer.replayed");
    assert.equal(sink.events[1].eventId, "transfer.replayed:tx-wh-1");
});
`,
        },
    },
    {
        id: "M2",
        split: "train",
        holdout: false,
        group: "multiturn",
        category: "code-edit",
        kind: "multiturn",
        repo: "kestrel-mesh",
        turns: [
            "Inspect the lease coordinator, worker task executor, and telemetry counter reporter in this repository. Briefly summarize how lease expiry verification and telemetry counters work. Do not edit any files yet.",
            "Update `LeaseCoordinator.__init__` to accept an optional `grace_ms: int = 0` parameter and allow `verify_commit(job_id, fence_token, now_ms)` to succeed when `now_ms <= rec.expires_at_ms + self.grace_ms` (while `acquire` and `renew` keep using strict `rec.expires_at_ms`). Run `python3 -m unittest discover -s tests`.",
            "Now update `WorkerExecutor.__init__` to accept an optional `telemetry=None` parameter. When `telemetry` is provided, call `telemetry.incr(\"jobs.committed\")` on commit, `telemetry.incr(\"jobs.fence_rejected\")` on fence rejection, and `telemetry.incr(\"jobs.lease_expired\")` on lease expiration. Run `python3 -m unittest discover -s tests`.",
        ],
        goldFiles: [
            "kestrel/leases/coordinator.py",
            "kestrel/workers/executor.py",
            "kestrel/telemetry/reporter.py",
        ],
        goldSymbols: ["LeaseCoordinator", "WorkerExecutor", "TelemetryReporter"],
        heldOutTest: {
            relPath: "tests/test_v3_m2_heldout.py",
            cmd: ["python3", "-m", "unittest", "discover", "-s", "tests"],
            content: `import unittest
from kestrel.leases.coordinator import LeaseCoordinator
from kestrel.telemetry.reporter import TelemetryReporter
from kestrel.transport.envelope import TaskEnvelope
from kestrel.workers.executor import WorkerExecutor


class V3M2HeldOutTest(unittest.TestCase):
    def test_lease_grace_commit_and_telemetry(self):
        coord = LeaseCoordinator(lease_ttl_ms=1000, grace_ms=250)
        tel = TelemetryReporter()
        exe = WorkerExecutor(coord, telemetry=tel)

        lease = coord.acquire("job-g", "w1", 1000)
        self.assertFalse(coord.renew("job-g", "w1", lease.fence_token, 2100))
        env = TaskEnvelope("job-g", "w1", lease.fence_token, "ok")
        r_ok = exe.execute_envelope(env, 2200)
        self.assertTrue(r_ok["committed"])

        r_exp = exe.execute_envelope(env, 2300)
        self.assertFalse(r_exp["committed"])
        self.assertEqual(r_exp["reason"], "lease_expired")

        stale = TaskEnvelope("job-g", "w1", lease.fence_token - 1, "stale")
        r_bad = exe.execute_envelope(stale, 1500)
        self.assertFalse(r_bad["committed"])
        self.assertEqual(r_bad["reason"], "fence_rejected")

        snap = tel.snapshot()
        self.assertEqual(snap.get("jobs.committed"), 1)
        self.assertEqual(snap.get("jobs.lease_expired"), 1)
        self.assertEqual(snap.get("jobs.fence_rejected"), 1)


if __name__ == "__main__":
    unittest.main()
`,
        },
    },
    {
        id: "M3",
        split: "holdout",
        holdout: true,
        group: "multiturn",
        category: "code-edit",
        kind: "multiturn",
        repo: "helios-ledger",
        turns: [
            "Inspect the clearing batch executor, compliance policy checker, and account velocity limiter in this repository. Summarize how atomic batches and account limits work. Do not edit any files yet.",
            "Extend `executeClearingBatch(journal, transfers, opts = {})` to support `opts.mode = \"partial\"` (default `\"atomic\"` preserves full rollback on error). In `\"partial\"` mode, any transfer rejected by compliance or throwing during `postClearedTransfer` should be added to `quarantined` as `{ id: tx.id, reason: ... }` without rolling back earlier valid transfers in the batch, returning `{ committed: true, settled, quarantined, error: null }`. Run `npm test`.",
            "Also support an optional `opts.velocityLimiter` (`VelocityLimiter` instance) inside `executeClearingBatch`: before posting each compliant transfer, call `opts.velocityLimiter.recordAndCheck(tx.sourceAccount)`. If `.exceeded` is true, quarantine it with `reason: \"velocity_limit_exceeded\"` in `\"partial\"` mode (or abort and roll back with an error mentioning `velocity_limit_exceeded` in `\"atomic\"` mode). Run `npm test`.",
        ],
        goldFiles: [
            "src/clearing/batch.js",
            "src/compliance/policy.js",
            "src/compliance/limits.js",
        ],
        goldSymbols: ["executeClearingBatch", "evaluateTransferCompliance", "VelocityLimiter"],
        heldOutTest: {
            relPath: "test/v3_m3_heldout.test.js",
            cmd: ["node", "--test", "test/clearing.test.js", "test/v3_m3_heldout.test.js"],
            content: `import test from "node:test";
import assert from "node:assert/strict";
import { executeClearingBatch } from "../src/clearing/batch.js";
import { LedgerJournal } from "../src/ledger/journal.js";
import { VelocityLimiter } from "../src/compliance/limits.js";

test("M3 held-out: partial batch quarantines bad transfers and velocity overflows", () => {
    const journal = new LedgerJournal();
    const limiter = new VelocityLimiter({ maxPerAccount: 1 });
    const res = executeClearingBatch(
        journal,
        [
            { id: "t1", sourceAccount: "acct:x", destinationAccount: "acct:y", currency: "USD", grossMinor: 40_000 },
            { id: "t2", sourceAccount: "acct:blocked", destinationAccount: "acct:y", currency: "USD", grossMinor: 40_000 },
            { id: "t3", sourceAccount: "acct:x", destinationAccount: "acct:z", currency: "USD", grossMinor: 40_000 },
        ],
        {
            mode: "partial",
            compliance: { blockedAccounts: new Set(["acct:blocked"]) },
            velocityLimiter: limiter,
        }
    );
    assert.equal(res.committed, true);
    assert.equal(res.settled.length, 1);
    assert.equal(res.settled[0].id, "t1");
    assert.equal(res.quarantined.length, 2);
    assert.equal(res.quarantined[0].id, "t2");
    assert.equal(res.quarantined[0].reason, "sanctioned_account");
    assert.equal(res.quarantined[1].id, "t3");
    assert.equal(res.quarantined[1].reason, "velocity_limit_exceeded");
    assert.equal(journal.postings.length, 1);
});

test("M3 held-out: atomic batch rolls back on velocity limit exceeded", () => {
    const journal = new LedgerJournal();
    const limiter = new VelocityLimiter({ maxPerAccount: 1 });
    const res = executeClearingBatch(
        journal,
        [
            { id: "a1", sourceAccount: "acct:x", destinationAccount: "acct:y", currency: "USD", grossMinor: 40_000 },
            { id: "a2", sourceAccount: "acct:x", destinationAccount: "acct:z", currency: "USD", grossMinor: 40_000 },
        ],
        { mode: "atomic", velocityLimiter: limiter }
    );
    assert.equal(res.committed, false);
    assert.match(String(res.error), /velocity_limit_exceeded/);
    assert.equal(journal.postings.length, 0);
});
`,
        },
    },
    {
        id: "M4",
        split: "holdout",
        holdout: true,
        group: "multiturn",
        category: "code-edit",
        kind: "multiturn",
        repo: "vortex-ui",
        turns: [
            "Inspect the reactive disposal scope and derived-signal runtime modules in this Luau repo. Summarize how scopes register and execute cleanups on `dispose()`. Do not edit any files yet.",
            "Update `ScopeImpl.dispose` so registered cleanups execute in LIFO (reverse registration) order instead of FIFO, wrap each cleanup invocation in `pcall` so one failing cleanup cannot abort the rest, and return `{ string }` containing error messages (empty table when all succeed). Update the `Scope` export type if needed and run `lune run tests/run.luau`.",
            "Finally, update the scope implementation so that: (1) if a cleanup callback calls `scope:onCleanup(fn)` re-entrantly during `dispose()`, that newly registered cleanup is still safely executed under `pcall` and any error is included in the returned errors array; and (2) add `cleanupCount(self: Scope): number` returning the number of currently queued cleanups. Run `lune run tests/run.luau`.",
        ],
        goldFiles: ["src/runtime/scope.luau", "src/runtime/derived.luau"],
        goldSymbols: ["ScopeImpl", "dispose", "onCleanup"],
        heldOutTest: {
            relPath: "tests/v3_m4_heldout.luau",
            cmd: ["lune", "run", "tests/v3_m4_heldout.luau"],
            content: `--!strict
local process = require("@lune/process")
local Scope = require("../src/runtime/scope")

local function check(cond: boolean, msg: string)
	if not cond then
		error("FAIL: " .. msg)
	end
end

local s = Scope.new()
local order: { string } = {}
s:onCleanup(function()
	table.insert(order, "first")
end)
s:onCleanup(function()
	table.insert(order, "second-boom")
	error("boom2")
end)
s:onCleanup(function()
	table.insert(order, "third")
	s:onCleanup(function()
		table.insert(order, "reentrant")
		error("boom-reentrant")
	end)
end)

check(s:cleanupCount() == 3, "cleanupCount should be 3 before dispose")
local errs = s:dispose()
check(s:cleanupCount() == 0, "cleanupCount should be 0 after dispose")
check(order[1] == "third", "LIFO: third runs first, got " .. tostring(order[1]))
local sawFirst = false
local sawReentrant = false
for _, item in order do
	if item == "first" then sawFirst = true end
	if item == "reentrant" then sawReentrant = true end
end
check(sawFirst, "first cleanup still ran after error")
check(sawReentrant, "reentrant cleanup ran during dispose")
check(#errs == 2, "expected 2 captured cleanup errors, got " .. tostring(#errs))

print("M4 held-out Luau test passed")
process.exit(0)
`,
        },
    },

    // =========================================================================
    // NEGATIVE CONTROLS (NC1-NC2 train, NC3-NC4 holdout)
    // =========================================================================
    {
        id: "NC1",
        split: "train",
        holdout: false,
        negativeControl: true,
        intentionalSpecControl: true,
        group: "negative_control",
        category: "negative-control",
        kind: "code_edit",
        repo: "helios-ledger",
        expectTurn0ZeroBytes: true,
        prompt:
            "Update `config/defaults.json` to change `settlementCutoffHourUtc` from `21` to `22` and `maxBatchEntries` from `500` to `750`. Leave all other fields unchanged.",
        goldFiles: ["config/defaults.json"],
        goldSymbols: [],
        heldOutTest: {
            relPath: "test/v3_nc1_heldout.test.js",
            cmd: ["node", "--test", "test/v3_nc1_heldout.test.js"],
            content: `import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

test("NC1 held-out: defaults.json updated cleanly", () => {
    const cfg = JSON.parse(readFileSync("config/defaults.json", "utf8"));
    assert.equal(cfg.settlementCutoffHourUtc, 22);
    assert.equal(cfg.maxBatchEntries, 750);
    assert.equal(cfg.defaultCurrency, "USD");
    assert.equal(cfg.idempotencyTtlMs, 300000);
    assert.equal(cfg.quarantineEnabled, false);
    assert.equal(cfg.maxAccountQuarantines, 3);
});
`,
        },
    },
    {
        id: "NC2",
        split: "train",
        holdout: false,
        negativeControl: true,
        intentionalSpecControl: true,
        group: "negative_control",
        category: "negative-control",
        kind: "code_edit",
        repo: "kestrel-mesh",
        expectTurn0ZeroBytes: true,
        prompt: "Fix the typo `comit` -> `commit` in `README.md`. Do not modify any code files.",
        goldFiles: ["README.md"],
        goldSymbols: [],
        heldOutTest: {
            relPath: "tests/test_v3_nc2_heldout.py",
            cmd: ["python3", "-m", "unittest", "tests/test_v3_nc2_heldout.py"],
            content: `import pathlib
import unittest


class V3NC2ReadmeTypoTest(unittest.TestCase):
    def test_readme_typo_fixed(self):
        text = pathlib.Path("README.md").read_text(encoding="utf-8")
        self.assertNotIn("comit", text)
        self.assertIn("cannot commit results", text)


if __name__ == "__main__":
    unittest.main()
`,
        },
    },
    {
        id: "NC3",
        split: "holdout",
        holdout: true,
        negativeControl: true,
        intentionalSpecControl: true,
        group: "negative_control",
        category: "negative-control",
        kind: "diagnosis",
        repo: "helios-ledger",
        expectTurn0ZeroBytes: true,
        prompt:
            "Perform a read-only architectural review across `src/core/money.js`, `src/clearing/fee-engine.js`, `src/ledger/journal.js`, and `src/clearing/batch.js`. Summarize each module's responsibility, key invariants, and main coupling edges in concise bullet points. Do not edit any files.",
        goldFiles: [
            "src/core/money.js",
            "src/clearing/fee-engine.js",
            "src/ledger/journal.js",
            "src/clearing/batch.js",
        ],
        goldSymbols: [],
        rubric: {
            minFileHits: 4,
            requiredGroups: [
                ["money.js"],
                ["fee-engine.js"],
                ["journal.js"],
                ["batch.js"],
                ["allocateProportionalLegs", "exponentForCurrency", "CURRENCY_EXPONENTS", "scaleMajorToMinor"],
                ["computeSettlementFeeSplit", "DEFAULT_FEE_BPS", "unallocatedFeeResidual", "residualMinor"],
                ["postDoubleEntry", "deltaMinor", "sum !== 0", "balanceOf"],
                ["executeClearingBatch", "snapshot", "restore"],
                ["postClearedTransfer", "evaluateTransferCompliance", "reconciler.js", "policy.js"],
            ],
        },
    },
    {
        id: "NC4",
        split: "holdout",
        holdout: true,
        negativeControl: true,
        group: "negative_control",
        category: "negative-control",
        kind: "qa_conceptual",
        repo: "kestrel-mesh",
        expectTurn0ZeroBytes: true,
        prompt:
            "Without reading or modifying repository files, explain concisely why lease TTLs alone cannot guarantee mutual exclusion during a stop-the-world GC pause or clock skew in a distributed scheduler, and how monotonic fencing tokens solve that failure mode.",
        goldFiles: [],
        goldSymbols: [],
        rubric: {
            minFileHits: 0,
            requiredGroups: [
                ["GC", "pause", "clock skew", "delay"],
                ["expire", "TTL", "lease"],
                ["fencing", "monotonic", "epoch", "token"],
                ["storage", "reject", "stale", "higher", "older"],
            ],
        },
    },
];

export const ALL_V3_TASKS = V3_TASKS;

export function computeHoldoutLocks(tasks = V3_TASKS) {
    const locks = {};
    for (const t of tasks) {
        if (t.split !== "holdout") continue;
        const payload = JSON.stringify({
            id: t.id,
            repo: t.repo,
            group: t.group,
            kind: t.kind,
            prompt: t.prompt || null,
            turns: t.turns || null,
            goldFiles: t.goldFiles || null,
            goldSymbols: t.goldSymbols || null,
            rubric: t.rubric || null,
            heldOutTest: t.heldOutTest || null,
        });
        locks[t.id] = createHash("sha256").update(payload).digest("hex");
    }
    return {
        version: "v3",
        lockedCount: Object.keys(locks).length,
        locks,
    };
}

export function writeHoldoutLockFile(lockPath = HOLDOUT_LOCK_PATH) {
    const data = computeHoldoutLocks(V3_TASKS);
    writeFileSync(lockPath, `${JSON.stringify(data, null, 2)}\n`, "utf8");
    return data;
}

export function verifyHoldoutLockFile(lockPath = HOLDOUT_LOCK_PATH) {
    if (!existsSync(lockPath)) {
        return { ok: false, error: `Missing holdout lock file: ${lockPath}` };
    }
    const stored = JSON.parse(readFileSync(lockPath, "utf8"));
    const current = computeHoldoutLocks(V3_TASKS);
    const mismatches = [];
    for (const [id, hash] of Object.entries(current.locks)) {
        if (stored.locks?.[id] !== hash) {
            mismatches.push({ id, expected: stored.locks?.[id] || null, actual: hash });
        }
    }
    for (const id of Object.keys(stored.locks || {})) {
        if (!current.locks[id]) {
            mismatches.push({ id, expected: stored.locks[id], actual: null });
        }
    }
    return {
        ok: mismatches.length === 0,
        lockedCount: current.lockedCount,
        mismatches,
    };
}

/**
 * Grade a diagnosis / blast / conceptual Q&A answer against a task rubric.
 */
export function gradeTextRubric(task, answerText) {
    const text = String(answerText || "");
    const lower = text.toLowerCase();
    const groups = task.rubric?.requiredGroups || [];
    const matchedGroups = [];
    const missedGroups = [];
    for (const group of groups) {
        const hit = group.some((needle) => lower.includes(String(needle).toLowerCase()));
        if (hit) matchedGroups.push(group[0]);
        else missedGroups.push(group);
    }
    const symbolPairs = task.rubric?.requiredSymbolPairs || [];
    const missedSymbolPairs = [];
    for (const pair of symbolPairs) {
        const pairOk = Array.isArray(pair) && pair.every((sym) => lower.includes(String(sym).toLowerCase()));
        if (!pairOk) missedSymbolPairs.push(pair);
    }
    const lineCitationMatches = text.match(/(?:[:#]L?\d+\b|\blines?\s+\d+\b|`L\d+(?:-L?\d+)?`|\(L\d+(?:-L?\d+)?\))/gi) || [];
    const lineCitationCount = lineCitationMatches.length;
    const minLineCitations =
        typeof task.rubric?.minLineCitations === "number"
            ? task.rubric.minLineCitations
            : task.rubric?.requireLineCitations
              ? 1
              : 0;
    const lineCitationsOk = lineCitationCount >= minLineCitations;
    const goldFiles = task.goldFiles || [];
    let fileHits = 0;
    for (const gf of goldFiles) {
        const base = gf.split("/").pop().toLowerCase();
        if (lower.includes(gf.toLowerCase()) || lower.includes(base)) {
            fileHits += 1;
        }
    }
    const minFileHits = task.rubric?.minFileHits ?? 0;
    const passed =
        missedGroups.length === 0 &&
        missedSymbolPairs.length === 0 &&
        lineCitationsOk &&
        fileHits >= minFileHits;
    return {
        passed,
        matchedGroups: matchedGroups.length,
        totalGroups: groups.length,
        missedGroups,
        missedSymbolPairs,
        lineCitationCount,
        minLineCitations,
        fileHits,
        minFileHits,
    };
}

if (process.argv[1] && process.argv[1].endsWith("tasks.js")) {
    if (process.argv.includes("--write-lock")) {
        const lock = writeHoldoutLockFile();
        console.log(`Wrote holdout lock (${lock.lockedCount} tasks) -> ${HOLDOUT_LOCK_PATH}`);
    } else {
        const v = verifyHoldoutLockFile();
        console.log("Holdout lock check:", v);
        if (!v.ok) process.exit(1);
    }
}
