import '../helpers/surface-helpers.js';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { buildGraph } from '../../src/graph/build.js';
import { ensureFreshGraph } from '../../src/graph/refresh.js';
import { loadGraphCached } from '../../src/context/graph-store.js';
import { detectPromptIntent, shouldSuppressLowRoiTurn0 } from '../../src/hooks/prompt/intent.js';
import { buildPlanExecutionHandoff } from '../../src/hooks/agy/plan-handoff.js';
import { formatRetrieval } from '../../src/hooks/format.js';
import { V3_TASKS, verifyHoldoutLockFile } from '../../bench/v3/tasks.js';
import { auditSourceAntiGaming, auditSuiteLeakage } from '../../bench/audit-leakage.js';
import { checkCrossArmCacheIsolation, summarizeCacheOrder } from '../../bench/grade.js';
import { buildBenchmarkData } from '../../bench/chart.js';
import {
    FRONTIER_D_STANDARD_START_MS,
    PRICING_TABLE_VERSION,
    computeApiCostUsd,
    resolveModelPricing,
} from '../../bench/cost-model.js';

const REPO_ROOT = resolve(import.meta.dirname, '..', '..');

describe('Engine regressions, benchmark anti-contamination, and 2026-12 pricing', () => {
    it('preserves full graph nodes and edges when .git/info/exclude or .gitignore changes (extractWithKnownSmallDrift regression)', async () => {
        const repo = mkdtempSync(join(tmpdir(), 'plexer-drift-reg-'));
        try {
            execFileSync('git', ['init', '-q'], { cwd: repo });
            mkdirSync(join(repo, 'src'), { recursive: true });
            writeFileSync(
                join(repo, 'src', 'math.js'),
                'export function addFee(amount, bps) {\n    return amount + Math.round((amount * bps) / 10000);\n}\n',
            );
            writeFileSync(
                join(repo, 'src', 'ledger.js'),
                'import { addFee } from "./math.js";\nexport function settlePayment(a, b) {\n    return addFee(a, b);\n}\n',
            );
            writeFileSync(join(repo, '.gitignore'), 'node_modules/\n');

            await buildGraph(repo, { force: true });
            const ctxDir = join(repo, 'plexer');
            const before = loadGraphCached(ctxDir);
            assert.ok(before.nodes.length >= 2, `Expected >=2 nodes before drift, got ${before.nodes.length}`);
            assert.ok(before.edges.length >= 1, `Expected >=1 edge before drift, got ${before.edges.length}`);

            // Trigger configHash drift via .git/info/exclude AND .gitignore without touching source files
            writeFileSync(join(repo, '.git', 'info', 'exclude'), 'plexer/\n*.tmp\n');
            writeFileSync(join(repo, '.gitignore'), 'node_modules/\ndist/\n');

            await ensureFreshGraph(repo, { force: false });
            const after = loadGraphCached(ctxDir);
            assert.equal(after.nodes.length, before.nodes.length, 'Config drift must not wipe graph_nodes');
            assert.equal(after.edges.length, before.edges.length, 'Config drift must not wipe graph_edges');
            assert.ok(after.nodes.some((n) => n.name === 'settlePayment'));
            assert.ok(after.nodes.some((n) => n.name === 'addFee'));
        } finally {
            rmSync(repo, { recursive: true, force: true });
        }
    });

    it('overrides edit intent on explicit read-only constraints and suppresses Turn-0 on pure doc/config prompts even when pinned', () => {
        const blastPrompt = 'We plan to change the signature of `validate_fencing_token`. Map all callers and blast radius. Do not edit any files.';
        const intent = detectPromptIntent(blastPrompt);
        assert.equal(intent.editEnvelope, false);
        assert.equal(intent.wantsCallSites, true);

        // Pure doc/config prompts must be suppressed even if the doc/config file was pinned by name
        assert.equal(
            shouldSuppressLowRoiTurn0(
                'Fix the typo `comit` -> `commit` in `README.md`. Do not modify any code files.',
                { isEditPrompt: true, confidenceTier: 'high', hits: [] },
                { hasPinned: true, hasExplicitPathMatch: true },
            ),
            true,
        );
        assert.equal(
            shouldSuppressLowRoiTurn0(
                'Update `config/defaults.json` to change `settlementCutoffHourUtc` from 21 to 22.',
                { isEditPrompt: true, confidenceTier: 'high', hits: [] },
                { hasPinned: true, hasExplicitPathMatch: true },
            ),
            true,
        );
        // Real code edit prompts must NOT be suppressed
        assert.equal(
            shouldSuppressLowRoiTurn0(
                'Fix fee rounding bug in `src/clearing/fee-engine.js`.',
                { isEditPrompt: true, confidenceTier: 'high', hits: [] },
                { hasPinned: true, hasExplicitPathMatch: true },
            ),
            false,
        );
    });

    it('suppresses hollow Orchestrator plan-handoff banners when zero indexed code targets match', async () => {
        const repo = mkdtempSync(join(tmpdir(), 'plexer-handoff-empty-'));
        try {
            mkdirSync(join(repo, 'src'), { recursive: true });
            writeFileSync(join(repo, 'src', 'app.js'), 'export function bootApp() { return 1; }\n');
            writeFileSync(join(repo, 'README.md'), '# Repo\nFix typo comit -> commit\n');
            await buildGraph(repo, { force: true });

            const handoff = buildPlanExecutionHandoff(
                [repo],
                '# Plan\n- Update `README.md` to fix typo `comit` -> `commit`.\n',
                { seenSpans: {} },
                { includeExecuteDirective: true, modelName: 'frontier-b-high' },
            );
            assert.equal(handoff, null, 'Must return null (0 B) when 0 indexed code targets match');
        } finally {
            rmSync(repo, { recursive: true, force: true });
        }
    });

    it('drops child method hits subsumed by an enclosing class code block and promotes distinct symbols', () => {
        const ask = {
            confidenceTier: 'high',
            isEditPrompt: false,
            hits: [
                {
                    title: 'SettlementEngine · class',
                    pointer: 'src/engine.js:L1-L40',
                    score: 10,
                    code: '1: export class SettlementEngine {\n2:   compute() { return 1; }\n3: }\n',
                },
                {
                    title: 'compute · method',
                    pointer: 'src/engine.js:L2-L12',
                    score: 8,
                    snippet: 'Subsumed child method',
                },
                {
                    title: 'dispatchSettlement · function',
                    pointer: 'src/dispatch.js:L5-L18',
                    score: 7,
                    snippet: 'Distinct caller in another file',
                },
            ],
        };
        const out = formatRetrieval(ask, 2, { geminiProfile: true });
        assert.ok(out, 'Expected non-empty formatted retrieval');
        assert.match(out, /SettlementEngine/);
        assert.match(out, /dispatchSettlement/, 'Distinct symbol should be promoted into top-2 after dropping subsumed child method');
        assert.doesNotMatch(out, /Subsumed child method/);
    });

    it('passes v3 SHA-256 holdout locks, 20/20 prompt leakage audit, and 0 src/ anti-gaming violations', () => {
        const lock = verifyHoldoutLockFile();
        assert.equal(lock.ok, true, `Holdout lock check failed: ${JSON.stringify(lock)}`);
        assert.equal(lock.lockedCount, 10);

        const srcAudit = auditSourceAntiGaming(REPO_ROOT);
        assert.equal(srcAudit.passed, true, `src/ anti-gaming violations: ${JSON.stringify(srcAudit.violations)}`);
        assert.ok(srcAudit.filesScanned >= 150);

        const v3Audit = auditSuiteLeakage(V3_TASKS, {});
        assert.equal(v3Audit.passed, true, `v3 leakage violations: ${JSON.stringify(v3Audit.taskResults.filter((r) => !r.passed))}`);
        assert.equal(v3Audit.taskResults.length, 20);
    });

    it('distinguishes an overall order split from reversing each task', () => {
        const pair = { taskId: 'a', cold: { uncachedInputTokens: 700 }, plexer: { uncachedInputTokens: 300 },
            cacheIsolation: { status: 'cold' } };
        const rows = [{ ...pair, armOrder: ['cold', 'plexer'] }, { ...pair, taskId: 'b', order: ['plexer', 'cold'] }];
        const summary = summarizeCacheOrder(rows);
        assert.equal(summary.tasksWithBothOrders, 0);
        assert.equal(summary.firstUsedMore, 1);
        assert.equal(summary.secondUsedMore, 1);
        assert.equal(summarizeCacheOrder([...rows, { ...rows[1], taskId: 'a' }]).tasksWithBothOrders, 1);
        assert.equal(summarizeCacheOrder([{}]).unverified, 1);
        assert.equal(summarizeCacheOrder([{}]).unknownOrder, 1);
    });

    it('detects asymmetric Turn-1 cache leakage and prices 2026-12 Gemini 4 + Claude 1h cache writes accurately', () => {
        // Symmetric zero cache -> pass
        const cleanIso = checkCrossArmCacheIsolation(
            { turn1ContextTokens: 20000, turn1CacheReadTokens: 0 },
            { turn1ContextTokens: 20000, turn1CacheReadTokens: 0 },
        );
        assert.equal(cleanIso.passed, true);

        // Asymmetric cache hit on one arm -> flag violation
        const leakyIso = checkCrossArmCacheIsolation(
            { turn1ContextTokens: 20000, turn1CacheReadTokens: 0 },
            { turn1ContextTokens: 20000, turn1CacheReadTokens: 15000 },
        );
        assert.equal(leakyIso.passed, false);
        assert.ok(leakyIso.violations.length >= 1);
        const cold = { turn1ContextTokens: 100, turn1CacheReadTokens: 0 };
        assert.equal(cleanIso.status, 'cold');
        for (const invalid of [{}, { ...cold, turn1ContextTokens: 0 },
            ...[null, undefined, -1, 1.2, 101, NaN].map(turn1CacheReadTokens => ({ ...cold, turn1CacheReadTokens }))]) {
            const result = checkCrossArmCacheIsolation(invalid, cold);
            assert.equal(result.passed, false);
            assert.equal(result.status, 'unverified');
            assert.equal(result.coldTurn1CachePct, null);
            assert.equal(result.plexerTurn1CachePct, 0);
        }
        const warm = { ...cold, turn1CacheReadTokens: 60 };
        assert.equal(checkCrossArmCacheIsolation(warm, cold).status, 'flagged');
        assert.equal(checkCrossArmCacheIsolation(warm, warm).status, 'cache-observed');
        const reused = { ...cold, cacheIsolateNonce: 'same' };
        assert.equal(checkCrossArmCacheIsolation(reused, reused).passed, false);

        // 2026-12 pricing contracts
        assert.equal(PRICING_TABLE_VERSION, '2026-12');
        const frontierDIntro = resolveModelPricing('frontier-d', Date.parse('2026-11-30T12:00:00Z'));
        assert.equal(frontierDIntro.uncachedInput, 2.0);
        assert.equal(frontierDIntro.cacheRead, 0.1);
        assert.equal(frontierDIntro.output, 10.0);

        const frontierDStd = resolveModelPricing('frontier-d', FRONTIER_D_STANDARD_START_MS);
        assert.equal(frontierDStd.uncachedInput, 4.0);
        assert.equal(frontierDStd.cacheRead, 0.2);
        assert.equal(frontierDStd.output, 20.0);

        // Claude 1h cache writes billed at 2.0x ($4/M Sonnet, $8/M Opus) and thinking billed at output rate
        const sonnetCost = computeApiCostUsd({
            uncachedInputTokens: 0,
            cacheWriteTokens: 0,
            cacheWrite1hTokens: 1_000_000,
            cacheReadTokens: 0,
            totalModelOutputTokens: 1_000_000,
            thinkingTokens: 600_000,
        }, 'claude-sonnet-5-5');
        assert.equal(sonnetCost.cacheWriteUsd, 4.0);
        assert.equal(sonnetCost.thinkingUsd, 6.0);
        assert.equal(sonnetCost.visibleOutputUsd, 4.0);
        assert.equal(sonnetCost.totalUsd, 14.0);

        const opusCost = computeApiCostUsd({
            uncachedInputTokens: 0,
            cacheWriteTokens: 0,
            cacheWrite1hTokens: 1_000_000,
            cacheReadTokens: 0,
            totalModelOutputTokens: 0,
        }, 'claude-opus-5-5');
        assert.equal(opusCost.cacheWriteUsd, 8.0);
    });

    it('keeps benchmark chart canonical model rows unique and isolates stress/ablation JSONs into detailSuites', () => {
        // Archived live v3 JSONs are excluded from git; drive buildBenchmarkData from a synthetic v3 fixture dir.
        const benchTmp = mkdtempSync(join(tmpdir(), 'plexer-v3-chart-'));
        const v3Dir = join(benchTmp, 'v3');
        const ablDir = join(v3Dir, 'ablations');
        mkdirSync(ablDir, { recursive: true });
        const mkTask = (id, out) => ({
            id,
            cold: { turns: 4, calls: 6, totalMs: 4000, cumulativeInputTokens: 40000, uncachedInputTokens: 10000, cacheReadTokens: 30000, cacheWriteTokens: 0, totalModelOutputTokens: out, resolved: true },
            plexer: { turns: 2, calls: 3, totalMs: 2000, cumulativeInputTokens: 20000, uncachedInputTokens: 5000, cacheReadTokens: 15000, cacheWriteTokens: 0, totalModelOutputTokens: Math.floor(out / 2), resolved: true },
        });
        writeFileSync(join(v3Dir, 'results-v3-frontier-a-high.json'), JSON.stringify({ model: 'frontier-a-high', tasks: [mkTask('T1', 2000), mkTask('T2', 1800)] }));
        writeFileSync(join(v3Dir, 'results-v3-frontier-c-high.json'), JSON.stringify({ model: 'frontier-c-high', tasks: [mkTask('T1', 1600), mkTask('T2', 1400)] }));
        writeFileSync(join(v3Dir, 'results-v3-orch-frontier-a-b-high.json'), JSON.stringify({ model: 'orch-frontier-a-b-high', tasks: [mkTask('T1', 1900), mkTask('T2', 1700)] }));
        writeFileSync(join(ablDir, 'results-v3-stress-frontier-a-high.json'), JSON.stringify({ model: 'frontier-a-high', suite: 'stress', tasks: [mkTask('S1', 2200)] }));
        const data = buildBenchmarkData(benchTmp);
        rmSync(benchTmp, { recursive: true, force: true });
        assert.equal(data.hasV3, true);
        const perModelSuite = data.headlineSuites.find((s) => s.title === 'v3 per-model API cost ($)');
        assert.ok(perModelSuite, 'Expected v3 per-model API cost ($) headline suite');
        const labels = perModelSuite.groups.map((g) => g.label);
        assert.equal(labels.length, new Set(labels).size, `Duplicate model labels in chart: ${labels.join(', ')}`);
        assert.ok(labels.includes('frontier-a-high') && labels.includes('frontier-c-high') && labels.includes('orch (A->B)'));
        assert.ok(!labels.some((l) => /stress|ablation|terse|no-exec/i.test(l)), 'Ablations must never appear in canonical per-model chart rows');
        const ablationSuite = data.detailSuites.find((s) => /stress & middleware ablations/i.test(s.title));
        assert.ok(ablationSuite && ablationSuite.groups.length >= 1, 'Expected separate stress/ablation section in full chart detailSuites');
    });
});
