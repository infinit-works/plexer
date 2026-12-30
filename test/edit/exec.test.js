import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
    DEFAULT_MIDDLEWARE_CONFIG,
    loadMiddlewareConfig,
    resetMiddlewareConfig,
    setMiddlewareConfigValue,
} from "../../src/config/middleware.js";
import {
    classifyExecFilterKind,
    compressCommandOutput,
    isCacheableReadOnlyCommand,
    shouldAutoCompressCommand,
} from "../../src/exec/compress.js";
import { runExecCommand } from "../../src/exec/run.js";
import { spawnCaptured } from "../../src/exec/process.js";
import { filterGenericOutput } from "../../src/exec/filters/generic.js";
import { makeTrackedTempDir } from "../helpers/git-fixture.js";
import { isExecSpillPath, querySpillFile, smartDigest } from "../../src/exec/smart-digest.js";

describe("exec: output compression", () => {
    it("separates cached commands by working directory, argument boundaries, shell and budget", async () => {
        const keys = [];
        const probe = (...argv) =>
            runExecCommand(argv, {
                cacheGet: async (_, key) => {
                    keys.push(key);
                    return { exitCode: 0, text: "hit" };
                },
                out: () => {},
            });
        await probe("--cwd", "src", "--", "git", "status", "a b");
        await probe("--cwd", "test", "--", "git", "status", "a b");
        await probe("--cwd", "src", "--", "git", "status", "a", "b");
        await probe("--cwd", "src", "--sh", "git status a b");
        await probe("--cwd", "src", "--max-bytes", "1900", "--sh", "git status a b");
        assert.equal(new Set(keys).size, 5);
        await probe("--cwd", "./src", "--", "git", "status", "a b");
        assert.equal(keys[5], keys[0]);
    });

    describe("Middleware Config & plexer exec Deterministic Output Compressor", () => {
        it("loads layered middleware config with env kill-switches and zero root dotfiles", () => {
            const repo = mkdtempSync(join(tmpdir(), "plexer-cfg-"));
            const fakeHome = mkdtempSync(join(tmpdir(), "plexer-home-"));
            try {
                mkdirSync(join(repo, "plexer", ".cache"), { recursive: true });
                const globalCfg = join(fakeHome, ".config", "plexer", "config.json");
                const base = loadMiddlewareConfig(repo, { globalPath: globalCfg, env: {} });
                assert.deepEqual(base, DEFAULT_MIDDLEWARE_CONFIG);
                assert.equal(base.terse, false);

                setMiddlewareConfigValue("terse", "true", { global: true, globalPath: globalCfg });
                setMiddlewareConfigValue("execMaxBytes", "4096", { repoRoot: repo });
                assert.equal(existsSync(join(repo, ".plexer")), false, "must never create .plexer/ root dotfile");
                assert.equal(existsSync(join(repo, "plexer", ".cache", "middleware.json")), true);

                const loaded = loadMiddlewareConfig(repo, { globalPath: globalCfg, env: {} });
                assert.equal(loaded.terse, true);
                assert.equal(loaded.execMaxBytes, 4096);

                // Env overrides and kill-switches override file layers
                const killed = loadMiddlewareConfig(repo, {
                    globalPath: globalCfg,
                    env: { PLEXER_NO_EXEC_COMPRESS: "1", PLEXER_NO_TERSE: "1" },
                });
                assert.equal(killed.execCompress, false);
                assert.equal(killed.terse, false);

                resetMiddlewareConfig({ repoRoot: repo });
                const afterReset = loadMiddlewareConfig(repo, { globalPath: globalCfg, env: {} });
                assert.equal(afterReset.execMaxBytes, DEFAULT_MIDDLEWARE_CONFIG.execMaxBytes);
            } finally {
                rmSync(repo, { recursive: true, force: true });
                rmSync(fakeHome, { recursive: true, force: true });
            }
        });

        it("classifies auto-wrap eligibility safely and never misclassifies inline scripts as test runners", () => {
            assert.equal(shouldAutoCompressCommand("node --test test/foo.test.js"), true);
            assert.equal(shouldAutoCompressCommand("python3 -m unittest -v tests/test_a.py"), true);
            assert.equal(shouldAutoCompressCommand("git diff"), false);
            assert.equal(shouldAutoCompressCommand("python3 script.py"), false);
            assert.equal(shouldAutoCompressCommand("gh pr view 12"), false);
            assert.equal(shouldAutoCompressCommand("stylua --check src/"), false);
            assert.equal(shouldAutoCompressCommand("git status && npm test"), true);

            // Safety bypasses
            assert.equal(shouldAutoCompressCommand("npm run dev", { isDaemon: true }), false);
            assert.equal(shouldAutoCompressCommand('plexer explore "foo"'), false);
            assert.equal(
                shouldAutoCompressCommand("TMPDIR=/var/tmp PLEXER_NO_DAEMON=1 node bin/plexer.js exec -- ls"),
                false,
            );
            assert.equal(shouldAutoCompressCommand("echo hello"), false);
            assert.equal(shouldAutoCompressCommand('git commit -m "wip"'), false);
            assert.equal(shouldAutoCompressCommand("npm test | tail -n 20"), false);

            // Inline scripts containing test strings must NOT be classified as test runners
            assert.equal(classifyExecFilterKind("node -e 'console.log(\"node --test\")'"), "generic");
            assert.equal(classifyExecFilterKind("python3 -c \"print('pytest')\""), "generic");
            assert.equal(classifyExecFilterKind("node --test test/a.test.js"), "tests");
            assert.equal(classifyExecFilterKind("git diff main"), "git");

            // Read-only cache allowlist (RA-033: test runners execute arbitrary project code, so never cache them)
            assert.equal(isCacheableReadOnlyCommand("npm test"), false);
            assert.equal(isCacheableReadOnlyCommand("node --test test/a.test.js"), false);
            assert.equal(isCacheableReadOnlyCommand("git status"), true);
            assert.equal(isCacheableReadOnlyCommand("eslint --fix src/"), false);
            assert.equal(isCacheableReadOnlyCommand("npm test && rm -rf tmp"), false);
        });

        it("compresses noisy test failures, git diffs, ANSI codes, and repeated lines without inflating", () => {
            // 300 passing unittest lines + 1 failure -> >90% compression keeping failure intact
            const pyLines = [];
            for (let i = 1; i <= 300; i++) {
                pyLines.push(`test_case_${String(i).padStart(3, "0")} (tests.test_app.Suite.test_case_${i}) ... ok`);
            }
            pyLines.push("test_case_301_cap (tests.test_app.Suite.test_case_301_cap) ... FAIL");
            pyLines.push("======================================================================");
            pyLines.push("FAIL: test_case_301_cap (tests.test_app.Suite.test_case_301_cap)");
            pyLines.push("AssertionError: 12500 not less than or equal to 10000");
            pyLines.push("Ran 301 tests in 0.012s");
            pyLines.push("FAILED (failures=1)");
            const pyRaw = pyLines.join("\n");
            const pyComp = compressCommandOutput("python3 -m unittest -v tests/test_app.py", pyRaw, {
                exitCode: 1,
                maxBytes: 4000,
            });
            assert.ok(
                pyComp.compressedBytes < pyComp.rawBytes * 0.15,
                `Expected >85% test compression, got ${pyComp.compressedBytes}/${pyComp.rawBytes}`,
            );
            assert.match(pyComp.text, /AssertionError: 12500 not less than or equal to 10000/);
            assert.match(pyComp.text, /FAILED \(failures=1\)/);

            // Oversized git diff -> stat summary + bounded hunks + spill hint
            const diffBlocks = [];
            for (let f = 1; f <= 30; f++) {
                diffBlocks.push(`diff --git a/src/mod_${f}.js b/src/mod_${f}.js`);
                diffBlocks.push("index 1111111..2222222 100644");
                diffBlocks.push(`--- a/src/mod_${f}.js`);
                diffBlocks.push(`+++ b/src/mod_${f}.js`);
                diffBlocks.push("@@ -1,5 +1,5 @@");
                for (let l = 0; l < 12; l++) diffBlocks.push(`+export const line_${f}_${l} = "${"x".repeat(30)}";`);
            }
            const diffRaw = diffBlocks.join("\n");
            const diffComp = compressCommandOutput("git diff", diffRaw, {
                exitCode: 0,
                maxBytes: 3000,
                spillPath: "/tmp/fake.log",
            });
            assert.ok(diffComp.compressedBytes <= 3200);
            assert.match(diffComp.text, /src\/mod_1\.js \(\+12\/-0\)/);
            assert.match(diffComp.text, /\/tmp\/fake\.log/);

            // Short output must never be inflated
            const tiny = compressCommandOutput("git status", "On branch main\nnothing to commit\n", { exitCode: 0 });
            assert.ok(tiny.compressedBytes <= tiny.rawBytes);
        });

        it("runs commands preserving exact exit codes, creates spill logs on truncation, and uses exec cache", async () => {
            let outPass = "";
            const rOk = await runExecCommand(["--", process.execPath, "-e", 'console.log("hello-exec")'], {
                out: (s) => {
                    outPass += s;
                },
                err: () => {},
            });
            assert.equal(rOk.exitCode, 0);
            assert.match(outPass, /hello-exec/);

            let outFail = "";
            const rFail = await runExecCommand(
                ["--", process.execPath, "-e", 'console.error("boom-err"); process.exit(3);'],
                {
                    out: (s) => {
                        outFail += s;
                    },
                    err: () => {},
                },
            );
            assert.equal(rFail.exitCode, 3);
            assert.match(outFail, /boom-err/);

            // Cache hit path skips child execution
            let cachedOut = "";
            const rHit = await runExecCommand(["--", "git", "status"], {
                out: (s) => {
                    cachedOut += s;
                },
                err: () => {},
                cacheGet: async () => ({ exitCode: 0, text: "CACHED_GIT_STATUS", rawBytes: 17 }),
            });
            assert.equal(rHit.cached, true);
            assert.equal(rHit.exitCode, 0);
            assert.match(cachedOut, /CACHED_GIT_STATUS/);

            // Spill file created when output exceeds --max-bytes
            let outSpill = "";
            const rBig = await runExecCommand(
                [
                    "--max-bytes",
                    "1800",
                    "--",
                    process.execPath,
                    "-e",
                    'for(let i=0;i<300;i++) console.log("row_" + i + "_" + "z".repeat(40));',
                ],
                {
                    out: (s) => {
                        outSpill += s;
                    },
                    err: () => {},
                },
            );
            assert.equal(rBig.exitCode, 0);
            assert.ok(rBig.compressedBytes <= 2000);
            const spillMatch = /saved: ([^\s]+exec-[0-9a-f]+\.log)/.exec(outSpill);
            assert.ok(spillMatch, `Expected spill path in output: ${outSpill.slice(-200)}`);
            assert.equal(existsSync(spillMatch[1]), true);
            assert.ok(readFileSync(spillMatch[1], "utf8").includes("row_299_"));
            rmSync(spillMatch[1], { force: true });
        });
    });
});

describe("exec: smart digest distiller", () => {
    describe("Pillar 4: Orphan-Pipe Close, Smart Digest & Instant Spill Drill-Down", () => {
        it("closes orphan pipes after 150ms grace period without waiting for detached grandchild", async () => {
            // Parent prints "hello-before-fork" + grandchild PID, spawns a detached grandchild
            // inheriting stdout/stderr that sleeps for 10 seconds, then exits immediately.
            const script = [
                'const { spawn } = require("node:child_process");',
                'const gc = spawn(process.execPath, ["-e", "setTimeout(() => {}, 10000)"], {',
                "  detached: true,",
                '  stdio: ["ignore", 1, 2],',
                "});",
                'process.stdout.write("hello-before-fork\\nGRANDCHILD_PID=" + gc.pid + "\\n");',
                "gc.unref();",
            ].join(" ");

            let grandchildPid = null;
            try {
                const t0 = Date.now();
                const res = await spawnCaptured({
                    cmdArgv: [process.execPath, "-e", script],
                    orphanPipeGraceMs: 150,
                });
                const elapsedMs = Date.now() - t0;

                const pidMatch = /GRANDCHILD_PID=(\d+)/.exec(res.stdout);
                if (pidMatch) grandchildPid = Number(pidMatch[1]);

                assert.equal(res.exitCode, 0);
                assert.equal(
                    res.orphanPipesClosed,
                    true,
                    "expected orphanPipesClosed=true when grandchild holds stdout open",
                );
                assert.match(res.stdout, /hello-before-fork/);
                assert.ok(grandchildPid && grandchildPid > 0, `expected grandchild PID in stdout, got: ${res.stdout}`);
                assert.ok(elapsedMs < 800, `expected resolve in <800ms (150ms grace), took ${elapsedMs}ms`);
            } finally {
                if (grandchildPid) {
                    try {
                        process.kill(grandchildPid, "SIGKILL");
                    } catch {
                        /* already exited */
                    }
                }
            }
        });

        it("resolves normal commands with orphanPipesClosed=false and preserves --json passthrough", async () => {
            const fast = await spawnCaptured({
                cmdArgv: [process.execPath, "-e", 'console.log("clean-close")'],
            });
            assert.equal(fast.exitCode, 0);
            assert.equal(fast.orphanPipesClosed, false);
            assert.match(fast.stdout, /clean-close/);

            // Explicit --json command must never be mangled even when >6KB
            let jsonOut = "";
            const payload = JSON.stringify({
                items: Array.from({ length: 120 }, (_, i) => ({ id: i, text: "x".repeat(60) })),
            });
            const rJson = await runExecCommand(
                ["--", process.execPath, "-e", `console.log(${JSON.stringify(payload)})`, "--", "--json"],
                {
                    antigravityPipeCap: false,
                    out: (s) => {
                        jsonOut += s;
                    },
                    err: () => {},
                },
            );
            assert.equal(rJson.exitCode, 0);
            assert.equal(rJson.orphanPipesClosed, false);
            const parsed = JSON.parse(jsonOut);
            assert.equal(parsed.items.length, 120);
            assert.doesNotMatch(jsonOut, /smart-digest/);
        });

        it("distills large 50KB JSON into a compact schema map while preserving errors verbatim", () => {
            const largeJson = JSON.stringify(
                {
                    status: "failed",
                    summary: { total: 200, passed: 198, failed: 2 },
                    errors: [
                        { code: "E_TIMEOUT", file: "src/net.js", message: "connection timed out after 5000ms" },
                        { code: "E_ASSERT", file: "src/calc.js", message: "expected 42 to equal 43" },
                    ],
                    items: Array.from({ length: 200 }, (_, i) => ({
                        id: i,
                        name: `item_${i}`,
                        status: "ok",
                        payload: "p".repeat(220),
                    })),
                },
                null,
                2,
            );

            const rawBytes = Buffer.byteLength(largeJson, "utf8");
            assert.ok(rawBytes > 50_000, `expected >50KB JSON fixture, got ${rawBytes}B`);

            const spillPath = "/tmp/plexer-exec-logs-1000/exec-abc123def456.log";
            const digest = smartDigest(largeJson, { maxBytes: 4000, spillPath });

            assert.equal(digest.kind, "json");
            assert.ok(digest.text);
            assert.equal(digest.rawBytes, rawBytes);
            assert.ok(digest.compressedBytes <= 4000, `expected <=4000B, got ${digest.compressedBytes}B`);
            assert.ok(
                digest.compressedBytes < rawBytes * 0.1,
                `expected >90% compression, got ${digest.compressedBytes}/${rawBytes}`,
            );
            assert.match(digest.text, /items\[200\]/);
            assert.match(digest.text, /first:/);
            assert.match(digest.text, /last:/);
            assert.match(digest.text, /E_TIMEOUT/);
            assert.match(digest.text, /connection timed out after 5000ms/);
            assert.match(digest.text, /expected 42 to equal 43/);
            // RA-101: drill-down args are shell-quoted so paths/keys with spaces or quotes stay copy-pasteable
            assert.ok(digest.text.includes(`drill-down: plexer read '${spillPath}' --query 'errors'`), digest.text);
            const quoted = smartDigest(largeJson, { maxBytes: 4000, spillPath: "/tmp/it's logs/exec.log" });
            assert.ok(
                quoted.text.includes("drill-down: plexer read '/tmp/it'\\''s logs/exec.log' --query 'errors'"),
                quoted.text,
            );
        });

        it("distills JSONL streams and surfaces error records verbatim", () => {
            const rows = [];
            for (let i = 0; i < 80; i++) {
                rows.push(
                    JSON.stringify({
                        ts: 1700000000 + i,
                        level: "info",
                        worker: i % 4,
                        msg: `processed batch ${i} ${"a".repeat(80)}`,
                    }),
                );
            }
            rows.splice(
                42,
                0,
                JSON.stringify({
                    ts: 1700000099,
                    level: "error",
                    error: "E_DISK_FULL",
                    msg: "no space left on device",
                }),
            );
            const jsonl = rows.join("\n");

            const digest = smartDigest(jsonl, { maxBytes: 2500 });
            assert.equal(digest.kind, "json");
            assert.ok(digest.compressedBytes <= 2500);
            assert.match(digest.text, /jsonl · 81 records/);
            assert.match(digest.text, /E_DISK_FULL/);
            assert.match(digest.text, /no space left on device/);
        });

        it("distills large Markdown documents into exact L# heading outlines ignoring code fences", () => {
            const sections = [];
            for (let i = 1; i <= 10; i++) {
                const hashes = i === 1 ? "#" : i % 3 === 0 ? "###" : "##";
                sections.push(`${hashes} Section ${i} Overview`);
                sections.push("");
                if (i === 2) {
                    sections.push("```bash");
                    sections.push("# Not a markdown heading inside code fence");
                    sections.push('echo "hello"');
                    sections.push("```");
                }
                for (let p = 0; p < 12; p++) {
                    sections.push(`Paragraph ${p + 1} for section ${i}: ${"documentation text ".repeat(6)}`);
                }
                sections.push("");
            }
            const md = sections.join("\n");
            const spillPath = "/tmp/plexer-exec-logs-1000/exec-md0000000001.log";
            const digest = smartDigest(md, { maxBytes: 3000, spillPath });

            assert.equal(digest.kind, "markdown");
            assert.ok(digest.compressedBytes <= 3000);
            assert.ok(digest.compressedBytes < digest.rawBytes * 0.25);
            assert.match(digest.text, /L1-L\d+\s+# Section 1 Overview/);
            assert.match(digest.text, /## Section 2 Overview/);
            assert.match(digest.text, /### Section 3 Overview/);
            assert.match(digest.text, /## Section 10 Overview/);
            assert.doesNotMatch(digest.text, /Not a markdown heading inside code fence/);
            assert.ok(
                digest.text.includes(
                    "drill-down: plexer read '/tmp/plexer-exec-logs-1000/exec-md0000000001.log' --section 'Section 1 Overview'",
                ),
                digest.text,
            );
        });

        it("deduplicates repetitive logs with (×N) counts while keeping ERROR and first WARN with exact L#", () => {
            const lines = [];
            for (let i = 1; i <= 120; i++) {
                const sec = String(i % 60).padStart(2, "0");
                const hex = (0xabc00000 + i).toString(16);
                lines.push(
                    `2026-12-06T12:00:${sec}.123Z [INFO] pid=${4000 + i} req=${hex} Processed event ${i} in ${10 + (i % 5)}ms`,
                );
                if (i === 25) {
                    lines.push("2026-12-06T12:00:25.999Z [WARN] Cache miss ratio elevated at 42%");
                }
                if (i === 50) {
                    lines.push("2026-12-06T12:00:50.456Z [ERROR] Database connection refused at pg://127.0.0.1:5432");
                }
                if (i === 90) {
                    lines.push("2026-12-06T12:01:30.789Z [FATAL] Worker pool exhausted: UnhandledException");
                }
            }
            const rawLogs = lines.join("\n");
            const digest = smartDigest(rawLogs, { maxBytes: 2400 });

            assert.equal(digest.kind, "logs");
            assert.ok(digest.compressedBytes <= 2400);
            assert.ok(digest.compressedBytes < digest.rawBytes * 0.3);
            assert.match(digest.text, /\(×120\)/);
            // Line numbers: 25 INFO lines -> WARN is L26; 50 INFO + 1 WARN -> ERROR is L52; 90 INFO + 1 WARN + 1 ERROR -> FATAL is L93
            assert.match(digest.text, /L52:.*Database connection refused/);
            assert.match(digest.text, /L93:.*Worker pool exhausted/);
            assert.match(digest.text, /L26:.*Cache miss ratio elevated/);
        });

        it("returns kind=null for plain short text that does not benefit from structural distillation", () => {
            const plain = "Hello world.\nJust a couple lines of plain text.\n";
            const res = smartDigest(plain, { maxBytes: 4000 });
            assert.equal(res.kind, null);
            assert.equal(res.text, null);
        });

        it("validates exec spill paths safely with isExecSpillPath", () => {
            const tmp = mkdtempSync(join(tmpdir(), "plexer-exec-logs-"));
            const outside = mkdtempSync(join(tmpdir(), "plexer-outside-"));
            try {
                const validFile = join(tmp, "exec-deadbeef1234.log");
                writeFileSync(validFile, "ok\n", "utf8");
                const outsideFile = join(outside, "secret.txt");
                writeFileSync(outsideFile, "secret\n", "utf8");
                const evilLink = join(tmp, "exec-symlink.log");
                symlinkSync(outsideFile, evilLink);

                assert.equal(isExecSpillPath("/tmp/plexer-exec-logs-1000/exec-abc123.log"), true);
                assert.equal(isExecSpillPath(validFile), true);
                assert.equal(isExecSpillPath(tmp), false, "directory itself must not match");
                assert.equal(isExecSpillPath("/etc/passwd"), false);
                assert.equal(isExecSpillPath("/tmp/plexer-exec-logs-1000/../../etc/passwd"), false);
                assert.equal(isExecSpillPath(outsideFile), false);
                assert.equal(isExecSpillPath(evilLink), false, "symlink escaping spill dir must be rejected");
                assert.equal(isExecSpillPath(""), false);
            } finally {
                rmSync(tmp, { recursive: true, force: true });
                rmSync(outside, { recursive: true, force: true });
            }
        });

        it("says that a search did not see all of a very large log", (t) => {
            const log = join(makeTrackedTempDir(t, "plexer-exec-logs-large-"), "exec-large.log");
            writeFileSync(
                log,
                `found early\n${"x"
                    .repeat(1023)
                    .concat("\n")
                    .repeat(17 * 1024)}found late\n`,
            );
            for (const query of ["found late", "found early"])
                assert.equal(querySpillFile(log, { query }).truncated, true);
            assert.match(querySpillFile(log, { query: "found late" }).text, /in the first 16 MB/);
        });

        it("supports instant spill drill-down via querySpillFile (--query, --section, line range, and maxBytes cap)", () => {
            const dir = mkdtempSync(join(tmpdir(), "plexer-exec-logs-drill-"));
            try {
                // 1. JSON dotted path & regex fallback
                const jsonFile = join(dir, "exec-json.log");
                writeFileSync(
                    jsonFile,
                    JSON.stringify(
                        {
                            summary: { total: 5, failed: 1 },
                            results: [
                                { id: "r0", ok: true },
                                { id: "r1", ok: false, reason: "checksum mismatch" },
                            ],
                            errors: ["checksum mismatch in r1"],
                        },
                        null,
                        2,
                    ),
                    "utf8",
                );

                const qErrors = querySpillFile(jsonFile, { query: "errors" });
                assert.equal(qErrors.ok, true);
                assert.equal(qErrors.mode, "json-path");
                assert.match(qErrors.text, /checksum mismatch in r1/);

                const qIdx = querySpillFile(jsonFile, { query: "results.1" });
                assert.equal(qIdx.ok, true);
                assert.equal(qIdx.mode, "json-path");
                assert.match(qIdx.text, /"id": "r1"/);
                assert.match(qIdx.text, /checksum mismatch/);

                const qNested = querySpillFile(jsonFile, { query: "summary.failed" });
                assert.equal(qNested.ok, true);
                assert.match(qNested.text, /1/);

                // Regex line search with ±2 context lines on log file
                const logFile = join(dir, "exec-logs.log");
                const logLines = Array.from({ length: 30 }, (_, i) => `step ${i + 1}: normal status`);
                logLines[14] = "step 15: ERROR_SENTINEL socket reset by peer";
                writeFileSync(logFile, logLines.join("\n"), "utf8");

                const qRegex = querySpillFile(logFile, { query: "ERROR_SENTINEL" });
                assert.equal(qRegex.ok, true);
                assert.equal(qRegex.mode, "query");
                assert.equal(qRegex.matchCount, 1);
                assert.match(qRegex.text, /L13: step 13: normal status/);
                assert.match(qRegex.text, /L15: step 15: ERROR_SENTINEL socket reset by peer/);
                assert.match(qRegex.text, /L17: step 17: normal status/);
                assert.doesNotMatch(qRegex.text, /L12:/);
                assert.doesNotMatch(qRegex.text, /L18:/);

                // 2. Markdown --section extraction (stops at equal or higher level, includes deeper subheadings)
                const mdFile = join(dir, "exec-doc.log");
                writeFileSync(
                    mdFile,
                    [
                        "# Guide",
                        "Intro line.",
                        "## Installation",
                        "Run npm install.",
                        "### Prerequisites",
                        "Node 20+ required.",
                        "## Configuration",
                        "Set PLEXER_TERSE=1.",
                        "# Appendix",
                        "Extra notes.",
                    ].join("\n"),
                    "utf8",
                );

                const sec = querySpillFile(mdFile, { section: "installation" });
                assert.equal(sec.ok, true);
                assert.equal(sec.mode, "section");
                assert.equal(sec.matchedHeading, "Installation");
                assert.equal(sec.startLine, 3);
                assert.match(sec.text, /L3: ## Installation/);
                assert.match(sec.text, /L5: ### Prerequisites/);
                assert.match(sec.text, /L6: Node 20\+ required\./);
                assert.doesNotMatch(sec.text, /Configuration/);

                const missingSec = querySpillFile(mdFile, { section: "nonexistent-topic" });
                assert.equal(missingSec.ok, false);
                assert.match(missingSec.text, /Available headings:/);

                // 3. Line range startLine..endLine + maxBytes enforcement
                const slice = querySpillFile(logFile, { startLine: 5, endLine: 8 });
                assert.equal(slice.ok, true);
                assert.equal(slice.mode, "lines");
                assert.match(slice.text, /L5: step 5/);
                assert.match(slice.text, /L8: step 8/);
                assert.doesNotMatch(slice.text, /L4:/);
                assert.doesNotMatch(slice.text, /L9:/);

                const capped = querySpillFile(logFile, { startLine: 1, endLine: 30, maxBytes: 260 });
                assert.equal(capped.ok, true);
                assert.equal(capped.truncated, true);
                assert.ok(Buffer.byteLength(capped.text, "utf8") <= 260);

                // 4. Rejects missing files and directories cleanly
                assert.equal(querySpillFile(join(dir, "does-not-exist.log")).ok, false);
                assert.equal(querySpillFile(dir).ok, false);
            } finally {
                rmSync(dir, { recursive: true, force: true });
            }
        });

        it("integrates smartDigest cleanly into filterGenericOutput when output exceeds maxBytes", () => {
            const bigJson = JSON.stringify(
                {
                    service: "indexer",
                    errors: ["failed to parse src/broken.js"],
                    records: Array.from({ length: 150 }, (_, i) => ({ id: i, body: "b".repeat(100) })),
                },
                null,
                2,
            );
            const spillHint =
                "[full 20000B saved: /tmp/plexer-exec-logs-1000/exec-112233445566.log — inspect with read_file]";
            const res = filterGenericOutput("curl -s http://localhost:8080/status", bigJson, {
                maxBytes: 2400,
                spillHint,
            });

            assert.equal(res.truncated, true);
            assert.equal(res.filtered, true);
            assert.ok(Buffer.byteLength(res.text, "utf8") <= 2400);
            assert.match(res.text, /\[smart-digest · json/);
            assert.match(res.text, /records\[150\]/);
            assert.match(res.text, /failed to parse src\/broken\.js/);
            assert.match(res.text, /exec-112233445566\.log/);
        });

        it("RA-030/RA-031: rejects catastrophic backtracking regexes in compileSafeUserRegex and querySpillFile", async () => {
            const { compileSafeUserRegex } = await import("../../src/search/user-regexp.js");
            const { querySpillFile } = await import("../../src/exec/smart-digest.js");
            for (const pat of ["(a+)+$", "(?:a{0,5}a)+$", "(?:a?a)+$"]) {
                assert.throws(
                    () => compileSafeUserRegex(pat, "i"),
                    /unsafe regular expression/i,
                    `must reject ReDoS pattern ${pat}`,
                );
            }
            const safe = compileSafeUserRegex("ERROR:\\s+[A-Z_]+", "i");
            assert.equal(safe.test("error: E_TIMEOUT"), true);

            if (process.platform !== "win32" && typeof process.getuid === "function") {
                const spillDir = join(tmpdir(), `plexer-exec-logs-${process.getuid()}`);
                mkdirSync(spillDir, { recursive: true, mode: 0o700 });
                const logPath = join(spillDir, `exec-redos-${process.pid}-${Date.now()}.log`);
                writeFileSync(logPath, `${"a".repeat(25)}!\n`, "utf8");
                try {
                    const t0 = performance.now();
                    const res = querySpillFile(logPath, { query: "(a+)+$" });
                    // RA-030: unsafe regex falls back to literal substring search without catastrophic backtracking
                    assert.equal(res.ok, true);
                    assert.equal(res.matchCount, 0);
                    assert.match(res.text, /no matches for query/i);
                    assert.ok(performance.now() - t0 < 500, "ReDoS query must not backtrack");
                } finally {
                    rmSync(logPath, { force: true });
                }
            }
        });
    });
});
