import '../helpers/surface-helpers.js';
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { extractExportedSymbols } from "../../src/blast/oracle/exports.js";
import { recheckRuntimeArtifactDrift } from "../../src/blast/oracle/recheck.js";
import { adaptiveBatchMaxBytes, BATCH_MAX_BYTES, BATCH_READ_MAX_BYTES } from "../../src/cli/batch.js";
import { runCli } from "../../src/cli/cli-main.js";
import { buildGraph } from "../../src/graph/build.js";
import { resolveHostSessionId } from "../../src/hooks/agy-context.js";
import { rememberRuntimeDriftChecks, verifyContractChecks } from "../../src/hooks/engine/contract-checks.js";
import { codexHooksFeatureSection, installCodexHooks } from "../../src/hosts/codex-hooks.js";
import { verifySetup } from "../../src/hosts/verify.js";
import { runRetract } from "../../src/hosts/retract.js";
import { closeSqliteStores } from "../../src/storage/sqlite-store.js";

function withTmp(prefix, fn) {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    return Promise.resolve()
        .then(() => fn(dir))
        .finally(() => {
            closeSqliteStores();
            rmSync(dir, { recursive: true, force: true });
        });
}

async function runCapturedCli(argv, cwd, extraIo = {}) {
    let stdout = "", stderr = "", code = 0;
    await runCli(["node", "plexer", ...argv], {
        cwd,
        writeOut: (s) => { stdout += String(s); },
        writeErr: (s) => { stderr += String(s); },
        exit: (c) => { code = Number(c) || 0; },
        ...extraIo,
    });
    return { stdout, stderr, code };
}

describe("Codex high-tier + Antigravity session optimizations", () => {
    it("codexHooksFeatureSection and installCodexHooks enable [features] codex_hooks = true and retract preserves config.toml", async () => {
        await withTmp("plexer-codex-feat-", async (home) => {
            const codexDir = join(home, ".codex");
            mkdirSync(codexDir, { recursive: true });
            const cfgPath = join(codexDir, "config.toml");
            writeFileSync(cfgPath, 'model = "gpt-6.3-codex-tier"\n\n[features]\ncodex_hooks = false # user comment\nother_flag = true\n', "utf8");

            assert.equal(codexHooksFeatureSection(readFileSync(cfgPath, "utf8")).status, "disabled");
            const installed = installCodexHooks(home);
            assert.ok(installed.some((r) => r.id === "codex-hooks-feature" && r.action === "updated"));

            const after = readFileSync(cfgPath, "utf8");
            assert.match(after, /codex_hooks = true # user comment/);
            assert.match(after, /other_flag = true/);
            assert.equal(codexHooksFeatureSection(after).status, "configured");

            // Idempotent second install
            const again = installCodexHooks(home);
            assert.ok(again.some((r) => r.id === "codex-hooks-feature" && r.action === "unchanged"));

            // verifySetup recognizes codex-hooks-feature as configured
            const v = verifySetup({ home, agents: ["agents"], skills: false, mcp: false });
            const featComp = v.components.find((c) => c.id === "codex-hooks-feature");
            assert.equal(featComp?.status, "configured");

            // Retract must NOT delete config.toml
            const repo = join(home, "repo");
            mkdirSync(repo, { recursive: true });
            runRetract(repo, { home, yes: true, global: true });
            assert.equal(existsSync(cfgPath), true);
            assert.match(readFileSync(cfgPath, "utf8"), /other_flag = true/);
        });
    });

    it("adaptiveBatchMaxBytes scales for explicit read spans and plexer batch delivers >10KB reads without truncation + dedups repeats", async () => {
        assert.equal(adaptiveBatchMaxBytes([["grep", "foo"], ["map"]]), BATCH_MAX_BYTES);
        assert.equal(adaptiveBatchMaxBytes([["read", "a.js:L1-L50"]]), 11200);
        assert.equal(adaptiveBatchMaxBytes([["read", "a.js:L1-L50"], ["read", "b.js:L1-L50"]]), 13600);
        assert.equal(adaptiveBatchMaxBytes([["read", "a.js:L1-L50", "b.js:L1-L50", "c.js:L1-L50"]]), BATCH_READ_MAX_BYTES);
        assert.equal(adaptiveBatchMaxBytes([["read", "a.js:L1-L50", "b.js:L1-L50", "c.js:L1-L50"]], { antigravityPipeCap: true }), BATCH_MAX_BYTES);

        await withTmp("plexer-adaptive-batch-", async (repo) => {
            mkdirSync(join(repo, "src"), { recursive: true });
            for (const f of ["a.js", "b.js", "c.js"]) {
                const body = Array.from({ length: 65 }, (_, i) => `export const ${f[0]}_${i + 1} = "${"x".repeat(42)}_${i + 1}";`).join("\n") + "\n";
                writeFileSync(join(repo, "src", f), body, "utf8");
            }
            await buildGraph(repo, { force: true });

            const sessionCache = new Map([["s1", { seenSpans: {} }]]);
            sessionCache._deferDiskWrite = true;
            const res1 = await runCapturedCli(
                ["batch", "read src/a.js:L1-L65", "read src/b.js:L1-L65", "read src/c.js:L1-L65"],
                repo,
                { sessionId: "s1", sessionCache },
            );
            assert.equal(res1.code, 0);
            assert.ok(Buffer.byteLength(res1.stdout, "utf8") > 9500, "should exceed old 8.8KB cap for 3 explicit reads");
            assert.doesNotMatch(res1.stdout, /truncated in batch/);

            // Repeating the same batch read in the same session emits compact [seen] stubs
            const res2 = await runCapturedCli(
                ["batch", "read src/a.js:L1-L65", "read src/b.js:L1-L65"],
                repo,
                { sessionId: "s1", sessionCache },
            );
            assert.equal(res2.code, 0);
            assert.match(res2.stdout, /seen:/i);
            assert.ok(Buffer.byteLength(res2.stdout, "utf8") < 1200, "repeat batch read should be compact");

            // Standalone single-span plexer read still returns verbatim code (for pre-edit safety)
            const single = await runCapturedCli(["read", "src/a.js:L1-L20"], repo, { sessionId: "s1", sessionCache });
            assert.equal(single.code, 0);
            assert.match(single.stdout, /1: export const a_1/);
        });
    });

    it("plexer grep supports -nE, -e, --path, and -- <dir> ergonomics", async () => {
        await withTmp("plexer-grep-ergo-", async (repo) => {
            mkdirSync(join(repo, "src"), { recursive: true });
            mkdirSync(join(repo, "other"), { recursive: true });
            writeFileSync(join(repo, "src", "app.js"), "export function alphaRoute() { return 1; }\nexport function betaRoute() { return 2; }\n");
            writeFileSync(join(repo, "other", "skip.js"), "export function alphaRoute() { return 9; }\n");
            await buildGraph(repo, { force: true });

            const r1 = await runCapturedCli(["grep", "-nE", "alphaRoute|betaRoute", "--path", "src"], repo);
            assert.equal(r1.code, 0);
            assert.match(r1.stdout, /alphaRoute/);
            assert.match(r1.stdout, /betaRoute/);
            assert.doesNotMatch(r1.stdout, /other\/skip\.js/);

            const r2 = await runCapturedCli(["grep", "-e", "alphaRoute", "-e", "betaRoute", "src"], repo);
            assert.equal(r2.code, 0);
            assert.match(r2.stdout, /alphaRoute/);
            assert.match(r2.stdout, /betaRoute/);
            assert.doesNotMatch(r2.stdout, /other\/skip\.js/);
        });
    });

    it("propagates CODEX_THREAD_ID as session ID across hooks and CLI", () => {
        assert.equal(resolveHostSessionId({}, { codexThreadId: "01a2790c-abcd" }), "01a2790c-abcd");
        assert.equal(resolveHostSessionId({}, { codexSessionId: "codex-sess-9" }), "codex-sess-9");
    });

    it("dynamic-load Stop gate soft-blocks once on exported signature growth and clears once consumer forwards the arg", async () => {
        await withTmp("plexer-dyn-stop-", async (repo) => {
            mkdirSync(join(repo, "src", "plugins"), { recursive: true });
            const pluginPath = join(repo, "src", "plugins", "tax_plugin.js");
            const loaderPath = join(repo, "src", "loader.js");
            const beforePlugin = "export function handleEntry(subtotalCents) {\n    return subtotalCents;\n}\n";
            const afterPlugin = "export function handleEntry(subtotalCents, opts) {\n    return opts.round ? Math.round(subtotalCents) : subtotalCents;\n}\n";
            writeFileSync(pluginPath, afterPlugin, "utf8");
            writeFileSync(loaderPath, "export async function runAll(subtotal) {\n    const mod = await import('./plugins/tax_plugin.js');\n    return mod.handleEntry(subtotal);\n}\n", "utf8");

            const state = {};
            const task = "codex:turn-1";
            rememberRuntimeDriftChecks(state, repo, {
                file: "src/plugins/tax_plugin.js",
                beforeText: beforePlugin,
                afterText: afterPlugin,
                driftLinks: [{ target: "src/loader.js", relation: "dynamic_load" }],
                task,
            });
            assert.equal(state.pendingDriftChecks?.length, 1);

            const reason = verifyContractChecks(state, [repo], { turn_id: "turn-1", session_id: "s1", stop_hook_active: false }, "codex");
            assert.ok(reason, "should soft-block Stop once when dynamic_load consumer passes old arity");
            assert.match(reason, /src\/loader\.js/);
            assert.match(reason, /handleEntry/);

            // Second Stop for same task does NOT loop (max 1 continuation per task)
            const second = verifyContractChecks(state, [repo], { turn_id: "turn-1", session_id: "s1", stop_hook_active: true }, "codex");
            assert.equal(second, null);

            // Updating loader to forward opts clears pending drift check completely
            writeFileSync(loaderPath, "export async function runAll(subtotal, opts) {\n    const mod = await import('./plugins/tax_plugin.js');\n    return mod.handleEntry(subtotal, opts);\n}\n", "utf8");
            const freshState = { pendingDriftChecks: [...state.pendingDriftChecks] };
            const cleared = verifyContractChecks(freshState, [repo], { turn_id: "turn-1", session_id: "s1", stop_hook_active: false }, "codex");
            assert.equal(cleared, null);
            assert.equal(freshState.pendingDriftChecks.length, 0);
        });
    });

    it("extractExportedSymbols and dynamic-load Stop gate cover ESM export default, CJS module.exports = fn, and same-file wrappers", async () => {
        const esmFn = extractExportedSymbols("export default async function runTask(x, opts = {}) { return x; }\n", "a.js");
        assert.equal(esmFn.get("default")?.minRequiredArgs, 1);
        assert.equal(esmFn.get("default")?.maxArgs, 2);
        assert.equal(esmFn.get("runTask")?.maxArgs, 2);

        const esmArrow = extractExportedSymbols("export default (a, b) => a + b;\n", "b.js");
        assert.equal(esmArrow.get("default")?.minRequiredArgs, 2);

        const esmObj = extractExportedSymbols("function helper(a, b) { return a + b; }\nexport default { helper };\n", "c.js");
        assert.equal(esmObj.get("helper")?.minRequiredArgs, 2);
        assert.ok(esmObj.has("default"));

        const cjsFn = extractExportedSymbols("module.exports = function processOrder(id, opts) { return id; };\n", "d.cjs");
        assert.equal(cjsFn.get("default")?.minRequiredArgs, 2);
        assert.equal(cjsFn.get("processOrder")?.minRequiredArgs, 2);

        await withTmp("plexer-default-wrapper-", async (repo) => {
            mkdirSync(join(repo, "src", "plugins"), { recursive: true });
            const pluginPath = join(repo, "src", "plugins", "calc.js");
            const loaderPath = join(repo, "src", "runner.js");

            // Case 1: named helper's required arity grows, same-file default wrapper forgot to pass 2nd arg
            const before1 = "export function calcStep(n) { return n * 2; }\nexport default function run(n) { return calcStep(n); }\n";
            const after1 = "export function calcStep(n, cfg) { return n * cfg.factor; }\nexport default function run(n) { return calcStep(n); }\n";
            writeFileSync(pluginPath, after1, "utf8");
            writeFileSync(loaderPath, "export async function exec(n) {\n    const mod = await import('./plugins/calc.js');\n    const fn = mod.default;\n    return fn(n);\n}\n", "utf8");

            const state1 = {};
            rememberRuntimeDriftChecks(state1, repo, {
                file: "src/plugins/calc.js",
                beforeText: before1,
                afterText: after1,
                driftLinks: [{ target: "src/runner.js", relation: "dynamic_load" }],
                task: "codex:t1",
            });
            assert.equal(state1.pendingDriftChecks?.length, 1);
            const reason1 = verifyContractChecks(state1, [repo], { turn_id: "t1", session_id: "s1", stop_hook_active: false }, "codex");
            assert.ok(reason1 && /calcStep/.test(reason1), "catches same-file default wrapper passing 1 arg to 2-arg helper");

            // Case 2: default wrapper updated to (n, cfg), dynamic_load consumer calls aliased fn(n) with 1 arg
            const after2 = "export function calcStep(n, cfg) { return n * cfg.factor; }\nexport default function run(n, cfg) { return calcStep(n, cfg); }\n";
            writeFileSync(pluginPath, after2, "utf8");
            const state2 = {};
            rememberRuntimeDriftChecks(state2, repo, {
                file: "src/plugins/calc.js",
                beforeText: after1,
                afterText: after2,
                driftLinks: [{ target: "src/runner.js", relation: "dynamic_load" }],
                task: "codex:t2",
            });
            assert.equal(state2.pendingDriftChecks?.length, 1);
            const reason2 = verifyContractChecks(state2, [repo], { turn_id: "t2", session_id: "s1", stop_hook_active: false }, "codex");
            assert.ok(reason2 && /src\/runner\.js/.test(reason2), "catches aliased default dynamic-import call passing 1 arg");

            // Case 3: once runner forwards cfg, recheck clears cleanly (0 false positives)
            writeFileSync(loaderPath, "export async function exec(n, cfg) {\n    const mod = await import('./plugins/calc.js');\n    const fn = mod.default;\n    return fn(n, cfg);\n}\n", "utf8");
            const cleared = recheckRuntimeArtifactDrift(repo, state2.pendingDriftChecks[0]);
            assert.deepEqual(cleared, []);
        });
    });
});
