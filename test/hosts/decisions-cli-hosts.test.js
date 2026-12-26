import '../helpers/surface-helpers.js';
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { runCli } from "../../src/cli/cli-main.js";
import { loadGraphCached } from "../../src/context/graph-store.js";
import { contextDirFor } from "../../src/context/node-file.js";
import { buildGraph } from "../../src/index.js";
import { checkFileAstSlop } from "../../src/health/ast-slop.js";
import { warmGrammars } from "../../src/graph/grammars.js";
import { runHealthCli } from "../../src/health/cli.js";
import { formatHealthSarif } from "../../src/health/format.js";
import { importHealthReview } from "../../src/health/review.js";
import { runHostsInit } from "../../src/hosts/init.js";
import { BIN_LAUNCH, mcpTargets } from "../../src/hosts/mcp-config.js";
import { planInit, selectedWrites, shouldSkipAntigravityAgentsMd } from "../../src/hosts/plan.js";
import { runGlobalSetup } from "../../src/hosts/setup.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, "..", "..");
const BIN_PLEXER = join(REPO_ROOT, "bin", "plexer.js");
const HOOK_RUNNER = join(REPO_ROOT, "bin", "plexer-hook-run.sh");

function makeTempDir(prefix) {
    return mkdtempSync(join(tmpdir(), prefix));
}

function makeIo(stdin = undefined) {
    let out = "";
    let err = "";
    return {
        stdin,
        stdout: { write(chunk) { out += String(chunk); } },
        stderr: { write(chunk) { err += String(chunk); } },
        getOut() { return out; },
        getErr() { return err; },
    };
}

function gitRun(cwd, args) {
    return execFileSync("git", args, {
        cwd,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
    });
}

function initGitRepo(dir) {
    gitRun(dir, ["init"]);
    gitRun(dir, ["config", "user.email", "test@example.com"]);
    gitRun(dir, ["config", "user.name", "Test User"]);
}

async function captureRunCli(args, cwd) {
    let stdout = "";
    let stderr = "";
    let exitCode = 0;
    try {
        await runCli(["node", "plexer", ...args], {
            isCaptured: true,
            cwd,
            writeOut: (s) => { stdout += String(s); },
            writeErr: (s) => { stderr += String(s); },
            exit: (code = 0) => {
                const err = new Error(`EXIT:${code}`);
                err.exitCode = Number(code) || 0;
                throw err;
            },
        });
    } catch (err) {
        if (err && typeof err.exitCode === "number") exitCode = err.exitCode;
        else throw err;
    }
    return { exitCode, stdout, stderr };
}

describe("Approved decisions Q5, Q6, Q7, Q14, Q18b, Q20", () => {
    it("Q5: local CLI `review --import <file>` reads external files while `importHealthReview` keeps repo-root jail", async () => {
        const repo = makeTempDir("plexer-q5-repo-");
        const extDir = makeTempDir("plexer-q5-ext-");
        try {
            mkdirSync(join(repo, "src"), { recursive: true });
            writeFileSync(
                join(repo, "src", "calc.js"),
                [
                    "export function add(a, b) {",
                    "    return a + b;",
                    "}",
                    "",
                ].join("\n"),
                "utf8",
            );
            await buildGraph(repo, { force: true });
            const contextDir = contextDirFor(repo);
            const graph = loadGraphCached(contextDir);

            const reviewPayload = {
                findings: [
                    {
                        lens: "contracts",
                        severity: "medium",
                        file: "src/calc.js",
                        line: 1,
                        endLine: 3,
                        symbol: "add",
                        message: "Missing finite number validation for add inputs.",
                    },
                ],
            };
            const externalFile = join(extDir, "scratch-review.json");
            writeFileSync(externalFile, JSON.stringify(reviewPayload, null, 2), "utf8");

            // Programmatic / MCP path must remain jailed to repoRoot
            const jailed = importHealthReview(repo, contextDir, graph, externalFile);
            assert.equal(jailed.ok, false, "importHealthReview must reject external file paths outside repoRoot");
            assert.match(jailed.error, /outside repository root|not found/i);

            // Local CLI --import <externalFile> reads directly from disk and passes JSON payload cleanly
            const ioOk = makeIo();
            const codeOk = await runHealthCli(["review", "--import", externalFile, "--format", "json"], {
                repoRoot: repo,
                cwd: repo,
                stdout: ioOk.stdout,
                stderr: ioOk.stderr,
            });
            assert.equal(codeOk, 0, ioOk.getErr() || ioOk.getOut());
            const parsedOk = JSON.parse(ioOk.getOut());
            assert.equal(parsedOk.ok, true);
            assert.equal(parsedOk.acceptedCount, 1);
            assert.equal(parsedOk.findings[0].symbol, "add");

            // Missing external file returns exit 1 with clear error message (text and JSON)
            const missingFile = join(extDir, "does-not-exist.json");
            const ioMissingText = makeIo();
            const codeMissingText = await runHealthCli(["review", "--import", missingFile], {
                repoRoot: repo,
                cwd: repo,
                stdout: ioMissingText.stdout,
                stderr: ioMissingText.stderr,
            });
            assert.equal(codeMissingText, 1);
            assert.match(ioMissingText.getErr(), /Review file not found/i);

            const ioMissingJson = makeIo();
            const codeMissingJson = await runHealthCli(["review", "--import", missingFile, "--format", "json"], {
                repoRoot: repo,
                cwd: repo,
                stdout: ioMissingJson.stdout,
                stderr: ioMissingJson.stderr,
            });
            assert.equal(codeMissingJson, 1);
            const parsedMissing = JSON.parse(ioMissingJson.getOut());
            assert.equal(parsedMissing.ok, false);
            assert.match(parsedMissing.error, /Review file not found/i);
        } finally {
            rmSync(repo, { recursive: true, force: true });
            rmSync(extDir, { recursive: true, force: true });
        }
    });

    it("Q6: SARIF `informationUri` is derived from package.json and never references google/plexer", () => {
        const sarifText = formatHealthSarif({
            findings: [
                {
                    rule: "debug_log",
                    category: "slop_correctness",
                    severity: "medium",
                    file: "src/app.js",
                    line: 2,
                    endLine: 2,
                    message: "Stray debug log",
                },
            ],
            score: { objective: 96, waivedCount: 0 },
        });
        assert.equal(sarifText.includes("github.com/google/plexer"), false);
        const sarif = JSON.parse(sarifText);
        assert.equal(
            sarif.runs[0].tool.driver.informationUri,
            "https://github.com/infinit-works/plexer",
        );
    });

    it("Q7: `debug_log` applies CLI_OUTPUT_PATH_RE parity in fastGuard while always flagging `debugger`", async () => {
        await warmGrammars(["src/cli/tool.js", "bin/run.js", "src/core/service.js", "test/unit.test.js"]);

        const consoleOnly = [
            "export function run() {",
            '    console.log("hello cli");',
            "}",
            "",
        ].join("\n");

        // CLI & bin paths exempt console.log in BOTH full and fastGuard modes
        for (const p of ["src/cli/tool.js", "bin/run.js"]) {
            const full = checkFileAstSlop(p, consoleOnly, { fastGuard: false });
            const fast = checkFileAstSlop(p, consoleOnly, { fastGuard: true, touchedLines: new Set([1, 2, 3]) });
            assert.equal(full.some((f) => f.rule === "debug_log"), false, `full scan must exempt console.log in ${p}`);
            assert.equal(fast.some((f) => f.rule === "debug_log"), false, `fastGuard must exempt console.log in ${p}`);
        }

        // Production non-CLI path flags console.log in BOTH full and fastGuard modes
        const prodFull = checkFileAstSlop("src/core/service.js", consoleOnly, { fastGuard: false });
        const prodFast = checkFileAstSlop("src/core/service.js", consoleOnly, { fastGuard: true, touchedLines: new Set([2]) });
        assert.equal(prodFull.some((f) => f.rule === "debug_log"), true);
        assert.equal(prodFast.some((f) => f.rule === "debug_log"), true);

        // `debugger` is ALWAYS flagged regardless of CLI/bin/test path in both full and fastGuard modes
        const withDebugger = [
            "export function inspect() {",
            "    debugger;",
            "}",
            "",
        ].join("\n");
        for (const p of ["src/cli/tool.js", "bin/run.js", "test/unit.test.js", "src/core/service.js"]) {
            const full = checkFileAstSlop(p, withDebugger, { fastGuard: false });
            const fast = checkFileAstSlop(p, withDebugger, { fastGuard: true, touchedLines: new Set([2]) });
            assert.ok(
                full.some((f) => f.rule === "debug_log" && f.symbol === "debugger" && f.severity === "high"),
                `full scan must flag debugger in ${p}`,
            );
            assert.ok(
                fast.some((f) => f.rule === "debug_log" && f.symbol === "debugger" && f.severity === "high"),
                `fastGuard must flag debugger in ${p}`,
            );
        }
    });

    it("Q14: `plexer blast --diff` reports pre-refresh callers for deleted files in both JSON and text output", async () => {
        const makeRepoWithCaller = async () => {
            const repo = makeTempDir("plexer-q14-blast-");
            initGitRepo(repo);
            mkdirSync(join(repo, "src"), { recursive: true });
            writeFileSync(
                join(repo, "src", "helper.js"),
                [
                    "export function computeTotal(items) {",
                    "    return items.reduce((sum, x) => sum + x, 0);",
                    "}",
                    "",
                ].join("\n"),
                "utf8",
            );
            writeFileSync(
                join(repo, "src", "app.js"),
                [
                    'import { computeTotal } from "./helper.js";',
                    "export function runInvoice(items) {",
                    "    return computeTotal(items);",
                    "}",
                    "",
                ].join("\n"),
                "utf8",
            );
            gitRun(repo, ["add", "."]);
            gitRun(repo, ["commit", "-m", "initial"]);
            await buildGraph(repo, { force: true });
            return repo;
        };

        // 1. JSON output with auto-refresh enabled (ensureFreshGraph prunes deleted file from SQLite)
        const repoJson = await makeRepoWithCaller();
        try {
            rmSync(join(repoJson, "src", "helper.js"));
            const res = await captureRunCli(["blast", "--diff", "--json"], repoJson);
            assert.equal(res.exitCode, 0, res.stderr);
            const payload = JSON.parse(res.stdout);
            const deletedEntry = payload.files.find((f) => f.file === "src/helper.js");
            assert.ok(deletedEntry, `expected src/helper.js in blast --diff --json output: ${res.stdout}`);
            assert.equal(deletedEntry.deleted, true);
            assert.equal(deletedEntry.status, "deleted");
            assert.ok(
                deletedEntry.callers.some((c) => c.file === "src/app.js"),
                `expected src/app.js caller for deleted src/helper.js, got: ${JSON.stringify(deletedEntry.callers)}`,
            );
        } finally {
            rmSync(repoJson, { recursive: true, force: true });
        }

        // 2. Text output with staged `git rm` and auto-refresh enabled
        const repoText = await makeRepoWithCaller();
        try {
            gitRun(repoText, ["rm", "src/helper.js"]);
            const res = await captureRunCli(["blast", "--diff"], repoText);
            assert.equal(res.exitCode, 0, res.stderr);
            assert.match(res.stdout, /src\/helper\.js \[deleted\]/);
            assert.match(res.stdout, /src\/app\.js/);
            assert.equal(res.stdout.includes("No changed files"), false);
        } finally {
            rmSync(repoText, { recursive: true, force: true });
        }
    });

    it("Q18b: `bin/plexer-hook-run.sh` removes implicit XDG agent-node probe, honors AGENT_HOOK_NODE, and fails open on 126/127", { skip: process.platform === 'win32' && 'POSIX only' }, () => {


        const scriptText = readFileSync(HOOK_RUNNER, "utf8");
        assert.equal(scriptText.includes("agent-node"), false, "plexer-hook-run.sh must not probe XDG agent-node");
        assert.equal(scriptText.includes("used_agent_node"), false, "plexer-hook-run.sh must not retain used_agent_node");

        const tmp = makeTempDir("plexer-q18b-");
        try {
            const markerScript = join(tmp, "marker.cjs");
            writeFileSync(markerScript, 'process.stdout.write(JSON.stringify({ ok: true, from: "path-node" }) + "\\n");\n', "utf8");

            // Poison XDG_DATA_HOME/agent-node/current/bin/node — must be completely ignored!
            const fakeXdg = join(tmp, "xdg");
            const poisonedDir = join(fakeXdg, "agent-node", "current", "bin");
            mkdirSync(poisonedDir, { recursive: true });
            const poisonedNode = join(poisonedDir, "node");
            writeFileSync(poisonedNode, '#!/bin/sh\necho \'{"from":"poisoned-xdg"}\'\nexit 0\n', "utf8");
            chmodSync(poisonedNode, 0o755);

            const baseEnv = {
                ...process.env,
                XDG_DATA_HOME: fakeXdg,
                PATH: `${dirname(process.execPath)}:${process.env.PATH || "/usr/bin:/bin"}`,
            };
            delete baseEnv.AGENT_HOOK_NODE;
            delete baseEnv.PLEXER_DISABLED;
            delete baseEnv.PLEXER_DISABLE_HOOKS;

            const pathRes = spawnSync("sh", [HOOK_RUNNER, markerScript, "agy-post-tool"], {
                encoding: "utf8",
                env: baseEnv,
            });
            assert.equal(pathRes.status, 0, pathRes.stderr);
            assert.deepEqual(JSON.parse(pathRes.stdout), { ok: true, from: "path-node" });

            // Explicit AGENT_HOOK_NODE override IS honored
            const customWrapper = join(tmp, "custom-node.sh");
            writeFileSync(customWrapper, `#!/bin/sh\necho '{"from":"explicit-override"}'\n`, "utf8");
            chmodSync(customWrapper, 0o755);

            const overrideRes = spawnSync("sh", [HOOK_RUNNER, markerScript, "agy-post-tool"], {
                encoding: "utf8",
                env: { ...baseEnv, AGENT_HOOK_NODE: customWrapper },
            });
            assert.equal(overrideRes.status, 0, overrideRes.stderr);
            assert.deepEqual(JSON.parse(overrideRes.stdout), { from: "explicit-override" });

            // Missing node binary fails open with exit 0 and event-appropriate JSON
            const failOpenAgy = spawnSync("sh", [HOOK_RUNNER, markerScript, "agy-pre-tool"], {
                encoding: "utf8",
                env: { ...baseEnv, AGENT_HOOK_NODE: join(tmp, "missing-node-bin") },
            });
            assert.equal(failOpenAgy.status, 0);
            assert.deepEqual(JSON.parse(failOpenAgy.stdout), { decision: "allow" });

            const failOpenOther = spawnSync("sh", [HOOK_RUNNER, markerScript, "agy-post-tool"], {
                encoding: "utf8",
                env: { ...baseEnv, AGENT_HOOK_NODE: join(tmp, "missing-node-bin") },
            });
            assert.equal(failOpenOther.status, 0);
            assert.deepEqual(JSON.parse(failOpenOther.stdout), {});
        } finally {
            rmSync(tmp, { recursive: true, force: true });
        }
    });

    it("Q20: unifies BIN_LAUNCH, honors PLEXER_DISABLED in `bin/plexer.js _hook`, and aligns planInit with runHostsInit", () => {
        // 1. Canonical BIN_LAUNCH shared by mcp-config.js and setup.js
        assert.deepEqual(BIN_LAUNCH, { command: "plexer", args: ["mcp", "--code-mode"] });
        const setupSrc = readFileSync(join(REPO_ROOT, "src", "hosts", "setup.js"), "utf8");
        assert.match(setupSrc, /from '\.\/mcp-config\.js'/);
        assert.equal(setupSrc.includes("../util/config-write.js"), false, "setup.js must import BIN_LAUNCH from ./mcp-config.js");

        const setupHome = makeTempDir("plexer-q20-setup-");
        try {
            mkdirSync(join(setupHome, ".gemini"), { recursive: true });
            writeFileSync(join(setupHome, ".gemini", "settings.json"), "{}\n", "utf8");
            runGlobalSetup({ home: setupHome, bin: false, skills: false, hooks: false, mcp: true, agents: ["gemini"] });
            const geminiCfg = JSON.parse(readFileSync(join(setupHome, ".gemini", "settings.json"), "utf8"));
            const expectedEntry = mcpTargets(REPO_ROOT, ["gemini"], { home: setupHome })[0].entry;
            assert.deepEqual(geminiCfg.mcpServers.plexer, BIN_LAUNCH);
            assert.deepEqual(geminiCfg.mcpServers.plexer, expectedEntry);
        } finally {
            rmSync(setupHome, { recursive: true, force: true });
        }

        // 2. PLEXER_DISABLED=1 and PLEXER_DISABLE_HOOKS=1 in `bin/plexer.js _hook`
        const cleanEnv = { ...process.env };
        delete cleanEnv.PLEXER_DISABLED;
        delete cleanEnv.PLEXER_DISABLE_HOOKS;

        for (const [envKey, event, expected] of [
            ["PLEXER_DISABLED", "agy-pre-tool", { decision: "allow" }],
            ["PLEXER_DISABLED", "agy-stop", { decision: "allow" }],
            ["PLEXER_DISABLED", "agy-post-cascade-response", { decision: "allow" }],
            ["PLEXER_DISABLED", "agy-post-tool", {}],
            ["PLEXER_DISABLE_HOOKS", "agy-pre-tool", { decision: "allow" }],
            ["PLEXER_DISABLE_HOOKS", "pre-tool", {}],
        ]) {
            const r = spawnSync(process.execPath, [BIN_PLEXER, "_hook", event], {
                input: "not-even-valid-json",
                encoding: "utf8",
                env: { ...cleanEnv, [envKey]: "1" },
            });
            assert.equal(r.status, 0, `${envKey}=1 for ${event}: ${r.stderr}`);
            assert.deepEqual(JSON.parse(r.stdout), expected);
        }

        // 3. planInit / selectedWrites parity with runHostsInit (Antigravity AGENTS.md skip & flags)
        const repo = makeTempDir("plexer-q20-repo-");
        const fakeHome = makeTempDir("plexer-q20-home-");
        try {
            mkdirSync(join(fakeHome, ".gemini", "config"), { recursive: true });
            const agentsMdPath = join(repo, "AGENTS.md");

            assert.equal(shouldSkipAntigravityAgentsMd(["antigravity"], {}), true);
            assert.equal(shouldSkipAntigravityAgentsMd(["antigravity"], { global: false }), false);
            assert.equal(shouldSkipAntigravityAgentsMd(["antigravity"], { hooks: false }), false);
            assert.equal(shouldSkipAntigravityAgentsMd(["antigravity", "agents"], {}), false);

            // Solo Antigravity with default flags: planInit + selectedWrites omit AGENTS.md and match runHostsInit
            const directPlan = planInit(repo, { home: fakeHome, ids: ["antigravity"] });
            assert.equal(
                directPlan[0].writes.some((w) => w.path === agentsMdPath),
                false,
                "planInit(..., { ids: ['antigravity'] }) must omit AGENTS.md when global plugin covers it",
            );
            assert.equal(
                directPlan[0].writes.some((w) => w.id === "antigravity-plugin"),
                true,
                "planInit(..., { ids: ['antigravity'] }) must include antigravity-plugin",
            );

            const fullPlan = planInit(repo, { home: fakeHome });
            const dryRunDefault = selectedWrites(fullPlan, ["antigravity"], { global: true, hooks: true });
            assert.equal(dryRunDefault.some((w) => w.path === agentsMdPath), false);
            assert.equal(dryRunDefault.some((w) => w.id === "antigravity-plugin"), true);
            assert.equal(dryRunDefault.some((w) => w.id === "antigravity-skill"), false);

            const actualDefault = runHostsInit(repo, { home: fakeHome, agents: ["antigravity"] });
            assert.equal(actualDefault.written.length, 0, "runHostsInit must skip repo AGENTS.md for solo antigravity");
            assert.equal(existsSync(agentsMdPath), false);
            assert.ok(actualDefault.hooks.some((h) => h.id === "antigravity-plugin"));

            // With hooks: false -> AGENTS.md IS planned & written, antigravity-plugin is omitted
            const dryRunNoHooks = selectedWrites(fullPlan, ["antigravity"], { global: true, hooks: false });
            assert.equal(dryRunNoHooks.some((w) => w.path === agentsMdPath), true);
            assert.equal(dryRunNoHooks.some((w) => w.id === "antigravity-plugin"), false);
            assert.equal(dryRunNoHooks.some((w) => w.id === "antigravity-skill"), true);

            // With global: false -> AGENTS.md IS planned & written, global targets omitted
            const dryRunNoGlobal = selectedWrites(fullPlan, ["antigravity"], { global: false });
            assert.equal(dryRunNoGlobal.some((w) => w.path === agentsMdPath), true);
            assert.equal(dryRunNoGlobal.some((w) => w.scope === "global"), false);

            // Combined antigravity + agents -> AGENTS.md appears exactly once
            const dryRunBoth = selectedWrites(fullPlan, ["antigravity", "agents"], { global: true, hooks: true });
            assert.equal(dryRunBoth.filter((w) => w.path === agentsMdPath).length, 1);

            const actualNoGlobal = runHostsInit(repo, { home: fakeHome, agents: ["antigravity"], global: false });
            assert.equal(actualNoGlobal.written.length, 1);
            assert.equal(actualNoGlobal.written[0].path, agentsMdPath);
            assert.equal(existsSync(agentsMdPath), true);
        } finally {
            rmSync(repo, { recursive: true, force: true });
            rmSync(fakeHome, { recursive: true, force: true });
        }
    });
});
