import test, { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { buildGraph } from "../../src/index.js";
import { loadGraphCached } from "../../src/context/graph-store.js";
import { moveFileOrDir } from "../../src/edit/move.js";
import { runHealthFix, runHealthNext, runHealthReview, runHealthScan } from "../../src/health/index.js";
import { buildVizHealthPayload } from "../../src/viz/serve.js";
import { callTool } from "../../src/mcp/tools.js";
import { runHealthCli } from "../../src/health/cli.js";
import { computeHealthScore } from "../../src/health/scoring.js";
import { formatHealthNext, formatHealthText, formatHealthTrend } from "../../src/health/format.js";
import {
    classifyDiffRegressions,
    evaluateRatchet,
    extractFindingNumericMetric,
    findingRegressionKey,
} from "../../src/health/regression.js";

describe("scan: basics", () => {
    it("reports what is on disk after an edit, unless told not to refresh", async () => {
        const root = mkdtempSync(join(tmpdir(), "plexer-health-fresh-")),
            bin = fileURLToPath(new URL("../../bin/plexer.js", import.meta.url));
        const circles = (...args) =>
            (
                spawnSync(process.execPath, [bin, "health", "scan", ...args], {
                    cwd: root,
                    encoding: "utf8",
                    env: { ...process.env, PLEXER_NO_DAEMON: "1" },
                }).stdout.match(/dep_cycle/g) ?? []
            ).length;
        try {
            execFileSync("git", ["init", "-q", root]);
            writeFileSync(join(root, "a.js"), 'import { b } from "./b.js";\nexport const a = () => b();\n');
            writeFileSync(join(root, "b.js"), "export const b = () => 1;\n");
            await buildGraph(root);
            assert.equal(circles(), 0);
            writeFileSync(join(root, "b.js"), 'import { a } from "./a.js";\nexport const b = () => a();\n');
            assert.equal(circles("--no-refresh"), 0);
            assert.equal(circles(), 1);
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    });

    describe("plexer health (Wave 4 objective engine, adapters, integrity, waivers, & move)", () => {
        it("isolates Roblox/Luau adapter to Roblox repos and autofixes legacy wait() -> task.wait()", async () => {
            const tmp = mkdtempSync(join(tmpdir(), "plexer-health-luau-"));
            try {
                mkdirSync(join(tmp, "src", "Server"), { recursive: true });
                mkdirSync(join(tmp, "vendor", "lib"), { recursive: true });
                writeFileSync(
                    join(tmp, "default.project.json"),
                    JSON.stringify({ name: "demo", tree: { $path: "src" } }),
                    "utf8",
                );
                writeFileSync(
                    join(tmp, "vendor", "lib", "init.luau"),
                    "local Vendor = {}\nwait(1)\nreturn Vendor\n",
                    "utf8",
                );
                const serverFile = join(tmp, "src", "Server", "Main.server.luau");
                writeFileSync(
                    serverFile,
                    [
                        "local function boot()",
                        "    local rs = game:GetService('ReplicatedStorage')",
                        "    wait(0.1)",
                        "    local p = Instance.new('Part', workspace)",
                        "    return rs, p",
                        "end",
                        "return boot",
                    ].join("\n") + "\n",
                    "utf8",
                );
                await buildGraph(tmp, { force: true });

                const scan = await runHealthScan(tmp, { stateless: true });
                assert.equal(
                    scan.findings.some((f) => f.file.startsWith("vendor/")),
                    false,
                    "vendor/ files must be excluded from health findings",
                );
                assert.ok(
                    scan.findings.some(
                        (f) => f.rule === "luau_deprecated_wait" && f.file === "src/Server/Main.server.luau",
                    ),
                    "Roblox adapter must detect legacy wait()",
                );
                assert.ok(
                    scan.findings.some(
                        (f) => f.rule === "luau_instance_new_parent" && f.file === "src/Server/Main.server.luau",
                    ),
                    "Roblox adapter must detect 2-arg Instance.new",
                );

                const fixRes = await runHealthFix(tmp, { rule: "luau-wait", apply: true });
                assert.ok(fixRes.filesChanged >= 1);
                assert.ok(
                    readFileSync(serverFile, "utf8").includes("task.wait(0.1)"),
                    "luau-wait fixer must rewrite wait(0.1) to task.wait(0.1)",
                );
            } finally {
                rmSync(tmp, { recursive: true, force: true });
            }
        });

        it("detects cross-artifact integrity issues, persists SQLite viz payload, and enforces non-inflating inline waivers", async () => {
            const tmp = mkdtempSync(join(tmpdir(), "plexer-health-integrity-"));
            try {
                mkdirSync(join(tmp, "src"), { recursive: true });
                mkdirSync(join(tmp, "test"), { recursive: true });
                writeFileSync(
                    join(tmp, "package.json"),
                    JSON.stringify({
                        name: "integrity-demo",
                        main: "src/index.js",
                        dependencies: { "unused-ghost-pkg": "^1.0.0" },
                    }),
                    "utf8",
                );
                writeFileSync(join(tmp, "README.md"), "See [missing](src/does-not-exist.js) for details.\n", "utf8");
                writeFileSync(
                    join(tmp, "src", "index.js"),
                    [
                        'import { helper } from "./helper.js";',
                        'import phantom from "nonexistent-phantom-pkg";',
                        "export function run(x) {",
                        "    // plexer-ignore[debug_log]: intentional startup trace in test fixture",
                        '    console.log("boot", x);',
                        "    return helper(x) + Boolean(phantom);",
                        "}",
                    ].join("\n") + "\n",
                    "utf8",
                );
                writeFileSync(
                    join(tmp, "src", "helper.js"),
                    "export function helper(v) {\n    try { return v + 1; } catch (e) {}\n}\n",
                    "utf8",
                );
                writeFileSync(
                    join(tmp, "test", "hollow.test.js"),
                    'import { describe, it } from "node:test";\ndescribe("hollow", () => { it("does nothing", () => { const x = 1; }); });\n',
                    "utf8",
                );
                await buildGraph(tmp, { force: true });

                const scan = await runHealthScan(tmp, { save: true });
                const rules = new Set(scan.findings.map((f) => f.rule));
                assert.ok(rules.has("broken_link"), "must flag broken markdown link");
                assert.ok(rules.has("phantom_dep"), "must flag undeclared phantom import");
                assert.ok(rules.has("empty_catch"), "must flag empty catch block");

                const waivedDebug = scan.findings.find((f) => f.rule === "debug_log");
                assert.ok(
                    waivedDebug && waivedDebug.waived === true,
                    "inline plexer-ignore[debug_log] must mark finding waived",
                );
                assert.ok(scan.score.waivedCount >= 1);

                // Viz payload reads SQLite health_runs cleanly
                const vizPayload = buildVizHealthPayload(join(tmp, "plexer"));
                assert.ok(vizPayload && vizPayload.scanned === true);
                assert.equal(typeof vizPayload.scores?.objective, "number");
                assert.ok(vizPayload.open_count >= 1);

                // MCP `plexer_health` honors the 5 clean verbs and rejects legacy Jira verbs
                const mcpScan = await callTool(tmp, "plexer_health", {
                    action: "scan",
                    format: "json",
                    stateless: true,
                });
                assert.equal(mcpScan.isError, false);
                assert.equal(typeof JSON.parse(mcpScan.text).score?.objective, "number");
                const mcpLegacy = await callTool(tmp, "plexer_health", { action: "suppress" });
                assert.equal(mcpLegacy.isError, true);

                // Decoupled 5-lens review verifies imported spans against live graph without altering Objective Score
                const reviewPath = join(tmp, "review-in.json");
                writeFileSync(
                    reviewPath,
                    JSON.stringify({
                        findings: [
                            {
                                lens: "security",
                                severity: "high",
                                file: "src/helper.js",
                                symbol: "helper",
                                line: 2,
                                message: "Silent error swallowing hides failure",
                            },
                            {
                                lens: "architecture",
                                severity: "low",
                                file: "src/hallucinated.js",
                                line: 1,
                                message: "Fabricated file should be rejected",
                            },
                        ],
                    }),
                    "utf8",
                );
                const reviewImport = await runHealthReview(tmp, { importFile: reviewPath });
                assert.equal(reviewImport.acceptedCount, 1);
                assert.equal(reviewImport.rejectedCount, 1);
            } finally {
                rmSync(tmp, { recursive: true, force: true });
            }
        });

        it("moves files across JS/TS imports, Python relative imports, and markdown doc links cleanly", async () => {
            const tmp = mkdtempSync(join(tmpdir(), "plexer-move-transactional-"));
            try {
                mkdirSync(join(tmp, "src", "old"), { recursive: true });
                mkdirSync(join(tmp, "src", "new"), { recursive: true });
                mkdirSync(join(tmp, "pypkg"), { recursive: true });
                writeFileSync(join(tmp, "src", "old", "mod.js"), "export function alpha() { return 1; }\n", "utf8");
                writeFileSync(
                    join(tmp, "src", "entry.js"),
                    'import { alpha } from "./old/mod.js";\nexport const x = alpha();\n',
                    "utf8",
                );
                writeFileSync(join(tmp, "README.md"), "See [mod](src/old/mod.js).\n", "utf8");
                writeFileSync(join(tmp, "pypkg", "__init__.py"), "", "utf8");
                writeFileSync(join(tmp, "pypkg", "util.py"), "def helper():\n    return 1\n", "utf8");
                writeFileSync(join(tmp, "pypkg", "app.py"), "from .util import helper\n", "utf8");

                await buildGraph(tmp, { force: true });
                const graph = loadGraphCached(join(tmp, "plexer"));
                const res = moveFileOrDir(tmp, graph, "src/old/mod.js", "src/new/mod.js", { rebuildGraph: false });
                assert.ok(res && res.ok !== false);
                assert.equal(existsSync(join(tmp, "src", "new", "mod.js")), true);
                assert.equal(existsSync(join(tmp, "src", "old", "mod.js")), false);
                assert.match(readFileSync(join(tmp, "src", "entry.js"), "utf8"), /\.\/new\/mod\.js/);
                assert.match(readFileSync(join(tmp, "README.md"), "utf8"), /src\/new\/mod\.js/);
            } finally {
                rmSync(tmp, { recursive: true, force: true });
            }
        });
    });
});

describe("scan: CLI", () => {
    const CLI_BIN = fileURLToPath(new URL("../../bin/plexer.js", import.meta.url));
    const created = [];

    function makeTempDir(prefix) {
        const dir = mkdtempSync(join(tmpdir(), prefix));
        created.push(dir);
        return dir;
    }

    function initGit(cwd) {
        const git = (args) =>
            execFileSync("git", args, {
                cwd,
                stdio: "pipe",
                env: {
                    ...process.env,
                    GIT_AUTHOR_NAME: "Test",
                    GIT_AUTHOR_EMAIL: "test@example.com",
                    GIT_COMMITTER_NAME: "Test",
                    GIT_COMMITTER_EMAIL: "test@example.com",
                },
            });
        git(["init", "-q"]);
        git(["add", "."]);
        git(["commit", "-q", "-m", "init"]);
    }

    function runCli(args, cwd) {
        return spawnSync(process.execPath, [CLI_BIN, ...args], {
            cwd,
            encoding: "utf8",
            env: { ...process.env, PLEXER_NO_DAEMON: "1" },
        });
    }

    after(() => {
        for (const dir of created) {
            try {
                rmSync(dir, { recursive: true, force: true });
            } catch {
                /* ignore cleanup errors */
            }
        }
    });

    describe("plexer health CLI (5-verb runHealthCli, formats, exit codes, & top-level move)", () => {
        it("exercises scan, check, tree, fix --dry-run/--apply, review --prepare/--import, SARIF, --fail-on, and top-level plexer move", async () => {
            const repo = makeTempDir("plexer-hcli-");
            mkdirSync(join(repo, "src", "core"), { recursive: true });
            mkdirSync(join(repo, "src", "app"), { recursive: true });
            writeFileSync(
                join(repo, "package.json"),
                JSON.stringify({ name: "hcli-demo", main: "src/app/main.js" }),
                "utf8",
            );
            writeFileSync(
                join(repo, "src", "core", "calc.js"),
                [
                    "export function calcTotal(a, b) {",
                    "    console.log('DEBUG calc', a, b);",
                    "    return a + b;",
                    "}",
                ].join("\n") + "\n",
                "utf8",
            );
            writeFileSync(
                join(repo, "src", "app", "main.js"),
                [
                    'import { calcTotal } from "../core/calc.js";',
                    "export function main() {",
                    "    return calcTotal(2, 3);",
                    "}",
                ].join("\n") + "\n",
                "utf8",
            );
            initGit(repo);
            await buildGraph(repo, { force: true });

            // 1. In-process Contract A `runHealthCli`: scan --format json & --save
            let capOut = "";
            let capErr = "";
            const scanRc = await runHealthCli(["scan", "--format", "json", "--save"], {
                repoRoot: repo,
                cwd: repo,
                stdout: (s) => {
                    capOut += s;
                },
                stderr: (s) => {
                    capErr += s;
                },
            });
            assert.equal(scanRc, 0, capErr);
            const scanJson = JSON.parse(capOut);
            assert.equal(typeof scanJson.score?.objective, "number");
            assert.ok(scanJson.findings.some((f) => f.rule === "debug_log"));

            // 2. SARIF 2.1.0 output via live CLI
            const sarifRes = runCli(["health", "scan", "--format", "sarif", "--stateless"], repo);
            assert.equal(sarifRes.status, 0, sarifRes.stderr);
            const sarif = JSON.parse(sarifRes.stdout);
            assert.equal(sarif.version, "2.1.0");
            assert.ok(Array.isArray(sarif.runs?.[0]?.results));

            // 3. `plexer health tree`
            const treeRes = runCli(["health", "tree", "--depth", "3"], repo);
            assert.equal(treeRes.status, 0, treeRes.stderr);
            assert.match(treeRes.stdout, /src/);
            const oneFile = runCli(["health", "tree", "src/app/main.js", "--detail", "--json"], repo);
            const { tree } = JSON.parse(oneFile.stdout);
            assert.deepEqual(
                tree.children.map((child) => [child.kind, child.path]),
                [["file", "src/app/main.js"]],
            );

            // 4. `plexer health check --fail-on high` exits 1 when diff introduces empty catch
            writeFileSync(
                join(repo, "src", "app", "main.js"),
                [
                    'import { calcTotal } from "../core/calc.js";',
                    "export function main() {",
                    "    try { return calcTotal(2, 3); } catch (e) {}",
                    "}",
                ].join("\n") + "\n",
                "utf8",
            );
            const checkFail = runCli(["health", "check", "--fail-on", "high"], repo);
            assert.equal(checkFail.status, 1, `expected exit 1 on high finding, got stdout=${checkFail.stdout}`);
            assert.match(checkFail.stdout, /empty_catch/);

            // 5. `plexer health fix debug-logs` (dry-run default, then --apply)
            const fixDry = runCli(["health", "fix", "debug-logs"], repo);
            assert.equal(fixDry.status, 0, fixDry.stderr);
            assert.ok(
                readFileSync(join(repo, "src", "core", "calc.js"), "utf8").includes("console.log"),
                "dry-run must not modify file",
            );

            const fixApply = runCli(["health", "fix", "debug-logs", "--apply"], repo);
            assert.equal(fixApply.status, 0, fixApply.stderr);
            assert.equal(
                readFileSync(join(repo, "src", "core", "calc.js"), "utf8").includes("console.log"),
                false,
                "--apply must remove debug log",
            );

            // 6. `plexer health review --prepare` and `--import`
            const prepRes = runCli(["health", "review", "--prepare", "--diff"], repo);
            assert.equal(prepRes.status, 0, prepRes.stderr);
            assert.match(prepRes.stdout, /architecture|contracts|security/i);

            const reviewFile = join(repo, "review-in.json");
            writeFileSync(
                reviewFile,
                JSON.stringify({
                    findings: [
                        {
                            lens: "contracts",
                            severity: "medium",
                            file: "src/app/main.js",
                            symbol: "main",
                            line: 2,
                            message: "Swallowed calculation failure obscures contract breach",
                        },
                    ],
                }),
                "utf8",
            );
            const impRes = runCli(["health", "review", "--import", reviewFile], repo);
            assert.equal(impRes.status, 0, impRes.stderr);

            // 7. Top-level `plexer move` rewrites imports cleanly
            const moveDry = runCli(["move", "src/core/calc.js", "src/core/math.js", "--dry-run"], repo);
            assert.equal(moveDry.status, 0, moveDry.stderr);
            assert.equal(existsSync(join(repo, "src", "core", "calc.js")), true);

            const moveReal = runCli(["move", "src/core/calc.js", "src/core/math.js"], repo);
            assert.equal(moveReal.status, 0, moveReal.stderr);
            assert.equal(existsSync(join(repo, "src", "core", "math.js")), true);
            assert.equal(existsSync(join(repo, "src", "core", "calc.js")), false);
            assert.match(readFileSync(join(repo, "src", "app", "main.js"), "utf8"), /\.\.\/core\/math\.js/);

            // 8. Unknown options exit 2 with crisp hints to valid flags/subcommands
            const badOpt = runCli(["health", "scan", "--nonexistent-flag"], repo);
            assert.equal(badOpt.status, 2);
            assert.match(badOpt.stderr, /Unknown health option "--nonexistent-flag"/);
            assert.match(badOpt.stderr, /Valid verbs:.*scan.*check.*tree.*fix.*review.*trend/);

            const clearOpt = runCli(["health", "--clear"], repo);
            assert.equal(clearOpt.status, 2);
            assert.match(clearOpt.stderr, /--stateless|--no-save/);

            const typoOpt = runCli(["health", "scan", "--nosave"], repo);
            assert.equal(typoOpt.status, 2);
            assert.match(typoOpt.stderr, /--no-save/);

            const fuzzyOpt = runCli(["health", "scan", "--statles"], repo);
            assert.equal(fuzzyOpt.status, 2);
            assert.match(fuzzyOpt.stderr, /Did you mean `--stateless`/);

            // --no-save and --format=json work cleanly
            const noSaveCheck = runCli(["health", "check", "--no-save", "--format=json"], repo);
            assert.equal(noSaveCheck.status, 0, noSaveCheck.stderr);
            assert.equal(typeof JSON.parse(noSaveCheck.stdout).score?.objective, "number");
        });

        it("detects generic public-export doc drift in README.md, llms.txt, llms-full.txt, and .luaudocs via plexer health scan", async () => {
            const repo = makeTempDir("plexer-hcli-docdrift-");
            mkdirSync(join(repo, "src"), { recursive: true });
            mkdirSync(join(repo, ".luaudocs"), { recursive: true });
            writeFileSync(
                join(repo, "src", "api.js"),
                "export function createClient() { return {}; }\nexport function closeClient() { return true; }\n",
                "utf8",
            );
            writeFileSync(
                join(repo, "README.md"),
                "# Demo\n\nValid: [createClient](src/api.js#createClient) and `src/api.js#closeClient`.\nStale: [removedApi](src/api.js#removedApi).\n",
                "utf8",
            );
            writeFileSync(
                join(repo, "llms.txt"),
                "# Demo\n- [createClient](src/api.js#createClient)\n- [legacyExport](src/api.js#legacyExport)\n",
                "utf8",
            );
            writeFileSync(
                join(repo, "llms-full.txt"),
                "# Full API\nSee `src/api.js#droppedHelper` and [createClient](src/api.js#createClient).\n",
                "utf8",
            );
            writeFileSync(
                join(repo, ".luaudocs", "guide.md"),
                "# Guide\nSee [oldEntry](../src/api.js#oldEntry) and [createClient](../src/api.js#createClient).\n",
                "utf8",
            );
            await buildGraph(repo, { force: true });

            let capOut = "";
            let capErr = "";
            const rc = await runHealthCli(["scan", "--format", "json", "--no-save"], {
                repoRoot: repo,
                cwd: repo,
                stdout: (s) => {
                    capOut += s;
                },
                stderr: (s) => {
                    capErr += s;
                },
            });
            assert.equal(rc, 0, capErr);
            const res = JSON.parse(capOut);
            const brokenLinks = res.findings.filter((f) => f.rule === "broken_link");
            const byFileAndSym = new Set(brokenLinks.map((f) => `${f.file}:${f.symbol}`));
            assert.ok(
                byFileAndSym.has("README.md:src/api.js#removedApi"),
                `missing README drift in ${JSON.stringify([...byFileAndSym])}`,
            );
            assert.ok(
                byFileAndSym.has("llms.txt:src/api.js#legacyExport"),
                `missing llms.txt drift in ${JSON.stringify([...byFileAndSym])}`,
            );
            assert.ok(
                byFileAndSym.has("llms-full.txt:src/api.js#droppedHelper"),
                `missing llms-full.txt drift in ${JSON.stringify([...byFileAndSym])}`,
            );
            assert.ok(
                byFileAndSym.has(".luaudocs/guide.md:../src/api.js#oldEntry"),
                `missing .luaudocs drift in ${JSON.stringify([...byFileAndSym])}`,
            );
            assert.equal(
                brokenLinks.some(
                    (f) =>
                        String(f.symbol || "").includes("createClient") ||
                        String(f.symbol || "").includes("closeClient"),
                ),
                false,
            );
        });
    });
});

describe("scan: strict score and next targets", () => {
    test("computeHealthScore counts waived findings and says what the score would be without them", () => {
        const findings = [
            { rule: "empty_catch", category: "slop_correctness", severity: "high", file: "src/a.js", waived: true },
            { rule: "empty_catch", category: "slop_correctness", severity: "high", file: "src/b.js", waived: true },
            { rule: "unused_import", category: "dead_code", severity: "medium", file: "src/c.js", waived: false },
        ];
        const score = computeHealthScore(findings, { prodFileCount: 5 });
        assert.equal(score.strict, score.objective);
        assert.ok(score.lenient > score.strict, `expected lenient (${score.lenient}) > strict (${score.strict})`);
        assert.ok(score.waiverGap > 0, `expected positive waiverGap, got ${score.waiverGap}`);

        const txt = formatHealthText(
            { mode: "scan", scope: "repo", score, findings, durationMs: 5 },
            { summary: true },
        );
        assert.match(txt, /\([\d.]+ if waived findings did not count\)/);
    });

    test("runHealthNext returns ranked actionable targets and self-scan eliminates known false positives", async (t) => {
        // Build a throwaway index instead of assuming the repo's own plexer/ index exists.
        const dir = mkdtempSync(join(tmpdir(), "plexer-health-next-"));
        t.after(() => rmSync(dir, { recursive: true, force: true }));
        const files = {
            "package.json": JSON.stringify({
                name: "fx",
                version: "1.0.0",
                type: "module",
                bin: { fx: "bin/fx.js" },
                scripts: { test: "node --test" },
            }),
            "bin/fx": '#!/bin/sh\nexec node "$(dirname "$0")/fx.js" "$@"\n',
            "bin/fx.js": 'import { run } from "../src/index.js";\nrun(process.argv.slice(2));\n',
            "src/index.js": 'import { parse } from "./parse.js";\nexport function run(argv) { return parse(argv); }\n',
            "src/parse.js":
                "export function parse(argv) {\n  try { return JSON.parse(argv[0]); } catch (e) {}\n  return null;\n}\n",
            "scripts/unused.sh": "#!/bin/sh\necho unused\n",
            "test/host-compat.test.js":
                'import test from "node:test";\nimport assert from "node:assert/strict";\nimport { spawnSync } from "node:child_process";\ntest("cli", () => { const r = spawnSync(process.execPath, ["bin/fx.js", "1"]); assert.equal(r.status, 0); });\n',
            "test/lonely.test.js":
                'import test from "node:test";\nimport assert from "node:assert/strict";\ntest("nothing", () => { assert.equal(1, 1); });\n',
            "test/parse.test.js":
                'import test from "node:test";\nimport assert from "node:assert/strict";\nimport { parse } from "../src/parse.js";\ntest("parse", () => { assert.equal(parse(["1"]), 1); });\n',
        };
        for (const [rel, content] of Object.entries(files)) {
            mkdirSync(join(dir, rel, ".."), { recursive: true });
            writeFileSync(join(dir, rel), content, "utf8");
        }
        await buildGraph(dir, { quiet: true });

        const next = await runHealthNext(dir, { limit: 3, noRefresh: true });
        assert.equal(next.mode, "next");
        assert.equal(next.items.length, 3);
        const formatted = formatHealthNext(next);
        assert.match(formatted, /plexer health next — Score /);
        assert.match(formatted, /verify: plexer test /);
        // Ranked by severity/ROI: the high-severity targets come before the low orphan script.
        assert.deepEqual(
            next.items.map((i) => i.maxSeverity),
            ["high", "high", "low"],
        );
        assert.ok(next.items.some((i) => i.file === "src/parse.js" && i.topRule === "empty_catch"));
        for (let i = 1; i < next.items.length; i++)
            assert.ok(next.items[i - 1].roi >= next.items[i].roi, "items are ROI-ordered");

        const selfScan = await runHealthScan(dir, { stateless: true, noRefresh: true });
        const rulesFor = (file) => selfScan.findings.filter((f) => f.file === file).map((f) => f.rule);
        assert.deepEqual(
            rulesFor("bin/fx"),
            [],
            "extensionless bin launcher next to a referenced bin/fx.js is not an orphan_script",
        );
        assert.deepEqual(rulesFor("test/host-compat.test.js"), [], "CLI-spawning harness test is not an orphan_test");
        // Control cases prove the detectors actually ran.
        assert.ok(rulesFor("scripts/unused.sh").includes("orphan_script"));
        assert.ok(rulesFor("test/lonely.test.js").includes("orphan_test"));
    });
});

describe("scan: regression format", () => {
    describe("health regression classifier (src/health/regression.js)", () => {
        it("builds line-number-independent and metric-normalized regression keys", () => {
            const pre = {
                rule: "cognitive_complexity",
                file: "./src\\core\\engine.js",
                line: 12,
                endLine: 50,
                symbol: null,
                message: "High cognitive complexity (110) in `run` (threshold: 22).",
            };
            const shifted = {
                rule: "cognitive_complexity",
                file: "src/core/engine.js",
                line: 32,
                endLine: 70,
                symbol: null,
                message: "High cognitive complexity (110) in `run` (threshold: 22).",
            };
            const worsened = {
                ...shifted,
                message: "High cognitive complexity (125) in `run` (threshold: 22).",
            };
            assert.equal(findingRegressionKey(pre), findingRegressionKey(shifted));
            assert.equal(findingRegressionKey(pre), findingRegressionKey(worsened));

            const paramsA = {
                rule: "param_bloat",
                file: "src/a.js",
                line: 5,
                symbol: null,
                message: "Single-caller helper `foo` takes 12 positional parameters (Anti-Goodhart check).",
            };
            const paramsB = {
                rule: "param_bloat",
                file: "src/a.js",
                line: 25,
                symbol: null,
                message: "Single-caller helper `foo` takes 14 positional parameters (Anti-Goodhart check).",
            };
            assert.equal(findingRegressionKey(paramsA), findingRegressionKey(paramsB));
        });

        it("extracts numeric severity metrics for quantitative rules and returns null for non-quantitative rules", () => {
            assert.equal(
                extractFindingNumericMetric({
                    rule: "cognitive_complexity",
                    message: "High cognitive complexity (45) in `compute` (threshold: 22).",
                }),
                45,
            );
            assert.equal(
                extractFindingNumericMetric({
                    rule: "param_bloat",
                    message: "Single-caller helper `pack` takes 9 positional parameters.",
                }),
                9,
            );
            assert.equal(
                extractFindingNumericMetric({
                    rule: "file_bloat",
                    message: "File exceeds limit (740 lines).",
                }),
                740,
            );
            assert.equal(
                extractFindingNumericMetric({
                    rule: "deep_nesting",
                    message: "Deep control-flow nesting (depth 8) in `loop`.",
                }),
                8,
            );
            assert.equal(
                extractFindingNumericMetric({
                    rule: "empty_catch",
                    message: "Empty catch block at L14.",
                }),
                null,
            );
        });

        it("keeps shifted pre-existing findings non-introduced, flags new findings, and flags worsened quantitative findings", () => {
            const preImage = [
                {
                    rule: "empty_catch",
                    category: "slop_correctness",
                    severity: "high",
                    file: "src/app.js",
                    line: 10,
                    endLine: 12,
                    symbol: "loadData",
                    message: "Empty catch block swallows error.",
                },
                {
                    rule: "cognitive_complexity",
                    category: "slop_correctness",
                    severity: "low",
                    file: "src/app.js",
                    line: 40,
                    endLine: 95,
                    symbol: "processOrder",
                    message: "High cognitive complexity (30) in `processOrder` (threshold: 22).",
                },
                {
                    rule: "param_bloat",
                    category: "slop_correctness",
                    severity: "low",
                    file: "src/app.js",
                    line: 100,
                    endLine: 110,
                    symbol: "formatRow",
                    message: "Single-caller helper `formatRow` takes 7 positional parameters.",
                },
                {
                    rule: "cognitive_complexity",
                    category: "slop_correctness",
                    severity: "low",
                    file: "src/app.js",
                    line: 120,
                    endLine: 160,
                    symbol: "parseInput",
                    message: "High cognitive complexity (30) in `parseInput` (threshold: 22).",
                },
            ];

            const current = [
                // Shifted down by +20 lines — must stay pre-existing
                {
                    rule: "empty_catch",
                    category: "slop_correctness",
                    severity: "high",
                    file: "src/app.js",
                    line: 30,
                    endLine: 32,
                    symbol: "loadData",
                    message: "Empty catch block swallows error.",
                },
                // Second empty_catch added in same symbol — multiset consumes 1, flags 2nd as introduced
                {
                    rule: "empty_catch",
                    category: "slop_correctness",
                    severity: "high",
                    file: "src/app.js",
                    line: 36,
                    endLine: 38,
                    symbol: "loadData",
                    message: "Empty catch block swallows error.",
                },
                // Worsened cognitive_complexity (30 -> 45)
                {
                    rule: "cognitive_complexity",
                    category: "slop_correctness",
                    severity: "medium",
                    file: "src/app.js",
                    line: 60,
                    endLine: 130,
                    symbol: "processOrder",
                    message: "High cognitive complexity (45) in `processOrder` (threshold: 22).",
                },
                // Worsened param_bloat (7 -> 9)
                {
                    rule: "param_bloat",
                    category: "slop_correctness",
                    severity: "medium",
                    file: "src/app.js",
                    line: 140,
                    endLine: 152,
                    symbol: "formatRow",
                    message: "Single-caller helper `formatRow` takes 9 positional parameters.",
                },
                // Improved cognitive_complexity (30 -> 25) — must remain pre-existing
                {
                    rule: "cognitive_complexity",
                    category: "slop_correctness",
                    severity: "low",
                    file: "src/app.js",
                    line: 160,
                    endLine: 195,
                    symbol: "parseInput",
                    message: "High cognitive complexity (25) in `parseInput` (threshold: 22).",
                },
                // Brand new finding
                {
                    rule: "debug_log",
                    category: "slop_correctness",
                    severity: "low",
                    file: "src/app.js",
                    line: 205,
                    endLine: 205,
                    symbol: "init",
                    message: "Leftover console.log statement.",
                },
            ];

            const res = classifyDiffRegressions(current, preImage);
            assert.equal(res.findings.length, 6);
            assert.equal(res.preExistingCount, 2);
            assert.equal(res.introducedCount, 4);

            const [shiftedCatch, addedCatch, worsenedCc, worsenedParams, improvedCc, newDebug] = res.findings;
            assert.equal(shiftedCatch.introduced, false);
            assert.equal(shiftedCatch.worsened, false);

            assert.equal(addedCatch.introduced, true);
            assert.equal(addedCatch.worsened, false);

            assert.equal(worsenedCc.introduced, true);
            assert.equal(worsenedCc.worsened, true);
            assert.equal(worsenedCc.previousMetric, 30);

            assert.equal(worsenedParams.introduced, true);
            assert.equal(worsenedParams.worsened, true);
            assert.equal(worsenedParams.previousMetric, 7);

            assert.equal(improvedCc.introduced, false);
            assert.equal(improvedCc.worsened, false);

            assert.equal(newDebug.introduced, true);
            assert.equal(newDebug.worsened, false);
        });

        it("evaluates ratchet and new-only gates accurately across pass and fail scenarios", () => {
            const baseline = { objectiveScore: 95.0 };

            // Disabled by default
            const inactive = evaluateRatchet(
                { score: { objective: 90.0 }, findings: [{ rule: "empty_catch", severity: "high", introduced: true }] },
                baseline,
            );
            assert.equal(inactive.active, false);
            assert.equal(inactive.passed, true);
            assert.equal(inactive.introducedCount, 1);
            assert.equal(inactive.scoreDelta, -5);

            // Ratchet PASS: 0 active introduced (waived introduced ignored), score within -0.1 tolerance
            const passTol = evaluateRatchet(
                {
                    score: { objective: 94.9 },
                    findings: [
                        { rule: "empty_catch", severity: "high", introduced: false },
                        { rule: "debug_log", severity: "low", introduced: true, waived: true },
                    ],
                },
                baseline,
                { ratchet: true },
            );
            assert.equal(passTol.active, true);
            assert.equal(passTol.passed, true);
            assert.equal(passTol.introducedCount, 0);
            assert.equal(passTol.scoreDelta, -0.1);
            assert.deepEqual(passTol.reasons, []);

            // Ratchet FAIL on introduced finding
            const failNew = evaluateRatchet(
                {
                    score: { objective: 95.0 },
                    findings: [{ rule: "empty_catch", severity: "high", introduced: true }],
                },
                baseline,
                { ratchet: true },
            );
            assert.equal(failNew.active, true);
            assert.equal(failNew.passed, false);
            assert.equal(failNew.introducedCount, 1);
            assert.ok(failNew.reasons.some((r) => /1 newly introduced/i.test(r)));

            // Ratchet FAIL on score drop below baseline (> 0.1) even with 0 introduced findings
            const failDrop = evaluateRatchet(
                {
                    score: { objective: 94.2 },
                    findings: [{ rule: "empty_catch", severity: "high", introduced: false }],
                },
                baseline,
                { ratchet: true },
            );
            assert.equal(failDrop.active, true);
            assert.equal(failDrop.passed, false);
            assert.equal(failDrop.scoreDelta, -0.8);
            assert.ok(failDrop.reasons.some((r) => /score dropped/i.test(r)));

            // --new-only without --ratchet ignores pre-existing critical, fails only if introduced breaches failOn
            const newOnlyPass = evaluateRatchet(
                {
                    score: { objective: 94.0 },
                    findings: [
                        { rule: "hardcoded_secret", severity: "critical", introduced: false },
                        { rule: "debug_log", severity: "low", introduced: true },
                    ],
                    failCheck: { failed: true, threshold: "high", breaches: 1 },
                },
                baseline,
                { newOnly: true },
            );
            assert.equal(newOnlyPass.active, true);
            assert.equal(newOnlyPass.passed, true);

            const newOnlyFail = evaluateRatchet(
                {
                    score: { objective: 94.0 },
                    findings: [{ rule: "empty_catch", severity: "high", introduced: true }],
                    failCheck: { failed: true, threshold: "high", breaches: 1 },
                },
                baseline,
                { newOnly: true },
            );
            assert.equal(newOnlyFail.active, true);
            assert.equal(newOnlyFail.passed, false);
            assert.ok(newOnlyFail.reasons.some((r) => /--fail-on high/i.test(r)));
        });
    });

    describe("health text & trend formatters (src/health/format.js)", () => {
        it("renders check triage header, collapses pre-existing findings by default, honors --include-preexisting, and renders badges & ratchet footer", () => {
            const findings = [
                {
                    rule: "debug_log",
                    category: "slop_correctness",
                    severity: "medium",
                    file: "src/app.js",
                    line: 14,
                    endLine: 14,
                    symbol: "boot",
                    message: "Remove leftover console.log.",
                    introduced: true,
                    worsened: false,
                    riskScore: 18.4,
                    meta: { fanIn: 12, churn: 5 },
                },
                {
                    rule: "custom_luau_rule",
                    category: "slop_correctness",
                    severity: "high",
                    file: "src/server.luau",
                    line: 20,
                    endLine: 20,
                    symbol: "tick",
                    message: "Replace deprecated helper.",
                    introduced: true,
                    worsened: true,
                    previousMetric: 30,
                    autofixable: true,
                },
                {
                    rule: "empty_catch",
                    category: "slop_correctness",
                    severity: "high",
                    file: "src/legacy.js",
                    line: 88,
                    endLine: 90,
                    symbol: "oldSync",
                    message: "Empty catch block swallows error.",
                    introduced: false,
                    worsened: false,
                },
            ];
            const score = computeHealthScore(findings, { prodFileCount: 5 });
            const checkResult = {
                mode: "check",
                scope: "diff",
                basis: "HEAD",
                changedFilesCount: 2,
                durationMs: 42,
                score,
                findings,
                introducedCount: 2,
                preExistingCount: 1,
                ratchet: { active: true, passed: false, reasons: ["2 newly introduced finding(s)"] },
            };

            // Default check output collapses pre-existing findings
            const defaultOut = formatHealthText(checkResult);
            assert.match(defaultOut, /^plexer health check \(HEAD, 2 file\(s\)\) — Score \d+(?:\.\d+)?\/100 \([A-F]\)/);
            assert.match(
                defaultOut,
                /Triage: 2 introduced · 2 autofixable \(run `plexer health fix --apply`\) · 1 pre-existing/,
            );
            assert.match(defaultOut, /Top 2 of 2 introduced findings:/);
            assert.match(
                defaultOut,
                /debug_log src\/app\.js:L14 \(boot\) — Remove leftover console\.log\. \[autofix\] \(callers=12 churn=5\)/,
            );
            assert.match(
                defaultOut,
                /custom_luau_rule src\/server\.luau:L20 \(tick\) — Replace deprecated helper\. \[worsened from 30\] \[autofix\]/,
            );
            assert.equal(
                defaultOut.includes("src/legacy.js:L88-L90"),
                false,
                "pre-existing finding must be collapsed by default",
            );
            assert.match(defaultOut, /… 1 pre-existing finding\(s\) collapsed \(pass --include-preexisting to show\)/);
            assert.match(defaultOut, /Ratchet: FAIL — 2 newly introduced finding\(s\)/);

            // --include-preexisting expands pre-existing findings after introduced findings
            const expandedOut = formatHealthText(checkResult, { includePreexisting: true });
            assert.match(expandedOut, /Top 3 of 3 active findings:/);
            assert.ok(
                expandedOut.includes("src/legacy.js:L88-L90"),
                "pre-existing finding must appear with includePreexisting",
            );
            assert.ok(
                expandedOut.indexOf("src/app.js:L14") < expandedOut.indexOf("src/legacy.js:L88-L90"),
                "introduced findings must appear before pre-existing findings",
            );
            assert.equal(expandedOut.includes("pre-existing finding(s) collapsed"), false);

            // Ratchet PASS footer when passing
            const passOut = formatHealthText({
                ...checkResult,
                findings: [findings[2]],
                introducedCount: 0,
                preExistingCount: 1,
                ratchet: { active: true, passed: true, reasons: [] },
            });
            assert.match(passOut, /No introduced findings\./);
            assert.match(passOut, /… 1 pre-existing finding\(s\) collapsed/);
            assert.match(passOut, /Ratchet: PASS/);
        });

        it("preserves backwards-compatible output format on mode: scan", () => {
            const findings = [
                {
                    rule: "empty_catch",
                    category: "slop_correctness",
                    severity: "high",
                    file: "src/a.js",
                    line: 5,
                    endLine: 5,
                    symbol: "run",
                    message: "Empty catch block.",
                },
                {
                    rule: "unused_import",
                    category: "dead_code",
                    severity: "low",
                    file: "src/a.js",
                    line: 1,
                    endLine: 1,
                    symbol: "foo",
                    message: "Unused import `foo`.",
                },
            ];
            const score = computeHealthScore(findings, { prodFileCount: 4 });
            const out = formatHealthText({
                mode: "scan",
                scope: "repo",
                durationMs: 18,
                score,
                findings,
            });
            assert.match(out, /^plexer health \(repo\) — Score \d+(?:\.\d+)?\/100 \([A-F]\) · 2 active · 18 ms/);
            assert.match(out, /Architecture\s+100\.0  0 findings/);
            assert.equal(out.includes("Triage:"), false, "scan mode must not emit diff triage header");
            assert.equal(out.includes("collapsed"), false, "scan mode must not collapse findings");
            assert.match(out, /Top 2 of 2 active findings:/);
            assert.match(out, /\[HIGH\s+\] empty_catch src\/a\.js:L5 \(run\) — Empty catch block\./);
            assert.match(out, /\[LOW\s+\] unused_import src\/a\.js:L1 \(foo\) — Unused import `foo`\. \[autofix\]/);
        });

        it("formats health trend across 0, 1, and 3 runs", () => {
            // 0 runs: empty-state hint
            const emptyOut = formatHealthTrend({ scope: "repo", runs: [], direction: "initial" });
            assert.match(emptyOut, /no saved health runs/i);
            assert.match(emptyOut, /plexer health/);

            // 1 run: initial baseline
            const oneRun = {
                id: 1,
                createdAt: Date.UTC(2026, 11, 1),
                gitSha: "abc123456789",
                scope: "repo",
                objectiveScore: 92.4,
                findingsCount: 13,
                waivedCount: 1,
            };
            const singleOut = formatHealthTrend({
                scope: "repo",
                runs: [oneRun],
                latest: oneRun,
                previous: null,
                scoreDelta: null,
                findingsDelta: null,
                direction: "initial",
            });
            assert.match(singleOut, /plexer health trend \(repo\) — initial · 1 run\(s\)/);
            assert.match(singleOut, /92\.4 \(initial\)/);
            assert.match(singleOut, /12 active \(baseline\)/);
            assert.match(singleOut, /#1\s+2026-12-01\s+abc1234\s+\[[█░]{16}\]\s+92\.4/);

            // 3 runs: improving trajectory
            const runs = [
                oneRun,
                {
                    id: 2,
                    createdAt: Date.UTC(2026, 11, 3),
                    gitSha: "def567890123",
                    scope: "repo",
                    objectiveScore: 94.8,
                    findingsCount: 9,
                    waivedCount: 1,
                },
                {
                    id: 3,
                    createdAt: Date.UTC(2026, 11, 6),
                    gitSha: "9876543210ab",
                    scope: "repo",
                    objectiveScore: 96.1,
                    findingsCount: 5,
                    waivedCount: 0,
                },
            ];
            const multiOut = formatHealthTrend({
                scope: "repo",
                runs,
                latest: runs[2],
                previous: runs[1],
                scoreDelta: 1.3,
                findingsDelta: -3,
                direction: "improving",
            });
            assert.match(multiOut, /plexer health trend \(repo\) — improving · 3 run\(s\)/);
            assert.match(multiOut, /92\.4 -> 94\.8 -> 96\.1 \(\+1\.3\)/);
            assert.match(multiOut, /5 active \(-3 vs previous\)/);
            assert.match(multiOut, /#1\s+2026-12-01\s+abc1234/);
            assert.match(multiOut, /#2\s+2026-12-03\s+def5678/);
            assert.match(multiOut, /#3\s+2026-12-06\s+9876543/);

            // Regressing & stable directions
            const regOut = formatHealthTrend({
                scope: "src",
                runs: [runs[1], runs[0]],
            });
            assert.match(regOut, /plexer health trend \(src\) — regressing · 2 run\(s\)/);
            assert.match(regOut, /94\.8 -> 92\.4 \(-2\.4\)/);
            assert.match(regOut, /12 active \(\+4 vs previous\)/);
        });
    });
});
