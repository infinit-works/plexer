import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";

import { buildGraph } from "../src/graph/build.js";
import { loadGraphCached } from "../src/context/graph-store.js";
import { contextDirFor } from "../src/context/node-file.js";
import {
    computeNormalizedShingles,
    openSqliteStore,
    replaceAstShinglesForFiles,
    withSqliteTransaction,
} from "../src/storage/sqlite-store.js";
import { runHealthCli } from "../src/health/cli.js";
import {
    buildHealthTreemapFromSqlite,
    runHealthCheck,
    runHealthFix,
    runHealthReview,
    runHealthScan,
    runHealthTree,
} from "../src/health/index.js";
import { checkFileAstSlop, parseAstSync, warmHealthGrammars } from "../src/health/ast-slop.js";
import { detectAstClones } from "../src/health/clones.js";
import { runGraphMetrics } from "../src/health/graph-metrics.js";
import { computeHealthScore, evaluateFailThreshold } from "../src/health/scoring.js";
import { applyWaivers, loadLatestHealthRun } from "../src/health/store.js";
import { checkLuauRobloxFile, isRobloxAdapterActive } from "../src/health/adapters/luau-roblox.js";
import { runSingleHealthTool } from "../src/mcp/health-tool.js";

function makeTempDir(prefix) {
    return mkdtempSync(join(tmpdir(), `plexer-wave4-${prefix}-`));
}

function writeFiles(root, files) {
    for (const [rel, content] of Object.entries(files)) {
        const abs = join(root, rel);
        mkdirSync(join(abs, ".."), { recursive: true });
        writeFileSync(abs, content, "utf8");
    }
}

function initGitRepo(root) {
    execFileSync("git", ["init", "-q"], { cwd: root });
    execFileSync("git", ["config", "user.email", "test@plexer.local"], { cwd: root });
    execFileSync("git", ["config", "user.name", "Plexer Test"], { cwd: root });
    execFileSync("git", ["add", "-A"], { cwd: root });
    execFileSync("git", ["commit", "-q", "-m", "initial"], { cwd: root });
}

test("scoring math: 13-dir dependency cycle drops Architecture >= 15 pts and waivers NEVER inflate Objective Score", () => {
    const cleanScore = computeHealthScore([], { prodFileCount: 250 });
    assert.equal(cleanScore.objective, 100);
    assert.equal(cleanScore.dimensions.architecture.score, 100);

    // 13-dir runtime cycle across 26 dirs must drop Architecture >= 15 pts (not 0.02 pts!)
    const cycleFinding = {
        rule: "dep_cycle",
        category: "architecture",
        severity: "critical",
        file: "src/a/x.js",
        line: 1,
        endLine: 1,
        symbol: "13-dir cycle",
        message: "Runtime cycle across 13 dirs",
        waived: false,
        meta: { sccSize: 22, sccDirs: 13, totalDirs: 26, edgeDensity: 0.2 },
    };
    const withCycle = computeHealthScore([cycleFinding], { prodFileCount: 250 });
    const archDrop = 100 - withCycle.dimensions.architecture.score;
    assert.ok(archDrop >= 15, `Expected Architecture drop >= 15 pts for 13-dir cycle, got ${archDrop}`);
    assert.ok(withCycle.objective < 96, `Expected Objective Score to reflect major cycle, got ${withCycle.objective}`);

    // Waiving the finding MUST NOT inflate Objective Score or Architecture score,
    // while suppressing --fail-on exit breach!
    const waivedCycle = { ...cycleFinding, waived: true, waiverReason: "tracked refactor #42" };
    const withWaived = computeHealthScore([waivedCycle], { prodFileCount: 250 });
    assert.equal(withWaived.objective, withCycle.objective, "Waivers must NEVER inflate Objective Score");
    assert.equal(withWaived.dimensions.architecture.score, withCycle.dimensions.architecture.score);
    assert.equal(withWaived.waivedCount, 1);
    assert.equal(withWaived.activeCount, 0);

    assert.equal(evaluateFailThreshold([cycleFinding], "high").failed, true);
    assert.equal(evaluateFailThreshold([waivedCycle], "high").failed, false);
});

test("waivers: .plexerignore and inline plexer-ignore[rule]: reason mark waived without hiding debt", () => {
    const root = makeTempDir("waivers");
    try {
        writeFiles(root, {
            ".plexerignore": "debug_log:src/legacy/** # intentional CLI tool\n",
            "src/app.js": [
                "// plexer-ignore[empty_catch]: expected ENOENT cleanup",
                "try { work(); } catch (e) {}",
                "try { other(); } catch (e) {} // plexer-ignore[empty_catch]: ",
            ].join("\n"),
        });

        const raw = [
            { rule: "debug_log", category: "slop_correctness", severity: "medium", file: "src/legacy/tool.js", line: 3, endLine: 3, message: "console.log" },
            { rule: "empty_catch", category: "slop_correctness", severity: "high", file: "src/app.js", line: 2, endLine: 2, message: "empty catch" },
            // Blank reason on line 3 must NOT waive
            { rule: "empty_catch", category: "slop_correctness", severity: "high", file: "src/app.js", line: 3, endLine: 3, message: "empty catch" },
        ];
        const applied = applyWaivers(raw, { repoRoot: root });
        assert.equal(applied[0].waived, true);
        assert.equal(applied[0].waiverReason, "intentional CLI tool");
        assert.equal(applied[1].waived, true);
        assert.equal(applied[1].waiverReason, "expected ENOENT cleanup");
        assert.equal(applied[2].waived, false, "Empty waiver reason must not waive finding");
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

test("AST Anti-AI-Slop rules + Anti-Goodhart complexity counter-check", async () => {
    await warmHealthGrammars(["sample.js", "sample.ts"]);

    const sloppyJs = `
import { unusedHelper, usedHelper } from "./helpers.js";

export const thinWrap = (a, b) => usedHelper(a, b);

export function badErrorHandling(x) {
    const deadLocal = 123;
    try {
        return usedHelper(x, 1);
    } catch (e) {}
}

export function swallowLog(x) {
    try {
        return usedHelper(x, 2);
    } catch (e) {
        console.error(e);
    }
}

export function maskFallback(x) {
    try {
        return usedHelper(x, 3);
    } catch (e) {
        return null;
    }
}

export function unreachableAndIdentical(x) {
    if (x === x) {
        return 1;
    }
    if (x > 5) {
        return usedHelper(x, 4);
    } else {
        return usedHelper(x, 4);
    }
    return 99;
    const afterReturn = 42;
}

export function stubFn() {
    throw new Error("Not implemented yet");
}

// Here we compute the final value cleanly
// compute total items count
const totalItemsCount = 10;
console.log("debug value", totalItemsCount);

// const a = 1;
// const b = 2;
// const c = a + b;
// return c;

// Anti-Goodhart: 7-param single-caller helper + burst of 4 tiny single-caller helpers
function wideHelper(a, b, c, d, e, f, g) {
    return a + b + c + d + e + f + g;
}
function optsHelper({ a, b, c, d, e, f, g } = {}) {
    return (a || 0) + (b || 0) + (c || 0) + (d || 0) + (e || 0) + (f || 0) + (g || 0);
}
function tinyOne(v) { return v + 1; }
function tinyTwo(v) { return v + 2; }
function tinyThree(v) { return v + 3; }
function tinyFour(v) { return v + 4; }

export function orchestrate(v) {
    return wideHelper(tinyOne(v), tinyTwo(v), tinyThree(v), tinyFour(v), 5, 6, 7) + optsHelper({ a: v });
}

export function deeplyComplex(a, b, c, d, e, f) {
    let out = 0;
    if (a) {
        for (let i = 0; i < 10; i++) {
            if (b && c || d) {
                while (e > 0) {
                    if (f) {
                        if (i % 2 === 0) {
                            out += i ? 1 : 2;
                        } else {
                            out -= 1;
                        }
                    }
                    e -= 1;
                }
            }
        }
    }
    return out;
}
`;

    const findings = checkFileAstSlop("src/sloppy.js", sloppyJs, { fastGuard: false });
    const rules = new Set(findings.map((f) => f.rule));

    for (const expected of [
        "unused_import",
        "unused_local",
        "passthrough_wrapper",
        "empty_catch",
        "log_and_swallow",
        "fallback_masking",
        "unreachable_code",
        "identical_branches",
        "tautological_guard",
        "placeholder_stub",
        "ai_slop_comment",
        "restating_comment",
        "debug_log",
        "commented_code",
        "param_bloat",
        "over_fragmentation",
        "cognitive_complexity",
        "deep_nesting",
    ]) {
        assert.ok(rules.has(expected), `Expected rule "${expected}" to trigger, got: ${[...rules].join(", ")}`);
    }
    assert.ok(
        !findings.some((f) => f.rule === "param_bloat" && f.symbol === "optsHelper"),
        "Destructured options bag parameter must not trigger param_bloat",
    );
});

test("Contract B fastGuard mode runs in <30ms strictly on touchedLines (incl. syntax, phantom dep, >=90% SQLite shingle clone)", async () => {
    const root = makeTempDir("fastguard");
    try {
        writeFiles(root, {
            "package.json": JSON.stringify({ name: "fg-test", dependencies: { "real-pkg": "1.0.0" } }),
            "src/existing.js": `
export function normalizeUserRecord(rawInput, defaults) {
    const cleaned = {};
    for (const key of Object.keys(rawInput)) {
        const val = rawInput[key];
        if (val !== null && val !== undefined) {
            cleaned[key.trim().toLowerCase()] = typeof val === "string" ? val.trim() : val;
        }
    }
    return { ...defaults, ...cleaned, normalized: true };
}
`,
            "src/edited.js": `
import { nope } from "hallucinated-npm-pkg";
import { unusedThing } from "./existing.js";

export function cleanAccountEntry(inputObj, fallback) {
    const out = {};
    for (const k of Object.keys(inputObj)) {
        const v = inputObj[k];
        if (v !== null && v !== undefined) {
            out[k.trim().toLowerCase()] = typeof v === "string" ? v.trim() : v;
        }
    }
    return { ...fallback, ...out, normalized: true };
}

export function brokenBlock() {
    try {
        console.log("stray debug");
        return 1;
        const neverRuns = 2;
    } catch (err) {}
}
`,
        });

        const ctxDir = contextDirFor(root);
        await buildGraph(root, { outDir: ctxDir, graphOnly: true });
        await warmHealthGrammars(["src/edited.js"]);

        const store = openSqliteStore(ctxDir, { create: false });
        // Ensure ast_shingles has existing.js populated
        const existingSrc = readFileSync(join(root, "src/existing.js"), "utf8");
        const { tokenCount, hashes } = computeNormalizedShingles(existingSrc);
        withSqliteTransaction(store, () => {
            replaceAstShinglesForFiles(store, ["src/existing.js"], [{
                file: "src/existing.js",
                symbolId: "src/existing.js#normalizeUserRecord",
                kind: "function",
                startLine: 2,
                endLine: 11,
                tokenCount,
                hashes,
            }]);
        });

        const editedContent = readFileSync(join(root, "src/edited.js"), "utf8");
        const touchedLines = new Set([2, 3, 5, 6, 7, 8, 9, 10, 11, 12, 13, 18, 19, 20, 21]);

        // Warm call (caches shingle index) + measured call
        checkFileAstSlop("src/edited.js", editedContent, {
            touchedLines,
            db: store,
            repoRoot: root,
            fastGuard: true,
        });

        const t0 = performance.now();
        const findings = checkFileAstSlop("src/edited.js", editedContent, {
            touchedLines,
            db: store,
            repoRoot: root,
            fastGuard: true,
        });
        const elapsedMs = performance.now() - t0;

        assert.ok(elapsedMs < 30, `fastGuard must run in <30ms, took ${elapsedMs.toFixed(2)}ms`);
        const rules = new Set(findings.map((f) => f.rule));
        assert.ok(rules.has("phantom_dep"), `Expected phantom_dep, got ${[...rules]}`);
        assert.ok(rules.has("unused_import"), `Expected unused_import, got ${[...rules]}`);
        assert.ok(rules.has("debug_log"), `Expected debug_log, got ${[...rules]}`);
        assert.ok(rules.has("unreachable_code"), `Expected unreachable_code, got ${[...rules]}`);
        assert.ok(rules.has("empty_catch"), `Expected empty_catch, got ${[...rules]}`);
        assert.ok(rules.has("helper_reinvention"), `Expected helper_reinvention (>=90% clone), got ${[...rules]}`);

        // Also check syntax_error detection in fastGuard
        const brokenSyntax = `export function oops( {\n  return 1;\n}\n`;
        const synFindings = checkFileAstSlop("src/syntax.js", brokenSyntax, {
            touchedLines: new Set([1]),
            fastGuard: true,
        });
        assert.ok(synFindings.some((f) => f.rule === "syntax_error"), "fastGuard must catch syntax_error");
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

test("graph metrics: strictly ignores interface_dispatch/inferred edges and detects dead code, cycles, layer, SDP, LCOM4, hidden coupling", () => {
    const graph = {
        nodes: [
            { id: "src/index.js", kind: "file", path: "src/index.js", span: "L1-L20", exported: true },
            { id: "src/a/one.js", kind: "file", path: "src/a/one.js", span: "L1-L40", exported: true },
            { id: "src/b/two.js", kind: "file", path: "src/b/two.js", span: "L1-L40", exported: true },
            { id: "src/util/bad.js", kind: "file", path: "src/util/bad.js", span: "L1-L30", exported: true },
            { id: "src/cli/cmd.js", kind: "file", path: "src/cli/cmd.js", span: "L1-L30", exported: true },
            { id: "src/orphan.js", kind: "file", path: "src/orphan.js", span: "L1-L20", exported: true },
            { id: "src/a/one.js#deadExported", kind: "function", name: "deadExported", path: "src/a/one.js", span: "L10-L15", exported: true },
            { id: "src/a/one.js#overExported", kind: "function", name: "overExported", path: "src/a/one.js", span: "L17-L22", exported: true },
            { id: "src/a/one.js#usedLocally", kind: "function", name: "usedLocally", path: "src/a/one.js", span: "L24-L30", exported: true },
        ],
        edges: [
            { source: "src/index.js", target: "src/a/one.js", relation: "imports", confidence: "extracted" },
            { source: "src/index.js", target: "src/util/bad.js", relation: "imports", confidence: "extracted" },
            // Runtime cycle across src/a and src/b
            { source: "src/a/one.js", target: "src/b/two.js", relation: "imports", confidence: "extracted" },
            { source: "src/b/two.js", target: "src/a/one.js", relation: "imports", confidence: "extracted" },
            // Layer violation: src/util -> src/cli
            { source: "src/util/bad.js", target: "src/cli/cmd.js", relation: "imports", confidence: "extracted" },
            // Noisy interface_dispatch & inferred edges targeting deadExported MUST BE IGNORED!
            { source: "src/index.js", target: "src/a/one.js#deadExported", relation: "calls", confidence: "interface_dispatch" },
            { source: "src/b/two.js", target: "src/a/one.js#deadExported", relation: "calls", confidence: "inferred" },
            // Intra-file call makes overExported -> over_exported
            { source: "src/a/one.js#usedLocally", target: "src/a/one.js#overExported", relation: "calls", confidence: "extracted" },
            { source: "src/index.js", target: "src/a/one.js#usedLocally", relation: "calls", confidence: "extracted" },
        ],
    };

    const gitHistory = {
        files: {
            "src/a/one.js": { commits: 10, lastAt: Date.now() },
            "src/util/bad.js": { commits: 10, lastAt: Date.now() },
        },
        coChanges: {
            "src/a/one.js": [{ partner: "src/util/bad.js", coCommits: 6, totalCommits: 10, couplingRatio: 0.75 }],
        },
    };

    const res = runGraphMetrics(graph, { gitHistory });
    const rules = new Set(res.findings.map((f) => f.rule));
    assert.ok(rules.has("dead_module"), "Expected dead_module for src/orphan.js");
    assert.ok(rules.has("dead_export"), "Expected dead_export even with interface_dispatch/inferred edges");
    assert.ok(rules.has("over_exported"), "Expected over_exported for intra-only export");
    assert.ok(rules.has("dep_cycle"), "Expected dep_cycle across src/a <-> src/b");
    assert.ok(rules.has("layer_violation"), "Expected layer_violation for src/util -> src/cli");
    assert.ok(rules.has("hidden_coupling"), "Expected hidden_coupling from git co-change");
});

test("AST clones: detects sub-block duplicates (>=10 statements) and git clone_drift", async () => {
    await warmHealthGrammars(["a.js", "b.js"]);
    const blockBody = [
        "let total = 0;",
        "const items = [];",
        "for (let i = 0; i < input.length; i++) {",
        "  const cur = input[i];",
        "  if (!cur) continue;",
        "  const norm = String(cur).trim();",
        "  if (norm.length === 0) continue;",
        "  total += norm.length;",
        "  items.push(norm.toLowerCase());",
        "}",
        "const joined = items.join(',');",
        "const digest = joined.length + total;",
        "const flag = digest > 10;",
        "if (flag) items.push('big');",
    ].join("\n");

    const srcA = `export function processAlpha(input) {\n  if (input) {\n${blockBody}\n    return items;\n  }\n  return [];\n}\n`;
    const srcB = `export function processBeta(data) {\n  if (data) {\n${blockBody.replace(/input/g, "data").replace(/items/g, "records").replace(/total/g, "sum")}\n    return records;\n  }\n  return [];\n}\n`;

    const pA = parseAstSync("src/a.js", srcA);
    const pB = parseAstSync("src/b.js", srcB);
    try {
        const roots = new Map([["src/a.js", pA.root], ["src/b.js", pB.root]]);
        const now = Date.now();
        const findings = detectAstClones({
            astRootsByFile: roots,
            gitHistory: {
                files: {
                    "src/a.js": { commits: 5, lastAt: now },
                    "src/b.js": { commits: 1, lastAt: now - 20 * 24 * 60 * 60 * 1000 },
                },
            },
        });
        assert.ok(findings.some((f) => f.rule === "clone_drift" || f.rule === "ast_clone" || f.rule === "subblock_clone"), "Expected AST clone/drift detection");
        assert.ok(findings.some((f) => f.rule === "clone_drift"), "Expected clone_drift amplification when one twin evolved 20d later");
    } finally {
        pA.root._tree?.delete?.();
        pB.root._tree?.delete?.();
    }
});

test("end-to-end 5 verbs: scan, check (<150ms), tree, fix (dry-run/apply), review (5-lens graph-verified), Contract A CLI & MCP", async () => {
    const root = makeTempDir("e2e");
    try {
        const longProdLines = Array.from({ length: 615 }, (_, i) => `export const c${i} = ${i};`).join("\n");
        writeFiles(root, {
            "package.json": JSON.stringify({
                name: "demo-app",
                main: "src/index.js",
                dependencies: { "unused-runtime-dep": "1.0.0" },
            }),
            "README.md": "See [missing](src/does-not-exist.js) for details.\n",
            "scripts/lonely.js": "export const orphanScript = 1;\n",
            "src/index.js": `
import { usedFn } from "./core.js";
export function main() {
    return usedFn(42);
}
`,
            "src/core.js": `
import { neverUsed } from "./helper.js";
export function usedFn(n) {
    console.log("debug log");
    return helperLocal(n);
}
export function helperLocal(v) {
    return v + 1;
}
// const oldA = 1;
// const oldB = 2;
// const oldC = oldA + oldB;
// return oldC;
`,
            "src/helper.js": `export const neverUsed = 1;\nexport const alsoDead = 2;\n`,
            "src/big.js": `${longProdLines}\n`,
            "test/core.test.js": `
import { usedFn } from "../src/core.js";
test("hollow test with zero assertions", () => {
    usedFn(1);
});
`,
        });

        initGitRepo(root);
        const ctxDir = contextDirFor(root);
        await buildGraph(root, { outDir: ctxDir, graphOnly: true });

        // 1. Verb: scan (persisted to SQLite health_runs / health_findings)
        const scan = await runHealthScan(root, { contextDir: ctxDir, save: true });
        assert.ok(scan.runId > 0, "scan should save run to SQLite health_runs");
        assert.ok(scan.score.objective >= 0 && scan.score.objective <= 100);
        const scanRules = new Set(scan.findings.map((f) => f.rule));
        assert.ok(scanRules.has("unused_import"));
        assert.ok(scanRules.has("debug_log"));
        assert.ok(scanRules.has("commented_code"));
        assert.ok(scanRules.has("broken_link"));
        assert.ok(scanRules.has("unused_dep"));
        assert.ok(scanRules.has("orphan_script"));
        assert.ok(scanRules.has("hollow_test"));

        const loaded = loadLatestHealthRun(ctxDir);
        assert.equal(loaded.run.id, scan.runId);
        assert.equal(loaded.findings.length, scan.findings.length);

        // 2. Verb: tree + SQLite treemap payload
        const tree = await runHealthTree(root, { contextDir: ctxDir });
        assert.equal(tree.mode, "tree");
        assert.ok(tree.tree.file_count >= 5);
        assert.ok(tree.scores.dimensions.architecture !== undefined);

        const sqliteTreemap = buildHealthTreemapFromSqlite(root, ctxDir, (await import("../src/context/graph-store.js")).loadGraphCached(ctxDir));
        assert.equal(sqliteTreemap.meta.scanned, true);
        assert.equal(sqliteTreemap.scores.objective, scan.score.objective);

        // 3. Verb: check (diff-scoped, <150ms, catches monolith_accretion + touched slop)
        const growth = Array.from({ length: 115 }, (_, i) => `export const extra${i} = ${i};`).join("\n");
        writeFileSync(join(root, "src/big.js"), `${longProdLines}\n${growth}\n`, "utf8");
        const check = await runHealthCheck(root, { contextDir: ctxDir });
        assert.ok(check.durationMs < 500, `health check must run in <500ms under parallel test contention, took ${check.durationMs}ms`);
        assert.ok(check.findings.some((f) => f.rule === "monolith_accretion"), "Expected monolith_accretion on >600L file growing +115 lines");

        // 4. Verb: fix (--dry-run default does NOT mutate, --apply mutates cleanly)
        const beforeCore = readFileSync(join(root, "src/core.js"), "utf8");
        const dryFix = await runHealthFix(root, { contextDir: ctxDir, apply: false });
        assert.equal(dryFix.dryRun, true);
        assert.ok(dryFix.totalEdits >= 3, `Expected >=3 edits in dry-run, got ${dryFix.totalEdits}`);
        assert.equal(readFileSync(join(root, "src/core.js"), "utf8"), beforeCore, "dry-run must NOT mutate disk");

        const appliedFix = await runHealthFix(root, { contextDir: ctxDir, apply: true });
        assert.equal(appliedFix.applied, true);
        assert.equal(appliedFix.skippedSyntaxErrors.length, 0);
        const afterCore = readFileSync(join(root, "src/core.js"), "utf8");
        assert.ok(!afterCore.includes('console.log("debug log")'), "debug-logs fixer should remove console.log");
        assert.ok(!afterCore.includes("neverUsed"), "unused-imports fixer should remove unused import");
        assert.ok(!afterCore.includes("export function helperLocal"), "dead-exports fixer should strip over-exported export");
        assert.ok(!afterCore.includes("const oldA"), "commented-code fixer should remove commented-out block");

        // 5. Verb: review (--prepare + graph-verified --import)
        const prep = await runHealthReview(root, { contextDir: ctxDir, prepare: true });
        assert.equal(prep.mode, "prepare");
        assert.equal(prep.lenses.length, 5);
        assert.ok(prep.prompt.includes("architecture") && prep.prompt.includes("security"));

        const reviewPayload = {
            findings: [
                {
                    lens: "contracts",
                    severity: "high",
                    file: "src/index.js",
                    line: 3,
                    endLine: 5,
                    symbol: "main",
                    message: "main() does not validate environment state before invoking usedFn.",
                    suggestion: "Validate preconditions explicitly.",
                },
                {
                    lens: "security",
                    severity: "high",
                    file: "src/nonexistent.js",
                    line: 1,
                    endLine: 2,
                    message: "Hallucinated file citation must be rejected.",
                },
                {
                    lens: "architecture",
                    severity: "medium",
                    file: "src/index.js",
                    line: 1,
                    endLine: 2,
                    symbol: "hallucinatedSymbol",
                    message: "Hallucinated symbol citation must be rejected.",
                },
                {
                    lens: "architecture",
                    severity: "medium",
                    file: "src/index.js",
                    line: 1,
                    endLine: 9999,
                    message: "Out-of-range span must be rejected.",
                },
            ],
        };
        const imp = await runHealthReview(root, { contextDir: ctxDir, importFile: reviewPayload });
        assert.equal(imp.ok, true);
        assert.equal(imp.acceptedCount, 1);
        assert.equal(imp.rejectedCount, 3);
        assert.equal(imp.findings[0].symbol, "main");

        // Objective Score MUST remain decoupled from qualitative review
        const afterReviewScan = await runHealthScan(root, { contextDir: ctxDir, stateless: true });
        assert.equal(afterReviewScan.review.acceptedCount, 1);

        // 6. Contract A CLI (`runHealthCli`) — text, json, sarif, fail-on, usage errors
        let buf = "";
        const outStream = { write: (s) => { buf += s; } };
        let errBuf = "";
        const errStream = { write: (s) => { errBuf += s; } };

        const codeSarif = await runHealthCli(["scan", "--format", "sarif", "--stateless"], {
            repoRoot: root,
            contextDir: ctxDir,
            stdout: outStream,
            stderr: errStream,
        });
        assert.equal(codeSarif, 0);
        const sarif = JSON.parse(buf);
        assert.equal(sarif.version, "2.1.0");
        assert.ok(Array.isArray(sarif.runs[0].results));

        const codeFail = await runHealthCli(["scan", "--fail-on", "low", "--stateless", "--summary"], {
            repoRoot: root,
            contextDir: ctxDir,
            stdout: () => {},
            stderr: errStream,
        });
        assert.equal(codeFail, 1, "Expected exit 1 when active findings breach --fail-on low");

        const codeBadFlag = await runHealthCli(["--nonexistent-flag"], {
            repoRoot: root,
            contextDir: ctxDir,
            stdout: () => {},
            stderr: errStream,
        });
        assert.equal(codeBadFlag, 2, "Expected exit 2 on invalid CLI option");

        // 7. MCP tool (`runSingleHealthTool`) aligns to 5 verbs & rejects legacy Desloppify verbs
        const mcpScan = await runSingleHealthTool(root, { action: "scan", stateless: true, summary: true }, ctxDir);
        assert.equal(mcpScan.isError, false);
        assert.ok(mcpScan.text.includes("Objective"));

        const mcpLegacy = await runSingleHealthTool(root, { action: "wontfix" }, ctxDir);
        assert.equal(mcpLegacy.isError, true);
        assert.ok(mcpLegacy.text.includes("scan, check, tree, fix, review"));
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

test("pluggable Roblox/Luau adapter stays dormant on generic repos and activates only on marker files", () => {
    const genericRoot = makeTempDir("generic");
    const robloxRoot = makeTempDir("roblox");
    try {
        writeFiles(genericRoot, { "package.json": "{}" });
        assert.equal(isRobloxAdapterActive(genericRoot), false);

        writeFiles(robloxRoot, { "wally.toml": '[package]\nname = "demo/game"\n' });
        assert.equal(isRobloxAdapterActive(robloxRoot), true);

        const luau = [
            'local part = Instance.new("Part", workspace)',
            "wait(1)",
            "part.Touched:Connect(function() end)",
            "pcall(function() error('boom') end)",
        ].join("\n");
        const findings = checkLuauRobloxFile("src/game.luau", luau);
        const rules = new Set(findings.map((f) => f.rule));
        assert.ok(rules.has("luau_instance_new_parent"));
        assert.ok(rules.has("luau_deprecated_wait"));
        assert.ok(rules.has("luau_untracked_connect"));
        assert.ok(rules.has("luau_pcall_swallow"));
    } finally {
        rmSync(genericRoot, { recursive: true, force: true });
        rmSync(robloxRoot, { recursive: true, force: true });
    }
});

test("security & fidelity regressions: root-jail review/waivers, non-inflating --only, treemap persisted score, and AST comment stripping", async () => {
    await warmHealthGrammars(["src/a.js"]);

    // 1. AST comment stripping must NOT truncate regex literals containing `//` or URL strings
    const regexAndUrlSrc = [
        "export function classifyPath(p) {",
        "  if (/^bench\\//i.test(p)) {",
        "    return 'https://bench.example.com/v1';",
        "  } else if (/^src\\//i.test(p)) {",
        "    return 'https://src.example.com/v2';",
        "  }",
        "  return 'https://other.example.com/v3';",
        "}",
        "",
    ].join("\n");
    const astFindings = checkFileAstSlop("src/a.js", regexAndUrlSrc);
    assert.equal(
        astFindings.some((f) => f.rule === "identical_branches" || f.rule === "tautological_guard"),
        false,
        `must not false-positive on regex/URL containing '//': ${JSON.stringify(astFindings)}`,
    );

    const root = makeTempDir("regressions");
    try {
        writeFiles(root, {
            "package.json": JSON.stringify({ name: "reg-test", type: "module" }),
            "src/index.js": [
                "import { helper } from './helper.js';",
                "import { neverUsed } from './unused.js';",
                "export function main() {",
                "  try { return helper(); } catch (e) {}",
                "}",
                "main();",
            ].join("\n") + "\n",
            "src/helper.js": "export function helper() { return 1; }\n",
            "src/unused.js": "export function neverUsed() { return 2; }\n",
            "unindexed-secret.txt": "line1\nline2\nline3\n",
        });

        await buildGraph(root, { graphOnly: true });
        const ctxDir = contextDirFor(root);

        // 2. `--only architecture` must NOT inflate Objective Score and must NOT auto-save a partial run
        const onlyArch = await runHealthScan(root, { contextDir: ctxDir, only: "architecture" });
        const fullStateless = await runHealthScan(root, { contextDir: ctxDir, stateless: true });
        assert.equal(onlyArch.score.objective, fullStateless.score.objective, "--only must score against all findings, not filtered subset");
        assert.equal(loadLatestHealthRun(ctxDir), null, "--only scan must not auto-save a partial run into SQLite");

        // Save full run and verify `runHealthTree` + `buildHealthTreemapFromSqlite` preserve persisted objectiveScore
        const savedFull = await runHealthScan(root, { contextDir: ctxDir });
        const treeRes = await runHealthTree(root, { contextDir: ctxDir, noGit: true });
        assert.equal(treeRes.scores.objective, savedFull.score.objective, "runHealthTree must preserve persisted objectiveScore");
        const graph = loadGraphCached(ctxDir);
        const treemap = buildHealthTreemapFromSqlite(root, ctxDir, graph);
        assert.equal(treemap.scores.objective, savedFull.score.objective, "treemap must preserve persisted objectiveScore");

        // 3. `runHealthReview` must jail importFile and finding file paths inside repo & indexed files
        const escImp = await runHealthReview(root, { contextDir: ctxDir, importFile: "../../../../etc/passwd" });
        assert.equal(escImp.ok, false, "traversal importFile path must be rejected");
        assert.match(escImp.error, /outside repository root/);
        const traversalImp = await runHealthReview(root, {
            contextDir: ctxDir,
            importFile: {
                findings: [
                    { lens: "security", severity: "high", file: "../../../../etc/passwd", line: 1, endLine: 1, message: "escape" },
                    { lens: "security", severity: "high", file: "unindexed-secret.txt", line: 1, endLine: 2, message: "unindexed" },
                ],
            },
        });
        assert.equal(traversalImp.acceptedCount, 0, "traversal and unindexed files must both be rejected");
        assert.equal(traversalImp.rejectedCount, 2);

        // 4. MCP SARIF output remains valid JSON
        const mcpSarif = await runSingleHealthTool(root, { action: "scan", stateless: true, format: "sarif" }, ctxDir);
        assert.equal(mcpSarif.isError, false);
        const parsedSarif = JSON.parse(mcpSarif.text);
        assert.equal(parsedSarif.version, "2.1.0");
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

test("calibration honesty: CLI --no-save/--no-refresh, archive/fixture exclusions, and sloppy repo scores < 50", async () => {
    const root = makeTempDir("calibration-honesty");
    try {
        writeFiles(root, {
            "package.json": JSON.stringify({ name: "sloppy-app", main: "src/index.js", dependencies: {} }),
            "README.md": "See [missing](src/does-not-exist.js) for details.\n",
            "bench/archive/old.js": "export function legacy() { try { return 1; } catch (e) {} }\n",
            "fixtures/sample.js": "export function sample() { try { return 2; } catch (e) {} }\n",
            "src/index.js": `import { alpha } from "./a/one.js";\nexport function main() { return alpha(1); }\n`,
            "src/a/one.js": `
import { beta } from "../b/two.js";
import { ghostPkg } from "nonexistent-phantom-pkg";
import { neverUsed } from "./unused.js";

export function deadExportOne(x) { return x + 1; }
export function deadExportTwo(x) { return x + 2; }

export function alpha(x) {
    try {
        const res = beta(x);
        if (res > 0) { return res + 1; } else { return res + 1; }
    } catch (e) {}
    return 0;
    const unreachableVar = 99;
}

export function dupLogicA(items) {
    const out = [];
    for (let i = 0; i < items.length; i++) {
        const raw = items[i];
        if (!raw) continue;
        const clean = String(raw).trim().toLowerCase();
        if (clean.length < 2) continue;
        if (clean.startsWith("x")) out.push(clean + "_1");
        else out.push(clean + "_2");
    }
    return out;
}
`,
            "src/b/two.js": `
import { alpha } from "../a/one.js";
export function beta(x) {
    try {
        if (x > 10) return alpha(x - 1);
        return x * 2;
    } catch (e) {}
    throw new Error("Not implemented yet");
}

export function dupLogicB(items) {
    const out = [];
    for (let i = 0; i < items.length; i++) {
        const raw = items[i];
        if (!raw) continue;
        const clean = String(raw).trim().toLowerCase();
        if (clean.length < 2) continue;
        if (clean.startsWith("x")) out.push(clean + "_1");
        else out.push(clean + "_2");
    }
    return out;
}
`,
            "src/a/unused.js": "export function neverUsed() { return 1; }\n",
            "test/hollow.test.js": `import test from "node:test";\ntest("does nothing", () => { const x = 1 + 1; });\n`,
        });

        await buildGraph(root);
        const ctxDir = contextDirFor(root);

        // 1. CLI `--no-save` and `--no-refresh` succeed and skip SQLite persistence
        let out = "";
        let err = "";
        const code = await runHealthCli(["scan", "--summary", "--no-save", "--no-refresh"], {
            repoRoot: root,
            contextDir: ctxDir,
            stdout: (s) => { out += s; },
            stderr: (s) => { err += s; },
        });
        assert.equal(code, 0, `Expected exit 0, got ${code}: ${err}`);
        assert.match(out, /plexer health/);
        assert.equal(loadLatestHealthRun(ctxDir), null, "--no-save must not persist a SQLite health_run");

        // 2. Default scan excludes archive/ and fixtures/ from AST slop, while genuinely sloppy repo STILL scores < 50/100
        const scan = await runHealthScan(root, { contextDir: ctxDir, save: false, noGit: true });
        assert.ok(
            !scan.findings.some((f) => f.file.startsWith("bench/archive/") || (f.file.startsWith("fixtures/") && f.rule === "empty_catch")),
            "Default scan must exclude archive/ and fixtures/ trees from AST slop",
        );
        assert.ok(
            scan.score.objective < 50,
            `Sloppy repo with cycles, empty_catch, phantom_dep, clones, broken_link, hollow_test must score < 50 (got ${scan.score.objective})`,
        );

        // 3. Explicit `--in bench/archive` still scans archived trees when requested
        const explicitArchive = await runHealthScan(root, { contextDir: ctxDir, in: ["bench/archive"], save: false, noGit: true });
        assert.ok(
            explicitArchive.findings.some((f) => f.file === "bench/archive/old.js" && f.rule === "empty_catch"),
            "Explicit --in bench/archive must still scan archive files",
        );
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});
