import '../helpers/surface-helpers.js';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildGraph } from '../../src/graph/build.js';
import { detectPromptIntent } from '../../src/hooks/prompt/intent.js';
import { handleTurn0Hook } from '../../src/hooks/engine/turn0.js';
import { handleHostPostTool } from '../../src/hooks/engine/post-tool.js';
import { textReport } from '../../src/blast/render.js';
import { runCli } from '../../src/cli/cli-main.js';
import { parseCodexTranscript } from '../../bench/codex-bench-helper.js';

async function withTempRepo(fn) {
    const dir = mkdtempSync(join(tmpdir(), 'plexer-v45-'));
    try {
        return await fn(dir);
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
}

describe('v4.5 cost & wall-time optimization invariants', () => {
    it('enables wantsCallSites on contract/signature edit prompts and emits compact test hint on Turn-1 edits', async () => {
        const intent = detectPromptIntent('Update `computeRate` signature to require a fourth options object and update all callers.');
        assert.equal(intent.editEnvelope, true);
        assert.equal(intent.wantsCallSites, true);

        await withTempRepo(async (repo) => {
            mkdirSync(join(repo, 'src', 'callers'), { recursive: true });
            mkdirSync(join(repo, 'test'), { recursive: true });
            writeFileSync(join(repo, 'package.json'), JSON.stringify({ name: 'demo', type: 'module', scripts: { test: 'node --test' } }), 'utf8');
            writeFileSync(join(repo, 'src', 'rate.js'), 'export function computeRate(a, b) {\n  return a + b;\n}\n', 'utf8');
            for (let i = 1; i <= 8; i++) {
                writeFileSync(join(repo, 'src', 'callers', `c${i}.js`), `import { computeRate } from '../rate.js';\nexport const run${i} = (x) => computeRate(x, ${i});\n`, 'utf8');
            }
            writeFileSync(join(repo, 'test', 'rate.test.js'), 'import { computeRate } from "../src/rate.js";\nconsole.log(computeRate(1, 2));\n', 'utf8');
            await buildGraph(repo);

            const store = new Map();
            const raw = await handleTurn0Hook('codex', {
                cwd: repo,
                session_id: 'v45-t0-1',
                model: 'gpt-6.3-codex-tier',
                prompt: 'Update `computeRate` signature to require a third context arg and migrate all callers.',
            }, { captureStdout: true, sessionStore: store });
            const parsed = JSON.parse(raw);
            const ctx = parsed?.hookSpecificOutput?.additionalContext || '';
            assert.match(ctx, /computeRate/);
            assert.match(ctx, /call sites \(8\):/);
            assert.match(ctx, /c8\.js/, 'all 8 caller files should be visible in Turn-0 call sites');
            assert.match(ctx, /test=`npm test\b/, 'Turn-1 dossier should include verified test command hint');
        });
    });

    it('suppresses false-positive post-edit blast on callers updated in the same atomic multi-file patch', async () => {
        await withTempRepo(async (repo) => {
            mkdirSync(join(repo, 'src'), { recursive: true });
            writeFileSync(join(repo, 'src', 'calc.js'), 'export function addTax(n) {\n  return n * 1.1;\n}\n', 'utf8');
            writeFileSync(join(repo, 'src', 'a.js'), 'import { addTax } from "./calc.js";\nexport const fa = () => addTax(10);\n', 'utf8');
            writeFileSync(join(repo, 'src', 'b.js'), 'import { addTax } from "./calc.js";\nexport const fb = () => addTax(20);\n', 'utf8');
            writeFileSync(join(repo, 'src', 'c.js'), 'import { addTax } from "./calc.js";\nexport const fc = () => addTax(30);\n', 'utf8');
            await buildGraph(repo);

            // Simulate atomic multi-file apply_patch updating calc.js AND all 3 callers
            writeFileSync(join(repo, 'src', 'calc.js'), 'export function addTax(n, rate) {\n  return n * rate;\n}\n', 'utf8');
            writeFileSync(join(repo, 'src', 'a.js'), 'import { addTax } from "./calc.js";\nexport const fa = () => addTax(10, 1.1);\n', 'utf8');
            writeFileSync(join(repo, 'src', 'b.js'), 'import { addTax } from "./calc.js";\nexport const fb = () => addTax(20, 1.1);\n', 'utf8');
            writeFileSync(join(repo, 'src', 'c.js'), 'import { addTax } from "./calc.js";\nexport const fc = () => addTax(30, 1.1);\n', 'utf8');
            const patchInput = [
                '*** Begin Patch',
                '*** Update File: src/calc.js',
                '-export function addTax(n) {',
                '+export function addTax(n, rate) {',
                '*** Update File: src/a.js',
                '-export const fa = () => addTax(10);',
                '+export const fa = () => addTax(10, 1.1);',
                '*** Update File: src/b.js',
                '-export const fb = () => addTax(20);',
                '+export const fb = () => addTax(20, 1.1);',
                '*** Update File: src/c.js',
                '-export const fc = () => addTax(30);',
                '+export const fc = () => addTax(30, 1.1);',
                '*** End Patch',
            ].join('\n');

            const store = new Map();
            const raw = await handleHostPostTool('codex', {
                cwd: repo,
                session_id: 'v45-patch-1',
                tool_name: 'apply_patch',
                tool_input: { input: patchInput },
            }, { captureStdout: true, sessionStore: store });
            assert.ok(raw.trim() === '' || raw.trim() === '{}', `atomic patch covering callee + all callers should not emit false-positive caller blast, got: ${raw}`);
        });
    });

    it('renders compact clean blast textReport when 0 dependents remain outside changed files', () => {
        const out = textReport({
            basis: 'working tree diff',
            depth: 2,
            changed: ['src/a.js', 'src/b.js', 'src/c.js'],
            areas: [
                { label: 'src/a', files: ['src/a.js'], tests: 'covered', reached: 1, behavioural: 1 },
                { label: 'src/b', files: ['src/b.js'], tests: 'covered', reached: 1, behavioural: 1 },
            ],
            seeds: [{ id: 's1' }],
            modules: [],
            testModules: [{ files: ['test/a.test.js'] }],
            artifactLinks: [],
            coChanges: [],
            layerViolations: [],
            healthHotspots: [],
            reviewers: [],
            deleted: [],
            unindexed: [],
            unmapped: [],
            unknownFiles: [],
            brokenImports: [],
        });
        assert.match(out, /impacted: 0 outside changed files/);
        assert.match(out, /no indexed dependents outside the changed files themselves/);
        assert.ok(Buffer.byteLength(out, 'utf8') < 300, `expected compact clean blast report, got ${Buffer.byteLength(out, 'utf8')}B`);
    });

    it('forwards --full in plexer batch to read ops and parses Codex 0.178 code-mode custom_tool_call exec', async () => {
        await withTempRepo(async (repo) => {
            mkdirSync(join(repo, 'src'), { recursive: true });
            const body = Array.from({ length: 60 }, (_, i) => `export const v${i} = ${i};`).join('\n') + '\n';
            writeFileSync(join(repo, 'src', 'a.js'), body, 'utf8');
            writeFileSync(join(repo, 'src', 'b.js'), body, 'utf8');
            await buildGraph(repo);

            const sid = `v45-batch-${randomUUID()}`;
            let out1 = '', err1 = '';
            await runCli(['node', 'plexer', 'batch', '--session', sid, 'read src/a.js:L1-L20', 'read src/b.js:L1-L20'], {
                cwd: repo, isCaptured: true, writeOut: (s) => { out1 += s; }, writeErr: (s) => { err1 += s; }, exit: (c) => { if (c) throw new Error(`exit ${c}: ${err1}`); },
            });
            assert.match(out1, /v0 = 0/);

            let out2 = '', err2 = '';
            await runCli(['node', 'plexer', 'batch', '--full', '--session', sid, 'read src/a.js:L1-L20', 'read src/b.js:L1-L20'], {
                cwd: repo, isCaptured: true, writeOut: (s) => { out2 += s; }, writeErr: (s) => { err2 += s; }, exit: (c) => { if (c) throw new Error(`exit ${c}: ${err2}`); },
            });
            assert.match(out2, /v0 = 0/, 'batch --full must forward --full to read ops instead of emitting [seen] stub');
            assert.doesNotMatch(out2, /\[seen:/);
        });

        await withTempRepo((dir) => {
            const sessionsDir = join(dir, 'sessions', '2026', '12', '16');
            mkdirSync(sessionsDir, { recursive: true });
            const tid = '01999999-aaaa-bbbb-cccc-1234567890ab';
            const rolloutPath = join(sessionsDir, `rollout-2026-12-16-${tid}.jsonl`);
            writeFileSync(rolloutPath, [
                JSON.stringify({ type: 'response_item', payload: { type: 'custom_tool_call', name: 'exec', call_id: 'c1', input: 'text((await tools.exec_command({cmd:`plexer batch "read src/a.js:L1-L20"`})).output)' } }),
                JSON.stringify({ type: 'response_item', payload: { type: 'custom_tool_call', name: 'exec', call_id: 'c2', input: 'text(await tools.apply_patch(`*** Begin Patch\\n*** End Patch`))' } }),
            ].join('\n') + '\n', 'utf8');
            const parsed = parseCodexTranscript({ logPath: null, codexHomeDir: dir, threadId: tid, arm: 'plexer', durationMs: 1000 });
            assert.equal(parsed.plexerCliCalls, 1);
            assert.equal(parsed.plexerSubcommands.batch, 1);
            assert.equal(parsed.didModifyFile, true);
        });
    });
});
