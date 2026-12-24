import '../helpers/surface-helpers.js';
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { buildGraph } from "../../src/graph/build.js";
import { loadGraphCached } from "../../src/context/graph-store.js";
import { contextDirFor } from "../../src/util/paths.js";
import { resolveBudgetTier, resolveHookBudgets, HIGH_HOOK_BUDGETS, HIGH_NARROW_HOOK_BUDGETS, HOOK_BUDGETS } from "../../src/hooks/prompt/budget.js";
import { collectCoupledArtifacts, formatCoupledFooter, formatDriftNudge } from "../../src/hooks/engine/drift-links.js";
import { formatHealthText } from "../../src/health/format.js";
import { formatRefactorResult, runStructuralRefactor } from "../../src/edit/refactor.js";
import { formatRetrieval } from "../../src/hooks/format.js";
import { evaluateAgyPreTool } from "../../src/hooks/engine/pre-tool.js";

function makeTempDir(prefix) {
    return mkdtempSync(join(tmpdir(), prefix));
}

describe("High-tier budget routing, CLI ergonomics, and anti-drift extractor upgrades", () => {
    it("routes high/xhigh effort to the neutral high tier while medium, low, and unlabeled inputs stay default or compact", () => {
        assert.equal(resolveBudgetTier({ modelName: "frontier-a-high" }), "high");
        assert.equal(resolveBudgetTier({ modelName: "Frontier A (High)" }), "high");
        assert.equal(resolveBudgetTier({ modelName: "frontier-a-xhigh" }), "high");
        assert.equal(resolveBudgetTier({ modelName: "frontier-a", effort: "high" }), "high");
        assert.equal(resolveBudgetTier({ modelName: "claude-opus-5-5-high" }), "high", "tiers are vendor-neutral");

        assert.equal(resolveBudgetTier({ modelName: "frontier-a-medium" }), "default");
        assert.equal(resolveBudgetTier({ modelName: "frontier-b-low" }), "compact");
        assert.equal(resolveBudgetTier({ modelName: "frontier-b", effort: "low" }), "compact");
        assert.equal(resolveBudgetTier({ modelName: "gemini-pro-orchestrator" }), "default");
        assert.equal(resolveBudgetTier({}), "default");
        assert.equal(resolveBudgetTier({ modelName: "frontier-a-high" }, { budgetTier: "compact" }), "compact", "explicit tier wins");

        assert.equal(resolveHookBudgets({ input: { modelName: "frontier-a-high" } }), HIGH_HOOK_BUDGETS);
        assert.equal(resolveHookBudgets({ budgetTier: "high", narrowPrompt: true }), HIGH_NARROW_HOOK_BUDGETS);
        assert.equal(resolveHookBudgets({ input: { modelName: "frontier-a-medium" } }), HOOK_BUDGETS);
    });

    it("adds actionable Autofix summary to default formatHealthText and dry-run line previews to formatRefactorResult", () => {
        const txt = formatHealthText({
            score: { overall: 82, grade: "B", dimensions: {} },
            findings: [
                { rule: "unused_import", severity: "low", file: "src/a.js", line: 1, message: "Unused import" },
                { rule: "debug_log", severity: "low", file: "src/b.js", line: 5, message: "Debug log" },
                { rule: "file_bloat", severity: "medium", file: "src/big.py", line: 1, message: "Oversized module" },
            ],
        });
        assert.match(txt, /Autofix: 2 finding\(s\)/);
        assert.match(txt, /plexer health fix --apply/);
        assert.match(txt, /Split: 1 oversized module\(s\) \(src\/big\.py\) — run `plexer refactor split-file <file> --by-cluster --apply`/);

        const refTxt = formatRefactorResult({
            ok: true,
            op: "change-signature",
            dryRun: true,
            applied: false,
            summary: "Updated 1 file",
            plannedEdits: [
                {
                    file: "src/billing.js",
                    before: "export function calc(a) {\n  return a;\n}\n",
                    after: "export function calc(a, tax = 0) {\n  return a;\n}\n",
                    diffSummary: "+1/-1",
                },
            ],
        });
        assert.match(refTxt, /L1: export function calc\(a, tax = 0\) \{/);
    });

    it("extracts multi-arg path.join links, env-var contract links, and formats exact :L<n> drift anchors", async () => {
        const repo = makeTempDir("plexer-antidrift-r4-");
        try {
            mkdirSync(join(repo, "src"), { recursive: true });
            mkdirSync(join(repo, "config"), { recursive: true });
            mkdirSync(join(repo, ".github", "workflows"), { recursive: true });
            mkdirSync(join(repo, "docs"), { recursive: true });

            writeFileSync(
                join(repo, "config", "rules.json"),
                '{"maxRetries": 3}\n',
                "utf8",
            );
            writeFileSync(
                join(repo, "src", "loader.js"),
                [
                    'import path from "node:path";',
                    'export function loadRules(root) {',
                    '    const cfgPath = path.join(root, "config", "rules.json");',
                    '    const timeout = process.env.BILLING_SYNC_TIMEOUT_MS || "5000";',
                    '    const env = process.env.NODE_ENV || "prod";',
                    '    return { cfgPath, timeout, env };',
                    '}',
                ].join("\n"),
                "utf8",
            );
            writeFileSync(
                join(repo, ".github", "workflows", "deploy.yml"),
                [
                    "name: Deploy",
                    "on: push",
                    "jobs:",
                    "  ship:",
                    "    env:",
                    "      BILLING_SYNC_TIMEOUT_MS: '10000'",
                    "      NODE_ENV: production",
                ].join("\n"),
                "utf8",
            );
            writeFileSync(
                join(repo, "docs", "ops.md"),
                [
                    "# Operations",
                    "",
                    "Tune `BILLING_SYNC_TIMEOUT_MS` for slow upstream syncs.",
                ].join("\n"),
                "utf8",
            );

            await buildGraph(repo, { force: true });
            const graph = loadGraphCached(contextDirFor(repo));

            const joinEdge = graph.edges.find(
                (e) => e.source === "src/loader.js" && e.target === "config/rules.json" && e.refKind === "code_path_join",
            );
            assert.ok(joinEdge, "multi-arg path.join must link src/loader.js -> config/rules.json");

            const wfEnvEdge = graph.edges.find(
                (e) => e.source === ".github/workflows/deploy.yml" && e.target === "src/loader.js" && e.refKind === "env_contract",
            );
            assert.ok(wfEnvEdge, "specific env var BILLING_SYNC_TIMEOUT_MS must link deploy.yml -> src/loader.js");
            assert.deepEqual(wfEnvEdge.sites, [6]);

            const genericEdge = graph.edges.find((e) => e.rawRef === "NODE_ENV");
            assert.equal(genericEdge, undefined, "generic NODE_ENV must NOT create noisy env_contract edges");

            const coupled = collectCoupledArtifacts(graph, ["src/loader.js"], [], {
                contextText: "BILLING_SYNC_TIMEOUT_MS",
            });
            const wfItem = coupled.find((c) => c.path === ".github/workflows/deploy.yml");
            assert.ok(wfItem, "collectCoupledArtifacts must surface deploy.yml");
            assert.equal(wfItem.siteLine, 6);

            const footer = formatCoupledFooter(coupled);
            assert.match(footer, /\.github\/workflows\/deploy\.yml:L6 \(workflow\)/);
            const nudge = formatDriftNudge("src/loader.js", coupled);
            assert.match(nudge, /\.github\/workflows\/deploy\.yml:L6 \(workflow\)/);
        } finally {
            rmSync(repo, { recursive: true, force: true });
        }
    });

    it("supports Python AST split-file with docstrings, multiline imports, decorators, re-exports, and cross-dir relative imports", async () => {
        const repo = makeTempDir("plexer-py-split-");
        try {
            mkdirSync(join(repo, "src", "demo", "commands"), { recursive: true });
            writeFileSync(join(repo, "src", "demo", "__init__.py"), "", "utf8");
            writeFileSync(join(repo, "src", "demo", "commands", "__init__.py"), "", "utf8");
            writeFileSync(
                join(repo, "src", "demo", "utils.py"),
                'def fmt_tag(name: str) -> str:\n    return f"[{name}]"\n',
                "utf8",
            );
            writeFileSync(
                join(repo, "src", "demo", "cli.py"),
                [
                    '"""Demo CLI module."""',
                    "from __future__ import annotations",
                    "",
                    "from dataclasses import dataclass",
                    "from typing import (",
                    "    Dict,",
                    "    List,",
                    ")",
                    "from .utils import fmt_tag",
                    "",
                    "@dataclass",
                    "class DeployPlan:",
                    "    target: str",
                    "    tags: List[str]",
                    "",
                    "def run_deploy(plan: DeployPlan) -> str:",
                    '    return fmt_tag(plan.target) + ":" + ",".join(plan.tags)',
                    "",
                    "def run_status(items: Dict[str, str]) -> int:",
                    "    return len(items)",
                    "",
                ].join("\n"),
                "utf8",
            );

            await buildGraph(repo, { force: true });
            const dryRes = await runStructuralRefactor(repo, "split-file", ["src/demo/cli.py"], {
                to: "src/demo/commands/deploy.py",
                symbols: "DeployPlan,run_deploy",
                apply: false,
            });
            assert.equal(dryRes.ok, true, dryRes.error);
            assert.equal(dryRes.dryRun, true);
            assert.equal(existsSync(join(repo, "src", "demo", "commands", "deploy.py")), false);

            const applyRes = await runStructuralRefactor(repo, "split-file", ["src/demo/cli.py"], {
                to: "src/demo/commands/deploy.py",
                symbols: "DeployPlan,run_deploy",
                apply: true,
            });
            assert.equal(applyRes.ok, true, applyRes.error);
            assert.equal(applyRes.applied, true);

            const dstText = readFileSync(join(repo, "src", "demo", "commands", "deploy.py"), "utf8");
            const srcText = readFileSync(join(repo, "src", "demo", "cli.py"), "utf8");
            assert.match(dstText, /from __future__ import annotations/);
            assert.match(dstText, /from dataclasses import dataclass/);
            assert.match(dstText, /from \.\.utils import fmt_tag/);
            assert.match(dstText, /@dataclass\nclass DeployPlan:/);
            assert.match(srcText, /from \.commands\.deploy import DeployPlan, run_deploy/);
            assert.doesNotMatch(srcText, /class DeployPlan:/);

            // Verify real Python interpreter imports both modules cleanly (syntax + relative imports + re-export)
            const pyOut = execFileSync(
                "python3",
                ["-c", 'from demo.cli import DeployPlan, run_deploy, run_status; print(run_deploy(DeployPlan("prod", ["a"])), run_status({"x": "1"}))'],
                { env: { ...process.env, PYTHONPATH: join(repo, "src") }, encoding: "utf8" },
            ).trim();
            assert.equal(pyOut, "[prod]:a 1");
        } finally {
            rmSync(repo, { recursive: true, force: true });
        }
    });

    it("applies Adaptive Complete-or-Pointer formatting for high-tier Turn-0 retrieval", () => {
        const ask = {
            hits: [
                {
                    name: "primaryFn",
                    kind: "function",
                    pointer: "src/a.js:L1-L15",
                    completeSpan: true,
                    code: "1: export function primaryFn() {\n2:   return 42;\n3: }",
                },
                {
                    name: "truncatedSecondary",
                    kind: "function",
                    pointer: "src/b.js:L1-L120",
                    completeSpan: false,
                    code: "1: export function truncatedSecondary() {\n2:   return 1;\n… (+110 more lines)",
                },
            ],
        };
        const highOut = formatRetrieval(ask, 4, {
            budgetTier: "high",
            sourceBudgetBytes: 4000,
            maxBytes: 6000,
        });
        assert.match(highOut, /export function primaryFn/);
        assert.doesNotMatch(highOut, /export function truncatedSecondary/, "truncated secondary hit must demote to compact pointer on the high tier");
        assert.match(highOut, /src\/b\.js:L1-L120/);

        const heavyTopAsk = {
            hits: [
                {
                    name: "hugeUnpinned",
                    kind: "function",
                    pointer: "src/huge.js:L1-L260",
                    completeSpan: false,
                    code: "1: export function hugeUnpinned() {\n2:   return 0;\n… (+210 more lines)",
                },
            ],
        };
        const heavyHighOut = formatRetrieval(heavyTopAsk, 4, {
            budgetTier: "high",
            sourceBudgetBytes: 4000,
            maxBytes: 6000,
        });
        assert.doesNotMatch(heavyHighOut, /```/, "heavily truncated unpinned top hit must demote to compact pointer on the high tier");
        assert.match(heavyHighOut, /src\/huge\.js:L1-L260/);
    });

    it("keeps consecutive single plexer grep calls silent without naggy batch tips", () => {
        const agyState = {};
        for (const q of ["foo", "bar", "baz"]) {
            const res = evaluateAgyPreTool(
                { tool_name: "run_command", tool_input: { CommandLine: `plexer grep "${q}"` } },
                { repoRoot: process.cwd(), agyState },
            );
            assert.equal(res.decision, "allow");
            assert.equal(res.additionalContext, undefined);
        }
    });
});
