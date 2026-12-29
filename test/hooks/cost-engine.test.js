import "../helpers/surface-helpers.js";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, it } from "node:test";
import { buildGraph } from "../../src/graph/build.js";
import { loadGraphCached } from "../../src/context/graph-store.js";
import { dispatchHostEvent } from "../../src/hooks/dispatch.js";
import { handleAgyPreInvocation } from "../../src/hooks/engine/agy-prompt.js";
import { handleAgyPostTool } from "../../src/hooks/engine/post-tool.js";
import { buildPostEditGuardAdvisory } from "../../src/hooks/engine/post-tool/edit-blast.js";
import { computeReadPreToolWidening, evaluateAgyPreTool } from "../../src/hooks/engine/pre-tool.js";
import { rewriteShellExplorationCommand } from "../../src/hooks/agy/shell-rewrite.js";
import { antigravityPluginRules, canonicalCoreRules, instructionBody } from "../../src/hosts/instructions.js";
import { closeSqliteStores } from "../../src/storage/sqlite-store.js";
import { contextDirFor } from "../../src/util/paths.js";

const REPO_ROOT = resolve(import.meta.dirname, "..", "..");

async function withTmpRepo(files, fn) {
    const dir = mkdtempSync(join(tmpdir(), "plexer-v44-cost-"));
    try {
        for (const [rel, content] of Object.entries(files)) {
            const full = join(dir, rel);
            mkdirSync(dirname(full), { recursive: true });
            writeFileSync(full, content, "utf8");
        }
        return await fn(dir);
    } finally {
        closeSqliteStores();
        rmSync(dir, { recursive: true, force: true });
    }
}

describe("Cost engine & anti-drift hook fixes", () => {
    it("records file-kind Turn-0 fenced hits in seenSpans and clamps subsequent duplicate reads", async () => {
        const testLines =
            [
                'import assert from "node:assert/strict";',
                'import { test } from "node:test";',
                'import { computeFee } from "../src/fees.js";',
                ...Array.from({ length: 38 }, (_, i) => `const fixture_${i + 1} = ${i + 1};`),
                'test("computeFee calculates fee", () => { assert.equal(computeFee(100), 10); });',
            ].join("\n") + "\n";
        const backdrop = {};
        for (let i = 0; i < 16; i++) backdrop[`src/pad_${i}.js`] = `export const pad${i} = ${i};\n`;

        await withTmpRepo(
            {
                ...backdrop,
                "src/fees.js": "export function computeFee(cents) {\n    return Math.round(cents * 0.1);\n}\n",
                "test/fees.test.js": testLines,
            },
            async (repo) => {
                await buildGraph(repo, { quiet: true, force: true });
                const store = new Map();
                const raw = await handleAgyPreInvocation(
                    {
                        conversationId: "high-file-seen-1",
                        cwd: repo,
                        workspacePaths: [repo],
                        modelName: "frontier-a-high",
                        effort: "high",
                        prompt: "Update computeFee in src/fees.js to cap fees at 500 cents and update test/fees.test.js.",
                    },
                    { captureStdout: true, sessionStore: store },
                );
                const sysMsg = JSON.parse(raw).injectSteps?.[0]?.systemMessage?.systemMessage || "";
                const st = store.get("high-file-seen-1");
                assert.ok(sysMsg.includes("test/fees.test.js"), "Turn-0 should include test/fees.test.js");
                if (sysMsg.includes("const fixture_1")) {
                    assert.ok(
                        st.seenSpans["test/fees.test.js"]?.length > 0,
                        "file-kind fenced hit must be recorded in seenSpans",
                    );
                    assert.ok(
                        st.turn0SeenKeys.includes("test/fees.test.js"),
                        "file-kind fenced hit must be recorded in turn0SeenKeys",
                    );

                    // <=40L duplicate read passes silently; >40L inlined test file gets soft-clamped without denying
                    const tinyDup = computeReadPreToolWidening(
                        { AbsolutePath: join(repo, "test", "fees.test.js"), StartLine: 1, EndLine: 40 },
                        repo,
                        st,
                        { budgetTier: "high" },
                    );
                    assert.equal(tinyDup, null, "<=40L duplicate read must pass silently without blocking");

                    const dupPlan = computeReadPreToolWidening(
                        { AbsolutePath: join(repo, "test", "fees.test.js"), StartLine: 1, EndLine: 42 },
                        repo,
                        st,
                        { budgetTier: "high" },
                    );
                    assert.ok(
                        dupPlan?.softNudge,
                        "re-reading >40L Turn-0 inlined file-kind hit must soft-clamp instead of silently dumping",
                    );
                    assert.match(dupPlan.additionalContext || "", /already in context/i);
                }
            },
        );
    });

    it("widens ~200L files on the high tier without over-clipping and keeps interleaved greps & serial batch calls silent", async () => {
        const medFile =
            Array.from({ length: 195 }, (_, i) => `export const row_${i + 1} = ${i + 1};`).join("\n") + "\n";
        await withTmpRepo({ "src/medium.js": medFile }, async (repo) => {
            await buildGraph(repo, { quiet: true, force: true });
            const st = {};
            const plan = computeReadPreToolWidening(
                { AbsolutePath: join(repo, "src", "medium.js"), StartLine: 1, EndLine: 70 },
                repo,
                st,
                { budgetTier: "high" },
            );
            assert.equal(plan?.startLine, 1);
            assert.equal(plan?.endLine, 195, "high tier must widen 195L (<=220L, <=12KB) file in one shot");

            // Interleaved single plexer grep calls stay silent
            const grepState = {};
            for (const q of ["row_1", "row_2", "row_3", "row_4"]) {
                const g = evaluateAgyPreTool(
                    { tool_name: "run_command", tool_input: { CommandLine: `plexer grep "${q}"` } },
                    { repoRoot: repo, agyState: grepState },
                );
                assert.equal(g.additionalContext, undefined);
                evaluateAgyPreTool(
                    { tool_name: "read_file", tool_input: { Path: "/tmp/nonexistent.js" } },
                    { repoRoot: repo, agyState: grepState },
                );
            }

            // Serial single-op plexer batch calls stay silent
            const batchState = {};
            for (const cmd of [
                'plexer batch "read src/a.js:L1-L5 ;; read src/b.js:L1-L5"',
                'plexer batch "read src/a.js:L1-L5"',
                'plexer batch "read src/b.js:L1-L5"',
                'plexer batch "read src/c.js:L1-L5"',
            ]) {
                const res = evaluateAgyPreTool(
                    { tool_name: "run_command", tool_input: { CommandLine: cmd } },
                    { repoRoot: repo, agyState: batchState },
                );
                assert.equal(res.additionalContext, undefined);
            }
        });
    });

    it("emits Antigravity post-edit coupled-artifact blast advisory even after coupled manifest/asset files were read via view_file", async () => {
        await withTmpRepo(
            {
                "package.json":
                    JSON.stringify(
                        {
                            name: "coupled-ui-app",
                            scripts: { "check:run": "node src/cli_entry.js --target main" },
                        },
                        null,
                        2,
                    ) + "\n",
                "web/index.html":
                    '<!doctype html>\n<html><body><div id="mount-root" data-region="us"></div><script type="module" src="../src/mount_panel.js"></script></body></html>\n',
                "src/cli_entry.js":
                    [
                        "export function parseEntryFlags(argv = []) {",
                        '    let target = "default";',
                        '    for (let i = 0; i < argv.length; i++) if (argv[i] === "--target") target = argv[++i];',
                        "    return { target };",
                        "}",
                    ].join("\n") + "\n",
                "src/mount_panel.js":
                    [
                        "export function mountPanel(el) {",
                        '    if (!el || !el.id) throw new Error("missing root");',
                        '    return { id: el.id, region: el.dataset?.region || "us" };',
                        "}",
                    ].join("\n") + "\n",
                "config/local.json": '{"debug":false}\n',
            },
            async (repo) => {
                await buildGraph(repo, { quiet: true, force: true });
                const store = new Map();
                const sid = "agy-coupled-blast-1";

                // 1. Agent reads package.json and web/index.html BEFORE editing code (adds them to seenSpans)
                for (const rel of ["package.json", "web/index.html"]) {
                    await handleAgyPostTool(
                        {
                            conversationId: sid,
                            cwd: repo,
                            workspacePaths: [repo],
                            modelName: "frontier-a-high",
                            toolCall: { name: "view_file", args: { AbsolutePath: join(repo, rel) } },
                        },
                        { captureStdout: true, sessionStore: store },
                    );
                }
                const st = store.get(sid);
                assert.ok(st.seenSpans["package.json"]?.length > 0 && st.seenSpans["web/index.html"]?.length > 0);

                // 2. Edit src/cli_entry.js -> MUST still emit coupled manifest blast advisory for package.json
                writeFileSync(
                    join(repo, "src", "cli_entry.js"),
                    [
                        "export function parseEntryFlags(argv = []) {",
                        '    let target = "default";',
                        '    for (let i = 0; i < argv.length; i++) if (argv[i] === "--env") target = argv[++i];',
                        "    return { target };",
                        "}",
                    ].join("\n") + "\n",
                    "utf8",
                );
                await handleAgyPostTool(
                    {
                        conversationId: sid,
                        cwd: repo,
                        workspacePaths: [repo],
                        modelName: "frontier-a-high",
                        toolCall: {
                            name: "replace_file_content",
                            args: {
                                TargetFile: join(repo, "src", "cli_entry.js"),
                                TargetContent: 'if (argv[i] === "--target")',
                                ReplacementContent: 'if (argv[i] === "--env")',
                            },
                        },
                    },
                    { captureStdout: true, sessionStore: store },
                );
                assert.equal(st.pendingAdvisory, "⚠ stale: package.json:L4 still uses --target");

                // Next PreInvocation flushes the advisory cleanly
                const preNext = await handleAgyPreInvocation(
                    {
                        conversationId: sid,
                        cwd: repo,
                        workspacePaths: [repo],
                        modelName: "frontier-a-high",
                    },
                    { captureStdout: true, sessionStore: store },
                );
                assert.match(preNext, /package\.json:L4 still uses --target/);

                // 3. Edit src/mount_panel.js -> MUST emit coupled asset blast advisory for web/index.html even though it was read earlier
                writeFileSync(
                    join(repo, "src", "mount_panel.js"),
                    [
                        "export function mountPanel(el) {",
                        '    if (!el || !el.id) throw new Error("missing root");',
                        '    if (!el.dataset?.locale) throw new Error("missing locale");',
                        "    return { id: el.id, locale: el.dataset.locale };",
                        "}",
                    ].join("\n") + "\n",
                    "utf8",
                );
                await handleAgyPostTool(
                    {
                        conversationId: sid,
                        cwd: repo,
                        workspacePaths: [repo],
                        modelName: "frontier-a-high",
                        toolCall: {
                            name: "replace_file_content",
                            args: {
                                TargetFile: join(repo, "src", "mount_panel.js"),
                                TargetContent: 'return { id: el.id, region: el.dataset?.region || "us" };',
                                ReplacementContent:
                                    'if (!el.dataset?.locale) throw new Error("missing locale");\n    return { id: el.id, locale: el.dataset.locale };',
                            },
                        },
                    },
                    { captureStdout: true, sessionStore: store },
                );
                assert.match(st.pendingAdvisory || "", /post-edit impact for src\/mount_panel\.js/);
                assert.match(st.pendingAdvisory || "", /web\/index\.html \((?:mount|asset)\)/);

                // 4. Once web/index.html IS edited, buildPostEditGuardAdvisory excludes it cleanly (no redundant nag)
                const editedState = {
                    seenSpans: { "web/index.html": [[1, 10]] },
                    workingSet: { editedFiles: ["web/index.html", "package.json"], symbols: [] },
                    editedFilesInSession: ["web/index.html", "package.json"],
                };
                const afterBoth = buildPostEditGuardAdvisory(
                    repo,
                    join(repo, "src", "mount_panel.js"),
                    "src/mount_panel.js",
                    editedState,
                    { old_string: "missing locale", new_string: "locale required" },
                    { getGraph: () => loadGraphCached(contextDirFor(repo)) },
                );
                assert.equal(
                    afterBoth.advisory,
                    null,
                    "already-edited coupled artifacts must not trigger duplicate advisories",
                );

                // 5. Uncoupled config edit emits null (0 false-positive noise)
                const configRes = buildPostEditGuardAdvisory(
                    repo,
                    join(repo, "config", "local.json"),
                    "config/local.json",
                    { seenSpans: {} },
                    { old_string: "false", new_string: "true" },
                    { getGraph: () => loadGraphCached(contextDirFor(repo)) },
                );
                assert.equal(configRes.advisory, null);
            },
        );
    });

    it("handles Codex PreToolUse shell rewrites with workdir while passing through doc/config slices and complex pipes", async () => {
        await withTmpRepo(
            {
                "README.md": "# Guide\nLine 2\n",
                "package.json": '{"name":"codex-shell-demo"}\n',
                "packages/api/handler.js": 'export function handleOrder(id) {\n    return { id, status: "ok" };\n}\n',
            },
            async (repo) => {
                await buildGraph(repo, { quiet: true, force: true });

                // Raw grep inside workdir subdir rewrites cleanly with --in packages/api
                const grepOut = JSON.parse(
                    dispatchHostEvent(
                        "codex-pre-tool",
                        {
                            cwd: repo,
                            session_id: "codex-sh-1",
                            turn_id: "t1",
                            model: "gpt-6.3-codex-tier-high",
                            tool_name: "exec_command",
                            tool_input: { cmd: 'grep -rn "handleOrder" .', workdir: join(repo, "packages", "api") },
                        },
                        { captureStdout: true },
                    ),
                );
                assert.equal(grepOut?.hookSpecificOutput?.permissionDecision, "allow");
                assert.match(
                    grepOut?.hookSpecificOutput?.updatedInput?.cmd || "",
                    /plexer(?:\.js)? grep handleOrder --in packages\/api/,
                );
                assert.equal(grepOut?.hookSpecificOutput?.additionalContext, undefined);

                // Raw cat/sed on indexed code inside workdir rewrites to plexer read
                const sedOut = JSON.parse(
                    dispatchHostEvent(
                        "codex-pre-tool",
                        {
                            cwd: repo,
                            session_id: "codex-sh-1",
                            turn_id: "t1",
                            model: "gpt-6.3-codex-tier-high",
                            tool_name: "exec_command",
                            tool_input: { cmd: "sed -n '1,3p' handler.js", workdir: join(repo, "packages", "api") },
                        },
                        { captureStdout: true },
                    ),
                );
                assert.match(
                    sedOut?.hookSpecificOutput?.updatedInput?.cmd || "",
                    /plexer(?:\.js)? read packages\/api\/handler\.js:L1-L3/,
                );

                // Non-code doc/config slices pass through untouched (zero drag on NC)
                assert.equal(
                    rewriteShellExplorationCommand("cat package.json", { repoRoot: repo, geminiProfile: false }),
                    null,
                );
                assert.equal(
                    rewriteShellExplorationCommand("cat README.md", { repoRoot: repo, geminiProfile: false }),
                    null,
                );
                assert.equal(
                    rewriteShellExplorationCommand("sed -n '1,2p' README.md", { repoRoot: repo, geminiProfile: false }),
                    null,
                );
                const docRaw = dispatchHostEvent(
                    "codex-pre-tool",
                    {
                        cwd: repo,
                        session_id: "codex-sh-1",
                        turn_id: "t1",
                        model: "gpt-6.3-codex-tier-high",
                        tool_name: "exec_command",
                        tool_input: { cmd: "cat package.json" },
                    },
                    { captureStdout: true },
                );
                assert.equal(docRaw.trim(), "{}", "cat package.json must pass through untouched");

                // Complex piped command passes through untouched (zero breakage)
                const pipeRaw = dispatchHostEvent(
                    "codex-pre-tool",
                    {
                        cwd: repo,
                        session_id: "codex-sh-1",
                        turn_id: "t1",
                        model: "gpt-6.3-codex-tier-high",
                        tool_name: "exec_command",
                        tool_input: { cmd: "grep -rn handleOrder packages/api | awk -F: '{print $1}'" },
                    },
                    { captureStdout: true },
                );
                assert.equal(pipeRaw.trim(), "{}", "complex piped shell command must pass through untouched");
            },
        );
    });

    it("keeps host instructions concise, synced with rules/AGENTS.md, and clear on zero-drag NC, batching, and no Turn-0 rereads", () => {
        const agentsMd = readFileSync(join(REPO_ROOT, "rules", "AGENTS.md"), "utf8");
        assert.equal(agentsMd.trim(), antigravityPluginRules().trim());
        assert.ok(Buffer.byteLength(agentsMd, "utf8") <= 1000, "rules/AGENTS.md must stay <= 1000B");

        for (const text of [
            canonicalCoreRules({ hooks: true }),
            canonicalCoreRules({ hooks: false }),
            instructionBody(),
        ]) {
            assert.match(text, /Skip it for one known file, docs and settings/);
            assert.match(text, /in one call: `plexer batch/);
        }
        assert.match(canonicalCoreRules({ hooks: true }), /`\[plexer\]` already showed .* do not read them again/);
    });
});
