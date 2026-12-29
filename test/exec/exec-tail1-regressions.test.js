import "../helpers/surface-helpers.js";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { describe, it } from "node:test";
import { classifyExecFilterKind } from "../../src/exec/compress.js";
import { buildExecEnv, collectWalkRoots, extractLeadingCdDir, isSafeAncestorDir } from "../../src/util/exec-env.js";
import { filterLintBuildOutput } from "../../src/exec/filters/lint.js";
import { buildSpawnCommandArgs } from "../../src/exec/process.js";
import { runExecCommand } from "../../src/exec/run.js";
import { buildGraph } from "../../src/graph/build.js";
import { resolveBinary } from "../../src/util/binary.js";

function withEnv(patch, fn) {
    const prev = {};
    for (const key of Object.keys(patch)) {
        prev[key] = process.env[key];
        if (patch[key] === undefined) delete process.env[key];
        else process.env[key] = patch[key];
    }
    return Promise.resolve()
        .then(fn)
        .finally(() => {
            for (const key of Object.keys(patch)) {
                if (prev[key] === undefined) delete process.env[key];
                else process.env[key] = prev[key];
            }
        });
}

describe("Tail 1 exec regressions: exit 127 elimination & root-cause attachment", () => {
    it("discovers workspace package bins, NODE_PATH/.bin, env venvs, and Poetry cached venvs via buildExecEnv", async () => {
        const root = mkdtempSync(join(tmpdir(), "plexer-env-disc-"));
        const nodePathRoot = mkdtempSync(join(tmpdir(), "plexer-nodepath-"));
        const poetryCache = mkdtempSync(join(tmpdir(), "plexer-poetry-cache-"));
        const binSub = process.platform === "win32" ? "Scripts" : "bin";
        try {
            mkdirSync(join(root, ".git"), { recursive: true });
            mkdirSync(join(root, "packages", "web", "node_modules", ".bin"), { recursive: true });
            mkdirSync(join(root, "apps", "api", "node_modules", ".bin"), { recursive: true });
            mkdirSync(join(root, "env", binSub), { recursive: true });
            writeFileSync(join(root, "env", "pyvenv.cfg"), "home = /usr/bin\n", "utf8");
            writeFileSync(join(root, "pyproject.toml"), '[tool.poetry]\nname = "demo-svc"\n', "utf8");
            writeFileSync(join(root, "poetry.lock"), "", "utf8");

            mkdirSync(join(nodePathRoot, ".bin"), { recursive: true });
            mkdirSync(join(poetryCache, "demo-svc-abc123-py3.12", binSub), { recursive: true });

            const env = buildExecEnv(root, {
                PATH: "/usr/bin",
                NODE_PATH: nodePathRoot,
                POETRY_VIRTUALENVS_PATH: poetryCache,
            });
            const parts = env.PATH.split(delimiter);
            const usrIdx = parts.indexOf("/usr/bin");
            assert.ok(usrIdx >= 0);
            assert.ok(
                parts.indexOf(join(root, "packages", "web", "node_modules", ".bin")) < usrIdx,
                "workspace package .bin must be prepended before PATH",
            );
            assert.ok(
                parts.indexOf(join(root, "apps", "api", "node_modules", ".bin")) < usrIdx,
                "apps package .bin must be prepended before PATH",
            );
            assert.ok(parts.indexOf(join(root, "env", binSub)) < usrIdx, "guarded env/bin must be prepended");
            assert.ok(
                parts.indexOf(join(nodePathRoot, ".bin")) > usrIdx,
                "NODE_PATH/.bin must be appended after explicit PATH",
            );
            assert.ok(
                parts.indexOf(join(poetryCache, "demo-svc-abc123-py3.12", binSub)) > usrIdx,
                "Poetry cached venv bin must be appended after explicit PATH",
            );

            assert.equal(extractLeadingCdDir("cd packages/web && echo ok", root), join(root, "packages", "web"));
            assert.equal(extractLeadingCdDir("cd nonexistent && echo ok", root), null);
        } finally {
            rmSync(root, { recursive: true, force: true });
            rmSync(nodePathRoot, { recursive: true, force: true });
            rmSync(poetryCache, { recursive: true, force: true });
        }
    });

    it("resolves NODE_PATH package entries without .bin, leading KEY=VAL env prefixes, quoted commands, builtins, and python -m fallback", async () => {
        const repo = mkdtempSync(join(tmpdir(), "plexer-exec-127-"));
        const extMods = mkdtempSync(join(tmpdir(), "plexer-ext-mods-"));
        try {
            // 1. Node package in NODE_PATH without a .bin symlink
            mkdirSync(join(extMods, "demo-no-bin-cli"), { recursive: true });
            writeFileSync(
                join(extMods, "demo-no-bin-cli", "package.json"),
                JSON.stringify({ name: "demo-no-bin-cli", bin: { "demo-no-bin-cli": "./cli.js" } }),
                "utf8",
            );
            writeFileSync(
                join(extMods, "demo-no-bin-cli", "cli.js"),
                'console.log("resolved-node-entry:" + process.argv.slice(2).join(","));\n',
                "utf8",
            );

            await withEnv({ NODE_PATH: extMods }, async () => {
                let out1 = "";
                const res1 = await runExecCommand(["--cwd", repo, "--", "demo-no-bin-cli", "hello"], {
                    out: (s) => {
                        out1 += s;
                    },
                    err: () => {},
                });
                assert.equal(res1.exitCode, 0, `expected NODE_PATH entry fallback to succeed, got: ${out1}`);
                assert.match(out1, /resolved-node-entry:hello/);
            });

            // 2. Leading KEY=VALUE env assignment before command in argv mode
            let out2 = "";
            const res2 = await runExecCommand(
                ["--cwd", repo, "--", "DEMO_MODE=active", process.execPath, "-e", "console.log(process.env.DEMO_MODE)"],
                {
                    out: (s) => {
                        out2 += s;
                    },
                    err: () => {},
                },
            );
            assert.equal(res2.exitCode, 0, out2);
            assert.match(out2, /active/);

            // 3. Single quoted command accidentally passed after `--`
            let out3 = "";
            const res3 = await runExecCommand(
                ["--cwd", repo, "--", `${process.execPath} -e "console.log('quoted-ok')"`],
                {
                    out: (s) => {
                        out3 += s;
                    },
                    err: () => {},
                },
            );
            assert.equal(res3.exitCode, 0, out3);
            assert.match(out3, /quoted-ok/);

            // 4. Shell builtin passed after `--` on Unix
            if (process.platform !== "win32") {
                let out4 = "";
                const res4 = await runExecCommand(["--cwd", repo, "--", "type", "sh"], {
                    out: (s) => {
                        out4 += s;
                    },
                    err: () => {},
                });
                assert.equal(res4.exitCode, 0, out4);
                assert.match(out4, /sh/);
            }

            // 5. Python module fallback (`python3 -m <tool>`) when console script is missing from PATH
            const probeEnv = buildExecEnv(repo, process.env);
            const hasPython = Boolean(
                resolveBinary("python3", { env: probeEnv }) || resolveBinary("python", { env: probeEnv }),
            );
            const missingPyTool = ["pyrefly", "ty", "basedpyright", "mypy", "flake8", "pylint"].find(
                (name) => !resolveBinary(name, { env: probeEnv }),
            );
            if (hasPython && missingPyTool) {
                const pySite = join(repo, "py_site");
                mkdirSync(join(pySite, missingPyTool), { recursive: true });
                writeFileSync(join(pySite, missingPyTool, "__init__.py"), "", "utf8");
                writeFileSync(
                    join(pySite, missingPyTool, "__main__.py"),
                    'import sys\nprint("python-module-fallback-ok:" + ",".join(sys.argv[1:]))\n',
                    "utf8",
                );
                const prevPyPath = process.env.PYTHONPATH;
                const nextPyPath = prevPyPath ? `${pySite}${delimiter}${prevPyPath}` : pySite;
                await withEnv({ PYTHONPATH: nextPyPath }, async () => {
                    let outPy = "";
                    const resPy = await runExecCommand(["--cwd", repo, "--", missingPyTool, "src/"], {
                        out: (s) => {
                            outPy += s;
                        },
                        err: () => {},
                    });
                    assert.equal(resPy.exitCode, 0, `expected python -m ${missingPyTool} fallback, got: ${outPy}`);
                    assert.match(outPy, /python-module-fallback-ok:src\//);
                });
            }

            // 6. Truly missing command still exits 127 cleanly (and linuxPipeWrap uses "bash", not "--")
            const wrapped = buildSpawnCommandArgs({
                cmdArgv: ["definitely_missing_binary_xyz_999"],
                platform: "linux",
                linuxPipeWrap: true,
            });
            assert.equal(wrapped.args[2], "bash");
            let outMiss = "";
            const resMiss = await runExecCommand(["--cwd", repo, "--", "definitely_missing_binary_xyz_999"], {
                out: (s) => {
                    outMiss += s;
                },
                err: () => {},
            });
            assert.equal(resMiss.exitCode, 127);
            assert.ok(outMiss.length > 0);
        } finally {
            rmSync(repo, { recursive: true, force: true });
            rmSync(extMods, { recursive: true, force: true });
        }
    });

    it("attaches [plexer root-cause] on real Biome format failures, short 180-350B compiler failures, long-path refits, and cd subdir commands", async () => {
        const repo = mkdtempSync(join(tmpdir(), "plexer-exec-rc-"));
        try {
            mkdirSync(join(repo, "src"), { recursive: true });
            mkdirSync(join(repo, "packages", "app", "src"), { recursive: true });
            mkdirSync(join(repo, "packages", "shared", "src"), { recursive: true });
            mkdirSync(join(repo, "packages", "deep-workspace-name", "src", "validators", "nested"), {
                recursive: true,
            });

            writeFileSync(
                join(repo, "src", "calc.js"),
                "export function computeRate(a,b){\nlet total=a+b;\nreturn total;\n}\n",
                "utf8",
            );
            writeFileSync(
                join(repo, "src", "caller.js"),
                'import { computeRate } from "./calc.js";\nexport function bill(x) { return computeRate(x, 1); }\n',
                "utf8",
            );
            writeFileSync(
                join(repo, "packages", "shared", "src", "parse.js"),
                "export function parseToken(raw) {\n    if (!raw) throw new Error('empty token');\n    return raw.trim();\n}\n",
                "utf8",
            );
            writeFileSync(
                join(repo, "packages", "deep-workspace-name", "src", "validators", "nested", "schema-check.js"),
                "export function validateSchemaRecord(input) {\n    if (!input) throw new Error('invalid record');\n    return input;\n}\n",
                "utf8",
            );
            await buildGraph(repo, { force: true });

            // 1. Real Biome format failure -> compacts ━━━ banners, attaches [plexer root-cause], strictly <= rawBytes
            const biomeBin = resolve("node_modules/.bin/biome");
            let outBiome = "";
            const resBiome = await runExecCommand(["--cwd", repo, "--", biomeBin, "format", "src/calc.js"], {
                out: (s) => {
                    outBiome += s;
                },
                err: () => {},
            });
            assert.equal(resBiome.exitCode, 1);
            assert.ok(
                resBiome.compressedBytes <= resBiome.rawBytes,
                `never_worse violated on Biome: ${resBiome.compressedBytes} > ${resBiome.rawBytes}`,
            );
            assert.match(outBiome, /\[plexer root-cause\]/, "Biome format failure must attach [plexer root-cause]");
            assert.match(outBiome, /#1 src\/calc\.js:1 in computeRate/);
            assert.match(outBiome, /callers: bill/);

            // 2. Short 240B compiler failure (previously skipped by TINY_FAIL_BYPASS_BYTES = 350) -> attaches root-cause <= rawBytes
            const shortTscMsg = [
                "src/calc.js(2,5): error TS2322: Type 'string' is not assignable to type 'number' in rate calculation.",
                "  Additional compiler detail describing mismatched operand types for arithmetic addition in computeRate.",
                "Found 1 error in src/calc.js:2",
            ].join("\n");
            const shortBytes = Buffer.byteLength(shortTscMsg, "utf8");
            assert.ok(shortBytes >= 180 && shortBytes <= 350, `expected 180-350B, got ${shortBytes}B`);
            let outShortTsc = "";
            const resShortTsc = await runExecCommand(
                [
                    "--cwd",
                    repo,
                    "--",
                    process.execPath,
                    "-e",
                    `console.error(${JSON.stringify(shortTscMsg)}); process.exit(2);`,
                ],
                {
                    out: (s) => {
                        outShortTsc += s;
                    },
                    err: () => {},
                },
            );
            assert.equal(resShortTsc.exitCode, 2);
            assert.ok(
                resShortTsc.compressedBytes <= resShortTsc.rawBytes,
                `never_worse violated on short tsc: ${resShortTsc.compressedBytes} > ${resShortTsc.rawBytes}`,
            );
            assert.match(outShortTsc, /\[plexer root-cause\]/, "240B tsc failure must not be skipped by tiny bypass");
            assert.match(outShortTsc, /#1 src\/calc\.js:2 in computeRate/);

            // 3. Frame-less 220B failure still bypasses verbatim
            const framelessMsg = `${"ERR_PM_MISMATCH: workspace package manager check failed. ".repeat(4)}\n`;
            let outFrameless = "";
            const resFrameless = await runExecCommand(
                [
                    "--cwd",
                    repo,
                    "--",
                    process.execPath,
                    "-e",
                    `process.stderr.write(${JSON.stringify(framelessMsg)}); process.exit(1);`,
                ],
                {
                    out: (s) => {
                        outFrameless += s;
                    },
                    err: () => {},
                },
            );
            assert.equal(resFrameless.exitCode, 1);
            assert.equal(resFrameless.bypassed, true);
            assert.equal(resFrameless.compressedBytes, resFrameless.rawBytes);
            assert.doesNotMatch(outFrameless, /\[plexer root-cause\]/);

            // 4. Long-path failure where room >= 120 is still smaller than bare #1 frame -> refits cleanly instead of dropping
            const longRel = "packages/deep-workspace-name/src/validators/nested/schema-check.js";
            const longDiag = [
                `   Compiling helper v0.1.0`,
                `   Compiling core v0.1.0`,
                `   Compiling app v0.1.0`,
                `   Compiling cli v0.1.0`,
                `${longRel}:2:5: Error: invalid record payload received by schema validator check`,
                "detail line 1: expected object with id field and version number in request body",
                "detail line 2: received null payload while parsing incoming schema record payload",
            ].join("\n");
            let outLong = "";
            const resLong = await runExecCommand(
                [
                    "--cwd",
                    repo,
                    "--",
                    process.execPath,
                    "-e",
                    `console.error(${JSON.stringify(longDiag)}); process.exit(1);`,
                ],
                {
                    out: (s) => {
                        outLong += s;
                    },
                    err: () => {},
                },
            );
            assert.equal(resLong.exitCode, 1);
            assert.ok(resLong.compressedBytes <= resLong.rawBytes);
            assert.match(
                outLong,
                /\[plexer root-cause\]/,
                "long-path failure must refit instead of dropping root-cause",
            );
            assert.match(outLong, /schema-check\.js:2 in validateSchemaRecord/);

            // 5. `--sh "cd packages/app && ..."` with ../shared relative frame resolves via effectiveCwd
            let outCd = "";
            const cdScript =
                `cd packages/app && ${process.execPath} -e ` +
                JSON.stringify(
                    "console.error('Error: empty token\\n    at parseToken (../shared/src/parse.js:2:15)\\n' + 'context detail line '.repeat(14)); process.exit(1);",
                );
            const resCd = await runExecCommand(["--cwd", repo, "--sh", cdScript], {
                out: (s) => {
                    outCd += s;
                },
                err: () => {},
            });
            assert.equal(resCd.exitCode, 1);
            assert.ok(resCd.compressedBytes <= resCd.rawBytes);
            assert.match(outCd, /\[plexer root-cause\]/);
            assert.match(outCd, /packages\/shared\/src\/parse\.js:2 in parseToken/);

            // 6. Filter classification & Biome banner compaction
            assert.equal(classifyExecFilterKind(".venv/bin/pytest tests/"), "tests");
            assert.equal(classifyExecFilterKind("./node_modules/.bin/vitest run"), "tests");
            assert.equal(classifyExecFilterKind("cargo nextest run"), "tests");
            assert.equal(classifyExecFilterKind("./node_modules/.bin/biome check ."), "lint");
            assert.equal(classifyExecFilterKind("uv run mypy src/"), "lint");
            assert.equal(classifyExecFilterKind("python3 -m mypy src/"), "lint");
            assert.equal(classifyExecFilterKind("basedpyright src/"), "lint");

            const bannerRaw = `src/calc.js format ${"━".repeat(80)}\n  ✖ diff\nChecked 1 file.`;
            const bannerComp = filterLintBuildOutput(bannerRaw, { exitCode: 1, maxBytes: 4000 });
            assert.equal(bannerComp.filtered, true);
            assert.ok(Buffer.byteLength(bannerComp.text, "utf8") < Buffer.byteLength(bannerRaw, "utf8") - 150);
        } finally {
            rmSync(repo, { recursive: true, force: true });
        }
    });

    it("resolves workspace packages/*/node_modules/.bin directly in runExecCommand without exit 127", async () => {
        if (process.platform === "win32") return;
        const repo = mkdtempSync(join(tmpdir(), "plexer-exec-wsbin-"));
        try {
            mkdirSync(join(repo, "packages", "core", "node_modules", ".bin"), { recursive: true });
            const wsTool = join(repo, "packages", "core", "node_modules", ".bin", "demo-ws-checker");
            writeFileSync(wsTool, '#!/bin/sh\necho "ws-tool-ok:$1"\n', "utf8");
            chmodSync(wsTool, 0o755);

            let out = "";
            const res = await runExecCommand(["--cwd", repo, "--", "demo-ws-checker", "pass"], {
                out: (s) => {
                    out += s;
                },
                err: () => {},
            });
            assert.equal(res.exitCode, 0, out);
            assert.match(out, /ws-tool-ok:pass/);
        } finally {
            rmSync(repo, { recursive: true, force: true });
        }
    });

    it("never walks into tmpdir, filesystem root, or world-writable directories in collectWalkRoots/buildExecEnv", () => {
        const tmp = resolve(tmpdir());
        assert.equal(isSafeAncestorDir(tmp), false, "tmpdir() must not be treated as a safe ancestor");
        assert.equal(isSafeAncestorDir(resolve("/")), false, "filesystem root must not be treated as a safe ancestor");

        const nonGit = mkdtempSync(join(tmpdir(), "plexer-safe-nongit-"));
        const gitRepo = mkdtempSync(join(tmpdir(), "plexer-safe-git-"));
        const worldWritableParent = mkdtempSync(join(tmpdir(), "plexer-safe-ww-"));
        try {
            mkdirSync(join(gitRepo, ".git"), { recursive: true });
            const w1 = collectWalkRoots(nonGit);
            assert.deepEqual(w1.repoRoots, [nonGit]);
            assert.deepEqual(w1.ancestorRoots, []);

            const w2 = collectWalkRoots(gitRepo);
            assert.deepEqual(w2.repoRoots, [gitRepo]);
            assert.deepEqual(w2.ancestorRoots, []);

            if (process.platform !== "win32") {
                const nested = join(worldWritableParent, "child");
                mkdirSync(nested, { recursive: true });
                chmodSync(worldWritableParent, 0o777);
                assert.equal(isSafeAncestorDir(worldWritableParent), false);
                const w3 = collectWalkRoots(nested);
                assert.deepEqual(w3.repoRoots, [nested]);
                assert.deepEqual(w3.ancestorRoots, []);
            }
        } finally {
            if (process.platform !== "win32") {
                try {
                    chmodSync(worldWritableParent, 0o700);
                } catch {
                    /* ignore */
                }
            }
            rmSync(nonGit, { recursive: true, force: true });
            rmSync(gitRepo, { recursive: true, force: true });
            rmSync(worldWritableParent, { recursive: true, force: true });
        }
    });

    it("does not double-execute an installed binary that exits 127 and preserves uv/poetry fallback results containing 'not found' text", async () => {
        if (process.platform === "win32") return;
        const repo = mkdtempSync(join(tmpdir(), "plexer-exec-audit-"));
        const fakeBinDir = mkdtempSync(join(tmpdir(), "plexer-fake-uv-"));
        try {
            // 1. Installed node_modules/.bin/mycli that exits 127 must run strictly once
            mkdirSync(join(repo, "node_modules", ".bin"), { recursive: true });
            mkdirSync(join(repo, "node_modules", "mycli"), { recursive: true });
            const countFile = join(repo, "runs.count");
            writeFileSync(
                join(repo, "node_modules", ".bin", "mycli"),
                `#!/bin/sh\necho x >> ${JSON.stringify(countFile)}\necho "custom failure" >&2\nexit 127\n`,
                "utf8",
            );
            chmodSync(join(repo, "node_modules", ".bin", "mycli"), 0o755);
            writeFileSync(
                join(repo, "node_modules", "mycli", "package.json"),
                JSON.stringify({ name: "mycli", bin: { mycli: "./index.js" } }),
                "utf8",
            );
            writeFileSync(
                join(repo, "node_modules", "mycli", "index.js"),
                `import { appendFileSync } from "node:fs"; appendFileSync(${JSON.stringify(countFile)}, "fallback\\n"); process.exit(127);\n`,
                "utf8",
            );

            let out127 = "";
            const res127 = await runExecCommand(["--cwd", repo, "--", "mycli"], {
                out: (s) => {
                    out127 += s;
                },
                err: () => {},
            });
            assert.equal(res127.exitCode, 127);
            const lines = readFileSync(countFile, "utf8").trim().split("\n");
            assert.equal(
                lines.length,
                1,
                `installed binary exiting 127 must not be double-executed: ${lines.join(",")}`,
            );
            assert.match(out127, /custom failure/);

            // 2. uv run fallback must preserve exit 0 containing "404 Not Found" and exit 1 containing "No such file or directory"
            const probeEnv = buildExecEnv(repo, process.env);
            const missingTool = ["pyrefly", "ty", "basedpyright", "mypy", "flake8", "pylint"].find(
                (name) => !resolveBinary(name, { env: probeEnv }),
            );
            if (missingTool) {
                writeFileSync(join(repo, "uv.lock"), "version = 1\n", "utf8");
                const fakeUv = join(fakeBinDir, "uv");
                writeFileSync(
                    fakeUv,
                    [
                        "#!/bin/sh",
                        'case "$*" in',
                        '  *pass_404*) echo "PASS: returns 404 Not Found"; exit 0 ;;',
                        '  *fail_fnf*) echo "FileNotFoundError: No such file or directory" >&2; exit 1 ;;',
                        '  *spawn_err*) echo "error: Failed to spawn: missing" >&2; exit 2 ;;',
                        "esac",
                        "exit 127",
                        "",
                    ].join("\n"),
                    "utf8",
                );
                chmodSync(fakeUv, 0o755);

                await withEnv({ PATH: `${fakeBinDir}${delimiter}${process.env.PATH || ""}` }, async () => {
                    let outPass = "";
                    const resPass = await runExecCommand(["--cwd", repo, "--", missingTool, "pass_404"], {
                        out: (s) => {
                            outPass += s;
                        },
                        err: () => {},
                    });
                    assert.equal(resPass.exitCode, 0, `uv fallback exit 0 must be preserved, got: ${outPass}`);
                    assert.match(outPass, /404 Not Found/);

                    let outFail = "";
                    const resFail = await runExecCommand(["--cwd", repo, "--", missingTool, "fail_fnf"], {
                        out: (s) => {
                            outFail += s;
                        },
                        err: () => {},
                    });
                    assert.equal(resFail.exitCode, 1, `uv fallback real exit 1 must be preserved, got: ${outFail}`);
                    assert.match(outFail, /FileNotFoundError: No such file or directory/);

                    let outSpawn = "";
                    const resSpawn = await runExecCommand(["--cwd", repo, "--", missingTool, "spawn_err"], {
                        out: (s) => {
                            outSpawn += s;
                        },
                        err: () => {},
                    });
                    assert.equal(
                        resSpawn.exitCode,
                        127,
                        `uv Failed to spawn with empty stdout must revert to exit 127, got: ${outSpawn}`,
                    );
                    assert.match(outSpawn, /not found|ENOENT/i);
                });
            }
        } finally {
            rmSync(repo, { recursive: true, force: true });
            rmSync(fakeBinDir, { recursive: true, force: true });
        }
    });
});
