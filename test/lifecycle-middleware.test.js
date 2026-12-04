import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { buildGraph } from '../src/graph/build.js';
import { agySessionPath, readAgySession, writeAgySession } from '../src/agy/session.js';
import { formatRepoDossier, getOrBuildRepoDossier } from '../src/context/dossier.js';
import {
    evaluateCompactionCliffGuard,
    formatWorkingSetAnchor,
    readLatestContextMetricsFast,
    recordWorkingSetCheck,
    recordWorkingSetEdit,
} from '../src/agy/working-set.js';
import { handleAgyPreInvocation, resetCompactSessionState } from '../src/hosts/engine/turn0.js';
import { TERSE_DIRECTIVE } from '../src/hosts/engine/prompt/terse.js';

const REPO_ROOT = resolve(import.meta.dirname, '..');

describe('Long-Session Lifecycle Middleware: Dossier, Compaction Guard, Turn-2+ Starvation, Terse Mode, & Rule Cap', () => {
    it('builds a compact <=450B cached Repo Dossier from manifests and graph hubs', async () => {
        const repo = mkdtempSync(join(tmpdir(), 'plexer-dossier-'));
        try {
            mkdirSync(join(repo, 'src'), { recursive: true });
            writeFileSync(
                join(repo, 'package.json'),
                JSON.stringify({ name: 'demo-svc', type: 'module', scripts: { test: 'node --test', lint: 'eslint .' } }),
                'utf8',
            );
            writeFileSync(join(repo, 'src', 'index.js'), 'export function startService() { return true; }\n', 'utf8');
            await buildGraph(repo, { force: true });

            const d = getOrBuildRepoDossier(repo);
            assert.match(d.commands.test, /npm test/);
            assert.equal(d.commands.lint, 'npm run lint');
            const formatted = formatRepoDossier(d);
            assert.ok(Buffer.byteLength(formatted, 'utf8') <= 450);
            assert.match(formatted, /\[plexer dossier\]/);
        } finally {
            rmSync(repo, { recursive: true, force: true });
        }
    });

    it('emits 1-shot compaction advisories at 140K and 180K cliffs, resets on compact, and preserves Working-Set Anchor', () => {
        const dir = mkdtempSync(join(tmpdir(), 'plexer-cliff-'));
        try {
            const tPath = join(dir, 'transcript.jsonl');
            const agyState = { seenSpans: { 'src/app.js': [[1, 50]] } };
            recordWorkingSetEdit(agyState, 'src/app.js', 'handleAuth');
            recordWorkingSetCheck(agyState, 'npm test', 0);

            // Below 140K (input_tokens delta + cache_read_tokens = 95K) -> silent
            writeFileSync(tPath, JSON.stringify({ type: 'PLANNER_RESPONSE', input_tokens: 15000, cache_read_tokens: 80000 }) + '\n');
            const mBelow = readLatestContextMetricsFast(tPath);
            assert.equal(mBelow.inputTokens, 95000);
            assert.equal(mBelow.cacheReadTokens, 80000);
            assert.equal(evaluateCompactionCliffGuard(agyState, tPath, { compactGuard: true, compactWarnTokens: 140000, compactUrgentTokens: 180000 }), null);

            // Cross 140K (18K delta + 130K cached = 148K) -> 1-shot warn
            writeFileSync(tPath, JSON.stringify({ type: 'PLANNER_RESPONSE', input_tokens: 18000, cache_read_tokens: 130000 }) + '\n');
            const warn1 = evaluateCompactionCliffGuard(agyState, tPath, { compactGuard: true, compactWarnTokens: 140000, compactUrgentTokens: 180000 });
            assert.match(warn1 || '', /148K/);
            // Must not nag again at 155K (15K delta + 140K cached = 155K)
            writeFileSync(tPath, JSON.stringify({ type: 'PLANNER_RESPONSE', input_tokens: 15000, cache_read_tokens: 140000 }) + '\n');
            assert.equal(evaluateCompactionCliffGuard(agyState, tPath, { compactGuard: true, compactWarnTokens: 140000, compactUrgentTokens: 180000 }), null);

            // Cross 180K (16K delta + 170K cached = 186K) -> 1-shot urgent
            writeFileSync(tPath, JSON.stringify({ type: 'PLANNER_RESPONSE', input_tokens: 16000, cache_read_tokens: 170000 }) + '\n');
            const urg1 = evaluateCompactionCliffGuard(agyState, tPath, { compactGuard: true, compactWarnTokens: 140000, compactUrgentTokens: 180000 });
            assert.match(urg1 || '', /186K.*200K/);

            // Compaction resets warn stage while preserving working-set anchor for instant resume
            resetCompactSessionState(null, null, agyState);
            assert.equal(agyState.compactWarnStage, null);
            const anchor = formatWorkingSetAnchor(agyState);
            assert.match(anchor || '', /src\/app\.js/);
            assert.match(anchor || '', /npm test/);
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it('suppresses redundant Turn-2+ injections (trajectory starvation) and smart-scopes default-on Terse mode with opt-out', async () => {
        const repo = mkdtempSync(join(tmpdir(), 'plexer-t2-'));
        const sid = `t2-starve-${process.pid}-${Date.now()}`;
        try {
            mkdirSync(join(repo, 'src'), { recursive: true });
            writeFileSync(
                join(repo, 'src', 'quota.js'),
                'export function evaluateRateLimitBucket(count, max) {\n  return count < max;\n}\n',
                'utf8',
            );
            await buildGraph(repo, { force: true });

            // Turn 1 default: injects matched context AND smart-scoped default-on terse directive once
            const t1 = JSON.parse(await handleAgyPreInvocation({
                conversationId: sid,
                workspacePaths: [repo],
                modelName: 'gemini-4-neon-high',
                prompt: 'Inspect `evaluateRateLimitBucket` in src/quota.js',
            }, { captureStdout: true }));
            const t1Msg = t1.injectSteps?.[0]?.systemMessage?.systemMessage || '';
            assert.match(t1Msg, /evaluateRateLimitBucket/);
            assert.ok(t1Msg.includes(TERSE_DIRECTIVE), 'matched Turn-0 coding prompt should include default-on terse directive');

            // Mark seenSpans as delivered & send Turn 2 targeting the exact same already-seen symbol
            const st = readAgySession(sid);
            st.seenSpans = { 'src/quota.js': [[1, 3]] };
            st.promptTurnCount = 1;
            writeAgySession(sid, st);
            const t2 = JSON.parse(await handleAgyPreInvocation({
                conversationId: sid,
                workspacePaths: [repo],
                modelName: 'gemini-4-neon-high',
                prompt: 'Explain `evaluateRateLimitBucket` again in src/quota.js',
            }, { captureStdout: true }));
            assert.equal(t2.injectSteps, undefined, 'Turn 2+ must emit 0 B when all matched hits are already seen');

            // Opt-out via envFlags.terse = false suppresses TERSE_DIRECTIVE on matched Turn-0
            const sidNoTerse = `t2-no-terse-${process.pid}-${Date.now()}`;
            // Negative-control prompt (no repo access) emits 0 B with zero terse directive even when terse defaults true
            const sidNc = `t2-nc-${process.pid}-${Date.now()}`;
            try {
                const tNoTerse = JSON.parse(await handleAgyPreInvocation({
                    conversationId: sidNoTerse,
                    workspacePaths: [repo],
                    modelName: 'gemini-4-neon-high',
                    prompt: 'Inspect `evaluateRateLimitBucket`',
                }, { captureStdout: true, envFlags: { terse: false } }));
                const noTerseMsg = tNoTerse.injectSteps?.[0]?.systemMessage?.systemMessage || '';
                assert.match(noTerseMsg, /evaluateRateLimitBucket/);
                assert.doesNotMatch(noTerseMsg, /\[plexer terse\]/);

                const tNc = JSON.parse(await handleAgyPreInvocation({
                    conversationId: sidNc,
                    workspacePaths: [repo],
                    modelName: 'gemini-4-neon-high',
                    prompt: 'Explain token buckets conceptually without reading any repo files',
                }, { captureStdout: true }));
                assert.equal(tNc.injectSteps, undefined, 'negative-control prompt must stay 0 B with no terse directive');
            } finally {
                rmSync(agySessionPath(sidNoTerse), { force: true });
                rmSync(agySessionPath(sidNc), { force: true });
            }
        } finally {
            rmSync(agySessionPath(sid), { force: true });
            rmSync(repo, { recursive: true, force: true });
        }
    });

    it('keeps rules/AGENTS.md strictly under the 1,200 byte static rule budget', () => {
        const bytes = Buffer.byteLength(readFileSync(join(REPO_ROOT, 'rules', 'AGENTS.md'), 'utf8'), 'utf8');
        assert.ok(bytes <= 1200, `rules/AGENTS.md exceeded 1,200 B budget: ${bytes} B`);
    });
});
