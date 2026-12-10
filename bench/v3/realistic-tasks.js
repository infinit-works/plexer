/**
 * Plexer Realistic-Workflow Activation & Correctness Benchmark Suite (`bench/v3/realistic-tasks.js`).
 *
 * 6 uncontaminated tasks across 6 strictly disjoint repositories (3 train `R1`-`R3`,
 * 3 SHA-256 locked holdout `R4`-`R6`) targeting real-world session archetypes that
 * standard single-goal benchmarks miss:
 *   - R1 (train, helios-ledger)  : Exploratory `/plan` architecture trace (zero target symbols/paths)
 *   - R2 (train, kestrel-mesh)   : Subagent-style read-only review shard with 2 planted cross-file bugs
 *   - R3 (train, vortex-ui)      : 2-turn `--resume` Luau feature + refactor w/ held-out `lune` grader
 *   - R4 (holdout, prism-bundler): Exploratory `/plan` trace in 2,979-file TS repo
 *   - R5 (holdout, beacon-flags) : Subagent-style read-only review shard with 2 planted Go bugs
 *   - R6 (holdout, cobalt-cli)   : 2-turn `--resume` Python feature + edge-case fix w/ held-out unittest
 *
 * All prompts pass `bench/audit-leakage.js` (`0` path/basename/dir hints, `<= 1` gold symbol on
 * discovery/diagnosis tasks, strict 0 repo overlap between train and holdout).
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
export const REALISTIC_HOLDOUT_LOCK_PATH = join(__dirname, "realistic-holdout.lock.json");

export const REALISTIC_BASE_BENCH_ADDENDUM =
    "Keep shell search and test stdout bounded so logs do not flood context (e.g. `| head -n 45` or `| tail -n 80` on raw commands).";

function applyKestrelReviewOverlay(workDir) {
    const coordPath = join(workDir, "kestrel", "leases", "coordinator.py");
    let coord = readFileSync(coordPath, "utf8");
    const origCoord = "return chk.valid and now_ms <= rec.expires_at_ms";
    if (!coord.includes(origCoord)) throw new Error("R2 overlay anchor missing in coordinator.py");
    coord = coord.replace(origCoord, "return chk.valid and now_ms >= rec.expires_at_ms");
    writeFileSync(coordPath, coord, "utf8");

    const envPath = join(workDir, "kestrel", "transport", "envelope.py");
    let env = readFileSync(envPath, "utf8");
    const origEnv = "check = validate_fencing_token(envelope.fence_token, min_epoch, allow_equal=True)";
    if (!env.includes(origEnv)) throw new Error("R2 overlay anchor missing in envelope.py");
    env = env.replace(origEnv, "check = validate_fencing_token(envelope.fence_token, min_epoch, allow_equal=False)");
    writeFileSync(envPath, env, "utf8");
}

function applyBeaconReviewOverlay(workDir) {
    const evalPath = join(workDir, "internal", "server", "evaluation", "evaluation.go");
    let src = readFileSync(evalPath, "utf8");
    const origBool = "if flag.Type != flipt.FlagType_BOOLEAN_FLAG_TYPE {";
    if (!src.includes(origBool)) throw new Error("R5 overlay anchor 1 missing in evaluation.go");
    src = src.replace(origBool, "if flag.Type == flipt.FlagType_BOOLEAN_FLAG_TYPE {");

    const origReason = "case flipt.EvaluationReason_FLAG_DISABLED_EVALUATION_REASON:\n\t\treason = rpcevaluation.EvaluationReason_FLAG_DISABLED_EVALUATION_REASON";
    if (!src.includes(origReason)) throw new Error("R5 overlay anchor 2 missing in evaluation.go");
    src = src.replace(
        origReason,
        "case flipt.EvaluationReason_FLAG_DISABLED_EVALUATION_REASON:\n\t\treason = rpcevaluation.EvaluationReason_MATCH_EVALUATION_REASON",
    );
    writeFileSync(evalPath, src, "utf8");
}

export const REALISTIC_TASKS = [
    {
        id: "R1",
        split: "train",
        holdout: false,
        group: "realistic_plan",
        category: "exploratory-plan",
        kind: "diagnosis",
        repo: "helios-ledger",
        prompt:
            "/plan We want to extend atomic settlement batching so partial compliance rejections can be quarantined instead of aborting the whole batch. Without editing any files, trace how batch settlement currently validates transfers, posts each item to the ledger, and rolls back on failure, citing exact file paths, symbol names, and line numbers.",
        goldFiles: [
            "src/clearing/batch.js",
            "src/compliance/policy.js",
            "src/ledger/reconciler.js",
            "src/ledger/journal.js",
        ],
        goldSymbols: [
            "executeClearingBatch",
            "evaluateTransferCompliance",
            "postClearedTransfer",
            "LedgerJournal",
        ],
        rubric: {
            minFileHits: 3,
            minLineCitations: 2,
            requiredSymbolPairs: [
                ["executeClearingBatch", "evaluateTransferCompliance"],
                ["executeClearingBatch", "postClearedTransfer"],
            ],
            requiredGroups: [
                ["batch.js", "executeClearingBatch"],
                ["policy.js", "evaluateTransferCompliance"],
                ["reconciler.js", "postClearedTransfer"],
                ["snapshot", "restore", "journal.js"],
                ["quarantined", "committed", "sanctioned_account"],
            ],
        },
    },
    {
        id: "R2",
        split: "train",
        holdout: false,
        group: "realistic_shard",
        category: "review-shard",
        kind: "diagnosis",
        repo: "kestrel-mesh",
        setupOverlay: applyKestrelReviewOverlay,
        prompt:
            "Review Shard 1: Read-only audit of lease ownership, fencing validation, and worker RPC framing across the lease and transport subsystems. Identify every correctness bug where valid leases or RPC envelopes are wrongly rejected or expired leases are wrongly accepted. Cite exact file paths, symbol names, and line numbers. Do not edit any files.",
        goldFiles: [
            "kestrel/leases/coordinator.py",
            "kestrel/transport/envelope.py",
            "kestrel/leases/fencing.py",
        ],
        goldSymbols: [
            "verify_commit",
            "verify_envelope_fence",
            "validate_fencing_token",
        ],
        rubric: {
            minFileHits: 2,
            minLineCitations: 2,
            requiredSymbolPairs: [
                ["verify_commit", "verify_envelope_fence"],
            ],
            requiredGroups: [
                ["coordinator.py", "verify_commit"],
                ["expires_at_ms", ">=", "<=", "inverted", "expired"],
                ["envelope.py", "verify_envelope_fence"],
                ["allow_equal=False", "allow_equal", "current_epoch", "equal"],
            ],
        },
    },
    {
        id: "R3",
        split: "train",
        holdout: false,
        group: "realistic_multiturn",
        category: "code-edit",
        kind: "multiturn",
        repo: "vortex-ui",
        turns: [
            "Update the deferred event dispatcher in this Luau repo so registering a listener returns an unsubscribe callback that removes that listener from future emissions (calling the unsubscribe callback more than once must be a safe no-op). Preserve existing deferred flush behavior.",
            "Now also add a `clearTopic(topic: string)` method on the same event dispatcher that removes all registered listeners for that topic without affecting other topics, and verify with Lune/Luau that everything runs cleanly.",
        ],
        goldFiles: [
            "src/events/bus.luau",
            "src/runtime/scheduler.luau",
        ],
        goldSymbols: [
            "EventBus",
            "emitDeferred",
            "enqueueFlush",
        ],
        heldOutTest: {
            relPath: "tests/v3_r3_heldout.luau",
            cmd: ["lune", "run", "tests/v3_r3_heldout.luau"],
            content: `--!strict
local process = require("@lune/process")
local EventBus = require("../src/events/bus")
local Scheduler = require("../src/runtime/scheduler")

local function check(cond: boolean, msg: string)
	if not cond then
		error("FAIL: " .. msg)
	end
end

local hitsA: { string } = {}
local hitsB: { string } = {}

local offA = EventBus.on("alpha", function(v: any)
	table.insert(hitsA, tostring(v))
end)
local offA2 = EventBus.on("alpha", function(v: any)
	table.insert(hitsA, "second:" .. tostring(v))
end)
local offB = EventBus.on("beta", function(v: any)
	table.insert(hitsB, tostring(v))
end)

check(type(offA) == "function", "EventBus.on must return unsubscribe function")

EventBus.emitDeferred("alpha", "one")
Scheduler.flushPending()
check(#hitsA == 2, "expected 2 hits before unsubscribe, got " .. tostring(#hitsA))

offA()
offA() -- idempotent second call
EventBus.emitDeferred("alpha", "two")
Scheduler.flushPending()
check(#hitsA == 3 and hitsA[3] == "second:two", "expected only second listener after unsubscribe")

EventBus.clearTopic("alpha")
EventBus.emitDeferred("alpha", "three")
EventBus.emitDeferred("beta", "keep")
Scheduler.flushPending()
check(#hitsA == 3, "clearTopic(alpha) should drop remaining alpha listeners")
check(#hitsB == 1 and hitsB[1] == "keep", "clearTopic(alpha) must not affect beta")

offA2()
offB()
print("R3 held-out Luau test passed")
process.exit(0)
`,
        },
    },
    {
        id: "R4",
        split: "holdout",
        holdout: true,
        group: "realistic_plan",
        category: "exploratory-plan",
        kind: "diagnosis",
        repo: "prism-bundler",
        prompt:
            "/plan We are auditing module graph invalidation and self-acceptance tracking during live reload across this bundler codebase. Without editing any files, trace how module nodes track importers, accepted reload dependencies, and self-acceptance flags across the dependency registries and reload coordinator, citing exact file paths, symbol names, and line numbers.",
        goldFiles: [
            "packages/prism/src/node/host/dep_registry.ts",
            "packages/prism/src/node/host/unified_dep_registry.ts",
            "packages/prism/src/node/host/live_reload.ts",
        ],
        goldSymbols: [
            "EnvironmentModuleNode",
            "acceptedHmrDeps",
            "acceptsSelfPatch",
            "cascadePatchInvalidation",
        ],
        rubric: {
            minFileHits: 2,
            minLineCitations: 2,
            requiredSymbolPairs: [
                ["EnvironmentModuleNode", "cascadePatchInvalidation"],
            ],
            requiredGroups: [
                ["dep_registry.ts", "EnvironmentModuleNode"],
                ["unified_dep_registry.ts", "ModuleNode"],
                ["live_reload.ts", "cascadePatchInvalidation"],
                ["acceptedHmrDeps", "acceptsSelfPatch", "importers"],
            ],
        },
    },
    {
        id: "R5",
        split: "holdout",
        holdout: true,
        group: "realistic_shard",
        category: "review-shard",
        kind: "diagnosis",
        repo: "beacon-flags",
        setupOverlay: applyBeaconReviewOverlay,
        prompt:
            "Review Shard 2: Read-only audit of flag evaluation request handling for boolean and variant endpoints in this Go flag server. Identify every correctness bug in flag-type validation and evaluation-reason mapping, citing exact file paths, symbol names, and line numbers. Do not edit any files.",
        goldFiles: [
            "internal/server/evaluation/evaluation.go",
        ],
        goldSymbols: [
            "Boolean",
            "variant",
        ],
        rubric: {
            minFileHits: 1,
            minLineCitations: 2,
            requiredSymbolPairs: [
                ["Boolean", "variant"],
            ],
            requiredGroups: [
                ["evaluation.go", "Boolean"],
                ["FlagType_BOOLEAN_FLAG_TYPE", "==", "!="],
                ["FLAG_DISABLED_EVALUATION_REASON", "MATCH_EVALUATION_REASON"],
            ],
        },
    },
    {
        id: "R6",
        split: "holdout",
        holdout: true,
        group: "realistic_multiturn",
        category: "code-edit",
        kind: "multiturn",
        repo: "cobalt-cli",
        turns: [
            "In the terminal table layout helpers of this CLI library, add an optional `max_width: int | None = None` parameter to the column-width measurement helper so each computed column width is capped at `max_width` when provided (ignore `max_width` if `None` or `<= 0`).",
            "Now update the sibling row-padding generator so rows with more columns than `col_count` are truncated to `col_count` instead of overflowing, while shorter rows remain padded with empty strings. Verify with Python.",
        ],
        goldFiles: [
            "src/cobalt/layout.py",
        ],
        goldSymbols: [
            "measure_table",
            "iter_rows",
        ],
        heldOutTest: {
            relPath: "tests/test_v3_r6_heldout.py",
            cmd: ["python3", "-m", "unittest", "tests/test_v3_r6_heldout.py"],
            content: `import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))
from cobalt.layout import measure_table, iter_rows


class TestRealisticR6Layout(unittest.TestCase):
    def test_measure_table_max_width(self):
        rows = [("short", "a_very_long_column_value"), ("mid", "tiny")]
        self.assertEqual(measure_table(rows), (5, 24))
        self.assertEqual(measure_table(rows, max_width=10), (5, 10))
        self.assertEqual(measure_table(rows, max_width=4), (4, 4))
        self.assertEqual(measure_table(rows, max_width=None), (5, 24))
        self.assertEqual(measure_table(rows, max_width=0), (5, 24))
        self.assertEqual(measure_table(rows, max_width=-5), (5, 24))

    def test_iter_rows_pad_and_truncate(self):
        rows = [("a",), ("a", "b", "c", "d"), ("x", "y")]
        out = list(iter_rows(rows, 2))
        self.assertEqual(out, [("a", ""), ("a", "b"), ("x", "y")])


if __name__ == "__main__":
    unittest.main()
`,
        },
    },
];

export function computeRealisticHoldoutHashes() {
    const out = {};
    for (const t of REALISTIC_TASKS) {
        if (!t.holdout && t.split !== "holdout") continue;
        const payload = JSON.stringify({
            id: t.id,
            repo: t.repo,
            group: t.group,
            kind: t.kind,
            prompt: t.prompt || null,
            turns: t.turns || null,
            goldFiles: t.goldFiles,
            goldSymbols: t.goldSymbols,
            rubric: t.rubric || null,
            heldOutTest: t.heldOutTest || null,
            overlaySig: t.setupOverlay ? t.setupOverlay.toString() : null,
        });
        out[t.id] = createHash("sha256").update(payload).digest("hex");
    }
    return out;
}

export function verifyRealisticHoldoutLockFile(lockPath = REALISTIC_HOLDOUT_LOCK_PATH) {
    if (!existsSync(lockPath)) {
        return { ok: false, error: `Missing realistic holdout lock: ${lockPath}` };
    }
    const locked = JSON.parse(readFileSync(lockPath, "utf8"));
    const current = computeRealisticHoldoutHashes();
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

if (process.argv[1] && process.argv[1].endsWith("realistic-tasks.js") && process.argv.includes("--write-lock")) {
    const hashes = computeRealisticHoldoutHashes();
    const payload = {
        suite: "plexer-v3-realistic",
        lockedAt: new Date().toISOString(),
        holdoutIds: Object.keys(hashes).sort(),
        hashes,
    };
    writeFileSync(REALISTIC_HOLDOUT_LOCK_PATH, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
    console.log(`Wrote ${REALISTIC_HOLDOUT_LOCK_PATH} (${Object.keys(hashes).length} holdout tasks locked)`);
}
