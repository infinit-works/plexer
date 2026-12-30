import "../helpers/surface-helpers.js";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { parseCliArgv } from "../../src/cli/argv.js";
import { AGY_BATCH_MAX_BYTES, extractSurvivingReadSpans } from "../../src/cli/batch.js";
import { runCli } from "../../src/cli/cli-main.js";
import { runExecCommand } from "../../src/exec/run.js";
import { buildGraph } from "../../src/graph/build.js";
import { closeSqliteStores } from "../../src/storage/sqlite-store.js";
import { resolveBinary } from "../../src/util/binary.js";
import { collectLocalBinDirs, extractLeadingCdDir } from "../../src/util/exec-env.js";
import { captureRunCli } from "../helpers/cli.js";
import { makeTempDir, withEnv } from "../helpers/surface-helpers.js";

function makeMultiFnFile(prefix, fnCount, bodyLinesPerFn = 11) {
    const lines = [];
    for (let i = 1; i <= fnCount; i++) {
        lines.push(`export function ${prefix}Worker_${i}(payload, opts) {`);
        for (let j = 1; j <= bodyLinesPerFn; j++) {
            lines.push(
                `    const step_${i}_${j} = "${prefix}_padding_segment_${i}_${j}_for_budget_scale".length + ${j};`,
            );
        }
        lines.push(`    return step_${i}_${bodyLinesPerFn} + (opts?.bias ?? 0);`);
        lines.push("}");
    }
    return `${lines.join("\n")}\n`;
}

describe("Wave 7 Track 1 Deliverable 1: Batch AGY 9500 B cap, per-op soft budgets, surviving spans & compactHashes decouple", () => {
    it("raises AGY batch cap to 9500 B whenever antigravityPipeCap is true", async (t) => {
        assert.equal(AGY_BATCH_MAX_BYTES, 9500);

        const repo = makeTempDir(t, "w7-agy-9500-");
        mkdirSync(join(repo, "src"), { recursive: true });
        for (const name of ["alpha", "beta"]) {
            const lines = [`export function ${name}Only(x) {`, "    let acc = x;"];
            for (let i = 1; i <= 105; i++) {
                lines.push(`    acc += "${name}_line_padding_payload_segment_${i}_1234567890".length;`);
            }
            lines.push("    return acc;", "}", "");
            writeFileSync(join(repo, "src", `${name}.js`), lines.join("\n"), "utf8");
        }
        await buildGraph(repo, { graphOnly: true });
        t.after(() => closeSqliteStores());

        const res = await captureRunCli(["batch", "read src/alpha.js:L1-L105 ;; read src/beta.js:L1-L105"], repo, {
            antigravityPipeCap: true,
            sessionId: "w7-agy-9500-s1",
        });
        assert.equal(res.exitCode, 0, res.stderr);
        const bytes = Buffer.byteLength(res.stdout, "utf8");
        assert.ok(bytes > 8800 && bytes <= 9500, `expected AGY batch in (8800, 9500] B, got ${bytes} B`);
        assert.doesNotMatch(res.stdout, /or --full/, "smart truncation footer must drop 'or --full'");
    });

    it("dynamically scales read auto-fold down (>=70L) and caps in-batch grep/exec in multi-op batches", async (t) => {
        const repo = makeTempDir(t, "w7-batch-soft-");
        mkdirSync(join(repo, "src"), { recursive: true });
        // Each file is ~84L (~5.5 KB) with 6 functions: below legacy 120L threshold, above Wave 7 70L >=3-op threshold
        writeFileSync(join(repo, "src", "modA.js"), makeMultiFnFile("modA", 6, 11), "utf8");
        writeFileSync(join(repo, "src", "modB.js"), makeMultiFnFile("modB", 6, 11), "utf8");
        writeFileSync(join(repo, "src", "modC.js"), makeMultiFnFile("modC", 6, 11), "utf8");
        await buildGraph(repo, { graphOnly: true });
        t.after(() => closeSqliteStores());

        // 1-op batch keeps 84L range verbatim (threshold remains 120L/4800B)
        const oneOp = await captureRunCli(["batch", "read src/modA.js:L1-L84"], repo, {
            antigravityPipeCap: true,
            sessionId: "w7-soft-1op",
        });
        assert.equal(oneOp.exitCode, 0, oneOp.stderr);
        assert.doesNotMatch(oneOp.stdout, /AST-folded/);

        // 3-op AGY batch dynamically auto-folds 84L dense slices (> floor(9500/3 * 1.25) = 3957 B)
        const threeOp = await captureRunCli(
            ["batch", "read src/modA.js:L1-L84 ;; read src/modB.js:L1-L84 ;; read src/modC.js:L1-L84"],
            repo,
            { antigravityPipeCap: true, sessionId: "w7-soft-3op" },
        );
        assert.equal(threeOp.exitCode, 0, threeOp.stderr);
        assert.match(threeOp.stdout, /AST-folded range=L1-L84/);
        assert.ok(Buffer.byteLength(threeOp.stdout, "utf8") <= 9500);

        // Op passing explicit --full stays verbatim even inside a 3-op batch
        const threeOpFull = await captureRunCli(
            ["batch", "read src/modA.js:L1-L84 --full ;; read src/modB.js:L1-L10 ;; read src/modC.js:L1-L10"],
            repo,
            { antigravityPipeCap: true, sessionId: "w7-soft-3op-full" },
        );
        assert.equal(threeOpFull.exitCode, 0, threeOpFull.stderr);
        assert.doesNotMatch(threeOpFull.stdout, /modA\.js.*AST-folded/);

        // >=3-op batch caps in-batch grep <= min(2400, floor(maxBytes * 0.40))
        const noisyGrepBatch = await captureRunCli(
            ["batch", "grep padding_segment -C 4 ;; read src/modA.js:L1-L10 ;; read src/modB.js:L1-L10"],
            repo,
            { antigravityPipeCap: true, sessionId: "w7-soft-grep" },
        );
        assert.equal(noisyGrepBatch.exitCode, 0, noisyGrepBatch.stderr);
        assert.match(noisyGrepBatch.stdout, /modA\.js:L1-L10/);
        assert.match(noisyGrepBatch.stdout, /modB\.js:L1-L10/);
        const grepEnd = noisyGrepBatch.stdout.indexOf("src/modA.js:L1-L10");
        assert.ok(grepEnd > 0 && grepEnd <= 2500, `expected in-batch grep capped <= ~2400 B, got ${grepEnd} B`);

        // >=2-op batch caps in-batch exec <= min(3600, floor(maxBytes * 0.55)) even on failing output
        const execFailScript =
            "for (let i = 0; i < 140; i++) console.error('ERR_LINE_' + i + '_' + 'z'.repeat(70)); process.exit(1);";
        const execBatch = await captureRunCli(
            ["batch", `exec -- ${process.execPath} -e "${execFailScript}"`, "read src/modA.js:L1-L10"],
            repo,
            { antigravityPipeCap: true, sessionId: "w7-soft-exec" },
        );
        assert.equal(execBatch.exitCode, 1);
        assert.match(execBatch.stdout, /modA\.js:L1-L10/);
        const execPart = execBatch.stdout.slice(0, execBatch.stdout.indexOf("src/modA.js:L1-L10"));
        assert.ok(
            Buffer.byteLength(execPart, "utf8") <= 3700,
            `expected in-batch exec capped <= 3600 B, got ${Buffer.byteLength(execPart, "utf8")} B`,
        );

        // Decouple compactHashes from disabling batch auto-fold (while keeping PLEXER_COMPACT_HASHES OFF by default)
        assert.notEqual(process.env.PLEXER_COMPACT_HASHES, "1");
        await withEnv({ PLEXER_COMPACT_HASHES: "1" }, async () => {
            const compactAutoFold = await captureRunCli(
                ["batch", "read src/modA.js:L1-L84 ;; read src/modB.js:L1-L84 ;; read src/modC.js:L1-L84"],
                repo,
                { antigravityPipeCap: true, sessionId: "w7-soft-compact-hashes" },
            );
            assert.equal(compactAutoFold.exitCode, 0, compactAutoFold.stderr);
            assert.match(
                compactAutoFold.stdout,
                /AST-folded range=L1-L84/,
                "PLEXER_COMPACT_HASHES=1 must no longer disable batch auto-fold",
            );
        });
    });

    it("extractSurvivingReadSpans parses verbatim, hashed, and folded fences cleanly without bleeding into grep/exec output", () => {
        const pooled = [
            "src/a.js:L1-L3 (of 3 lines)",
            "```",
            "1: const a = 1;",
            "2#ab| const b = 2;",
            "3: const c = 3;",
            "```",
            "",
            "src/b.js:L10-L80 (of 120 lines)",
            "```",
            "10: const x = 10;",
            "11: const y = 11;",
            "```",
            "… [truncated in batch at L11; next: `plexer read src/b.js:L12-L80`]",
            "",
            "src/c.js (200L · AST-folded focus=[fn] · 5 folded)",
            "```",
            "1: // hdr",
            "L3-L40  function skipped()  // [folded 38L]",
            "41: export function fn() { return 1; }",
            "```",
            "",
            "grep output:",
            "99: not inside a fence",
        ].join("\n");
        assert.deepEqual(extractSurvivingReadSpans(pooled), {
            "src/a.js": [[1, 3]],
            "src/b.js": [[10, 11]],
            "src/c.js": [
                [1, 1],
                [41, 41],
            ],
        });
    });
});

describe("Wave 7 Track 1 Deliverable 2: plexer exec AGY cap, shell ops, exit-127 fallbacks, exec-env & CLI flags", () => {
    it("clamps AGY exec failure budget floor 12000 -> 9000 B and spill-caps oversized JSON output <= 9400 B", async (t) => {
        const repo = makeTempDir(t, "w7-exec-agy-cap-");
        t.after(() => closeSqliteStores());

        // 1. Failing output > 13 KB under AGY cap stays <= 9400 B (not 12000 B!)
        const failScript =
            "for (let i = 0; i < 200; i++) console.error('FAIL_ITEM_' + i + ': ' + 'x'.repeat(65)); process.exit(1);";
        let agyFailOut = "";
        const agyFail = await runExecCommand(["--cwd", repo, "--", process.execPath, "-e", failScript], {
            antigravityPipeCap: true,
            out: (s) => {
                agyFailOut += s;
            },
            err: () => {},
        });
        assert.equal(agyFail.exitCode, 1);
        const failBytes = Buffer.byteLength(agyFailOut, "utf8");
        assert.ok(failBytes <= 9200, `expected AGY failing exec <= 9200 B, got ${failBytes} B`);

        // 1b. Even with --max-bytes 9500 (<= 9600), AGY failing exec still caps <= 9200 B
        let agyFail9500Out = "";
        const agyFail9500 = await runExecCommand(
            ["--cwd", repo, "--max-bytes", "9500", "--", process.execPath, "-e", failScript],
            {
                antigravityPipeCap: true,
                out: (s) => {
                    agyFail9500Out += s;
                },
                err: () => {},
            },
        );
        assert.equal(agyFail9500.exitCode, 1);
        assert.ok(
            Buffer.byteLength(agyFail9500Out, "utf8") <= 9200,
            `expected AGY failing exec with --max-bytes 9500 <= 9200 B, got ${Buffer.byteLength(agyFail9500Out, "utf8")} B`,
        );

        // 2. Oversized --json command under AGY cap is spill-capped <= 9400 B with spill file path
        const jsonScript =
            "console.log(JSON.stringify({ items: Array.from({ length: 300 }, (_, i) => ({ id: i, pad: 'j'.repeat(50) })) }));";
        let agyJsonOut = "";
        const agyJson = await runExecCommand(
            ["--cwd", repo, "--", process.execPath, "-e", jsonScript, "--", "--json"],
            {
                antigravityPipeCap: true,
                out: (s) => {
                    agyJsonOut += s;
                },
                err: () => {},
            },
        );
        assert.equal(agyJson.exitCode, 0);
        const jsonBytes = Buffer.byteLength(agyJsonOut, "utf8");
        assert.ok(jsonBytes <= 9400, `expected AGY JSON exec <= 9400 B, got ${jsonBytes} B`);
        const spillMatch = /saved: (\S+\.log)/.exec(agyJsonOut);
        assert.ok(spillMatch && existsSync(spillMatch[1]), `expected spill path in:\n${agyJsonOut.slice(-400)}`);
        rmSync(spillMatch[1], { force: true });

        // 2b. Failing oversized --json (passthrough mode) under AGY cap stays strictly <= 9200 B
        const failJsonScript =
            "console.log(JSON.stringify({ errors: Array.from({ length: 300 }, (_, i) => ({ id: i, msg: 'e'.repeat(50) })) })); process.exit(1);";
        let agyFailJsonOut = "";
        const agyFailJson = await runExecCommand(
            ["--cwd", repo, "--", process.execPath, "-e", failJsonScript, "--", "--json"],
            {
                antigravityPipeCap: true,
                out: (s) => {
                    agyFailJsonOut += s;
                },
                err: () => {},
            },
        );
        assert.equal(agyFailJson.exitCode, 1);
        const failJsonBytes = Buffer.byteLength(agyFailJsonOut, "utf8");
        assert.ok(failJsonBytes <= 9200, `expected AGY failing passthrough --json <= 9200 B, got ${failJsonBytes} B`);
        const failJsonSpill = /saved: (\S+\.log)/.exec(agyFailJsonOut);
        if (failJsonSpill?.[1]) rmSync(failJsonSpill[1], { force: true });

        // 3. Explicit --raw bypasses AGY cap
        let rawOut = "";
        const rawRes = await runExecCommand(
            ["--cwd", repo, "--raw", "--", process.execPath, "-e", jsonScript, "--", "--json"],
            {
                antigravityPipeCap: true,
                out: (s) => {
                    rawOut += s;
                },
                err: () => {},
            },
        );
        assert.equal(rawRes.exitCode, 0);
        assert.ok(Buffer.byteLength(rawOut, "utf8") > 12000);
    });

    it("routes multi-token shell operators arriving from batch 'exec ...' cleanly to shString", async (t) => {
        if (process.platform === "win32") return;
        const repo = makeTempDir(t, "w7-exec-shops-");
        t.after(() => closeSqliteStores());

        const batchRes = await captureRunCli(["batch", "exec echo part_one && echo part_two 2>&1"], repo);
        assert.equal(batchRes.exitCode, 0, batchRes.stderr);
        assert.match(batchRes.stdout, /part_one/);
        assert.match(batchRes.stdout, /part_two/);

        const pipeRes = await captureRunCli(["batch", "exec printf 'alpha\\nbeta\\n' | grep beta"], repo);
        assert.equal(pipeRes.exitCode, 0, pipeRes.stderr);
        assert.match(pipeRes.stdout, /beta/);
        assert.doesNotMatch(pipeRes.stdout, /alpha/);

        // Trailing binary/redirection operators and pattern-flag operators stay literal (never misrouted to bash -c)
        let trailingPipeOut = "";
        const trailingPipe = await runExecCommand(
            ["--cwd", repo, "--", process.execPath, "-e", "console.log('ARG=' + process.argv[1])", "|"],
            {
                out: (s) => {
                    trailingPipeOut += s;
                },
                err: () => {},
            },
        );
        assert.equal(trailingPipe.exitCode, 0, `trailing | must stay literal, got: ${trailingPipeOut}`);
        assert.match(trailingPipeOut, /ARG=\|/);

        const pipeTarget = join(repo, "pipe-literal.txt");
        writeFileSync(pipeTarget, "left | right\nother line\n", "utf8");
        let flagPipeOut = "";
        const flagPipe = await runExecCommand(["--cwd", repo, "--", "grep", "-F", "|", pipeTarget], {
            out: (s) => {
                flagPipeOut += s;
            },
            err: () => {},
        });
        assert.equal(flagPipe.exitCode, 0, `flag-preceded | must stay literal, got: ${flagPipeOut}`);
        assert.match(flagPipeOut, /left \| right/);
    });

    it("recovers exit-127 for shString commands, tsgo package mapping, and missing JS-runner exec/run unwrapping", async (t) => {
        if (process.platform === "win32") return;
        const repo = makeTempDir(t, "w7-exec-127-");
        mkdirSync(join(repo, "node_modules", "@typescript", "native-preview", "bin"), { recursive: true });
        writeFileSync(
            join(repo, "node_modules", "@typescript", "native-preview", "package.json"),
            JSON.stringify({ name: "@typescript/native-preview", bin: { tsgo: "bin/tsgo.js" } }),
            "utf8",
        );
        writeFileSync(
            join(repo, "node_modules", "@typescript", "native-preview", "bin", "tsgo.js"),
            'console.log("tsgo-fallback-ok:" + process.argv.slice(2).join(","));\n',
            "utf8",
        );
        writeFileSync(
            join(repo, "package.json"),
            JSON.stringify({
                name: "w7-runner-demo",
                scripts: {
                    "w7-check": `${process.execPath} -e "console.log('pkg-script-ok:' + process.argv.slice(1).join(','))"`,
                },
            }),
            "utf8",
        );
        t.after(() => closeSqliteStores());

        // 1. shString exit-127 fallback resolves tsgo via NODE_BIN_PACKAGE_MAP -> @typescript/native-preview
        let shOut = "";
        const shRes = await runExecCommand(["--cwd", repo, "--sh", "tsgo --noEmit"], {
            out: (s) => {
                shOut += s;
            },
            err: () => {},
        });
        assert.equal(shRes.exitCode, 0, `expected shString tsgo fallback to succeed, got: ${shOut}`);
        assert.match(shOut, /tsgo-fallback-ok:--noEmit/);

        // 2. Missing real JS runner `<js-runner> exec --node tsgo --noEmit` unwraps to resolveNodeBinFallback("tsgo")
        const missingExecRunner = ["pnpm", "yarn", "bun", "pnpx"].find((b) => !resolveBinary(b));
        if (missingExecRunner) {
            let unwrapExecOut = "";
            const unwrapExec = await runExecCommand(
                ["--cwd", repo, "--", missingExecRunner, "exec", "--node", "tsgo", "--noEmit"],
                {
                    out: (s) => {
                        unwrapExecOut += s;
                    },
                    err: () => {},
                },
            );
            assert.equal(unwrapExec.exitCode, 0, `expected ${missingExecRunner} exec unwrap, got: ${unwrapExecOut}`);
            assert.match(unwrapExecOut, /tsgo-fallback-ok:--noEmit/);
        }

        // 3. Missing real JS runner `<js-runner> run <script>` unwraps to available pnpm/npm/yarn/bun when script exists
        const missingRunPm = ["pnpm", "yarn", "bun"].find((b) => !resolveBinary(b));
        const hasFallbackPm = ["pnpm", "npm", "yarn", "bun"].some((b) => b !== missingRunPm && resolveBinary(b));
        if (missingRunPm && hasFallbackPm) {
            let unwrapRunOut = "";
            const unwrapRun = await runExecCommand(
                ["--cwd", repo, "--", missingRunPm, "run", "w7-check", "--", "flag1"],
                {
                    out: (s) => {
                        unwrapRunOut += s;
                    },
                    err: () => {},
                },
            );
            assert.equal(unwrapRun.exitCode, 0, `expected ${missingRunPm} run unwrap, got: ${unwrapRunOut}`);
            assert.match(unwrapRunOut, /pkg-script-ok:flag1/);
        }

        // 4. Non-JS missing binaries with `exec` or `run` MUST stay exit 127 (never hijacked!)
        let dockerOut = "";
        const dockerRes = await runExecCommand(
            ["--cwd", repo, "--", "nonexistent_docker_xyz", "exec", process.execPath, "-e", "console.log('HIJACKED')"],
            {
                out: (s) => {
                    dockerOut += s;
                },
                err: () => {},
            },
        );
        assert.equal(
            dockerRes.exitCode,
            127,
            `non-JS exec must stay exit 127, got ${dockerRes.exitCode}: ${dockerOut}`,
        );
        assert.doesNotMatch(dockerOut, /HIJACKED/);

        let cargoOut = "";
        const cargoRes = await runExecCommand(["--cwd", repo, "--", "nonexistent_cargo_xyz", "run", "w7-check"], {
            out: (s) => {
                cargoOut += s;
            },
            err: () => {},
        });
        assert.equal(cargoRes.exitCode, 127, `non-JS run must stay exit 127, got ${cargoRes.exitCode}: ${cargoOut}`);
        assert.doesNotMatch(cargoOut, /pkg-script-ok/);
    });

    it("discovers ~/.rokit/bin, nvm, fnm, deno, yarn, and npm-global in collectLocalBinDirs and parses leading env+cd", async (t) => {
        if (process.platform === "win32") return;
        const fakeHome = makeTempDir(t, "w7-home-");
        const repo = makeTempDir(t, "w7-repo-");
        mkdirSync(join(repo, "sub"), { recursive: true });
        const expectedDirs = [
            join(fakeHome, ".rokit", "bin"),
            join(fakeHome, ".nvm", "versions", "node", "v22.14.0", "bin"),
            join(fakeHome, ".fnm", "node-versions", "v20.11.0", "installation", "bin"),
            join(fakeHome, ".deno", "bin"),
            join(fakeHome, ".yarn", "bin"),
            join(fakeHome, ".npm-global", "bin"),
        ];
        mkdirSync(join(fakeHome, ".nvm", "versions", "node", "v18.19.0", "bin"), { recursive: true });
        for (const d of expectedDirs) mkdirSync(d, { recursive: true });

        await withEnv({ HOME: fakeHome }, async () => {
            const { append } = collectLocalBinDirs(repo, { ...process.env, HOME: fakeHome });
            for (const d of expectedDirs) {
                assert.ok(append.includes(d), `expected ${d} in collectLocalBinDirs().append: ${append.join(", ")}`);
            }
            assert.ok(
                !append.includes(join(fakeHome, ".nvm", "versions", "node", "v18.19.0", "bin")),
                "nvm fallback should select newest semver version",
            );
        });

        assert.equal(extractLeadingCdDir("NODE_ENV=test cd sub && echo ok", repo), join(repo, "sub"));
    });

    it("standardizes --cwd/--max-lines on exec/diff/test/diag, --max-bytes on map, and --flow on explore", async (t) => {
        for (const argv of [
            ["node", "plexer", "exec", "--cwd", "/tmp", "--max-lines", "5", "--", "echo", "hi"],
            ["node", "plexer", "diff", "--cwd", "/tmp", "--max-lines", "10"],
            ["node", "plexer", "test", "--cwd", "/tmp", "--max-lines", "10"],
            ["node", "plexer", "diag", "--cwd", "/tmp", "--max-lines", "10"],
            ["node", "plexer", "map", "--max-bytes", "300"],
            ["node", "plexer", "explore", "--flow", "mySymbol"],
        ]) {
            const parsed = parseCliArgv(argv);
            assert.equal(
                parsed.type,
                "run",
                `expected valid parse for ${argv.join(" ")}, got: ${JSON.stringify(parsed)}`,
            );
        }

        const repo = makeTempDir(t, "w7-cli-flags-");
        mkdirSync(join(repo, "src", "sub"), { recursive: true });
        writeFileSync(join(repo, "src", "sub", "item.js"), "export function itemRun() { return 1; }\n", "utf8");
        await buildGraph(repo, { graphOnly: true });
        t.after(() => closeSqliteStores());

        // map --max-bytes caps output cleanly
        const mapCapped = await captureRunCli(["map", "--max-bytes", "140"], repo);
        assert.equal(mapCapped.exitCode, 0, mapCapped.stderr);
        assert.ok(Buffer.byteLength(mapCapped.stdout, "utf8") <= 160, mapCapped.stdout);

        // exec --cwd and --max-lines work end-to-end
        const execCapped = await captureRunCli(
            [
                "exec",
                "--cwd",
                "src/sub",
                "--max-lines",
                "2",
                "--",
                process.execPath,
                "-e",
                "console.log(process.cwd()); console.log('line2'); console.log('line3'); console.log('line4');",
            ],
            repo,
        );
        assert.equal(execCapped.exitCode, 0, execCapped.stderr);
        assert.match(execCapped.stdout, /src[\\/]sub/);
        assert.match(execCapped.stdout, /more lines/);
        assert.doesNotMatch(execCapped.stdout, /line4/);

        // diff/test/diag wire --cwd and --max-lines at runtime from an outside cwd, plus daemon sessionCache editedFilesInPrompt
        const outsideDir = makeTempDir(t, "w7-outside-cwd-");
        const verifyRepo = makeTempDir(t, "w7-verify-repo-");
        mkdirSync(join(verifyRepo, "src"), { recursive: true });
        mkdirSync(join(verifyRepo, "test"), { recursive: true });
        writeFileSync(
            join(verifyRepo, "package.json"),
            JSON.stringify({ name: "w7-verify-fixture", type: "module" }),
            "utf8",
        );
        writeFileSync(
            join(verifyRepo, "src", "core.js"),
            "export function computeTotal(x) {\n    return x * 2;\n}\n",
            "utf8",
        );
        writeFileSync(
            join(verifyRepo, "test", "a.test.js"),
            'import test from "node:test";\nimport assert from "node:assert/strict";\nimport { computeTotal } from "../src/core.js";\ntest("a", () => assert.equal(computeTotal(2), 4));\n',
            "utf8",
        );
        writeFileSync(
            join(verifyRepo, "test", "b.test.js"),
            'import test from "node:test";\nimport assert from "node:assert/strict";\nimport { computeTotal } from "../src/core.js";\ntest("b", () => assert.equal(computeTotal(3), 6));\n',
            "utf8",
        );
        execFileSync("git", ["init", "-q"], { cwd: verifyRepo });
        execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: verifyRepo });
        execFileSync("git", ["config", "user.name", "Test"], { cwd: verifyRepo });
        execFileSync("git", ["add", "."], { cwd: verifyRepo });
        execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: verifyRepo });
        writeFileSync(
            join(verifyRepo, "src", "core.js"),
            "export function computeTotal(x) {\n    const factor = 2;\n    return x * factor;\n}\n",
            "utf8",
        );
        await buildGraph(verifyRepo, { graphOnly: true });

        const diffRes = await captureRunCli(["diff", "--cwd", verifyRepo, "--max-lines", "2"], outsideDir);
        assert.equal(diffRes.exitCode, 0, diffRes.stderr);
        const diffLines = diffRes.stdout.trimEnd().split("\n");
        assert.ok(diffLines.length <= 2, `expected diff --max-lines 2 <= 2 lines, got:\n${diffRes.stdout}`);

        const diagRes = await captureRunCli(["diag", "--cwd", verifyRepo, "--no-lsp", "--max-lines", "1"], outsideDir);
        assert.equal(diagRes.exitCode, 0, diagRes.stderr);
        assert.equal(diagRes.stdout.trimEnd().split("\n").length, 1);

        // Daemon-style sessionCache (no env session ID) forwards editedFilesInPrompt from verify.js to runImpactTests
        await withEnv(
            {
                PLEXER_SESSION_ID: undefined,
                ANTIGRAVITY_SESSION_ID: undefined,
                CLAUDE_SESSION_ID: undefined,
                CODEX_THREAD_ID: undefined,
            },
            async () => {
                let testOut = "";
                let testErr = "";
                let testExit = 0;
                const sessionCache = new Map([
                    ["daemon-sid-1", { seenSpans: {}, editedFilesInPrompt: ["src/core.js"] }],
                ]);
                await runCli(["node", "plexer", "test", "--cwd", verifyRepo, "test/a.test.js"], {
                    isCaptured: true,
                    cwd: outsideDir,
                    sessionId: "daemon-sid-1",
                    sessionCache,
                    writeOut: (s) => {
                        testOut += s;
                    },
                    writeErr: (s) => {
                        testErr += s;
                    },
                    exit: (c) => {
                        testExit = c;
                    },
                });
                assert.equal(testExit, 0, testErr);
                assert.match(
                    testOut,
                    /unrun coupled tests for edited files: test\/b\.test\.js — run `plexer test test\/b\.test\.js`/,
                );

                // --max-lines 1 caps test output to 1 line even when reminder would add line 2
                let cappedOut = "";
                let cappedExit = 0;
                await runCli(["node", "plexer", "test", "--cwd", verifyRepo, "--max-lines", "1", "test/a.test.js"], {
                    isCaptured: true,
                    cwd: outsideDir,
                    sessionId: "daemon-sid-1",
                    sessionCache,
                    writeOut: (s) => {
                        cappedOut += s;
                    },
                    writeErr: () => {},
                    exit: (c) => {
                        cappedExit = c;
                    },
                });
                assert.equal(cappedExit, 0);
                assert.equal(cappedOut.trimEnd().split("\n").length, 1);
            },
        );
    });
});
