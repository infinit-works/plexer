import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { buildGraph } from "../../src/index.js";
import { rankPlaces } from "../helpers/rank.js";
import { contextDirFor } from "../../src/context/node-file.js";
import { probeDrift, readFingerprint } from "../../src/graph/fingerprint.js";
import { TOOLS } from "../../src/mcp/tools.js";
import { agySessionPath, emptyAgySession, readAgySession, writeAgySession } from "../../src/hooks/session.js";
import { mergeSpan, spanStart } from "../../src/util/spans.js";
import { dispatchHostEvent } from "../../src/hooks/dispatch.js";
import { rewriteShellExplorationCommand } from "../../src/hooks/agy/shell-rewrite.js";
import { rewriteSingleNpxPlexerCommand } from "../../src/hooks/engine/pre-tool.js";
import { runCli } from "../../src/cli/cli-main.js";
import { runHealthScan } from "../../src/health/index.js";
import { classifyZone } from "../../src/health/store.js";
import { checkLuauRobloxFile } from "../../src/health/adapters/luau-roblox.js";
import { checkHollowTestsInFile } from "../../src/health/integrity.js";
import { checkFileAstSlop } from "../../src/health/ast-slop.js";
import { warmGrammars } from "../../src/graph/grammars.js";
import { createCliContext } from "../../src/cli/commands/context.js";
import {
    getWarmGraphIfCached,
    invalidateGraphCaches,
    loadGraphCached,
    registerGraphLoadedHook,
    resolveFastQueryMode,
} from "../../src/context/graph-store.js";
import { WALK_RELATIONS } from "../../src/context/symbol-query.js";
import { openSqliteStore, prepareStmt, writeGraphToSqlite } from "../../src/storage/sqlite-store.js";
import {
    getSqliteNodeCount,
    LARGE_REPO_HYDRATION_THRESHOLD,
    queryFileNodesSqlite,
    queryIncomingEdgesSqlite,
    queryInDegreeSqlite,
    queryIndexedFilesSqlite,
    queryNodesByIdsSqlite,
    shouldUseZeroHydration,
} from "../../src/storage/sqlite-query.js";
import { skeleton } from "../../src/ask/skeleton.js";
import { readSpans } from "../../src/ask/read-spans.js";
import { runGrepCommand } from "../../src/search/grep-cli.js";
import { executeReadOrViewAction } from "../../src/cli/commands/read.js";
import { normalizePathPrefix, pathUnderPrefix } from "../../src/util/paths.js";

describe("performance: latency and token budgets", () => {
    function makeTempRepo(prefix) {
        const dir = mkdtempSync(join(tmpdir(), prefix));
        mkdirSync(join(dir, "src"), { recursive: true });
        return dir;
    }

    describe("Performance, Caching, & Token Reduction Contracts", () => {
        it("heals clean fingerprint dir/file mtimes on slow probeDrift while detecting subsequent edits immediately", async () => {
            const repo = makeTempRepo("plexer-drift-heal-");
            try {
                const modPath = join(repo, "src", "alpha.js");
                writeFileSync(modPath, "export function alphaFn() { return 1; }\n", "utf8");
                await buildGraph(repo, { force: true });
                const outDir = contextDirFor(repo);

                // Bump dir mtime + source mtime without changing indexed content so probeFastDirsClean misses once.
                const future = new Date(Date.now() + 5000);
                utimesSync(repo, future, future);
                utimesSync(modPath, future, future);

                const cleanDrift = probeDrift(repo, outDir);
                assert.deepEqual(cleanDrift, { changed: [], added: [], removed: [] });

                const healedFp = readFingerprint(outDir);
                assert.ok(healedFp, "healed fingerprint remains readable");
                assert.equal(healedFp.dirs["."], statSync(repo).mtimeMs, "clean slow probe heals directory mtime");
                assert.equal(
                    healedFp.files["src/alpha.js"][1],
                    statSync(modPath).mtimeMs,
                    "clean slow probe heals matching-hash file mtime",
                );

                // Touch a non-source noise file in repo root? No: real edit to src/alpha.js must still be caught immediately.
                writeFileSync(modPath, "export function alphaFn() { return 42 + 100; }\n", "utf8");
                const afterEdit = probeDrift(repo, outDir);
                assert.ok(
                    afterEdit.changed.includes("src/alpha.js"),
                    "real edit after healing must be detected immediately",
                );
            } finally {
                rmSync(repo, { recursive: true, force: true });
            }
        });

        it("answers from the new graph after a rebuild in the same process", async () => {
            const repo = makeTempRepo("plexer-rebuild-");
            try {
                const aPath = join(repo, "src", "svc.js");
                const names = (question) => rankPlaces(repo, question).ranked.map(({ node }) => node.name);
                writeFileSync(aPath, "export function alphaToken() { return 1; }\n", "utf8");
                await buildGraph(repo, { force: true });
                assert.deepEqual(names("alpha"), ["alphaToken"]);

                writeFileSync(aPath, "export function zebraSignalToken() { return 2; }\n", "utf8");
                await buildGraph(repo, { force: true });
                assert.deepEqual(names("alpha"), []);
                assert.deepEqual(names("zebra"), ["zebraSignalToken"]);
            } finally {
                rmSync(repo, { recursive: true, force: true });
            }
        });

        it("keeps compressed MCP TOOLS schema under 5.2 KB with all 8 tools and required fields intact", () => {
            assert.equal(TOOLS.length, 8);
            const bytes = Buffer.byteLength(JSON.stringify(TOOLS), "utf8");
            assert.ok(bytes <= 5200, `expected MCP TOOLS <= 5200B, got ${bytes}B`);
            const byName = new Map(TOOLS.map((t) => [t.name, t]));
            for (const name of [
                "plexer_explore",
                "plexer_read",
                "plexer_check_freshness",
                "plexer_trace_calls",
                "plexer_find_all",
                "plexer_repo_map",
                "plexer_blast",
                "plexer_health",
            ]) {
                const tool = byName.get(name);
                assert.ok(tool, `missing tool ${name}`);
                assert.equal(tool.annotations?.readOnlyHint, name !== "plexer_health");
            }
            assert.deepEqual(byName.get("plexer_explore").inputSchema.required, ["query"]);
            assert.deepEqual(byName.get("plexer_read").inputSchema.required, ["spans"]);
            assert.deepEqual(byName.get("plexer_trace_calls").inputSchema.required, ["symbol"]);
            assert.deepEqual(byName.get("plexer_find_all").inputSchema.required, ["pattern"]);
        });

        it("gates Claude & Gemini post-tool edit blast radius, caps at 600B, filters seen callers, and isolates per-repo dedup", async () => {
            const repo1 = makeTempRepo("plexer-host-post-1-");
            const repo2 = makeTempRepo("plexer-host-post-2-");
            const sid = `host-post-${process.pid}-${Date.now()}`;
            try {
                const core1 = join(repo1, "src", "core.js");
                const callerSeen = join(repo1, "src", "caller_seen.js");
                const callerUnseen = join(repo1, "src", "caller_unseen.js");
                writeFileSync(
                    core1,
                    [
                        "export function keepTop() { return 1; }",
                        "export function computeTotal(a, b) {",
                        "    const s = a + b;",
                        "    return s;",
                        "}",
                        "",
                    ].join("\n"),
                    "utf8",
                );
                writeFileSync(
                    callerSeen,
                    "import { computeTotal } from './core.js';\nexport function useSeen() { return computeTotal(1, 2); }\n",
                    "utf8",
                );
                writeFileSync(
                    callerUnseen,
                    "import { computeTotal } from './core.js';\nexport function useUnseen() { return computeTotal(3, 4); }\n",
                    "utf8",
                );
                await buildGraph(repo1, { force: true });

                writeFileSync(join(repo2, "src", "core.js"), "export function computeTotal(a) { return a; }\n", "utf8");
                writeFileSync(
                    join(repo2, "src", "other.js"),
                    "import { computeTotal } from './core.js';\nexport function runOther() { return computeTotal(9); }\n",
                    "utf8",
                );
                await buildGraph(repo2, { force: true });

                const sess = emptyAgySession();
                mergeSpan(sess.seenSpans, "src/core.js", 1, 5);
                mergeSpan(sess.seenSpans, "src/caller_seen.js", 1, 2);
                writeAgySession(sid, sess);

                // An edit of only the code in a function has nothing for others to look at, and keeps the other lines in seenSpans.
                writeFileSync(
                    core1,
                    [
                        "export function keepTop() { return 1; }",
                        "export function computeTotal(a, b) {",
                        "    const s = a + b;",
                        "    return s + 10;",
                        "}",
                        "",
                    ].join("\n"),
                    "utf8",
                );
                const bodyRes = dispatchHostEvent(
                    "gemini-after-tool",
                    {
                        session_id: sid,
                        cwd: repo1,
                        tool_name: "replace",
                        tool_input: { file_path: core1, old_string: "    return s;", new_string: "    return s + 10;" },
                    },
                    { captureStdout: true },
                );
                assert.equal(bodyRes.trim(), "");
                const afterBody = readAgySession(sid);
                assert.deepEqual(
                    afterBody.seenSpans["src/core.js"],
                    [
                        [1, 3],
                        [5, 5],
                    ],
                    "resolveMinChangedLine preserves unedited lines above and below same-length edit",
                );

                // Duplicate non-signature edit to same symbol in same repo suppresses duplicate emission.
                writeFileSync(
                    core1,
                    [
                        "export function keepTop() { return 1; }",
                        "export function computeTotal(a, b) {",
                        "    const s = a + b;",
                        "    return s + 10;",
                        "}",
                        "",
                    ].join("\n"),
                    "utf8",
                );
                const dupOut = dispatchHostEvent(
                    "post-tool-use",
                    {
                        session_id: sid,
                        cwd: repo1,
                        tool_name: "Edit",
                        tool_input: {
                            file_path: core1,
                            old_string: "    return s + 1;",
                            new_string: "    return s + 10;",
                        },
                    },
                    { captureStdout: true },
                );
                assert.equal(dupOut.trim(), "");

                // Another optional parameter lists the callers.
                writeFileSync(
                    core1,
                    [
                        "export function keepTop() { return 1; }",
                        "export function computeTotal(a, b, c = 0) {",
                        "    const s = a + b + c;",
                        "    return s + 10;",
                        "}",
                        "",
                    ].join("\n"),
                    "utf8",
                );
                const sigOut = dispatchHostEvent(
                    "post-tool-use",
                    {
                        session_id: sid,
                        cwd: repo1,
                        tool_name: "Edit",
                        tool_input: {
                            file_path: core1,
                            old_string: "export function computeTotal(a, b) {",
                            new_string: "export function computeTotal(a, b, c = 0) {",
                        },
                    },
                    { captureStdout: true },
                );
                const sigCtx = JSON.parse(sigOut).hookSpecificOutput.additionalContext;
                assert.match(sigCtx, /post-edit impact for src\/core\.js:computeTotal/);
                assert.match(sigCtx, /useUnseen/);
                assert.ok(
                    Buffer.byteLength(sigCtx, "utf8") <= 600,
                    `post-edit impact should stay <=600B, got ${Buffer.byteLength(sigCtx, "utf8")}B`,
                );

                // Same session_id in a different repo must NOT leak emittedImpactKeys across repos.
                const repo2Out = dispatchHostEvent(
                    "gemini-after-tool",
                    {
                        session_id: sid,
                        cwd: repo2,
                        tool_name: "replace",
                        tool_input: {
                            file_path: join(repo2, "src", "core.js"),
                            old_string: "export function computeTotal(a) {",
                            new_string: "export function computeTotal(a, b) {",
                        },
                    },
                    { captureStdout: true },
                );
                assert.match(JSON.parse(repo2Out).hookSpecificOutput?.additionalContext || "", /runOther/);
            } finally {
                rmSync(agySessionPath(sid), { force: true });
                rmSync(repo1, { recursive: true, force: true });
                rmSync(repo2, { recursive: true, force: true });
            }
        });

        it("dedups seen >=15L symbol bodies in callers --session and grep --session while preserving --full / -C", async () => {
            const repo = makeTempRepo("plexer-cli-sess-");
            const sid = `cli-sess-${process.pid}-${Date.now()}`;
            try {
                const bodyLines = Array.from({ length: 16 }, (_, i) => `    const step${i} = x + ${i};`).join("\n");
                writeFileSync(
                    join(repo, "src", "big.js"),
                    ["export function bigPipeline(x) {", bodyLines, "    return step0;", "}", ""].join("\n"),
                    "utf8",
                );
                writeFileSync(
                    join(repo, "src", "driver.js"),
                    [
                        "import { bigPipeline } from './big.js';",
                        "export function runDriver() {",
                        "    const a = 1;",
                        "    return bigPipeline(a);",
                        "}",
                        "",
                    ].join("\n"),
                    "utf8",
                );
                await buildGraph(repo, { force: true });

                const sess = emptyAgySession();
                mergeSpan(sess.seenSpans, "src/big.js", 1, 19);
                writeAgySession(sid, sess);

                let callersDedupOut = "";
                await runCli(["node", "plexer", "--session", sid, "callers", "bigPipeline", repo, "--no-refresh"], {
                    isCaptured: true,
                    cwd: repo,
                    writeOut: (s) => {
                        callersDedupOut += s;
                    },
                    writeErr: () => {},
                    exit: () => {},
                });
                assert.match(callersDedupOut, /\[seen: src\/big\.js:L1-L19/);
                assert.match(callersDedupOut, /runDriver/);

                let callersFullOut = "";
                await runCli(
                    ["node", "plexer", "--session", sid, "callers", "bigPipeline", repo, "--full", "--no-refresh"],
                    {
                        isCaptured: true,
                        cwd: repo,
                        writeOut: (s) => {
                            callersFullOut += s;
                        },
                        writeErr: () => {},
                        exit: () => {},
                    },
                );
                assert.doesNotMatch(callersFullOut, /\[seen:/);
                assert.match(callersFullOut, /2:\s+const step0 = x \+ 0;/);

                let grepDedupOut = "";
                await runCli(["node", "plexer", "--session", sid, "grep", "step5", repo, "--fixed", "--no-refresh"], {
                    isCaptured: true,
                    cwd: repo,
                    writeOut: (s) => {
                        grepDedupOut += s;
                    },
                    writeErr: () => {},
                    exit: () => {},
                });
                assert.match(grepDedupOut, /7:\s+const step5 = x \+ 5;/);
                assert.doesNotMatch(grepDedupOut, /(?:^|\n)\s*6:\s+const step4/);

                let grepExplicitCtxOut = "";
                await runCli(
                    ["node", "plexer", "--session", sid, "grep", "step5", repo, "--fixed", "-C", "1", "--no-refresh"],
                    {
                        isCaptured: true,
                        cwd: repo,
                        writeOut: (s) => {
                            grepExplicitCtxOut += s;
                        },
                        writeErr: () => {},
                        exit: () => {},
                    },
                );
                assert.match(grepExplicitCtxOut, /6:\s+const step4/);
            } finally {
                rmSync(agySessionPath(sid), { force: true });
                rmSync(repo, { recursive: true, force: true });
            }
        });

        it("rewrites multi-file cat, nl, unbounded git log, and extends --session on single plexer commands", async () => {
            const repo = makeTempRepo("plexer-shell-ext-");
            try {
                writeFileSync(join(repo, "src", "one.js"), "export const a = 1;\nexport const b = 2;\n", "utf8");
                writeFileSync(join(repo, "src", "two.js"), "export const c = 3;\nexport const d = 4;\n", "utf8");
                await buildGraph(repo, { force: true });
                const sid = "shell-ext-sid";

                const catMulti = rewriteShellExplorationCommand("cat src/one.js src/two.js", {
                    repoRoot: repo,
                    sessionId: sid,
                });
                assert.match(
                    String(catMulti || ""),
                    /read\s+src\/one\.js:L1-L2\s+src\/two\.js:L1-L2\s+--session shell-ext-sid/,
                );

                const nlCmd = rewriteShellExplorationCommand("nl -ba src/one.js", { repoRoot: repo, sessionId: sid });
                assert.match(String(nlCmd || ""), /read\s+src\/one\.js:L1-L2\s+--session shell-ext-sid/);

                assert.equal(
                    rewriteShellExplorationCommand("git log src/one.js", { repoRoot: repo }),
                    "git log --oneline -n 15 src/one.js",
                );
                assert.equal(
                    rewriteShellExplorationCommand("git log --stat", { repoRoot: repo }),
                    "git log -n 15 --stat",
                );
                assert.equal(rewriteShellExplorationCommand("git log -n 5 --oneline", { repoRoot: repo }), null);
                assert.equal(
                    rewriteShellExplorationCommand("git log -p src/one.js", { repoRoot: repo }),
                    "git log -n 3 -p src/one.js",
                );

                assert.match(
                    String(rewriteSingleNpxPlexerCommand("plexer callers computeAlpha", sid) || ""),
                    /callers computeAlpha --session shell-ext-sid$/,
                );
                assert.match(
                    String(rewriteSingleNpxPlexerCommand("plexer grep computeAlpha src", sid) || ""),
                    /grep computeAlpha src --session shell-ext-sid$/,
                );
                assert.equal(
                    String(rewriteSingleNpxPlexerCommand("plexer callers computeAlpha --json", sid) || "").includes(
                        "--session",
                    ),
                    false,
                );
            } finally {
                rmSync(repo, { recursive: true, force: true });
            }
        });

        it("supports selective CLI command registration while keeping --help, --version, and unknown command handling intact", async () => {
            const capCli = async (argv) => {
                let stdout = "";
                let stderr = "";
                let exitCode = 0;
                try {
                    await runCli(["node", "plexer", ...argv], {
                        isCaptured: true,
                        writeOut: (s) => {
                            stdout += String(s ?? "");
                        },
                        writeErr: (s) => {
                            stderr += String(s ?? "");
                        },
                        exit: (c) => {
                            exitCode = Number(c) || 0;
                            throw Object.assign(new Error(`exit ${exitCode}`), { isTestExit: true, exitCode });
                        },
                    });
                } catch (err) {
                    if (!err?.isTestExit) throw err;
                }
                return { stdout, stderr, exitCode };
            };

            const help = await capCli(["--help"]);
            assert.equal(help.exitCode, 0);
            assert.match(help.stdout, /\bexplore\b/);
            assert.match(help.stdout, /\bread\b/);
            assert.match(help.stdout, /\bhealth\b/);
            assert.match(help.stdout, /\bcallers\b/);

            const ver = await capCli(["--version"]);
            assert.equal(ver.exitCode, 0);
            assert.match(ver.stdout, /^\d+\.\d+\.\d+/);

            const unknown = await capCli(["not-a-real-cmd"]);
            assert.notEqual(unknown.exitCode, 0);
            assert.match(unknown.stderr, /unknown command/i);
        });
    });
});

describe("performance: AST slop and context optimizations", () => {
    describe("v4.0 Phase 2 real-repo Health v2 FP fixes, daemon session isolation, and glob rewrites", () => {
        it("does not flag Python `from collections.abc import Sequence` as unused_import `abc`", async () => {
            await warmGrammars(["sample.py"]);
            const src = [
                "from collections.abc import Sequence",
                "",
                "def first_item(items: Sequence[int]) -> int:",
                "    return items[0]",
            ].join("\n");
            const findings = checkFileAstSlop("src/sample.py", src, { repoRoot: process.cwd() });
            const unused = findings.filter((f) => f.rule === "unused_import");
            assert.equal(unused.length, 0, `unexpected unused_import: ${JSON.stringify(unused)}`);
        });

        it("recognizes Python unittest self.assertEqual / assertTrue / assertRaises in hollow_test", async () => {
            await warmGrammars(["test_sample.py"]);
            const src = [
                "import unittest",
                "",
                "class SampleTest(unittest.TestCase):",
                "    def test_values(self):",
                "        self.assertEqual(1 + 1, 2)",
                "        self.assertTrue(True)",
                "",
                "    def test_empty(self):",
                "        x = 1 + 1",
                "        return x",
            ].join("\n");
            const findings = checkHollowTestsInFile("tests/test_sample.py", src);
            assert.deepEqual(
                findings.map((f) => f.symbol),
                ["test_empty"],
            );
        });

        it("suppresses known tree-sitter grammar false syntax_error on JSX `&` text and Rust `&raw` variable", async () => {
            await warmGrammars(["App.jsx", "loader.rs"]);
            const jsx = "export function Modal() { return <h3>Date & Time</h3>; }\n";
            const jsxFindings = checkFileAstSlop("src/App.jsx", jsx, { repoRoot: process.cwd() });
            assert.equal(jsxFindings.filter((f) => f.rule === "syntax_error").length, 0);

            const rs = 'fn f(raw: &Item) -> bool { check(&raw) && &raw.alias == "x" }\n';
            const rsFindings = checkFileAstSlop("src/loader.rs", rs, { repoRoot: process.cwd() });
            assert.equal(rsFindings.filter((f) => f.rule === "syntax_error").length, 0);
        });

        it("skips Luau perf/leak rules in test zone while keeping them in production", () => {
            const luau = [
                'local folder = Instance.new("Folder", workspace)',
                "folder.ChildAdded:Connect(function() end)",
                "wait(0.1)",
            ].join("\n");
            const testFindings = checkLuauRobloxFile("test/Engine.spec.luau", luau);
            assert.deepEqual(
                testFindings.map((f) => f.rule),
                ["luau_deprecated_wait"],
            );

            const prodFindings = checkLuauRobloxFile("src/Engine.luau", luau);
            assert.deepEqual(prodFindings.map((f) => f.rule).sort(), [
                "luau_deprecated_wait",
                "luau_instance_new_parent",
                "luau_untracked_connect",
            ]);
        });

        it("classifies flake.nix, migrations/*, and root *.sh as config/script and avoids Python/Luau over_exported FPs", async () => {
            assert.equal(classifyZone("flake.nix"), "config");
            assert.equal(classifyZone("migrations/versions/0001_init.py"), "script");
            assert.equal(classifyZone("packager.sh"), "script");

            const dir = mkdtempSync(join(tmpdir(), "plexer-p2-health-"));
            try {
                mkdirSync(join(dir, "src"), { recursive: true });
                writeFileSync(
                    join(dir, "src", "main.py"),
                    "from .helper import run_all\n\ndef entry():\n    return run_all()\n",
                );
                writeFileSync(
                    join(dir, "src", "helper.py"),
                    "def internal_step(x):\n    return x + 1\n\ndef run_all():\n    return internal_step(1) + internal_step(2)\n",
                );
                await buildGraph(dir, { quiet: true });
                const scan = await runHealthScan(dir, { save: false });
                const over = scan.findings.filter((f) => f.rule === "over_exported" && f.file.endsWith(".py"));
                assert.equal(over.length, 0, `Python should not emit over_exported: ${JSON.stringify(over)}`);
            } finally {
                rmSync(dir, { recursive: true, force: true });
            }
        });

        it("prevents daemon CLI requests from inheriting the daemon process's ambient env session ID", () => {
            const prev = process.env.ANTIGRAVITY_CONVERSATION_ID;
            process.env.ANTIGRAVITY_CONVERSATION_ID = "ambient-host-session";
            try {
                const daemonCtx = createCliContext({}, "4.0.0", { inDaemon: true, sessionId: null });
                assert.equal(daemonCtx.getSessionId(), null);
                const daemonExplicit = createCliContext({}, "4.0.0", { inDaemon: true, sessionId: "client-123" });
                assert.equal(daemonExplicit.getSessionId(), "client-123");
                const cliCtx = createCliContext({}, "4.0.0", { inDaemon: false });
                assert.equal(cliCtx.getSessionId(), "ambient-host-session");
            } finally {
                if (prev === undefined) delete process.env.ANTIGRAVITY_CONVERSATION_ID;
                else process.env.ANTIGRAVITY_CONVERSATION_ID = prev;
            }
        });

        it("rewrites multi-dot globs (test/*.test.js) and same-ext mixed glob+file greps losslessly", async () => {
            const dir = mkdtempSync(join(tmpdir(), "plexer-p2-glob-"));
            try {
                mkdirSync(join(dir, "test"), { recursive: true });
                mkdirSync(join(dir, "src"), { recursive: true });
                writeFileSync(join(dir, "src", "a.js"), "export const alpha = 1;\n");
                writeFileSync(join(dir, "src", "b.js"), "export const beta = 2;\n");
                writeFileSync(
                    join(dir, "test", "a.test.js"),
                    "import { alpha } from '../src/a.js';\nconsole.log(alpha);\n",
                );
                writeFileSync(join(dir, "test", "helper.js"), "export const alpha = 99;\n");
                await buildGraph(dir, { quiet: true });

                const rwMultiDot = rewriteShellExplorationCommand('grep -n "alpha" test/*.test.js', { repoRoot: dir });
                assert.ok(
                    rwMultiDot &&
                        rwMultiDot.includes("plexer grep") &&
                        rwMultiDot.includes("test/a.test.js") &&
                        !rwMultiDot.includes("helper.js"),
                    `expected lossless multi-dot glob rewrite, got: ${rwMultiDot}`,
                );

                const rwMixed = rewriteShellExplorationCommand('grep -n "alpha" src/a.js src/*.js', { repoRoot: dir });
                assert.ok(
                    rwMixed && rwMixed.includes("plexer grep"),
                    `expected mixed same-ext glob rewrite, got: ${rwMixed}`,
                );
            } finally {
                rmSync(dir, { recursive: true, force: true });
            }
        });
    });
});

describe("performance: zero-hydration SQLite reads", () => {
    function withTempDir(prefix, fn) {
        const dir = mkdtempSync(join(tmpdir(), prefix));
        try {
            return fn(dir);
        } finally {
            invalidateGraphCaches(contextDirFor(dir));
            rmSync(dir, { recursive: true, force: true });
        }
    }

    async function withTempDirAsync(prefix, fn) {
        const dir = mkdtempSync(join(tmpdir(), prefix));
        try {
            return await fn(dir);
        } finally {
            invalidateGraphCaches(contextDirFor(dir));
            rmSync(dir, { recursive: true, force: true });
        }
    }

    function createSampleRepo(root) {
        mkdirSync(join(root, "src", "core"), { recursive: true });
        mkdirSync(join(root, "src", "app"), { recursive: true });
        mkdirSync(join(root, "test"), { recursive: true });
        mkdirSync(join(root, "docs"), { recursive: true });

        writeFileSync(
            join(root, "src", "core", "math.js"),
            [
                "export function compute_total(a, b) {",
                "  return helperScale(a) + helperScale(b);",
                "}",
                "",
                "function helperScale(x) {",
                "  return x * 2;",
                "}",
                "",
                "export class Calculator {",
                "  add(x, y) {",
                "    return compute_total(x, y);",
                "  }",
                "}",
                "",
            ].join("\n"),
        );

        writeFileSync(
            join(root, "src", "app", "service.js"),
            [
                "import { compute_total, Calculator } from '../core/math.js';",
                "",
                "export function runInvoice(items) {",
                "  const calc = new Calculator();",
                "  return compute_total(items.length, calc.add(1, 2));",
                "}",
                "",
                "function helperScale(n) {",
                "  return n + 1;",
                "}",
                "",
                "export function wrapService(items) {",
                "  return helperScale(runInvoice(items));",
                "}",
                "",
            ].join("\n"),
        );

        writeFileSync(
            join(root, "src", "app", "entry.js"),
            [
                "import { wrapService } from './service.js';",
                "",
                "export function mainEntry() {",
                "  return wrapService([1, 2, 3]);",
                "}",
                "",
            ].join("\n"),
        );

        writeFileSync(
            join(root, "test", "math.test.js"),
            [
                "import { compute_total } from '../src/core/math.js';",
                "",
                "export function testComputeTotal() {",
                "  return compute_total(2, 3);",
                "}",
                "",
            ].join("\n"),
        );

        writeFileSync(join(root, "docs", "overview.md"), "# Overview\nUses `src/core/math.js` for totals.\n");
    }

    function cmpStr(a, b) {
        return a < b ? -1 : a > b ? 1 : 0;
    }

    function sortNodesLikeSqliteQuery(nodes) {
        return [...nodes].sort(
            (a, b) =>
                spanStart(a.span, 0) - spanStart(b.span, 0) ||
                (a.kind === "file" ? -1 : b.kind === "file" ? 1 : 0) ||
                cmpStr(a.id, b.id),
        );
    }

    function sortEdges(edges) {
        return [...edges].sort(
            (a, b) => cmpStr(a.source, b.source) || cmpStr(a.relation, b.relation) || cmpStr(a.target, b.target),
        );
    }

    function makeFakeCliCtx(root) {
        const stdout = [];
        const stderr = [];
        let exitCode = 0;
        const absRoot = resolve(root);
        return {
            cwd: absRoot,
            invokedName: "callers",
            globalOpts: {},
            io: {},
            getGlobalDir: () => undefined,
            getSessionId: () => null,
            queryRoot: (arg) => (arg ? resolve(absRoot, arg) : absRoot),
            splitTrailingDir: (list) => ({ rawList: Array.isArray(list) ? list : [list], dirArg: undefined }),
            refreshBefore: async () => {},
            outLine: (s) => stdout.push(`${s}\n`),
            writeOut: (s) => stdout.push(String(s)),
            errLine: (s) => stderr.push(`${s}\n`),
            exit: (code) => {
                exitCode = code;
            },
            getOutput: () => stdout.join(""),
            getError: () => stderr.join(""),
            getExitCode: () => exitCode,
        };
    }

    function createMulberry32(seed) {
        let a = seed >>> 0;
        return () => {
            a = (a + 0x6d2b79f5) >>> 0;
            let t = Math.imul(a ^ (a >>> 15), 1 | a);
            t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
            return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
        };
    }

    describe("Wave 6 Track #1a: Zero-Hydration SQLite Query Layer", () => {
        it("1. Equivalence tests: all SQLite point/edge/walk/blast queries match hydrated loadGraphCached 100%", async () => {
            await withTempDirAsync("plexer-zh-eq-", async (repo) => {
                createSampleRepo(repo);
                const outDir = contextDirFor(repo);
                await buildGraph(repo, { outDir });
                invalidateGraphCaches(outDir);

                const graph = loadGraphCached(outDir);
                assert.ok(graph && graph.nodes.length > 0, "expected built graph");
                assert.equal(getSqliteNodeCount(outDir), graph.nodes.length);

                // queryIndexedFilesSqlite (full + prefix)
                const expectedFiles = [...new Set(graph.nodes.map((n) => n.path).filter(Boolean))].sort();
                assert.deepStrictEqual(queryIndexedFilesSqlite(outDir), expectedFiles);
                for (const prefix of ["src", "src/core", "src/app", "test", "nonexistent"]) {
                    const norm = normalizePathPrefix(prefix);
                    assert.deepStrictEqual(
                        queryIndexedFilesSqlite(outDir, { prefix }),
                        expectedFiles.filter((p) => pathUnderPrefix(p, norm)),
                    );
                }

                // queryFileNodesSqlite for every indexed file + nonexistent file
                for (const relPath of [...expectedFiles, "src/missing.js"]) {
                    const expected = sortNodesLikeSqliteQuery(graph.nodes.filter((n) => n.path === relPath));
                    assert.deepStrictEqual(queryFileNodesSqlite(outDir, relPath), expected);
                }

                const subsetIds = [...graph.nodes.map((n) => n.id), "missing#id"];
                const byIdsMap = queryNodesByIdsSqlite(outDir, subsetIds);
                assert.equal(byIdsMap.size, graph.nodes.length);
                for (const n of graph.nodes) {
                    assert.deepStrictEqual(byIdsMap.get(n.id), n);
                }
                assert.equal(byIdsMap.has("missing#id"), false);

                // queryIncomingEdgesSqlite (all + relation filter + maxEdges)
                for (const n of graph.nodes) {
                    const expectedIn = sortEdges(graph.edges.filter((e) => e.target === n.id));
                    const actualIn = queryIncomingEdgesSqlite(outDir, [n.id], { maxEdges: Infinity });
                    assert.deepStrictEqual(actualIn, expectedIn, `incoming edges mismatch for ${n.id}`);

                    const expectedInCalls = sortEdges(
                        graph.edges.filter((e) => e.target === n.id && e.relation === "calls"),
                    );
                    assert.deepStrictEqual(
                        queryIncomingEdgesSqlite(outDir, [n.id], { relations: ["calls"], maxEdges: Infinity }),
                        expectedInCalls,
                    );
                }

                // Verify EXPLAIN QUERY PLAN uses idx_graph_edges_in_walk for incoming edges & in-degree
                const store = openSqliteStore(outDir, { create: false, readOnly: true });
                const planIn = prepareStmt(
                    store,
                    "EXPLAIN QUERY PLAN SELECT source, relation, target FROM graph_edges WHERE target IN (?) AND relation IN ('calls')",
                ).all("src/core/math.js#compute_total");
                assert.ok(
                    planIn.some((r) => String(r.detail ?? "").includes("idx_graph_edges_in_walk")),
                    `expected idx_graph_edges_in_walk in plan: ${JSON.stringify(planIn)}`,
                );

                // queryInDegreeSqlite matches computeInDegree
                for (const n of graph.nodes) {
                    const expectedDeg = graph.edges.filter(
                        (e) =>
                            e.target === n.id &&
                            WALK_RELATIONS.has(e.relation) &&
                            e.confidence !== "interface_dispatch" &&
                            e.relation !== "interface_dispatch",
                    ).length;
                    assert.equal(queryInDegreeSqlite(outDir, n.id), expectedDeg);
                }
            });
        });

        it("2. Randomized property equivalence over synthetic SQLite graphs with rich metadata & >250 node batches", () => {
            withTempDir("plexer-zh-prop-", (dir) => {
                const outDir = contextDirFor(dir);
                const rng = createMulberry32(0x5a3e91c7);
                const rels = [
                    "calls",
                    "references",
                    "imports",
                    "reexports",
                    "extends",
                    "doc_link",
                    "interface_dispatch",
                ];
                const confs = ["extracted", "inferred", "ambiguous", "interface_dispatch"];
                const files = Array.from({ length: 18 }, (_, i) =>
                    i % 5 === 0 ? `test/mod_${i}.test.js` : `src/pkg_${i % 3}/mod_${i}.js`,
                );
                const nodes = [];
                for (let i = 0; i < files.length; i++) {
                    const p = files[i];
                    nodes.push({
                        id: p,
                        path: p,
                        kind: "file",
                        name: p.split("/").pop(),
                        span: "L1-L200",
                        exported: false,
                    });
                    for (let s = 0; s < 16; s++) {
                        const start = 5 + s * 10;
                        const symName = s % 4 === 0 ? `shared_fn_${s}` : `sym_${i}_${s}`;
                        const owner = s % 3 === 0 ? `Cls${i}` : undefined;
                        const id = owner ? `${p}#${owner}.${symName}` : `${p}#${symName}`;
                        nodes.push({
                            id,
                            path: p,
                            kind: owner ? "method" : "function",
                            name: symName,
                            span: `L${start}-L${start + 6}`,
                            signature: `function ${symName}(a)`,
                            exported: rng() > 0.4,
                            ...(owner ? { owner } : {}),
                            ...(rng() > 0.5 ? { summary: `Summary for ${symName}` } : {}),
                            ...(rng() > 0.7 ? { defaultExport: true } : {}),
                        });
                    }
                }
                // Total nodes = 18 * 17 = 306 (> 250 chunk boundary!)
                const edgeSet = new Set();
                const edges = [];
                for (let k = 0; k < 420; k++) {
                    const src = nodes[Math.floor(rng() * nodes.length)];
                    const tgt = nodes[Math.floor(rng() * nodes.length)];
                    if (src.id === tgt.id) continue;
                    const rel = rels[Math.floor(rng() * rels.length)];
                    const key = `${src.id}\0${rel}\0${tgt.id}`;
                    if (edgeSet.has(key)) continue;
                    edgeSet.add(key);
                    const conf = rel === "interface_dispatch" ? "interface_dispatch" : confs[Math.floor(rng() * 3)];
                    edges.push({
                        source: src.id,
                        target: tgt.id,
                        relation: rel,
                        confidence: conf,
                        ...(rng() > 0.7 ? { typeOnly: true } : {}),
                        ...(rng() > 0.5 ? { sites: [1 + Math.floor(rng() * 190)] } : {}),
                    });
                }

                const store = openSqliteStore(outDir, { create: true, readOnly: false });
                writeGraphToSqlite(store, { meta: { root: dir, languages: ["javascript"] }, nodes, edges });
                invalidateGraphCaches(outDir);

                const hydrated = loadGraphCached(outDir);
                assert.equal(getSqliteNodeCount(outDir), hydrated.nodes.length);

                // >250 IDs batch fetch equivalence
                const allMap = queryNodesByIdsSqlite(
                    outDir,
                    hydrated.nodes.map((n) => n.id),
                );
                assert.equal(allMap.size, hydrated.nodes.length);
                for (const n of hydrated.nodes) assert.deepStrictEqual(allMap.get(n.id), n);

                // WAL invalidation: mutate SQLite with a new node and verify LRU immediately updates
                const extraNode = {
                    id: "src/new_file.js#freshFn",
                    path: "src/new_file.js",
                    kind: "function",
                    name: "freshFn",
                    span: "L1-L3",
                    exported: true,
                };
                const rwStore = openSqliteStore(outDir, { create: false, readOnly: false });
                writeGraphToSqlite(rwStore, {
                    meta: { root: dir, languages: ["javascript"] },
                    nodes: [...nodes, extraNode],
                    edges,
                });
                assert.equal(getSqliteNodeCount(outDir), nodes.length + 1);
                assert.equal(queryNodesByIdsSqlite(outDir, [extraNode.id]).get(extraNode.id)?.name, "freshFn");
                assert.ok(queryIndexedFilesSqlite(outDir).includes("src/new_file.js"));
            });
        });

        it("3. Adaptive dual-path mode: cold SQLite -> sqlite, warm small -> ram, warm over threshold -> sqlite", async () => {
            await withTempDirAsync("plexer-zh-mode-", async (repo) => {
                createSampleRepo(repo);
                const outDir = contextDirFor(repo);
                await buildGraph(repo, { outDir });
                invalidateGraphCaches(outDir);

                assert.equal(LARGE_REPO_HYDRATION_THRESHOLD, 15000);

                let hydratedCount = 0;
                registerGraphLoadedHook((loadedDir) => {
                    if (resolve(loadedDir) === resolve(outDir)) hydratedCount++;
                });

                // Cold SQLite: no warm graph, resolves to sqlite with ZERO hydration
                assert.equal(getWarmGraphIfCached(outDir), null);
                assert.equal(shouldUseZeroHydration(outDir, { hasWarmGraph: false }), true);
                const coldMode = resolveFastQueryMode(outDir);
                assert.equal(coldMode.mode, "sqlite");
                assert.equal(coldMode.outDir, resolve(outDir));
                assert.equal(hydratedCount, 0, "resolveFastQueryMode on cold SQLite must not hydrate");
                assert.equal(getWarmGraphIfCached(outDir), null);

                // Warm RAM graph (small repo <= threshold): resolves to ram reusing exact graph
                const warmGraph = loadGraphCached(outDir);
                assert.equal(hydratedCount, 1);
                assert.equal(getWarmGraphIfCached(outDir), warmGraph);
                assert.equal(shouldUseZeroHydration(outDir, { hasWarmGraph: true }), false);
                const warmMode = resolveFastQueryMode(outDir);
                assert.equal(warmMode.mode, "ram");
                assert.equal(warmMode.graph, warmGraph);

                // Threshold exceeded (simulated via custom threshold < nodeCount): switches to sqlite!
                const nodeCount = getSqliteNodeCount(outDir);
                assert.ok(nodeCount > 5, `expected >5 nodes, got ${nodeCount}`);
                assert.equal(shouldUseZeroHydration(outDir, { hasWarmGraph: true, threshold: 3 }), true);
                const largeMode = resolveFastQueryMode(outDir, { threshold: 3 });
                assert.equal(largeMode.mode, "sqlite");
                assert.equal(largeMode.outDir, resolve(outDir));

                // Boundary: nodeCount === threshold stays in ram
                assert.equal(shouldUseZeroHydration(outDir, { hasWarmGraph: true, threshold: nodeCount }), false);
                assert.equal(resolveFastQueryMode(outDir, { threshold: nodeCount }).mode, "ram");
            });
        });

        it("4. Zero-hydration end-to-end parity: skeleton, read <file:sym> and grep execute cold with ZERO loadGraphCached hydration", async () => {
            await withTempDirAsync("plexer-zh-e2e-", async (repo) => {
                createSampleRepo(repo);
                const outDir = contextDirFor(repo);
                await buildGraph(repo, { outDir });

                let hydrations = 0;
                registerGraphLoadedHook((loadedDir) => {
                    if (resolve(loadedDir) === resolve(outDir)) hydrations++;
                });

                // --- Phase A: COLD SQLite execution (must trigger ZERO hydrations!) ---
                invalidateGraphCaches(outDir);
                hydrations = 0;

                const coldSkelExact = skeleton(repo, "src/core/math.js");
                const coldSkelSuffix = skeleton(repo, "math.js");
                const coldSkelDir = skeleton(repo, "src/app/");
                const skelCliCtx = makeFakeCliCtx(repo);
                await executeReadOrViewAction(skelCliCtx, ["src/core/math.js"], {
                    skeleton: true,
                    json: true,
                    refresh: false,
                });
                const coldSkelCliJson = JSON.parse(skelCliCtx.getOutput());

                const coldReadSym = readSpans(repo, "src/core/math.js:compute_total");
                const coldReadMethod = readSpans(repo, "math.js:Calculator.add");
                const coldReadCallers = readSpans(repo, "src/core/math.js:compute_total", { callers: true });

                const captureGrepJson = (pattern, extraOpts = {}) => {
                    const origLog = console.log;
                    let buf = "";
                    console.log = (s) => {
                        buf += String(s);
                    };
                    try {
                        runGrepCommand(pattern, repo, { json: true, skipIgnoredScan: true, ...extraOpts });
                    } finally {
                        console.log = origLog;
                    }
                    return JSON.parse(buf);
                };
                const coldGrepAll = captureGrepJson("compute_total");
                const coldGrepScoped = captureGrepJson("helperScale", { in: "src/app" });

                assert.equal(hydrations, 0, "cold skeleton/read/grep must perform ZERO full graph hydrations");
                assert.equal(
                    getWarmGraphIfCached(outDir),
                    null,
                    "graphCache must remain completely unhydrated after cold queries",
                );

                // --- Phase B: WARM RAM execution (hydrate once, then compare 100% parity) ---
                const warmGraph = loadGraphCached(outDir);
                assert.ok(warmGraph);
                assert.equal(hydrations, 1);

                const warmSkelExact = skeleton(repo, "src/core/math.js");
                const warmSkelSuffix = skeleton(repo, "math.js");
                const warmSkelDir = skeleton(repo, "src/app/");
                const warmSkelCliCtx = makeFakeCliCtx(repo);
                await executeReadOrViewAction(warmSkelCliCtx, ["src/core/math.js"], {
                    skeleton: true,
                    json: true,
                    refresh: false,
                });
                const warmSkelCliJson = JSON.parse(warmSkelCliCtx.getOutput());

                const warmReadSym = readSpans(repo, "src/core/math.js:compute_total");
                const warmReadMethod = readSpans(repo, "math.js:Calculator.add");
                const warmReadCallers = readSpans(repo, "src/core/math.js:compute_total", { callers: true });

                const warmGrepAll = captureGrepJson("compute_total");
                const warmGrepScoped = captureGrepJson("helperScale", { in: "src/app" });

                // Assert 100% behavioral parity between zero-hydration SQLite and hydrated RAM
                assert.deepStrictEqual(coldSkelExact, warmSkelExact);
                assert.deepStrictEqual(coldSkelSuffix, warmSkelSuffix);
                assert.deepStrictEqual(coldSkelDir, warmSkelDir);
                assert.deepStrictEqual(coldSkelCliJson, warmSkelCliJson);
                assert.ok(coldSkelExact.entries.some((e) => e.name === "compute_total"));

                assert.deepStrictEqual(coldReadSym, warmReadSym);
                assert.deepStrictEqual(coldReadMethod, warmReadMethod);
                assert.deepStrictEqual(coldReadCallers, warmReadCallers);
                assert.match(coldReadSym.blocks[0].code, /compute_total/);
                assert.ok(coldReadCallers.blocks[0].callers?.length > 0);

                assert.deepStrictEqual(coldGrepAll, warmGrepAll);
                assert.deepStrictEqual(coldGrepScoped, warmGrepScoped);
                assert.ok(coldGrepAll.totalHits >= 3);
                assert.ok(coldGrepAll.groups.some((g) => g.symbol?.name === "runInvoice"));
            });
        });
    });
});
