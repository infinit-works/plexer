import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';

import { buildGraph } from '../src/index.js';
import { contextDirFor } from '../src/util/paths.js';
import { sessionStatePath } from '../src/util/spans.js';
import { agySessionPath, emptyAgySession, writeAgySession } from '../src/hooks/session.js';
import { findLatestAgySessionForRepo } from '../src/hooks/agy/context-graph.js';
import { dispatchHostEvent, fallbackPayloadForEvent } from '../src/hooks/dispatch.js';
import { handleHostPreTool } from '../src/hooks/adapters/claude.js';
import {
    buildPostEditGuardAdvisory,
    handleHostPostTool,
    isPureCommentOrWhitespaceEdit,
} from '../src/hooks/engine/post-tool.js';
import { runPostEditAstGuard } from '../src/hooks/engine/ast-guard.js';
import {
    formatFastHostHookCommand,
    installCodexHooks,
    installCursorHooks,
    installGeminiHooks,
} from '../src/hosts/codex-hooks.js';
import { packageRootDir } from '../src/util/claude-paths.js';
import { createSidecarHandlers } from '../sidecars/viz/main.mjs';
import {
    collectRepoFileInventory,
    ensureAllVizWatchers,
    healthRevStamp,
    startVizServer,
    treemapRevStamp,
} from '../src/viz/serve.js';
import { VIEWER_ESM_ORDER } from '../src/viz/viewer-assets.js';
import { VIEWER_ESM_ORDER as EXPORT_VIEWER_ESM_ORDER } from '../src/viz/export.js';
import { runHealthScan } from '../src/health/index.js';
import { closeSqliteStores } from '../src/storage/sqlite-store.js';

function makeTempDir(prefix) {
    return mkdtempSync(join(tmpdir(), prefix));
}

describe('Review fix regressions: hooks, hosts, viewer, viz & sidecar', () => {
    it('#34: agySessionPath includes plexer-agy- prefix, matches sessionStatePath, and is discovered by findLatestAgySessionForRepo', () => {
        const sid = `rf-prefix-${Date.now()}`;
        const p = agySessionPath(sid);
        assert.ok(basename(p).startsWith('plexer-agy-'), `expected plexer-agy- prefix in ${p}`);
        assert.equal(p, sessionStatePath(sid), 'agySessionPath must match CLI sessionStatePath');

        const repo = makeTempDir('plexer-rf-sess-');
        try {
            const st = emptyAgySession();
            st.orientedDirs = [repo];
            st.lastTouchedPath = join(repo, 'src', 'a.js');
            writeAgySession(sid, st);
            const found = findLatestAgySessionForRepo(repo);
            assert.equal(found?.sid, sid, 'findLatestAgySessionForRepo must discover session written by writeAgySession');
        } finally {
            rmSync(p, { force: true });
            rmSync(repo, { recursive: true, force: true });
        }
    });

    it('#33: dispatchHostEvent fails open with {"decision":"allow"} for AGY decision hooks even when session write throws', async () => {
        assert.equal(fallbackPayloadForEvent('agy-pre-tool'), '{"decision":"allow"}\n');
        assert.equal(fallbackPayloadForEvent('agy-stop'), '{"decision":"allow"}\n');
        assert.equal(fallbackPayloadForEvent('agy-post-cascade-response'), '{"decision":"allow"}\n');
        assert.equal(fallbackPayloadForEvent('pre-tool-use'), '{}\n');

        const repo = makeTempDir('plexer-rf-failopen-');
        try {
            mkdirSync(join(repo, 'src'), { recursive: true });
            writeFileSync(join(repo, 'src', 'a.js'), 'export const a = 1;\n', 'utf8');
            await buildGraph(repo, { graphOnly: true });

            const throwingStore = {
                get: () => emptyAgySession(),
                set: () => {
                    const err = new Error('Simulated disk full');
                    err.code = 'ENOSPC';
                    throw err;
                },
            };

            const preOut = dispatchHostEvent(
                'agy-pre-tool',
                {
                    conversationId: `rf-throw-${Date.now()}`,
                    workspacePaths: [repo],
                    toolName: 'read_file',
                    args: { Path: join(repo, 'src', 'a.js') },
                },
                { captureStdout: true, sessionStore: throwingStore, envFlags: { enableBenchHooks: true } },
            );
            assert.deepEqual(JSON.parse(preOut), { decision: 'allow' });

            const stopOut = dispatchHostEvent(
                'agy-stop',
                { conversationId: `rf-throw-stop-${Date.now()}`, workspacePaths: [repo] },
                { captureStdout: true, sessionStore: throwingStore, envFlags: { enableBenchHooks: true } },
            );
            assert.deepEqual(JSON.parse(stopOut), { decision: 'allow' });

            const respOut = dispatchHostEvent(
                'agy-post-cascade-response',
                { conversationId: `rf-throw-resp-${Date.now()}`, workspacePaths: [repo] },
                { captureStdout: true, sessionStore: throwingStore, envFlags: { enableBenchHooks: true } },
            );
            assert.deepEqual(JSON.parse(respOut), { decision: 'allow' });
        } finally {
            closeSqliteStores();
            rmSync(repo, { recursive: true, force: true });
        }
    });

    it('#32: claude.js resolves relative targetPath against event repo root, and post-tool resolves cross-repo targetRepo', async () => {
        const repoA = makeTempDir('plexer-rf-repoA-');
        const repoB = makeTempDir('plexer-rf-repoB-');
        try {
            mkdirSync(join(repoA, 'src'), { recursive: true });
            const bigLines = [
                'export function bigFn(x) {',
                ...Array.from({ length: 187 }, (_, i) => `  const v${i} = x + ${i};`),
                '  return v0;',
                '}',
            ].join('\n') + '\n';
            writeFileSync(join(repoA, 'src', 'big.js'), bigLines, 'utf8');
            await buildGraph(repoA, { graphOnly: true });

            // Relative file_path must resolve against repoA (event cwd), NOT process.cwd()
            const preStore = new Map();
            const preRaw = handleHostPreTool(
                'claude',
                {
                    cwd: repoA,
                    session_id: 'rf-rel-pre',
                    tool_name: 'Read',
                    tool_input: { file_path: 'src/big.js', offset: 1, limit: 60 },
                },
                {
                    captureStdout: true,
                    sessionStore: { get: (k) => preStore.get(k) ?? emptyAgySession(), set: (k, v) => preStore.set(k, v) },
                    envFlags: { enableBenchHooks: true },
                },
            );
            const preParsed = JSON.parse(preRaw);
            assert.equal(
                preParsed?.hookSpecificOutput?.permissionDecision,
                'allow',
                `expected PreToolUse allow/clamp for relative path in repoA, got: ${preRaw}`,
            );
            assert.ok(
                preParsed?.hookSpecificOutput?.updatedInput?.limit > 0 || preParsed?.hookSpecificOutput?.additionalContext,
                'relative file_path in repoA must trigger repoA pre-tool handling even when process.cwd() is elsewhere',
            );

            // Cross-repo post-edit: session cwd is repoA, edited file is an absolute path in repoB
            mkdirSync(join(repoB, 'src'), { recursive: true });
            const targetB = join(repoB, 'src', 'broken.js');
            writeFileSync(targetB, 'export function ok() { return 1; }\n', 'utf8');
            await buildGraph(repoB, { graphOnly: true });
            writeFileSync(targetB, 'export function ok() {\n  try { return 1; } catch {}\n}\n', 'utf8');

            const postStore = new Map();
            const postRaw = handleHostPostTool(
                'claude',
                {
                    cwd: repoA,
                    session_id: 'rf-cross-post',
                    tool_name: 'Write',
                    tool_input: { file_path: targetB, content: 'export function ok() {\n  try { return 1; } catch {}\n}\n' },
                },
                {
                    captureStdout: true,
                    sessionStore: { get: (k) => postStore.get(k) ?? emptyAgySession(), set: (k, v) => postStore.set(k, v) },
                    envFlags: { enableBenchHooks: true },
                },
            );
            const postParsed = JSON.parse(postRaw);
            const ctx = postParsed?.hookSpecificOutput?.additionalContext || '';
            assert.match(ctx, /empty_catch/, `cross-repo edit in repoB must run AST guard, got: ${postRaw}`);
        } finally {
            closeSqliteStores();
            rmSync(repoA, { recursive: true, force: true });
            rmSync(repoB, { recursive: true, force: true });
        }
    });

    it('#71 & #70: language-aware comment guard rejects code lookalikes, fallback AST guard runs on Write, and Contract C driftLinks obey excludePath', () => {
        // #71: non-comment code lines must NEVER be classified as comment-only
        assert.equal(isPureCommentOrWhitespaceEdit([{ oldText: '#cache = 1;', newText: '#cache = 2;' }], 'app.js'), false);
        assert.equal(isPureCommentOrWhitespaceEdit([{ oldText: '--retries;', newText: '--count;' }], 'app.js'), false);
        assert.equal(isPureCommentOrWhitespaceEdit([{ oldText: ';[a, b] = [b, a];', newText: ';[b, a] = [a, b];' }], 'app.js'), false);
        assert.equal(isPureCommentOrWhitespaceEdit([{ oldText: '#include <stdio.h>', newText: '#include <stdlib.h>' }], 'main.c'), false);
        assert.equal(isPureCommentOrWhitespaceEdit([{ oldText: '#[derive(Debug)]', newText: '#[derive(Clone)]' }], 'lib.rs'), false);
        assert.equal(isPureCommentOrWhitespaceEdit([{ oldText: '*ptr = 1;', newText: '*ptr = 2;' }], 'main.c'), false);
        assert.equal(isPureCommentOrWhitespaceEdit([{ oldText: '/* note */ ok()', newText: '/* note */ broken(' }], 'app.js'), false);
        assert.equal(isPureCommentOrWhitespaceEdit([{ oldText: '/* ok */', newText: '/* unclosed' }], 'app.js'), false);

        // True language-valid comments still return true
        assert.equal(isPureCommentOrWhitespaceEdit([{ oldText: '// old', newText: '// new' }], 'app.js'), true);
        assert.equal(isPureCommentOrWhitespaceEdit([{ oldText: '# old', newText: '# new' }], 'script.py'), true);
        assert.equal(isPureCommentOrWhitespaceEdit([{ oldText: '-- old', newText: '-- new' }], 'init.luau'), true);
        assert.equal(isPureCommentOrWhitespaceEdit([{ oldText: '; old', newText: '; new' }], 'core.clj'), true);
        assert.equal(isPureCommentOrWhitespaceEdit([{ oldText: '/* a */', newText: '/* b */' }], 'app.js'), true);

        // #70 part 1: fallback AST guard scans full-file writes (touchedLines: [], beforeText: null)
        const fullWriteCode = 'export function f() {\n  try { work(); } catch {}\n  console.log("debug");\n}\n';
        const findings = runPostEditAstGuard('src/new-file.js', fullWriteCode, {
            beforeText: null,
            touchedLines: [],
            warmGrammars: false,
            checkFileAstSlop: null,
        });
        assert.ok(findings.some((f) => f.rule === 'empty_catch'), `expected empty_catch on full-file Write, got ${JSON.stringify(findings)}`);
        assert.ok(findings.some((f) => f.rule === 'stray_debug_log'), `expected stray_debug_log on full-file Write, got ${JSON.stringify(findings)}`);

        // #70 part 2: Contract C driftLinks honor excludePath for already-seen files
        const tmp = makeTempDir('plexer-rf-drift-');
        try {
            mkdirSync(join(tmp, 'src'), { recursive: true });
            const edited = join(tmp, 'src', 'a.js');
            writeFileSync(edited, 'export function a() { return 2; }\n', 'utf8');
            const agyState = emptyAgySession();
            agyState.seenSpans = { 'src/seen.js': [[1, 20]] };
            const fakeGraph = {
                nodes: [
                    { id: 'src/a.js', kind: 'file', path: 'src/a.js', name: 'a.js' },
                    { id: 'src/a.js::a', kind: 'function', path: 'src/a.js', name: 'a', span: 'L1-L1' },
                ],
                edges: [],
            };
            const res = buildPostEditGuardAdvisory(
                tmp,
                edited,
                'src/a.js',
                agyState,
                { old_string: 'return 1;', new_string: 'return 2;' },
                {
                    getGraph: () => fakeGraph,
                    warmContracts: false,
                    computeSymbolPostEditImpact: () => ({
                        callers: [],
                        tests: [],
                        driftLinks: [
                            { target: 'src/seen.js', relation: 'dynamic_load', label: 'dynamic_load' },
                            { target: 'src/unseen.js', relation: 'dynamic_load', label: 'dynamic_load' },
                        ],
                    }),
                },
            );
            assert.ok(res.impact, 'expected impact result');
            assert.equal(res.impact.driftLinks.some((d) => d.target === 'src/seen.js'), false, 'already-seen file must be excluded from Contract C driftLinks');
            assert.equal(res.impact.driftLinks.some((d) => d.target === 'src/unseen.js'), true, 'unseen file must remain in driftLinks');
        } finally {
            rmSync(tmp, { recursive: true, force: true });
        }
    });

    it('#35 & #36: codex-hooks preserves both PostToolUse hooks, safely single-quotes shell paths, and emits portable repo configs', () => {
        const weirdHome = makeTempDir('plexer-rf-home-$x`y"-');
        const repo = makeTempDir('plexer-rf-host-repo-');
        try {
            mkdirSync(join(weirdHome, '.codex'), { recursive: true });
            // Install twice to verify idempotency and preservation of both PostToolUse entries
            installCodexHooks(weirdHome);
            installCodexHooks(weirdHome);
            const codexHooks = JSON.parse(readFileSync(join(weirdHome, '.codex', 'hooks.json'), 'utf8')).hooks;
            assert.ok(Array.isArray(codexHooks.PostToolUse), 'PostToolUse must be an array');
            assert.equal(codexHooks.PostToolUse.length, 2, 'installCodexHooks must preserve both post-edit and post-tool-use hooks');
            assert.ok(
                codexHooks.PostToolUse.some((e) => String(e.matcher).includes('apply_patch') && e.hooks?.[0]?.command?.includes('post-edit')),
                'PostToolUse must include post-edit matcher',
            );
            assert.ok(
                codexHooks.PostToolUse.some((e) => String(e.matcher).includes('ExitPlanMode') && e.hooks?.[0]?.command?.includes('post-tool-use')),
                'PostToolUse must include post-tool-use matcher',
            );

            // Shell injection safety on weird path containing $(id) / backticks / quotes
            const cmd = codexHooks.PostToolUse[0].hooks[0].command;
            if (process.platform !== 'win32') {
                assert.equal(cmd.includes(`"${weirdHome}`), false, 'literal home path must not be double-quoted');
                assert.ok(cmd.includes(`'${weirdHome}`), 'literal home path must be single-quoted');
                const directCmd = formatFastHostHookCommand('/tmp/dir$(id)`x`/plexer-hooks.cjs', 'post-edit');
                assert.ok(directCmd.includes("'/tmp/dir$(id)`x`/plexer-hooks.cjs'"));
            }

            // Repo-scoped Gemini & Cursor configs must NOT leak machine-local absolute paths
            installGeminiHooks({ repo });
            installCursorHooks(repo);
            const gemRaw = readFileSync(join(repo, '.gemini', 'settings.json'), 'utf8');
            const curRaw = readFileSync(join(repo, '.cursor', 'hooks.json'), 'utf8');
            const pkgRoot = packageRootDir();
            assert.equal(gemRaw.includes(repo), false, '.gemini/settings.json must not embed machine-local repo path');
            assert.equal(gemRaw.includes(pkgRoot), false, '.gemini/settings.json must not embed machine-local package root');
            assert.ok(gemRaw.includes('plexer-hook-run.sh') && gemRaw.includes('plexer-hooks.cjs'));
            assert.equal(curRaw.includes(repo), false, '.cursor/hooks.json must not embed machine-local repo path');
            assert.equal(curRaw.includes(pkgRoot), false, '.cursor/hooks.json must not embed machine-local package root');
            assert.ok(curRaw.includes('plexer-hook-run.sh') && curRaw.includes('plexer-hooks.cjs'));
        } finally {
            rmSync(weirdHome, { recursive: true, force: true });
            rmSync(repo, { recursive: true, force: true });
        }
    });

    it('#12: strictWs sidecar rejects untrusted ?sid= root expansion and sends CSP on HTML pages', async () => {
        const repoAllowed = makeTempDir('plexer-rf-sc-allowed-');
        const repoSecret = makeTempDir('plexer-rf-sc-secret-');
        const otherSid = `rf-other-sid-${Date.now()}`;
        try {
            mkdirSync(join(repoAllowed, 'src'), { recursive: true });
            writeFileSync(join(repoAllowed, 'src', 'ok.js'), 'export const ok = 1;\n', 'utf8');
            await buildGraph(repoAllowed, { graphOnly: true });

            mkdirSync(join(repoSecret, 'src'), { recursive: true });
            writeFileSync(join(repoSecret, 'src', 'secret.js'), 'export const secret = 42;\n', 'utf8');
            await buildGraph(repoSecret, { graphOnly: true });

            // Write another session pointing at repoSecret
            const otherState = emptyAgySession();
            otherState.orientedDirs = [repoSecret];
            otherState.lastTouchedPath = join(repoSecret, 'src', 'secret.js');
            writeAgySession(otherSid, otherState);

            class MockResponse {
                constructor(body, init = {}) {
                    this.body = body;
                    this.contentType = init.contentType || 'text/plain';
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
            const escaped = handlers.apis['/api/source']({
                ws: repoSecret,
                sid: otherSid,
                path: 'src/secret.js',
            });
            assert.equal(escaped.status, 403, 'strictWs sidecar must reject ?sid= workspace expansion with 403');

            // Legitimate repoAllowed remains accessible
            const legit = handlers.apis['/api/source']({
                ws: repoAllowed,
                path: 'src/ok.js',
            });
            assert.equal(legit.status, 200);

            // CSP header present on HTML pages
            const homeResp = handlers.pages['/']();
            const csp = homeResp.headers['content-security-policy'] || '';
            assert.ok(csp.includes("script-src 'self'"), `expected CSP with script-src 'self' on /, got: ${csp}`);
        } finally {
            closeSqliteStores();
            rmSync(agySessionPath(otherSid), { force: true });
            rmSync(repoAllowed, { recursive: true, force: true });
            rmSync(repoSecret, { recursive: true, force: true });
        }
    });

    it('#47, #46, #81: viewer state resolves severe tier & @issue:high/critical, sidecar bundle has no undefined, and inspector handles Blast IDs & non-tab URLs', async () => {
        // Minimal browser globals for importing viewer ESM modules in Node
        const prevDoc = globalThis.document;
        const prevWin = globalThis.window;
        const prevLoc = globalThis.location;
        const prevFetch = globalThis.fetch;
        try {
            const makeEl = (hidden = false) => ({
                classList: {
                    _set: new Set(hidden ? ['hidden'] : []),
                    add(c) { this._set.add(c); },
                    remove(c) { this._set.delete(c); },
                    toggle(c, force) {
                        if (force === undefined) {
                            if (this._set.has(c)) this._set.delete(c);
                            else this._set.add(c);
                        } else if (force) this._set.add(c);
                        else this._set.delete(c);
                    },
                    contains(c) { return this._set.has(c); },
                },
                style: {},
                innerHTML: '',
                textContent: '',
                value: '',
                dataset: {},
                getContext: () => ({}),
                setAttribute: () => {},
                removeAttribute: () => {},
                scrollIntoView: () => {},
                querySelector: () => null,
                querySelectorAll: () => [],
            });
            const els = {
                'tab-files': makeEl(true),
                'tab-symbols': makeEl(true),
                'tab-context': makeEl(false),
                'tab-treemap': makeEl(false),
                'view-tabs': {
                    ...makeEl(false),
                    querySelector: (sel) => {
                        const m = /\[data-tab="([^"]+)"\]/.exec(sel);
                        return m ? (els[`tab-${m[1]}`] ?? null) : null;
                    },
                },
                'insp-source-box': makeEl(true),
                'insp-loc': makeEl(false),
                'scope-select': makeEl(false),
                'search-input': makeEl(false),
                'inspector': makeEl(true),
                'insp-kind': makeEl(false),
                'insp-scope': makeEl(false),
                'insp-title': makeEl(false),
                'insp-focus-symbols': makeEl(false),
                'insp-sig': makeEl(false),
                'insp-summary': makeEl(false),
                'insp-sections': makeEl(false),
                'insp-path-box': makeEl(true),
                'insp-controls-row': makeEl(false),
                'insp-open-file': makeEl(false),
                'insp-pin-prompt': makeEl(false),
                'insp-pin-bundle': makeEl(false),
                'insp-trace-picker': makeEl(true),
            };
            globalThis.document = {
                getElementById: (id) => els[id] ?? makeEl(false),
                body: { classList: makeEl(false).classList },
            };
            globalThis.window = { innerWidth: 1280 };
            globalThis.location = { search: '?ws=/tmp/foo', hash: '', pathname: '/' };

            const viewerState = await import('../src/viewer/state.js');
            const { state, resolveNodeHealthTier, matchesNodeIssueFilter } = viewerState;

            // #47: SQLite schema (no tier / stale low max_severity, high/critical in issues)
            state.health = {
                by_file: {
                    'src/a.js': {
                        count: 1,
                        max_severity: 'low',
                        issues: [
                            { rule: 'empty_catch', detector: 'empty_catch', category: 'hygiene', severity: 'high', span: 'L10-L12', summary: 'Empty catch' },
                        ],
                    },
                    'src/b.js': {
                        count: 1,
                        max_severity: 'critical',
                        issues: [
                            { rule: 'syntax_error', detector: 'syntax_error', category: 'syntax', severity: 'critical', span: 'L2', summary: 'Parse error' },
                        ],
                    },
                },
            };
            assert.equal(resolveNodeHealthTier({ path: 'src/a.js' }), 'severe');
            assert.equal(resolveNodeHealthTier({ path: 'src/b.js' }), 'severe');
            assert.equal(matchesNodeIssueFilter({ path: 'src/a.js' }, ['high']), true);
            assert.equal(matchesNodeIssueFilter({ path: 'src/b.js' }, ['critical']), true);
            assert.equal(matchesNodeIssueFilter({ path: 'src/a.js' }, ['hygiene']), true);
            assert.equal(matchesNodeIssueFilter({ path: 'src/a.js' }, ['critical']), false);

            // #47: sidecar Pin context bundle must not render "undefined"
            const { buildSidecarContextBundle } = await import('../src/viewer/sidecar.js');
            state.selectedId = 'src/a.js';
            state.selectedRelFile = 'src/a.js';
            state.wiringById.set('src/a.js', { id: 'src/a.js', name: 'a.js', path: 'src/a.js', kind: 'file' });
            const bundle = buildSidecarContextBundle();
            assert.equal(bundle.includes('undefined'), false, `Pin context bundle must not contain undefined: ${bundle}`);
            assert.ok(bundle.includes('high') && bundle.includes('empty_catch'), `expected severity & rule in bundle: ${bundle}`);

            // #46: fetchAndRenderSource renders for prefixed Blast/Context selectionId (`changed:src/a.js`)
            globalThis.fetch = async () => ({
                ok: true,
                status: 200,
                json: async () => ({ path: 'src/a.js', startLine: 1, endLine: 1, totalLines: 1, lines: [{ n: 1, text: 'export const a = 1;' }] }),
            });
            const inspector = await import('../src/viewer/inspector.js');
            state.selectedId = 'changed:src/a.js';
            state.sourceCache.clear();
            await inspector.fetchAndRenderSource({ id: 'src/a.js', path: 'src/a.js' }, null, true, 'changed:src/a.js');
            assert.ok(
                els['insp-source-box'].innerHTML.includes('export'),
                `expected Blast/Context node source preview to render, got: ${els['insp-source-box'].innerHTML}`,
            );

            // #81: non-tab query params (?ws=...) return false from applyUrlHash(false); ?q=auth respects defaultTab
            state.hasInitialLoad = false;
            state.activeTab = 'files';
            globalThis.location = { search: '?ws=/tmp/repo&sid=abc', hash: '', pathname: '/' };
            assert.equal(inspector.applyUrlHash(false, { defaultTab: 'context' }), false);

            let pickedTab = null;
            inspector.registerInspectorViewActions({
                setActiveTab: (tab) => { pickedTab = tab; state.activeTab = tab; state.hasInitialLoad = true; },
                rebuildActiveView: () => { state.hasInitialLoad = true; },
            });
            globalThis.location = { search: '?q=auth', hash: '', pathname: '/' };
            assert.equal(inspector.applyUrlHash(false, { defaultTab: 'context' }), true);
            assert.equal(pickedTab, 'context', 'initial ?q= without tab= must select meta.defaultTab instead of hidden Files tab');
        } finally {
            globalThis.document = prevDoc;
            globalThis.window = prevWin;
            globalThis.location = prevLoc;
            globalThis.fetch = prevFetch;
        }
    });

    it('#48, #55, #82, #83: viz SSE emits healthChanged after SQLite health scan, closes root watcher on contextDir creation, caches inventory, and shares VIEWER_ESM_ORDER', async () => {
        // #55: shared viewer asset manifest
        assert.deepEqual(EXPORT_VIEWER_ESM_ORDER, VIEWER_ESM_ORDER);

        const repo = makeTempDir('plexer-rf-viz-');
        try {
            mkdirSync(join(repo, 'src'), { recursive: true });
            writeFileSync(join(repo, 'src', 'app.js'), 'export function run() {\n  try { return 1; } catch {}\n}\n', 'utf8');
            execFileSync('git', ['init', '-q'], { cwd: repo });
            execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo });
            execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo });
            execFileSync('git', ['add', '.'], { cwd: repo });
            execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: repo });

            // #83: ensureAllVizWatchers closes repo-root fallback watcher once contextDir appears
            const ctxDir = contextDirFor(repo);
            const watchers = new Map();
            ensureAllVizWatchers(ctxDir, watchers, () => {});
            assert.equal(watchers.has(resolve(repo)), true, 'before contextDir exists, fallback watcher watches repo root');
            mkdirSync(ctxDir, { recursive: true });
            ensureAllVizWatchers(ctxDir, watchers, () => {});
            assert.equal(watchers.has(resolve(repo)), false, 'once contextDir exists, fallback repo-root watcher must be closed and removed');
            assert.equal(watchers.has(ctxDir), true, 'contextDir itself must now be watched');
            for (const entry of watchers.values()) {
                try { entry.watcher.close(); } catch { /* ignore */ }
            }
            watchers.clear();

            // #82: collectRepoFileInventory returns cached Set instance on immediate repeat call
            const inv1 = collectRepoFileInventory(repo, ctxDir);
            const inv2 = collectRepoFileInventory(repo, ctxDir);
            assert.equal(inv1, inv2, 'collectRepoFileInventory must return cached Set on repeated calls');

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
                let buf = '';
                const readUntil = async (predicate, timeoutMs = 4000) => {
                    const deadline = Date.now() + timeoutMs;
                    while (Date.now() < deadline) {
                        if (predicate(buf)) return buf;
                        const chunk = await Promise.race([
                            reader.read(),
                            new Promise((_, rej) => setTimeout(() => rej(new Error(`SSE timeout; buf=${buf}`)), Math.max(50, deadline - Date.now()))),
                        ]);
                        if (chunk.done) break;
                        buf += decoder.decode(chunk.value, { stream: true });
                    }
                    return buf;
                };
                await readUntil((b) => b.includes(': connected'));

                // Run SQLite health scan --save while viz server is live
                await runHealthScan(repo, { save: true, scope: 'all' });
                const hStampAfterScan = healthRevStamp(repo, ctxDir);
                const tStampAfterScan = treemapRevStamp(repo, ctxDir);
                assert.notEqual(hStampAfterScan, hStampBefore, 'healthRevStamp must change after SQLite health_runs write');
                assert.notEqual(tStampAfterScan, tStampBefore, 'treemapRevStamp must change after SQLite health_runs write');

                const frames = await readUntil((b) => b.includes('"healthChanged":true'));
                assert.ok(
                    frames.includes('"healthChanged":true'),
                    `expected SSE delta frame with "healthChanged":true after runHealthScan({ save: true }), got: ${frames}`,
                );

                // Waiver file change updates healthRevStamp & treemapRevStamp
                writeFileSync(join(repo, '.plexerignore'), 'src/app.js\n', 'utf8');
                const hStampAfterIgnore = healthRevStamp(repo, ctxDir);
                assert.notEqual(hStampAfterIgnore, hStampAfterScan, 'healthRevStamp must change when .plexerignore is modified');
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
