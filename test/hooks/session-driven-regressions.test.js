import '../helpers/surface-helpers.js';
/**
 * Regression & parity suite for the Plexer v4.1 session-driven overhaul:
 * - Phase 1: envPropagatesSession skip, surgical exec-compress, exception-driven once-per-file hooks
 * - Phase 2: zero-FP Luau auto-wiring & delta LSP
 * - Phase 3: forgiving batch shorthand, health check paths & triage filters, BRE grep, sert runner, tree alias
 * - Phase 4: warm health scan speed & stale-while-revalidate refresh
 * - Core hub coverage: corpus, lang-helpers, visibility
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fastTermCount, hasTerm } from "../../src/ask/corpus.js";
import { decodeBatchPayload } from "../../src/cli/batch.js";
import { parseCliArgv } from "../../src/cli/argv.js";
import { shouldAutoCompressCommand } from "../../src/exec/compress.js";
import { loadGraphCached } from "../../src/context/graph-store.js";
import { contextDirFor } from "../../src/util/paths.js";
import { buildGraph } from "../../src/graph/build.js";
import { findChild } from "../../src/graph/extract/lang-helpers.js";
import { rustExported } from "../../src/graph/extract/visibility.js";
import { parseHealthArgs, runHealthCli } from "../../src/health/cli.js";
import { runHealthScan } from "../../src/health/index.js";
import { evaluateAgyPreTool, rewriteSingleNpxPlexerCommand } from "../../src/hooks/engine/pre-tool.js";
import { grepGraph } from "../../src/search/grep.js";
import { detectTestRunner } from "../../src/test-runner/impact-test.js";

describe("Plexer v4.1 Session-Driven Overhaul Regressions", () => {
    it("skips redundant --session CommandLine rewrites when host env propagates conversation ID", () => {
        const sid = "conv-env-match-123";
        assert.equal(
            rewriteSingleNpxPlexerCommand("plexer read src/a.js:L1-L20", sid, { envPropagatesSession: true }),
            null,
            "single plexer command should not be rewritten when host env already carries session ID",
        );
        const res = evaluateAgyPreTool(
            {
                conversationId: sid,
                toolCall: { name: "run_command", args: { CommandLine: "plexer read src/a.js:L1-L20" } },
            },
            { envFlags: { antigravityConversationId: sid } },
        );
        assert.equal(res.overwrite?.CommandLine, undefined, "PreToolUse must not rewrite CommandLine when env matches sid");
    });

    it("keeps surgical exec-compress strictly on noisy test/build/lint runners", () => {
        for (const quiet of ["git diff", "git log", "python3 script.py", "gh pr view 1", "stylua src/", "luau run.luau", "ls -la"]) {
            assert.equal(shouldAutoCompressCommand(quiet), false, `routine command "${quiet}" must not auto-wrap`);
        }
        for (const noisy of ["npm test", "pytest -v", "cargo test", "tsc --noEmit"]) {
            assert.equal(shouldAutoCompressCommand(noisy), true, `noisy runner "${noisy}" should auto-wrap`);
        }
    });

    it("decodes forgiving batch bare spans, symbol targets, colon shorthands, and --files", () => {
        assert.deepEqual(
            decodeBatchPayload(["src/Type/init.luau:L90-L150", "src/Edit.luau:collectNestedPlans"]),
            [["read", "src/Type/init.luau:L90-L150"], ["read", "src/Edit.luau:collectNestedPlans"]],
        );
        assert.deepEqual(
            decodeBatchPayload(["grep:UpperWalkCol", "callers:buildGraph"]),
            [["grep", "UpperWalkCol"], ["callers", "buildGraph"]],
        );
        assert.deepEqual(
            decodeBatchPayload(["src/b.js:L1-L20"], { files: ["src/a.js:L1-L10"] }),
            [["read", "src/a.js:L1-L10"], ["read", "src/b.js:L1-L20"]],
        );
        const parsedTree = parseCliArgv(["node", "plexer", "tree", "--max-dirs", "5"]);
        assert.equal(parsedTree.command, "map");
    });

    it("supports health triage flags (--rule, --severity, --group-by), compact --summary --json, and path args on check", async () => {
        const parsed = parseHealthArgs(["scan", "--rule", "dep_cycle,ast_clone", "--severity", "high", "--group-by", "rule", "--summary", "--json"]);
        assert.equal(parsed.error, undefined);
        assert.deepEqual(parsed.opts.rule, ["dep_cycle", "ast_clone"]);
        assert.equal(parsed.opts.severity, "high");
        assert.equal(parsed.opts.groupBy, "rule");

        const tmp = mkdtempSync(join(tmpdir(), "plexer-v41-health-"));
        try {
            mkdirSync(join(tmp, "src"), { recursive: true });
            writeFileSync(join(tmp, "src", "app.js"), "export function alpha(x) { return x + 1; }\n");
            await buildGraph(tmp, { force: true });
            let out = "";
            const rc = await runHealthCli(["scan", "--no-refresh", "--summary", "--json", "src/app.js"], {
                repoRoot: tmp,
                stdout: { write: (s) => { out += s; } },
                stderr: { write: () => {} },
            });
            assert.equal(rc, 0);
            const payload = JSON.parse(out);
            assert.equal(payload.findings, undefined, "--summary --json must omit verbose findings array");
            assert.ok(payload.score && typeof payload.byRule === "object");

            // Warm repeat scan hits scanResultLru fast path
            const r1 = await runHealthScan(tmp, { noRefresh: true, stateless: true });
            const r2 = await runHealthScan(tmp, { noRefresh: true, stateless: true });
            assert.equal(r2.findings.length, r1.findings.length);
            assert.ok(r2.durationMs <= 150, `warm repeat scan expected <=150ms, got ${r2.durationMs}ms`);
        } finally {
            rmSync(tmp, { recursive: true, force: true });
        }
    });

    it("normalizes BRE \\| alternation in plexer grep and detects lune in Luau repos", async () => {
        const tmp = mkdtempSync(join(tmpdir(), "plexer-v41-grep-luau-"));
        try {
            mkdirSync(join(tmp, "src"), { recursive: true });
            mkdirSync(join(tmp, "tools"), { recursive: true });
            writeFileSync(join(tmp, "default.project.json"), '{"name":"Demo"}');
            writeFileSync(join(tmp, "tools", "custom-runner.py"), "#!/usr/bin/env python3\n");
            writeFileSync(join(tmp, "src", "init.luau"), "local function alpha() end\nlocal function beta() end\nreturn { alpha = alpha, beta = beta }\n");
            const runner = detectTestRunner(tmp);
            assert.equal(runner.kind, "lune");
            assert.equal(runner.cmd, "lune");

            await buildGraph(tmp, { force: true });
            const graph = loadGraphCached(contextDirFor(tmp));
            const res = grepGraph(graph, tmp, "alpha\\|beta");
            assert.ok(res.totalHits >= 2, `BRE alternation should match both alpha and beta, got ${res.totalHits}`);
        } finally {
            rmSync(tmp, { recursive: true, force: true });
        }
    });

    it("covers core ask/graph hub utilities (corpus, lang-helpers, visibility)", () => {
        const doc = new Map([["alpha", 2]]);
        assert.equal(fastTermCount(doc, null, "alpha", "alphas", ""), 2);
        assert.equal(hasTerm(doc, "alpha", null, null), true);
        assert.equal(findChild({ namedChildCount: 1, namedChild: (i) => [{ type: "identifier", text: "foo" }][i] }, "identifier")?.text, "foo");
        assert.equal(rustExported({ namedChildCount: 1, namedChildren: [{ type: "visibility_modifier", text: "pub" }], parent: null }), true);
        assert.equal(rustExported({ namedChildCount: 0, namedChildren: [], parent: null }), false);
    });
});
