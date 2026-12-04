import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import vm from "node:vm";

import { buildGraph, health, healthAsync } from "../src/index.js";
import { MECHANICAL_DIMENSIONS } from "../src/health/constants.js";
import { detectDuplicates } from "../src/health/duplicates.js";
import { runGraphChecks } from "../src/health/graph-checks.js";
import {
    buildGraphCheckTopology,
    collectDynamicLoaderDirs,
    reconstructDirectedCycle,
} from "../src/health/graph-topology.js";
import { computeReminders } from "../src/health/narrative.js";
import {
    buildExecutionQueue,
    demotePlanItemsToBacklog,
    promotePlanItems,
    reopenIssues,
    resolveIssues,
    skipIssues,
    suppressIssues,
    unskipIssues,
} from "../src/health/queue.js";
import { formatHealthText } from "../src/health/render.js";
import { runRepoIntegrityChecks } from "../src/health/repo-integrity.js";
import { importReview, prepareReview } from "../src/health/review.js";
import { computeScoreSnapshot } from "../src/health/scoring.js";
import { runSourceChecks } from "../src/health/source-checks.js";
import {
    emptyHealthState,
    emptyLivingPlan,
    loadHealthState,
    mergeScanIntoState,
    reconcileIssues,
    saveHealthState,
    stateFilePath,
} from "../src/health/state.js";
import { buildCompactTreemapData, generateHealthTreemapHtml } from "../src/health/viz.js";
import {
    createSuppressionLedger,
    loadIgnoreRules,
    loadPackageEntrypoints,
} from "../src/health/zones.js";
import { buildVizHealthPayload, renderHealthTreemapData } from "../src/viz/serve.js";
import { fileReader } from "../src/util/span.js";

const CLEANUP_DIRS = [];

function makeTempDir(prefix) {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    CLEANUP_DIRS.push(dir);
    return dir;
}

function initGitRepo(repoDir) {
    execFileSync("git", ["init", "-q"], { cwd: repoDir });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repoDir });
    execFileSync("git", ["config", "user.name", "Test User"], { cwd: repoDir });
    execFileSync("git", ["add", "."], { cwd: repoDir });
    execFileSync("git", ["commit", "-qm", "init"], { cwd: repoDir });
}

function makeMemoryReader(files) {
    return (relPath) => {
        const txt = files[relPath];
        return typeof txt === "string" ? txt.split("\n") : null;
    };
}

function makeSimpleGraph(files, extraNodes = [], extraEdges = []) {
    const nodes = [];
    for (const [path, txt] of Object.entries(files)) {
        nodes.push({ id: path, kind: "file", path, lineCount: txt.split("\n").length });
    }
    nodes.push(...extraNodes);
    return { nodes, edges: [...extraEdges] };
}

function makeAllCategories() {
    return new Set([
        "dead", "duplicates", "coupling", "cohesion", "catches",
        "types", "traps", "tests", "slop", "security", "integrity",
    ]);
}

after(() => {
    for (const d of CLEANUP_DIRS) {
        rmSync(d, { recursive: true, force: true });
    }
});

describe("plexer-health overhaul — P0 trust-breakers", () => {
    it("1. collectDynamicLoaderDirs ignores regexes/strings/comments, mkdirSync({recursive:true}), and Luau UI GetChildren", () => {
        const files = {
            "src/fake-regex.js": [
                "import { mkdirSync } from 'node:fs';",
                "// readdirSync(dir) then require(file)",
                "const rx = /readdirSync\\(.*require\\(/;",
                "export function ensureDir(d) {",
                "    mkdirSync(d, { recursive: true });",
                "    return rx.test('readdirSync');",
                "}",
            ].join("\n"),
            "src/real-loader.js": [
                "import { readdirSync } from 'node:fs';",
                "export async function loadPlugins() {",
                "    for (const f of readdirSync('plugins')) {",
                "        await import(`./plugins/${f}`);",
                "    }",
                "}",
            ].join("\n"),
            "src/recursive-loader.js": [
                "import { readdirSync } from 'node:fs';",
                "export async function loadAll() {",
                "    for (const f of readdirSync('handlers', { recursive: true })) {",
                "        await import(`./handlers/${f}`);",
                "    }",
                "}",
            ].join("\n"),
            "src/ui/Menu.client.luau": [
                'local Config = require(script.Parent:WaitForChild("Config"))',
                "local function clearButtons(frame)",
                "    for _, child in frame:GetChildren() do",
                '        if child:IsA("TextButton") then child:Destroy() end',
                "    end",
                "end",
                "return clearButtons",
            ].join("\n"),
            "src/services/Loader.server.luau": [
                "local function boot()",
                "    for _, mod in script.Parent.Modules:GetChildren() do",
                '        if mod:IsA("ModuleScript") then',
                "            require(mod)",
                "        end",
                "    end",
                "end",
                "boot()",
            ].join("\n"),
        };
        const fileNodes = Object.keys(files).map((path) => ({ id: path, kind: "file", path }));
        const info = collectDynamicLoaderDirs(fileNodes, makeMemoryReader(files));

        assert.equal(info.dirs.has("src"), false, "fake regex + mkdirSync must not mark src as dynamic loader dir");
        assert.equal(info.dirs.get("src/plugins"), "children", "non-recursive readdirSync + import() must mark children");
        assert.equal(info.dirs.get("src/handlers"), "descendants", "recursive readdirSync + import() must mark descendants");
        assert.equal(info.dirs.has("src/ui"), false, "Luau UI frame:GetChildren() + unrelated require must not exempt src/ui");
        assert.equal(info.dirs.get("src/Modules"), "children", "Luau script.Parent.Modules:GetChildren() + require must exempt Modules");
    });

    it("2. suspect_hold requires prev>=5 & (potential===0 || prev>=15), auto-releases on deleted target or 2 clean scans, and tags [SUSPECT-HOLD]", () => {
        // (a) 3->0 drop never triggers suspect hold
        const stSmall = emptyHealthState();
        stSmall.scan_count = 3;
        for (let i = 1; i <= 3; i++) {
            stSmall.issues[`debug_logs::src/a.js::d${i}`] = {
                id: `debug_logs::src/a.js::d${i}`,
                detector: "debug_logs",
                category: "slop",
                file: "src/a.js",
                symbol: `fn${i}`,
                status: "open",
            };
        }
        const recSmall = reconcileIssues(stSmall, [], null, { isScopedScan: false, forceResolve: false, potentials: { debug_logs: 0 } });
        assert.equal(recSmall.suspectDetectors.length, 0, "prevCount=3 (<5) must never trigger suspect hold");

        // (b) 6->0 drop with healthy potential > 0 auto-resolves cleanly (no false hold)
        const stHealthy = emptyHealthState();
        stHealthy.scan_count = 3;
        for (let i = 1; i <= 6; i++) {
            stHealthy.issues[`debug_logs::src/a.js::d${i}`] = {
                id: `debug_logs::src/a.js::d${i}`,
                detector: "debug_logs",
                category: "slop",
                file: "src/a.js",
                symbol: `fn${i}`,
                status: "open",
            };
        }
        const recHealthy = reconcileIssues(stHealthy, [], null, { isScopedScan: false, forceResolve: false, potentials: { debug_logs: 20 } });
        assert.equal(recHealthy.suspectDetectors.length, 0, "6->0 with healthy potential > 0 must auto-resolve cleanly");
        assert.equal(recHealthy.autoResolvedIds.length, 6);

        // (c) 6->0 drop with potential === 0 triggers suspect hold and tags [SUSPECT-HOLD]
        const stHold = emptyHealthState();
        stHold.scan_count = 3;
        for (let i = 1; i <= 6; i++) {
            stHold.issues[`debug_logs::src/a.js::d${i}`] = {
                id: `debug_logs::src/a.js::d${i}`,
                detector: "debug_logs",
                category: "slop",
                dimension: "code_quality",
                tier: "T1",
                severity: "low",
                file: i === 1 ? "src/deleted.js" : "src/a.js",
                symbol: `fn${i}`,
                span: "L1-L1",
                summary: `Debug log ${i}`,
                status: "open",
            };
        }
        const recHold = reconcileIssues(stHold, [], null, { isScopedScan: false, forceResolve: false, potentials: { debug_logs: 0 } });
        assert.ok(recHold.suspectDetectors.includes("debug_logs"), "6->0 with potential=0 must trigger suspect hold");
        assert.equal(recHold.suspectHeldIds.length, 6);
        assert.equal(stHold.issues["debug_logs::src/a.js::d2"].suspect_hold, true);

        // Queue and text renderer visually tag held items with [SUSPECT-HOLD]
        const q = buildExecutionQueue(stHold, emptyLivingPlan());
        assert.ok(q.items.every((it) => it.suspect_hold_tag === "[SUSPECT-HOLD]"));
        const txt = formatHealthText({ action: "next", scores: computeScoreSnapshot(stHold), queue: q });
        assert.ok(txt.includes("[SUSPECT-HOLD]"), "rendered queue must include [SUSPECT-HOLD] badge");

        // (d) Auto-release immediately when target file is gone from graph/disk
        const targetPresence = {
            graphFiles: new Set(["src/a.js"]),
            symbolsByFile: new Map([["src/a.js", new Set(["fn2", "fn3", "fn4", "fn5", "fn6"])]]),
            rootDir: null,
        };
        const recClean1 = reconcileIssues(stHold, [], null, { isScopedScan: false, potentials: { debug_logs: 10 }, targetPresence });
        assert.equal(
            stHold.issues["debug_logs::src/a.js::d1"].status,
            "auto_resolved",
            "held issue whose target file was deleted must auto-release immediately",
        );
        // Verify consecutive clean scan auto-release when held across 2 healthy scans:
        const stConsec = emptyHealthState();
        stConsec.scan_count = 4;
        for (let i = 1; i <= 16; i++) {
            stConsec.issues[`debug_logs::src/a.js::c${i}`] = {
                id: `debug_logs::src/a.js::c${i}`,
                detector: "debug_logs",
                category: "slop",
                file: "src/a.js",
                symbol: `fn${i}`,
                status: "open",
                suspect_hold: true,
                suspect_clean_scans: 0,
            };
        }
        // Scan 1: 16->0 still qualifies for suspect hold (>=15), increments suspect_clean_scans to 1
        reconcileIssues(stConsec, [], null, { isScopedScan: false, potentials: { debug_logs: 10 } });
        assert.equal(stConsec.issues["debug_logs::src/a.js::c1"].status, "open");
        assert.equal(stConsec.issues["debug_logs::src/a.js::c1"].suspect_clean_scans, 1);
        // Scan 2: 2nd consecutive clean scan with healthy potential > 0 auto-releases!
        const recClean2 = reconcileIssues(stConsec, [], null, { isScopedScan: false, potentials: { debug_logs: 10 } });
        assert.equal(stConsec.issues["debug_logs::src/a.js::c1"].status, "auto_resolved", "2 consecutive clean scans with healthy potential must auto-release suspect hold");
        assert.equal(recClean2.autoResolvedIds.length, 16);
        assert.ok(recClean1);
    });

    it("3. closes scoring gaming loopholes: bulk FP --confirm, active FP% denominator, unverified review resolve, target-anchor guard, stale dampening, security floor & cycle split", () => {
        // (a) Bulk >5 --false-positive requires --confirm, and clear attestation errors cite both flags
        const st = emptyHealthState();
        st.scan_count = 5;
        st.potentials = { debug_logs: 20, unused_imports: 20, security_traps: 50 };
        for (let i = 1; i <= 7; i++) {
            st.issues[`debug_logs::src/f${i}.js::d${i}`] = {
                id: `debug_logs::src/f${i}.js::d${i}`,
                detector: "debug_logs",
                category: "slop",
                dimension: "code_quality",
                file: `src/f${i}.js`,
                status: "open",
                severity: "low",
                confidence: "high",
            };
        }
        const cfg = {};
        const plan = emptyLivingPlan();
        const shortReason = suppressIssues(st, cfg, plan, "debug_logs::*", { falsePositive: true, reason: "nope" });
        assert.equal(shortReason.status, "attestation_invalid");
        assert.ok(shortReason.message.includes("--false-positive") && shortReason.message.includes("--reason"));

        const bulkNoConfirm = suppressIssues(st, cfg, plan, "debug_logs::*", {
            falsePositive: true,
            reason: "Intentional structured telemetry across all 7 CLI entrypoints",
        });
        assert.equal(bulkNoConfirm.status, "confirm_required", "bulk >5 --false-positive must require --confirm");

        const bulkConfirmed = suppressIssues(st, cfg, plan, "debug_logs::*", {
            falsePositive: true,
            confirm: true,
            reason: "Intentional structured telemetry across all 7 CLI entrypoints",
        });
        assert.equal(bulkConfirmed.status, "suppressed");

        // (b) falsePositivePct ignores 700 archived fixed/auto_resolved rows
        for (let i = 1; i <= 700; i++) {
            st.issues[`debug_logs::src/old.js::f${i}`] = {
                id: `debug_logs::src/old.js::f${i}`,
                detector: "debug_logs",
                category: "slop",
                dimension: "code_quality",
                file: "src/old.js",
                status: "auto_resolved",
                verified: true,
            };
        }
        const fpSnap = computeScoreSnapshot(st);
        assert.equal(fpSnap.ignore_integrity.false_positive_pct, 100, "falsePositivePct must compute over active+dismissed, never 700 archived fixed rows");
        assert.equal(fpSnap.ignore_integrity.false_positive_abuse_warning, true);

        // (c) Unverified `resolve "review::*"` sets `unverified_fixed` and still penalizes strict & verified
        const stRev = emptyHealthState();
        stRev.scan_count = 2;
        stRev.subjective_assessments = {
            naming_quality: { score: 90, assessed_at: new Date().toISOString(), stale: false },
        };
        const revId = "review::src/a.js::naming_quality_x";
        stRev.issues[revId] = {
            id: revId,
            detector: "review",
            category: "review",
            dimension: "naming_quality",
            file: "src/a.js",
            status: "open",
            confidence: "high",
            severity: "medium",
            summary: "Confusing name",
        };
        const beforeResolve = computeScoreSnapshot(stRev);
        const revPlan = emptyLivingPlan();
        const resOut = resolveIssues(stRev, revPlan, [revId], { note: "Renamed", confirm: true });
        assert.equal(resOut.status, "resolved");
        assert.equal(stRev.issues[revId].status, "unverified_fixed", "unverified review resolution must set unverified_fixed");
        assert.equal(stRev.issues[revId].verified, false);
        const afterUnverifiedResolve = computeScoreSnapshot(stRev);
        assert.equal(afterUnverifiedResolve.strict, beforeResolve.strict, "unverified review resolve must NOT erase strict penalty");
        assert.equal(afterUnverifiedResolve.verified, beforeResolve.verified, "unverified review resolve must NOT erase verified penalty");

        // Next review import covering naming_quality without re-reporting the finding verifies it!
        const impVerify = importReview(
            stRev,
            {},
            {
                assessments: {
                    naming_quality: {
                        score: 96,
                        dimension_character: "Clear, idiomatic domain naming across modules.",
                        score_rationale: "Verified rename of legacy symbol in src/a.js; all exported names match responsibilities.",
                        strengths: ["Consistent verbs across src/a.js"],
                    },
                },
                findings: [],
            },
            { allowPartial: true, manualOverride: true, attest: "External review verified naming rename in src/a.js", totalProdFiles: 1 },
        );
        assert.equal(impVerify.status, "imported");
        assert.equal(stRev.issues[revId].status, "fixed");
        assert.equal(stRev.issues[revId].verified, true);
        assert.ok(computeScoreSnapshot(stRev).strict > afterUnverifiedResolve.strict);

        // (d) Target-anchor guard resists 1 low-confidence filler finding on 99% score, yet allows clean 96% with substantive judgment
        const stAnchored = emptyHealthState();
        const resFiller = importReview(
            stAnchored,
            { target_strict_score: 95 },
            {
                assessments: {
                    naming_quality: 99,
                    error_consistency: 99,
                    abstraction_fitness: 99,
                },
                findings: [{ dimension: "naming_quality", confidence: "low", summary: "Minor nit", suggestion: "None", related_files: ["src/a.js"], evidence: [] }],
            },
            { allowPartial: true, attestedExternal: true, attest: "I completed an external blind review against review_packet_blind.json without accessing score targets", totalProdFiles: 5 },
        );
        assert.equal(resFiller.status, "target_anchored_reset", "1 low-confidence filler finding must not bypass target-anchor guard at 99%");

        const stClean = emptyHealthState();
        const resClean = importReview(
            stClean,
            { target_strict_score: 95 },
            {
                assessments: {
                    naming_quality: 96,
                    error_consistency: 96,
                    abstraction_fitness: 96,
                },
                dimension_judgment: {
                    naming_quality: {
                        score_rationale: "Audited every exported function across 8 modules; names align cleanly with domain concepts.",
                        dimension_character: "Cohesive domain naming throughout.",
                        strengths: ["Consistent prefixes in src/core"],
                    },
                    error_consistency: {
                        score_rationale: "All async boundaries return typed error envelopes and log failures consistently.",
                        dimension_character: "Uniform Result-style error handling.",
                        strengths: ["Zero bare catches in src/core"],
                    },
                    abstraction_fitness: {
                        score_rationale: "Layer boundaries are thin and direct with no redundant wrappers.",
                        dimension_character: "Flat, readable module hierarchy.",
                        strengths: ["Direct dependency graph"],
                    },
                },
                findings: [],
            },
            { allowPartial: true, attestedExternal: true, attest: "I completed an external blind review against review_packet_blind.json without accessing score targets", totalProdFiles: 5 },
        );
        assert.equal(resClean.status, "imported", "genuinely clean 96% repo backed by detailed judgment must not be wiped to 0.0");

        // (e) Stale subjective rendering [STALE] & >50% pool dampening
        const stFresh = emptyHealthState();
        stFresh.subjective_assessments = {
            naming_quality: { score: 90, stale: false },
            error_consistency: { score: 90, stale: false },
        };
        const stStale = emptyHealthState();
        stStale.subjective_assessments = {
            naming_quality: { score: 90, stale: true, stale_reason: "code_changed" },
            error_consistency: { score: 90, stale: true, stale_reason: "code_changed" },
        };
        const freshSnap = computeScoreSnapshot(stFresh);
        const staleSnap = computeScoreSnapshot(stStale);
        assert.equal(staleSnap.stale_subjective_warning, true);
        assert.ok(staleSnap.effective_pool_weight < freshSnap.effective_pool_weight, ">50% stale subjective pool weight must be dampened");
        const staleTxt = formatHealthText({ action: "status", scores: staleSnap, verbose: true });
        assert.ok(staleTxt.includes("[STALE]"), "stale subjective dimensions must render [STALE]");
        assert.ok(staleTxt.includes("STALE"), "stale pool warning must render");

        // (f) Cycles live in file_health (not security), and high-confidence security_traps meaningfully impact strict
        assert.equal(MECHANICAL_DIMENSIONS.security.detectors.includes("file_cycles"), false);
        assert.equal(MECHANICAL_DIMENSIONS.security.detectors.includes("directory_cycles"), false);
        assert.ok(MECHANICAL_DIMENSIONS.file_health.detectors.includes("file_cycles"));
        assert.ok(MECHANICAL_DIMENSIONS.file_health.detectors.includes("directory_cycles"));

        const stSec = emptyHealthState();
        stSec.potentials = {
            security_traps: 200,
            layer_violation: 200,
            monster_functions: 500,
            unused_imports: 20,
            dead_symbols: 500,
            unreferenced_exports: 600,
            orphaned_files: 20,
            facade_modules: 20,
        };
        stSec.issues["security_traps::src/auth.js::secret"] = {
            id: "security_traps::src/auth.js::secret",
            detector: "security_traps",
            category: "security",
            dimension: "security",
            file: "src/auth.js",
            status: "open",
            severity: "high",
            confidence: "high",
        };
        const secSnap = computeScoreSnapshot(stSec);
        assert.ok(secSnap.strict <= 97.5, `high-confidence security_traps must meaningfully penalize strict, got ${secSnap.strict}`);
        assert.equal(secSnap.dimensions.code_quality.potential, 40, "symbol-level detectors must not inflate fileBased median potential");
    });

    it("4. carry-over migration blocks unrelated false_positive inheritance, unifies plan.skipped/deferred_ids, blocks double-resolve, allows explicit wontfix resolve, and prunes old state", () => {
        // (a) Brand-new vulnerability within 15 lines of a dismissed false_positive must NEVER inherit false_positive
        const prevState = emptyHealthState();
        prevState.scan_count = 3;
        const oldId = "security_traps::src/auth.js::hardcoded_token_old";
        prevState.issues[oldId] = {
            id: oldId,
            detector: "security_traps",
            category: "security",
            dimension: "security",
            file: "src/auth.js",
            line: 10,
            span: "L10-L10",
            identifier: "old_test_secret",
            summary: "Hardcoded dummy test token literal at L10.",
            status: "false_positive",
            suppressed: true,
            reason: "Dummy fixture literal used for unit tests",
            first_seen_scan: 1,
            last_seen_scan: 3,
        };
        const newVuln = {
            id: "security_traps::src/auth.js::sql_injection_new",
            detector: "security_traps",
            category: "security",
            dimension: "security",
            file: "src/auth.js",
            line: 14,
            span: "L14-L14",
            identifier: "sql_injection_L14",
            summary: "Potential SQL injection on L14: dynamic interpolation inside a SQL query call.",
            severity: "high",
            confidence: "high",
        };
        const merged = mergeScanIntoState(prevState, [newVuln], { security_traps: 10 }, emptyLivingPlan(), {});
        assert.equal(merged.state.issues[newVuln.id].status, "open", "brand-new SQL injection must NEVER inherit false_positive from unrelated issue 4 lines away");
        assert.equal(merged.state.issues[newVuln.id].suppressed, false);

        // (b) Unified plan.skipped and plan.deferred_ids + resolveIssues already_resolved & explicit wontfix resolve
        const stPlan = emptyHealthState();
        stPlan.scan_count = 2;
        stPlan.issues["a"] = { id: "a", detector: "debug_logs", file: "src/a.js", status: "open", tier: "T1", severity: "low" };
        stPlan.issues["b"] = { id: "b", detector: "debug_logs", file: "src/b.js", status: "wontfix", suppressed: true, tier: "T1", severity: "low" };
        const plan = emptyLivingPlan();

        skipIssues(stPlan, plan, ["a"], { note: "Defer until next sprint" });
        assert.ok(plan.deferred_ids.includes("a"));
        assert.ok(plan.skipped["a"]);
        assert.equal(buildExecutionQueue(stPlan, plan).items.some((i) => i.id === "a"), false, "deferred item excluded from active queue");

        unskipIssues(stPlan, plan, ["a"]);
        assert.equal(plan.deferred_ids.includes("a"), false);
        assert.equal(plan.skipped["a"], undefined);

        demotePlanItemsToBacklog(stPlan, plan, ["a"]);
        assert.ok(plan.deferred_ids.includes("a") && plan.skipped["a"]);
        promotePlanItems(stPlan, plan, ["a"]);
        assert.equal(plan.deferred_ids.includes("a"), false);
        assert.equal(plan.skipped["a"], undefined);

        // Reopen also clears both stores
        skipIssues(stPlan, plan, ["a"], { note: "Defer again" });
        reopenIssues(stPlan, plan, ["a"]);
        assert.equal(plan.deferred_ids.includes("a"), false);
        assert.equal(plan.skipped["a"], undefined);

        // Resolve "a" once -> resolved; second resolve -> already_resolved (no double count!)
        const r1 = resolveIssues(stPlan, plan, ["a"], { note: "Removed log", confirm: true });
        assert.equal(r1.status, "resolved");
        const r2 = resolveIssues(stPlan, plan, ["a"], { note: "Removed again", confirm: true });
        assert.equal(r2.status, "already_resolved");

        // Explicit ID target on `wontfix` item resolves it cleanly!
        const rWontfix = resolveIssues(stPlan, plan, ["b"], { note: "Actually fixed wontfix", confirm: true });
        assert.equal(rWontfix.status, "resolved");
        assert.equal(stPlan.issues["b"].status, "fixed");

        // (c) ignore_integrity denominator & narrative suggestion fix
        const ledger = createSuppressionLedger();
        ledger.record("debug_logs", "src/a.js", 5, "inline");
        const ledSum = ledger.summary(0, 100);
        assert.ok(ledSum.suppressed_pct < 2, `1 inline ignore across 100 checks must be ~1%, got ${ledSum.suppressed_pct}%`);
        const reminders = computeReminders(
            { scan_count: 2, issues: {} },
            {
                strict: 90,
                overall: 90,
                objective: 90,
                verified: 90,
                wontfix_gap: 0,
                wontfix_count: 0,
                ignore_integrity: { ignored_count: 10, suppressed_pct: 25, false_positive_count: 0, false_positive_pct: 0 },
                mechanical_dimensions: {},
                subjective_dimensions: {},
            },
            emptyLivingPlan(),
            {},
            "status",
        );
        const igAction = reminders.find((a) => a.type === "ignore_suppression_high");
        assert.ok(igAction, "high suppression % should emit ignore_suppression_high reminder");
        assert.equal(igAction.command, "plexer health status --verbose", "ignore_suppression_high must suggest status --verbose, not broken show --status wontfix");

        // (d) saveHealthState prunes old verified resolved rows (>20 scans old) & old consumed review sessions
        const tmp = makeTempDir("plexer-overhaul-prune-");
        const ctxDir = join(tmp, "plexer");
        const stPrune = emptyHealthState();
        stPrune.scan_count = 35;
        stPrune.issues["old_fixed"] = { id: "old_fixed", detector: "debug_logs", status: "auto_resolved", verified: true, last_seen_scan: 5 };
        stPrune.issues["recent_fixed"] = { id: "recent_fixed", detector: "debug_logs", status: "fixed", verified: true, last_seen_scan: 30 };
        stPrune.issues["open_now"] = { id: "open_now", detector: "debug_logs", status: "open", last_seen_scan: 35 };
        stPrune.review_sessions = {};
        for (let i = 1; i <= 10; i++) {
            stPrune.review_sessions[`s${i}`] = { consumed: true, created_at: `2026-01-${String(i).padStart(2, "0")}T00:00:00Z` };
        }
        stPrune.review_sessions["active"] = { consumed: false, created_at: "2026-02-01T00:00:00Z" };
        saveHealthState(ctxDir, stPrune);
        const reloaded = loadHealthState(ctxDir);
        assert.equal(reloaded.issues["old_fixed"], undefined, ">20-scan-old verified resolved row must be pruned");
        assert.ok(reloaded.issues["recent_fixed"], "recent resolved row must be retained");
        assert.ok(reloaded.issues["open_now"], "open row must be retained");
        assert.ok(reloaded.review_sessions["active"], "unconsumed review session must be retained");
        assert.ok(Object.keys(reloaded.review_sessions).length <= 6, "consumed review sessions must be capped");
    });

    it("5. --in <dir> does not mutate global state.json, --read-only & no-op next avoid rewriting state.json, show --by-detector works, and review --diff scopes packet files", async () => {
        const repo = makeTempDir("plexer-overhaul-cli-");
        mkdirSync(join(repo, "src", "a"), { recursive: true });
        mkdirSync(join(repo, "src", "b"), { recursive: true });
        writeFileSync(join(repo, "src", "a", "one.js"), 'export function one() {\n    console.log("DEBUG one");\n    return 1;\n}\n', "utf8");
        writeFileSync(join(repo, "src", "b", "two.js"), 'export function two() {\n    console.log("DEBUG two");\n    return 2;\n}\n', "utf8");
        initGitRepo(repo);
        await buildGraph(repo, { force: true });

        const full = health(repo, { action: "scan" });
        assert.equal(full.diff.scan_count, 1);
        const statePath = stateFilePath(join(repo, "plexer"));
        const stateBefore = readFileSync(statePath, "utf8");

        // Scoped --in scan must NOT mutate global state.json
        const scoped = health(repo, { action: "scan", in: "src/a" });
        assert.equal(scoped.scoped, true);
        assert.equal(readFileSync(statePath, "utf8"), stateBefore, "--in <dir> scan must not mutate global state.json");

        // show --by-detector returns structured detector summary
        const byDet = health(repo, { action: "show", byDetector: true });
        assert.equal(byDet.view, "by_detector");
        assert.ok(Array.isArray(byDet.by_detector) && byDet.by_detector.some((r) => r.detector === "debug_logs"));

        // --read-only next and no-op next must not rewrite state.json
        const pastTime = new Date(Date.now() - 10_000);
        utimesSync(statePath, pastTime, pastTime);
        const mtimeBefore = statSync(statePath).mtimeMs;
        health(repo, { action: "next", readOnly: true });
        assert.equal(statSync(statePath).mtimeMs, mtimeBefore, "next --read-only must not rewrite state.json");
        health(repo, { action: "show", byDetector: true, readOnly: true });
        assert.equal(statSync(statePath).mtimeMs, mtimeBefore, "show --read-only must not rewrite state.json");

        // Modify only src/b/two.js and run review --diff
        writeFileSync(join(repo, "src", "b", "two.js"), 'export function two() {\n    console.log("DEBUG modified");\n    return 22;\n}\n', "utf8");
        await buildGraph(repo, { force: true });
        const stLoaded = loadHealthState(join(repo, "plexer"));
        const prep = prepareReview(
            join(repo, "plexer"),
            {
                nodes: [
                    { id: "src/a/one.js", kind: "file", path: "src/a/one.js", lineCount: 4 },
                    { id: "src/b/two.js", kind: "file", path: "src/b/two.js", lineCount: 4 },
                ],
                edges: [],
            },
            stLoaded,
            new Map([["src/a/one.js", "production"], ["src/b/two.js", "production"]]),
            fileReader(repo),
            { diff: true, rootDir: repo },
        );
        assert.ok(prep.diff_scope, "review --diff must populate diff_scope");
        assert.ok(prep.diff_scope.matched_scored_files.includes("src/b/two.js"), "diff_scope must include modified file");
        assert.equal(prep.diff_scope.matched_scored_files.includes("src/a/one.js"), false, "diff_scope must exclude unmodified file");
    });
});

describe("plexer-health overhaul — 6th mechanical dimension (repo_integrity) & cross-artifact edges", () => {
    it("6. consumes artifact edges (doc_link, manifest_link, workflow_link, asset_link), excludes artifact nodes from dead/orphan checks, and runs standalone fallbacks", () => {
        const repo = makeTempDir("plexer-overhaul-integrity-");
        mkdirSync(join(repo, "src"), { recursive: true });
        mkdirSync(join(repo, "scripts"), { recursive: true });
        mkdirSync(join(repo, "docs"), { recursive: true });

        writeFileSync(
            join(repo, "package.json"),
            JSON.stringify({
                name: "demo-integrity",
                main: "src/index.js",
                bin: { demo: "scripts/wired.js" },
                scripts: { build: "node scripts/wired.js" },
                dependencies: {
                    "used-pkg": "^1.0.0",
                    "unused-pkg": "^2.0.0",
                },
            }, null, 2),
            "utf8",
        );
        writeFileSync(
            join(repo, "src", "index.js"),
            [
                'import used from "used-pkg";',
                'import phantom from "phantom-missing-pkg";',
                "export async function run() {",
                '    try { await import("optional-runtime-pkg"); } catch { return used(phantom); }',
                "}",
            ].join("\n"),
            "utf8",
        );
        writeFileSync(join(repo, "scripts", "wired.js"), "console.log('ok');\n", "utf8");
        writeFileSync(join(repo, "scripts", "orphan-helper.js"), "console.log('orphan');\n", "utf8");
        writeFileSync(
            join(repo, "docs", "guide.md"),
            [
                "# Guide",
                "See [missing doc](./does-not-exist.md) and `src/index.js:L999`.",
            ].join("\n"),
            "utf8",
        );

        // Build graph containing both code nodes AND cross-artifact nodes/edges
        const graph = {
            nodes: [
                { id: "src/index.js", kind: "file", path: "src/index.js", lineCount: 5 },
                { id: "src/chrome.js", kind: "file", path: "src/chrome.js", lineCount: 3 },
                { id: "scripts/wired.js", kind: "file", path: "scripts/wired.js", lineCount: 1 },
                { id: "scripts/orphan-helper.js", kind: "file", path: "scripts/orphan-helper.js", lineCount: 1 },
                { id: "README.md", kind: "doc", path: "README.md", artifact: true },
                { id: "hooks.json", kind: "manifest", path: "hooks.json", artifact: true },
                { id: "Base.astro", kind: "asset", path: "Base.astro", artifact: true },
            ],
            edges: [
                {
                    source: "README.md",
                    target: "docs/missing.md",
                    relation: "doc_link",
                    sites: [12],
                    meta: { rawRef: "./docs/missing.md", refKind: "md_link", broken: true, reason: "target_missing" },
                },
                {
                    source: "hooks.json",
                    target: "bin/missing-hook.sh",
                    relation: "manifest_link",
                    sites: [4],
                    meta: { rawRef: "bin/missing-hook.sh", refKind: "hook_cmd", broken: true, reason: "target_missing" },
                },
                {
                    source: "Base.astro",
                    target: "src/chrome.js",
                    relation: "asset_link",
                    sites: [7],
                    meta: { rawRef: "/chrome.js", refKind: "script_src", broken: false },
                },
            ],
        };
        writeFileSync(join(repo, "src", "chrome.js"), "export function initChrome() { return true; }\n", "utf8");
        const zoneMap = new Map([
            ["src/index.js", "production"],
            ["src/chrome.js", "production"],
            ["scripts/wired.js", "script"],
            ["scripts/orphan-helper.js", "script"],
        ]);
        const ignoreRules = loadIgnoreRules(repo, []);
        const readLines = fileReader(repo);
        const res = runGraphChecks(graph, readLines, zoneMap, ignoreRules, makeAllCategories(), {}, { rootDir: repo });

        // Artifact edges emitted doc_drift & manifest_drift under repo_integrity
        assert.ok(res.issues.some((i) => i.detector === "doc_drift" && i.dimension === "repo_integrity"), "must emit doc_drift from broken doc_link edge");
        assert.ok(res.issues.some((i) => i.detector === "manifest_drift" && i.dimension === "repo_integrity"), "must emit manifest_drift from broken manifest_link edge");

        // Non-broken asset_link exempts src/chrome.js from orphaned_files; artifact nodes themselves are never orphans
        assert.equal(res.issues.some((i) => i.detector === "orphaned_files" && i.file === "src/chrome.js"), false, "live asset_link must exempt target from orphaned_files");
        assert.equal(res.issues.some((i) => i.detector === "orphaned_files" && i.file === "README.md"), false, "artifact nodes must never be flagged as orphaned_files");

        // dependency_health detects unused-pkg & phantom-missing-pkg, skips try-guarded optional-runtime-pkg
        assert.ok(res.issues.some((i) => i.detector === "dependency_health" && i.identifier === "unused-pkg"));
        assert.ok(res.issues.some((i) => i.detector === "dependency_health" && i.identifier === "phantom-missing-pkg"));
        assert.equal(res.issues.some((i) => i.detector === "dependency_health" && i.identifier === "optional-runtime-pkg"), false, "try-guarded optional dynamic import must not be flagged as phantom dep");

        // orphan_scripts flags scripts/orphan-helper.js but NOT scripts/wired.js
        assert.ok(res.issues.some((i) => i.detector === "orphan_scripts" && i.file === "scripts/orphan-helper.js"));
        assert.equal(res.issues.some((i) => i.detector === "orphan_scripts" && i.file === "scripts/wired.js"), false);

        // Standalone doc_drift fallback (graph without doc_link edges) catches broken md link & :L999 span
        const ctxMinimal = buildGraphCheckTopology({
            nodes: [{ id: "src/index.js", kind: "file", path: "src/index.js", lineCount: 5 }],
            edges: [],
        });
        const standalone = runRepoIntegrityChecks(ctxMinimal, readLines, zoneMap, ignoreRules, { rootDir: repo });
        assert.ok(standalone.issues.some((i) => i.detector === "doc_drift" && i.identifier === "./does-not-exist.md"));
        assert.ok(standalone.issues.some((i) => i.detector === "doc_drift" && i.identifier === "src/index.js:L999"));

        // loadPackageEntrypoints must NOT generate junk tokens like `node.luau`, `command.ts`, `agy-pre-tool.js`
        writeFileSync(
            join(repo, "hooks.json"),
            JSON.stringify({ hooks: [{ command: "node scripts/wired.js --flag agy-pre-tool" }] }),
            "utf8",
        );
        const entries = loadPackageEntrypoints(repo);
        assert.equal(entries.has("node.luau"), false);
        assert.equal(entries.has("command.ts"), false);
        assert.equal(entries.has("agy-pre-tool.js"), false);
        assert.ok(entries.has("scripts/wired.js"));
    });
});

describe("plexer-health overhaul — detector precision & cross-language coverage", () => {
    it("7. fixes enum_bypasses, silent_catches (JS/TS/Py/Go/Rust), hollow_tests, and unused_imports (Luau/Go/Rust/TS/Py)", () => {
        const files = {
            // enum_bypasses: receiver preserved, https:// unmangled, CLI/TS union skipped
            "src/a.js": 'export function f1(order, req) { const u = "https://example.com"; if (order.stage === "draft" || order.stage === "pending") return u; return req.stage === "init"; }\n',
            "src/b.js": 'export function f2(order, req) { if (order.stage === "draft" || order.stage === "paid" || order.stage === "shipped") return 1; return req.stage === "done"; }\n',
            "src/c.js": 'export function f3(order) { if (order.stage === "paid" || order.stage === "cancelled") return 0; return 1; }\n',
            "src/union.ts": 'type Mode = "alpha" | "beta" | "gamma" | "delta";\nexport function check(m: { mode: Mode }) { return m.mode === "alpha" || m.mode === "beta" || m.mode === "gamma" || m.mode === "delta"; }\n',
            // silent_catches across JS, Python, Go, Rust
            "src/catches.js": [
                "export async function run(p) {",
                "    try { await p; } catch {",
                "        // ignore",
                "    }",
                "    p.catch(() => {});",
                "    const ok = await p.catch(() => null);",
                "    return ok;",
                "}",
            ].join("\n"),
            "src/catches.py": [
                "def run():",
                "    try:",
                "        work()",
                "    except Exception:",
                "        # swallow it",
                "        pass",
            ].join("\n"),
            "src/catches.go": [
                "package main",
                "func run() {",
                "    _ = os.Remove(path)",
                "    if err != nil {}",
                "}",
            ].join("\n"),
            "src/catches.rs": [
                "fn run() {",
                "    let _ = fs::remove_file(path);",
                "    match res { Ok(v) => v, Err(_) => {} }",
                "}",
            ].join("\n"),
            // unused_imports across Luau nested parens, Go /v2, Rust trait, TS import type & Default + named, Python
            "src/mods.luau": [
                'local UsedMod = require(script.Parent:WaitForChild("UsedMod"))',
                'local DeadMod = require(script.Parent:WaitForChild("DeadMod"))',
                "return UsedMod.run()",
            ].join("\n"),
            "src/ver.go": [
                "package main",
                'import "github.com/org/pkg/v2"',
                'import "github.com/org/dead/v3"',
                "func main() { pkg.Run() }",
            ].join("\n"),
            "src/traits.rs": [
                "use std::io::Write;",
                "use std::collections::BTreeSet;",
                "fn main() { let _ = buf.write_all(b\"hi\"); }",
            ].join("\n"),
            "src/types.ts": [
                'import type { DeadType, UsedType } from "./defs";',
                'import DefaultOk, { deadNamed } from "./lib";',
                "export const v: UsedType = DefaultOk;",
            ].join("\n"),
            "src/imports.py": [
                "import os",
                "import json as j",
                "from math import sqrt as s, floor as f",
                "def calc(x): return s(x)",
            ].join("\n"),
            // hollow_tests: comments/imports/strings mentioning expect must not fool it
            "test/hollow.test.js": [
                'import { expect } from "vitest";',
                'it("should assert and expect valid results", () => {',
                "    // expect(true).toBe(true)",
                "    const x = 1 + 1;",
                "    return x;",
                "});",
            ].join("\n"),
        };

        const graph = makeSimpleGraph(files);
        const zoneMap = new Map(Object.keys(files).map((f) => [f, f.startsWith("test/") ? "test" : "production"]));
        const ignoreRules = { isIgnored: () => false };
        const readLines = makeMemoryReader(files);

        const srcRes = runSourceChecks(graph, readLines, zoneMap, ignoreRules, makeAllCategories(), null, null, {});
        const grpRes = runGraphChecks(graph, readLines, zoneMap, ignoreRules, makeAllCategories(), {}, {});

        // enum_bypasses: flags `order.stage` (4 values across 3 files), NOT `req.stage` (only 2 values), NOT TS discriminated union
        const enumIssues = srcRes.issues.filter((i) => i.detector === "enum_bypasses");
        assert.ok(enumIssues.some((i) => i.identifier === "order.stage"), "must preserve receiver and flag order.stage");
        assert.equal(enumIssues.some((i) => i.identifier === "req.stage"), false, "distinct receiver req.stage must not merge with order.stage");
        assert.equal(enumIssues.some((i) => i.file === "src/union.ts"), false, "TS discriminated union must be skipped");

        // silent_catches: catches JS comment-only + .catch(() => {}) (NOT .catch(() => null)), Py, Go, Rust
        const catchIssues = srcRes.issues.filter((i) => i.detector === "silent_catches");
        assert.equal(catchIssues.filter((i) => i.file === "src/catches.js").length, 2, "JS must catch comment-only catch + .catch(() => {}) and skip .catch(() => null)");
        assert.ok(catchIssues.some((i) => i.file === "src/catches.py"), "Python comment-before-pass must be caught");
        assert.ok(catchIssues.filter((i) => i.file === "src/catches.go").length >= 2, "Go `_ =` and empty `if err != nil {}` must be caught");
        assert.ok(catchIssues.filter((i) => i.file === "src/catches.rs").length >= 2, "Rust `let _ =` and `Err(_) => {}` must be caught");

        // unused_imports across all 5 languages
        const unused = srcRes.issues.filter((i) => i.detector === "unused_imports");
        assert.ok(unused.some((i) => i.file === "src/mods.luau" && i.identifier === "DeadMod"));
        assert.equal(unused.some((i) => i.file === "src/mods.luau" && i.identifier === "UsedMod"), false);
        assert.ok(unused.some((i) => i.file === "src/ver.go" && i.identifier === "dead"));
        assert.equal(unused.some((i) => i.file === "src/ver.go" && i.identifier === "pkg"), false, "Go /v2 suffix must derive package name `pkg`");
        assert.equal(unused.some((i) => i.file === "src/traits.rs" && i.identifier === "Write"), false, "Rust trait import Write must not false-positive");
        assert.ok(unused.some((i) => i.file === "src/traits.rs" && i.identifier === "BTreeSet"));
        assert.ok(unused.some((i) => i.file === "src/types.ts" && i.identifier === "DeadType"));
        assert.ok(unused.some((i) => i.file === "src/types.ts" && i.identifier === "deadNamed"));
        assert.ok(unused.some((i) => i.file === "src/imports.py" && i.identifier === "os"));
        assert.ok(unused.some((i) => i.file === "src/imports.py" && i.identifier === "j"));
        assert.ok(unused.some((i) => i.file === "src/imports.py" && i.identifier === "f"));
        assert.equal(unused.some((i) => i.file === "src/imports.py" && i.identifier === "s"), false);

        // hollow_tests: import/comment/string must not fool it
        assert.ok(grpRes.issues.some((i) => i.detector === "hollow_tests" && i.file === "test/hollow.test.js"));
    });

    it("8. fixes roblox_security, security_traps, layer_violation (Roblox-only), cycles order, monster_functions (Py/Luau), package_census, deceptive_queries, unreferenced_exports, and duplicates", () => {
        const files = {
            // roblox_security: named handler, t.price doesn't suppress, getfenv, DataStore outside pcall
            "src/Server/Shop.server.luau": [
                "local DataStoreService = game:GetService('DataStoreService')",
                "local store = DataStoreService:GetDataStore('Coins')",
                "local function onBuy(player, t)",
                "    local itemType = t.price",
                "    store:SetAsync(player.UserId, itemType)",
                "    getfenv(0)",
                "end",
                "BuyRemote.OnServerEvent:Connect(onBuy)",
                "delay(1, function() end)",
            ].join("\n"),
            // security_traps: SQLi, execSync injection, TLS disabled, unsafe yaml/pickle, JWT/GCP — plus safe db.exec/regex.exec/placeholder SQL
            "src/vuln.js": [
                'import { execSync } from "node:child_process";',
                "export function bad(db, req) {",
                "    db.query(`SELECT * FROM users WHERE id = ${req.params.id}`);",
                "    execSync(`ls ${req.query.dir}`);",
                "    const tls = { rejectUnauthorized: false };",
                '    const gcp = "AIzaSyD-1234567890abcdefghijklmnopqrsTU";',
                "    return [tls, gcp];",
                "}",
            ].join("\n"),
            "src/safe.js": [
                "export function ok(db, raw, cols, placeholders) {",
                "    const m = new RegExp(`^${cols}$`).exec(raw);",
                "    db.exec(`PRAGMA wal_checkpoint(TRUNCATE)`);",
                "    db.prepare(`SELECT ${cols} FROM t WHERE id IN (${placeholders})`).all();",
                "    return m;",
                "}",
            ].join("\n"),
            "src/vuln.py": [
                "import subprocess, yaml, pickle, requests",
                "def bad(cmd, blob, url):",
                "    subprocess.run(cmd, shell=True, timeout=5)",
                "    yaml.load(blob)",
                "    pickle.loads(blob)",
                "    requests.get(url, verify=False)",
            ].join("\n"),
            // unreferenced_exports: 0-importer file with common name `format` + dead exported class
            "src/dead-exp.js": [
                "export function format(x) { return String(x); }",
                "export class UnusedWidget { render() { return 1; } }",
            ].join("\n"),
            "src/other.js": [
                "export function useOther() { const format = (v) => v; return format(1); }",
            ].join("\n"),
            // deceptive_queries: pure local accumulator helper exempt
            "src/acc.js": [
                "export function getTotal(items) {",
                "    const out = [];",
                "    for (const x of items) out.push(x);",
                "    return out.length;",
                "}",
            ].join("\n"),
            // monster_functions: Python elif chain shouldn't accumulate false nesting
            "src/py_elif.py": [
                "def classify(x):",
                "    if x == 1:",
                "        return 'a'",
                "    elif x == 2:",
                "        return 'b'",
                "    elif x == 3:",
                "        return 'c'",
                "    elif x == 4:",
                "        return 'd'",
                "    elif x == 5:",
                "        return 'e'",
                "    else:",
                "        return 'z'",
            ].join("\n"),
            // duplicates: outer globals shouldn't be alpha-renamed as locals in JS
            "src/dup1.js": [
                "export function saveUser(a) {",
                "    const x = normalizeInput(a);",
                "    if (!x) return null;",
                "    const y = validateUser(x);",
                "    if (!y) return null;",
                "    USER_DB.insert(y);",
                "    USER_CACHE.set(y.id, y);",
                "    return y;",
                "}",
            ].join("\n"),
            "src/dup2.js": [
                "export function saveOrder(b) {",
                "    const x = normalizeInput(b);",
                "    if (!x) return null;",
                "    const y = validateOrder(x);",
                "    if (!y) return null;",
                "    ORDER_DB.insert(y);",
                "    ORDER_CACHE.set(y.id, y);",
                "    return y;",
                "}",
            ].join("\n"),
        };

        const extraNodes = [
            { id: "src/dead-exp.js::format", kind: "function", path: "src/dead-exp.js", name: "format", span: "L1-L1", exported: true },
            { id: "src/dead-exp.js::UnusedWidget", kind: "class", path: "src/dead-exp.js", name: "UnusedWidget", span: "L2-L2", exported: true },
            { id: "src/acc.js::getTotal", kind: "function", path: "src/acc.js", name: "getTotal", span: "L1-L5", exported: true },
            { id: "src/py_elif.py::classify", kind: "function", path: "src/py_elif.py", name: "classify", span: "L1-L13", exported: true },
            { id: "src/dup1.js::saveUser", kind: "function", path: "src/dup1.js", name: "saveUser", span: "L1-L9", exported: true },
            { id: "src/dup2.js::saveOrder", kind: "function", path: "src/dup2.js", name: "saveOrder", span: "L1-L9", exported: true },
        ];
        const graph = makeSimpleGraph(files, extraNodes);
        const zoneMap = new Map(Object.keys(files).map((f) => [f, "production"]));
        const ignoreRules = { isIgnored: () => false };
        const readLines = makeMemoryReader(files);

        const srcRes = runSourceChecks(graph, readLines, zoneMap, ignoreRules, makeAllCategories(), null, null, {});
        const grpRes = runGraphChecks(graph, readLines, zoneMap, ignoreRules, makeAllCategories(), {}, {});
        const dupRes = detectDuplicates(graph, readLines, zoneMap, ignoreRules);

        // roblox_security checks
        const rbxSec = srcRes.issues.filter((i) => i.detector === "roblox_security");
        assert.ok(rbxSec.some((i) => i.identifier === "remote_handler_onBuy" && i.summary.includes("onBuy")), "named OnServerEvent:Connect(onBuy) must be caught even with t.price nearby");
        assert.ok(rbxSec.some((i) => i.summary.includes("getfenv")), "getfenv must be flagged");
        assert.ok(rbxSec.some((i) => i.summary.includes("DataStore") || i.summary.includes("SetAsync")), "DataStore SetAsync outside pcall must be flagged");

        // security_traps catches real JS/Py vulns and emits 0 FPs on src/safe.js
        const secTraps = srcRes.issues.filter((i) => i.detector === "security_traps");
        assert.ok(secTraps.some((i) => i.file === "src/vuln.js" && i.summary.includes("SQL")));
        assert.ok(secTraps.some((i) => i.file === "src/vuln.js" && i.summary.includes("Shell")));
        assert.ok(secTraps.some((i) => i.file === "src/vuln.js" && i.summary.includes("TLS")));
        assert.ok(secTraps.some((i) => i.file === "src/vuln.js" && /secret|credential|key/i.test(i.summary)));
        assert.ok(secTraps.some((i) => i.file === "src/vuln.py" && i.summary.includes("shell=True")));
        assert.ok(secTraps.some((i) => i.file === "src/vuln.py" && i.summary.includes("yaml.load")));
        assert.ok(secTraps.some((i) => i.file === "src/vuln.py" && i.summary.includes("pickle")));
        assert.ok(secTraps.some((i) => i.file === "src/vuln.py" && i.summary.includes("TLS")));
        assert.equal(secTraps.filter((i) => i.file === "src/safe.js").length, 0, "safe db.exec / RegExp.exec / placeholder SQL must have 0 security_traps FPs");

        // unreferenced_exports catches 0-importer `format` & exported class `UnusedWidget`
        const unref = grpRes.issues.filter((i) => i.detector === "unreferenced_exports");
        assert.ok(unref.some((i) => i.file === "src/dead-exp.js" && i.identifier === "format"), "0-importer file must not hide dead export `format` via bare global token");
        assert.ok(unref.some((i) => i.file === "src/dead-exp.js" && i.identifier === "UnusedWidget"), "dead exported class must be caught");

        // deceptive_queries exempts pure local accumulator
        assert.equal(grpRes.issues.some((i) => i.detector === "deceptive_queries" && i.file === "src/acc.js"), false);

        // monster_functions: Python elif chain is shallow
        assert.equal(grpRes.issues.some((i) => i.detector === "monster_functions" && i.file === "src/py_elif.py"), false);

        // duplicates: distinct outer/global databases (`USER_DB` vs `ORDER_DB`) keep vocabulary distinct
        assert.equal(dupRes.issues.length, 0, "functions operating on distinct outer globals must not collapse into false duplicate");

        // layer_violation: non-Roblox JS repo with server/ & client/ must NEVER emit "Roblox DataModel boundary violation"
        const nonRobloxGraph = {
            nodes: [
                { id: "src/server/a.js", kind: "file", path: "src/server/a.js", lineCount: 2 },
                { id: "src/client/b.js", kind: "file", path: "src/client/b.js", lineCount: 2 },
            ],
            edges: [{ source: "src/server/a.js", target: "src/client/b.js", relation: "imports" }],
        };
        const nonRbxZones = new Map([["src/server/a.js", "production"], ["src/client/b.js", "production"]]);
        const nonRbxRes = runGraphChecks(nonRobloxGraph, makeMemoryReader({ "src/server/a.js": "import '../client/b.js';", "src/client/b.js": "export const b = 1;" }), nonRbxZones, ignoreRules, makeAllCategories(), {}, {});
        assert.equal(
            nonRbxRes.issues.some((i) => i.detector === "layer_violation" && i.summary.includes("Roblox")),
            false,
            "non-Roblox JS repo must not emit Roblox DataModel boundary violation",
        );

        // reconstructDirectedCycle returns actual directed edge order (a -> c -> b -> a, NOT alphabetical a -> b -> c)
        const cycAdj = new Map([
            ["a.js", ["c.js"]],
            ["c.js", ["b.js"]],
            ["b.js", ["a.js"]],
        ]);
        const orderedCycle = reconstructDirectedCycle(["a.js", "b.js", "c.js"], cycAdj);
        assert.deepEqual(orderedCycle, ["a.js", "c.js", "b.js"], "cycle reconstruction must follow actual directed edges");
    });
});

describe("plexer-health overhaul — autofix/move discipline & treemap/sidecar polish", () => {
    it("9. autofix respects inline & category .plexerignore, fixes delay(), reports skipped_opt_in_fixers, and move rewrites ./ barrel cleanly", async () => {
        const repo = makeTempDir("plexer-overhaul-autofix-");
        mkdirSync(join(repo, "src"), { recursive: true });
        writeFileSync(join(repo, ".plexerignore"), "slop:src/ignored-slop.js\n", "utf8");
        writeFileSync(
            join(repo, "src", "ignored-slop.js"),
            'export function keep() {\n    console.log("DEBUG kept by category ignore");\n    return 1;\n}\n',
            "utf8",
        );
        writeFileSync(
            join(repo, "src", "inline.js"),
            [
                "export function run() {",
                '    console.log("DEBUG inline ignored"); // plexer-ignore: debug_logs',
                '    console.log("DEBUG real");',
                "    return 1;",
                "}",
            ].join("\n"),
            "utf8",
        );
        writeFileSync(
            join(repo, "src", "sched.luau"),
            "local function go()\n    delay(0.5, function() end)\nend\nreturn go\n",
            "utf8",
        );
        writeFileSync(join(repo, "src", "index.js"), "export const barrelVal = 42;\n", "utf8");
        writeFileSync(join(repo, "src", "consumer.js"), 'import { barrelVal } from "./";\nexport const out = barrelVal;\n', "utf8");
        initGitRepo(repo);
        await buildGraph(repo, { force: true });

        const fixRes = await healthAsync(repo, { action: "autofix", fixer: "all", dryRun: false });
        assert.ok(Array.isArray(fixRes.skipped_opt_in_fixers) && fixRes.skipped_opt_in_fixers.length > 0, "autofix all must report skipped_opt_in_fixers");
        assert.ok(readFileSync(join(repo, "src", "ignored-slop.js"), "utf8").includes("DEBUG kept"), "category-scoped .plexerignore must protect file from debug-logs fixer");
        const inlineAfter = readFileSync(join(repo, "src", "inline.js"), "utf8");
        assert.ok(inlineAfter.includes("DEBUG inline ignored"), "inline plexer-ignore must protect line from autofix");
        assert.equal(inlineAfter.includes("DEBUG real"), false, "non-ignored DEBUG line must be removed");
        assert.ok(readFileSync(join(repo, "src", "sched.luau"), "utf8").includes("task.delay(0.5"), "luau-task-scheduler must rewrite delay() to task.delay()");

        // Move src/index.js -> src/core/index.js and verify `"./"` barrel import is rewritten
        const moveRes = await healthAsync(repo, { action: "move", src: "src/index.js", dst: "src/core/index.js", dryRun: false });
        assert.equal(moveRes.to, "src/core/index.js");
        const consumerAfter = readFileSync(join(repo, "src", "consumer.js"), "utf8");
        assert.ok(consumerAfter.includes("./core"), `expected ./ barrel import to rewrite to ./core, got:\n${consumerAfter}`);
    });

    it("10. treemap & sidecar handle scan_count===0 unscanned state cleanly and recompute directory metrics under filters", async () => {
        const repo = makeTempDir("plexer-overhaul-treemap-");
        mkdirSync(join(repo, "src"), { recursive: true });
        writeFileSync(join(repo, "src", "app.js"), "export function app() { return 1; }\n", "utf8");
        initGitRepo(repo);
        await buildGraph(repo, { force: true });

        // Before any health scan (`scan_count === 0`): treemap data & HTML must NOT fake Strict 100%
        const unscannedData = renderHealthTreemapData(repo, join(repo, "plexer"));
        assert.equal(unscannedData.meta.scanned, false);
        assert.equal(unscannedData.meta.scan_count, 0);
        assert.equal(unscannedData.scores.scanned, false);

        const unscannedHtml = generateHealthTreemapHtml(
            join(repo, "plexer"),
            { nodes: [{ id: "src/app.js", kind: "file", path: "src/app.js", lineCount: 1 }], edges: [] },
            emptyHealthState(),
            new Map([["src/app.js", "production"]]),
            fileReader(repo),
            { rootDir: repo, write: false },
        );
        assert.equal(unscannedHtml.scanned, false);
        assert.ok(unscannedHtml.html.includes("plexer health scan"), "unscanned standalone treemap HTML must direct user to run plexer health scan");
        assert.equal(unscannedHtml.html.includes("Strict: <strong>100%</strong>"), false, "unscanned HTML must not show fake Strict 100%");
        assert.ok(unscannedHtml.html.includes("const denom = node.kind === \"dir\""), "standalone viz.js must normalize directory color by file_count");

        // After a real scan, buildVizHealthPayload & buildCompactTreemapData expose scanned: true and wontfix_gap
        health(repo, { action: "scan" });
        const scannedHealth = buildVizHealthPayload(join(repo, "plexer"));
        assert.equal(scannedHealth.scanned, true);
        assert.equal(typeof scannedHealth.scores.wontfix_gap, "number");

        const scannedData = buildCompactTreemapData(
            join(repo, "plexer"),
            { nodes: [{ id: "src/app.js", kind: "file", path: "src/app.js", lineCount: 1 }], edges: [] },
            loadHealthState(join(repo, "plexer")),
            new Map([["src/app.js", "production"]]),
            fileReader(repo),
            { rootDir: repo },
        );
        assert.equal(scannedData.meta.scanned, true);
        assert.equal(typeof scannedData.scores.wontfix_gap, "number");

        // Verify src/viewer/treemap.js `buildFilteredTreemapView` recomputes directory aggregates dynamically
        const tmSrc = readFileSync(new URL("../src/viewer/treemap.js", import.meta.url), "utf8")
            .replace(/^\s*import\s+[\s\S]*?from\s+["']\.\/[^"']+["'];?\s*$/gm, "")
            .replace(/^\s*export\s+(?=(?:async\s+)?function\b|const\b|let\b|var\b)/gm, "");
        const ctx = vm.createContext({
            el: {},
            state: { activeTab: "treemap", fileSymbols: new Map() },
            sidecarState: {},
            escapeHtml: (s) => String(s),
            apiFetch: async () => null,
            Map, Set, Array, Object, Number, String, Boolean, Math, Int32Array,
        });
        vm.runInContext(`${tmSrc}\nglobalThis.__tm = { buildFilteredTreemapView, collectTreemapIssueFacets };`, ctx);

        const sampleTree = {
            name: ".",
            path: ".",
            kind: "dir",
            loc: 500,
            file_count: 2,
            open_issues: 3,
            fan_in: 5,
            fan_out: 4,
            total_churn: 10,
            children: [
                {
                    name: "src",
                    path: "src",
                    kind: "dir",
                    loc: 500,
                    file_count: 2,
                    open_issues: 3,
                    fan_in: 5,
                    fan_out: 4,
                    total_churn: 10,
                    children: [
                        {
                            name: "a.js",
                            path: "src/a.js",
                            kind: "file",
                            zone: "production",
                            loc: 100,
                            file_count: 1,
                            open_issues: 2,
                            fan_in: 1,
                            fan_out: 1,
                            total_churn: 2,
                            issues: [
                                { id: "1", detector: "debug_logs", tier: "T1", span: "L2-L2", summary: "debug" },
                                { id: "2", detector: "silent_catches", tier: "T3", span: "L5-L5", summary: "empty catch" },
                            ],
                        },
                        {
                            name: "b.test.js",
                            path: "src/b.test.js",
                            kind: "file",
                            zone: "test",
                            loc: 400,
                            file_count: 1,
                            open_issues: 1,
                            fan_in: 4,
                            fan_out: 3,
                            total_churn: 8,
                            issues: [
                                { id: "3", detector: "hollow_tests", tier: "T2", span: "L1-L5", summary: "hollow" },
                            ],
                        },
                    ],
                },
            ],
        };

        const facets = ctx.__tm.collectTreemapIssueFacets(sampleTree);
        assert.equal(facets.detectors.length, 3);
        assert.deepEqual([...facets.tiers], ["T1", "T2", "T3"]);

        const filteredByDet = ctx.__tm.buildFilteredTreemapView(sampleTree, {
            zone: "all",
            detector: "debug_logs",
            tier: "all",
            query: "",
        });
        assert.equal(filteredByDet.loc, 100, "filtered root LOC must recompute to surviving file LOC");
        assert.equal(filteredByDet.file_count, 1, "filtered root file_count must recompute to 1");
        assert.equal(filteredByDet.open_issues, 1, "filtered root open_issues must recompute to matching detector count");
        assert.equal(filteredByDet.children[0].loc, 100, "filtered directory LOC must recompute");
        assert.equal(filteredByDet.children[0].open_issues, 1, "filtered directory open_issues must recompute");
        assert.equal(filteredByDet.children[0].fan_in, 1);
        assert.equal(filteredByDet.children[0].total_churn, 2);
    });
});
