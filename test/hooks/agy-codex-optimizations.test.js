import "../helpers/surface-helpers.js";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { breaksAfter } from "../helpers/breaks.js";
import { writeFiles } from "../helpers/fixture.js";
import { adaptiveBatchMaxBytes, BATCH_READ_MAX_BYTES } from "../../src/cli/batch.js";
import { BATCH_MAX_BYTES } from "../../src/util/truncate.js";
import { runCli } from "../../src/cli/cli-main.js";
import { buildGraph } from "../../src/graph/build.js";
import { resolveHostSessionId } from "../../src/hooks/agy-context.js";
import { rememberBreaks, verifyContractChecks } from "../../src/hooks/engine/contract-checks.js";
import { codexHooksFeatureSection, installCodexHooks, stripCodexHooksFeature } from "../../src/hosts/hooks.js";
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
    let stdout = "",
        stderr = "",
        code = 0;
    await runCli(["node", "plexer", ...argv], {
        cwd,
        writeOut: (s) => {
            stdout += String(s);
        },
        writeErr: (s) => {
            stderr += String(s);
        },
        exit: (c) => {
            code = Number(c) || 0;
        },
        ...extraIo,
    });
    return { stdout, stderr, code };
}

describe("Codex high-tier + Antigravity session optimizations", () => {
    it("codexHooksFeatureSection and installCodexHooks enable [features] hooks = true, handle legacy codex_hooks, and retract cleanly", async () => {
        await withTmp("plexer-codex-feat-", async (home) => {
            const codexDir = join(home, ".codex");
            mkdirSync(codexDir, { recursive: true });
            const cfgPath = join(codexDir, "config.toml");

            // Fresh config writes [features] hooks = true # plexer (not deprecated codex_hooks)
            writeFileSync(cfgPath, 'model = "gpt-6.3-codex-tier"\n', "utf8");
            assert.equal(codexHooksFeatureSection(readFileSync(cfgPath, "utf8")).status, "missing");
            const freshInstall = installCodexHooks(home);
            assert.ok(freshInstall.some((r) => r.id === "codex-hooks-feature" && r.action === "updated"));
            const freshText = readFileSync(cfgPath, "utf8");
            assert.match(freshText, /^hooks = true # plexer$/m);
            assert.doesNotMatch(freshText, /\bcodex_hooks\b/);
            assert.equal(codexHooksFeatureSection(freshText).status, "configured");
            const strippedFresh = stripCodexHooksFeature(freshText);
            assert.equal(strippedFresh.found, true);
            assert.equal(strippedFresh.rest, 'model = "gpt-6.3-codex-tier"\n');

            // Legacy plexer-managed codex_hooks = true # plexer reads as configured, migrates on setup, and strips on retract
            const legacyManaged = 'model = "gpt-6.3-codex-tier"\n\n[features]\ncodex_hooks = true # plexer\n';
            assert.equal(codexHooksFeatureSection(legacyManaged).status, "configured");
            assert.equal(stripCodexHooksFeature(legacyManaged).found, true);
            writeFileSync(cfgPath, legacyManaged, "utf8");
            const migrated = installCodexHooks(home);
            assert.ok(migrated.some((r) => r.id === "codex-hooks-feature" && r.action === "updated"));
            const migratedText = readFileSync(cfgPath, "utf8");
            assert.match(migratedText, /^hooks = true # plexer$/m);
            assert.doesNotMatch(migratedText, /\bcodex_hooks\b/);

            // User-written legacy codex_hooks = true is recognized as configured without mutating or stripping
            const legacyUser = "[features]\ncodex_hooks = true\n";
            assert.deepEqual(codexHooksFeatureSection(legacyUser), { status: "configured", next: legacyUser });
            assert.deepEqual(stripCodexHooksFeature(legacyUser), { rest: legacyUser, found: false });

            // Disabled legacy codex_hooks = false migrates to hooks = true preserving user comment and other flags
            writeFileSync(
                cfgPath,
                'model = "gpt-6.3-codex-tier"\n\n[features]\ncodex_hooks = false # user comment\nother_flag = true\n',
                "utf8",
            );

            assert.equal(codexHooksFeatureSection(readFileSync(cfgPath, "utf8")).status, "disabled");
            const installed = installCodexHooks(home);
            assert.ok(installed.some((r) => r.id === "codex-hooks-feature" && r.action === "updated"));

            const after = readFileSync(cfgPath, "utf8");
            assert.match(after, /^hooks = true # user comment$/m);
            assert.doesNotMatch(after, /\bcodex_hooks\b/);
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
        assert.equal(
            adaptiveBatchMaxBytes([
                ["read", "a.js:L1-L50"],
                ["read", "b.js:L1-L50"],
            ]),
            13600,
        );
        assert.equal(
            adaptiveBatchMaxBytes([["read", "a.js:L1-L50", "b.js:L1-L50", "c.js:L1-L50"]]),
            BATCH_READ_MAX_BYTES,
        );
        assert.equal(
            adaptiveBatchMaxBytes([["read", "a.js:L1-L50", "b.js:L1-L50", "c.js:L1-L50"]], {
                antigravityPipeCap: true,
            }),
            BATCH_MAX_BYTES,
        );

        await withTmp("plexer-adaptive-batch-", async (repo) => {
            mkdirSync(join(repo, "src"), { recursive: true });
            for (const f of ["a.js", "b.js", "c.js"]) {
                const body =
                    Array.from(
                        { length: 65 },
                        (_, i) => `export const ${f[0]}_${i + 1} = "${"x".repeat(42)}_${i + 1}";`,
                    ).join("\n") + "\n";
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
            assert.ok(
                Buffer.byteLength(res1.stdout, "utf8") > 9500,
                "should exceed old 8.8KB cap for 3 explicit reads",
            );
            assert.doesNotMatch(res1.stdout, /truncated in batch/);

            // Repeating the same batch read in the same session emits compact [seen] stubs
            const res2 = await runCapturedCli(["batch", "read src/a.js:L1-L65", "read src/b.js:L1-L65"], repo, {
                sessionId: "s1",
                sessionCache,
            });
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
            writeFileSync(
                join(repo, "src", "app.js"),
                "export function alphaRoute() { return 1; }\nexport function betaRoute() { return 2; }\n",
            );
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

    it("a file that loads a module at run time without its new parameter asks for one more turn, until it passes it", async () => {
        const plugin = "export function handleEntry(subtotalCents) {\n    return subtotalCents;\n}\n";
        const loader =
            "export async function runAll(subtotal, opts) {\n    const mod = await import('./plugins/tax_plugin.js');\n    return mod.handleEntry(subtotal);\n}\n";
        const newPlugin =
            "export function handleEntry(subtotalCents, opts) {\n    return opts.round ? Math.round(subtotalCents) : subtotalCents;\n}\n";
        await withTmp("plexer-dyn-stop-", async (repo) => {
            const file = "src/plugins/tax_plugin.js",
                breaks = [{ symbol: "handleEntry", callers: [{ file: "src/loader.js", line: 3 }] }],
                state = {};
            writeFiles(repo, { "src/loader.js": loader });
            assert.deepEqual(await breaksAfter(repo, file, plugin, newPlugin), [
                "handleEntry needs `opts` -> src/loader.js:L3",
            ]);
            rememberBreaks(state, repo, file, plugin, breaks, "turn:turn-1");
            const stop = (from, isActive) =>
                verifyContractChecks(
                    from,
                    [repo],
                    { turn_id: "turn-1", session_id: "s1", stop_hook_active: isActive },
                    "codex",
                );

            const fresh = structuredClone(state);
            assert.match(stop(state, false), /src\/loader\.js:L3 handleEntry needs `opts`/);
            assert.equal(stop(state, true), null, "one more turn for each task");

            writeFiles(repo, { "src/loader.js": loader.replace("(subtotal);", "(subtotal, opts);") });
            assert.equal(stop(fresh, false), null);
            assert.equal(fresh.pendingContractChecks.length, 0);
        });
    });

    it("a new parameter of a default export breaks its wrapper and what loads it at run time", async () => {
        await withTmp("plexer-default-wrapper-", async (repo) => {
            const load = (call) =>
                `export async function exec(n, cfg) {\n    const mod = await import("./plugins/calc.js");\n    const fn = mod.default;\n    return ${call};\n}\n`;
            writeFiles(repo, { "src/runner.js": load("fn(n)") });
            const step = (parameters, code) => `export function calcStep(${parameters}) { return ${code}; }\n`;
            const before = `${step("n", "n * 2")}export default function run(n) { return calcStep(n); }\n`;
            const half = `${step("n, cfg", "n * cfg.factor")}export default function run(n) { return calcStep(n); }\n`;
            const after = `${step("n, cfg", "n * cfg.factor")}export default function run(n, cfg) { return calcStep(n, cfg); }\n`;

            assert.deepEqual(await breaksAfter(repo, "src/plugins/calc.js", before, half), [
                "calcStep needs `cfg` -> src/plugins/calc.js:L2",
            ]);
            assert.deepEqual(await breaksAfter(repo, "src/plugins/calc.js", half, after), [
                "run needs `cfg` -> src/runner.js:L4",
            ]);
            writeFiles(repo, { "src/runner.js": load("fn(n, cfg)") });
            assert.deepEqual(await breaksAfter(repo, "src/plugins/calc.js", half, after), []);
        });
    });
});
