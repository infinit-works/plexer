import '../helpers/surface-helpers.js';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { buildGraph } from '../../src/graph/build.js';
import { loadGraphCached } from '../../src/context/graph-store.js';
import { dispatchHostEvent } from '../../src/hooks/dispatch.js';
import { handleAgyPreInvocation, handleTurn0Hook } from '../../src/hooks/engine/turn0.js';
import { handleAgyPostTool } from '../../src/hooks/engine/post-tool.js';
import { buildPostEditGuardAdvisory } from '../../src/hooks/engine/post-tool/edit-blast.js';
import { computeReadPreToolWidening, evaluateAgyPreTool } from '../../src/hooks/engine/pre-tool.js';
import { rewriteShellExplorationCommand } from '../../src/hooks/agy/shell-rewrite.js';
import { formatRetrieval } from '../../src/hooks/format.js';
import { queryPromptContext } from '../../src/hooks/prompt/pin.js';
import { antigravityPluginRules, canonicalCoreRules, instructionBody } from '../../src/hosts/instructions.js';
import { closeSqliteStores } from '../../src/storage/sqlite-store.js';
import { contextDirFor } from '../../src/util/paths.js';

const REPO_ROOT = resolve(import.meta.dirname, '..', '..');

async function withTmpRepo(files, fn) {
    const dir = mkdtempSync(join(tmpdir(), 'plexer-v44-cost-'));
    try {
        for (const [rel, content] of Object.entries(files)) {
            const full = join(dir, rel);
            mkdirSync(dirname(full), { recursive: true });
            writeFileSync(full, content, 'utf8');
        }
        return await fn(dir);
    } finally {
        closeSqliteStores();
        rmSync(dir, { recursive: true, force: true });
    }
}

describe('Cost engine & anti-drift hook fixes', () => {
    it('gives high-tier Codex rich edit-ready Turn-0 on Turn 1, stays compact on Turn 2, and keeps NC prompts at 0B', async () => {
        // An edit with several steps shows two 1.6 KB functions in full on the high tier
        const longFunction = (name, word) => `export function ${name}(v) {\n${Array.from({ length: 20 }, (_, i) => `    const ${word}${i} = v * ${i}; // ${word.repeat(9)}`).join('\n')}\n    return v;\n}\n`;
        await withTmpRepo({ 'src/a.js': longFunction('settleLedger', 'entry'), 'src/b.js': longFunction('closeInvoice', 'total') }, async (repo) => {
            await buildGraph(repo, { quiet: true, force: true });
            const { hits } = queryPromptContext(repo, [
                'Please do this:',
                '1. Update `settleLedger` in `src/a.js` to round the result',
                '2. Update `closeInvoice` in `src/b.js` to round the result',
                '3. Keep the callers of both working',
            ].join('\n'), { budgetTier: 'high' });
            for (const file of ['src/a.js', 'src/b.js']) {
                assert.match(hits.find((h) => h.pointer === `${file}:L1-L23`)?.code ?? '', /^1: export function [^]*\n23: }/, `${file} must be shown in full`);
            }
        });

        // Adaptive Complete-or-Pointer demotes truncated secondary hit on the high tier
        const adaptiveOut = formatRetrieval({
            hits: [
                {
                    title: 'primaryFn · function',
                    pointer: 'src/a.js:L1-L5',
                    completeSpan: true,
                    code: '1: export function primaryFn() {\n2:   return 42;\n3: }',
                },
                {
                    title: 'truncatedSecondary · function',
                    pointer: 'src/b.js:L1-L120',
                    completeSpan: false,
                    code: '1: export function truncatedSecondary() {\n2:   return 1;\n… (+110 more lines)',
                },
            ],
            isEditPrompt: true,
        }, 4, { budgetTier: 'high' });
        assert.match(adaptiveOut, /export function primaryFn/);
        assert.doesNotMatch(adaptiveOut, /export function truncatedSecondary/);
        assert.match(adaptiveOut, /skip re-reads/i);

        // Full repo integration: Turn 1 rich inlining + Turn 2 starvation + 0B on negative controls
        const backdrop = {};
        for (let i = 0; i < 16; i++) {
            backdrop[`src/mod_${i}.js`] = `export function helperMod${i}(v) { return v + ${i}; }\n`;
        }
        await withTmpRepo({
            ...backdrop,
            'package.json': JSON.stringify({ name: 'demo-app', scripts: { test: 'node --test', run_job: 'node src/job_cli.js --mode fast' } }, null, 2) + '\n',
            'README.md': '# Demo App\n\nSimple documentation note.\n',
            'config/settings.json': JSON.stringify({ retries: 3, timeoutMs: 2500 }, null, 2) + '\n',
            'src/job_cli.js': [
                'export function parseJobFlags(argv = []) {',
                '    let mode = "default";',
                '    for (let i = 0; i < argv.length; i++) {',
                '        if (argv[i] === "--mode" && argv[i + 1]) { mode = argv[++i]; }',
                '    }',
                '    return { mode };',
                '}',
                'export function executeJobCli(argv = []) {',
                '    const parsed = parseJobFlags(argv);',
                '    return { ok: true, ...parsed };',
                '}',
            ].join('\n') + '\n',
            'test/job_cli.test.js': [
                'import assert from "node:assert/strict";',
                'import { test } from "node:test";',
                'import { parseJobFlags, executeJobCli } from "../src/job_cli.js";',
                'test("parseJobFlags parses mode", () => {',
                '    assert.equal(parseJobFlags(["--mode", "fast"]).mode, "fast");',
                '    assert.equal(executeJobCli(["--mode", "fast"]).ok, true);',
                '});',
            ].join('\n') + '\n',
        }, async (repo) => {
            await buildGraph(repo, { quiet: true, force: true });
            const store = new Map();
            const turn1Raw = await handleTurn0Hook('codex', {
                session_id: 'codex-t0-1',
                turn_id: 'turn-1',
                cwd: repo,
                model: 'gpt-6.3-codex-tier-high',
                prompt: 'Update parseJobFlags and executeJobCli to require --profile instead of --mode and update unit tests.',
            }, { captureStdout: true, sessionStore: store });
            const turn1Ctx = JSON.parse(turn1Raw).hookSpecificOutput?.additionalContext || '';
            assert.match(turn1Ctx, /export function parseJobFlags/, 'high-tier Codex Turn 1 must inline primary symbol code');
            assert.match(turn1Ctx, /package\.json/, 'high-tier Codex Turn 1 must surface coupled manifest artifact');
            assert.match(turn1Ctx, /skip re-reads/i);

            const st = store.get('codex-t0-1');
            assert.ok(st.seenSpans['src/job_cli.js']?.length > 0, 'seenSpans must record primary code file');

            // Follow-up Turn 2 repeating the same target must starve (0B) via seenSpans + turn2Starvation
            const turn2Raw = await handleTurn0Hook('codex', {
                session_id: 'codex-t0-1',
                turn_id: 'turn-2',
                cwd: repo,
                model: 'gpt-6.3-codex-tier-high',
                prompt: 'Also validate empty --profile in parseJobFlags.',
            }, { captureStdout: true, sessionStore: store });
            assert.equal(String(turn2Raw || '').trim(), '', 'Turn 2 on already-seen spans must starve to 0B');

            // Negative controls must stay strictly 0B on BOTH high-tier Codex and Antigravity
            for (const ncPrompt of [
                'Update retries in config/settings.json from 3 to 5.',
                'Fix the typo in README.md wording.',
                'What is the difference between a mutex and a semaphore? Do not read any repository files.',
            ]) {
                const ncCodex = await handleTurn0Hook('codex', {
                    session_id: `nc-a-${ncPrompt.length}`,
                    turn_id: 't1',
                    cwd: repo,
                    model: 'gpt-6.3-codex-tier-high',
                    prompt: ncPrompt,
                }, { captureStdout: true, sessionStore: new Map() });
                assert.equal(String(ncCodex || '').trim(), '', `Codex NC must be 0B for: ${ncPrompt}`);

                const ncAgy = await handleAgyPreInvocation({
                    conversationId: `nc-n-${ncPrompt.length}`,
                    cwd: repo,
                    workspacePaths: [repo],
                    modelName: 'frontier-a-high',
                    effort: 'high',
                    prompt: ncPrompt,
                }, { captureStdout: true, sessionStore: new Map() });
                assert.equal(JSON.parse(ncAgy).injectSteps, undefined, `Antigravity NC must be 0B for: ${ncPrompt}`);
            }
        });
    });

    it('records file-kind Turn-0 fenced hits in seenSpans and clamps subsequent duplicate reads', async () => {
        const testLines = [
            'import assert from "node:assert/strict";',
            'import { test } from "node:test";',
            'import { computeFee } from "../src/fees.js";',
            ...Array.from({ length: 38 }, (_, i) => `const fixture_${i + 1} = ${i + 1};`),
            'test("computeFee calculates fee", () => { assert.equal(computeFee(100), 10); });',
        ].join('\n') + '\n';
        const backdrop = {};
        for (let i = 0; i < 16; i++) backdrop[`src/pad_${i}.js`] = `export const pad${i} = ${i};\n`;

        await withTmpRepo({
            ...backdrop,
            'src/fees.js': 'export function computeFee(cents) {\n    return Math.round(cents * 0.1);\n}\n',
            'test/fees.test.js': testLines,
        }, async (repo) => {
            await buildGraph(repo, { quiet: true, force: true });
            const store = new Map();
            const raw = await handleAgyPreInvocation({
                conversationId: 'high-file-seen-1',
                cwd: repo,
                workspacePaths: [repo],
                modelName: 'frontier-a-high',
                effort: 'high',
                prompt: 'Update computeFee in src/fees.js to cap fees at 500 cents and update test/fees.test.js.',
            }, { captureStdout: true, sessionStore: store });
            const sysMsg = JSON.parse(raw).injectSteps?.[0]?.systemMessage?.systemMessage || '';
            const st = store.get('high-file-seen-1');
            assert.ok(sysMsg.includes('test/fees.test.js'), 'Turn-0 should include test/fees.test.js');
            if (sysMsg.includes('const fixture_1')) {
                assert.ok(st.seenSpans['test/fees.test.js']?.length > 0, 'file-kind fenced hit must be recorded in seenSpans');
                assert.ok(st.turn0SeenKeys.includes('test/fees.test.js'), 'file-kind fenced hit must be recorded in turn0SeenKeys');

                // Duplicate read of the >=35L inlined test file gets soft-clamped on first repeat
                const dupPlan = computeReadPreToolWidening(
                    { AbsolutePath: join(repo, 'test', 'fees.test.js'), StartLine: 1, EndLine: 40 },
                    repo,
                    st,
                    { budgetTier: 'high' },
                );
                assert.ok(dupPlan?.softNudge, 're-reading Turn-0 inlined file-kind hit must soft-clamp instead of silently dumping');
                assert.match(dupPlan.additionalContext || '', /already in context/i);
            }
        });
    });

    it('widens ~200L files on the high tier without over-clipping and keeps interleaved greps & serial batch calls silent', async () => {
        const medFile = Array.from({ length: 195 }, (_, i) => `export const row_${i + 1} = ${i + 1};`).join('\n') + '\n';
        await withTmpRepo({ 'src/medium.js': medFile }, async (repo) => {
            await buildGraph(repo, { quiet: true, force: true });
            const st = {};
            const plan = computeReadPreToolWidening(
                { AbsolutePath: join(repo, 'src', 'medium.js'), StartLine: 1, EndLine: 70 },
                repo,
                st,
                { budgetTier: 'high' },
            );
            assert.equal(plan?.startLine, 1);
            assert.equal(plan?.endLine, 195, 'high tier must widen 195L (<=220L, <=12KB) file in one shot');

            // Interleaved single plexer grep calls stay silent
            const grepState = {};
            for (const q of ['row_1', 'row_2', 'row_3', 'row_4']) {
                const g = evaluateAgyPreTool({ tool_name: 'run_command', tool_input: { CommandLine: `plexer grep "${q}"` } }, { repoRoot: repo, agyState: grepState });
                assert.equal(g.additionalContext, undefined);
                evaluateAgyPreTool({ tool_name: 'read_file', tool_input: { Path: '/tmp/nonexistent.js' } }, { repoRoot: repo, agyState: grepState });
            }

            // Serial single-op plexer batch calls stay silent
            const batchState = {};
            for (const cmd of [
                'plexer batch "read src/a.js:L1-L5 ;; read src/b.js:L1-L5"',
                'plexer batch "read src/a.js:L1-L5"',
                'plexer batch "read src/b.js:L1-L5"',
                'plexer batch "read src/c.js:L1-L5"',
            ]) {
                const res = evaluateAgyPreTool({ tool_name: 'run_command', tool_input: { CommandLine: cmd } }, { repoRoot: repo, agyState: batchState });
                assert.equal(res.additionalContext, undefined);
            }
        });
    });

    it('emits Antigravity post-edit coupled-artifact blast advisory even after coupled manifest/asset files were read via view_file', async () => {
        await withTmpRepo({
            'package.json': JSON.stringify({
                name: 'coupled-ui-app',
                scripts: { 'check:run': 'node src/cli_entry.js --target main' },
            }, null, 2) + '\n',
            'web/index.html': '<!doctype html>\n<html><body><div id="mount-root" data-region="us"></div><script type="module" src="../src/mount_panel.js"></script></body></html>\n',
            'src/cli_entry.js': [
                'export function parseEntryFlags(argv = []) {',
                '    let target = "default";',
                '    for (let i = 0; i < argv.length; i++) if (argv[i] === "--target") target = argv[++i];',
                '    return { target };',
                '}',
            ].join('\n') + '\n',
            'src/mount_panel.js': [
                'export function mountPanel(el) {',
                '    if (!el || !el.id) throw new Error("missing root");',
                '    return { id: el.id, region: el.dataset?.region || "us" };',
                '}',
            ].join('\n') + '\n',
            'config/local.json': '{"debug":false}\n',
        }, async (repo) => {
            await buildGraph(repo, { quiet: true, force: true });
            const store = new Map();
            const sid = 'agy-coupled-blast-1';

            // 1. Agent reads package.json and web/index.html BEFORE editing code (adds them to seenSpans)
            for (const rel of ['package.json', 'web/index.html']) {
                await handleAgyPostTool({
                    conversationId: sid,
                    cwd: repo,
                    workspacePaths: [repo],
                    modelName: 'frontier-a-high',
                    toolCall: { name: 'view_file', args: { AbsolutePath: join(repo, rel) } },
                }, { captureStdout: true, sessionStore: store });
            }
            const st = store.get(sid);
            assert.ok(st.seenSpans['package.json']?.length > 0 && st.seenSpans['web/index.html']?.length > 0);

            // 2. Edit src/cli_entry.js -> MUST still emit coupled manifest blast advisory for package.json
            writeFileSync(join(repo, 'src', 'cli_entry.js'), [
                'export function parseEntryFlags(argv = []) {',
                '    let target = "default";',
                '    for (let i = 0; i < argv.length; i++) if (argv[i] === "--env") target = argv[++i];',
                '    return { target };',
                '}',
            ].join('\n') + '\n', 'utf8');
            await handleAgyPostTool({
                conversationId: sid,
                cwd: repo,
                workspacePaths: [repo],
                modelName: 'frontier-a-high',
                toolCall: {
                    name: 'replace_file_content',
                    args: {
                        TargetFile: join(repo, 'src', 'cli_entry.js'),
                        TargetContent: 'if (argv[i] === "--target")',
                        ReplacementContent: 'if (argv[i] === "--env")',
                    },
                },
            }, { captureStdout: true, sessionStore: store });
            assert.equal(st.pendingAdvisory, '⚠ stale: package.json:L4 still uses --target');

            // Next PreInvocation flushes the advisory cleanly
            const preNext = await handleAgyPreInvocation({
                conversationId: sid,
                cwd: repo,
                workspacePaths: [repo],
                modelName: 'frontier-a-high',
            }, { captureStdout: true, sessionStore: store });
            assert.match(preNext, /package\.json:L4 still uses --target/);

            // 3. Edit src/mount_panel.js -> MUST emit coupled asset blast advisory for web/index.html even though it was read earlier
            writeFileSync(join(repo, 'src', 'mount_panel.js'), [
                'export function mountPanel(el) {',
                '    if (!el || !el.id) throw new Error("missing root");',
                '    if (!el.dataset?.locale) throw new Error("missing locale");',
                '    return { id: el.id, locale: el.dataset.locale };',
                '}',
            ].join('\n') + '\n', 'utf8');
            await handleAgyPostTool({
                conversationId: sid,
                cwd: repo,
                workspacePaths: [repo],
                modelName: 'frontier-a-high',
                toolCall: {
                    name: 'replace_file_content',
                    args: {
                        TargetFile: join(repo, 'src', 'mount_panel.js'),
                        TargetContent: 'return { id: el.id, region: el.dataset?.region || "us" };',
                        ReplacementContent: 'if (!el.dataset?.locale) throw new Error("missing locale");\n    return { id: el.id, locale: el.dataset.locale };',
                    },
                },
            }, { captureStdout: true, sessionStore: store });
            assert.match(st.pendingAdvisory || '', /post-edit impact for src\/mount_panel\.js/);
            assert.match(st.pendingAdvisory || '', /web\/index\.html \((?:mount|asset)\)/);

            // 4. Once web/index.html IS edited, buildPostEditGuardAdvisory excludes it cleanly (no redundant nag)
            const editedState = {
                seenSpans: { 'web/index.html': [[1, 10]] },
                workingSet: { editedFiles: ['web/index.html', 'package.json'], symbols: [] },
                editedFilesInSession: ['web/index.html', 'package.json'],
            };
            const afterBoth = buildPostEditGuardAdvisory(
                repo,
                join(repo, 'src', 'mount_panel.js'),
                'src/mount_panel.js',
                editedState,
                { old_string: 'missing locale', new_string: 'locale required' },
                { getGraph: () => loadGraphCached(contextDirFor(repo)) },
            );
            assert.equal(afterBoth.advisory, null, 'already-edited coupled artifacts must not trigger duplicate advisories');

            // 5. Uncoupled config edit emits null (0 false-positive noise)
            const configRes = buildPostEditGuardAdvisory(
                repo,
                join(repo, 'config', 'local.json'),
                'config/local.json',
                { seenSpans: {} },
                { old_string: 'false', new_string: 'true' },
                { getGraph: () => loadGraphCached(contextDirFor(repo)) },
            );
            assert.equal(configRes.advisory, null);
        });
    });

    it('handles Codex PreToolUse shell rewrites with workdir while passing through doc/config slices and complex pipes', async () => {
        await withTmpRepo({
            'README.md': '# Guide\nLine 2\n',
            'package.json': '{"name":"codex-shell-demo"}\n',
            'packages/api/handler.js': 'export function handleOrder(id) {\n    return { id, status: "ok" };\n}\n',
        }, async (repo) => {
            await buildGraph(repo, { quiet: true, force: true });

            // Raw grep inside workdir subdir rewrites cleanly with --in packages/api
            const grepOut = JSON.parse(dispatchHostEvent('codex-pre-tool', {
                cwd: repo,
                session_id: 'codex-sh-1',
                turn_id: 't1',
                model: 'gpt-6.3-codex-tier-high',
                tool_name: 'exec_command',
                tool_input: { cmd: 'grep -rn "handleOrder" .', workdir: join(repo, 'packages', 'api') },
            }, { captureStdout: true }));
            assert.equal(grepOut?.hookSpecificOutput?.permissionDecision, 'allow');
            assert.match(grepOut?.hookSpecificOutput?.updatedInput?.cmd || '', /plexer(?:\.js)? grep handleOrder --in packages\/api/);
            assert.equal(grepOut?.hookSpecificOutput?.additionalContext, undefined);

            // Raw cat/sed on indexed code inside workdir rewrites to plexer read
            const sedOut = JSON.parse(dispatchHostEvent('codex-pre-tool', {
                cwd: repo,
                session_id: 'codex-sh-1',
                turn_id: 't1',
                model: 'gpt-6.3-codex-tier-high',
                tool_name: 'exec_command',
                tool_input: { cmd: "sed -n '1,3p' handler.js", workdir: join(repo, 'packages', 'api') },
            }, { captureStdout: true }));
            assert.match(sedOut?.hookSpecificOutput?.updatedInput?.cmd || '', /plexer(?:\.js)? read packages\/api\/handler\.js:L1-L3/);

            // Non-code doc/config slices pass through untouched (zero drag on NC)
            assert.equal(rewriteShellExplorationCommand('cat package.json', { repoRoot: repo, geminiProfile: false }), null);
            assert.equal(rewriteShellExplorationCommand('cat README.md', { repoRoot: repo, geminiProfile: false }), null);
            assert.equal(rewriteShellExplorationCommand("sed -n '1,2p' README.md", { repoRoot: repo, geminiProfile: false }), null);
            const docRaw = dispatchHostEvent('codex-pre-tool', {
                cwd: repo,
                session_id: 'codex-sh-1',
                turn_id: 't1',
                model: 'gpt-6.3-codex-tier-high',
                tool_name: 'exec_command',
                tool_input: { cmd: 'cat package.json' },
            }, { captureStdout: true });
            assert.equal(docRaw.trim(), '{}', 'cat package.json must pass through untouched');

            // Complex piped command passes through untouched (zero breakage)
            const pipeRaw = dispatchHostEvent('codex-pre-tool', {
                cwd: repo,
                session_id: 'codex-sh-1',
                turn_id: 't1',
                model: 'gpt-6.3-codex-tier-high',
                tool_name: 'exec_command',
                tool_input: { cmd: 'grep -rn handleOrder packages/api | awk -F: \'{print $1}\'' },
            }, { captureStdout: true });
            assert.equal(pipeRaw.trim(), '{}', 'complex piped shell command must pass through untouched');
        });
    });

    it('keeps host instructions concise, synced with rules/AGENTS.md, and clear on zero-drag NC, batching, and no Turn-0 rereads', () => {
        const agentsMd = readFileSync(join(REPO_ROOT, 'rules', 'AGENTS.md'), 'utf8');
        assert.equal(agentsMd.trim(), antigravityPluginRules().trim());
        assert.ok(Buffer.byteLength(agentsMd, 'utf8') <= 1000, 'rules/AGENTS.md must stay <= 1000B');

        for (const text of [canonicalCoreRules({ hooks: true }), canonicalCoreRules({ hooks: false }), instructionBody()]) {
            assert.match(text, /trivial single-file, doc, or config edits directly/i);
            assert.match(text, /ONE `plexer batch/i);
            assert.match(text, /instead of serial/i);
        }
        assert.match(canonicalCoreRules({ hooks: true }), /never reread unchanged spans/i);
    });
});
