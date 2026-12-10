#!/usr/bin/env node
/**
 * Deterministic Polyglot Codebase Health Evaluation Suite (`bench/health-eval.js`).
 *
 * Generates two isolated synthetic polyglot repositories (JS, TS, Python, Luau):
 *   1. Sloppy repository with planted ground-truth defects across ALL 5 health dimensions:
 *      - architecture:      multi-directory circular dependency (`dep_cycle`)
 *      - dead_code:         `dead_export`, `over_exported`, `unused_import`, `unused_local`
 *      - duplication:       normalized AST structural clones (`ast_clone`)
 *      - slop_correctness:  `empty_catch`, `identical_branches`, `unreachable_code`,
 *                           `placeholder_stub`, `debug_log`, `commented_code`
 *      - integrity_tests:   `broken_link` (README.md), `phantom_dep` (unlisted npm import)
 *   2. Clean-code control repository with acyclic architecture, valid links, full test
 *      coverage, and zero planted defects to verify low false-positive rate.
 *
 * Measures & gates:
 *   - Precision >= 90%, Recall >= 90% on planted ground-truth traps
 *   - Sloppy repo Objective Score < 55/100
 *   - Clean control repo Objective Score >= 92/100 and FP count <= 1 (FPR <= 5%)
 *   - `plexer health check` 1-file diff latency <= 150ms
 *   - `plexer health fix --apply` improves Objective Score with 0 Tree-sitter syntax regressions
 *
 * Usage:
 *   node bench/health-eval.js [--gate] [--json] [--help]
 */
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { buildGraph } from "../src/graph/build.js";
import { inspectSyntaxErrorsSync, warmAstGuardGrammars } from "../src/graph/ast-guard.js";
import { ensureFreshGraph } from "../src/graph/refresh.js";
import { contextDirFor } from "../src/context/node-file.js";
import { closeSqliteStores } from "../src/storage/sqlite-store.js";
import { warmHealthGrammars } from "../src/health/ast-slop.js";
import { runHealthCheck, runHealthFix, runHealthScan } from "../src/health/index.js";

export const DEFAULT_THRESHOLDS = Object.freeze({
    minPrecision: 0.90,
    minRecall: 0.90,
    maxSloppyScore: 55,
    minCleanScore: 92,
    maxCleanFpCount: 1,
    maxCleanFpr: 0.05,
    maxDiffCheckMs: 150,
});

function writeFiles(root, files) {
    for (const [rel, content] of Object.entries(files)) {
        const abs = join(root, rel);
        mkdirSync(join(abs, ".."), { recursive: true });
        writeFileSync(abs, content, "utf8");
    }
}

function initGitRepo(root) {
    execFileSync("git", ["init", "-q"], { cwd: root });
    execFileSync("git", ["config", "user.email", "health-eval@plexer.invalid"], { cwd: root });
    execFileSync("git", ["config", "user.name", "Health Eval"], { cwd: root });
    execFileSync("git", ["add", "-A"], { cwd: root });
    execFileSync("git", ["-c", "commit.gpgsign=false", "commit", "-qm", "initial", "--no-verify"], { cwd: root });
}

/**
 * Generate the sloppy polyglot corpus and its exact ground-truth trap manifest.
 */
function buildSloppyCorpus(root) {
    const files = {
        "package.json": JSON.stringify(
            {
                name: "eval-sloppy-polyglot",
                version: "1.0.0",
                type: "module",
                main: "src/index.js",
                scripts: { test: "node test/core.test.js" },
                dependencies: {},
            },
            null,
            2,
        ) + "\n",

        // Dimension 5 (integrity_tests): broken_link in README.md (3 distinct broken links)
        "README.md": [
            "# Sloppy Polyglot Fixture",
            "",
            "Entry point: [Entry](src/index.js)",
            "Missing architecture doc: [Architecture](src/missing/architecture-guide.js)",
            "Missing pipeline spec: [Pipeline](docs/nonexistent-pipeline.md)",
            "Missing runbook: [Runbook](docs/missing-runbook.md)",
            "",
        ].join("\n"),

        // Entrypoint connecting all active production modules so none are flagged as dead_module
        "src/index.js": [
            'import { computeInvoice } from "./billing/invoice.js";',
            'import { processOrder, resolveStatus, fallbackCalc, swallowErrorLog, maskFailureNull, tautologyCheck } from "./service/processor.js";',
            'import { normalizeCustomerRecord, scoreCustomerRisk } from "./transforms/normalizeAlpha.js";',
            'import { sanitizeAccountPayload, evaluateAccountRisk } from "./transforms/normalizeBeta.js";',
            'import { trackTelemetry, duplicateTelemetryCheck } from "./analytics/metrics.ts";',
            "",
            "export function runPipeline(order, rawRecord) {",
            "    const invoice = computeInvoice(order.subtotal);",
            "    const processed = processOrder(order);",
            "    const status = resolveStatus(order.flag);",
            "    const calc = fallbackCalc(order.subtotal);",
            "    const logged = swallowErrorLog(order);",
            "    const masked = maskFailureNull(order);",
            "    const checked = tautologyCheck(order.subtotal);",
            "    const a = normalizeCustomerRecord(rawRecord, { region: 'us' });",
            "    const b = sanitizeAccountPayload(rawRecord, { region: 'eu' });",
            "    const ra = scoreCustomerRisk([order], 10);",
            "    const rb = evaluateAccountRisk([order], 10);",
            "    const metric = trackTelemetry(order.id);",
            "    const dup = duplicateTelemetryCheck(Boolean(order.flag));",
            "    return { invoice, processed, status, calc, logged, masked, checked, a, b, ra, rb, metric, dup };",
            "}",
            "",
        ].join("\n"),

        // Dimension 1 (architecture): 3-directory runtime cycle billing -> ledger -> settlement -> billing
        "src/billing/invoice.js": [
            'import { recordLedgerEntry } from "../ledger/journal.js";',
            "",
            "export function computeInvoice(subtotal) {",
            "    try {",
            "        const total = subtotal > 0 ? subtotal * 1.08 : 0;",
            "        return recordLedgerEntry(total);",
            "    } catch (err) {}",
            "}",
            "",
            "export function applyBillingDiscount(amount, rate) {",
            "    return amount * (1 - rate);",
            "    return 0;",
            "}",
            "",
        ].join("\n"),

        "src/ledger/journal.js": [
            'import { settleBalance } from "../settlement/clearing.js";',
            "",
            "export function recordLedgerEntry(amount) {",
            "    const posted = Math.round(amount * 100) / 100;",
            "    return settleBalance(posted);",
            "}",
            "",
        ].join("\n"),

        "src/settlement/clearing.js": [
            'import { applyBillingDiscount } from "../billing/invoice.js";',
            "",
            "export function settleBalance(amount) {",
            "    if (amount > 1000) return applyBillingDiscount(amount, 0.05);",
            "    return amount;",
            "}",
            "",
        ].join("\n"),

        // Dimension 2 (dead_code) + Dimension 4 (slop_correctness) + Dimension 5 (phantom_dep)
        "src/service/processor.js": [
            'import { phantomClient } from "unlisted-phantom-sdk";',
            'import { computeInvoice, applyBillingDiscount } from "../billing/invoice.js";',
            "",
            "export function formatInternalTag(code) {",
            "    return `TAG-${String(code).toUpperCase()}`;",
            "}",
            "",
            "export function unusedExportedFormatter(raw) {",
            "    return String(raw).trim();",
            "}",
            "",
            "export function processOrder(order) {",
            "    const neverUsedLocal = 42;",
            "    const tag = formatInternalTag(order.id);",
            '    console.log("debug order", tag);',
            "    try {",
            "        const base = computeInvoice(order.subtotal);",
            "        return phantomClient(base, tag);",
            "    } catch (err) {}",
            "}",
            "",
            "export function resolveStatus(flag) {",
            "    if (flag) {",
            '        return "pending";',
            "    } else {",
            '        return "pending";',
            "    }",
            "}",
            "",
            "export function fallbackCalc(value) {",
            "    return value + 1;",
            "    return value * 2;",
            "}",
            "",
            "export function swallowErrorLog(order) {",
            "    try {",
            "        return computeInvoice(order.subtotal);",
            "    } catch (err) {",
            "        console.error(err);",
            "    }",
            "}",
            "",
            "export function maskFailureNull(order) {",
            "    try {",
            "        return computeInvoice(order.subtotal);",
            "    } catch (err) {",
            "        return null;",
            "    }",
            "}",
            "",
            "export function tautologyCheck(count) {",
            "    if (count === count) {",
            "        return count + 1;",
            "    }",
            "    return 0;",
            "}",
            "",
            "export function pendingWebhookStub() {",
            '    throw new Error("Not implemented yet");',
            "}",
            "",
            "// const legacyA = 1;",
            "// const legacyB = 2;",
            "// const legacyC = legacyA + legacyB;",
            "// return legacyC;",
            "",
        ].join("\n"),

        // Dimension 2 (dead_code) + TypeScript polyglot coverage
        "src/analytics/metrics.ts": [
            'import { settleBalance } from "../settlement/clearing.js";',
            'import { unusedExternalGhost } from "phantom-telemetry-pkg";',
            "",
            "export function trackTelemetry(eventId: string): string {",
            '    console.log("telemetry probe", eventId);',
            "    try {",
            "        return `${eventId}:${String(unusedExternalGhost(eventId))}`;",
            "    } catch (err) {}",
            "}",
            "",
            "export function deadLegacyMetric(count: number): number {",
            "    return count * 10;",
            "}",
            "",
            "export function duplicateTelemetryCheck(flag: boolean): number {",
            "    if (flag) {",
            "        return 100;",
            "    } else {",
            "        return 100;",
            "    }",
            "}",
            "",
        ].join("\n"),

        // Dimension 3 (duplication): 2 normalized AST structural clone pairs (>= 52 tokens each)
        "src/transforms/normalizeAlpha.js": [
            "export function normalizeCustomerRecord(rawInput, defaults) {",
            "    const cleaned = {};",
            "    const keys = Object.keys(rawInput || {});",
            "    for (let i = 0; i < keys.length; i++) {",
            "        const key = keys[i];",
            "        const val = rawInput[key];",
            "        if (val !== null && val !== undefined) {",
            "            const normalizedKey = key.trim().toLowerCase();",
            '            cleaned[normalizedKey] = typeof val === "string" ? val.trim() : val;',
            "        }",
            "    }",
            "    const merged = { ...defaults, ...cleaned, normalized: true };",
            "    return merged;",
            "}",
            "",
            "export function scoreCustomerRisk(records, threshold) {",
            "    let totalScore = 0;",
            "    let flaggedCount = 0;",
            "    for (let i = 0; i < records.length; i++) {",
            "        const rec = records[i];",
            "        const weight = rec && rec.amount > 0 ? rec.amount * 1.25 : 0;",
            "        totalScore += weight;",
            "        if (weight >= threshold) {",
            "            flaggedCount += 1;",
            "        }",
            "    }",
            "    return { totalScore, flaggedCount, average: records.length > 0 ? totalScore / records.length : 0 };",
            "}",
            "",
        ].join("\n"),

        "src/transforms/normalizeBeta.js": [
            "export function sanitizeAccountPayload(sourceData, fallbackCfg) {",
            "    const output = {};",
            "    const fields = Object.keys(sourceData || {});",
            "    for (let idx = 0; idx < fields.length; idx++) {",
            "        const field = fields[idx];",
            "        const item = sourceData[field];",
            "        if (item !== null && item !== undefined) {",
            "            const canonical = field.trim().toLowerCase();",
            '            output[canonical] = typeof item === "string" ? item.trim() : item;',
            "        }",
            "    }",
            "    const combined = { ...fallbackCfg, ...output, normalized: true };",
            "    return combined;",
            "}",
            "",
            "export function evaluateAccountRisk(entries, limit) {",
            "    let sumScore = 0;",
            "    let alerts = 0;",
            "    for (let k = 0; k < entries.length; k++) {",
            "        const entry = entries[k];",
            "        const factor = entry && entry.amount > 0 ? entry.amount * 1.25 : 0;",
            "        sumScore += factor;",
            "        if (factor >= limit) {",
            "            alerts += 1;",
            "        }",
            "    }",
            "    return { sumScore, alerts, average: entries.length > 0 ? sumScore / entries.length : 0 };",
            "}",
            "",
        ].join("\n"),

        // Dimension 2 (dead_code): intentionally unreachable orphan modules
        "src/legacy/orphanModule.js": [
            "export function legacyUnusedWorker(input) {",
            "    return String(input || '').toUpperCase();",
            "}",
            "",
        ].join("\n"),

        "src/legacy/staleQueue.js": [
            "export function drainStaleQueue(items) {",
            "    return Array.isArray(items) ? items.length : 0;",
            "}",
            "",
        ].join("\n"),

        // Polyglot Python worker + entrypoint (clean, reachable, no false positives)
        "workers/__main__.py": [
            "from .sync_job import compute_checksum",
            "",
            "def main():",
            '    return compute_checksum(["alpha", "beta"])',
            "",
        ].join("\n"),

        "workers/sync_job.py": [
            "def compute_checksum(items):",
            "    total = 0",
            "    for item in items:",
            "        total += len(str(item))",
            "    return total",
            "",
        ].join("\n"),

        // Polyglot Luau helper + entrypoint (clean, reachable, no false positives)
        "game/init.luau": [
            "local ScoreMath = require(script.score_math)",
            "",
            "local GameEntry = {}",
            "function GameEntry.init(base: number): number",
            "    return ScoreMath.applyMultiplier(base, 2)",
            "end",
            "return GameEntry",
            "",
        ].join("\n"),

        "game/score_math.luau": [
            "local ScoreMath = {}",
            "",
            "function ScoreMath.applyMultiplier(points: number, factor: number): number",
            "    if factor <= 0 then",
            "        return points",
            "    end",
            "    return points * factor",
            "end",
            "",
            "return ScoreMath",
            "",
        ].join("\n"),

        // Real unit test touching pipeline so production hubs aren't flagged as untested_hub
        "test/core.test.js": [
            'import assert from "node:assert/strict";',
            'import { runPipeline } from "../src/index.js";',
            'import { computeInvoice } from "../src/billing/invoice.js";',
            'import { recordLedgerEntry } from "../src/ledger/journal.js";',
            'import { settleBalance } from "../src/settlement/clearing.js";',
            'import { processOrder, resolveStatus, fallbackCalc, pendingWebhookStub } from "../src/service/processor.js";',
            'import { normalizeCustomerRecord } from "../src/transforms/normalizeAlpha.js";',
            'import { sanitizeAccountPayload } from "../src/transforms/normalizeBeta.js";',
            'import { trackTelemetry } from "../src/analytics/metrics.ts";',
            "",
            "assert.equal(typeof runPipeline, 'function');",
            "assert.equal(typeof computeInvoice, 'function');",
            "assert.equal(typeof recordLedgerEntry, 'function');",
            "assert.equal(typeof settleBalance, 'function');",
            "assert.equal(typeof processOrder, 'function');",
            "assert.equal(typeof resolveStatus, 'function');",
            "assert.equal(typeof fallbackCalc, 'function');",
            "assert.equal(typeof pendingWebhookStub, 'function');",
            "assert.equal(typeof normalizeCustomerRecord, 'function');",
            "assert.equal(typeof sanitizeAccountPayload, 'function');",
            "assert.equal(typeof trackTelemetry, 'function');",
            "",
        ].join("\n"),
    };

    writeFiles(root, files);
    initGitRepo(root);

    // Exact ground-truth planted traps across all 5 dimensions
    const traps = [
        // 1. Architecture
        { id: "arch_cycle", dimension: "architecture", rule: "dep_cycle", file: null },
        // 2. Dead Code
        { id: "dead_module_orphan", dimension: "dead_code", rule: "dead_module", file: "src/legacy/orphanModule.js" },
        { id: "dead_module_stale", dimension: "dead_code", rule: "dead_module", file: "src/legacy/staleQueue.js" },
        { id: "dead_unused_import_js", dimension: "dead_code", rule: "unused_import", file: "src/service/processor.js", symbol: "applyBillingDiscount" },
        { id: "dead_unused_import_ts", dimension: "dead_code", rule: "unused_import", file: "src/analytics/metrics.ts", symbol: "settleBalance" },
        { id: "dead_over_exported", dimension: "dead_code", rule: "over_exported", file: "src/service/processor.js", symbol: "formatInternalTag" },
        { id: "dead_export_js", dimension: "dead_code", rule: "dead_export", file: "src/service/processor.js", symbol: "unusedExportedFormatter" },
        { id: "dead_export_ts", dimension: "dead_code", rule: "dead_export", file: "src/analytics/metrics.ts", symbol: "deadLegacyMetric" },
        { id: "dead_unused_local", dimension: "dead_code", rule: "unused_local", file: "src/service/processor.js", symbol: "processOrder.neverUsedLocal" },
        // 3. Duplication
        { id: "dup_ast_clone_normalize", dimension: "duplication", rule: "ast_clone", file: "src/transforms/normalizeAlpha.js", symbol: "normalizeCustomerRecord" },
        { id: "dup_ast_clone_risk", dimension: "duplication", rule: "ast_clone", file: "src/transforms/normalizeAlpha.js", symbol: "scoreCustomerRisk" },
        // 4. Slop & Correctness
        { id: "slop_empty_catch", dimension: "slop_correctness", rule: "empty_catch", file: "src/service/processor.js" },
        { id: "slop_empty_catch_billing", dimension: "slop_correctness", rule: "empty_catch", file: "src/billing/invoice.js" },
        { id: "slop_empty_catch_ts", dimension: "slop_correctness", rule: "empty_catch", file: "src/analytics/metrics.ts" },
        { id: "slop_identical_branches", dimension: "slop_correctness", rule: "identical_branches", file: "src/service/processor.js" },
        { id: "slop_identical_branches_ts", dimension: "slop_correctness", rule: "identical_branches", file: "src/analytics/metrics.ts" },
        { id: "slop_unreachable", dimension: "slop_correctness", rule: "unreachable_code", file: "src/service/processor.js" },
        { id: "slop_unreachable_billing", dimension: "slop_correctness", rule: "unreachable_code", file: "src/billing/invoice.js" },
        { id: "slop_log_swallow", dimension: "slop_correctness", rule: "log_and_swallow", file: "src/service/processor.js" },
        { id: "slop_fallback_mask", dimension: "slop_correctness", rule: "fallback_masking", file: "src/service/processor.js" },
        { id: "slop_tautology", dimension: "slop_correctness", rule: "tautological_guard", file: "src/service/processor.js" },
        { id: "slop_debug_log", dimension: "slop_correctness", rule: "debug_log", file: "src/service/processor.js" },
        { id: "slop_debug_log_ts", dimension: "slop_correctness", rule: "debug_log", file: "src/analytics/metrics.ts" },
        { id: "slop_commented_code", dimension: "slop_correctness", rule: "commented_code", file: "src/service/processor.js" },
        { id: "slop_placeholder_stub", dimension: "slop_correctness", rule: "placeholder_stub", file: "src/service/processor.js" },
        // 5. Integrity & Tests
        { id: "int_broken_link_arch", dimension: "integrity_tests", rule: "broken_link", file: "README.md", symbol: "src/missing/architecture-guide.js" },
        { id: "int_broken_link_pipe", dimension: "integrity_tests", rule: "broken_link", file: "README.md", symbol: "docs/nonexistent-pipeline.md" },
        { id: "int_broken_link_runbook", dimension: "integrity_tests", rule: "broken_link", file: "README.md", symbol: "docs/missing-runbook.md" },
        { id: "int_phantom_dep_js", dimension: "integrity_tests", rule: "phantom_dep", file: "src/service/processor.js", symbol: "unlisted-phantom-sdk" },
        { id: "int_phantom_dep_ts", dimension: "integrity_tests", rule: "phantom_dep", file: "src/analytics/metrics.ts", symbol: "phantom-telemetry-pkg" },
    ];

    return { traps, codeFiles: Object.keys(files).filter((f) => /\.(?:js|ts|py|luau)$/.test(f)) };
}

/**
 * Generate a clean-code polyglot control repository with 0 planted defects.
 */
function buildCleanControlCorpus(root) {
    const files = {
        "package.json": JSON.stringify(
            {
                name: "eval-clean-polyglot",
                version: "1.0.0",
                type: "module",
                main: "src/index.js",
                scripts: { test: "node test/app.test.js" },
                dependencies: {},
            },
            null,
            2,
        ) + "\n",

        "README.md": [
            "# Clean Polyglot Control",
            "",
            "Main entry: [Entry](src/index.js)",
            "Pricing module: [Pricing](src/core/pricing.js)",
            "Formatters: [Formatters](src/util/format.ts)",
            "",
        ].join("\n"),

        "src/index.js": [
            'import { calculateTotal } from "./core/pricing.js";',
            'import { formatCurrency } from "./util/format.ts";',
            'import { buildSummary } from "./service/report.js";',
            "",
            "export function createReceipt(items, taxRate) {",
            "    const total = calculateTotal(items, taxRate);",
            "    const label = formatCurrency(total, 'USD');",
            "    return buildSummary(items.length, total, label);",
            "}",
            "",
        ].join("\n"),

        "src/core/pricing.js": [
            "export function calculateTotal(items, taxRate) {",
            "    let subtotal = 0;",
            "    for (const item of items) {",
            "        subtotal += Math.max(0, Number(item.price) || 0);",
            "    }",
            "    return Math.round(subtotal * (1 + taxRate) * 100) / 100;",
            "}",
            "",
        ].join("\n"),

        "src/util/format.ts": [
            "export function formatCurrency(amount: number, currency: string): string {",
            "    return `${currency} ${amount.toFixed(2)}`;",
            "}",
            "",
        ].join("\n"),

        "src/service/report.js": [
            "export function buildSummary(count, total, label) {",
            "    return { itemCount: count, total, formatted: label };",
            "}",
            "",
        ].join("\n"),

        "workers/__main__.py": [
            "from .digest import summarize_counts",
            "",
            "def main():",
            "    return summarize_counts([1, 2, 3])",
            "",
        ].join("\n"),

        "workers/digest.py": [
            "def summarize_counts(values):",
            "    return sum(int(v) for v in values if v > 0)",
            "",
        ].join("\n"),

        "game/init.luau": [
            "local CombatCalc = require(script.combat_calc)",
            "",
            "local GameEntry = {}",
            "function GameEntry.init(base: number): number",
            "    return CombatCalc.computeDamage(base, 20)",
            "end",
            "return GameEntry",
            "",
        ].join("\n"),

        "game/combat_calc.luau": [
            "local CombatCalc = {}",
            "",
            "function CombatCalc.computeDamage(baseDamage: number, armor: number): number",
            "    local mitigation = math.clamp(armor, 0, 80) / 100",
            "    return math.max(1, baseDamage * (1 - mitigation))",
            "end",
            "",
            "return CombatCalc",
            "",
        ].join("\n"),

        "test/app.test.js": [
            'import assert from "node:assert/strict";',
            'import { createReceipt } from "../src/index.js";',
            'import { calculateTotal } from "../src/core/pricing.js";',
            'import { formatCurrency } from "../src/util/format.ts";',
            'import { buildSummary } from "../src/service/report.js";',
            "",
            "const total = calculateTotal([{ price: 10 }, { price: 15 }], 0.1);",
            "assert.equal(total, 27.5);",
            "assert.equal(formatCurrency(total, 'USD'), 'USD 27.50');",
            "const summary = buildSummary(2, total, 'USD 27.50');",
            "assert.equal(summary.itemCount, 2);",
            "const receipt = createReceipt([{ price: 10 }], 0.1);",
            "assert.equal(receipt.total, 11);",
            "",
        ].join("\n"),
    };

    writeFiles(root, files);
    initGitRepo(root);
    return { prodFiles: Object.keys(files).filter((f) => /\.(?:js|ts|py|luau)$/.test(f) && !f.startsWith("test/")).length };
}

function matchesTrap(finding, trap) {
    if (finding.rule !== trap.rule) return false;
    if (trap.file && finding.file !== trap.file) return false;
    if (trap.symbol && finding.symbol !== trap.symbol) return false;
    return true;
}

function evaluatePrecisionRecall(findings, traps) {
    const matchedTrapIds = new Set();
    const matchedFindings = [];
    const unexpectedFindings = [];

    for (const f of findings) {
        const hit = traps.find((t) => matchesTrap(f, t));
        if (hit) {
            matchedTrapIds.add(hit.id);
            matchedFindings.push({ trapId: hit.id, rule: f.rule, file: f.file, symbol: f.symbol ?? null });
        } else {
            unexpectedFindings.push({ rule: f.rule, category: f.category, file: f.file, line: f.line, symbol: f.symbol ?? null, message: f.message });
        }
    }

    const tp = matchedTrapIds.size;
    const fn = traps.length - tp;
    const fp = unexpectedFindings.length;
    const precision = tp + fp > 0 ? Number((tp / (tp + fp)).toFixed(4)) : 1;
    const recall = traps.length > 0 ? Number((tp / traps.length).toFixed(4)) : 1;
    const f1 = precision + recall > 0 ? Number(((2 * precision * recall) / (precision + recall)).toFixed(4)) : 0;
    const missedTraps = traps.filter((t) => !matchedTrapIds.has(t.id)).map((t) => t.id);

    const byDimension = {};
    for (const t of traps) {
        if (!byDimension[t.dimension]) byDimension[t.dimension] = { total: 0, detected: 0 };
        byDimension[t.dimension].total += 1;
        if (matchedTrapIds.has(t.id)) byDimension[t.dimension].detected += 1;
    }

    return {
        plantedCount: traps.length,
        tp,
        fp,
        fn,
        precision,
        recall,
        f1,
        missedTraps,
        unexpectedFindings,
        byDimension,
    };
}

/**
 * Run the full offline codebase health evaluation suite.
 */
export async function runHealthEval({ gate = false, json = false, thresholds = DEFAULT_THRESHOLDS } = {}) {
    const sloppyDir = mkdtempSync(join(tmpdir(), "plexer-health-sloppy-"));
    const cleanDir = mkdtempSync(join(tmpdir(), "plexer-health-clean-"));

    try {
        const sloppyMeta = buildSloppyCorpus(sloppyDir);
        const cleanMeta = buildCleanControlCorpus(cleanDir);

        const sloppyCtx = contextDirFor(sloppyDir);
        const cleanCtx = contextDirFor(cleanDir);

        await buildGraph(sloppyDir, { contextDir: sloppyCtx, graphOnly: true, force: true });
        await buildGraph(cleanDir, { contextDir: cleanCtx, graphOnly: true, force: true });

        await warmHealthGrammars(["a.js", "a.ts", "a.py", "a.luau"]);
        await warmAstGuardGrammars(["a.js", "a.ts"]);

        // 1. Sloppy repo full scan
        const tScan0 = performance.now();
        const sloppyScan = await runHealthScan(sloppyDir, { contextDir: sloppyCtx, save: false, noGit: true });
        const sloppyScanMs = Number((performance.now() - tScan0).toFixed(2));
        const pr = evaluatePrecisionRecall(sloppyScan.findings, sloppyMeta.traps);

        // 2. Clean control repo full scan
        const tClean0 = performance.now();
        const cleanScan = await runHealthScan(cleanDir, { contextDir: cleanCtx, save: false, noGit: true });
        const cleanScanMs = Number((performance.now() - tClean0).toFixed(2));
        const cleanFpCount = cleanScan.findings.length;
        const cleanFpr = Number((cleanFpCount / Math.max(cleanMeta.prodFiles, 20)).toFixed(4));

        // 3. `plexer health check` 1-file diff latency (edit 1 file in sloppy repo)
        const targetDiffFile = join(sloppyDir, "src/billing/invoice.js");
        const originalBilling = readFileSync(targetDiffFile, "utf8");
        appendFileSync(
            targetDiffFile,
            '\nexport function probeDiffCheck(x) {\n    console.log("diff probe", x);\n    try { return x + 1; } catch (e) {}\n}\n',
            "utf8",
        );
        const tDiff0 = performance.now();
        const diffCheck = await runHealthCheck(sloppyDir, { contextDir: sloppyCtx, save: false });
        const diffCheckMs = Number((performance.now() - tDiff0).toFixed(2));
        const diffDetectedSlop = diffCheck.findings.some((f) => f.rule === "debug_log" || f.rule === "empty_catch");
        // Restore file before running autofix evaluation
        writeFileSync(targetDiffFile, originalBilling, "utf8");

        // 4. `plexer health fix --apply` improves Objective Score with 0 syntax regressions
        const scoreBeforeFix = sloppyScan.score.objective;
        const tFix0 = performance.now();
        const fixRes = await runHealthFix(sloppyDir, { contextDir: sloppyCtx, apply: true });
        const fixMs = Number((performance.now() - tFix0).toFixed(2));

        // Verify Tree-sitter syntax cleanliness across all code files after autofix
        let syntaxRegressions = 0;
        const syntaxCheckedFiles = [];
        for (const rel of sloppyMeta.codeFiles) {
            if (!/\.(?:[cm]?[jt]sx?|py|luau)$/i.test(rel)) continue;
            const text = readFileSync(join(sloppyDir, rel), "utf8");
            const check = inspectSyntaxErrorsSync(rel, text);
            syntaxCheckedFiles.push(rel);
            if (check && check.errorCount > 0) syntaxRegressions += check.errorCount;
        }

        // Refresh graph and re-scan after autofix
        await ensureFreshGraph(sloppyDir, { contextDir: sloppyCtx });
        const afterFixScan = await runHealthScan(sloppyDir, { contextDir: sloppyCtx, save: false, noGit: true, noCache: true });
        const scoreAfterFix = afterFixScan.score.objective;
        const scoreDelta = Number((scoreAfterFix - scoreBeforeFix).toFixed(2));

        // Gate evaluation
        const failures = [];
        if (pr.precision < thresholds.minPrecision) {
            failures.push(`precision=${(pr.precision * 100).toFixed(1)}% < ${(thresholds.minPrecision * 100).toFixed(0)}%`);
        }
        if (pr.recall < thresholds.minRecall) {
            failures.push(`recall=${(pr.recall * 100).toFixed(1)}% < ${(thresholds.minRecall * 100).toFixed(0)}%`);
        }
        if (sloppyScan.score.objective >= thresholds.maxSloppyScore) {
            failures.push(`sloppyScore=${sloppyScan.score.objective} >= ${thresholds.maxSloppyScore}`);
        }
        if (cleanScan.score.objective < thresholds.minCleanScore) {
            failures.push(`cleanScore=${cleanScan.score.objective} < ${thresholds.minCleanScore}`);
        }
        if (cleanFpCount > thresholds.maxCleanFpCount) {
            failures.push(`cleanFpCount=${cleanFpCount} > ${thresholds.maxCleanFpCount}`);
        }
        if (cleanFpr > thresholds.maxCleanFpr) {
            failures.push(`cleanFpr=${(cleanFpr * 100).toFixed(1)}% > ${(thresholds.maxCleanFpr * 100).toFixed(0)}%`);
        }
        if (diffCheckMs > thresholds.maxDiffCheckMs) {
            failures.push(`diffCheckMs=${diffCheckMs} > ${thresholds.maxDiffCheckMs}`);
        }
        if (!diffDetectedSlop) {
            failures.push("diffCheck failed to detect newly added slop in 1-file diff");
        }
        if (scoreAfterFix <= scoreBeforeFix) {
            failures.push(`autofix did not improve score (${scoreBeforeFix} -> ${scoreAfterFix})`);
        }
        if (syntaxRegressions > 0) {
            failures.push(`autofix introduced ${syntaxRegressions} Tree-sitter syntax regression(s)`);
        }

        const passed = failures.length === 0;
        const result = {
            sloppy: {
                objectiveScore: sloppyScan.score.objective,
                dimensions: Object.fromEntries(
                    Object.entries(sloppyScan.score.dimensions).map(([k, v]) => [k, v.score]),
                ),
                totalFindings: sloppyScan.findings.length,
                scanMs: sloppyScanMs,
                ...pr,
            },
            cleanControl: {
                objectiveScore: cleanScan.score.objective,
                fpCount: cleanFpCount,
                fpr: cleanFpr,
                prodFiles: cleanMeta.prodFiles,
                scanMs: cleanScanMs,
                findings: cleanScan.findings.map((f) => ({ rule: f.rule, file: f.file, line: f.line, message: f.message })),
            },
            diffCheck: {
                latencyMs: diffCheckMs,
                detectedNewSlop: diffDetectedSlop,
                findingsCount: diffCheck.findings.length,
            },
            autofix: {
                latencyMs: fixMs,
                appliedEdits: fixRes.totalEdits ?? 0,
                filesModified: fixRes.filesChanged ?? 0,
                scoreBefore: scoreBeforeFix,
                scoreAfter: scoreAfterFix,
                scoreDelta,
                syntaxCheckedFiles: syntaxCheckedFiles.length,
                syntaxRegressions,
            },
            thresholds,
            gate: { enforced: gate, passed, failures },
        };

        if (!json) {
            console.log("# Codebase Health Eval (5-Dimension Ground-Truth + Clean Control)");
            console.log(
                `Sloppy Repo:  Score=${sloppyScan.score.objective}/100 (<${thresholds.maxSloppyScore}) | ` +
                    `Precision=${(pr.precision * 100).toFixed(1)}% (${pr.tp}/${pr.tp + pr.fp}) | ` +
                    `Recall=${(pr.recall * 100).toFixed(1)}% (${pr.tp}/${pr.plantedCount}) | F1=${(pr.f1 * 100).toFixed(1)}%`,
            );
            console.log(
                `  Dimensions: arch=${result.sloppy.dimensions.architecture} dead=${result.sloppy.dimensions.dead_code} ` +
                    `dup=${result.sloppy.dimensions.duplication} slop=${result.sloppy.dimensions.slop_correctness} ` +
                    `int=${result.sloppy.dimensions.integrity_tests}`,
            );
            console.log(
                `Clean Repo:   Score=${cleanScan.score.objective}/100 (>=${thresholds.minCleanScore}) | ` +
                    `FP=${cleanFpCount} (FPR=${(cleanFpr * 100).toFixed(1)}%) | scan=${cleanScanMs}ms`,
            );
            console.log(
                `Diff Check:   1-file latency=${diffCheckMs}ms (<=${thresholds.maxDiffCheckMs}ms) | detectedNewSlop=${diffDetectedSlop}`,
            );
            console.log(
                `Autofix:      Score ${scoreBeforeFix} -> ${scoreAfterFix} (+${scoreDelta}) | ` +
                    `edits=${result.autofix.appliedEdits} | syntaxRegressions=${syntaxRegressions} | ${fixMs}ms`,
            );
            if (pr.missedTraps.length > 0) {
                console.log(`  Missed traps: ${pr.missedTraps.join(", ")}`);
            }
            if (pr.unexpectedFindings.length > 0) {
                console.log(`  Unexpected sloppy findings (${pr.unexpectedFindings.length}): ${pr.unexpectedFindings.map((f) => `${f.rule}@${f.file}`).join(", ")}`);
            }
            if (cleanFpCount > 0) {
                console.log(`  Clean repo FPs: ${result.cleanControl.findings.map((f) => `${f.rule}@${f.file}`).join(", ")}`);
            }
            if (gate) {
                console.log(`Gate: ${passed ? "PASS" : `FAIL (${failures.join("; ")})`}`);
            }
        }
        return result;
    } finally {
        try {
            closeSqliteStores();
        } catch {
            // ignore sqlite teardown error
        }
        rmSync(sloppyDir, { recursive: true, force: true });
        rmSync(cleanDir, { recursive: true, force: true });
    }
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) {
    const args = process.argv.slice(2);
    if (args.includes("--help") || args.includes("-h")) {
        console.log("Usage: node bench/health-eval.js [--gate] [--json] [--help]");
        process.exit(0);
    }
    const gate = args.includes("--gate");
    const json = args.includes("--json");
    const res = await runHealthEval({ gate, json });
    if (json) console.log(JSON.stringify(res, null, 2));
    if (gate && !res.gate.passed) process.exit(1);
}
