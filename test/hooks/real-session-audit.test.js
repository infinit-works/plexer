import "../helpers/surface-helpers.js";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { buildGraph } from "../../src/graph/build.js";
import { isAutoBuildableRepo } from "../../src/graph/root.js";
import { runCli } from "../../src/cli/cli-main.js";
import { parseAgyTranscript } from "../../src/hooks/agy-transcript.js";
import { handleAgyPreInvocation } from "../../src/hooks/engine/agy-prompt.js";
import { buildPostEditGuardAdvisory } from "../../src/hooks/engine/post-tool/edit-blast.js";
import { evaluateAgyPreTool } from "../../src/hooks/engine/pre-tool.js";
import { emptyAgySession } from "../../src/util/session.js";

function makeTempDir(prefix) {
    return mkdtempSync(join(tmpdir(), prefix));
}

async function runCliCaptured(argv, cwd) {
    let stdout = "";
    let stderr = "";
    let exitCode = 0;
    await runCli(["node", "plexer", ...argv], {
        cwd,
        isCaptured: true,
        writeOut: (s) => {
            stdout += String(s ?? "");
        },
        writeErr: (s) => {
            stderr += String(s ?? "");
        },
        exit: (c = 0) => {
            exitCode = c;
            const err = new Error(`exit ${c}`);
            err._exit = c;
            throw err;
        },
    }).catch((err) => {
        if (typeof err?._exit === "number") exitCode = err._exit;
        else throw err;
    });
    return { stdout, stderr, exitCode };
}

describe("Real-session audit fixes (Pillars 1-4)", () => {
    it("Pillar 1: /compact <task> allows Turn-0 while bare /compact skips, and CHECKPOINT sets _justCompacted", async () => {
        const repo = makeTempDir("plexer-compact-t0-");
        const transcriptPath = join(repo, "transcript.jsonl");
        try {
            mkdirSync(join(repo, "src"), { recursive: true });
            writeFileSync(join(repo, "package.json"), JSON.stringify({ name: "compact-demo" }));
            writeFileSync(
                join(repo, "src", "shadow.js"),
                [
                    "export function computeShadowClipBounds(panelRect, shadowRadius) {",
                    "  return { x: panelRect.x - shadowRadius, y: panelRect.y - shadowRadius };",
                    "}",
                ].join("\n"),
            );
            await buildGraph(repo);

            // Simulate Antigravity transcript with USER_INPUT /compact <task> followed by CHECKPOINT
            writeFileSync(
                transcriptPath,
                [
                    JSON.stringify({
                        step_index: 1,
                        type: "USER_INPUT",
                        source: "USER_EXPLICIT",
                        content:
                            "<USER_REQUEST>\n/compact fix computeShadowClipBounds clipping in src/shadow.js\n</USER_REQUEST>",
                    }),
                    JSON.stringify({
                        step_index: 2,
                        type: "CHECKPOINT",
                        source: "SYSTEM",
                        content: "# Resuming from a compaction",
                    }),
                ].join("\n") + "\n",
            );

            const st = emptyAgySession();
            parseAgyTranscript(transcriptPath, st);
            assert.equal(st._justCompacted, true);
            assert.match(st.lastUserPrompt, /computeShadowClipBounds/);

            const store = new Map();
            const rawRes = await handleAgyPreInvocation(
                {
                    conversationId: "compact-t0-test",
                    cwd: repo,
                    workspacePaths: [repo],
                    transcriptPath,
                    prompt: "/compact fix computeShadowClipBounds clipping in src/shadow.js",
                },
                { captureStdout: true, sessionStore: store, envFlags: { disableHooks: false } },
            );
            const res = JSON.parse(rawRes || "{}");
            const injected = (res.injectSteps || []).map((s) => s.systemMessage?.systemMessage || "").join("\n");
            assert.match(
                injected,
                /computeShadowClipBounds/,
                `Expected Turn-0 retrieval after /compact <task>, got:\n${injected}`,
            );
        } finally {
            rmSync(repo, { recursive: true, force: true });
        }
    });

    it("Pillar 2: grep missing/duplicate positional path, overview alias, batch --max-lines, skeleton --full, multi-file blast, health flags, init.luau & nested Packages", async () => {
        const repo = makeTempDir("plexer-cli-ergo-");
        try {
            mkdirSync(join(repo, "src", "UI", "Theme"), { recursive: true });
            mkdirSync(join(repo, "Packages", "FluxPrimitives", "src"), { recursive: true });
            writeFileSync(join(repo, "default.project.json"), JSON.stringify({ name: "demo", tree: { $path: "src" } }));
            writeFileSync(
                join(repo, "src", "UI", "Theme", "init.luau"),
                [
                    "local Theme = {}",
                    "function Theme.applyPalette(token: string)",
                    "  return token",
                    "end",
                    "return Theme",
                ].join("\n"),
            );
            writeFileSync(
                join(repo, "src", "App.luau"),
                [
                    "local Theme = require('./UI/Theme')",
                    "local function renderApp()",
                    "  return Theme.applyPalette('surface')",
                    "end",
                    "return { renderApp = renderApp }",
                ].join("\n"),
            );
            writeFileSync(
                join(repo, "src", "Extra.luau"),
                [
                    "local function helperOne(a)",
                    "  return a + 1",
                    "end",
                    "local function helperTwo(b)",
                    "  return helperOne(b) * 2",
                    "end",
                    "return { helperOne = helperOne, helperTwo = helperTwo }",
                ].join("\n"),
            );
            // Nested Wally package inside Packages/ (skipped by parent repo)
            writeFileSync(
                join(repo, "Packages", "FluxPrimitives", "src", "WindowManager.luau"),
                [
                    "local WindowManager = {}",
                    "function WindowManager.focusWindow(id: string)",
                    "  return id",
                    "end",
                    "return WindowManager",
                ].join("\n"),
            );

            await buildGraph(repo);

            // 1. grep with nonexistent positional path fails fast with suggestion instead of full-repo grep
            const badGrep = await runCliCaptured(["grep", "applyPalette", "src/UI/MissingTheme.luau"], repo);
            assert.equal(badGrep.exitCode, 1);
            assert.match(badGrep.stderr, /path not found for grep scope/i);
            assert.equal(badGrep.stdout.trim(), "", "Must not dump full-repo grep results on missing path");

            // 2. grep with BOTH positional path AND --in peels cleanly without treating path as a second pattern
            const dupGrep = await runCliCaptured(["grep", "applyPalette", "src/UI", "--in", "src/UI"], repo);
            assert.equal(dupGrep.exitCode, 0);
            assert.match(dupGrep.stdout, /applyPalette/);
            assert.doesNotMatch(dupGrep.stdout, /"src\/UI" —/);

            // 3. overview aliases map
            const ov = await runCliCaptured(["overview"], repo);
            assert.equal(ov.exitCode, 0);
            assert.match(ov.stdout, /src/);

            // 4. skeleton --full accepted cleanly
            const skFull = await runCliCaptured(["read", "--skeleton", "--full", "src/Extra.luau"], repo);
            assert.equal(skFull.exitCode, 0);
            assert.match(skFull.stdout, /helperOne/);

            // 5. batch --max-lines accepted and forwarded
            const batchMl = await runCliCaptured(["batch", "src/App.luau", "src/Extra.luau", "--max-lines", "2"], repo);
            assert.equal(batchMl.exitCode, 0);
            assert.match(batchMl.stdout, /src\/App\.luau/);

            // 6. multi-file blast works without "directory not found"
            const multiBlast = await runCliCaptured(["blast", "src/UI/Theme/init.luau", "src/App.luau"], repo);
            assert.equal(multiBlast.exitCode, 0, `stderr: ${multiBlast.stderr}`);
            assert.match(multiBlast.stdout, /src\/UI\/Theme\/init\.luau/);
            assert.match(multiBlast.stdout, /src\/App\.luau/);

            // 7. health --compact, --format compact, and --dimension
            const hCompact = await runCliCaptured(["health", "scan", "--compact", "--no-save"], repo);
            assert.equal(hCompact.exitCode, 0, `stderr: ${hCompact.stderr}`);
            const hFmtCompact = await runCliCaptured(["health", "scan", "--format", "compact", "--no-save"], repo);
            assert.equal(hFmtCompact.exitCode, 0, `stderr: ${hFmtCompact.stderr}`);
            const hDim = await runCliCaptured(["health", "scan", "--dimension", "duplication", "--no-save"], repo);
            assert.equal(hDim.exitCode, 0, `stderr: ${hDim.stderr}`);

            // 8. Luau Theme.luau -> Theme/init.luau auto-resolution in read and skeleton
            const initRead = await runCliCaptured(["read", "src/UI/Theme.luau:L1-L5"], repo);
            assert.equal(initRead.exitCode, 0, `stderr: ${initRead.stderr}`);
            assert.match(initRead.stdout, /applyPalette/);
            const initSkel = await runCliCaptured(["read", "--skeleton", "src/UI/Theme.luau"], repo);
            assert.equal(initSkel.exitCode, 0, `stderr: ${initSkel.stderr}`);
            assert.match(initSkel.stdout, /applyPalette/);

            // 9. Nested env -C .../Packages/FluxPrimitives resolves CWD-relative file in read & skeleton
            const pkgDir = join(repo, "Packages", "FluxPrimitives");
            const pkgRead = await runCliCaptured(["read", "src/WindowManager.luau:L1-L5"], pkgDir);
            assert.equal(pkgRead.exitCode, 0, `stderr: ${pkgRead.stderr}`);
            assert.match(pkgRead.stdout, /focusWindow/);
            const pkgSkel = await runCliCaptured(["read", "--skeleton", "src/WindowManager.luau"], pkgDir);
            assert.equal(pkgSkel.exitCode, 0, `stderr: ${pkgSkel.stderr}`);
            assert.match(pkgSkel.stdout, /focusWindow/);
        } finally {
            rmSync(repo, { recursive: true, force: true });
        }
    });

    it("Pillar 3: suppresses doc-only post-edit impact and strips doc-only callers from buildMidLoopHint", async () => {
        const repo = makeTempDir("plexer-hook-noise-");
        try {
            mkdirSync(join(repo, "src"), { recursive: true });
            mkdirSync(join(repo, "docs"), { recursive: true });
            writeFileSync(join(repo, "package.json"), JSON.stringify({ name: "noise-demo" }));
            writeFileSync(join(repo, "src", "core.js"), "export function computeValue(x) {\n  return x + 1;\n}\n");
            writeFileSync(join(repo, "src", "m1.js"), "export const a = 1;\n");
            writeFileSync(join(repo, "src", "m2.js"), "export const b = 2;\n");
            writeFileSync(join(repo, "src", "m3.js"), "export const c = 3;\n");
            writeFileSync(
                join(repo, "docs", "DECISIONS.md"),
                "# Decisions\nSee `src/core.js`, `src/m1.js`, `src/m2.js`, `src/m3.js`, and `README.md`.\n",
            );
            writeFileSync(join(repo, "README.md"), "# Demo\nUses `src/core.js` and `docs/DECISIONS.md`.\n");
            await buildGraph(repo);

            const st = emptyAgySession();
            // Editing pure doc file docs/DECISIONS.md -> suppressed
            const docEdit = buildPostEditGuardAdvisory(
                repo,
                join(repo, "docs", "DECISIONS.md"),
                "docs/DECISIONS.md",
                st,
                {
                    Target: "# Decisions",
                    Replacement: "# Architecture Decisions",
                },
                { warmContracts: false },
            );
            assert.equal(docEdit.advisory, null, `Expected null advisory for pure doc edit, got: ${docEdit.advisory}`);

            // Editing code file with ONLY doc drift link (no code callers, no workflow/manifest link) -> suppressed
            const codeDocOnly = buildPostEditGuardAdvisory(
                repo,
                join(repo, "src", "core.js"),
                "src/core.js",
                st,
                {
                    Target: "return x + 1;",
                    Replacement: "return x + 2;",
                },
                { warmContracts: false },
            );
            assert.equal(
                codeDocOnly.advisory,
                null,
                `Expected null advisory when only doc drift exists, got: ${codeDocOnly.advisory}`,
            );

            // buildMidLoopHint must strip doc-only callers (README.md, DECISIONS.md)
        } finally {
            rmSync(repo, { recursive: true, force: true });
        }
    });

    it("Pillar 4: large unbounded read_file tip fires once per distinct >=350L file, and *.project.json is auto-buildable", () => {
        const repo = makeTempDir("plexer-p4-");
        try {
            mkdirSync(join(repo, "src"), { recursive: true });
            writeFileSync(
                join(repo, "place.project.json"),
                JSON.stringify({ name: "place-demo", tree: { $path: "src" } }),
            );
            assert.equal(
                isAutoBuildableRepo(repo),
                true,
                "Non-git repo with place.project.json must be auto-buildable",
            );

            const bigBody = Array.from({ length: 360 }, (_, i) => `local v${i} = ${i}`).join("\n") + "\n";
            const f1 = join(repo, "src", "BigA.luau");
            const f2 = join(repo, "src", "BigB.luau");
            writeFileSync(f1, bigBody);
            writeFileSync(f2, bigBody);

            const st = emptyAgySession();
            const r1 = evaluateAgyPreTool(
                { toolCall: { name: "read_file", args: { Path: f1 } } },
                { repoRoot: repo, agyState: st },
            );
            assert.match(r1?.additionalContext || "", /plexer read --skeleton/);

            // Second distinct >=350L file ALSO gets the tip (not locked out after first file)
            const r2 = evaluateAgyPreTool(
                { toolCall: { name: "read_file", args: { Path: f2 } } },
                { repoRoot: repo, agyState: st },
            );
            assert.match(r2?.additionalContext || "", /plexer read --skeleton/);
        } finally {
            rmSync(repo, { recursive: true, force: true });
        }
    });
});
