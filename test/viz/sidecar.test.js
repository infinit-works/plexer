import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import vm from "node:vm";
import { EventEmitter } from "node:events";
import { request as httpRequest } from "node:http";
import { buildGraph, exportViz } from "../../src/index.js";
import { contextDirFor } from "../../src/util/paths.js";
import { agySessionPath, emptyAgySession, writeAgySession } from "../../src/util/session.js";
import {
    buildAgyContextGraph,
    findLatestAgySessionForRepo,
    locateSwarmRoster,
} from "../../src/hooks/agy/context-graph.js";
import { dispatchHostEvent } from "../../src/hooks/dispatch.js";
import { fallbackPayloadForEvent } from "../../src/hooks/tool-names.js";
import { handleHostPreTool } from "../../src/hooks/adapters/claude.js";
import { handleHostPostTool } from "../../src/hooks/engine/post-tool.js";
import { isPureCommentOrWhitespaceEdit } from "../../src/hooks/engine/post-tool/edit-blast.js";
import { runPostEditAstGuard } from "../../src/hooks/engine/ast-guard.js";
import {
    formatFastHostHookCommand,
    installCodexHooks,
    installCursorHooks,
    installGeminiHooks,
} from "../../src/hosts/hooks.js";
import { packageRootDir } from "../../src/util/claude-paths.js";
import { attachDaemonShutdownHooks, createSidecarHandlers, parseEnvWorkspacePaths } from "../../sidecars/viz/main.mjs";
import {
    collectRepoFileInventory,
    encodeCompactCodeGraph,
    ensureAllVizWatchers,
    getCachedCodeGraphPayload,
    getCachedTreemapDataPayload,
    healthRevStamp,
    startVizServer,
    treemapRevStamp,
} from "../../src/viz/serve.js";
import * as vizServe from "../../src/viz/serve.js";
import { VIEWER_ESM_ORDER, VIEWER_ESM_ORDER as EXPORT_VIEWER_ESM_ORDER } from "../../src/viz/viewer-assets.js";
import { stripModuleDirectives } from "../../src/viz/export.js";
import { runHealthCheck, runHealthScan } from "../../src/health/index.js";
import { closeSqliteStores, openSqliteStore } from "../../src/storage/sqlite-store.js";
import { checkFileAstSlop, isCliOutputPath, isSidecarPath } from "../../src/health/ast-slop.js";
import { warmGrammars } from "../../src/graph/grammars.js";
import { runHealthCli } from "../../src/health/cli.js";
import { runGraphMetrics } from "../../src/health/graph-metrics.js";
import { computeHealthCasKey, readHealthCasEntry, writeHealthCasEntry } from "../../src/health/health-cas.js";
import { HEALTH_AST_CACHE_VERSION, loadHealthAstCache, saveHealthAstCacheDelta } from "../../src/health/store.js";
import { callTool, CODE_MODE_TOOLS } from "../../src/mcp/tools.js";
import { codeModeMcpInstructions } from "../../src/mcp/instructions.js";

describe("sidecar: hook and viz review fixes", () => {
    function makeTempDir(prefix) {
        return mkdtempSync(join(tmpdir(), prefix));
    }

    describe("Review fix regressions: hooks, hosts, viewer, viz & sidecar", () => {
        it("#34: agySessionPath includes plexer-agy- prefix and is discovered by findLatestAgySessionForRepo", () => {
            const sid = `rf-prefix-${Date.now()}`;
            const p = agySessionPath(sid);
            assert.ok(basename(p).startsWith("plexer-agy-"), `expected plexer-agy- prefix in ${p}`);

            const repo = makeTempDir("plexer-rf-sess-");
            try {
                const st = emptyAgySession();
                st.workspaceIndexedDirs = [repo];
                st.lastTouchedPath = join(repo, "src", "a.js");
                writeAgySession(sid, st);
                const found = findLatestAgySessionForRepo(repo);
                assert.equal(
                    found?.sid,
                    sid,
                    "findLatestAgySessionForRepo must discover session written by writeAgySession",
                );
            } finally {
                rmSync(p, { force: true });
                rmSync(repo, { recursive: true, force: true });
            }
        });

        it('#33: dispatchHostEvent fails open with {"decision":"allow"} for AGY decision hooks even when session write throws', async () => {
            assert.equal(fallbackPayloadForEvent("agy-pre-tool"), '{"decision":"allow"}\n');
            assert.equal(fallbackPayloadForEvent("agy-stop"), '{"decision":"allow"}\n');
            assert.equal(fallbackPayloadForEvent("agy-post-cascade-response"), '{"decision":"allow"}\n');
            assert.equal(fallbackPayloadForEvent("pre-tool-use"), "{}\n");

            const repo = makeTempDir("plexer-rf-failopen-");
            try {
                mkdirSync(join(repo, "src"), { recursive: true });
                writeFileSync(join(repo, "src", "a.js"), "export const a = 1;\n", "utf8");
                await buildGraph(repo, { graphOnly: true });

                const throwingStore = {
                    get: () => emptyAgySession(),
                    set: () => {
                        const err = new Error("Simulated disk full");
                        err.code = "ENOSPC";
                        throw err;
                    },
                };

                const preOut = dispatchHostEvent(
                    "agy-pre-tool",
                    {
                        conversationId: `rf-throw-${Date.now()}`,
                        workspacePaths: [repo],
                        toolName: "read_file",
                        args: { Path: join(repo, "src", "a.js") },
                    },
                    { captureStdout: true, sessionStore: throwingStore, envFlags: { enableBenchHooks: true } },
                );
                assert.deepEqual(JSON.parse(preOut), { decision: "allow" });

                const stopOut = dispatchHostEvent(
                    "agy-stop",
                    { conversationId: `rf-throw-stop-${Date.now()}`, workspacePaths: [repo] },
                    { captureStdout: true, sessionStore: throwingStore, envFlags: { enableBenchHooks: true } },
                );
                assert.deepEqual(JSON.parse(stopOut), { decision: "allow" });

                const respOut = dispatchHostEvent(
                    "agy-post-cascade-response",
                    { conversationId: `rf-throw-resp-${Date.now()}`, workspacePaths: [repo] },
                    { captureStdout: true, sessionStore: throwingStore, envFlags: { enableBenchHooks: true } },
                );
                assert.deepEqual(JSON.parse(respOut), { decision: "allow" });
            } finally {
                closeSqliteStores();
                rmSync(repo, { recursive: true, force: true });
            }
        });

        it("#32: claude.js resolves relative targetPath against event repo root, and post-tool resolves cross-repo targetRepo", async () => {
            const repoA = makeTempDir("plexer-rf-repoA-");
            const repoB = makeTempDir("plexer-rf-repoB-");
            try {
                mkdirSync(join(repoA, "src"), { recursive: true });
                const bigLines =
                    [
                        "export function bigFn(x) {",
                        ...Array.from({ length: 187 }, (_, i) => `  const v${i} = x + ${i};`),
                        "  return v0;",
                        "}",
                    ].join("\n") + "\n";
                writeFileSync(join(repoA, "src", "big.js"), bigLines, "utf8");
                await buildGraph(repoA, { graphOnly: true });

                // Relative file_path must resolve against repoA (event cwd), NOT process.cwd()
                const preStore = new Map();
                const preRaw = handleHostPreTool(
                    "codex",
                    {
                        cwd: repoA,
                        session_id: "rf-rel-pre",
                        tool_name: "Read",
                        tool_input: { file_path: "src/big.js", offset: 1, limit: 60 },
                    },
                    {
                        captureStdout: true,
                        sessionStore: {
                            get: (k) => preStore.get(k) ?? emptyAgySession(),
                            set: (k, v) => preStore.set(k, v),
                        },
                        envFlags: { enableBenchHooks: true },
                    },
                );
                const preParsed = JSON.parse(preRaw);
                assert.equal(
                    preParsed?.hookSpecificOutput?.permissionDecision,
                    "allow",
                    `expected PreToolUse allow/clamp for relative path in repoA, got: ${preRaw}`,
                );
                assert.ok(
                    preParsed?.hookSpecificOutput?.updatedInput?.limit > 0 ||
                        preParsed?.hookSpecificOutput?.additionalContext,
                    "relative file_path in repoA must trigger repoA pre-tool handling even when process.cwd() is elsewhere",
                );

                // Cross-repo post-edit: session cwd is repoA, edited file is an absolute path in repoB
                mkdirSync(join(repoB, "src"), { recursive: true });
                const targetB = join(repoB, "src", "broken.js");
                writeFileSync(targetB, "export function ok() { return 1; }\n", "utf8");
                await buildGraph(repoB, { graphOnly: true });
                writeFileSync(targetB, "export function ok() {\n  try { return 1; } catch {}\n}\n", "utf8");

                const postStore = new Map();
                const postRaw = handleHostPostTool(
                    "claude",
                    {
                        cwd: repoA,
                        session_id: "rf-cross-post",
                        tool_name: "Write",
                        tool_input: {
                            file_path: targetB,
                            content: "export function ok() {\n  try { return 1; } catch {}\n}\n",
                        },
                    },
                    {
                        captureStdout: true,
                        sessionStore: {
                            get: (k) => postStore.get(k) ?? emptyAgySession(),
                            set: (k, v) => postStore.set(k, v),
                        },
                        envFlags: { enableBenchHooks: true },
                    },
                );
                const postParsed = JSON.parse(postRaw);
                const ctx = postParsed?.hookSpecificOutput?.additionalContext || "";
                assert.match(ctx, /empty_catch/, `cross-repo edit in repoB must run AST guard, got: ${postRaw}`);
            } finally {
                closeSqliteStores();
                rmSync(repoA, { recursive: true, force: true });
                rmSync(repoB, { recursive: true, force: true });
            }
        });

        it("#71 & #70: language-aware comment guard rejects code lookalikes, and fallback AST guard runs on Write", () => {
            // #71: non-comment code lines must NEVER be classified as comment-only
            assert.equal(
                isPureCommentOrWhitespaceEdit([{ oldText: "#cache = 1;", newText: "#cache = 2;" }], "app.js"),
                false,
            );
            assert.equal(
                isPureCommentOrWhitespaceEdit([{ oldText: "--retries;", newText: "--count;" }], "app.js"),
                false,
            );
            assert.equal(
                isPureCommentOrWhitespaceEdit(
                    [{ oldText: ";[a, b] = [b, a];", newText: ";[b, a] = [a, b];" }],
                    "app.js",
                ),
                false,
            );
            assert.equal(
                isPureCommentOrWhitespaceEdit(
                    [{ oldText: "#include <stdio.h>", newText: "#include <stdlib.h>" }],
                    "main.c",
                ),
                false,
            );
            assert.equal(
                isPureCommentOrWhitespaceEdit([{ oldText: "#[derive(Debug)]", newText: "#[derive(Clone)]" }], "lib.rs"),
                false,
            );
            assert.equal(
                isPureCommentOrWhitespaceEdit([{ oldText: "*ptr = 1;", newText: "*ptr = 2;" }], "main.c"),
                false,
            );
            assert.equal(
                isPureCommentOrWhitespaceEdit(
                    [{ oldText: "/* note */ ok()", newText: "/* note */ broken(" }],
                    "app.js",
                ),
                false,
            );
            assert.equal(
                isPureCommentOrWhitespaceEdit([{ oldText: "/* ok */", newText: "/* unclosed" }], "app.js"),
                false,
            );

            // True language-valid comments still return true
            assert.equal(isPureCommentOrWhitespaceEdit([{ oldText: "// old", newText: "// new" }], "app.js"), true);
            assert.equal(isPureCommentOrWhitespaceEdit([{ oldText: "# old", newText: "# new" }], "script.py"), true);
            assert.equal(isPureCommentOrWhitespaceEdit([{ oldText: "-- old", newText: "-- new" }], "init.luau"), true);
            assert.equal(isPureCommentOrWhitespaceEdit([{ oldText: "; old", newText: "; new" }], "core.clj"), true);
            assert.equal(isPureCommentOrWhitespaceEdit([{ oldText: "/* a */", newText: "/* b */" }], "app.js"), true);

            // #70 part 1: fallback AST guard scans full-file writes (touchedLines: [], beforeText: null)
            const fullWriteCode = 'export function f() {\n  try { work(); } catch {}\n  console.log("debug");\n}\n';
            const findings = runPostEditAstGuard("src/new-file.js", fullWriteCode, {
                beforeText: null,
                touchedLines: [],
                warmGrammars: false,
                checkFileAstSlop: null,
            });
            assert.ok(
                findings.some((f) => f.rule === "empty_catch"),
                `expected empty_catch on full-file Write, got ${JSON.stringify(findings)}`,
            );
            assert.ok(
                findings.some((f) => f.rule === "stray_debug_log"),
                `expected stray_debug_log on full-file Write, got ${JSON.stringify(findings)}`,
            );
        });

        it("#35 & #36: codex-hooks preserves both PostToolUse hooks, safely single-quotes shell paths, and emits portable repo configs", () => {
            const weirdHome = makeTempDir('plexer-rf-home-$x`y"-');
            const repo = makeTempDir("plexer-rf-host-repo-");
            try {
                mkdirSync(join(weirdHome, ".codex"), { recursive: true });
                // Install twice to verify idempotency and preservation of both PostToolUse entries
                installCodexHooks(weirdHome);
                installCodexHooks(weirdHome);
                const codexHooks = JSON.parse(readFileSync(join(weirdHome, ".codex", "hooks.json"), "utf8")).hooks;
                assert.ok(Array.isArray(codexHooks.PostToolUse), "PostToolUse must be an array");
                assert.equal(
                    codexHooks.PostToolUse.length,
                    2,
                    "installCodexHooks must preserve both post-edit and post-tool-use hooks",
                );
                assert.ok(
                    codexHooks.PostToolUse.some(
                        (e) =>
                            String(e.matcher).includes("apply_patch") &&
                            e.hooks?.[0]?.command?.includes("codex-post-edit"),
                    ),
                    "PostToolUse must include codex-post-edit matcher",
                );
                assert.ok(
                    codexHooks.PostToolUse.some(
                        (e) =>
                            String(e.matcher).includes("ExitPlanMode") &&
                            e.hooks?.[0]?.command?.includes("codex-post-tool"),
                    ),
                    "PostToolUse must include codex-post-tool matcher",
                );

                // Shell injection safety on weird path containing $(id) / backticks / quotes
                const cmd = codexHooks.PostToolUse[0].hooks[0].command;
                if (process.platform !== "win32") {
                    assert.equal(cmd.includes(`"${weirdHome}`), false, "literal home path must not be double-quoted");
                    assert.ok(cmd.includes(`'${weirdHome}`), "literal home path must be single-quoted");
                    const directCmd = formatFastHostHookCommand("/tmp/dir$(id)`x`/plexer-hooks.cjs", "post-edit");
                    assert.ok(directCmd.includes("'/tmp/dir$(id)`x`/plexer-hooks.cjs'"));
                }

                // Repo-scoped Gemini & Cursor configs must NOT leak machine-local absolute paths
                installGeminiHooks({ repo });
                installCursorHooks(repo);
                const gemRaw = readFileSync(join(repo, ".gemini", "settings.json"), "utf8");
                const curRaw = readFileSync(join(repo, ".cursor", "hooks.json"), "utf8");
                const pkgRoot = packageRootDir();
                assert.equal(
                    gemRaw.includes(repo),
                    false,
                    ".gemini/settings.json must not embed machine-local repo path",
                );
                assert.equal(
                    gemRaw.includes(pkgRoot),
                    false,
                    ".gemini/settings.json must not embed machine-local package root",
                );
                assert.ok(gemRaw.includes("plexer-hook-run.sh") && gemRaw.includes("plexer-hooks.cjs"));
                assert.equal(curRaw.includes(repo), false, ".cursor/hooks.json must not embed machine-local repo path");
                assert.equal(
                    curRaw.includes(pkgRoot),
                    false,
                    ".cursor/hooks.json must not embed machine-local package root",
                );
                assert.ok(curRaw.includes("plexer-hook-run.sh") && curRaw.includes("plexer-hooks.cjs"));
            } finally {
                rmSync(weirdHome, { recursive: true, force: true });
                rmSync(repo, { recursive: true, force: true });
            }
        });

        it("#12: strictWs sidecar rejects untrusted ?sid= root expansion and sends CSP on HTML pages", async () => {
            const repoAllowed = makeTempDir("plexer-rf-sc-allowed-");
            const repoSecret = makeTempDir("plexer-rf-sc-secret-");
            const otherSid = `rf-other-sid-${Date.now()}`;
            try {
                mkdirSync(join(repoAllowed, "src"), { recursive: true });
                writeFileSync(join(repoAllowed, "src", "ok.js"), "export const ok = 1;\n", "utf8");
                await buildGraph(repoAllowed, { graphOnly: true });

                mkdirSync(join(repoSecret, "src"), { recursive: true });
                writeFileSync(join(repoSecret, "src", "secret.js"), "export const secret = 42;\n", "utf8");
                await buildGraph(repoSecret, { graphOnly: true });

                // Write another session pointing at repoSecret
                const otherState = emptyAgySession();
                otherState.workspaceIndexedDirs = [repoSecret];
                otherState.lastTouchedPath = join(repoSecret, "src", "secret.js");
                writeAgySession(otherSid, otherState);

                class MockResponse {
                    constructor(body, init = {}) {
                        this.body = body;
                        this.contentType = init.contentType || "text/plain";
                        this.status = init.status ?? 200;
                        this.headers = init.headers || {};
                    }
                }

                // Production configuration: strictWs: true, NO explicit allowedRoots, env scoped to repoAllowed
                const handlers = createSidecarHandlers({
                    ResponseClass: MockResponse,
                    strictWs: true,
                    env: { ANTIGRAVITY_PROJECT_DIR: repoAllowed },
                });

                // Attacker passes ?ws=repoSecret&sid=otherSid trying to expand allowlist
                const escaped = handlers.apis["/api/source"]({
                    ws: repoSecret,
                    sid: otherSid,
                    path: "src/secret.js",
                });
                assert.equal(escaped.status, 403, "strictWs sidecar must reject ?sid= workspace expansion with 403");

                // Legitimate repoAllowed remains accessible
                const legit = handlers.apis["/api/source"]({
                    ws: repoAllowed,
                    path: "src/ok.js",
                });
                assert.equal(legit.status, 200);

                // CSP header present on HTML pages
                const homeResp = handlers.pages["/"]();
                const csp = homeResp.headers["content-security-policy"] || "";
                assert.ok(csp.includes("script-src 'self'"), `expected CSP with script-src 'self' on /, got: ${csp}`);
            } finally {
                closeSqliteStores();
                rmSync(agySessionPath(otherSid), { force: true });
                rmSync(repoAllowed, { recursive: true, force: true });
                rmSync(repoSecret, { recursive: true, force: true });
            }
        });

        it("#47, #46, #81: viewer state resolves severe tier & @issue:high/critical, sidecar bundle has no undefined, and inspector handles Blast IDs & non-tab URLs", async () => {
            // Minimal browser globals for importing viewer ESM modules in Node
            const prevDoc = globalThis.document;
            const prevWin = globalThis.window;
            const prevLoc = globalThis.location;
            const prevFetch = globalThis.fetch;
            try {
                const makeEl = (hidden = false) => ({
                    classList: {
                        _set: new Set(hidden ? ["hidden"] : []),
                        add(c) {
                            this._set.add(c);
                        },
                        remove(c) {
                            this._set.delete(c);
                        },
                        toggle(c, force) {
                            if (force === undefined) {
                                if (this._set.has(c)) this._set.delete(c);
                                else this._set.add(c);
                            } else if (force) this._set.add(c);
                            else this._set.delete(c);
                        },
                        contains(c) {
                            return this._set.has(c);
                        },
                    },
                    style: {},
                    innerHTML: "",
                    textContent: "",
                    value: "",
                    dataset: {},
                    getContext: () => ({}),
                    setAttribute: () => {},
                    removeAttribute: () => {},
                    scrollIntoView: () => {},
                    querySelector: () => null,
                    querySelectorAll: () => [],
                });
                const els = {
                    "tab-files": makeEl(true),
                    "tab-symbols": makeEl(true),
                    "tab-context": makeEl(false),
                    "tab-treemap": makeEl(false),
                    "view-tabs": {
                        ...makeEl(false),
                        querySelector: (sel) => {
                            const m = /\[data-tab="([^"]+)"\]/.exec(sel);
                            return m ? (els[`tab-${m[1]}`] ?? null) : null;
                        },
                    },
                    "insp-source-box": makeEl(true),
                    "insp-loc": makeEl(false),
                    "scope-select": makeEl(false),
                    "search-input": makeEl(false),
                    inspector: makeEl(true),
                    "insp-kind": makeEl(false),
                    "insp-scope": makeEl(false),
                    "insp-title": makeEl(false),
                    "insp-focus-symbols": makeEl(false),
                    "insp-sig": makeEl(false),
                    "insp-summary": makeEl(false),
                    "insp-sections": makeEl(false),
                    "insp-path-box": makeEl(true),
                    "insp-controls-row": makeEl(false),
                    "insp-open-file": makeEl(false),
                    "insp-pin-prompt": makeEl(false),
                    "insp-pin-bundle": makeEl(false),
                    "insp-trace-picker": makeEl(true),
                };
                globalThis.document = {
                    getElementById: (id) => els[id] ?? makeEl(false),
                    body: { classList: makeEl(false).classList },
                };
                globalThis.window = { innerWidth: 1280 };
                globalThis.location = { search: "?ws=/tmp/foo", hash: "", pathname: "/" };

                const viewerState = await import("../../src/viewer/state.js");
                const { state, resolveNodeHealthTier, matchesNodeIssueFilter } = viewerState;

                // #47: SQLite schema (no tier / stale low max_severity, high/critical in issues)
                state.health = {
                    by_file: {
                        "src/a.js": {
                            count: 1,
                            max_severity: "low",
                            issues: [
                                {
                                    rule: "empty_catch",
                                    detector: "empty_catch",
                                    category: "hygiene",
                                    severity: "high",
                                    span: "L10-L12",
                                    summary: "Empty catch",
                                },
                            ],
                        },
                        "src/b.js": {
                            count: 1,
                            max_severity: "critical",
                            issues: [
                                {
                                    rule: "syntax_error",
                                    detector: "syntax_error",
                                    category: "syntax",
                                    severity: "critical",
                                    span: "L2",
                                    summary: "Parse error",
                                },
                            ],
                        },
                    },
                };
                assert.equal(resolveNodeHealthTier({ path: "src/a.js" }), "severe");
                assert.equal(resolveNodeHealthTier({ path: "src/b.js" }), "severe");
                assert.equal(matchesNodeIssueFilter({ path: "src/a.js" }, ["high"]), true);
                assert.equal(matchesNodeIssueFilter({ path: "src/b.js" }, ["critical"]), true);
                assert.equal(matchesNodeIssueFilter({ path: "src/a.js" }, ["hygiene"]), true);
                assert.equal(matchesNodeIssueFilter({ path: "src/a.js" }, ["critical"]), false);

                // #47: sidecar Pin context bundle must not render "undefined"
                const { buildSidecarContextBundle } = await import("../../src/viewer/sidecar.js");
                state.selectedId = "src/a.js";
                state.selectedRelFile = "src/a.js";
                state.wiringById.set("src/a.js", { id: "src/a.js", name: "a.js", path: "src/a.js", kind: "file" });
                const bundle = buildSidecarContextBundle();
                assert.equal(
                    bundle.includes("undefined"),
                    false,
                    `Pin context bundle must not contain undefined: ${bundle}`,
                );
                assert.ok(
                    bundle.includes("high") && bundle.includes("empty_catch"),
                    `expected severity & rule in bundle: ${bundle}`,
                );

                // #46: fetchAndRenderSource renders for prefixed Blast/Context selectionId (`changed:src/a.js`)
                globalThis.fetch = async () => ({
                    ok: true,
                    status: 200,
                    json: async () => ({
                        path: "src/a.js",
                        startLine: 1,
                        endLine: 1,
                        totalLines: 1,
                        lines: [{ n: 1, text: "export const a = 1;" }],
                    }),
                });
                const inspector = await import("../../src/viewer/inspector.js");
                state.selectedId = "changed:src/a.js";
                state.sourceCache.clear();
                await inspector.fetchAndRenderSource(
                    { id: "src/a.js", path: "src/a.js" },
                    null,
                    true,
                    "changed:src/a.js",
                );
                assert.ok(
                    els["insp-source-box"].innerHTML.includes("export"),
                    `expected Blast/Context node source preview to render, got: ${els["insp-source-box"].innerHTML}`,
                );

                // #81: non-tab query params (?ws=...) return false from applyUrlHash(false); ?q=auth respects defaultTab
                state.hasInitialLoad = false;
                state.activeTab = "files";
                globalThis.location = { search: "?ws=/tmp/repo&sid=abc", hash: "", pathname: "/" };
                assert.equal(inspector.applyUrlHash(false, { defaultTab: "context" }), false);

                let pickedTab = null;
                inspector.registerInspectorViewActions({
                    setActiveTab: (tab) => {
                        pickedTab = tab;
                        state.activeTab = tab;
                        state.hasInitialLoad = true;
                    },
                    rebuildActiveView: () => {
                        state.hasInitialLoad = true;
                    },
                });
                globalThis.location = { search: "?q=auth", hash: "", pathname: "/" };
                assert.equal(inspector.applyUrlHash(false, { defaultTab: "context" }), true);
                assert.equal(
                    pickedTab,
                    "context",
                    "initial ?q= without tab= must select meta.defaultTab instead of hidden Files tab",
                );
            } finally {
                globalThis.document = prevDoc;
                globalThis.window = prevWin;
                globalThis.location = prevLoc;
                globalThis.fetch = prevFetch;
            }
        });

        it("#48, #55, #82, #83: viz SSE emits healthChanged after SQLite health scan, closes root watcher on contextDir creation, caches inventory, and shares VIEWER_ESM_ORDER", async () => {
            // #55: shared viewer asset manifest
            assert.deepEqual(EXPORT_VIEWER_ESM_ORDER, VIEWER_ESM_ORDER);

            const repo = makeTempDir("plexer-rf-viz-");
            try {
                mkdirSync(join(repo, "src"), { recursive: true });
                writeFileSync(
                    join(repo, "src", "app.js"),
                    "export function run() {\n  try { return 1; } catch {}\n}\n",
                    "utf8",
                );
                execFileSync("git", ["init", "-q"], { cwd: repo });
                execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repo });
                execFileSync("git", ["config", "user.name", "Test"], { cwd: repo });
                execFileSync("git", ["add", "."], { cwd: repo });
                execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repo });

                // #83: ensureAllVizWatchers closes repo-root fallback watcher once contextDir appears
                const ctxDir = contextDirFor(repo);
                const watchers = new Map();
                ensureAllVizWatchers(ctxDir, watchers, () => {});
                assert.equal(
                    watchers.has(resolve(repo)),
                    true,
                    "before contextDir exists, fallback watcher watches repo root",
                );
                mkdirSync(ctxDir, { recursive: true });
                ensureAllVizWatchers(ctxDir, watchers, () => {});
                assert.equal(
                    watchers.has(resolve(repo)),
                    false,
                    "once contextDir exists, fallback repo-root watcher must be closed and removed",
                );
                assert.equal(watchers.has(ctxDir), true, "contextDir itself must now be watched");
                for (const entry of watchers.values()) {
                    try {
                        entry.watcher.close();
                    } catch {
                        /* ignore */
                    }
                }
                watchers.clear();

                // #82: collectRepoFileInventory returns cached Set instance on immediate repeat call
                const inv1 = collectRepoFileInventory(repo, ctxDir);
                const inv2 = collectRepoFileInventory(repo, ctxDir);
                assert.equal(inv1, inv2, "collectRepoFileInventory must return cached Set on repeated calls");

                // #48: healthRevStamp & treemapRevStamp react to SQLite health_runs and .plexerignore, and SSE emits healthChanged: true
                await buildGraph(repo, { graphOnly: true });
                const hStampBefore = healthRevStamp(repo, ctxDir);
                const tStampBefore = treemapRevStamp(repo, ctxDir);

                const srv = await startVizServer({ root: repo, contextDir: ctxDir, port: 0 });
                const ac = new AbortController();
                try {
                    // Establish delta baseline via /api/code-graph
                    const cg = await fetch(`${srv.url}/api/code-graph`);
                    assert.equal(cg.status, 200);

                    // Connect SSE stream
                    const sseRes = await fetch(`${srv.url}/events`, { signal: ac.signal });
                    assert.equal(sseRes.status, 200);
                    const reader = sseRes.body.getReader();
                    const decoder = new TextDecoder();

                    // Read initial `connected` frame
                    let buf = "";
                    const readUntil = async (predicate, timeoutMs = 4000) => {
                        const deadline = Date.now() + timeoutMs;
                        while (Date.now() < deadline) {
                            if (predicate(buf)) return buf;
                            const chunk = await Promise.race([
                                reader.read(),
                                new Promise((_, rej) =>
                                    setTimeout(
                                        () => rej(new Error(`SSE timeout; buf=${buf}`)),
                                        Math.max(50, deadline - Date.now()),
                                    ),
                                ),
                            ]);
                            if (chunk.done) break;
                            buf += decoder.decode(chunk.value, { stream: true });
                        }
                        return buf;
                    };
                    await readUntil((b) => b.includes(": connected"));

                    // Run SQLite health scan --save while viz server is live
                    await runHealthScan(repo, { save: true, scope: "all" });
                    const hStampAfterScan = healthRevStamp(repo, ctxDir);
                    const tStampAfterScan = treemapRevStamp(repo, ctxDir);
                    assert.notEqual(
                        hStampAfterScan,
                        hStampBefore,
                        "healthRevStamp must change after SQLite health_runs write",
                    );
                    assert.notEqual(
                        tStampAfterScan,
                        tStampBefore,
                        "treemapRevStamp must change after SQLite health_runs write",
                    );

                    const frames = await readUntil((b) => b.includes('"healthChanged":true'));
                    assert.ok(
                        frames.includes('"healthChanged":true'),
                        `expected SSE delta frame with "healthChanged":true after runHealthScan({ save: true }), got: ${frames}`,
                    );

                    // Waiver file change updates healthRevStamp & treemapRevStamp
                    writeFileSync(join(repo, ".plexerignore"), "src/app.js\n", "utf8");
                    const hStampAfterIgnore = healthRevStamp(repo, ctxDir);
                    assert.notEqual(
                        hStampAfterIgnore,
                        hStampAfterScan,
                        "healthRevStamp must change when .plexerignore is modified",
                    );
                } finally {
                    ac.abort();
                    await srv.close();
                }
            } finally {
                closeSqliteStores();
                rmSync(repo, { recursive: true, force: true });
            }
        });
    });
});

describe("sidecar: health viewer fixes", () => {
    function withTempDir(prefix, fn) {
        const dir = mkdtempSync(join(tmpdir(), prefix));
        try {
            return fn(dir);
        } finally {
            closeSqliteStores();
            rmSync(dir, { recursive: true, force: true });
        }
    }

    async function withTempDirAsync(prefix, fn) {
        const dir = mkdtempSync(join(tmpdir(), prefix));
        try {
            return await fn(dir);
        } finally {
            closeSqliteStores();
            rmSync(dir, { recursive: true, force: true });
        }
    }

    function initGitRepo(dir) {
        execFileSync("git", ["init", "-q"], { cwd: dir });
        execFileSync("git", ["config", "user.email", "test@plexer.local"], { cwd: dir });
        execFileSync("git", ["config", "user.name", "Plexer Test"], { cwd: dir });
    }

    function gitCommitAll(dir, msg) {
        execFileSync("git", ["add", "-A"], { cwd: dir });
        execFileSync("git", ["commit", "-q", "-m", msg], { cwd: dir });
    }

    async function indexRepo(repoDir) {
        return buildGraph(repoDir, { graphOnly: true });
    }

    describe("Worker 5 — Finding #14 + Q12: AST/CAS path flags & live phantom_dep", () => {
        it("separates Health CAS keys by isCliOutputPath and isSidecarPath", () => {
            const base = {
                version: HEALTH_AST_CACHE_VERSION,
                relPath: "src/tool.js",
                zone: "production",
                robloxActive: false,
                contentHash: "same-bytes-hash",
            };
            assert.equal(isCliOutputPath("src/cli/tool.js"), true);
            assert.equal(isCliOutputPath("src/tool.js"), false);
            assert.equal(isSidecarPath("sidecars/viz/main.js"), true);
            assert.equal(isSidecarPath("src/tool.js"), false);

            const kPlain = computeHealthCasKey(base);
            const kCli = computeHealthCasKey({ ...base, relPath: "src/cli/tool.js" });
            const kSidecar = computeHealthCasKey({ ...base, relPath: "sidecars/app/entry.js" });

            assert.notEqual(kPlain, kCli, "CLI output path must not collide with regular production path");
            assert.notEqual(kPlain, kSidecar, "sidecar path must not collide with regular production path");

            withTempDir("plexer-cas-flags-", (tmp) => {
                const casDir = join(tmp, "cas");
                process.env.PLEXER_NO_HEALTH_CAS = "0";
                assert.equal(writeHealthCasEntry({ ...base, relPath: "src/cli/tool.js", findings: [], casDir }), true);
                assert.equal(
                    readHealthCasEntry({ ...base, relPath: "src/tool.js", casDir }),
                    null,
                    "non-CLI file must not hit CLI-exempt CAS entry",
                );
                assert.notEqual(
                    readHealthCasEntry({ ...base, relPath: "src/cli/other.js", casDir }),
                    null,
                    "another CLI file should still hit CAS",
                );
                process.env.PLEXER_NO_HEALTH_CAS = "1";
            });
        });

        it("preserves standalone checkFileAstSlop phantom_dep default and supports skipPhantomDeps opt-out", async () => {
            await withTempDirAsync("plexer-ast-skip-phantom-", async (repo) => {
                writeFileSync(join(repo, "package.json"), JSON.stringify({ name: "demo", dependencies: {} }));
                await warmGrammars(["src/app.js"]);
                const src =
                    'import missingPkg from "missing-pkg";\nimport { unused } from "./local.js";\nexport const x = missingPkg;\n';

                const standalone = checkFileAstSlop("src/app.js", src, { repoRoot: repo });
                assert.ok(
                    standalone.some((f) => f.rule === "phantom_dep" && f.symbol === "missing-pkg"),
                    "default standalone call must emit phantom_dep",
                );
                assert.ok(standalone.some((f) => f.rule === "unused_import" && f.symbol === "unused"));

                const skipped = checkFileAstSlop("src/app.js", src, { repoRoot: repo, skipPhantomDeps: true });
                assert.equal(
                    skipped.some((f) => f.rule === "phantom_dep"),
                    false,
                    "skipPhantomDeps: true must omit phantom_dep",
                );
                assert.ok(
                    skipped.some((f) => f.rule === "unused_import" && f.symbol === "unused"),
                    "non-phantom rules must still run",
                );
            });
        });

        it("evaluates phantom_dep live on package.json changes and prevents cross-repo/path CAS poisoning", async () => {
            await withTempDirAsync("plexer-live-phantom-", async (tmp) => {
                const casDir = join(tmp, "shared-cas");
                const prevCasDir = process.env.PLEXER_HEALTH_CAS_DIR;
                const prevNoCas = process.env.PLEXER_NO_HEALTH_CAS;
                process.env.PLEXER_HEALTH_CAS_DIR = casDir;
                delete process.env.PLEXER_NO_HEALTH_CAS;
                try {
                    const repoA = join(tmp, "repo-a");
                    const repoB = join(tmp, "repo-b");
                    mkdirSync(join(repoA, "src", "cli"), { recursive: true });
                    mkdirSync(join(repoB, "src"), { recursive: true });

                    const appSrc = 'import _ from "lodash";\nexport function run(v) { return _.identity(v); }\n';
                    const logSrc = "export function emit(v) { console.log(v); return v; }\n";

                    writeFileSync(
                        join(repoA, "package.json"),
                        JSON.stringify({ name: "repo-a", dependencies: { lodash: "^4.17.21" } }),
                    );
                    writeFileSync(join(repoA, "src", "app.js"), appSrc);
                    writeFileSync(join(repoA, "src", "cli", "tool.js"), logSrc);
                    await indexRepo(repoA);

                    const scanA = await runHealthScan(repoA, { noGit: true });
                    assert.equal(
                        scanA.findings.some((f) => f.rule === "phantom_dep" && f.symbol === "lodash"),
                        false,
                    );
                    assert.equal(
                        scanA.findings.some((f) => f.rule === "debug_log" && f.file === "src/cli/tool.js"),
                        false,
                    );

                    // Intra-repo staleness: remove lodash from package.json WITHOUT editing src/app.js
                    writeFileSync(join(repoA, "package.json"), JSON.stringify({ name: "repo-a", dependencies: {} }));
                    const scanARemoved = await runHealthScan(repoA, { noGit: true });
                    assert.ok(
                        scanARemoved.findings.some(
                            (f) => f.rule === "phantom_dep" && f.symbol === "lodash" && f.file === "src/app.js",
                        ),
                        "removing dep from package.json must immediately report phantom_dep despite AST cache hit",
                    );

                    // Re-add lodash to package.json -> phantom_dep clears immediately
                    writeFileSync(
                        join(repoA, "package.json"),
                        JSON.stringify({ name: "repo-a", dependencies: { lodash: "^4.17.21" } }),
                    );
                    const scanAReadded = await runHealthScan(repoA, { noGit: true });
                    assert.equal(
                        scanAReadded.findings.some((f) => f.rule === "phantom_dep" && f.symbol === "lodash"),
                        false,
                    );

                    // Cross-repo CAS poisoning check: Repo B has identical bytes in src/app.js (without lodash) and src/tool.js (non-CLI)
                    writeFileSync(join(repoB, "package.json"), JSON.stringify({ name: "repo-b", dependencies: {} }));
                    writeFileSync(join(repoB, "src", "app.js"), appSrc);
                    writeFileSync(join(repoB, "src", "tool.js"), logSrc);
                    await indexRepo(repoB);

                    const scanB = await runHealthScan(repoB, { noGit: true });
                    assert.ok(
                        scanB.findings.some(
                            (f) => f.rule === "phantom_dep" && f.symbol === "lodash" && f.file === "src/app.js",
                        ),
                        "Repo B must detect phantom_dep even after Repo A populated shared CAS",
                    );
                    assert.ok(
                        scanB.findings.some((f) => f.rule === "debug_log" && f.file === "src/tool.js"),
                        "non-CLI src/tool.js must report debug_log even after CLI src/cli/tool.js populated shared CAS",
                    );
                } finally {
                    if (prevCasDir === undefined) delete process.env.PLEXER_HEALTH_CAS_DIR;
                    else process.env.PLEXER_HEALTH_CAS_DIR = prevCasDir;
                    if (prevNoCas === undefined) delete process.env.PLEXER_NO_HEALTH_CAS;
                    else process.env.PLEXER_NO_HEALTH_CAS = prevNoCas;
                }
            });
        });
    });

    describe("Worker 5 — Finding #15: SQLite health_file_cache version invalidation", () => {
        it("hashes HEALTH_AST_CACHE_VERSION so version bumps invalidate SQLite health_file_cache rows", () => {
            withTempDir("plexer-cache-ver-", (tmp) => {
                const ctxDir = join(tmp, "plexer");
                const payload = { "src/a.js": { h: "abc", f: [], im: [], sb: [] } };

                assert.equal(saveHealthAstCacheDelta(ctxDir, payload, [], { version: "v4.7-calibrated" }), true);
                const store = openSqliteStore(ctxDir, { create: false, readOnly: true });
                const oldRow = store.db.prepare("SELECT version FROM health_file_cache WHERE path = ?").get("src/a.js");
                assert.ok(oldRow && oldRow.version !== 1, `expected hashed version != 1, got ${oldRow?.version}`);

                // Loading with current default HEALTH_AST_CACHE_VERSION must NOT match old string version
                assert.notEqual(HEALTH_AST_CACHE_VERSION, "v4.7-calibrated");
                assert.equal(
                    loadHealthAstCache(ctxDir),
                    null,
                    "bumping HEALTH_AST_CACHE_VERSION must invalidate stale SQLite cache",
                );

                // Saving with default version stores a distinct hashed integer version and loads cleanly
                assert.equal(saveHealthAstCacheDelta(ctxDir, payload), true);
                const newRow = store.db.prepare("SELECT version FROM health_file_cache WHERE path = ?").get("src/a.js");
                assert.ok(newRow && newRow.version !== 1 && newRow.version !== oldRow.version);
                assert.deepEqual(loadHealthAstCache(ctxDir), payload);
                assert.deepEqual(loadHealthAstCache(ctxDir, { version: HEALTH_AST_CACHE_VERSION }), payload);

                // Explicit integer override continues to work verbatim
                assert.equal(saveHealthAstCacheDelta(ctxDir, payload, [], { version: 42 }), true);
                const intRow = store.db.prepare("SELECT version FROM health_file_cache WHERE path = ?").get("src/a.js");
                assert.equal(intRow.version, 42);
                assert.deepEqual(loadHealthAstCache(ctxDir, { version: 42 }), payload);
            });
        });
    });

    describe("Worker 5 — Finding #16: CLI --diff --ratchet and --diff --new-only forwarding", () => {
        it("forwards --ratchet and --new-only on scan --diff and rejects them cleanly without --diff", async () => {
            await withTempDirAsync("plexer-cli-ratchet-", async (repo) => {
                initGitRepo(repo);
                mkdirSync(join(repo, "src"), { recursive: true });
                writeFileSync(join(repo, "package.json"), JSON.stringify({ name: "cli-ratchet", dependencies: {} }));
                writeFileSync(
                    join(repo, "src", "service.js"),
                    "export function run(cmd) {\n    try { return cmd(); } catch (e) {}\n}\n",
                );
                gitCommitAll(repo, "initial");
                await indexRepo(repo);

                // Reject --ratchet / --new-only on scan without --diff
                let errNoDiff = "";
                const rcNoDiff = await runHealthCli(["scan", "--ratchet"], {
                    repoRoot: repo,
                    stdout: () => {},
                    stderr: (s) => {
                        errNoDiff += s;
                    },
                });
                assert.equal(rcNoDiff, 2);
                assert.match(errNoDiff, /--ratchet.*--diff/i);

                let errNewOnlyNoDiff = "";
                const rcNewOnlyNoDiff = await runHealthCli(["--new-only"], {
                    repoRoot: repo,
                    stdout: () => {},
                    stderr: (s) => {
                        errNewOnlyNoDiff += s;
                    },
                });
                assert.equal(rcNewOnlyNoDiff, 2);
                assert.match(errNewOnlyNoDiff, /--new-only.*--diff/i);

                // Edit a clean line (no new findings) while a pre-existing high empty_catch exists
                writeFileSync(
                    join(repo, "src", "service.js"),
                    "export function run(cmd) {\n    try { return cmd(); } catch (e) {}\n}\nexport function ok() { return 1; }\n",
                );
                await indexRepo(repo);

                let outNewOnlyPass = "";
                const rcNewOnlyPass = await runHealthCli(["--diff", "--new-only", "--fail-on", "high", "--json"], {
                    repoRoot: repo,
                    stdout: (s) => {
                        outNewOnlyPass += s;
                    },
                    stderr: () => {},
                });
                assert.equal(
                    rcNewOnlyPass,
                    0,
                    "--diff --new-only --fail-on high must ignore pre-existing untouched high issues",
                );
                assert.equal(JSON.parse(outNewOnlyPass).introducedCount, 0);

                // Now introduce a new debug_log and verify default scan verb with --diff --ratchet fails
                writeFileSync(
                    join(repo, "src", "service.js"),
                    "export function run(cmd) {\n    try { return cmd(); } catch (e) {}\n}\nexport function ok() { console.log('oops'); return 1; }\n",
                );
                await indexRepo(repo);

                let outRatchetFail = "";
                const rcRatchetFail = await runHealthCli(["--diff", "--ratchet", "--json"], {
                    repoRoot: repo,
                    stdout: (s) => {
                        outRatchetFail += s;
                    },
                    stderr: () => {},
                });
                assert.equal(rcRatchetFail, 1, "plexer health --diff --ratchet must fail on newly introduced findings");
                const parsedFail = JSON.parse(outRatchetFail);
                assert.equal(parsedFail.ratchet.active, true);
                assert.equal(parsedFail.ratchet.passed, false);
            });
        });
    });

    describe("Worker 5 — Finding #30: Symmetric pre-image floating_promise in runHealthCheck", () => {
        it("does not misclassify a pre-existing floating_promise on a touched line as introduced", async () => {
            await withTempDirAsync("plexer-preimage-fp-", async (repo) => {
                initGitRepo(repo);
                mkdirSync(join(repo, "src"), { recursive: true });
                writeFileSync(join(repo, "package.json"), JSON.stringify({ name: "fp-demo", dependencies: {} }));
                writeFileSync(
                    join(repo, "src", "worker.js"),
                    [
                        "export async function flushQueue(tag) {",
                        "    return tag;",
                        "}",
                        "export function trigger() {",
                        "    flushQueue('before');",
                        "    return true;",
                        "}",
                        "",
                    ].join("\n"),
                );
                gitCommitAll(repo, "initial with pre-existing floating promise");
                await indexRepo(repo);

                // Modify the exact line that already has the pre-existing floating_promise
                writeFileSync(
                    join(repo, "src", "worker.js"),
                    [
                        "export async function flushQueue(tag) {",
                        "    return tag;",
                        "}",
                        "export function trigger() {",
                        "    flushQueue('after');",
                        "    return true;",
                        "}",
                        "",
                    ].join("\n"),
                );
                await indexRepo(repo);

                const checkRes = await runHealthCheck(repo, { ratchet: true, newOnly: true });
                const fpFindings = checkRes.findings.filter((f) => f.rule === "floating_promise");
                assert.ok(
                    fpFindings.length >= 1,
                    "post-image should still detect the floating_promise on the touched line",
                );
                assert.equal(
                    fpFindings.every((f) => f.introduced === false),
                    true,
                    "pre-existing floating_promise must be classified as introduced: false",
                );
                assert.equal(checkRes.introducedCount, 0);
                assert.equal(checkRes.ratchet.passed, true);
            });
        });
    });

    describe("Worker 5 — Finding #31: No over_exported/dead_export on methods of exported classes", () => {
        it("reports unused exported class once without emitting bogus findings on its methods", () => {
            const graph = {
                nodes: [
                    { id: "file:src/widget.js", kind: "file", path: "src/widget.js", name: "widget.js", lang: "js" },
                    { id: "file:src/main.js", kind: "file", path: "src/main.js", name: "main.js", lang: "js" },
                    {
                        id: "sym:src/widget.js::liveHelper",
                        kind: "function",
                        path: "src/widget.js",
                        name: "liveHelper",
                        exported: true,
                        span: "L1-L2",
                    },
                    {
                        id: "sym:src/widget.js::Widget",
                        kind: "class",
                        path: "src/widget.js",
                        name: "Widget",
                        exported: true,
                        span: "L3-L12",
                    },
                    {
                        id: "sym:src/widget.js::Widget.hitTest",
                        kind: "method",
                        path: "src/widget.js",
                        name: "hitTest",
                        exported: true,
                        span: "L5-L8",
                    },
                    {
                        id: "sym:src/widget.js::Widget.computeLayout",
                        kind: "method",
                        path: "src/widget.js",
                        name: "computeLayout",
                        exported: true,
                        owner: "Widget",
                        span: "L9-L11",
                    },
                    {
                        id: "sym:src/main.js::boot",
                        kind: "function",
                        path: "src/main.js",
                        name: "boot",
                        exported: true,
                        span: "L2-L4",
                    },
                ],
                edges: [
                    { source: "file:src/main.js", target: "file:src/widget.js", relation: "imports" },
                    { source: "sym:src/main.js::boot", target: "sym:src/widget.js::liveHelper", relation: "calls" },
                    {
                        source: "sym:src/widget.js::Widget.computeLayout",
                        target: "sym:src/widget.js::Widget.hitTest",
                        relation: "calls",
                    },
                ],
            };
            const fileContents = new Map([
                [
                    "src/widget.js",
                    [
                        "export function liveHelper() { return 1; }",
                        "",
                        "export class Widget {",
                        "  constructor() {}",
                        "  hitTest(x) {",
                        "    return x > 0;",
                        "  }",
                        "  computeLayout() {",
                        "    return this.hitTest(1);",
                        "  }",
                        "}",
                        "const local = new Widget();",
                        "local.computeLayout();",
                        "",
                    ].join("\n"),
                ],
                [
                    "src/main.js",
                    'import { liveHelper } from "./widget.js";\nexport function boot() {\n  return liveHelper();\n}\n',
                ],
            ]);

            const gm = runGraphMetrics(graph, { fileContents });
            const methodFindings = gm.findings.filter(
                (f) =>
                    (f.rule === "over_exported" || f.rule === "dead_export") &&
                    (f.symbol === "hitTest" || f.symbol === "computeLayout"),
            );
            assert.deepEqual(methodFindings, [], "class methods must never emit over_exported or dead_export");
            assert.ok(
                gm.findings.some(
                    (f) => (f.rule === "over_exported" || f.rule === "dead_export") && f.symbol === "Widget",
                ),
                "enclosing unreferenced class Widget should still be reported once",
            );
        });
    });

    describe("Worker 5 — Finding #32 & Q11: Treemap race guards & spatial.js split", () => {
        it("prevents stale res.json() overwrite and error clobber in ensureTreemapLoaded, and avoids SSE double-fetch", async () => {
            const appSrc = readFileSync(new URL("../../src/viewer/app.js", import.meta.url), "utf8");
            assert.equal(
                /if\s*\(applyCodeGraphDelta\(delta\)\)\s*\{[\s\S]*?ensureTreemapLoaded\(true\)/.test(appSrc),
                false,
                "SSE delta branch must not duplicate ensureTreemapLoaded(true) after clearReloadCaches() + rebuildActiveView(false)",
            );

            // Minimal DOM stubs for importing treemap.js and state.js directly as ESM
            const prevDoc = globalThis.document;
            const prevWin = globalThis.window;
            const prevFetch = globalThis.fetch;
            const elById = new Map();
            const makeEl = (id = "") => {
                const node = {
                    id,
                    classList: {
                        add() {},
                        remove() {},
                        toggle() {},
                        contains() {
                            return false;
                        },
                    },
                    style: {},
                    children: [],
                    innerHTML: "",
                    textContent: "",
                    value: "",
                    dataset: {},
                    disabled: false,
                    clientWidth: 800,
                    clientHeight: 600,
                    addEventListener() {},
                    removeEventListener() {},
                    appendChild() {},
                    setAttribute() {},
                    querySelector(sel) {
                        const key = sel.startsWith("#") ? sel.slice(1) : sel;
                        if (!elById.has(key)) elById.set(key, makeEl(key));
                        return elById.get(key);
                    },
                    querySelectorAll() {
                        return [];
                    },
                    getContext() {
                        return {};
                    },
                    getBoundingClientRect() {
                        return { left: 0, top: 0, width: 800, height: 600 };
                    },
                };
                return node;
            };
            const rootEl = makeEl("treemap-root");
            elById.set("treemap-root", rootEl);
            globalThis.document = {
                getElementById: (id) => {
                    if (!elById.has(id)) elById.set(id, makeEl(id));
                    return elById.get(id);
                },
                createElement: () => makeEl(),
                documentElement: { classList: { contains: () => false } },
            };
            globalThis.window = {
                innerWidth: 800,
                innerHeight: 600,
                devicePixelRatio: 1,
                addEventListener() {},
                removeEventListener() {},
            };

            const makePayload = (fileName) => ({
                meta: { scanned: true, scan_count: 1, open_issues: 1 },
                scores: { scanned: true, objective: 92 },
                tree: {
                    name: "repo",
                    path: "",
                    kind: "dir",
                    loc: 100,
                    file_count: 1,
                    open_issues: 1,
                    children: [
                        {
                            name: fileName,
                            path: `src/${fileName}`,
                            kind: "file",
                            loc: 100,
                            open_issues: 1,
                            zone: "production",
                            rules: {},
                        },
                    ],
                },
            });

            let deferred1Json;
            let deferred1Reject;
            let callIndex = 0;
            globalThis.fetch = () => {
                callIndex++;
                if (callIndex === 1) {
                    return Promise.resolve({
                        ok: true,
                        json: () =>
                            new Promise((res) => {
                                deferred1Json = res;
                            }),
                    });
                }
                if (callIndex === 2) {
                    return Promise.resolve({
                        ok: true,
                        json: () => Promise.resolve(makePayload("fresh-B.js")),
                    });
                }
                if (callIndex === 3) {
                    return new Promise((_res, rej) => {
                        deferred1Reject = rej;
                    });
                }
                return Promise.resolve({
                    ok: true,
                    json: () => Promise.resolve(makePayload("fresh-D.js")),
                });
            };

            try {
                const stateMod = await import(pathToFileURL(join(process.cwd(), "src/viewer/state.js")).href);
                const treemapMod = await import(pathToFileURL(join(process.cwd(), "src/viewer/treemap.js")).href);
                stateMod.el.treemapRoot = rootEl;
                stateMod.state.activeTab = stateMod.VIEWER_TABS.TREEMAP;

                // Race 1: req1 resolves headers first, req2 completes with fresh-B.js, then req1.json() resolves with stale-A.js
                const p1 = treemapMod.ensureTreemapLoaded(true);
                await Promise.resolve();
                const p2 = treemapMod.ensureTreemapLoaded(true);
                await p2;
                const vp = elById.get("ntm-viewport");
                assert.match(vp.innerHTML, /src\/fresh-B\.js/);
                deferred1Json(makePayload("stale-A.js"));
                await p1;
                treemapMod.renderNativeTreemap();
                assert.match(vp.innerHTML, /src\/fresh-B\.js/, "stale res.json() must not overwrite newer payload");
                assert.doesNotMatch(vp.innerHTML, /stale-A\.js/);

                // Race 2: req3 rejects AFTER req4 succeeds -> must not clobber live payload to null
                const p3 = treemapMod.ensureTreemapLoaded(true);
                const p4 = treemapMod.ensureTreemapLoaded(true);
                await p4;
                assert.match(vp.innerHTML, /src\/fresh-D\.js/);
                deferred1Reject(new Error("aborted stale request"));
                await p3;
                treemapMod.renderNativeTreemap();
                assert.match(vp.innerHTML, /src\/fresh-D\.js/, "stale rejection must not wipe live tmState.payload");
                assert.doesNotMatch(vp.innerHTML, /Treemap unavailable/);
            } finally {
                if (prevDoc === undefined) delete globalThis.document;
                else globalThis.document = prevDoc;
                if (prevWin === undefined) delete globalThis.window;
                else globalThis.window = prevWin;
                if (prevFetch === undefined) delete globalThis.fetch;
                else globalThis.fetch = prevFetch;
            }
        });

        it("splits src/viewer/spatial.js cleanly into quadtree.js and layout.js in VIEWER_ESM_ORDER", () => {
            assert.equal(
                existsSync(new URL("../../src/viewer/spatial.js", import.meta.url)),
                false,
                "spatial.js must be removed",
            );
            assert.equal(
                existsSync(new URL("../../src/viewer/quadtree.js", import.meta.url)),
                true,
                "quadtree.js must exist",
            );
            assert.equal(
                existsSync(new URL("../../src/viewer/layout.js", import.meta.url)),
                true,
                "layout.js must exist",
            );

            assert.equal(VIEWER_ESM_ORDER.includes("spatial.js"), false);
            const qtIdx = VIEWER_ESM_ORDER.indexOf("quadtree.js");
            const layoutIdx = VIEWER_ESM_ORDER.indexOf("layout.js");
            assert.ok(qtIdx >= 0 && layoutIdx > qtIdx, "quadtree.js must precede layout.js in VIEWER_ESM_ORDER");
        });
    });
});

describe("sidecar: MCP and viz decisions", () => {
    const REPO_ROOT = resolve(import.meta.dirname, "..", "..");
    const CLEANUP_DIRS = [];

    function makeTempDir(prefix) {
        const dir = mkdtempSync(join(tmpdir(), prefix));
        CLEANUP_DIRS.push(dir);
        return dir;
    }

    after(() => {
        for (const d of CLEANUP_DIRS) {
            rmSync(d, { recursive: true, force: true });
        }
    });

    describe("Decisions Q1, Q2, Q3, Q4, Q21b — Semver, Default viewerDir, MCP Edit Parity, Treemap API Cleanup & Safe ESM Bundling", () => {
        it("Q1: keeps package.json and plugin.json versions in sync and src/index.d.ts viz types aligned", () => {
            const pkg = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8"));
            const plugin = JSON.parse(readFileSync(join(REPO_ROOT, "plugin.json"), "utf8"));
            assert.match(pkg.version, /^\d+\.\d+\.\d+(?:[-+][^\s]+)?$/, "package.json version must be valid semver");
            assert.equal(plugin.version, pkg.version, "plugin.json version must stay synced with package.json");
            assert.deepEqual(pkg.release?.versions, ["plugin.json"], "release automation must keep plugin.json synced");

            const dts = readFileSync(join(REPO_ROOT, "src", "index.d.ts"), "utf8");
            assert.match(dts, /export interface VizServerOptions \{[\s\S]*?viewerDir\?: string;/);
            assert.match(dts, /export interface ExportVizOptions \{[\s\S]*?viewerDir\?: string;/);
            assert.match(dts, /export interface ExportVizResult \{[\s\S]*?hasTreemap: boolean;/);
        });

        it("Q2 + Q4: startVizServer works without viewerDir, serves /api/treemap-data, and returns 404 on removed /api/treemap", async () => {
            assert.equal(
                "renderHealthTreemapHtml" in vizServe,
                false,
                "renderHealthTreemapHtml must be removed from serve.js",
            );
            assert.equal(
                "getCachedTreemapPayload" in vizServe,
                false,
                "getCachedTreemapPayload must be removed from serve.js",
            );

            const repo = makeTempDir("plexer-dec-viz-");
            mkdirSync(join(repo, "src"), { recursive: true });
            writeFileSync(
                join(repo, "src", "calc.js"),
                "export function doubleValue(n) {\n    return n * 2;\n}\n",
                "utf8",
            );
            await buildGraph(repo, { force: true });
            await runHealthScan(repo, { save: true });

            // Q2: startVizServer without viewerDir defaults to bundled src/viewer/
            const srv = await startVizServer({
                root: repo,
                contextDir: join(repo, "plexer"),
                port: 0,
            });
            try {
                const indexRes = await fetch(`${srv.url}/`);
                assert.equal(
                    indexRes.status,
                    200,
                    "GET / must serve bundled viewer index.html without explicit viewerDir",
                );
                const indexHtml = await indexRes.text();
                assert.ok(indexHtml.includes('id="treemap-root"'), "index.html must be the bundled viewer HTML");

                const appJsRes = await fetch(`${srv.url}/app.js`);
                assert.equal(appJsRes.status, 200, "GET /app.js must serve bundled viewer module");

                // Q4: /api/treemap-data works with ETag/304, while legacy /api/treemap returns 404
                const tmData = await fetch(`${srv.url}/api/treemap-data`);
                assert.equal(tmData.status, 200, "/api/treemap-data must return 200");
                const etag = tmData.headers.get("etag");
                assert.ok(etag, "/api/treemap-data must emit ETag");
                const body = await tmData.json();
                assert.ok(
                    body?.tree && body.tree.file_count >= 1,
                    "/api/treemap-data must return treemap tree payload",
                );

                const tm304 = await fetch(`${srv.url}/api/treemap-data`, { headers: { "If-None-Match": etag } });
                assert.equal(tm304.status, 304, "/api/treemap-data must return 304 on matching ETag");

                const legacyHtml = await fetch(`${srv.url}/api/treemap`);
                assert.equal(legacyHtml.status, 404, "GET /api/treemap must return 404");

                const legacyJson = await fetch(`${srv.url}/api/treemap?format=json`);
                assert.equal(legacyJson.status, 404, "GET /api/treemap?format=json must return 404");
            } finally {
                await srv.close();
            }

            // Sidecar also removes /api/treemap while keeping /api/treemap-data
            const sidecar = createSidecarHandlers({ allowedRoots: [repo], strictWs: true });
            assert.equal(sidecar.apis["/api/treemap"], undefined, "sidecar must not expose /api/treemap");
            const sidecarTm = sidecar.apis["/api/treemap-data"]({ ws: repo });
            assert.equal(sidecarTm.status, 200, "sidecar /api/treemap-data must return 200");
        });

        it("Q2 + Q21b: exportViz works without viewerDir and produces a vm.Script-valid inline bundle without corrupting literals/regexes", async () => {
            const repo = makeTempDir("plexer-dec-export-");
            mkdirSync(join(repo, "src"), { recursive: true });
            writeFileSync(
                join(repo, "src", "service.js"),
                "export function pingService() {\n    return 'pong';\n}\n",
                "utf8",
            );
            await buildGraph(repo, { force: true });
            await runHealthScan(repo, { save: true });

            const outDir = makeTempDir("plexer-dec-export-out-");
            // Omit viewerDir to test Q2 default resolution
            const res = exportViz({
                contextDir: join(repo, "plexer"),
                outDir,
                repoName: "decisions-export",
            });
            assert.equal(existsSync(res.file), true, "exportViz must write index.html without explicit viewerDir");
            assert.equal(res.hasTreemap, true);

            const html = readFileSync(res.file, "utf8");
            const scriptMatch = html.match(/<script type="module">\r?\n([\s\S]*?)\r?\n<\/script>/);
            assert.ok(scriptMatch, 'exported HTML must contain inline <script type="module"> bundle');
            const scriptBody = scriptMatch[1].replace(/<\\\/script/gi, "</script");
            assert.doesNotThrow(
                () => new vm.Script(scriptBody, { filename: "exported-viewer-bundle.js" }),
                "extracted inline <script> bundle must parse cleanly via vm.Script with zero syntax or identifier-collision errors",
            );

            // Lexical stripModuleDirectives edge cases: multiline imports/exports, export default, literals, regexes, comments
            const synthetic = [
                "import {",
                "  alpha,",
                "  beta as localBeta,",
                '} from "./state.js";',
                'import defaultOnly, { gamma } from "./other.js";',
                'import "./side-effect.js";',
                'export * from "./reexp.js";',
                "export {",
                "  alpha,",
                "  gamma",
                "};",
                'export { delta } from "./delta.js";',
                'export const strGuard = "import { x } from \\"./fake.js\\";\\nexport const y = 1;";',
                "export const tplGuard = `",
                'import { fake } from "./nope.js";',
                '${`nested ${"export default 99"}`}',
                "export function fakeFn() {}",
                "`;",
                'export const reGuard = /import \\{ a \\} from "\\.\\/re\\.js"|export default /g;',
                "/* multiline comment",
                'import { inComment } from "./comment.js";',
                "export const commentVal = 1;",
                "*/",
                "export function checkMeta(obj) {",
                "  return obj.export + obj.import;",
                "}",
                "export default function namedDefault() { return 42; }",
                "const anonHolder = (() => 1)();",
                "export default { ok: true, count: anonHolder };",
            ].join("\n");

            const stripped = stripModuleDirectives(synthetic, 0);
            assert.doesNotThrow(
                () => new vm.Script(stripped, { filename: "synthetic-strip.js" }),
                "stripped synthetic module must compile cleanly via vm.Script",
            );
            const ctx = vm.createContext({});
            const evalRes = vm.runInContext(
                `${stripped}\n({ strGuard, tplGuard, reGuard, checkMeta, namedDefault });`,
                ctx,
            );
            assert.equal(evalRes.strGuard, 'import { x } from "./fake.js";\nexport const y = 1;');
            assert.ok(evalRes.tplGuard.includes('import { fake } from "./nope.js";'));
            assert.ok(evalRes.tplGuard.includes("export default 99"));
            assert.ok(evalRes.tplGuard.includes("export function fakeFn() {}"));
            assert.equal(Object.prototype.toString.call(evalRes.reGuard), "[object RegExp]");
            assert.equal(evalRes.reGuard.test('import { a } from "./re.js"'), true);
            assert.equal(evalRes.checkMeta({ export: 10, import: 5 }), 15);
            assert.equal(evalRes.namedDefault(), 42);
        });

        it("Q3: MCP plexer_edit supports action: 'move' (dry-run, apply, root confinement) and patch insert_before / insert_after", async () => {
            const editSchema = CODE_MODE_TOOLS.find((t) => t.name === "plexer_edit");
            assert.ok(editSchema, "CODE_MODE_TOOLS must include plexer_edit");
            assert.deepEqual(editSchema.inputSchema.properties.action.enum, ["patch", "rename", "move", "refactor"]);
            for (const prop of ["from", "to", "insert_before", "insert_after", "mode"]) {
                assert.ok(prop in editSchema.inputSchema.properties, `plexer_edit schema must declare "${prop}"`);
            }
            assert.ok(codeModeMcpInstructions().includes("patch | rename | move"));

            const repo = makeTempDir("plexer-dec-mcp-edit-");
            mkdirSync(join(repo, "src", "old"), { recursive: true });
            writeFileSync(
                join(repo, "src", "old", "math.js"),
                ["export function add(a, b) {", "    return a + b;", "}"].join("\n") + "\n",
                "utf8",
            );
            writeFileSync(
                join(repo, "src", "consumer.js"),
                [
                    'import { add } from "./old/math.js";',
                    "",
                    "export function runSum() {",
                    "    return add(2, 3);",
                    "}",
                ].join("\n") + "\n",
                "utf8",
            );
            await buildGraph(repo, { force: true });

            // 1. patch insert_before & insert_after
            const insBefore = await callTool(repo, "plexer_edit", {
                action: "patch",
                target: "src/old/math.js:add",
                body: "export function beforeAdd() { return 0; }",
                insert_before: true,
            });
            assert.equal(insBefore.isError, false, `insert_before failed: ${insBefore.text}`);
            const afterBeforeText = readFileSync(join(repo, "src", "old", "math.js"), "utf8");
            assert.ok(
                afterBeforeText.indexOf("function beforeAdd") < afterBeforeText.indexOf("function add"),
                "insert_before must insert code before target symbol while keeping target intact",
            );

            const insAfter = await callTool(repo, "plexer_edit", {
                action: "patch",
                target: "src/old/math.js:add",
                body: "export function afterAdd() { return 1; }",
                insert_after: true,
            });
            assert.equal(insAfter.isError, false, `insert_after failed: ${insAfter.text}`);
            const afterBothText = readFileSync(join(repo, "src", "old", "math.js"), "utf8");
            assert.ok(
                afterBothText.indexOf("function add") < afterBothText.indexOf("function afterAdd"),
                "insert_after must insert code after target symbol while keeping target intact",
            );

            // Conflicting flags rejected
            const conflict = await callTool(repo, "plexer_edit", {
                action: "patch",
                target: "src/old/math.js:add",
                body: "const x = 1;",
                insert_before: true,
                insert_after: true,
            });
            assert.equal(conflict.isError, true, "combining insert_before and insert_after must fail");

            // 2. move dry-run (must not modify files on disk)
            const moveDry = await callTool(repo, "plexer_edit", {
                action: "move",
                from: "src/old/math.js",
                to: "src/lib/math.js",
                dry_run: true,
            });
            assert.equal(moveDry.isError, false, `move dry-run failed: ${moveDry.text}`);
            assert.match(moveDry.text, /\[dry-run\] moved src\/old\/math\.js -> src\/lib\/math\.js/);
            assert.ok(moveDry.text.includes("src/consumer.js"), "dry-run must report rewritten importer");
            assert.equal(existsSync(join(repo, "src", "old", "math.js")), true, "dry-run must not move source file");
            assert.equal(
                existsSync(join(repo, "src", "lib", "math.js")),
                false,
                "dry-run must not create destination file",
            );

            // 3. move repo root confinement guard
            const moveEscape = await callTool(repo, "plexer_edit", {
                action: "move",
                from: "src/old/math.js",
                to: "../escaped.js",
            });
            assert.equal(moveEscape.isError, true, "move outside repo root must be rejected");

            // 4. move apply (moves file, rewrites importer, refreshes graph)
            const moveApply = await callTool(repo, "plexer_edit", {
                action: "move",
                from: "src/old/math.js",
                to: "src/lib/math.js",
                dryRun: false,
            });
            assert.equal(moveApply.isError, false, `move apply failed: ${moveApply.text}`);
            assert.match(moveApply.text, /^moved src\/old\/math\.js -> src\/lib\/math\.js/);
            assert.equal(existsSync(join(repo, "src", "old", "math.js")), false, "old file must be moved");
            assert.equal(existsSync(join(repo, "src", "lib", "math.js")), true, "destination file must exist");

            const rewrittenConsumer = readFileSync(join(repo, "src", "consumer.js"), "utf8");
            assert.ok(
                rewrittenConsumer.includes('from "./lib/math.js"'),
                `consumer import must be rewritten to ./lib/math.js, got:\n${rewrittenConsumer}`,
            );

            // Graph must reflect the moved file immediately
            const readMoved = await callTool(repo, "plexer_read", { spans: "src/lib/math.js:add" });
            assert.equal(readMoved.isError, false, `graph must index moved symbol: ${readMoved.text}`);
            assert.ok(readMoved.text.includes("return a + b;"));
        });
    });
});

describe("sidecar: viz transport", () => {
    const CLEANUP_DIRS = [];
    const VIEWER_DIR = fileURLToPath(new URL("../../src/viewer/", import.meta.url));

    function makeTempDir(prefix) {
        const dir = mkdtempSync(join(tmpdir(), prefix));
        CLEANUP_DIRS.push(dir);
        return dir;
    }

    function initGitCommit(repoDir, msg = "init") {
        execFileSync("git", ["init", "-q"], { cwd: repoDir });
        execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repoDir });
        execFileSync("git", ["config", "user.name", "Test User"], { cwd: repoDir });
        execFileSync("git", ["add", "."], { cwd: repoDir });
        execFileSync("git", ["commit", "-qm", msg], { cwd: repoDir });
    }

    function rawHttpGet(port, path, headers = {}) {
        return new Promise((resolveReq, rejectReq) => {
            const req = httpRequest({ hostname: "127.0.0.1", port, path, method: "GET", headers }, (res) => {
                const chunks = [];
                res.on("data", (c) => chunks.push(c));
                res.on("end", () => {
                    resolveReq({
                        status: res.statusCode,
                        headers: res.headers,
                        body: Buffer.concat(chunks).toString("utf8"),
                    });
                });
            });
            req.on("error", rejectReq);
            req.end();
        });
    }

    after(() => {
        for (const d of CLEANUP_DIRS) {
            rmSync(d, { recursive: true, force: true });
        }
    });

    describe("Wave 5: Visualizer, Sidecar, Context-Graph & Benchmark Tooling", () => {
        it("rejects portless Host: localhost, removes /api/treemap (404), and caches /api/code-graph + /api/treemap-data with ETag/304 in serve.js", async () => {
            const repo = makeTempDir("plexer-w5-serve-");
            mkdirSync(join(repo, "src"), { recursive: true });
            writeFileSync(join(repo, "src", "alpha.js"), "export function alpha() { return 1; }\n", "utf8");
            initGitCommit(repo);
            await buildGraph(repo, { force: true });
            await runHealthScan(repo, { save: true });

            const srv = await startVizServer({
                root: repo,
                contextDir: join(repo, "plexer"),
                viewerDir: VIEWER_DIR,
                port: 0,
            });
            try {
                const portless = await rawHttpGet(srv.port, "/api/code-graph", { Host: "localhost" });
                assert.equal(portless.status, 403, "portless Host: localhost must be rejected with 403");

                const badPort = await rawHttpGet(srv.port, "/api/code-graph", { Host: "127.0.0.1:9999" });
                assert.equal(badPort.status, 403, "mismatched port Host header must be rejected with 403");

                const cg1 = await rawHttpGet(srv.port, "/api/code-graph", { Host: `localhost:${srv.port}` });
                assert.equal(cg1.status, 200);
                assert.ok(cg1.headers.etag, "/api/code-graph must emit an ETag");
                const cg304 = await rawHttpGet(srv.port, "/api/code-graph", {
                    Host: `127.0.0.1:${srv.port}`,
                    "If-None-Match": cg1.headers.etag,
                });
                assert.equal(cg304.status, 304, "/api/code-graph must return 304 on matching ETag");

                const legacyTm = await rawHttpGet(srv.port, "/api/treemap", { Host: `127.0.0.1:${srv.port}` });
                assert.equal(legacyTm.status, 404, "legacy /api/treemap HTML stub must return 404");

                const tm1 = await rawHttpGet(srv.port, "/api/treemap-data", { Host: `127.0.0.1:${srv.port}` });
                assert.equal(tm1.status, 200);
                assert.ok(tm1.headers.etag, "/api/treemap-data must emit an ETag");
                const tm304 = await rawHttpGet(srv.port, "/api/treemap-data", {
                    Host: `127.0.0.1:${srv.port}`,
                    "If-None-Match": tm1.headers.etag,
                });
                assert.equal(tm304.status, 304, "/api/treemap-data must return 304 on matching ETag");

                const cacheEntry1 = getCachedCodeGraphPayload(join(repo, "plexer"));
                const cacheEntry2 = getCachedCodeGraphPayload(join(repo, "plexer"));
                assert.strictEqual(
                    cacheEntry1,
                    cacheEntry2,
                    "code-graph cache must return identical cached entry when unchanged",
                );

                const tmCache1 = getCachedTreemapDataPayload(repo, join(repo, "plexer"));
                const tmCache2 = getCachedTreemapDataPayload(repo, join(repo, "plexer"));
                assert.strictEqual(
                    tmCache1,
                    tmCache2,
                    "treemap-data cache must return identical cached entry when unchanged",
                );
            } finally {
                await srv.close();
            }
        });

        it("omits treemap HTML/JSON in exportViz when explicit tabs exclude treemap", async () => {
            const repo = makeTempDir("plexer-w5-export-");
            mkdirSync(join(repo, "src"), { recursive: true });
            writeFileSync(join(repo, "src", "item.ts"), "export function runItem(): number { return 42; }\n", "utf8");
            initGitCommit(repo);
            await buildGraph(repo, { force: true });
            await runHealthScan(repo, { save: true });

            const outNoTm = makeTempDir("plexer-w5-export-notm-");
            const resNoTm = exportViz({
                contextDir: join(repo, "plexer"),
                viewerDir: VIEWER_DIR,
                outDir: outNoTm,
                repoName: "demo",
                tabs: ["context"],
            });
            const pageNoTm = readFileSync(resNoTm.file, "utf8");
            assert.ok(pageNoTm.includes("treemapData: null"), "non-treemap export must not embed treemap data");
            assert.equal(
                pageNoTm.includes('id="tree-data"'),
                false,
                "non-treemap export must not duplicate treemap tree-data JSON",
            );
        });

        it("fixes sidecar env root parsing, sub-repo authorization with indexed ancestor, caching, and shutdown hooks", async () => {
            assert.deepEqual(parseEnvWorkspacePaths({ ANTIGRAVITY_WORKSPACE_PATHS: "/repo/a:/repo/b" }), [
                "/repo/a",
                "/repo/b",
            ]);
            assert.deepEqual(parseEnvWorkspacePaths({ ANTIGRAVITY_WORKSPACE_PATHS: "file:///repo/a,file:///repo/b" }), [
                "file:///repo/a",
                "file:///repo/b",
            ]);

            const parent = makeTempDir("plexer-w5-parent-");
            const subrepo = join(parent, "packages", "subapp");
            mkdirSync(join(parent, "src"), { recursive: true });
            mkdirSync(join(subrepo, "src"), { recursive: true });
            writeFileSync(join(parent, "src", "root.js"), "export function rootFn() { return 1; }\n", "utf8");
            writeFileSync(join(subrepo, "src", "sub.js"), "export function subFn() { return 2; }\n", "utf8");
            initGitCommit(parent);
            await buildGraph(parent, { force: true });
            await buildGraph(subrepo, { force: true });
            await runHealthScan(subrepo, { save: true });

            class MockResponse {
                constructor(body, init = {}) {
                    this.body = body;
                    this.contentType = init.contentType || "text/plain";
                    this.status = init.status ?? 200;
                    this.headers = init.headers || {};
                }
            }
            const handlers = createSidecarHandlers({
                ResponseClass: MockResponse,
                allowedRoots: [subrepo],
                strictWs: true,
            });

            const allowed = handlers.apis["/api/rev"]({ ws: join(subrepo, "src", "sub.js") });
            assert.equal(
                allowed.status,
                undefined,
                "valid sub-repo inside allowedRoots must not return 403 even when ancestor has plexer index",
            );
            assert.ok(allowed.rev, "valid sub-repo must return rev");

            const rejectedParent = handlers.apis["/api/rev"]({ ws: parent });
            assert.equal(rejectedParent.status, 403, "ancestor outside allowedRoots must still be rejected with 403");

            const cgResp = handlers.apis["/api/code-graph"]({ ws: subrepo });
            assert.equal(cgResp.status, 200);
            assert.ok(cgResp.headers.etag, "sidecar /api/code-graph must include ETag");

            assert.equal(
                handlers.apis["/api/treemap"],
                undefined,
                "sidecar must not expose legacy /api/treemap HTML stub",
            );
            const tmResp = handlers.apis["/api/treemap-data"]({ ws: subrepo });
            assert.equal(tmResp.status, 200);
            assert.ok(tmResp.headers.etag, "sidecar /api/treemap-data must include ETag");

            // Verify attachDaemonShutdownHooks calls close() and removes socket on SIGTERM
            const fakeSockDir = makeTempDir("plexer-w5-sock-");
            const fakeSock = join(fakeSockDir, "daemon.sock");
            writeFileSync(fakeSock, "", "utf8");
            let closed = false;
            let exitCode = null;
            const fakeProc = new EventEmitter();
            fakeProc.exit = (code) => {
                exitCode = code;
            };
            const fakeDaemon = {
                socketPath: fakeSock,
                alreadyRunning: false,
                close: async () => {
                    closed = true;
                },
            };
            attachDaemonShutdownHooks(fakeDaemon, fakeProc);
            fakeProc.emit("SIGTERM", "SIGTERM");
            await new Promise((r) => setTimeout(r, 20));
            assert.equal(closed, true, "SIGTERM shutdown hook must call daemon.close()");
            assert.equal(existsSync(fakeSock), false, "SIGTERM shutdown hook must clean up daemon socket");
            assert.equal(exitCode, 143);
        });

        it("supports skipBrainScan, stale >24h roster pruning, incremental transcript offset, and _outEdges in context-graph.js", async () => {
            const appData = makeTempDir("plexer-w5-cg-app-");
            const coordId = "coord-w5";
            const workerId = "worker-w5";
            const swarmDir = join(appData, "brain", coordId, ".system_generated", "swarm");
            mkdirSync(swarmDir, { recursive: true });
            const membersPath = join(swarmDir, "members.json");
            writeFileSync(
                membersPath,
                JSON.stringify({
                    title: "W5",
                    members: { w1: { conversation_id: workerId, role: "worker", state: "working" } },
                }),
                "utf8",
            );

            assert.equal(
                locateSwarmRoster(workerId, { appDataDirs: [appData], skipBrainScan: true }),
                null,
                "skipBrainScan: true must skip brain sweep when directMembers is absent",
            );
            const foundFresh = locateSwarmRoster(workerId, [appData]);
            assert.equal(foundFresh?.coordinatorId, coordId, "fresh worker roster must still resolve");

            // Mark members.json stale (> 25 hours old) and verify it is pruned on next brain scan
            const staleDate = new Date(Date.now() - 25 * 60 * 60 * 1000);
            utimesSync(membersPath, staleDate, staleDate);
            utimesSync(join(appData, "brain"), new Date(Date.now() + 1000), new Date(Date.now() + 1000));
            assert.equal(
                locateSwarmRoster(workerId, [appData]),
                null,
                "stale (>24h) swarm roster entries must be ignored",
            );

            // Incremental transcript offset + _outEdges file edge generation
            const repo = makeTempDir("plexer-w5-cg-repo-");
            mkdirSync(join(repo, "src"), { recursive: true });
            writeFileSync(
                join(repo, "src", "a.js"),
                'import { b } from "./b.js";\nexport function a() { return b(); }\n',
                "utf8",
            );
            writeFileSync(join(repo, "src", "b.js"), "export function b() { return 1; }\n", "utf8");
            initGitCommit(repo);
            await buildGraph(repo, { force: true });

            const txAppData = makeTempDir("plexer-w5-tx-app-");
            const txCoord = "coord-tx";
            const txWorker = "worker-tx";
            mkdirSync(join(txAppData, "brain", txCoord, ".system_generated", "swarm"), { recursive: true });
            writeFileSync(
                join(txAppData, "brain", txCoord, ".system_generated", "swarm", "members.json"),
                JSON.stringify({
                    title: "Incremental",
                    members: { alpha: { conversation_id: txWorker, role: "author", state: "working" } },
                }),
                "utf8",
            );
            const txLog = join(txAppData, "brain", txWorker, ".system_generated", "logs", "transcript.jsonl");
            mkdirSync(join(txLog, ".."), { recursive: true });
            writeFileSync(
                txLog,
                JSON.stringify({ tool_calls: [{ name: "write_file", args: { Path: join(repo, "src", "a.js") } }] }) +
                    "\n",
                "utf8",
            );

            const cg1 = buildAgyContextGraph({ repoRoot: repo, sid: txCoord, appDataDirs: [txAppData] });
            assert.ok(cg1.nodes.some((n) => n.relFile === "src/a.js" && n.type === "changed"));

            // Append second line + partial incomplete line, then complete it
            writeFileSync(
                txLog,
                readFileSync(txLog, "utf8") +
                    JSON.stringify({ tool_calls: [{ name: "read_file", args: { Path: join(repo, "src", "b.js") } }] }) +
                    "\n" +
                    '{"tool_calls":[{"name":"read_file"',
                "utf8",
            );
            const cg2 = buildAgyContextGraph({ repoRoot: repo, sid: txCoord, appDataDirs: [txAppData] });
            assert.ok(
                cg2.nodes.some((n) => n.relFile === "src/a.js"),
                "incremental cache must preserve earlier touches",
            );
            assert.ok(
                cg2.nodes.some((n) => n.relFile === "src/b.js"),
                "incremental delta must parse newly appended line",
            );
            assert.ok(
                cg2.edges.some((e) => e.source.includes("src/a.js") && e.target.includes("src/b.js")),
                "_outEdges must link active files",
            );
        });

        it("uses iterative Tarjan SCC in decomposed viewer ESM modules without stack overflow on deep chains", () => {
            const stateSrc = readFileSync(new URL("../../src/viewer/state.js", import.meta.url), "utf8");
            const textLayoutSrc = readFileSync(new URL("../../src/viewer/text-layout.js", import.meta.url), "utf8");
            const transportSrc = readFileSync(new URL("../../src/viewer/transport.js", import.meta.url), "utf8");
            const layoutSrc = readFileSync(new URL("../../src/viewer/layout.js", import.meta.url), "utf8");
            const rendererSrc = readFileSync(new URL("../../src/viewer/renderer.js", import.meta.url), "utf8");
            const outlineSrc = readFileSync(new URL("../../src/viewer/outline.js", import.meta.url), "utf8");
            const sidecarSrc = readFileSync(new URL("../../src/viewer/sidecar.js", import.meta.url), "utf8");

            const match = stateSrc.match(/export function computeGraphCycles\(\) \{[\s\S]*?\n\}/);
            assert.ok(match, "computeGraphCycles must exist in src/viewer/state.js");
            assert.equal(
                /function strongConnect\b/.test(match[0]),
                false,
                "recursive strongConnect must be replaced with iterative stack",
            );
            const sccFnSrc = match[0].replace(/^export\s+/, "");

            const N = 3500;
            const nodes = [];
            const edges = [];
            const adjOut = new Map();
            for (let i = 0; i < N; i++) {
                const id = `n${i}`;
                nodes.push({ id });
                adjOut.set(id, i + 1 < N ? [`n${i + 1}`] : []);
                if (i + 1 < N) edges.push({ source: id, target: `n${i + 1}` });
            }
            // Add a 3-node cycle at the bottom of the 3500-node deep chain
            adjOut.get(`n${N - 1}`).push(`n${N - 3}`);
            edges.push({ source: `n${N - 1}`, target: `n${N - 3}` });

            const state = {
                nodes,
                edges,
                adjOut,
                cycleNodeIds: new Set(),
                cycleEdgeKeys: new Set(),
                highlightCycles: true,
            };
            const ctx = vm.createContext({ state, Map, Set, Array });
            vm.runInContext(`${sccFnSrc}; computeGraphCycles();`, ctx);
            assert.equal(state.cycleNodeIds.size, 3, "iterative Tarjan SCC must find the 3-node cycle at depth 3500");
            assert.ok(state.cycleNodeIds.has(`n${N - 1}`));
            assert.ok(state.cycleNodeIds.has(`n${N - 2}`));
            assert.ok(state.cycleNodeIds.has(`n${N - 3}`));
            assert.equal(state.cycleEdgeKeys.size, 3);

            // Also verify computeGraphCycles works when state.adjOut holds Set values (as in app.js)
            const setAdjOut = new Map();
            for (const [k, list] of adjOut) setAdjOut.set(k, new Set(list));
            state.adjOut = setAdjOut;
            state.highlightCycles = true;
            vm.runInContext(`computeGraphCycles();`, ctx);
            assert.equal(state.cycleNodeIds.size, 3, "computeGraphCycles must support Set neighbors in live viewer");
            assert.equal(state.cycleEdgeKeys.size, 3);

            // Verify viewer polling in-flight guard, EventSource teardown, LRU caps, quadtree physics rebuild, and lazy outline
            assert.match(
                sidecarSrc,
                /if \(!sidecarState\.active \|\| document\.hidden \|\| sidecarState\.revInFlight\) return;/,
            );
            assert.match(transportSrc, /window\.addEventListener\("beforeunload", closeEs\)/);
            assert.match(transportSrc, /window\.addEventListener\("pagehide", closeEs\)/);
            assert.match(stateSrc, /const MAX_LAYOUT_CACHE = \d+;/);
            assert.match(stateSrc, /const MAX_SOURCE_CACHE = \d+;/);
            assert.match(textLayoutSrc, /const MAX_PREPARED_CACHE = \d+;/);
            assert.match(layoutSrc, /export function layoutGraph\([^)]*\) \{[\s\S]*?buildSpatialQuadtree\(nodes\);/);
            assert.match(rendererSrc, /initOptionalWebGL2Pass/);
            assert.match(
                outlineSrc,
                /export function buildOutlineDirBodyHtml[\s\S]*?if \(!fileCollapsed\) \{\s*html\.push\(buildOutlineFileSymbolsHtml\(syms\)\);/,
            );
        });

        it("serves compact columnar gzip payload, /api/treemap-data JSON, ESM routes, and SSE incremental delta updates", async () => {
            const repo = makeTempDir("plexer-w5-delta-");
            mkdirSync(join(repo, "src"), { recursive: true });
            writeFileSync(join(repo, "src", "alpha.js"), "export function alphaOne() { return 1; }\n", "utf8");
            writeFileSync(
                join(repo, "src", "beta.js"),
                'import { alphaOne } from "./alpha.js";\nexport function betaCall() { return alphaOne(); }\n',
                "utf8",
            );
            initGitCommit(repo);
            await buildGraph(repo, { force: true });
            await runHealthScan(repo, { save: true });

            const srv = await startVizServer({
                root: repo,
                contextDir: join(repo, "plexer"),
                viewerDir: VIEWER_DIR,
                port: 0,
            });
            try {
                // 1. All decomposed ESM viewer modules must be served with CSP default-src 'self'
                for (const mod of [
                    "state.js",
                    "transport.js",
                    "quadtree.js",
                    "layout.js",
                    "lod.js",
                    "gl-renderer.js",
                    "renderer.js",
                    "outline.js",
                    "inspector.js",
                    "treemap.js",
                    "sidecar.js",
                    "app.js",
                ]) {
                    const r = await rawHttpGet(srv.port, `/${mod}`, { Host: `127.0.0.1:${srv.port}` });
                    assert.equal(r.status, 200, `/${mod} must return 200`);
                    assert.match(r.headers["content-type"] || "", /javascript/);
                }

                // 2. Columnar plexer-cg-v2 payload + round-trip decode fidelity
                const cgPlain = await rawHttpGet(srv.port, "/api/code-graph", { Host: `127.0.0.1:${srv.port}` });
                assert.equal(cgPlain.status, 200);
                const columnar = JSON.parse(cgPlain.body);
                assert.equal(columnar.format, "plexer-cg-v2");
                assert.ok(Array.isArray(columnar.paths) && columnar.nodes.n > 0);

                // transport.js imports state.js which touches document.getElementById; test decoder via VM with minimal DOM stub
                const vmCtx = vm.createContext({
                    document: {
                        getElementById: () => ({ getContext: () => ({}) }),
                        documentElement: { classList: { contains: () => false } },
                    },
                    window: { innerWidth: 1200 },
                    Map,
                    Set,
                    Array,
                    Object,
                    Number,
                    String,
                    Boolean,
                    Math,
                    Float32Array,
                    Uint32Array,
                    Uint16Array,
                    Uint8Array,
                    Int32Array,
                    URLSearchParams,
                });
                const stateSrc = readFileSync(join(VIEWER_DIR, "state.js"), "utf8")
                    .replace(/^\s*import\s+[\s\S]*?;\s*$/gm, "")
                    .replace(/^\s*export\s+(?=(?:async\s+)?function\b|const\b|let\b|var\b|class\b)/gm, "");
                const transportSrc = readFileSync(join(VIEWER_DIR, "transport.js"), "utf8")
                    .replace(/^\s*import\s+[\s\S]*?;\s*$/gm, "")
                    .replace(/^\s*export\s+(?=(?:async\s+)?function\b|const\b|let\b|var\b|class\b)/gm, "");
                vm.runInContext(`${stateSrc}\n${transportSrc}\nglobalThis.__decode = decodeCompactCodeGraph;`, vmCtx);
                const decoded = vmCtx.__decode(columnar);
                assert.ok(
                    decoded.nodes.some((n) => n.name === "alphaOne"),
                    "decoded graph must preserve symbol names",
                );
                assert.ok(
                    decoded.edges.some((e) => e.relation === "calls"),
                    "decoded graph must preserve call edges",
                );

                // 2b. plexer-cg-v2 columnar edge broken + meta round-trip & zero overhead on normal code edges
                const plainCompact = encodeCompactCodeGraph({
                    nodes: [
                        { id: "src/a.js", kind: "file", name: "a.js", path: "src/a.js" },
                        { id: "src/b.js", kind: "file", name: "b.js", path: "src/b.js" },
                    ],
                    edges: [{ source: "src/a.js", target: "src/b.js", relation: "imports", confidence: "extracted" }],
                });
                assert.equal(
                    plainCompact.edges.broken,
                    undefined,
                    "normal code edges must have zero broken map overhead",
                );
                assert.equal(plainCompact.edges.meta, undefined, "normal code edges must have zero meta map overhead");

                const brokenCompact = encodeCompactCodeGraph({
                    nodes: [{ id: "README.md", kind: "doc", name: "README.md", path: "README.md" }],
                    edges: [
                        {
                            source: "README.md",
                            target: "docs/missing.md",
                            relation: "doc_link",
                            confidence: "extracted",
                            broken: true,
                            rawRef: "./docs/missing.md",
                            refKind: "markdown_link",
                            reason: "target missing",
                            sites: [12],
                        },
                    ],
                });
                assert.deepEqual(brokenCompact.edges.broken, { 0: 1 });
                assert.deepEqual(brokenCompact.edges.meta, {
                    0: { rawRef: "./docs/missing.md", refKind: "markdown_link", reason: "target missing" },
                });
                const decodedBroken = vmCtx.__decode(brokenCompact);
                assert.equal(decodedBroken.edges[0].broken, true);
                assert.equal(decodedBroken.edges[0].rawRef, "./docs/missing.md");
                assert.equal(decodedBroken.edges[0].refKind, "markdown_link");
                assert.equal(decodedBroken.edges[0].reason, "target missing");
                assert.deepEqual(decodedBroken.edges[0].sites, [12]);

                // 3. /api/treemap-data returns compact JSON with ETag/304
                const tmd1 = await rawHttpGet(srv.port, "/api/treemap-data", { Host: `127.0.0.1:${srv.port}` });
                assert.equal(tmd1.status, 200);
                assert.ok(tmd1.headers.etag);
                const tmJson = JSON.parse(tmd1.body);
                assert.ok(tmJson.tree && tmJson.tree.file_count >= 2);
                const tmd304 = await rawHttpGet(srv.port, "/api/treemap-data", {
                    Host: `127.0.0.1:${srv.port}`,
                    "If-None-Match": tmd1.headers.etag,
                });
                assert.equal(tmd304.status, 304);

                // 4. Live SSE incremental delta event on file edit + rebuild
                const sseChunks = [];
                let gotDelta = false;
                const sseReq = httpRequest(
                    { hostname: "127.0.0.1", port: srv.port, path: "/events", method: "GET" },
                    (res) => {
                        res.setEncoding("utf8");
                        res.on("data", (chunk) => {
                            sseChunks.push(chunk);
                            if (chunk.includes("event: delta")) gotDelta = true;
                        });
                    },
                );
                sseReq.end();
                await new Promise((r) => setTimeout(r, 120));

                writeFileSync(
                    join(repo, "src", "alpha.js"),
                    "export function alphaOne() { return 1; }\nexport function alphaTwo() { return 2; }\n",
                    "utf8",
                );
                await buildGraph(repo);
                for (let i = 0; i < 25 && !gotDelta; i++) {
                    await new Promise((r) => setTimeout(r, 100));
                }
                sseReq.destroy();
                const sseText = sseChunks.join("");
                assert.ok(sseText.includes("event: delta"), `expected SSE event: delta, got: ${sseText}`);
                assert.ok(sseText.includes("alphaTwo"), "SSE delta payload must include newly added symbol alphaTwo");
            } finally {
                await srv.close();
            }
        });
    });
});
