import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import {
    collectPostEditLspAdvisory,
    drainPendingLspDiagnostics,
    hasWarmPendingLspForFile,
} from "../../src/hooks/engine/lsp-delta.js";
import { handleAgyStop, handleHostStopHook } from "../../src/hooks/engine/post-tool.js";
import { createLspPool } from "../../src/lsp/pool.js";
import {
    clearBinaryCache,
    detectNativeShadowTarget,
    detectRepoLspTargets,
    parseCliDiagnostics,
    resolveBinary,
} from "../../src/lsp/registry.js";
import { waitFor } from "../helpers/process.js";

function makeExecutable(dir, name, scriptBody) {
    const isWin = process.platform === "win32";
    const filePath = join(dir, isWin ? `${name}.cmd` : name);
    const body = isWin ? `@echo off\r\n${scriptBody}\r\n` : `#!/bin/sh\n${scriptBody}\n`;
    writeFileSync(filePath, body, "utf8");
    if (!isWin) chmodSync(filePath, 0o755);
    return filePath;
}

describe("w6b native 2026 type checkers: parsers, priority, 0ms absent invariant, and async shadow tier", () => {
    let tmpRoot;
    let origPath;

    before(() => {
        tmpRoot = mkdtempSync(join(tmpdir(), "plexer-w6b-native-"));
        origPath = process.env.PATH;
    });

    after(() => {
        process.env.PATH = origPath;
        clearBinaryCache();
        rmSync(tmpRoot, { recursive: true, force: true });
    });

    it("parses tsgo, ty, pyrefly, and luau-analyze diagnostic formats accurately", () => {
        const root = join(tmpRoot, "parse-root");
        mkdirSync(root, { recursive: true });

        // 1. tsgo (paren + colon + indented continuation)
        const tsgoOut = [
            "src/router.ts(18,7): error TS2322: Type 'string' is not assignable to type 'number'.",
            "  Type 'string' is not comparable to type 'number'.",
            "src/util.ts:4:12 - warning TS6133: 'unused' is declared but its value is never read.",
        ].join("\n");
        const tsgoDiags = parseCliDiagnostics("typescript", tsgoOut, "", root, { tool: "tsgo" });
        assert.equal(tsgoDiags.length, 2);
        assert.equal(tsgoDiags[0].file, "src/router.ts");
        assert.equal(tsgoDiags[0].line, 18);
        assert.equal(tsgoDiags[0].col, 7);
        assert.equal(tsgoDiags[0].severity, "error");
        assert.equal(tsgoDiags[0].code, "TS2322");
        assert.equal(tsgoDiags[0].source, "tsgo");
        assert.match(tsgoDiags[0].message, /comparable to type 'number'/);
        assert.equal(tsgoDiags[1].severity, "warning");
        assert.equal(parseCliDiagnostics("tsgo", tsgoOut, "", root)[0].source, "tsgo");

        // 2. Astral ty (concise + multi-line)
        const tyConcise = [
            "app/views.py:12:5: error[invalid-argument-type] Argument to function `render` is incorrect: Expected `int`, found `str`",
            "app/views.py:20:1: warning[possibly-unresolved-reference]: Name `cfg` may be unbound",
            "Found 2 diagnostics",
        ].join("\n");
        const tyDiags = parseCliDiagnostics("python", tyConcise, "", root, { tool: "ty" });
        assert.equal(tyDiags.length, 2);
        assert.equal(tyDiags[0].file, "app/views.py");
        assert.equal(tyDiags[0].line, 12);
        assert.equal(tyDiags[0].col, 5);
        assert.equal(tyDiags[0].severity, "error");
        assert.equal(tyDiags[0].code, "invalid-argument-type");
        assert.equal(tyDiags[0].source, "ty");
        assert.equal(tyDiags[1].severity, "warning");
        assert.equal(tyDiags[1].code, "possibly-unresolved-reference");
        // Auto-dispatch via langId="python" without explicit tool
        assert.equal(parseCliDiagnostics("python", tyConcise, "", root)[0].source, "ty");

        const tyMultiline = [
            "error[invalid-return-type]: Return type does not match returned value",
            " --> app/service.py:31:12",
            "  |",
            "31 |     return 'bad'",
        ].join("\n");
        const tyMultiDiags = parseCliDiagnostics("ty", tyMultiline, "", root);
        assert.equal(tyMultiDiags.length, 1);
        assert.equal(tyMultiDiags[0].file, "app/service.py");
        assert.equal(tyMultiDiags[0].line, 31);
        assert.equal(tyMultiDiags[0].col, 12);
        assert.equal(tyMultiDiags[0].code, "invalid-return-type");
        assert.equal(tyMultiDiags[0].source, "ty");

        // 3. Meta pyrefly (single-line prefix, multi-line, and JSON)
        const pyreflyText = [
            "ERROR app/handler.py:9:14-21: Argument `str` is not assignable to parameter `count` with type `int` [bad-argument-type]",
            "WARN app/handler.py:15:1-8: Unused ignore comment [unused-ignore]",
        ].join("\n");
        const pfDiags = parseCliDiagnostics("python", pyreflyText, "", root, { tool: "pyrefly" });
        assert.equal(pfDiags.length, 2);
        assert.equal(pfDiags[0].file, "app/handler.py");
        assert.equal(pfDiags[0].line, 9);
        assert.equal(pfDiags[0].col, 14);
        assert.equal(pfDiags[0].severity, "error");
        assert.equal(pfDiags[0].code, "bad-argument-type");
        assert.equal(pfDiags[0].source, "pyrefly");
        assert.equal(pfDiags[1].severity, "warning");
        assert.equal(pfDiags[1].code, "unused-ignore");

        const pyreflyMulti = [
            "ERROR Returned type `str` is not assignable to `int` [bad-return]",
            " --> app/model.py:42:5-18",
        ].join("\n");
        const pfMulti = parseCliDiagnostics("pyrefly", pyreflyMulti, "", root);
        assert.equal(pfMulti.length, 1);
        assert.equal(pfMulti[0].file, "app/model.py");
        assert.equal(pfMulti[0].line, 42);
        assert.equal(pfMulti[0].code, "bad-return");

        const pyreflyJson = JSON.stringify({
            errors: [
                {
                    path: join(root, "app", "core.py"),
                    line: 7,
                    column: 3,
                    stop_line: 8,
                    severity: "error",
                    name: "missing-attribute",
                    concise_description: "Object of class `Request` has no attribute `bad_prop`",
                },
            ],
        });
        const pfJsonDiags = parseCliDiagnostics("python", pyreflyJson, "", root);
        assert.equal(pfJsonDiags.length, 1);
        assert.equal(pfJsonDiags[0].file, "app/core.py");
        assert.equal(pfJsonDiags[0].line, 7);
        assert.equal(pfJsonDiags[0].endLine, 8);
        assert.equal(pfJsonDiags[0].code, "missing-attribute");
        assert.equal(pfJsonDiags[0].source, "pyrefly");

        // 4. luau-analyze (default, --formatter=plain, --formatter=gnu)
        const luauDefault = [
            "src/calc.luau(2,19): TypeError: Expected this to be 'number', but got 'string'",
            "src/calc.luau(4,1): SyntaxError: Expected identifier when parsing variable name, got <eof>",
            "src/calc.luau(2,7): LocalUnused: Variable 'x' is never used",
        ].join("\n");
        const luauDiags = parseCliDiagnostics("luau", luauDefault, "", root, { tool: "luau-analyze" });
        assert.equal(luauDiags.length, 3);
        assert.equal(luauDiags[0].file, "src/calc.luau");
        assert.equal(luauDiags[0].line, 2);
        assert.equal(luauDiags[0].col, 19);
        assert.equal(luauDiags[0].severity, "error");
        assert.equal(luauDiags[0].code, "TypeError");
        assert.equal(luauDiags[0].source, "luau-analyze");
        assert.equal(luauDiags[1].severity, "error");
        assert.equal(luauDiags[1].code, "SyntaxError");
        assert.equal(luauDiags[2].severity, "warning");
        assert.equal(luauDiags[2].code, "LocalUnused");

        const luauPlain = "src/calc.luau:2:19-24: (W0) TypeError: Expected this to be 'number', but got 'string'\n";
        const plainDiags = parseCliDiagnostics("luau-analyze", luauPlain, "", root);
        assert.equal(plainDiags.length, 1);
        assert.equal(plainDiags[0].severity, "error");
        assert.equal(plainDiags[0].code, "TypeError");
        assert.equal(plainDiags[0].source, "luau-analyze");

        const luauGnu = "src/calc.luau:2.19-3.4: TypeError: Expected this to be 'number', but got 'string'\n";
        const gnuDiags = parseCliDiagnostics("luau-analyze", luauGnu, "", root);
        assert.equal(gnuDiags.length, 1);
        assert.equal(gnuDiags[0].line, 2);
        assert.equal(gnuDiags[0].col, 19);
        assert.equal(gnuDiags[0].endLine, 3);
        assert.equal(gnuDiags[0].source, "luau-analyze");
    });

    it("prefers 2026 native checkers (tsgo, ty, pyrefly, luau-analyze) ahead of slow legacy tools", () => {
        const fakeBin = join(tmpRoot, "priority-bin");
        const tsRepo = join(tmpRoot, "priority-ts");
        const pyRepo = join(tmpRoot, "priority-py");
        const luauRepo = join(tmpRoot, "priority-luau");
        const rbxRepo = join(tmpRoot, "priority-rbx");
        for (const d of [fakeBin, tsRepo, pyRepo, luauRepo, rbxRepo]) mkdirSync(d, { recursive: true });

        writeFileSync(join(tsRepo, "tsconfig.json"), "{}\n", "utf8");
        writeFileSync(join(pyRepo, "pyproject.toml"), '[project]\nname = "demo"\n', "utf8");
        writeFileSync(join(luauRepo, ".luaurc"), '{"languageMode":"strict"}\n', "utf8");
        writeFileSync(join(rbxRepo, "default.project.json"), '{"name":"game"}\n', "utf8");
        writeFileSync(join(rbxRepo, "globalTypes.d.luau"), "declare game: any\n", "utf8");

        makeExecutable(fakeBin, "tsgo", "exit 0");
        makeExecutable(fakeBin, "typescript-language-server", "exit 0");
        makeExecutable(fakeBin, "tsc", "exit 0");
        makeExecutable(fakeBin, "ty", "exit 0");
        makeExecutable(fakeBin, "pyrefly", "exit 0");
        makeExecutable(fakeBin, "pyright-langserver", "exit 0");
        makeExecutable(fakeBin, "pyright", "exit 0");
        makeExecutable(fakeBin, "luau-analyze", "exit 0");
        makeExecutable(fakeBin, "luau-lsp", "exit 0");

        process.env.PATH = fakeBin;
        clearBinaryCache();

        // TypeScript prefers tsgo over typescript-language-server and tsc
        const [tsTarget] = detectRepoLspTargets(tsRepo, { filePath: "src/app.ts" });
        assert.ok(tsTarget);
        assert.equal(tsTarget.lspCmd.command, "tsgo");
        assert.deepEqual(tsTarget.lspCmd.args, ["--lsp", "--stdio"]);
        assert.equal(tsTarget.cliCmd.command, "tsgo");
        assert.deepEqual(tsTarget.cliCmd.args, ["--noEmit", "--pretty", "false"]);
        assert.equal(tsTarget.isNativeFast, true);

        // jsconfig.json adds -p jsconfig.json for tsgo as well as tsc
        const jsRepo = join(tmpRoot, "priority-js");
        mkdirSync(jsRepo, { recursive: true });
        writeFileSync(join(jsRepo, "jsconfig.json"), "{}\n", "utf8");
        const [jsTarget] = detectRepoLspTargets(jsRepo, { filePath: "src/index.js" });
        assert.equal(jsTarget?.cliCmd?.command, "tsgo");
        assert.deepEqual(jsTarget?.cliCmd?.args, ["--noEmit", "--pretty", "false", "-p", "jsconfig.json"]);

        // ty.toml and pyrefly.toml are recognized Python config markers
        const tyOnlyRepo = join(tmpRoot, "ty-toml-repo");
        const pfOnlyRepo = join(tmpRoot, "pyrefly-toml-repo");
        mkdirSync(tyOnlyRepo, { recursive: true });
        mkdirSync(pfOnlyRepo, { recursive: true });
        writeFileSync(join(tyOnlyRepo, "ty.toml"), "[environment]\n", "utf8");
        writeFileSync(join(pfOnlyRepo, "pyrefly.toml"), "project-includes = ['**/*.py']\n", "utf8");
        assert.equal(detectRepoLspTargets(tyOnlyRepo, { filePath: "a.py" })[0]?.configFile, "ty.toml");
        assert.equal(detectRepoLspTargets(pfOnlyRepo, { filePath: "a.py" })[0]?.configFile, "pyrefly.toml");

        // Python prefers ty over pyrefly and pyright
        const [pyTarget1] = detectRepoLspTargets(pyRepo, { filePath: "app/main.py" });
        assert.ok(pyTarget1);
        assert.equal(pyTarget1.lspCmd.command, "ty");
        assert.deepEqual(pyTarget1.lspCmd.args, ["server"]);
        assert.equal(pyTarget1.cliCmd.command, "ty");
        assert.deepEqual(pyTarget1.cliCmd.args, ["check", "--output-format", "concise"]);
        assert.equal(pyTarget1.isNativeFast, true);

        // Remove ty -> Python falls through to pyrefly ahead of pyright
        rmSync(join(fakeBin, process.platform === "win32" ? "ty.cmd" : "ty"));
        clearBinaryCache();
        const [pyTarget2] = detectRepoLspTargets(pyRepo, { filePath: "app/main.py" });
        assert.ok(pyTarget2);
        assert.equal(pyTarget2.lspCmd.command, "pyrefly");
        assert.deepEqual(pyTarget2.lspCmd.args, ["lsp"]);
        assert.equal(pyTarget2.cliCmd.command, "pyrefly");
        assert.deepEqual(pyTarget2.cliCmd.args, ["check", "--output-format", "json"]);

        // Remove pyrefly -> Python falls back cleanly to pyright
        rmSync(join(fakeBin, process.platform === "win32" ? "pyrefly.cmd" : "pyrefly"));
        clearBinaryCache();
        const [pyTarget3] = detectRepoLspTargets(pyRepo, { filePath: "app/main.py" });
        assert.ok(pyTarget3);
        assert.equal(pyTarget3.lspCmd.command, "pyright-langserver");
        assert.equal(pyTarget3.cliCmd.command, "pyright");

        // Standalone Luau prefers luau-analyze CLI (WITHOUT --base-luaurc/--definitions) while keeping luau-lsp LSP
        const [luauTarget] = detectRepoLspTargets(luauRepo, { filePath: "src/main.luau" });
        assert.ok(luauTarget);
        assert.equal(luauTarget.lspCmd.command, "luau-lsp");
        assert.equal(luauTarget.cliCmd.command, "luau-analyze");
        assert.deepEqual(luauTarget.cliCmd.args, []);

        // Roblox Luau project with globalTypes prefers luau-lsp analyze (which accepts --definitions)
        const [rbxTarget] = detectRepoLspTargets(rbxRepo, { filePath: "src/main.luau" });
        assert.ok(rbxTarget);
        assert.equal(rbxTarget.cliCmd.command, "luau-lsp");
        assert.ok(rbxTarget.cliCmd.args.some((a) => a.startsWith("--definitions=")));

        // Shadow detector skips Roblox project for luau-analyze (no Roblox global defs)
        assert.equal(detectNativeShadowTarget(rbxRepo, "src/main.luau"), null);
        const luauShadow = detectNativeShadowTarget(luauRepo, "src/main.luau");
        assert.equal(luauShadow?.cliCmd?.command, "luau-analyze");
    });

    it("enforces 0ms overhead and 0 spawns when native checker binaries are absent from PATH", async () => {
        const emptyBin = join(tmpRoot, "empty-path-bin");
        const repo = join(tmpRoot, "absent-repo");
        mkdirSync(emptyBin, { recursive: true });
        mkdirSync(join(repo, "src"), { recursive: true });
        writeFileSync(join(repo, "tsconfig.json"), "{}\n", "utf8");
        writeFileSync(join(repo, "pyproject.toml"), '[project]\nname="demo"\n', "utf8");
        writeFileSync(join(repo, "src", "app.ts"), "export const x: number = 1;\n", "utf8");
        writeFileSync(join(repo, "src", "app.py"), "x: int = 1\n", "utf8");

        process.env.PATH = emptyBin;
        clearBinaryCache();

        // Prime negative cache once, then measure 100 repeated lookups
        assert.equal(detectNativeShadowTarget(repo, "src/app.ts"), null);
        assert.equal(detectNativeShadowTarget(repo, "src/app.py"), null);

        const pool = createLspPool({ maxServers: 1, idleMs: 5000 });
        const agyState = {};
        const t0 = performance.now();
        for (let i = 0; i < 100; i++) {
            const shadow = pool.scheduleShadowCheck(repo, "src/app.ts");
            assert.equal(shadow.scheduled, false);
            const adv = collectPostEditLspAdvisory({
                repoRoot: repo,
                absRoot: repo,
                rel: "src/app.ts",
                afterText: "export const x: number = 1;\n",
                touchedLines: [1],
                agyState,
                opts: { lspPool: pool },
            });
            assert.equal(adv, null);
        }
        const elapsedMs = performance.now() - t0;
        assert.ok(
            elapsedMs < 150,
            `expected near-0ms cached absent path over 100 calls, got ${elapsedMs.toFixed(2)}ms`,
        );
        assert.equal(agyState.pendingLspFiles?.length ?? 0, 0, "must not queue pendingLspFiles when no checker exists");
        assert.equal(pool.getStatus().activeCount, 0, "must not spawn any server when binaries are absent");
        await pool.shutdownAll();
    });

    it("runs non-blocking async shadow check (<250ms), filters delta errors on next turn, and enforces timeouts", async () => {
        const repo = join(tmpRoot, "shadow-repo");
        mkdirSync(join(repo, "app"), { recursive: true });
        writeFileSync(join(repo, "pyproject.toml"), '[project]\nname="demo"\n', "utf8");

        const mockTyScript = join(tmpRoot, "mock-ty.mjs");
        writeFileSync(
            mockTyScript,
            `
import { readFileSync } from "node:fs";
import { join } from "node:path";
const text = readFileSync(join(process.cwd(), "app/calc.py"), "utf8");
const lines = text.split(/\\r?\\n/);
const out = [];
for (let i = 0; i < lines.length; i++) {
    if (lines[i].includes("PRE_EXISTING_ERR")) {
        out.push(\`app/calc.py:\${i + 1}:5: error[unresolved-reference] Name 'old_missing' is not defined\`);
    }
    if (lines[i].includes("NEW_TYPE_BUG")) {
        out.push(\`app/calc.py:\${i + 1}:12: error[invalid-argument-type] Expected 'int', found 'str'\`);
    }
}
if (out.length) {
    process.stdout.write(out.join("\\n") + "\\n");
    process.exit(1);
}
process.exit(0);
`,
            "utf8",
        );

        const slowScript = join(tmpRoot, "mock-slow-ty.mjs");
        writeFileSync(slowScript, "setTimeout(() => { console.log('app/calc.py:1:1: error[late] late'); }, 1500);\n");

        const shadowSpec = [
            {
                id: "python",
                configMarkers: ["pyproject.toml"],
                extensions: [".py"],
                lspBinaries: [["nonexistent-ty-lsp-999", ["server"]]],
                cliFallbacks: [[process.execPath, [mockTyScript]]],
                shadowFast: true,
                checkVenvBin: false,
            },
        ];

        const pool = createLspPool({
            maxServers: 1,
            idleMs: 5000,
            specsOverride: shadowSpec,
            shadowCheckTimeoutMs: 240,
        });
        const agyState = {};

        try {
            // Baseline file has a pre-existing error far (>5 lines) from touched line + a newly introduced error on line 14
            const filler = Array.from({ length: 10 }, (_, i) => `k_${i}: int = ${i}`);
            const file1 = [
                "x = PRE_EXISTING_ERR",
                ...filler,
                "def add(a: int, b: int) -> int:",
                "    return a + b",
                "res = add(NEW_TYPE_BUG, 2)",
            ].join("\n");
            writeFileSync(join(repo, "app", "calc.py"), `${file1}\n`, "utf8");

            // Seed prior fingerprint for pre-existing error so delta filtering suppresses it
            const t0 = performance.now();
            const immediate = collectPostEditLspAdvisory({
                repoRoot: repo,
                absRoot: repo,
                rel: "app/calc.py",
                afterText: `${file1}\n`,
                touchedLines: [14],
                agyState,
                opts: { lspPool: pool },
            });
            const syncMs = performance.now() - t0;
            assert.equal(immediate, null, "shadow check must never block PostToolUse synchronously");
            assert.ok(syncMs < 50, `PostToolUse collect must return immediately, took ${syncMs.toFixed(2)}ms`);
            assert.equal(
                hasWarmPendingLspForFile(agyState, repo, "app/calc.py"),
                false,
                "shadow check must not trigger sync warm wait",
            );
            assert.equal(agyState.pendingLspFiles?.length, 1);
            assert.equal(agyState.pendingLspFiles[0].shadow, true);

            // Wait for background shadow check to complete, then drain on next turn
            await waitFor(() => pool.getCachedDiagnostics(repo, "app/calc.py").source === "shadow", 2000);
            const drained1 = drainPendingLspDiagnostics(agyState, { lspPool: pool });
            assert.equal(drained1.length, 1);
            assert.match(
                drained1[0],
                /invalid-argument-type/,
                "must surface newly introduced compiler error on touched line",
            );
            assert.doesNotMatch(
                drained1[0],
                /unresolved-reference/,
                "must NOT surface unrelated pre-existing error outside touched span",
            );
            assert.equal(agyState.pendingLspFiles.length, 0);

            // Edit #2 fixes the new error (pre-existing error remains) -> delta must be empty!
            const file2 = [
                "x = PRE_EXISTING_ERR",
                ...filler,
                "def add(a: int, b: int) -> int:",
                "    return a + b",
                "res = add(1, 2)",
            ].join("\n");
            writeFileSync(join(repo, "app", "calc.py"), `${file2}\n`, "utf8");
            collectPostEditLspAdvisory({
                repoRoot: repo,
                absRoot: repo,
                rel: "app/calc.py",
                afterText: `${file2}\n`,
                touchedLines: [14],
                agyState,
                opts: { lspPool: pool },
            });
            await waitFor(() => (pool.getCachedDiagnostics(repo, "app/calc.py").version ?? 0) >= 2, 2000);
            const drained2 = drainPendingLspDiagnostics(agyState, { lspPool: pool });
            assert.deepEqual(drained2, [], "pre-existing error already recorded in lastLspDiags must be filtered out");

            // Rapid consecutive edits supersede earlier shadow run cleanly and surface only the latest version
            writeFileSync(join(repo, "app", "calc.py"), `${file1}\n`, "utf8");
            const firstSched = pool.scheduleShadowCheck(repo, "app/calc.py");
            writeFileSync(join(repo, "app", "calc.py"), `${file2}\n`, "utf8");
            const secondSched = pool.scheduleShadowCheck(repo, "app/calc.py");
            assert.equal(firstSched.scheduled, true);
            assert.equal(secondSched.scheduled, true);
            assert.ok(secondSched.version > firstSched.version);
            await waitFor(
                () => (pool.getCachedDiagnostics(repo, "app/calc.py").version ?? 0) >= secondSched.version,
                2000,
            );
            const latestDiags = pool.getCachedDiagnostics(repo, "app/calc.py").diagnostics;
            assert.ok(
                latestDiags.every((d) => d.code !== "invalid-argument-type"),
                "superseded run must not overwrite latest clean file diagnostics",
            );

            // Slow checker timeout enforcement (<250ms budget kills slow binary and produces 0 false errors)
            const slowPool = createLspPool({
                maxServers: 1,
                idleMs: 5000,
                specsOverride: [
                    {
                        id: "python",
                        configMarkers: ["pyproject.toml"],
                        extensions: [".py"],
                        lspBinaries: [],
                        cliFallbacks: [[process.execPath, [slowScript]]],
                        shadowFast: true,
                    },
                ],
                shadowCheckTimeoutMs: 120,
            });
            const slowState = {};
            const sched = slowPool.scheduleShadowCheck(repo, "app/calc.py", { timeoutMs: 120 });
            assert.equal(sched.scheduled, true);
            await new Promise((r) => setTimeout(r, 260));
            assert.equal(
                slowPool.getCachedDiagnostics(repo, "app/calc.py").warm,
                false,
                "timed-out shadow check must not cache stale/late results",
            );
            assert.deepEqual(drainPendingLspDiagnostics(slowState, { lspPool: slowPool }), []);
            await slowPool.shutdownAll();
        } finally {
            await pool.shutdownAll();
        }
    });

    it("cancels in-flight shadow checks on warm LSP edit and refuses stale shadow diagnostics for warm-LSP pending edits", async () => {
        const repo = join(tmpRoot, "warm-lsp-shadow-race");
        mkdirSync(join(repo, "src"), { recursive: true });
        writeFileSync(join(repo, "tsconfig.json"), "{}\n", "utf8");
        writeFileSync(join(repo, "src", "app.ts"), "export const x: number = 'bad';\n", "utf8");

        const mockLspScript = join(tmpRoot, "mock-warm-lsp.mjs");
        writeFileSync(
            mockLspScript,
            `
const SEP = Buffer.from("\\r\\n\\r\\n", "ascii");
let buf = Buffer.alloc(0);
function send(msg) {
    const body = Buffer.from(JSON.stringify(msg), "utf8");
    process.stdout.write(Buffer.concat([Buffer.from(\`Content-Length: \${body.length}\\r\\n\\r\\n\`, "ascii"), body]));
}
function handle(msg) {
    if (msg.method === "initialize") {
        send({ jsonrpc: "2.0", id: msg.id, result: { capabilities: { textDocumentSync: 1 } } });
    } else if (msg.method === "textDocument/didOpen") {
        const td = msg.params.textDocument;
        send({
            jsonrpc: "2.0",
            method: "textDocument/publishDiagnostics",
            params: {
                uri: td.uri,
                version: td.version,
                diagnostics: td.text.includes("bad")
                    ? [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } }, severity: 1, code: "TS2322", message: "Edit 1 bug" }]
                    : [],
            },
        });
    } else if (msg.method === "textDocument/didChange") {
        const td = msg.params.textDocument;
        const text = msg.params.contentChanges?.[0]?.text ?? "";
        // Delay publishing Edit 2's clean diagnostics slightly so a late shadow check would race if uncancelled
        setTimeout(() => {
            send({
                jsonrpc: "2.0",
                method: "textDocument/publishDiagnostics",
                params: {
                    uri: td.uri,
                    version: td.version,
                    diagnostics: text.includes("bad")
                        ? [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } }, severity: 1, code: "TS2322", message: "Still bad" }]
                        : [],
                },
            });
        }, 120);
    } else if (msg.method === "shutdown") {
        send({ jsonrpc: "2.0", id: msg.id, result: null });
    } else if (msg.method === "exit") {
        process.exit(0);
    }
}
process.stdin.on("data", (chunk) => {
    buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
    while (buf.length) {
        const i = buf.indexOf(SEP);
        if (i < 0) return;
        const m = /content-length:\\s*(\\d+)/i.exec(buf.subarray(0, i).toString("ascii"));
        const start = i + SEP.length;
        if (!m) { buf = buf.subarray(start); continue; }
        const len = Number.parseInt(m[1], 10);
        if (buf.length < start + len) return;
        const body = buf.subarray(start, start + len);
        buf = buf.subarray(start + len);
        try { handle(JSON.parse(body.toString("utf8"))); } catch {}
    }
});
`,
            "utf8",
        );

        const delayedShadowScript = join(tmpRoot, "mock-delayed-tsgo.mjs");
        writeFileSync(
            delayedShadowScript,
            `setTimeout(() => {
    process.stdout.write("src/app.ts(1,1): error TS2322: Stale Edit 1 shadow bug\\n");
    process.exit(2);
}, 90);\n`,
            "utf8",
        );

        const racePool = createLspPool({
            maxServers: 1,
            idleMs: 5000,
            shadowCheckTimeoutMs: 240,
            specsOverride: [
                {
                    id: "typescript",
                    configMarkers: ["tsconfig.json"],
                    extensions: [".ts"],
                    lspBinaries: [[process.execPath, [mockLspScript]]],
                    cliFallbacks: [[process.execPath, [delayedShadowScript]]],
                    shadowFast: true,
                },
            ],
        });

        try {
            const agyState = {};
            // Edit 1 while LSP is cold -> boots LSP AND schedules delayed shadow run v1
            collectPostEditLspAdvisory({
                repoRoot: repo,
                absRoot: repo,
                rel: "src/app.ts",
                afterText: "export const x: number = 'bad';\n",
                touchedLines: [1],
                agyState,
                opts: { lspPool: racePool },
            });

            // Wait for LSP to warm up and publish Edit 1 diagnostics (before Edit 2)
            await waitFor(() => {
                const snap = racePool.getCachedDiagnostics(repo, "src/app.ts");
                return snap.warm && snap.source !== "shadow" && snap.version === 1;
            }, 2000);
            // Re-arm a fresh in-flight shadow check simulating Edit 1's still-running shadow check
            racePool.scheduleShadowCheck(repo, "src/app.ts", { timeoutMs: 240 });

            // Edit 2 fixes the bug while LSP is warm -> notifyFileChanged MUST cancel the in-flight shadow run & clear shadow cache
            writeFileSync(join(repo, "src", "app.ts"), "export const x: number = 42;\n", "utf8");
            collectPostEditLspAdvisory({
                repoRoot: repo,
                absRoot: repo,
                rel: "src/app.ts",
                afterText: "export const x: number = 42;\n",
                touchedLines: [1],
                agyState,
                opts: { lspPool: racePool },
            });
            assert.equal(agyState.pendingLspFiles[0]?.shadow, false);

            // Wait past the 90ms delayed shadow script timer; shadow must have been cancelled and never surfaced
            await new Promise((r) => setTimeout(r, 110));
            const drainedMid = drainPendingLspDiagnostics(agyState, { lspPool: racePool });
            assert.deepEqual(drainedMid, [], "stale Edit 1 shadow error must never surface for Edit 2");

            // Also verify defense-in-depth directly in lsp-delta.js: a pending warm-LSP edit refuses source:"shadow" snapshots
            const fakeRaceState = {
                pendingLspFiles: [
                    {
                        absRoot: repo,
                        rel: "src/app.ts",
                        touchedLines: [1],
                        afterTs: Date.now() - 20,
                        prevUpdatedAt: Date.now() - 50,
                        prevVersion: 1,
                        prevSeq: 1,
                        prevShadowSeq: 0,
                        targetVersion: 2,
                        shadowTargetVersion: null,
                        shadow: false,
                        warm: true,
                    },
                ],
            };
            const fakeShadowPool = {
                getCachedDiagnostics: () => ({
                    warm: true,
                    source: "shadow",
                    langId: "typescript",
                    diagnostics: [
                        {
                            file: "src/app.ts",
                            line: 1,
                            col: 1,
                            severity: "error",
                            code: "TS2322",
                            message: "Stale Edit 1 shadow bug",
                        },
                    ],
                    updatedAt: Date.now(),
                    version: 1,
                    seq: 1,
                }),
            };
            const drainedGuard = drainPendingLspDiagnostics(fakeRaceState, { lspPool: fakeShadowPool });
            assert.deepEqual(drainedGuard, [], "warm-LSP pending edit must reject shadow snapshots");
            assert.equal(
                fakeRaceState.pendingLspFiles.length,
                1,
                "pending entry must remain queued for the warm LSP publish",
            );
        } finally {
            await racePool.shutdownAll();
        }
    });

    it("parses real luau-analyze output when installed on host PATH", async (t) => {
        process.env.PATH = origPath;
        clearBinaryCache();
        const realBin = resolveBinary("luau-analyze");
        if (!realBin) {
            t.skip("luau-analyze not installed on host PATH");
            return;
        }
        const repo = join(tmpRoot, "real-luau-repo");
        mkdirSync(join(repo, "src"), { recursive: true });
        writeFileSync(join(repo, ".luaurc"), '{"languageMode":"strict"}\n', "utf8");
        writeFileSync(join(repo, "src", "bad.luau"), '--!strict\nlocal n: number = "oops"\nreturn n\n', "utf8");

        const pool = createLspPool({ maxServers: 1, idleMs: 5000 });
        try {
            const res = await pool.runDiagnostics(repo, { file: "src/bad.luau", preferLsp: false, timeoutMs: 5000 });
            assert.equal(res.ok, true);
            assert.equal(res.tool, "luau-analyze");
            assert.ok(
                res.diagnostics.some(
                    (d) => d.file === "src/bad.luau" && d.code === "TypeError" && d.severity === "error",
                ),
                `expected TypeError from real luau-analyze, got: ${JSON.stringify(res.diagnostics)}`,
            );
        } finally {
            await pool.shutdownAll();
        }
    });

    it("drains pendingLspFiles in handleAgyStop and handleHostStopHook (errors-only, 1-continuation cap, 0 FP on pre-existing)", () => {
        const repo = join(tmpRoot, "stop-drain-repo");
        mkdirSync(join(repo, "src"), { recursive: true });
        writeFileSync(join(repo, "src", "app.ts"), "export const x: number = 'bad';\n", "utf8");

        const mkFakePool = (diagnostics) => ({
            getCachedDiagnostics: () => ({
                warm: true,
                source: "shadow",
                tool: "tsgo",
                langId: "typescript",
                diagnostics,
                updatedAt: Date.now(),
                version: 1,
                seq: 1,
            }),
        });

        // 1. AGY Stop drains newly introduced error on touched line, continues once, and respects 1-continuation cap
        const agyStore = new Map();
        const agySid = "stop-lsp-agy";
        agyStore.set(agySid, {
            lastProcessedStep: 1,
            lastProcessedPrompt: "Fix type in app.ts",
            pendingLspFiles: [
                {
                    absRoot: repo,
                    rel: "src/app.ts",
                    touchedLines: [1],
                    afterTs: Date.now() - 10,
                    shadow: true,
                    shadowTargetVersion: 1,
                },
            ],
        });
        const errPool = mkFakePool([
            {
                file: "src/app.ts",
                line: 1,
                col: 14,
                severity: "error",
                code: "TS2322",
                message: "Type 'string' is not assignable to type 'number'",
            },
            {
                file: "src/app.ts",
                line: 2,
                col: 1,
                severity: "warning",
                code: "TS9999",
                message: "Minor warning only",
            },
            {
                file: "src/app.ts",
                line: 50,
                col: 1,
                severity: "error",
                code: "TS2304",
                message: "Pre-existing far away error",
            },
        ]);
        const stopInput = {
            conversationId: agySid,
            workspacePaths: [repo],
            cwd: repo,
            fullyIdle: true,
            terminationReason: "NO_TOOL_CALL",
            continuationActive: false,
            executionNum: 0,
        };
        const agyRes1 = JSON.parse(
            handleAgyStop(stopInput, { captureStdout: true, sessionStore: agyStore, lspPool: errPool }),
        );
        assert.equal(agyRes1.decision, "continue");
        assert.match(agyRes1.reason, /TS2322/);
        assert.doesNotMatch(agyRes1.reason, /TS9999/, "Stop must filter strictly to severity === 'error'");
        assert.doesNotMatch(agyRes1.reason, /TS2304/, "Stop must not emit pre-existing far-away errors");

        // Re-queueing another error in the SAME task must NOT trigger a second continuation (1-continuation cap!)
        agyStore.get(agySid).pendingLspFiles = [
            {
                absRoot: repo,
                rel: "src/app.ts",
                touchedLines: [1],
                afterTs: Date.now() - 5,
                shadow: true,
                shadowTargetVersion: 2,
            },
        ];
        const agyRes2 = JSON.parse(
            handleAgyStop(
                { ...stopInput, continuationActive: true, executionNum: 1 },
                {
                    captureStdout: true,
                    sessionStore: agyStore,
                    lspPool: mkFakePool([
                        {
                            file: "src/app.ts",
                            line: 1,
                            col: 1,
                            severity: "error",
                            code: "TS2322",
                            message: "Still broken",
                        },
                    ]),
                },
            ),
        );
        assert.equal(agyRes2.decision, "allow", "1-continuation-per-task cap must block repeat AGY stop continuation");

        // 2. Pre-existing error with NO touchedLines and NO baseline produces 0 FP on Stop
        const fpStore = new Map();
        fpStore.set("fp-agy", {
            lastProcessedStep: 2,
            lastProcessedPrompt: "Refactor",
            pendingLspFiles: [
                {
                    absRoot: repo,
                    rel: "src/app.ts",
                    touchedLines: null,
                    afterTs: Date.now() - 5,
                    shadow: true,
                    shadowTargetVersion: 1,
                },
            ],
        });
        const fpRes = JSON.parse(
            handleAgyStop(
                { ...stopInput, conversationId: "fp-agy" },
                { captureStdout: true, sessionStore: fpStore, lspPool: errPool },
            ),
        );
        assert.equal(fpRes.decision, "allow", "unbaselined file without touchedLines must produce 0 FP on Stop");

        // 3. Warnings-only never trigger Stop continuation
        const warnStore = new Map();
        warnStore.set("warn-agy", {
            lastProcessedStep: 3,
            lastProcessedPrompt: "Edit",
            pendingLspFiles: [
                {
                    absRoot: repo,
                    rel: "src/app.ts",
                    touchedLines: [1],
                    afterTs: Date.now() - 5,
                    shadow: true,
                    shadowTargetVersion: 1,
                },
            ],
        });
        const warnRes = JSON.parse(
            handleAgyStop(
                { ...stopInput, conversationId: "warn-agy" },
                {
                    captureStdout: true,
                    sessionStore: warnStore,
                    lspPool: mkFakePool([
                        {
                            file: "src/app.ts",
                            line: 1,
                            col: 1,
                            severity: "warning",
                            code: "TS9000",
                            message: "Warn only",
                        },
                    ]),
                },
            ),
        );
        assert.equal(warnRes.decision, "allow");

        // 4. handleHostStopHook (Claude/Codex) also drains pendingLspFiles and enforces 1-block cap
        const hostStore = new Map();
        hostStore.set("host-stop-1", {
            pendingLspFiles: [
                {
                    absRoot: repo,
                    rel: "src/app.ts",
                    touchedLines: [1],
                    afterTs: Date.now() - 5,
                    shadow: true,
                    shadowTargetVersion: 1,
                },
            ],
        });
        const hostInput = { session_id: "host-stop-1", prompt_id: "p-1", cwd: repo, stop_hook_active: false };
        const hostOut1 = handleHostStopHook(hostInput, {
            captureStdout: true,
            sessionStore: hostStore,
            lspPool: errPool,
        });
        assert.ok(hostOut1.trim(), "handleHostStopHook must block on newly introduced error");
        const hostParsed1 = JSON.parse(hostOut1);
        assert.equal(hostParsed1.decision, "block");
        assert.match(hostParsed1.reason, /TS2322/);

        hostStore.get("host-stop-1").pendingLspFiles = [
            {
                absRoot: repo,
                rel: "src/app.ts",
                touchedLines: [1],
                afterTs: Date.now() - 5,
                shadow: true,
                shadowTargetVersion: 2,
            },
        ];
        const hostOut2 = handleHostStopHook(
            { ...hostInput, stop_hook_active: true },
            { captureStdout: true, sessionStore: hostStore, lspPool: errPool },
        );
        assert.equal(hostOut2, "", "handleHostStopHook must respect 1-continuation cap when stop_hook_active=true");
    });

    it("never auto-boots heavyweight LSPs on PostToolUse hooks (autoStartFastOnly) while keeping warm didChange and on-demand start", async () => {
        const heavyBin = join(tmpRoot, "heavy-bin");
        const rsRepo = join(tmpRoot, "heavy-rs");
        const luauRepo = join(tmpRoot, "heavy-luau");
        const goRepo = join(tmpRoot, "heavy-go");
        const tsRepo = join(tmpRoot, "heavy-ts");
        const pyRepo = join(tmpRoot, "heavy-py");
        const spawnLog = join(tmpRoot, "heavy-spawns.log");
        for (const d of [heavyBin, rsRepo, luauRepo, goRepo, tsRepo, pyRepo]) mkdirSync(d, { recursive: true });

        writeFileSync(join(rsRepo, "Cargo.toml"), '[package]\nname="demo"\nversion="0.1.0"\n');
        writeFileSync(join(rsRepo, "lib.rs"), "pub fn f() -> i32 { 1 }\n");
        writeFileSync(join(luauRepo, ".luaurc"), '{"languageMode":"strict"}\n');
        writeFileSync(join(luauRepo, "main.luau"), "return 1\n");
        writeFileSync(join(goRepo, "go.mod"), "module demo\n");
        writeFileSync(join(goRepo, "main.go"), "package main\n");
        writeFileSync(join(tsRepo, "tsconfig.json"), "{}\n");
        writeFileSync(join(tsRepo, "app.ts"), "export const x = 1;\n");
        writeFileSync(join(pyRepo, "pyproject.toml"), '[project]\nname="demo"\n');
        writeFileSync(join(pyRepo, "app.py"), "x = 1\n");

        const logCmd = (name) => `echo "${name}" >> ${JSON.stringify(spawnLog)}; exit 0`;
        for (const heavy of [
            "rust-analyzer",
            "luau-lsp",
            "gopls",
            "typescript-language-server",
            "pyright-langserver",
        ]) {
            makeExecutable(heavyBin, heavy, logCmd(heavy));
        }

        const prevHome = process.env.HOME;
        process.env.HOME = join(tmpRoot, "empty-home-heavy");
        mkdirSync(process.env.HOME, { recursive: true });
        process.env.PATH = heavyBin;
        clearBinaryCache();

        const pool = createLspPool({ maxServers: 2, idleMs: 5000 });
        try {
            for (const [repo, rel, text] of [
                [rsRepo, "lib.rs", "pub fn f() -> i32 { 2 }\n"],
                [luauRepo, "main.luau", "return 2\n"],
                [goRepo, "main.go", "package main\n"],
                [tsRepo, "app.ts", "export const x = 2;\n"],
                [pyRepo, "app.py", "x = 2\n"],
            ]) {
                const res = pool.notifyFileChanged(repo, rel, text, { autoStartFastOnly: true });
                assert.equal(res.warm, false, `heavyweight LSP for ${rel} must not auto-boot on hooks`);
                assert.equal(res.queued, false, `heavyweight LSP for ${rel} must not queue cold boot on hooks`);
            }
            assert.equal(pool.getStatus().activeCount, 0, "0 heavyweight LSP servers should have been spawned");
            assert.equal(
                await new Promise((r) => setTimeout(() => r(existsSync(spawnLog)), 40)),
                false,
                "no heavyweight LSP binary should have been executed",
            );

            // Confirm warm heavyweight server STILL receives didChange when already started explicitly
            const mockWarmLsp = join(tmpRoot, "mock-heavy-warm.mjs");
            writeFileSync(
                mockWarmLsp,
                `
const SEP = Buffer.from("\\r\\n\\r\\n", "ascii");
let buf = Buffer.alloc(0);
function send(m){ const b = Buffer.from(JSON.stringify(m)); process.stdout.write(Buffer.concat([Buffer.from(\`Content-Length: \${b.length}\\r\\n\\r\\n\`), b])); }
process.stdin.on("data", (c) => {
    buf = buf.length ? Buffer.concat([buf, c]) : c;
    while (buf.length) {
        const i = buf.indexOf(SEP); if (i < 0) return;
        const m = /content-length:\\s*(\\d+)/i.exec(buf.subarray(0, i).toString("ascii"));
        const s = i + SEP.length; if (!m) { buf = buf.subarray(s); continue; }
        const len = Number.parseInt(m[1], 10); if (buf.length < s + len) return;
        const msg = JSON.parse(buf.subarray(s, s + len).toString("utf8")); buf = buf.subarray(s + len);
        if (msg.method === "initialize") send({ jsonrpc: "2.0", id: msg.id, result: { capabilities: { textDocumentSync: 1 } } });
        else if (msg.method === "shutdown") send({ jsonrpc: "2.0", id: msg.id, result: null });
        else if (msg.method === "exit") process.exit(0);
    }
});
`,
            );
            const warmPool = createLspPool({
                maxServers: 1,
                idleMs: 5000,
                specsOverride: [
                    {
                        id: "rust",
                        configMarkers: ["Cargo.toml"],
                        extensions: [".rs"],
                        lspBinaries: [[process.execPath, [mockWarmLsp]]],
                        shadowFast: false,
                    },
                ],
            });
            try {
                // Cold hook notify does NOT start it
                assert.equal(
                    warmPool.notifyFileChanged(rsRepo, "lib.rs", "fn a(){}", { autoStartFastOnly: true }).queued,
                    false,
                );
                assert.equal(warmPool.getStatus().activeCount, 0);
                // Explicit ensureWarmAsync (as used by `plexer diag` / `--lsp`) DOES start it
                const client = await warmPool.ensureWarmAsync(rsRepo, "lib.rs", { waitReady: true });
                assert.ok(client);
                // Once warm, hook notifyFileChanged({ autoStartFastOnly: true }) STILL pushes didChange!
                const push = warmPool.notifyFileChanged(rsRepo, "lib.rs", "fn b(){}", { autoStartFastOnly: true });
                assert.equal(push.warm, true);
                assert.equal(push.version, 1);
            } finally {
                await warmPool.shutdownAll();
            }
        } finally {
            await pool.shutdownAll();
            process.env.HOME = prevHome;
            process.env.PATH = origPath;
            clearBinaryCache();
        }
    });

    it("retains cross-file 1-hop importer errors from tsgo --noEmit with baseline diffing and 1500ms async shadow budget", async () => {
        const repo = join(tmpRoot, "tsgo-crossfile-repo");
        mkdirSync(join(repo, "src"), { recursive: true });
        writeFileSync(join(repo, "tsconfig.json"), "{}\n");
        writeFileSync(join(repo, "src", "api.ts"), "export function sum(a: number) { return a; }\n");
        writeFileSync(join(repo, "src", "caller.ts"), 'import { sum } from "./api";\nexport const v = sum(1);\n');
        writeFileSync(join(repo, "src", "other.ts"), "export const unrelated = 1;\n");

        const mockTsgoBin = join(tmpRoot, "mock-tsgo-bin");
        mkdirSync(mockTsgoBin, { recursive: true });
        const mockTsgoScript = join(tmpRoot, "mock-tsgo-cross.mjs");
        writeFileSync(
            mockTsgoScript,
            `
import { readFileSync } from "node:fs";
import { join } from "node:path";
const api = readFileSync(join(process.cwd(), "src/api.ts"), "utf8");
// Simulate realistic 320ms tsgo --noEmit runtime (exceeds old 240ms cap, well within new 1500ms budget)
setTimeout(() => {
    const out = [
        "src/caller.ts(1,1): error TS2304: Pre-existing caller error",
        "src/other.ts(1,1): error TS2304: Unrelated non-importer error",
    ];
    if (api.includes("b: number")) {
        out.push("src/caller.ts(2,18): error TS2554: Expected 2 arguments, but got 1.");
    }
    process.stdout.write(out.join("\\n") + "\\n");
    process.exit(2);
}, 320);
`,
        );
        makeExecutable(
            mockTsgoBin,
            "tsgo",
            `exec ${JSON.stringify(process.execPath)} ${JSON.stringify(mockTsgoScript)} "$@"`,
        );

        const prevHome = process.env.HOME;
        process.env.HOME = join(tmpRoot, "empty-home-tsgo");
        mkdirSync(process.env.HOME, { recursive: true });
        process.env.PATH = mockTsgoBin;
        clearBinaryCache();

        const pool = createLspPool({ maxServers: 1, idleMs: 5000 });
        try {
            // Direct runDiagnostics with relatedFiles retains 1-hop importer and drops unrelated file
            const direct = await pool.runDiagnostics(repo, {
                file: "src/api.ts",
                preferLsp: false,
                relatedFiles: ["src/caller.ts"],
            });
            assert.equal(direct.ok, true);
            assert.ok(direct.diagnostics.some((d) => d.file === "src/caller.ts" && d.code === "TS2304"));
            assert.ok(!direct.diagnostics.some((d) => d.file === "src/other.ts"));

            // Seed pre-existing baseline on caller.ts, then edit api.ts to break caller.ts:L2
            pool.seedShadowBaseline(repo, "src/caller.ts", [
                {
                    file: "src/caller.ts",
                    line: 1,
                    col: 1,
                    severity: "error",
                    code: "TS2304",
                    message: "Pre-existing caller error",
                },
            ]);
            const brokenApi = "export function sum(a: number, b: number) { return a + b; }\n";
            writeFileSync(join(repo, "src", "api.ts"), brokenApi);

            const fakeGraph = {
                _byId: new Map([
                    ["src/caller.ts", { id: "src/caller.ts", path: "src/caller.ts" }],
                    ["src/api.ts#sum", { id: "src/api.ts#sum", path: "src/api.ts" }],
                ]),
                _nodesByPath: new Map([["src/api.ts", [{ id: "src/api.ts#sum", path: "src/api.ts" }]]]),
                _inEdges: new Map([
                    [
                        "src/api.ts#sum",
                        [
                            {
                                source: "src/caller.ts",
                                target: "src/api.ts#sum",
                                relation: "calls",
                                sites: [{ line: 2 }],
                            },
                        ],
                    ],
                ]),
            };
            const agyState = {};
            const sched = pool.scheduleShadowCheck(repo, "src/api.ts", { relatedFiles: ["src/caller.ts"] });
            assert.equal(sched.scheduled, true);
            agyState.pendingLspFiles = [
                {
                    absRoot: repo,
                    rel: "src/api.ts",
                    touchedLines: [1],
                    relatedFiles: ["src/caller.ts"],
                    afterTs: Date.now() - 10,
                    shadow: true,
                    shadowTargetVersion: sched.version,
                },
            ];
            // Wait for 320ms tsgo shadow check (proving 1500ms budget does not kill it at 240ms!)
            await waitFor(() => pool.getCachedDiagnostics(repo, "src/api.ts").source === "shadow", 2500);
            const drained = drainPendingLspDiagnostics(agyState, { lspPool: pool });
            assert.equal(drained.length, 1);
            assert.match(drained[0], /src\/caller\.ts:2.*TS2554/, "must surface newly introduced 1-hop importer break");
            assert.doesNotMatch(drained[0], /TS2304/, "must suppress pre-existing baseline error in caller.ts");
            assert.ok(fakeGraph._byId.size > 0);

            // Unbaselined pre-existing error near an import/call line in unedited caller.ts MUST NOT trigger Stop FP
            const unbaselinedPool = {
                getCachedDiagnostics: () => ({
                    warm: true,
                    source: "shadow",
                    tool: "tsgo",
                    langId: "typescript",
                    diagnostics: [
                        {
                            file: "src/caller.ts",
                            line: 4,
                            col: 1,
                            severity: "error",
                            code: "TS2304",
                            message: "Pre-existing error near import line 1",
                        },
                    ],
                    relatedFiles: ["src/caller.ts"],
                    baselineFingerprints: null,
                    updatedAt: Date.now(),
                    version: 1,
                    seq: 1,
                }),
            };
            const unbaselinedPending = [
                {
                    absRoot: repo,
                    rel: "src/api.ts",
                    touchedLines: [10],
                    relatedFiles: ["src/caller.ts"],
                    afterTs: Date.now() - 10,
                    shadow: true,
                    shadowTargetVersion: 1,
                },
            ];
            const agyFpStore = new Map([
                [
                    "unbaselined-agy",
                    {
                        lastProcessedStep: 1,
                        lastProcessedPrompt: "Edit api.ts",
                        pendingLspFiles: [...unbaselinedPending],
                    },
                ],
            ]);
            const agyFpStop = JSON.parse(
                handleAgyStop(
                    {
                        conversationId: "unbaselined-agy",
                        workspacePaths: [repo],
                        cwd: repo,
                        fullyIdle: true,
                        terminationReason: "NO_TOOL_CALL",
                        continuationActive: false,
                        executionNum: 0,
                    },
                    { captureStdout: true, sessionStore: agyFpStore, lspPool: unbaselinedPool },
                ),
            );
            assert.equal(
                agyFpStop.decision,
                "allow",
                "unbaselined pre-existing error in unedited importer must NOT trigger AGY Stop continuation",
            );
            const hostFpStore = new Map([["unbaselined-host", { pendingLspFiles: [...unbaselinedPending] }]]);
            const hostFpStop = handleHostStopHook(
                { session_id: "unbaselined-host", prompt_id: "p1", cwd: repo, stop_hook_active: false },
                { captureStdout: true, sessionStore: hostFpStore, lspPool: unbaselinedPool },
            );
            assert.equal(
                hostFpStop,
                "",
                "unbaselined pre-existing error in unedited importer must NOT block handleHostStopHook",
            );
        } finally {
            await pool.shutdownAll();
            process.env.HOME = prevHome;
            process.env.PATH = origPath;
            clearBinaryCache();
        }
    });

    it("detects TS 7.0 native-Go tsc via ELF/Mach-O header, resolves trusted user tool dirs, and supports allowLocalCheckers config", () => {
        const prevHome = process.env.HOME;
        const prevXdg = process.env.XDG_CONFIG_HOME;
        const prevAllow = process.env.PLEXER_LSP_ALLOW_LOCAL_BIN;
        const fakeHome = join(tmpRoot, "user-home");
        const localBin = join(fakeHome, ".local", "bin");
        const bunBin = join(fakeHome, ".cache", ".bun", "bin");
        const rokitBin = join(fakeHome, ".rokit", "bin");
        const cargoBin = join(fakeHome, ".cargo", "bin");
        const emptyPathDir = join(tmpRoot, "empty-path-ts7");
        const tsRepo = join(tmpRoot, "ts7-repo");
        for (const d of [localBin, bunBin, rokitBin, cargoBin, emptyPathDir, tsRepo]) mkdirSync(d, { recursive: true });
        writeFileSync(join(tsRepo, "tsconfig.json"), "{}\n");

        try {
            process.env.HOME = fakeHome;
            process.env.XDG_CONFIG_HOME = join(fakeHome, ".config");
            delete process.env.PLEXER_LSP_ALLOW_LOCAL_BIN;
            process.env.PATH = emptyPathDir;

            // 1. Trusted user tool dirs (~/.local/bin, ~/.cache/.bun/bin, ~/.rokit/bin, ~/.cargo/bin) discovered even when missing from PATH
            const tyUser = makeExecutable(localBin, "ty", "exit 0");
            const tsgoUser = makeExecutable(bunBin, "tsgo", "exit 0");
            const luauUser = makeExecutable(rokitBin, "luau-analyze", "exit 0");
            const raUser = makeExecutable(cargoBin, "rust-analyzer", "exit 0");
            clearBinaryCache();
            assert.equal(resolveBinary("ty"), tyUser);
            assert.equal(resolveBinary("tsgo"), tsgoUser);
            assert.equal(resolveBinary("luau-analyze"), luauUser);
            assert.equal(resolveBinary("rust-analyzer"), raUser);

            // Remove tsgo so we can test JS tsc vs native-Go ELF/Mach-O tsc
            rmSync(tsgoUser);

            // 2. Legacy JS shebang `tsc` MUST NOT be classified as isNativeFast or shadow-eligible
            const tscJsPath = join(emptyPathDir, "tsc");
            writeFileSync(tscJsPath, "#!/usr/bin/env node\nconsole.log('js tsc');\n", "utf8");
            if (process.platform !== "win32") chmodSync(tscJsPath, 0o755);
            clearBinaryCache();
            const [jsTscTarget] = detectRepoLspTargets(tsRepo, { filePath: "src/a.ts" });
            assert.equal(jsTscTarget?.cliCmd?.command, "tsc");
            assert.equal(jsTscTarget?.lspCmd, null, "JS tsc must NOT be treated as --lsp server");
            assert.equal(jsTscTarget?.isNativeFast, false);
            assert.equal(detectNativeShadowTarget(tsRepo, "src/a.ts"), null);

            // 3. Native ELF binary `tsc` (TS 7.0 Go compiler) IS classified as isNativeFast + LSP + shadow-eligible
            const elfBytes = Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00]);
            writeFileSync(tscJsPath, elfBytes);
            if (process.platform !== "win32") chmodSync(tscJsPath, 0o755);
            clearBinaryCache();
            const [elfTscTarget] = detectRepoLspTargets(tsRepo, { filePath: "src/a.ts" });
            assert.equal(elfTscTarget?.cliCmd?.command, "tsc");
            assert.equal(elfTscTarget?.lspCmd?.command, "tsc");
            assert.deepEqual(elfTscTarget?.lspCmd?.args, ["--lsp", "--stdio"]);
            assert.equal(elfTscTarget?.isNativeFast, true);
            assert.equal(elfTscTarget?.isNativeFastLsp, true);
            assert.equal(detectNativeShadowTarget(tsRepo, "src/a.ts")?.cliCmd?.command, "tsc");

            // Mach-O 64-bit binary header also detected as native
            const machoBytes = Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 0x07, 0x00, 0x00, 0x01]);
            writeFileSync(tscJsPath, machoBytes);
            clearBinaryCache();
            assert.equal(detectRepoLspTargets(tsRepo, { filePath: "src/a.ts" })[0]?.isNativeFast, true);

            // 4. Opt-in allowLocalCheckers in repo middleware.json enables repo-local node_modules/.bin
            rmSync(tscJsPath);
            const localRepo = join(tmpRoot, "allow-local-cfg-repo");
            mkdirSync(join(localRepo, "node_modules", ".bin"), { recursive: true });
            mkdirSync(join(localRepo, "plexer", ".cache"), { recursive: true });
            writeFileSync(join(localRepo, "tsconfig.json"), "{}\n");
            const localTsgo = makeExecutable(join(localRepo, "node_modules", ".bin"), "tsgo", "exit 0");
            clearBinaryCache();
            assert.deepEqual(detectRepoLspTargets(localRepo, { filePath: "src/a.ts" }), [], "disabled by default");
            writeFileSync(
                join(localRepo, "plexer", ".cache", "middleware.json"),
                JSON.stringify({ allowLocalCheckers: true }),
            );
            clearBinaryCache();
            const [cfgTarget] = detectRepoLspTargets(localRepo, { filePath: "src/a.ts" });
            assert.equal(cfgTarget?.cliCmd?.bin, localTsgo);
            assert.equal(detectNativeShadowTarget(localRepo, "src/a.ts")?.cliCmd?.bin, localTsgo);
        } finally {
            process.env.HOME = prevHome;
            if (prevXdg === undefined) delete process.env.XDG_CONFIG_HOME;
            else process.env.XDG_CONFIG_HOME = prevXdg;
            if (prevAllow === undefined) delete process.env.PLEXER_LSP_ALLOW_LOCAL_BIN;
            else process.env.PLEXER_LSP_ALLOW_LOCAL_BIN = prevAllow;
            process.env.PATH = origPath;
            clearBinaryCache();
        }
    });
});
