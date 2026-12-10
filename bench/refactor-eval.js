#!/usr/bin/env node
/**
 * Deterministic Polyglot Refactor & Batch Evaluation Suite (`bench/refactor-eval.js`).
 *
 * Exercises all 4 v4 surgical edit & batch primitives on an isolated synthetic
 * JS / TS / Python / Luau repository:
 *   1. `plexer rename` — multi-file AST rename across JS/TS, Python, and Luau PLUS
 *      strict disambiguation safety (rejects ambiguous bare names; never touches
 *      shadowed locals, unrelated same-name symbols, or comments/strings).
 *   2. `plexer move`   — moves a module across directories and atomically rewrites
 *      AST imports + Markdown doc links + package.json + CI workflow references
 *      with 0 broken artifact links (`inspectArtifactLinks`).
 *   3. `plexer patch`  — symbol-level replacement + verified rollback when a patch
 *      introduces a Tree-sitter syntax error (disk bytes remain 100% intact).
 *   4. `plexer batch`  — multi-operation single invocation (`read` + `grep` + `callers` + `patch`).
 *
 * Reports exactness (`100%`), per-primitive latency (ms), and measured token &
 * tool-call savings versus a raw whole-file grep + read + edit baseline.
 *
 * Usage:
 *   node bench/refactor-eval.js [--gate] [--json] [--help]
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { runCli } from "../src/cli/cli-main.js";
import { loadGraphCached } from "../src/context/graph-store.js";
import { contextDirFor } from "../src/context/node-file.js";
import { applyPlexerPatch } from "../src/edit/patch.js";
import { applyPlexerRename } from "../src/edit/rename.js";
import { inspectArtifactLinks } from "../src/graph/artifact-links.js";
import { inspectSyntaxErrorsSync, warmAstGuardGrammars } from "../src/graph/ast-guard.js";
import { buildGraph } from "../src/graph/build.js";
import { ensureFreshGraph } from "../src/graph/refresh.js";
import { closeSqliteStores } from "../src/storage/sqlite-store.js";

const DEFAULT_THRESHOLDS = Object.freeze({
    minExactness: 1.0,
    maxBrokenLinks: 0,
    maxSyntaxRegressions: 0,
    minToolCallReductionPct: 50,
    minTokenSavingsPct: 40,
});

function estimateTokens(text) {
    return Math.ceil(Buffer.byteLength(String(text || ""), "utf8") / 4);
}

function writeFiles(root, files) {
    for (const [rel, content] of Object.entries(files)) {
        const abs = join(root, rel);
        mkdirSync(join(abs, ".."), { recursive: true });
        writeFileSync(abs, content, "utf8");
    }
}

async function runCliCaptured(argv, opts = {}) {
    let stdout = "";
    let stderr = "";
    let exitCode = 0;
    try {
        await runCli(["node", "plexer", ...argv], {
            isCaptured: true,
            cwd: opts.cwd ?? process.cwd(),
            stdinText: opts.stdinText ?? null,
            writeOut: (s) => {
                stdout += String(s ?? "");
            },
            writeErr: (s) => {
                stderr += String(s ?? "");
            },
            exit: (c) => {
                exitCode = Number(c) || 0;
                throw Object.assign(new Error(`cli-exit-${exitCode}`), { isCliExit: true });
            },
        });
    } catch (err) {
        if (!err?.isCliExit) throw err;
    }
    return { stdout, stderr, exitCode };
}

function buildPolyglotRefactorCorpus(root) {
    // Realistic padding helper functions so files represent real multi-symbol modules (~45-60 lines)
    // rather than toy 1-line stubs, making baseline whole-file read vs surgical edit comparisons honest.
    const jsHelpers = [
        "export function clampCurrency(value) {",
        "    if (!Number.isFinite(value)) return 0;",
        "    return Math.round(Math.max(0, value) * 100) / 100;",
        "}",
        "export function normalizeRegionCode(region) {",
        '    return String(region || "US").trim().toUpperCase();',
        "}",
        "export function formatRateLine(label, amount) {",
        '    return `${label}: ${clampCurrency(amount).toFixed(2)}`;',
        "}",
        "export function computeTierMultiplier(tier) {",
        '    if (tier === "enterprise") return 0.85;',
        '    if (tier === "growth") return 0.92;',
        "    return 1.0;",
        "}",
        "export function buildAuditStamp(region, tier) {",
        "    return `${normalizeRegionCode(region)}:${String(tier || 'std')}`;",
        "}",
    ].join("\n");

    const files = {
        "package.json": JSON.stringify(
            {
                name: "eval-refactor-polyglot",
                version: "1.0.0",
                type: "module",
                main: "src/billing/rate.js",
                exports: { ".": "./src/billing/rate.js" },
                scripts: {
                    verify: "node src/billing/rate.js",
                },
            },
            null,
            2,
        ) + "\n",

        "README.md": [
            "# Refactor Evaluation Corpus",
            "",
            "Core billing rate module: [Rate Engine](src/billing/rate.js) (`src/billing/rate.js:L1-L5`).",
            "Checkout orchestration: [Checkout](src/api/checkout.ts).",
            "",
        ].join("\n"),

        ".github/workflows/ci.yml": [
            "name: CI",
            "on: [push]",
            "jobs:",
            "  verify:",
            "    runs-on: ubuntu-latest",
            "    steps:",
            "      - name: Check rate engine",
            "        run: node --check src/billing/rate.js",
            "",
        ].join("\n"),

        // Primary JS target for rename + move
        "src/billing/rate.js": [
            "// Primary billing engine — computeRate calculates regional subtotal",
            "export function computeRate(subtotal, region) {",
            "    const multiplier = computeTierMultiplier(region);",
            "    return clampCurrency(subtotal * multiplier);",
            "}",
            "",
            'export const RATE_LABEL = "computeRate";',
            "",
            jsHelpers,
            "",
        ].join("\n"),

        // Unrelated same-name symbol (MUST NOT be touched by qualified rename)
        "src/shipping/rate.js": [
            "export function computeRate(weightKg, zone) {",
            '    const base = zone === "intl" ? 18 : 7;',
            "    return base + Math.max(0, weightKg) * 2.5;",
            "}",
            "",
            jsHelpers,
            "",
        ].join("\n"),

        // TypeScript importer of src/billing/rate.js (exercises TS rename + move + patch + batch)
        "src/api/checkout.ts": [
            'import { computeRate, formatRateLine } from "../billing/rate.js";',
            "",
            "export interface OrderInput {",
            "    id: string;",
            "    subtotal: number;",
            "    region: string;",
            "}",
            "",
            "export function buildCheckoutTotal(order: OrderInput): number {",
            "    const rated = computeRate(order.subtotal, order.region);",
            "    return rated + 5;",
            "}",
            "",
            "export function formatCheckoutSummary(order: OrderInput): string {",
            "    const total = buildCheckoutTotal(order);",
            "    return formatRateLine(order.id, total);",
            "}",
            "",
            "export function describeOrderRegion(order: OrderInput): string {",
            '    return `order:${order.id}:${order.region}`;',
            "}",
            "",
            "export function applyPromoCap(total: number, maxCap: number): number {",
            "    return total > maxCap ? maxCap : total;",
            "}",
            "",
        ].join("\n"),

        // Second JS importer of src/billing/rate.js
        "src/reports/summary.js": [
            'import { computeRate, buildAuditStamp } from "../billing/rate.js";',
            "",
            "export function buildBillingReport(items, region) {",
            "    let total = 0;",
            "    for (const item of items) {",
            "        total += computeRate(item.subtotal, region);",
            "    }",
            '    return { stamp: buildAuditStamp(region, "std"), total };',
            "}",
            "",
            jsHelpers,
            "",
        ].join("\n"),

        // Imports a DIFFERENT symbol from src/billing/rate.js and has a SHADOWED local `computeRate`
        "src/billing/shadow.js": [
            'import { clampCurrency } from "./rate.js";',
            "",
            "export function localShadowDemo(raw) {",
            "    const computeRate = clampCurrency(raw) + 1;",
            "    return computeRate;",
            "}",
            "",
        ].join("\n"),

        // Unrelated test file with its own `computeRate` (MUST NOT be renamed)
        "test/unrelated.test.js": [
            "function computeRate(x) {",
            "    return x * 2;",
            "}",
            "export const testSample = computeRate(21);",
            "",
        ].join("\n"),

        // Polyglot Python modules for multi-file rename
        "py_pkg/__init__.py": "",
        "py_pkg/calc.py": [
            "def score_order(amount, bonus=0):",
            "    return round(amount * 1.1 + bonus, 2)",
            "",
            "def normalize_code(raw):",
            '    return str(raw or "").strip().upper()',
            "",
            "def format_banner(name, total):",
            '    return f"{normalize_code(name)}:{total}"',
            "",
        ].join("\n"),

        "py_pkg/runner.py": [
            "from .calc import score_order, format_banner",
            "",
            "def run_batch(amounts):",
            "    total = sum(score_order(a, 1) for a in amounts)",
            '    return format_banner("batch", total)',
            "",
        ].join("\n"),

        "py_pkg/other.py": [
            "def score_order(x):",
            "    return x + 99",
            "",
        ].join("\n"),

        // Polyglot Luau modules for AST-scoped rename (local function + internal caller + unrelated file)
        "game/math.luau": [
            "local function applyBoost(points: number, mult: number): number",
            "    return points * mult",
            "end",
            "",
            "local function computeFinalScore(points: number): number",
            "    local clamped = math.max(0, points)",
            "    return applyBoost(clamped, 2)",
            "end",
            "",
            "return {",
            "    computeFinalScore = computeFinalScore,",
            "}",
            "",
        ].join("\n"),

        "game/init.luau": [
            "local MathUtil = require(script.math)",
            "",
            "local Game = {}",
            "function Game.init(base: number): number",
            "    return MathUtil.computeFinalScore(base)",
            "end",
            "return Game",
            "",
        ].join("\n"),

        "game/other.luau": [
            "local function applyBoost(v: number): number",
            "    return v + 10",
            "end",
            "return applyBoost",
            "",
        ].join("\n"),
    };

    writeFiles(root, files);
    return files;
}

/**
 * Run the deterministic v4 refactor & batch evaluation suite.
 */
export async function runRefactorEval({ gate = false, json = false, thresholds = DEFAULT_THRESHOLDS } = {}) {
    const repoDir = mkdtempSync(join(tmpdir(), "plexer-refactor-eval-"));
    try {
        buildPolyglotRefactorCorpus(repoDir);
        const ctxDir = contextDirFor(repoDir);
        await buildGraph(repoDir, { contextDir: ctxDir, force: true });
        await warmAstGuardGrammars(["a.js", "a.ts", "a.py", "a.luau"]);

        const checks = [];
        const record = (id, ok, detail = "") => {
            checks.push({ id, ok: Boolean(ok), detail });
        };

        let plexerToolCalls = 0;
        let baselineToolCalls = 0;
        let plexerTokens = 0;
        let baselineTokens = 0;

        // Helper to count raw baseline tokens when an agent must read full files and rewrite them
        const readFullTokens = (rels) =>
            rels.reduce((sum, rel) => {
                const abs = join(repoDir, rel);
                return sum + (existsSync(abs) ? estimateTokens(readFileSync(abs, "utf8")) : 0);
            }, 0);

        // ===================================================================
        // 1. `plexer rename` — Multi-file JS/TS + Disambiguation + Python + Luau
        // ===================================================================
        const tRename0 = performance.now();

        // 1a. Ambiguous bare rename MUST fail safely with candidate list
        const ambigRes = await applyPlexerRename(repoDir, "computeRate", "calculateRate", { contextDir: ctxDir });
        record(
            "rename.ambiguous_rejected",
            ambigRes.ok === false && ambigRes.ambiguous === true && (ambigRes.candidates?.length ?? 0) >= 3,
            `ambiguous=${ambigRes.ambiguous}, candidates=${ambigRes.candidates?.length ?? 0}`,
        );

        // 1b. Qualified JS/TS rename across 3 connected files (leaving shipping, shadow, unrelated test, comments/strings intact)
        const jsRenameFiles = [
            "src/billing/rate.js",
            "src/api/checkout.ts",
            "src/reports/summary.js",
            "src/shipping/rate.js",
            "src/billing/shadow.js",
            "test/unrelated.test.js",
        ];
        const baselineJsRenameRead = readFullTokens(jsRenameFiles);
        const jsRen = await applyPlexerRename(repoDir, "src/billing/rate.js:computeRate", "calculateRate", { contextDir: ctxDir });
        const jsRateText = readFileSync(join(repoDir, "src/billing/rate.js"), "utf8");
        const tsCheckoutText = readFileSync(join(repoDir, "src/api/checkout.ts"), "utf8");
        const jsSummaryText = readFileSync(join(repoDir, "src/reports/summary.js"), "utf8");
        const jsShippingText = readFileSync(join(repoDir, "src/shipping/rate.js"), "utf8");
        const jsShadowText = readFileSync(join(repoDir, "src/billing/shadow.js"), "utf8");
        const jsUnrelatedText = readFileSync(join(repoDir, "test/unrelated.test.js"), "utf8");

        record("rename.js_ts_applied", jsRen.ok === true && jsRen.filesChanged === 3, `filesChanged=${jsRen.filesChanged}`);
        record(
            "rename.js_ts_updated_refs",
            jsRateText.includes("export function calculateRate(") &&
                tsCheckoutText.includes("import { calculateRate,") &&
                tsCheckoutText.includes("calculateRate(order.subtotal") &&
                jsSummaryText.includes("calculateRate(item.subtotal"),
            "all 3 connected JS/TS files updated",
        );
        const disambiguationSafe =
            jsShippingText.includes("export function computeRate(weightKg") &&
            !jsShippingText.includes("calculateRate") &&
            jsShadowText.includes("const computeRate = clampCurrency(raw)") &&
            !jsShadowText.includes("calculateRate") &&
            jsUnrelatedText.includes("function computeRate(x)") &&
            !jsUnrelatedText.includes("calculateRate") &&
            jsRateText.includes('RATE_LABEL = "computeRate"') &&
            jsRateText.includes("// Primary billing engine — computeRate");
        record(
            "rename.disambiguation_and_literal_safety",
            disambiguationSafe,
            "unrelated symbols, shadowed local, string literal, and comment preserved",
        );

        // Accounting: baseline = 1 grep + 6 file reads to disambiguate + 3 edits; plexer = 1 rename call
        baselineToolCalls += 1 + jsRenameFiles.length + 3;
        plexerToolCalls += 1;
        baselineTokens += baselineJsRenameRead + 120 + 3 * 45;
        plexerTokens += estimateTokens(JSON.stringify({ ok: jsRen.ok, filesChanged: jsRen.filesChanged, files: jsRen.files }));

        // 1c. Python multi-file rename
        const pyBaselineRead = readFullTokens(["py_pkg/calc.py", "py_pkg/runner.py", "py_pkg/other.py"]);
        const pyRen = await applyPlexerRename(repoDir, "py_pkg/calc.py:score_order", "grade_order", { contextDir: ctxDir });
        const pyCalcText = readFileSync(join(repoDir, "py_pkg/calc.py"), "utf8");
        const pyRunnerText = readFileSync(join(repoDir, "py_pkg/runner.py"), "utf8");
        const pyOtherText = readFileSync(join(repoDir, "py_pkg/other.py"), "utf8");
        record(
            "rename.python_polyglot",
            pyRen.ok === true &&
                pyRen.filesChanged === 2 &&
                pyCalcText.includes("def grade_order(") &&
                pyRunnerText.includes("from .calc import grade_order") &&
                pyRunnerText.includes("grade_order(a, 1)") &&
                pyOtherText.includes("def score_order(x):"),
            `filesChanged=${pyRen.filesChanged}`,
        );
        baselineToolCalls += 1 + 3 + 2;
        plexerToolCalls += 1;
        baselineTokens += pyBaselineRead + 80 + 2 * 35;
        plexerTokens += estimateTokens(JSON.stringify({ ok: pyRen.ok, filesChanged: pyRen.filesChanged }));

        // 1d. Luau AST-scoped rename (renames def + call site in game/math.luau, leaves unrelated game/other.luau untouched)
        const luauBaselineRead = readFullTokens(["game/math.luau", "game/other.luau"]);
        const luauRen = await applyPlexerRename(repoDir, "game/math.luau:applyBoost", "applyBonus", { contextDir: ctxDir });
        const luauMathText = readFileSync(join(repoDir, "game/math.luau"), "utf8");
        const luauOtherText = readFileSync(join(repoDir, "game/other.luau"), "utf8");
        record(
            "rename.luau_polyglot",
            luauRen.ok === true &&
                luauRen.filesChanged === 1 &&
                luauRen.totalSites === 2 &&
                luauMathText.includes("local function applyBonus(") &&
                luauMathText.includes("return applyBonus(clamped, 2)") &&
                luauOtherText.includes("local function applyBoost("),
            `filesChanged=${luauRen.filesChanged}, sites=${luauRen.totalSites}`,
        );
        baselineToolCalls += 1 + 2 + 1;
        plexerToolCalls += 1;
        baselineTokens += luauBaselineRead + 60 + 35;
        plexerTokens += estimateTokens(JSON.stringify({ ok: luauRen.ok, filesChanged: luauRen.filesChanged }));

        const renameMs = Number((performance.now() - tRename0).toFixed(2));

        // ===================================================================
        // 2. `plexer move` — Cross-directory move + AST imports + Doc/Manifest/CI links
        // ===================================================================
        const moveAffectedFiles = [
            "src/billing/rate.js",
            "src/api/checkout.ts",
            "src/reports/summary.js",
            "src/billing/shadow.js",
            "README.md",
            "package.json",
            ".github/workflows/ci.yml",
        ];
        const moveBaselineRead = readFullTokens(moveAffectedFiles);
        const tMove0 = performance.now();
        const moveRes = await runCliCaptured(["move", "src/billing/rate.js", "src/core/pricing/rate.js"], { cwd: repoDir });
        const moveMs = Number((performance.now() - tMove0).toFixed(2));

        await ensureFreshGraph(repoDir, { contextDir: ctxDir });
        const graphAfterMove = loadGraphCached(ctxDir);
        const linkAudit = inspectArtifactLinks(repoDir, graphAfterMove);
        const brokenLinksAfterMove = linkAudit.broken.length;

        const readmeAfter = readFileSync(join(repoDir, "README.md"), "utf8");
        const pkgAfter = JSON.parse(readFileSync(join(repoDir, "package.json"), "utf8"));
        const ciAfter = readFileSync(join(repoDir, ".github/workflows/ci.yml"), "utf8");
        const checkoutAfterMove = readFileSync(join(repoDir, "src/api/checkout.ts"), "utf8");
        const summaryAfterMove = readFileSync(join(repoDir, "src/reports/summary.js"), "utf8");
        const shadowAfterMove = readFileSync(join(repoDir, "src/billing/shadow.js"), "utf8");

        record(
            "move.files_relocated",
            moveRes.exitCode === 0 &&
                !existsSync(join(repoDir, "src/billing/rate.js")) &&
                existsSync(join(repoDir, "src/core/pricing/rate.js")),
            `exit=${moveRes.exitCode}`,
        );
        record(
            "move.ast_imports_rewritten",
            checkoutAfterMove.includes("../core/pricing/rate.js") &&
                summaryAfterMove.includes("../core/pricing/rate.js") &&
                shadowAfterMove.includes("../core/pricing/rate.js"),
            "all 3 code importers rewritten",
        );
        record(
            "move.artifacts_rewritten",
            readmeAfter.includes("src/core/pricing/rate.js") &&
                !readmeAfter.includes("src/billing/rate.js") &&
                pkgAfter.main === "src/core/pricing/rate.js" &&
                ciAfter.includes("src/core/pricing/rate.js"),
            "README.md + package.json + CI workflow updated",
        );
        record("move.zero_broken_links", brokenLinksAfterMove === 0, `broken=${brokenLinksAfterMove}`);

        // Accounting: baseline = 1 grep + 7 reads + 1 mv + 6 edits; plexer = 1 move call
        baselineToolCalls += 1 + moveAffectedFiles.length + 1 + 6;
        plexerToolCalls += 1;
        baselineTokens += moveBaselineRead + 140 + 6 * 40;
        plexerTokens += estimateTokens(moveRes.stdout) + 25;

        // ===================================================================
        // 3. `plexer patch` — Valid symbol replacement + Syntax-error rollback
        // ===================================================================
        const tPatch0 = performance.now();
        const checkoutBaselineRead = readFullTokens(["src/api/checkout.ts"]);
        const validPatchCode = [
            "export function buildCheckoutTotal(order: OrderInput): number {",
            "    const rated = calculateRate(order.subtotal, order.region);",
            "    const handling = rated > 100 ? 0 : 5;",
            "    return rated + handling;",
            "}",
        ].join("\n");
        const patchOk = await applyPlexerPatch(repoDir, "src/api/checkout.ts:buildCheckoutTotal", {
            body: validPatchCode,
            contextDir: ctxDir,
        });
        const checkoutAfterValidPatch = readFileSync(join(repoDir, "src/api/checkout.ts"), "utf8");
        record(
            "patch.valid_symbol_replace",
            patchOk.ok === true &&
                checkoutAfterValidPatch.includes("const handling = rated > 100 ? 0 : 5;") &&
                checkoutAfterValidPatch.includes("export function formatCheckoutSummary"),
            `ok=${patchOk.ok}`,
        );

        // Invalid syntax patch MUST fail and leave disk file 100% byte-identical
        const brokenCode = "export function buildCheckoutTotal(order: OrderInput {\n    return ;\n";
        const patchBad = await applyPlexerPatch(repoDir, "src/api/checkout.ts:buildCheckoutTotal", {
            body: brokenCode,
            contextDir: ctxDir,
        });
        const checkoutAfterBadPatch = readFileSync(join(repoDir, "src/api/checkout.ts"), "utf8");
        const syntaxRollbackIntact = patchBad.ok === false && checkoutAfterBadPatch === checkoutAfterValidPatch;
        record(
            "patch.syntax_error_rollback",
            syntaxRollbackIntact,
            `rejected=${patchBad.ok === false}, byteIdentical=${checkoutAfterBadPatch === checkoutAfterValidPatch}`,
        );
        const patchMs = Number((performance.now() - tPatch0).toFixed(2));

        // Accounting: baseline = 1 full-file read + 1 edit repeating old+new block; plexer = 1 patch call
        baselineToolCalls += 2;
        plexerToolCalls += 1;
        baselineTokens += checkoutBaselineRead + estimateTokens(validPatchCode) * 2;
        plexerTokens += estimateTokens(validPatchCode) + estimateTokens(patchOk.diff || "");

        // ===================================================================
        // 4. `plexer batch` — Multi-op single invocation (read + grep + callers + patch)
        // ===================================================================
        const batchBaselineRead = readFullTokens([
            "src/core/pricing/rate.js",
            "src/api/checkout.ts",
            "src/reports/summary.js",
        ]);
        const tBatch0 = performance.now();
        const batchPayload = JSON.stringify([
            { op: "read", target: "src/api/checkout.ts:buildCheckoutTotal" },
            { op: "grep", args: ["calculateRate", "--in", "src"] },
            { op: "callers", args: ["calculateRate"] },
            { op: "read", target: "src/core/pricing/rate.js:calculateRate" },
        ]);
        const batchRes = await runCliCaptured(["batch", batchPayload], { cwd: repoDir });
        const batchMs = Number((performance.now() - tBatch0).toFixed(2));

        record(
            "batch.multi_op_single_invocation",
            batchRes.exitCode === 0 &&
                batchRes.stdout.includes("buildCheckoutTotal") &&
                batchRes.stdout.includes("calculateRate") &&
                batchRes.stdout.includes("src/api/checkout.ts") &&
                batchRes.stdout.includes("src/reports/summary.js"),
            `exit=${batchRes.exitCode}, bytes=${Buffer.byteLength(batchRes.stdout, "utf8")}`,
        );

        // Accounting: baseline = 4 separate calls reading full files + grep; plexer = 1 batch invocation
        baselineToolCalls += 4;
        plexerToolCalls += 1;
        baselineTokens += batchBaselineRead + 120;
        plexerTokens += estimateTokens(batchRes.stdout);

        // ===================================================================
        // Final Tree-sitter syntax verification across ALL mutated code files
        // ===================================================================
        const verifySyntaxFiles = [
            "src/core/pricing/rate.js",
            "src/api/checkout.ts",
            "src/reports/summary.js",
            "src/billing/shadow.js",
            "src/shipping/rate.js",
            "test/unrelated.test.js",
            "py_pkg/calc.py",
            "py_pkg/runner.py",
            "py_pkg/other.py",
            "game/math.luau",
            "game/init.luau",
            "game/other.luau",
        ];
        let syntaxRegressions = 0;
        for (const rel of verifySyntaxFiles) {
            const text = readFileSync(join(repoDir, rel), "utf8");
            const syn = inspectSyntaxErrorsSync(rel, text);
            if (syn && syn.errorCount > 0) syntaxRegressions += syn.errorCount;
        }
        record("syntax.zero_regressions", syntaxRegressions === 0, `checked=${verifySyntaxFiles.length}, errors=${syntaxRegressions}`);

        const passedChecks = checks.filter((c) => c.ok).length;
        const exactness = Number((passedChecks / checks.length).toFixed(4));
        const totalMs = Number((renameMs + moveMs + patchMs + batchMs).toFixed(2));
        const toolCallReductionPct = Number((((baselineToolCalls - plexerToolCalls) / baselineToolCalls) * 100).toFixed(1));
        const tokenSavingsPct = Number((((baselineTokens - plexerTokens) / baselineTokens) * 100).toFixed(1));

        const failures = [];
        if (exactness < thresholds.minExactness) {
            const failedIds = checks.filter((c) => !c.ok).map((c) => `${c.id}(${c.detail})`);
            failures.push(`exactness=${(exactness * 100).toFixed(1)}% < 100% [${failedIds.join(", ")}]`);
        }
        if (brokenLinksAfterMove > thresholds.maxBrokenLinks) {
            failures.push(`brokenLinksAfterMove=${brokenLinksAfterMove} > ${thresholds.maxBrokenLinks}`);
        }
        if (!syntaxRollbackIntact) {
            failures.push("syntax error patch rollback failed");
        }
        if (!disambiguationSafe) {
            failures.push("rename disambiguation safety violated");
        }
        if (syntaxRegressions > thresholds.maxSyntaxRegressions) {
            failures.push(`syntaxRegressions=${syntaxRegressions} > ${thresholds.maxSyntaxRegressions}`);
        }
        if (toolCallReductionPct < thresholds.minToolCallReductionPct) {
            failures.push(`toolCallReductionPct=${toolCallReductionPct}% < ${thresholds.minToolCallReductionPct}%`);
        }
        if (tokenSavingsPct < thresholds.minTokenSavingsPct) {
            failures.push(`tokenSavingsPct=${tokenSavingsPct}% < ${thresholds.minTokenSavingsPct}%`);
        }

        const passed = failures.length === 0;
        const result = {
            exactness,
            passedChecks,
            totalChecks: checks.length,
            totalMs,
            primitives: {
                rename: { latencyMs: renameMs, languages: ["js", "ts", "py", "luau"], disambiguationSafe },
                move: { latencyMs: moveMs, brokenLinksAfterMove },
                patch: { latencyMs: patchMs, syntaxRollbackIntact },
                batch: { latencyMs: batchMs, opsInSingleCall: 4 },
            },
            syntaxCheckedFiles: verifySyntaxFiles.length,
            syntaxRegressions,
            savings: {
                plexerToolCalls,
                baselineToolCalls,
                toolCallReductionPct,
                plexerTokens,
                baselineTokens,
                tokenSavingsPct,
            },
            checks,
            thresholds,
            gate: { enforced: gate, passed, failures },
        };

        if (!json) {
            console.log("# Refactor & Batch Eval (JS / TS / Python / Luau)");
            console.log(
                `Exactness: ${(exactness * 100).toFixed(1)}% (${passedChecks}/${checks.length}) | ` +
                    `Total=${totalMs}ms (rename=${renameMs}ms, move=${moveMs}ms, patch=${patchMs}ms, batch=${batchMs}ms)`,
            );
            console.log(
                `Safety:    disambiguationSafe=${disambiguationSafe} | brokenLinksAfterMove=${brokenLinksAfterMove} | ` +
                    `syntaxRollbackIntact=${syntaxRollbackIntact} | syntaxRegressions=${syntaxRegressions}`,
            );
            console.log(
                `Savings:   toolCalls ${baselineToolCalls} -> ${plexerToolCalls} (-${toolCallReductionPct}%) | ` +
                    `estTokens ${baselineTokens} -> ${plexerTokens} (-${tokenSavingsPct}%)`,
            );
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
        rmSync(repoDir, { recursive: true, force: true });
    }
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) {
    const args = process.argv.slice(2);
    if (args.includes("--help") || args.includes("-h")) {
        console.log("Usage: node bench/refactor-eval.js [--gate] [--json] [--help]");
        process.exit(0);
    }
    const gate = args.includes("--gate");
    const json = args.includes("--json");
    const res = await runRefactorEval({ gate, json });
    if (json) console.log(JSON.stringify(res, null, 2));
    if (gate && !res.gate.passed) process.exit(1);
}
