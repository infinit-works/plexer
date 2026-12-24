import '../helpers/surface-helpers.js';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { makeTempDir } from '../helpers/surface-helpers.js';
import { buildGraph } from '../../src/graph/build.js';
import { locateSwarmRoster } from '../../src/hooks/agy/context-graph.js';
import {
    COMPACT_HOOK_BUDGETS,
    HIGH_HOOK_BUDGETS,
    HOOK_BUDGETS,
    resolveBudgetTier,
    resolveHookBudgets,
} from '../../src/hooks/prompt/budget.js';
import { inlineCoupledEditContext } from '../../src/hooks/prompt/coupled-inline.js';

describe('Hooks security & neutral-tier parity regressions (HH-001, HH-008, HH-009)', () => {
    it('rejects conversationId path traversal in locateSwarmRoster (HH-001)', (t) => {
        const appData = makeTempDir(t, 'plexer-hh001-');
        const escapeDir = join(appData, 'outside', '.system_generated', 'swarm');
        mkdirSync(escapeDir, { recursive: true });
        writeFileSync(join(escapeDir, 'members.json'), JSON.stringify({ members: { a: { conversation_id: 'escape' } } }));
        mkdirSync(join(appData, 'brain'), { recursive: true });

        for (const badId of ['../outside', '../../etc/passwd', 'a/b', 'a\\b', '..']) {
            assert.equal(locateSwarmRoster(badId, [appData]), null, `must reject traversal conversationId: ${badId}`);
        }
    });

    it('resolves neutral capability tiers strictly from effort/capability and explicit overrides (HH-008)', () => {
        assert.equal(resolveBudgetTier({ modelName: 'frontier-b-low' }), 'compact');
        assert.equal(resolveBudgetTier({ modelName: 'frontier-a-flash' }), 'compact');
        assert.equal(resolveBudgetTier({ modelName: 'claude-sonnet-5-5-mini' }), 'compact');
        assert.equal(resolveBudgetTier({ modelName: 'claude-sonnet-5-5-medium' }), 'default');
        assert.equal(resolveBudgetTier({ modelName: 'frontier-a-medium' }), 'default');
        assert.equal(resolveBudgetTier({ modelName: 'claude-opus-5-5-high' }), 'high');
        assert.equal(resolveBudgetTier({ modelName: 'frontier-a-xhigh' }), 'high');
        assert.equal(resolveBudgetTier({ modelName: 'frontier-a-low' }, { qualityProfile: 'high' }), 'high');
        assert.equal(resolveBudgetTier({ modelName: 'frontier-a-high' }, { qualityProfile: 'compact' }), 'compact');
        assert.equal(resolveBudgetTier({ modelName: 'frontier-a-high' }, { qualityProfile: 'auto' }), 'high');

        assert.equal(resolveHookBudgets({ budgetTier: 'compact' }), COMPACT_HOOK_BUDGETS);
        assert.equal(resolveHookBudgets({ budgetTier: 'default' }), HOOK_BUDGETS);
        assert.equal(resolveHookBudgets({ budgetTier: 'high' }), HIGH_HOOK_BUDGETS);
        assert.ok(COMPACT_HOOK_BUDGETS.editMergedBytes < HOOK_BUDGETS.editMergedBytes);
        assert.ok(HOOK_BUDGETS.editMergedBytes < HIGH_HOOK_BUDGETS.editMergedBytes);
    });

    it('applies inlineCoupledEditContext identically across Claude and non-Claude edit prompts (HH-009)', async (t) => {
        const repo = makeTempDir(t, 'plexer-hh009-');
        mkdirSync(join(repo, 'src'), { recursive: true });
        writeFileSync(join(repo, 'src', 'core.js'), 'export function calc(x) { return x * 2; }\n', 'utf8');
        writeFileSync(join(repo, 'config.json'), '{"scale": 2}\n', 'utf8');
        await buildGraph(repo, { force: true });

        const makeHits = () => [{ kind: 'function', title: 'calc', pointer: 'src/core.js:L1-L1', code: '1: export function calc(x) { return x * 2; }' }];
        const coupled = [{ path: 'config.json', label: 'config', relation: 'config_ref', siteLine: 1 }];

        const claudeHits = makeHits();
        const otherHits = makeHits();
        inlineCoupledEditContext(repo, claudeHits, {
            coEditPointers: [], coupledArtifacts: coupled, prompt: 'Update calc in src/core.js',
            maxTotalBytes: 2400, opts: { hostKind: 'claude', budgetTier: 'default' },
        });
        inlineCoupledEditContext(repo, otherHits, {
            coEditPointers: [], coupledArtifacts: coupled, prompt: 'Update calc in src/core.js',
            maxTotalBytes: 2400, opts: { hostKind: 'agy', budgetTier: 'default' },
        });
        assert.deepEqual(claudeHits, otherHits, 'inlineCoupledEditContext must behave identically regardless of host vendor');
    });
});
