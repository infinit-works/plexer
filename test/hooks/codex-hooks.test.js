import '../helpers/surface-helpers.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildGraph } from '../../src/graph/build.js';
import { dispatchHostEvent } from '../../src/hooks/dispatch.js';
import { codexHookEntries } from '../../src/hosts/codex-hooks.js';
import {
    COMPACT_HOOK_BUDGETS, DEFAULT_NARROW_HOOK_BUDGETS, HIGH_HOOK_BUDGETS, HOOK_BUDGETS,
    resolveBudgetTier, resolveHookBudgets,
} from '../../src/hooks/prompt/budget.js';
import { resolveModelPricing } from '../../bench/cost-model.js';

test('codexHookEntries matches exec_command, shell_command, local_shell, Bash, and shell', () => {
    const entries = codexHookEntries('/tmp/shim.cjs');
    const pre = entries.find((e) => e.event === 'PreToolUse')?.entry;
    const postShell = entries.filter((e) => e.event === 'PostToolUse').find((e) => /Bash/.test(e.entry.matcher))?.entry;
    assert.ok(pre && postShell);
    for (const tool of ['Bash', 'shell', 'exec_command', 'shell_command', 'local_shell']) {
        assert.match(tool, new RegExp(`^(?:${pre.matcher})$`), `PreToolUse must match ${tool}`);
        assert.match(tool, new RegExp(`^(?:${postShell.matcher})$`), `PostToolUse must match ${tool}`);
    }
});

test('Codex budget tiers and pricing profiles resolve from neutral capability tiers', () => {
    // Budget tiers derive from effort/capability, never from vendor or preview model names.
    assert.equal(resolveBudgetTier({ model: 'gpt-6.3-codex-tier' }), 'default');
    assert.equal(resolveBudgetTier({ model: 'gpt-6.3-codex-tier', effort: 'high' }), 'high');
    assert.equal(resolveBudgetTier({ turn_id: 't1', session_id: 's1' }), 'default');
    assert.equal(resolveBudgetTier({ model: 'frontier-a-mini' }), 'compact');
    assert.deepEqual(resolveHookBudgets({ input: { model: 'gpt-6.3-codex-tier' }, narrowPrompt: false }), HOOK_BUDGETS);
    assert.deepEqual(resolveHookBudgets({ input: { model: 'gpt-6.3-codex-tier' }, narrowPrompt: true }), DEFAULT_NARROW_HOOK_BUDGETS);
    assert.deepEqual(resolveHookBudgets({ budgetTier: 'high' }), HIGH_HOOK_BUDGETS);
    assert.deepEqual(resolveHookBudgets({ budgetTier: 'compact' }), COMPACT_HOOK_BUDGETS);

    const pricing = resolveModelPricing('gpt-6.3-codex-tier');
    assert.equal(pricing.unknownModel, false);
    assert.equal(pricing.modelKey, 'codex-tier');
    assert.ok(pricing.cacheRead < pricing.uncachedInput);
});

test('Codex PreToolUse handles exec_command with cmd key and avoids unsupported additionalContext', async (t) => {
    const repo = mkdtempSync(join(tmpdir(), 'plexer-codex-hooks-'));
    t.after(() => rmSync(repo, { recursive: true, force: true }));
    mkdirSync(join(repo, 'src'), { recursive: true });
    writeFileSync(join(repo, 'src', 'billing.js'), 'export function computeInvoiceTotal(amount) { return amount * 1.1; }\n');
    await buildGraph(repo);

    const raw = dispatchHostEvent(
        'codex-pre-tool',
        {
            cwd: repo,
            session_id: 'codex-hooks-test-1',
            turn_id: 'turn-1',
            model: 'gpt-6.3-codex-tier',
            tool_name: 'exec_command',
            tool_input: { cmd: 'node --test' },
        },
        { captureStdout: true },
    );
    const parsed = JSON.parse(raw);
    assert.equal(parsed?.hookSpecificOutput?.permissionDecision, 'allow');
    assert.match(parsed?.hookSpecificOutput?.updatedInput?.cmd || '', /exec --b64 /);
    assert.equal(parsed?.hookSpecificOutput?.additionalContext, undefined, 'Codex PreToolUse must not emit unsupported hookSpecificOutput.additionalContext');
});
